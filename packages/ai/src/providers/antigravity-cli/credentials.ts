/**
 * agy owns its Google sign-in. An OMP Antigravity account is an agy home (`--gemini-dir`) where
 * agy itself signed in, and where it keeps and refreshes its own token. OMP stores only the home's
 * id: it never reads, refreshes, stages or sends the token (Antigravity terms §6(a)).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as AIError from "../../error";
import type { OAuthCredentials } from "../../registry/oauth/types";
import { agyGeminiDir } from "./binary";

const PROVIDER = "antigravity-cli";
/** Prefix of the non-secret handle OMP stores in place of a token. */
const HOME_HANDLE_PREFIX = "agy-home:";
const HOME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** OMP's handle outlives any token agy holds: agy renews its own. */
const HANDLE_EXPIRES = 8.64e15;
// agy keeps its sign-in under app-data-dir, the antigravity-cli subdirectory of --gemini-dir.
const SIGN_IN_FILE = path.join("antigravity-cli", "antigravity-oauth-token");
// agy's own installed-application OAuth client, used only to recognize its sign-in URL.
export const AGY_OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";

function signInAgain(): AIError.OAuthError {
	return new AIError.OAuthError(
		"Antigravity CLI keeps its own sign-in; run /login antigravity-cli to sign in through agy",
		{ kind: "validation", provider: PROVIDER },
	);
}

/** The credential OMP stores for the agy home `home`: an id, never a secret. */
export function agyHomeCredentials(home: string): OAuthCredentials {
	if (!HOME_ID.test(home)) throw signInAgain();
	const handle = `${HOME_HANDLE_PREFIX}${home}`;
	return { access: handle, refresh: handle, expires: HANDLE_EXPIRES, accountId: home };
}

/**
 * The agy home a request's structured key names. A key carrying anything else (a token stored by
 * an earlier OMP) is refused, never passed on.
 */
export function agyHomeOf(apiKey: string): string {
	let token: unknown;
	try {
		const value: unknown = JSON.parse(apiKey);
		token = typeof value === "object" && value !== null && "token" in value ? value.token : undefined;
	} catch {
		throw signInAgain();
	}
	const home =
		typeof token === "string" && token.startsWith(HOME_HANDLE_PREFIX) ? token.slice(HOME_HANDLE_PREFIX.length) : "";
	if (!HOME_ID.test(home)) throw signInAgain();
	return home;
}

/** The `--gemini-dir` of the agy home `home`. */
export function agyHomeDirectory(home: string): string {
	if (!HOME_ID.test(home)) throw signInAgain();
	return path.join(agyGeminiDir(), home);
}

/** Whether agy completed a sign-in in `geminiDir`. The file is only looked up, never read. */
export async function agyHasSignedIn(geminiDir: string): Promise<boolean> {
	try {
		return (await fs.stat(path.join(geminiDir, SIGN_IN_FILE))).isFile();
	} catch {
		return false;
	}
}
