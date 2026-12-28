/**
 * agy accounts beside its own sign-in. agy signs each one in and keeps it in a home of its own; everything else that
 * makes up the user's agy (conversations, rules, settings) is shared with the normal home by links, so any account
 * can continue any conversation.
 */
import { lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import * as AIError from "../../error";
import type { OAuthController } from "../../registry/oauth/types";
import { agyAccountsDir, agyGeminiDir, agyLaunchEnv } from "./binary";
import { AGY_PROVIDER, agyAccountEmail, agyAccountMarker } from "./credentials";

/** Shared folders, created in the normal home when agy has not made them yet. */
const SHARED_FOLDERS = [
	"config",
	...["annotations", "brain", "conversations", "implicit", "knowledge", "mcp", "media_cas"].map(name =>
		path.join("antigravity-cli", name),
	),
];
/** Shared files; one the user does not have is a link to nothing until they create it. */
const SHARED_FILES = ["AGENTS.md", "GEMINI.md", "settings.json", path.join("antigravity-cli", "settings.json")];

/** The `--gemini-dir` of the account a stored marker names, ready for agy to start in. */
export function agyAccountHome(marker: string): string {
	const email = agyAccountEmail(marker);
	if (email === undefined) return agyGeminiDir();
	const home = path.join(agyAccountsDir(), email);
	linkSharedState(home);
	return home;
}

function linkSharedState(home: string): void {
	const shared = agyGeminiDir();
	mkdirSync(path.join(home, "antigravity-cli"), { recursive: true, mode: 0o700 });
	for (const name of SHARED_FOLDERS) {
		mkdirSync(path.join(shared, name), { recursive: true });
		link(path.join(shared, name), path.join(home, name));
	}
	for (const name of SHARED_FILES) link(path.join(shared, name), path.join(home, name));
}

/**
 * Point `file` at `target`. A program that saves a linked file by renaming leaves a copy in its place: relink it, in
 * one step, since other OMP processes start agy in the same home.
 */
function link(target: string, file: string): void {
	if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(file) === target) return;
	const fresh = `${file}.${crypto.randomUUID()}`;
	symlinkSync(target, fresh);
	renameSync(fresh, file);
}

/** Forget an added account: agy's sign-in for it goes, the shared conversations stay. */
export async function removeAgyAccount(marker: string): Promise<void> {
	const email = agyAccountEmail(marker);
	if (email !== undefined) await fs.rm(path.join(agyAccountsDir(), email), { recursive: true, force: true });
}

const SIGN_IN_URL = /https:\/\/accounts\.google\.com\/\S+(?=\s)/;
const SIGNED_IN = /^Logged in as (\S+@\S+?)\.?$/m;

/** Sign in through agy's own login; `home` is where agy keeps it, its normal one by default. Returns the email. */
async function runAgyLogin(binary: string, ctrl: OAuthController, home?: string): Promise<string> {
	const askCode = ctrl.onManualCodeInput ?? (() => ctrl.onPrompt?.({ message: "Paste the code Google shows:" }));
	const child = Bun.spawn([binary, "acp", "--login", ...(home ? ["--gemini-dir", home] : [])], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		signal: ctrl.signal,
		// OMP shows the link itself.
		env: { ...agyLaunchEnv(home ?? agyGeminiDir()), BROWSER: "true", DISPLAY: undefined, WAYLAND_DISPLAY: undefined },
	});
	try {
		let output = "";
		let asked = false;
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout) {
			output += decoder.decode(chunk, { stream: true });
			const url = asked ? undefined : SIGN_IN_URL.exec(output)?.[0];
			if (!url) continue;
			asked = true;
			ctrl.onAuth?.({ url, instructions: "Sign in with the Google account, then paste the code Google shows." });
			const code = await askCode(ctrl.signal);
			ctrl.signal?.throwIfAborted();
			child.stdin.write(`${code?.trim() ?? ""}\n`);
			await child.stdin.flush();
		}
		const status = await child.exited;
		ctrl.signal?.throwIfAborted();
		const email = SIGNED_IN.exec(output)?.[1];
		if (status !== 0 || !email) {
			const reason = output.trim().split("\n").at(-1) || `agy exited with code ${status}`;
			throw new AIError.OAuthError(`agy could not sign in: ${reason}`, {
				kind: "validation",
				provider: AGY_PROVIDER,
			});
		}
		return email;
	} finally {
		child.kill("SIGKILL");
	}
}

/** Sign agy itself in: the account in its normal home, which the user's own agy runs on too. */
export function signInAgy(binary: string, ctrl: OAuthController): Promise<string> {
	return runAgyLogin(binary, ctrl);
}

/** Sign one more Google account in. Returns the marker to store for it. */
export async function signInAgyAccount(binary: string, ctrl: OAuthController): Promise<string> {
	// agy names the account only once it is signed in.
	const home = path.join(agyAccountsDir(), `.sign-in-${crypto.randomUUID()}`);
	try {
		linkSharedState(home);
		const email = await runAgyLogin(binary, ctrl, home);
		const marker = agyAccountMarker(email);
		await removeAgyAccount(marker);
		await fs.rename(home, path.join(agyAccountsDir(), email.toLowerCase()));
		return marker;
	} finally {
		await fs.rm(home, { recursive: true, force: true }).catch(error => {
			if (!isEnoent(error)) throw error;
		});
	}
}
