/**
 * Debug report bundle creation.
 *
 * Creates a .tar.gz archive with session data, logs, system info, and optional profiling data.
 */

import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkProfile } from "@oh-my-pi/pi-natives";
import { APP_NAME, getLogPath, getLogsDir, getReportsDir, isEnoent, localDay, logger } from "@oh-my-pi/pi-utils";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import { JSONL_SUFFIX } from "../advisor/transcript-names";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";
import { readSessionHeaderId } from "../session/session-loader";
import { collectSubSessions, isSubSessionTranscriptName } from "../session/sub-sessions";
import type { CpuProfile, MemoryStats } from "./profiler";
import { collectSystemInfo, sanitizeEnv } from "./system-info";

/** Maximum number of log lines to load into memory at once. */
/** Bounds on what a report carries from the session folder; see {@link addArtifactsToArchive}. */
const SESSION_TAIL_BYTES = 64 * 1024 * 1024;
const ARTIFACTS_BUDGET_BYTES = 128 * 1024 * 1024;
const ARTIFACT_FILE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_LOG_LINES = 5000;

/** Maximum bytes to read from the tail of a log file (2 MB). */
const MAX_LOG_BYTES = 2 * 1024 * 1024;

/** The last `n` lines of `text`, dropping its first line when that line is cut. */
function lastLines(text: string, startsMidLine: boolean, n: number): string {
	const lines = text.split("\n");
	if (startsMidLine) lines.shift();
	return lines.slice(-n).join("\n");
}

/** Read last N lines from a file, reading at most `maxBytes` from the tail. */
async function readLastLines(filePath: string, n: number, maxBytes = MAX_LOG_BYTES): Promise<string> {
	try {
		const file = Bun.file(filePath);
		const size = file.size;
		const start = Math.max(0, size - maxBytes);
		const content = start > 0 ? await file.slice(start, size).text() : await file.text();
		return lastLines(content, start > 0, n);
	} catch (err) {
		if (isEnoent(err)) return "";
		throw err;
	}
}

export interface ReportBundleOptions {
	/** Session file path */
	sessionFile: string | undefined;
	/** Settings to include */
	settings?: Record<string, unknown>;
	/** CPU profile (for performance reports) */
	cpuProfile?: CpuProfile;
	/** Numeric memory statistics, never raw heap contents */
	memoryStats?: MemoryStats;
	/** Work profile (for work scheduling reports) */
	workProfile?: WorkProfile;
	/** Raw provider SSE diagnostics captured by the session buffer */
	rawSseText?: string;
}

export interface ReportBundleResult {
	path: string;
	files: string[];
}

export interface DebugLogSource {
	getInitialText(): Promise<string>;
	hasOlderLogs(): boolean;
	loadOlderLogs(limitDays?: number): Promise<string>;
}

/**
 * Create a debug report bundle.
 *
 * Bundle contents:
 * - session.jsonl: Current session transcript (its tail past {@link SESSION_TAIL_BYTES})
 * - artifacts/: The most recent files of the current session's artifacts subtree
 *   (recursive), including nested subagent transcripts, up to {@link ARTIFACTS_BUDGET_BYTES}
 * - omitted.txt: What the size bounds left out (only when they did)
 * - logs.txt: Recent log entries
 * - session-logs.txt: Today's log records of this session and its subagents
 * - system.json: OS, arch, CPU, memory, versions
 * - env.json: Sanitized environment variables
 * - config.json: Resolved settings
 * - profile.cpuprofile: CPU profile (performance report only)
 * - raw-sse.txt: Recent raw provider SSE diagnostics (when captured)
 * - profile.md: Markdown CPU profile (performance report only)
 * - memory.json: Numeric process and heap statistics (memory report only)
 * - work.folded: Work profile folded stacks (work report only)
 * - work.md: Work profile summary (work report only)
 * - work.svg: Work profile flamegraph (work report only)
 */
export async function createReportBundle(options: ReportBundleOptions): Promise<ReportBundleResult> {
	const reportsDir = getReportsDir();
	await fs.mkdir(reportsDir, { recursive: true });

	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const outputPath = path.join(reportsDir, `omp-report-${timestamp}.tar.gz`);

	const data: Record<string, string | Uint8Array> = {};
	const files: string[] = [];

	// Collect system info
	const systemInfo = await collectSystemInfo();
	data["system.json"] = JSON.stringify(systemInfo, null, 2);
	files.push("system.json");

	// Sanitized environment
	data["env.json"] = JSON.stringify(sanitizeEnv(Bun.env as Record<string, string>), null, 2);
	files.push("env.json");

	// Settings/config
	if (options.settings) {
		data["config.json"] = JSON.stringify(options.settings, null, 2);
		files.push("config.json");
	}

	// Recent raw provider SSE diagnostics
	if (options.rawSseText && options.rawSseText.trim().length > 0) {
		data["raw-sse.txt"] = options.rawSseText;
		files.push("raw-sse.txt");
	}

	// Session file
	const omitted: string[] = [];
	if (options.sessionFile) {
		try {
			const tail = await readTail(options.sessionFile, SESSION_TAIL_BYTES);
			data["session.jsonl"] = tail.bytes;
			files.push("session.jsonl");
			if (tail.bytes.length < tail.size)
				omitted.push(`session.jsonl: kept the last ${tail.bytes.length} of ${tail.size} bytes`);
		} catch {
			// Session file might not exist yet
		}

		// Artifacts subtree (same path without .jsonl). Recursing captures the
		// current session's nested subagent transcripts and their artifacts while
		// staying inside this session's own directory — unrelated co-located
		// sessions in the sessions root are never touched (#8648).
		const artifactsDir = options.sessionFile.slice(0, -6);
		await addArtifactsToArchive(data, files, omitted, artifactsDir);
	}
	if (omitted.length > 0) {
		data["omitted.txt"] = `${omitted.join("\n")}\n`;
		files.push("omitted.txt");
	}

	// Recent logs (last 1000 lines) across every same-day process. PID-qualified
	// filenames mean a report generated from a later invocation must still gather
	// the crashed process's log, so read all of today's files, not just our own.
	// Every record those files hold for this session or its subagents goes to
	// session-logs.txt, however far back in the file it sits.
	const { tails, sessionLines } = await collectSameDayLogs(1000, await collectSessionIds(options.sessionFile));
	if (tails) {
		data["logs.txt"] = tails;
		files.push("logs.txt");
	}
	if (sessionLines) {
		data["session-logs.txt"] = sessionLines;
		files.push("session-logs.txt");
	}

	// CPU profile
	if (options.cpuProfile) {
		data["profile.cpuprofile"] = options.cpuProfile.data;
		files.push("profile.cpuprofile");
		data["profile.md"] = options.cpuProfile.markdown;
		files.push("profile.md");
	}

	// Memory statistics exclude heap contents, which can contain credentials.
	if (options.memoryStats) {
		data["memory.json"] = JSON.stringify(options.memoryStats, null, 2);
		files.push("memory.json");
	}

	// Work profile
	if (options.workProfile) {
		data["work.folded"] = options.workProfile.folded;
		files.push("work.folded");
		data["work.md"] = options.workProfile.summary;
		files.push("work.md");
		if (options.workProfile.svg) {
			data["work.svg"] = options.workProfile.svg;
			files.push("work.svg");
		}
	}

	// Write archive
	await writeArchive(outputPath, "tar.gz", Object.entries(data));

	return { path: outputPath, files };
}

interface ArtifactFile {
	path: string;
	archivePath: string;
	size: number;
	mtimeMs: number;
}

/** `file`'s bytes, or for a larger file its last `maxBytes` starting at a line. */
async function readTail(filePath: string, maxBytes: number): Promise<{ bytes: Uint8Array; size: number }> {
	const file = Bun.file(filePath);
	const size = (await fs.stat(filePath)).size;
	if (size <= maxBytes) return { bytes: new Uint8Array(await file.arrayBuffer()), size };
	const tail = new Uint8Array(await file.slice(size - maxBytes).arrayBuffer());
	return { bytes: tail.subarray(tail.indexOf(0x0a) + 1), size };
}

async function listArtifactFiles(dirPath: string, archivePrefix: string, out: ArtifactFile[]): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dirPath, { withFileTypes: true });
	} catch {
		// Directory doesn't exist
		return;
	}
	for (const entry of entries) {
		const entryPath = path.join(dirPath, entry.name);
		const archivePath = `${archivePrefix}/${entry.name}`;
		if (entry.isDirectory()) {
			await listArtifactFiles(entryPath, archivePath, out);
			continue;
		}
		if (!entry.isFile()) continue;
		try {
			const stat = await fs.stat(entryPath);
			out.push({ path: entryPath, archivePath, size: stat.size, mtimeMs: stat.mtimeMs });
		} catch {
			// Removed while listing
		}
	}
}

/**
 * Add the session's artifacts, most recent first, within {@link ARTIFACTS_BUDGET_BYTES}: a long-running
 * session's folder reaches tens of gigabytes, and a report must never take down the process it describes.
 * A transcript over {@link ARTIFACT_FILE_MAX_BYTES} contributes its tail; any other file that large is left out.
 */
async function addArtifactsToArchive(
	data: Record<string, string | Uint8Array>,
	files: string[],
	omitted: string[],
	dirPath: string,
): Promise<void> {
	const artifacts: ArtifactFile[] = [];
	await listArtifactFiles(dirPath, "artifacts", artifacts);
	artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let budget = ARTIFACTS_BUDGET_BYTES;
	let left = 0;
	let leftBytes = 0;
	for (const artifact of artifacts) {
		const isTranscript = artifact.path.endsWith(".jsonl");
		const cost = Math.min(artifact.size, ARTIFACT_FILE_MAX_BYTES);
		if (cost > budget || (artifact.size > ARTIFACT_FILE_MAX_BYTES && !isTranscript)) {
			left++;
			leftBytes += artifact.size;
			continue;
		}
		try {
			const tail = await readTail(artifact.path, ARTIFACT_FILE_MAX_BYTES);
			data[artifact.archivePath] = tail.bytes;
			files.push(artifact.archivePath);
			budget -= tail.bytes.length;
			if (tail.bytes.length < tail.size) {
				omitted.push(`${artifact.archivePath}: kept the last ${tail.bytes.length} of ${tail.size} bytes`);
			}
		} catch {
			// Skip files we can't read
		}
	}
	if (left > 0) omitted.push(`artifacts: left out ${left} older or larger files (${leftBytes} bytes)`);
}

/**
 * Ids of the session and its subagents, found the way `/export` finds subagent
 * transcripts, so other JSONL artifacts never pull in an unrelated session.
 */
async function collectSessionIds(sessionFile: string | undefined): Promise<Set<string>> {
	const ids = new Set<string>();
	if (!sessionFile) return ids;
	const ownId = await readSessionHeaderId(sessionFile).catch(() => undefined);
	if (ownId) ids.add(ownId);
	const subSessions = await collectSubSessions(sessionFile).catch(() => ({}));
	for (const sub of Object.values(subSessions)) if (sub.header) ids.add(sub.header.id);
	return ids;
}

/**
 * Concatenate the tail of every same-day process log so a report generated
 * after a crash still captures the fatal PID's `omp.<date>.<pid>.log`. Files
 * are ordered oldest-first by mtime and separated by a filename header.
 * `sessionLines` holds every record of those files whose `sessionId` is in
 * `sessionIds`, in the same file order, capped at the last {@link MAX_LOG_LINES}.
 */
async function collectSameDayLogs(
	linesPerFile: number,
	sessionIds: ReadonlySet<string>,
): Promise<{ tails: string; sessionLines: string }> {
	logger.flush();
	const logsDir = getLogsDir();
	// Log files are named with the local day (see localDay / RotatingFileSink),
	// so match them with the local day too — the UTC key misses the live log
	// between local midnight and UTC midnight.
	const today = localDay(new Date());
	const sameDay: Array<{ name: string; mtimeMs: number }> = [];
	try {
		const entries = await fs.readdir(logsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const match = LOG_FILE_PATTERN.exec(entry.name);
			if (!match || match[1] !== today) continue;
			try {
				const stat = await fs.stat(path.join(logsDir, entry.name));
				sameDay.push({ name: entry.name, mtimeMs: stat.mtimeMs });
			} catch {
				// File may have rotated away between readdir and stat.
			}
		}
	} catch {
		return { tails: "", sessionLines: "" };
	}
	sameDay.sort((a, b) => a.mtimeMs - b.mtimeMs);

	const chunks: string[] = [];
	const sessionLines: string[] = [];
	for (const { name } of sameDay) {
		const filePath = path.join(logsDir, name);
		if (sessionIds.size === 0) {
			const text = await readLastLines(filePath, linesPerFile);
			if (text) chunks.push(`===== ${name} =====\n${text}`);
			continue;
		}
		// One read serves both files, so the tail and the session lines agree;
		// the tail keeps the same byte cap as a tail read.
		let bytes: Uint8Array;
		try {
			bytes = await Bun.file(filePath).bytes();
		} catch (err) {
			if (isEnoent(err)) continue; // Rotated away since the listing.
			throw err;
		}
		const tailStart = Math.max(0, bytes.length - MAX_LOG_BYTES);
		const decoder = new TextDecoder();
		const text = lastLines(decoder.decode(bytes.subarray(tailStart)), tailStart > 0, linesPerFile);
		if (text) chunks.push(`===== ${name} =====\n${text}`);
		const lines = decoder.decode(bytes).split("\n");
		for (const line of lines) {
			if (!line.includes('"sessionId":')) continue;
			try {
				const { sessionId } = JSON.parse(line) as { sessionId?: unknown };
				if (typeof sessionId === "string" && sessionIds.has(sessionId)) sessionLines.push(line);
			} catch {
				// A torn last line of a live file.
			}
		}
		// Keep only what can reach the archive, file by file.
		if (sessionLines.length > MAX_LOG_LINES) sessionLines.splice(0, sessionLines.length - MAX_LOG_LINES);
	}
	return { tails: chunks.join("\n\n"), sessionLines: sessionLines.join("\n") };
}

const LOG_FILE_PATTERN = new RegExp(`^${APP_NAME}\\.(\\d{4}-\\d{2}-\\d{2})\\.\\d+\\.log(?:\\.\\d+)?$`);

export async function createDebugLogSource(): Promise<DebugLogSource> {
	const logsDir = getLogsDir();
	const todayPath = getLogPath();
	const todayName = path.basename(todayPath);
	let olderFiles: string[] = [];
	try {
		const entries = await fs.readdir(logsDir, { withFileTypes: true });
		const datedFiles = entries
			.filter(entry => entry.isFile())
			.map(entry => {
				const match = LOG_FILE_PATTERN.exec(entry.name);
				return match ? { name: entry.name, date: match[1] } : undefined;
			})
			.filter((entry): entry is { name: string; date: string } => entry !== undefined)
			.filter(entry => entry.name !== todayName)
			.sort((a, b) => b.date.localeCompare(a.date));
		olderFiles = datedFiles.map(entry => entry.name);
	} catch {
		olderFiles = [];
	}

	let cursor = 0;

	const getInitialText = async (): Promise<string> => {
		logger.flush();
		return readLastLines(todayPath, MAX_LOG_LINES);
	};

	const hasOlderLogs = (): boolean => cursor < olderFiles.length;

	const loadOlderLogs = async (limitDays: number = 1): Promise<string> => {
		if (!hasOlderLogs()) {
			return "";
		}
		const count = Math.max(1, limitDays);
		const slice = olderFiles.slice(cursor, cursor + count);
		cursor += slice.length;
		const chunks: string[] = [];
		for (const filename of slice.reverse()) {
			const filePath = path.join(logsDir, filename);
			try {
				const content = await readLastLines(filePath, MAX_LOG_LINES);
				if (content.length > 0) {
					chunks.push(content);
				}
			} catch (err) {
				if (!isEnoent(err)) {
					throw err;
				}
			}
		}
		return chunks.filter(chunk => chunk.length > 0).join("\n");
	};

	return {
		getInitialText,
		hasOlderLogs,
		loadOlderLogs,
	};
}

/** One session artifact directory, `<sessions>/<project>/<session>/`, and when its session was last used. */
interface ArtifactDir {
	path: string;
	/** Newer of the directory's and its transcript's (`<session>.jsonl`) mtime; a resumed session stays fresh. */
	lastUsed: Date;
}

/** Subdirectories of `dir`, skipping dot-entries (locks, markers). Missing or unreadable dirs yield nothing. */
async function subdirectories(dir: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		return entries.filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).map(entry => entry.name);
	} catch {
		return [];
	}
}

/**
 * Session artifact directories under `sessionsDir`. Sessions live in one folder per project
 * (`<project>/<session>.jsonl`), each with its artifact directory beside it (`<project>/<session>/`);
 * project folders and transcripts are never artifacts.
 */
async function listArtifactDirs(sessionsDir: string): Promise<ArtifactDir[]> {
	const dirs: ArtifactDir[] = [];
	for (const project of await subdirectories(sessionsDir)) {
		const projectDir = path.join(sessionsDir, project);
		for (const session of await subdirectories(projectDir)) {
			const dirPath = path.join(projectDir, session);
			let lastUsed: Date;
			try {
				lastUsed = (await fs.stat(dirPath)).mtime;
			} catch {
				continue;
			}
			try {
				const transcriptMtime = (await fs.stat(`${dirPath}.jsonl`)).mtime;
				if (transcriptMtime > lastUsed) lastUsed = transcriptMtime;
			} catch {
				// Orphaned artifacts: the transcript is gone, so the directory's own mtime decides.
			}
			dirs.push({ path: dirPath, lastUsed });
		}
	}
	return dirs;
}

// ArtifactManager.allocatePath wrote <id>.<tool>.log. Match the old reader before b279532036 folded artifact:// into local://.
const LEGACY_SPILL_NAME = /^(\d+)\..*\.log$/;
// The suffixes are from writeArtifact and replaceAfterWindowsRenameFailure, respectively.
const SPILL_UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const SPILL_LEFTOVER_SUFFIX = new RegExp(String.raw`(?:\.tmp-${SPILL_UUID}|\.\d+\.${SPILL_UUID}\.bak)$`);

interface SpillDir {
	directory: string;
	spills: string[];
	pruneBoundary: string;
}

/** State one session's walk fills: its last use. */
interface SessionWalk {
	lastUsed: Date;
}

/**
 * The session folder is a spill root, and so is each child directory beside a regular transcript that subagent
 * discovery reads (`isSubSessionTranscriptName` with the default scope): an advisor transcript or a transcript
 * whose name holds `.bak` makes no spill root.
 * Every regular `.jsonl` file directly in a spill root can raise the session's last-use date.
 * No child named `LOCAL_ROOT_DIR` (`local`), in any case, is walked: the agent writes its own files into the
 * `local://` root as well, so nothing proves a `<N>.log` there is a spill, and a session move can leave a spill
 * behind while another file takes its name. A clone with that id, or a clone folder on a case-insensitive
 * volume, shares the folder with the session's `local://` root.
 * Select regular legacy spills (`<id>.<tool>.log`) at roots, including write leftovers. Never follow
 * symlinked spill directories.
 */
async function* sessionSpillDirs(
	directory: string,
	pruneBoundary: string,
	walk: SessionWalk,
): AsyncGenerator<SpillDir> {
	let entries: Dirent[];
	try {
		if (!(await fs.lstat(directory)).isDirectory()) return;
		entries = await fs.readdir(directory, { withFileTypes: true });
	} catch {
		return;
	}

	let transcriptStems: Set<string> | undefined;
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(JSONL_SUFFIX)) continue;
		if (isSubSessionTranscriptName(entry.name)) {
			(transcriptStems ??= new Set()).add(entry.name.slice(0, -JSONL_SUFFIX.length));
		}
		const mtime = (await fs.stat(path.join(directory, entry.name)).catch(() => undefined))?.mtime;
		if (mtime && mtime > walk.lastUsed) walk.lastUsed = mtime;
	}

	let spills: string[] | undefined;
	for (const entry of entries) {
		if (entry.isDirectory()) {
			const name = entry.name;
			if (name.toLowerCase() !== LOCAL_ROOT_DIR && transcriptStems?.has(name)) {
				yield* sessionSpillDirs(path.join(directory, name), pruneBoundary, walk);
			}
		} else if (entry.isFile() && LEGACY_SPILL_NAME.test(entry.name.replace(SPILL_LEFTOVER_SUFFIX, ""))) {
			(spills ??= []).push(path.join(directory, entry.name));
		}
	}
	if (spills) yield { directory, spills, pruneBoundary };
}

/** One session's spill directories in its folder, and its last use. */
interface SpillGroup {
	spillDirs: SpillDir[];
	lastUsed: Date;
}

/** Walk one session's folder whole: its spill directories, and its last use with every transcript in its spill roots. */
async function walkSession(dir: ArtifactDir): Promise<SpillGroup> {
	const walk: SessionWalk = { lastUsed: dir.lastUsed };
	const spillDirs = await Array.fromAsync(sessionSpillDirs(dir.path, dir.path, walk));
	return { spillDirs, lastUsed: walk.lastUsed };
}

/** Walk the folder of every session in the sessions folder: one group per session, with its spills and its last use. */
async function collectSpillGroups(sessionsDir: string): Promise<SpillGroup[]> {
	const groups: SpillGroup[] = [];
	for (const dir of await listArtifactDirs(sessionsDir)) groups.push(await walkSession(dir));
	return groups;
}

/** Remove `directory`, then each parent that it leaves empty, up to and including the session folder (`pruneBoundary`). */
async function pruneEmptySpillDirs(directory: string, pruneBoundary: string): Promise<void> {
	for (let dir = directory; ; dir = path.dirname(dir)) {
		try {
			await fs.rmdir(dir);
		} catch {
			return;
		}
		if (dir === pruneBoundary) return;
	}
}

/**
 * Count and size spills of any age in the folders of sessions in the sessions folder. The oldest date is the
 * earliest last use among sessions with spills. A session's last use is its newest mtime from its folder, its
 * transcript, or a regular transcript directly in a spill root.
 * Read only the folders of sessions in the sessions folder: read no transcript header and nothing outside the
 * sessions folder. Saved tool outputs in a Windows `%TEMP%/omp-local/<session id>` folder stay: neither counted
 * nor removed.
 */
export async function getArtifactCacheStats(
	sessionsDir: string,
): Promise<{ count: number; totalSize: number; oldestDate: Date | null }> {
	let count = 0;
	let totalSize = 0;
	let oldestDate: Date | null = null;
	for (const { spillDirs, lastUsed } of await collectSpillGroups(sessionsDir)) {
		const previousCount = count;
		for (const { spills } of spillDirs) {
			for (const spill of spills) {
				try {
					const stat = await fs.lstat(spill);
					if (!stat.isFile()) continue;
					count++;
					totalSize += stat.size;
				} catch {
					// Skip files removed or made inaccessible during the scan.
				}
			}
		}
		if (count > previousCount && (!oldestDate || lastUsed < oldestDate)) oldestDate = lastUsed;
	}
	return { count, totalSize, oldestDate };
}

/**
 * Remove and count spills of sessions whose last use is more than `daysOld` days old. A session's last use is
 * the newest mtime of its folder, its transcript, and regular transcripts directly in its spill roots.
 * Read only the folders of sessions in the sessions folder: read no transcript header and nothing outside the
 * sessions folder. Saved tool outputs in a Windows `%TEMP%/omp-local/<session id>` folder stay: neither counted
 * nor removed.
 * Keep other files. Remove only directories the clear leaves empty, up to the session folder.
 */
export async function clearArtifactCache(sessionsDir: string, daysOld: number = 30): Promise<{ removed: number }> {
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - daysOld);
	let removed = 0;
	for (const { spillDirs, lastUsed } of await collectSpillGroups(sessionsDir)) {
		if (lastUsed >= cutoff) continue;
		const changedDirs: Pick<SpillDir, "directory" | "pruneBoundary">[] = [];
		for (const { directory, spills, pruneBoundary } of spillDirs) {
			const previousCount = removed;
			for (const spill of spills) {
				try {
					await fs.unlink(spill);
					removed++;
				} catch {
					// Skip files that cannot be removed.
				}
			}
			if (removed > previousCount) changedDirs.push({ directory, pruneBoundary });
		}
		for (const { directory, pruneBoundary } of changedDirs) await pruneEmptySpillDirs(directory, pruneBoundary);
	}
	return { removed };
}
