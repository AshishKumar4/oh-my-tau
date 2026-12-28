/** What a phone can do on this PC outside a session: start, resume and end sessions, settings, account holds. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $which } from "@oh-my-pi/pi-utils";
import "../config/all-settings";
import { all, lookup } from "../config/registry";
import { Settings } from "../config/settings";
import { discoverAuthStorage } from "../sdk";
import { listRecentProjects, listRecentSessions, sessionDisplayName } from "../session/session-listing";
import { resolveRestartCmd } from "../subprocess/worker-client";

const REPORT_TIMEOUT_MS = 60_000;
const RECENT_LIMIT = 40;
/** tmux server that holds the sessions a phone starts: `tmux -L omp-remote attach` opens them on this PC. */
const TMUX_SOCKET = "omp-remote";

async function run(command: string[], cwd?: string): Promise<string> {
	const child = Bun.spawn(command, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: REPORT_TIMEOUT_MS,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(stderr.trim() || `${path.basename(command[0]!)} failed`);
	return stdout;
}

/** Run this omp's own command line, so the phone and the terminal go through the same code. */
export function omp(...args: string[]): Promise<string> {
	return run([...resolveRestartCmd(), ...args]);
}

export interface RecentWork {
	projects: { cwd: string; at: number }[];
	sessions: { sessionId: string; title: string; cwd: string; at: number }[];
}

/** Where a new session can start, and what can be resumed. */
export async function recentWork(): Promise<RecentWork> {
	const [projects, sessions] = await Promise.all([
		listRecentProjects(RECENT_LIMIT),
		listRecentSessions({ limit: RECENT_LIMIT }),
	]);
	return {
		projects: projects.map(({ cwd, latest }) => ({ cwd, at: latest.modified.getTime() })),
		sessions: sessions.map(info => ({
			sessionId: info.id,
			title: sessionDisplayName(info),
			cwd: info.cwd,
			at: info.modified.getTime(),
		})),
	};
}

/**
 * Start a terminal session in `cwd`, or resume `sessionId` there, and return its pid. It runs in tmux: it needs no
 * window, outlives this service, and can be opened on the PC. The user's login shell starts it, so its tools find the
 * same PATH as in a terminal.
 */
export async function startSession(cwd: string, sessionId?: string): Promise<number> {
	if (!path.isAbsolute(cwd) || !(await fs.stat(cwd).catch(() => undefined))?.isDirectory())
		throw new Error(`${cwd} is not a folder on this PC`);
	const tmux = $which("tmux");
	if (!tmux) throw new Error("Starting a session needs tmux on this PC");
	const shell = /\/(ba|z)?sh$/.test(Bun.env.SHELL ?? "") ? Bun.env.SHELL! : "/bin/sh";
	const session = [...resolveRestartCmd(), ...(sessionId ? ["--resume", sessionId] : [])];
	const start = [tmux, "-L", TMUX_SOCKET, "new-session", "-d", "-P", "-F", "#{pane_pid}", "-x", "140", "-y", "45"];
	const command = [...start, "-c", cwd, "--", shell, "-lic", 'exec "$@"', "omp", ...session];
	// Outside this service's own control group, or stopping the service would stop the sessions.
	const scope = $which("systemd-run");
	const output = await run(scope ? [scope, "--user", "--scope", "--quiet", "--collect", "--", ...command] : command);
	const pid = Number(output.trim());
	if (!Number.isInteger(pid) || pid <= 0) throw new Error("tmux did not start the session");
	return pid;
}

export interface SettingRow {
	id: string;
	type: string;
	label?: string;
	description?: string;
	tab?: string;
	group?: string;
	options?: readonly string[];
	/** Absent for a credential, which only says whether it is set. */
	value?: unknown;
	credential?: { set: boolean };
}

export async function listSettings(): Promise<SettingRow[]> {
	const settings = await Settings.loadReadOnly();
	return all().map(setting => {
		const { label, description, tab, group } = setting.ui ?? {};
		const value = setting.get(settings);
		return {
			id: setting.id,
			type: setting.type,
			label,
			description,
			tab,
			group,
			options: setting.enumValues,
			...(setting.isCredential ? { credential: { set: value !== undefined && value !== "" } } : { value }),
		};
	});
}

/** Save a global setting, or with null remove it, as `omp config` does. Credentials are typed on the PC only. */
export async function changeSetting(id: string, value: unknown): Promise<void> {
	const setting = lookup(id);
	if (!setting) throw new Error(`Unknown setting: ${id}`);
	if (setting.isCredential) throw new Error("Credentials can be changed only on the PC");
	const settings = await Settings.loadIsolated();
	if (value === null) setting.unset(settings);
	else setting.set(settings, setting.parse(typeof value === "string" ? value : JSON.stringify(value)));
	await settings.flush();
}

/** Set an account aside, or let sessions use it again. Its saved sign-in stays. */
export async function holdAccount(provider: string, credentialId: number, held: boolean): Promise<void> {
	const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
	try {
		if (!auth.credentials.list(provider).some(entry => entry.id === credentialId))
			throw new Error("This account is not stored any more");
		if (held) auth.holdCredential(provider, credentialId);
		else auth.releaseCredential(provider, credentialId);
	} finally {
		auth.close();
	}
}
