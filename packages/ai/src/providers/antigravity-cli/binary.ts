/** Managed agy releases, installed from Google's manifest without running its shell-profile installer. */
import { existsSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $env, $which, formatBytes, getAntigravityCliDir, isEnoent, logger, withFileLock } from "@oh-my-pi/pi-utils";
import type { FetchImpl } from "../../types";

const MANIFEST_BASE_URL = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Releases run to hundreds of MB, so only silence aborts a download; a total deadline would exclude slow links. */
const DOWNLOAD_STALL_MS = 60_000;
const operations = new Map<string, Promise<string>>();

interface ReleaseManifest {
	version: string;
	url: string;
	sha512: string;
}

interface InstallRecord {
	version: string;
	checkedAt: number;
	/** SHA-512 of the executable unpacked from the manifest-verified payload; reuse requires a match. */
	sha512?: string;
}

/** SHA-256 of the agy builds the removed Neon checkpoint patch produced (1.5.13, 1.5.14, 1.5.17). */
const PATCHED_AGY_SHA256: ReadonlySet<string> = new Set([
	"e9ab68274ace79139db583a8cf65e0524ccccfa55ffdfab6f15d9e2f351c8972",
	"79699fa87fb5fda35ee8137d35732a490c91e4c9c1e779c48271b28d47401ebd",
	"f1bd1224c272d5d853d5e4707ea457590fe816e3eda001aa2cd09e4780374bd7",
]);

interface Digests {
	sha256: string;
	sha512: string;
}

/** Digests by file, valid while the file's identity, size and modification time hold. */
const digestCache = new Map<string, { stamp: string; digests: Digests }>();

async function digestsOf(file: string): Promise<Digests> {
	const stat = await fs.stat(file);
	const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
	const cached = digestCache.get(file);
	if (cached?.stamp === stamp) return cached.digests;
	const sha256 = new Bun.CryptoHasher("sha256");
	const sha512 = new Bun.CryptoHasher("sha512");
	for await (const chunk of Bun.file(file).stream()) {
		sha256.update(chunk);
		sha512.update(chunk);
	}
	const digests = { sha256: sha256.digest("hex"), sha512: sha512.digest("hex") };
	digestCache.set(file, { stamp, digests });
	return digests;
}

/** Refuses a known patched agy build at `file`; every executable OMP starts passes through here. */
async function assertStockAgy(file: string, patched: ReadonlySet<string>): Promise<Digests> {
	const digests = await digestsOf(file);
	if (patched.has(digests.sha256)) {
		throw new Error(`Antigravity CLI at ${file} is a patched build; reinstall Google's stock agy`);
	}
	return digests;
}

/**
 * agy's normal home, its `--gemini-dir` default (`.gemini` under the user's home). OMP shares it
 * with the user's own agy: the sign-in agy keeps there is the one OMP runs on.
 */
export function agyGeminiDir(): string {
	return path.join(os.homedir(), ".gemini");
}

/** Homes of the accounts added beside agy's own sign-in, one folder each. */
export function agyAccountsDir(): string {
	return path.join(getAntigravityCliDir(), "accounts");
}

/**
 * The copy of its sign-in agy keeps outside the system keyring. A sign-in made by an agy that cannot reach the
 * keyring lands only here, while the keyring still holds the previous account; from then on every sign-in and token
 * refresh writes it, and signing out deletes it. So while it exists it is never older than the keyring. OMP looks
 * only at whether it exists.
 */
function agySignInFile(geminiDir: string): string {
	return path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token-unified");
}

/**
 * When agy signed in to the account it has in `geminiDir`: agy creates its `antigravity-unified-session` marker then,
 * removes it on sign-out, and leaves it alone on a token refresh. Undefined while agy is signed out.
 */
export function agySignedInAtMs(geminiDir: string): number | undefined {
	return statSync(path.join(geminiDir, "antigravity-unified-session"), { throwIfNoEntry: false })?.mtimeMs;
}

/**
 * Identifies the sign-in agy has now in `geminiDir`, without reading a credential. A process started earlier keeps
 * the account it started on, so a changed value means it may run on an account the user has left. Undefined while
 * agy is signed out. It names when agy signed in, and which copy of the sign-in is current (see
 * {@link agySignInFile}).
 */
export function agySignInScope(geminiDir: string): string | undefined {
	const signedInAt = agySignedInAtMs(geminiDir);
	if (signedInAt === undefined) return undefined;
	return `${signedInAt} ${existsSync(agySignInFile(geminiDir)) ? "file" : "keyring"}`;
}

/** agy's default auto-compaction threshold under OMP: a share of the model's window. */
export const AGY_AUTO_COMPACT_DEFAULT = "90%";

/**
 * The variables agy reads as "this is an SSH session". With any of them set, agy keeps its sign-in
 * in a separate file store that a sign-in made in a desktop terminal never reaches.
 */
const AGY_SSH_SESSION_VARIABLES = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"] as const;

/** A session bus address nothing listens on: agy finds no keyring there and reads its sign-in file. */
const NO_SESSION_BUS = "unix:path=/nonexistent";

/**
 * The environment every agy process OMP starts runs with: OMP's own, plus settings agy reads.
 * - SSH session variables are dropped: agy runs as a child of OMP on this machine, and a terminal
 *   (often tmux) can keep them long after its SSH connection ended. Without them, every OMP session
 *   uses the sign-in that `agy` keeps on this machine, whatever terminal OMP started from.
 * - `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` for an added account: agy has one keyring entry for all its homes, so only a
 *   file in the account's own home keeps the sign-ins apart.
 * - While agy's sign-in file exists, Linux agy gets no session bus: it would read the keyring first, which can
 *   still hold the account the user left (see {@link agySignInFile}).
 * - `AGY_CLI_DISABLE_AUTO_UPDATE`: the user's agy, or OMP's managed install, updates on its own.
 * - `AGY_CLI_AUTO_COMPACT_OVERRIDE`: agy's own compaction threshold, `90%` unless the user set it.
 */
export function agyLaunchEnv(
	geminiDir: string,
	base: Record<string, string | undefined> = Bun.env,
): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...base,
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		AGY_CLI_AUTO_COMPACT_OVERRIDE: base.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? AGY_AUTO_COMPACT_DEFAULT,
	};
	for (const name of AGY_SSH_SESSION_VARIABLES) delete env[name];
	if (path.dirname(geminiDir) === agyAccountsDir()) {
		env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
	} else if (process.platform === "linux" && existsSync(agySignInFile(geminiDir))) {
		env.DBUS_SESSION_BUS_ADDRESS = NO_SESSION_BUS;
	}
	return env;
}

/** Where to sign in so OMP's agy, launched with {@link agyLaunchEnv}, finds the sign-in. */
export function agySignInHint(binary = "agy"): string {
	return `Run \`${binary}\` in a desktop terminal on this machine and sign in with Google; an agy started over SSH keeps a separate sign-in that OMP does not use.`;
}

/**
 * Resolves `PI_AGY_PATH`, the user's `agy` on PATH, or a managed install, refusing a known patched
 * build on every path; managed installs check for updates at most daily.
 */
export async function resolveAgyBinary(
	fetchImpl: FetchImpl = fetch,
	patched: ReadonlySet<string> = PATCHED_AGY_SHA256,
): Promise<string> {
	// The user's own agy owns the shared home; an older managed release must not write into it.
	const chosen = $env.PI_AGY_PATH || $which("agy");
	if (chosen) {
		// One absolute path, resolved against OMP's cwd: the bytes verified are the bytes spawned,
		// whatever cwd the session spawns agy from.
		const binary = path.resolve(chosen);
		await assertStockAgy(binary, patched);
		return binary;
	}
	return ensureAgyInstalled(path.join(getAntigravityCliDir(), "bin"), fetchImpl, patched);
}

/** Whether `binary` is the executable `record` installed: unpatched, with the digest recorded at install. */
async function isVerifiedRelease(
	binary: string,
	record: InstallRecord,
	patched: ReadonlySet<string>,
): Promise<boolean> {
	if (!record.sha512 || !(await Bun.file(binary).exists())) return false;
	return (await assertStockAgy(binary, patched)).sha512 === record.sha512;
}

/** Installs a verified release into `directory`; versioned paths keep running processes valid during updates. */
export async function ensureAgyInstalled(
	directory: string,
	fetchImpl: FetchImpl = fetch,
	patched: ReadonlySet<string> = PATCHED_AGY_SHA256,
): Promise<string> {
	const record = await readRecord(directory);
	const installed = record ? releasePath(directory, record.version) : undefined;
	if (record && installed && (await isVerifiedRelease(installed, record, patched))) {
		if (Date.now() - record.checkedAt >= UPDATE_INTERVAL_MS && !operations.has(directory)) {
			void updateAgyBinary(directory, fetchImpl, patched).catch(error => {
				logger.warn("Antigravity CLI update failed; retaining installed version", { error: String(error) });
			});
		}
		return installed;
	}
	return updateAgyBinary(directory, fetchImpl, patched);
}

/** Google's manifest platform key, including Alpine's musl userland. */
export async function agyPlatformKey(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): Promise<string> {
	const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
	if (!cpu) throw new Error(`Antigravity CLI has no release for ${platform}/${arch}`);
	switch (platform) {
		case "darwin":
			return `darwin_${cpu}`;
		case "win32":
			return `windows_${cpu}`;
		case "android":
			return `android_${cpu}`;
		case "linux": {
			const loader = `/lib/libc.musl-${cpu === "amd64" ? "x86_64" : "aarch64"}.so.1`;
			return `linux_${cpu}${(await Bun.file(loader).exists()) ? "_musl" : ""}`;
		}
		default:
			throw new Error(`Antigravity CLI has no release for ${platform}/${arch}`);
	}
}

function releasePath(directory: string, version: string): string {
	return path.join(directory, version, process.platform === "win32" ? "agy.exe" : "agy");
}

function isReleaseVersion(value: unknown): value is string {
	return typeof value === "string" && /^[0-9][a-zA-Z0-9._-]*$/.test(value);
}

/** Refreshes an expired installation check, coalescing callers and retaining old releases on failure. */
export function updateAgyBinary(
	directory: string,
	fetchImpl: FetchImpl = fetch,
	patched: ReadonlySet<string> = PATCHED_AGY_SHA256,
): Promise<string> {
	const running = operations.get(directory);
	if (running) return running;
	const operation = install(directory, fetchImpl, patched).finally(() => operations.delete(directory));
	operations.set(directory, operation);
	return operation;
}

async function install(directory: string, fetchImpl: FetchImpl, patched: ReadonlySet<string>): Promise<string> {
	await fs.mkdir(directory, { recursive: true });
	return withFileLock(
		path.join(directory, "install"),
		async () => {
			const previous = await readRecord(directory);
			if (previous && Date.now() - previous.checkedAt < UPDATE_INTERVAL_MS) {
				const binary = releasePath(directory, previous.version);
				if (await isVerifiedRelease(binary, previous, patched)) return binary;
			}
			const platform = await agyPlatformKey();
			const response = await fetchImpl(`${MANIFEST_BASE_URL}/${platform}.json`, {
				signal: AbortSignal.timeout(30_000),
			});
			if (!response.ok) throw new Error(`Antigravity CLI manifest request failed: HTTP ${response.status}`);
			const value: unknown = await response.json();
			if (!isManifest(value)) throw new Error("Malformed Antigravity CLI release manifest");
			const url = new URL(value.url);
			if (url.protocol !== "https:" || url.hostname !== "storage.googleapis.com") {
				throw new Error("Antigravity CLI manifest did not reference Google's HTTPS release storage");
			}
			const binary = releasePath(directory, value.version);
			// A release on disk is reused only when it is the very executable this record installed.
			const current = previous?.version === value.version && (await isVerifiedRelease(binary, previous, patched));
			let sha512 = previous?.sha512;
			if (!current) {
				const payload = await download(url, value.sha512, fetchImpl);
				const staging = `${binary}.${crypto.randomUUID()}.tmp`;
				try {
					if (url.pathname.endsWith(".tar.gz")) {
						const files = await new Bun.Archive(payload).files();
						const executable = files.get("antigravity");
						if (!executable) throw new Error("Antigravity CLI archive has no antigravity executable");
						await Bun.write(staging, executable);
					} else {
						await Bun.write(staging, payload);
					}
					await fs.chmod(staging, 0o755);
					sha512 = (await assertStockAgy(staging, patched)).sha512;
					await fs.rename(staging, binary);
				} finally {
					await fs.rm(staging, { force: true });
				}
			}
			const record: InstallRecord = { version: value.version, checkedAt: Date.now(), ...(sha512 && { sha512 }) };
			const stagedRecord = path.join(directory, `install.${crypto.randomUUID()}.json`);
			try {
				await Bun.write(stagedRecord, JSON.stringify(record));
				await fs.rename(stagedRecord, path.join(directory, "install.json"));
			} finally {
				await fs.rm(stagedRecord, { force: true });
			}
			return binary;
		},
		{ retries: 1800, retryDelayMs: 100 },
	);
}

/** Fetches and SHA-512-verifies a release, aborting when no bytes arrive for `DOWNLOAD_STALL_MS`. */
async function download(url: URL, sha512: string, fetchImpl: FetchImpl): Promise<Uint8Array> {
	const stall = new AbortController();
	const timer = setTimeout(() => stall.abort(), DOWNLOAD_STALL_MS);
	let received = 0;
	let total = 0;
	try {
		const response = await fetchImpl(url, { signal: stall.signal });
		if (!response.ok) throw new Error(`Antigravity CLI download failed: HTTP ${response.status}`);
		if (!response.body) throw new Error("Antigravity CLI download returned no body");
		total = Number(response.headers.get("content-length")) || 0;
		const hasher = new Bun.CryptoHasher("sha512");
		const chunks: Uint8Array[] = [];
		for await (const chunk of response.body) {
			timer.refresh();
			hasher.update(chunk);
			chunks.push(chunk);
			received += chunk.byteLength;
		}
		if (hasher.digest("hex") !== sha512.toLowerCase())
			throw new Error("Antigravity CLI download failed its SHA-512 check");
		return Bun.concatArrayBuffers(chunks, Infinity, true);
	} catch (error) {
		if (!stall.signal.aborted) throw error;
		const progress = total ? `${formatBytes(received)} of ${formatBytes(total)}` : formatBytes(received);
		throw new Error(`Antigravity CLI download stalled: no data for ${DOWNLOAD_STALL_MS / 1000}s after ${progress}`);
	} finally {
		clearTimeout(timer);
	}
}

async function readRecord(directory: string): Promise<InstallRecord | undefined> {
	try {
		const value: unknown = await Bun.file(path.join(directory, "install.json")).json();
		if (
			value &&
			typeof value === "object" &&
			"version" in value &&
			isReleaseVersion(value.version) &&
			"checkedAt" in value &&
			typeof value.checkedAt === "number"
		) {
			const sha512 = "sha512" in value && typeof value.sha512 === "string" ? value.sha512 : undefined;
			return { version: value.version, checkedAt: value.checkedAt, ...(sha512 && { sha512 }) };
		}
		return undefined;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function isManifest(value: unknown): value is ReleaseManifest {
	return (
		!!value &&
		typeof value === "object" &&
		"version" in value &&
		isReleaseVersion(value.version) &&
		"url" in value &&
		typeof value.url === "string" &&
		"sha512" in value &&
		typeof value.sha512 === "string" &&
		/^[a-fA-F0-9]{128}$/.test(value.sha512)
	);
}
