/**
 * Codex on an account of Omoi Agent's: a `CODEX_HOME` of the account's own whose auth.json holds its access token and
 * no refresh token, and everything else of the user's own Codex home linked: config, AGENTS.md, skills, prompts,
 * conversations and their index. So each account sees every conversation, and moving between accounts keeps them.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils";
import type { Account } from "./accounts";

/** What stays the account's own: its sign-in, and the models its plan offers. */
const PRIVATE: Record<string, true> = { "auth.json": true, "auth.lock": true };
const MODELS_CACHE = /^models_cache(\.[^.]+)?\.json$/;
/** Codex's databases: every home opens the user's own in place (`CODEX_SQLITE_HOME`), never through a link. */
const DATABASE = /\.sqlite(-wal|-shm|-journal)?$/;
/** What each process keeps for itself: its logs and its scratch. */
const LOCAL: Record<string, true> = { log: true, logs: true, tmp: true, ".tmp": true };
/** Folders the user's home shares even before Codex made them there. */
const SHARED_FOLDERS = ["sessions", "archived_sessions", "skills", "prompts", "shell_snapshots", "thread-writer-locks"];

/** The user's own Codex home, whose sign-in Codex runs on when Omoi Agent has no account of it. */
export function userCodexHome(): string {
	return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

/** Homes of the accounts of Omoi Agent that Codex runs on, one folder each. */
function accountHomes(): string {
	return path.join(getBaseConfigRoot(), "agents", "codex", "accounts");
}

/**
 * What a Codex process on `home` needs beside it: on an account's home, the user's databases, and the account's
 * sign-in read from its file and from nowhere else.
 */
export function codexLaunch(home: string | undefined): {
	env: Record<string, string>;
	args: string[];
	onAccount: boolean;
} {
	if (home === undefined || path.resolve(home) === path.resolve(userCodexHome()))
		return { env: {}, args: [], onAccount: false };
	return {
		onAccount: true,
		env: { CODEX_SQLITE_HOME: userCodexHome() },
		// The user's config may keep sign-ins in the system keyring; an account's home keeps its own in auth.json.
		args: ["-c", 'cli_auth_credentials_store="file"'],
	};
}

/** The account's home, linked to the user's, with its access token written in. */
export async function codexHomeFor(account: Account): Promise<string> {
	const home = path.join(accountHomes(), String(account.id));
	await fsp.mkdir(home, { recursive: true, mode: 0o700 });
	await linkShared(home);
	await writeCodexAuth(home, account);
	return home;
}

/**
 * The account's sign-in as Codex reads it, written whole in one step: the access token, in place of Codex's ID token
 * too (it reads the same claims from both), and an empty refresh token, as the refresh token never leaves Omoi Agent's
 * store. Codex reads the file again as it runs.
 */
export async function writeCodexAuth(home: string, account: Account): Promise<void> {
	const auth = {
		auth_mode: "chatgpt",
		OPENAI_API_KEY: null,
		tokens: {
			id_token: account.secret,
			access_token: account.secret,
			refresh_token: "",
			account_id: account.accountId ?? null,
		},
		last_refresh: new Date().toISOString(),
	};
	const next = path.join(home, `auth.json.${crypto.randomUUID()}`);
	await fsp.writeFile(next, JSON.stringify(auth), { mode: 0o600 });
	await fsp.rename(next, path.join(home, "auth.json"));
}

async function linkShared(home: string): Promise<void> {
	const shared = userCodexHome();
	await fsp.mkdir(shared, { recursive: true, mode: 0o700 });
	for (const folder of SHARED_FOLDERS) await fsp.mkdir(path.join(shared, folder), { recursive: true });
	for (const name of await fsp.readdir(shared)) {
		if (Object.hasOwn(PRIVATE, name) || Object.hasOwn(LOCAL, name) || MODELS_CACHE.test(name) || DATABASE.test(name))
			continue;
		link(path.join(shared, name), path.join(home, name));
	}
}

/**
 * Points `file` at `target`, in one step: a program that saves a linked file by renaming leaves a copy in its place,
 * which is linked again at the next start.
 */
function link(target: string, file: string): void {
	if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() && fs.readlinkSync(file) === target) return;
	const fresh = `${file}.${crypto.randomUUID()}`;
	fs.symlinkSync(target, fresh);
	fs.renameSync(fresh, file);
}
