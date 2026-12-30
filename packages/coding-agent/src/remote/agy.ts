/**
 * agy's Google accounts for a phone: what is left of each, signing in and out. agy does all of it, with its own
 * commands; nothing of a sign-in comes by here but the code Google shows to the user.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { agyAccountHome, signInAgy } from "@oh-my-pi/pi-ai/providers/antigravity-cli/accounts";
import {
	agyAccountsDir,
	agyLaunchEnv,
	agySignInScope,
	resolveAgyBinary,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import {
	AGY_PROVIDER,
	AGY_PROVIDER_MARKER,
	agyAccountEmail,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { loginRiskWarning } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthPrompt } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../config/settings";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import type { UsageAccount } from "./pc";

/** Google is asked for a quota at most this often, and only when a phone asks for it. */
const QUOTA_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 30_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const WINDOWS: Readonly<Record<string, string>> = { "5h": "5 hours", weekly: "week" };

type Facts = Pick<UsageAccount, "label" | "limits" | "problem">;

/** The part of `agy usage --json` that is read. */
interface QuotaReport {
	command?: { data?: { groups?: QuotaGroup[] } };
}

interface QuotaGroup {
	name?: string;
	buckets?: { name?: string; window?: string; remaining_fraction?: number; reset_time?: string }[];
}

interface SignIn {
	id: string;
	abort: AbortController;
	enterCode(code: string): void;
	done: Promise<string>;
}

/** agy's first group serves its own models; another one is for a family of others. */
function quotaLimits({ command }: QuotaReport): UsageAccount["limits"] {
	return (command?.data?.groups ?? []).flatMap(({ name = "", buckets = [] }, index) => {
		const family = name.replace(/ models$/i, "");
		return buckets
			.map(({ name: label = "", window = "", remaining_fraction: left, reset_time: reset }) => ({
				label: `${family} ${WINDOWS[window] ?? label}`,
				left: left === undefined ? undefined : Math.round(left * 1000) / 10,
				resetsAt: reset ? Date.parse(reset) : undefined,
				family: index > 0 ? family : undefined,
				window,
			}))
			.sort((a, b) => Number(b.window === "5h") - Number(a.window === "5h"))
			.map(({ window: _, ...limit }) => limit);
	});
}

/** Run agy on the account `marker` names. Most of its commands know no other account than that of the home folder. */
async function agy(marker: string, ...args: string[]): Promise<{ output: string; exitCode: number }> {
	const binary = await resolveAgyBinary();
	const accountHome = agyAccountHome(marker);
	const env = agyLaunchEnv(accountHome);
	const email = agyAccountEmail(marker);
	if (email !== undefined) {
		env.HOME = path.join(agyAccountsDir(), `.home-${email}`);
		const link = path.join(env.HOME, ".gemini");
		await fs.mkdir(env.HOME, { recursive: true, mode: 0o700 });
		if ((await fs.readlink(link).catch(() => undefined)) !== accountHome) {
			await fs.rm(link, { force: true });
			await fs.symlink(accountHome, link);
		}
	}
	const child = Bun.spawn([binary, ...args], {
		cwd: env.HOME,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: COMMAND_TIMEOUT_MS,
	});
	const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	return { output, exitCode };
}

async function readFacts(marker: string): Promise<Facts> {
	const status = await agy(marker, "login", "--status");
	const label = agyAccountEmail(marker) ?? /\S+@[\w.-]+\w/.exec(status.output)?.[0] ?? "agy";
	if (status.exitCode !== 0) return { label, limits: [], problem: "Signed out of Google" };
	const quota = await agy(marker, "usage", "--json");
	if (quota.exitCode !== 0) throw new Error(`agy usage exited with code ${quota.exitCode}`);
	return { label, limits: quotaLimits(JSON.parse(quota.output)) };
}

export class AgyAccounts {
	readonly #facts = new Map<string, { at: number; read: Promise<Facts> }>();
	#signIn: SignIn | undefined;

	/**
	 * What a phone shows of the account `marker` names; Google is asked again only once that is old, or once agy signed
	 * in again there: the marker of agy's own sign-in names whichever account the user signed agy in to last.
	 */
	async facts(marker: string): Promise<Facts> {
		const key = `${marker} ${agySignInScope(agyAccountHome(marker)) ?? "signed out"}`;
		const known = this.#facts.get(key);
		if (known && Date.now() - known.at < QUOTA_MS) return known.read;
		const read = readFacts(marker).catch(async error => {
			logger.debug("Could not read the quota of agy", { error: String(error) });
			// What was left before says more than nothing.
			return (await known?.read) ?? { label: agyAccountEmail(marker) ?? "agy", limits: [] };
		});
		this.#facts.set(key, { at: Date.now(), read });
		return read;
	}

	/**
	 * Begin to sign in: agy itself, or one more account beside it. The phone opens `url`; {@link enterCode} goes on
	 * with the code Google shows there. Until the user accepts what the login puts at risk, the answer is that warning.
	 */
	async signIn({
		add,
		accepted,
	}: {
		add: boolean;
		accepted: boolean;
	}): Promise<{ id: string; url: string } | { warning: string }> {
		const warning = loginRiskWarning(AGY_PROVIDER);
		if (warning && !accepted) return { warning };
		this.#signIn?.abort.abort();
		const abort = new AbortController();
		const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)]);
		const link = Promise.withResolvers<string>();
		const code = Promise.withResolvers<string>();
		signal.addEventListener("abort", () => code.reject(new Error("The sign-in was given up")), { once: true });
		const controller = {
			signal,
			onAuth: ({ url }: { url: string }) => link.resolve(url),
			onManualCodeInput: () => code.promise,
			onPrompt: async ({ riskAcknowledgement }: OAuthPrompt) => (riskAcknowledgement ? "yes" : add ? "add" : ""),
		};
		const work = async (): Promise<string> => {
			const email = add ? undefined : await signInAgy(await resolveAgyBinary(), controller);
			const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
			try {
				const before = new Set(auth.credentials.list(AGY_PROVIDER).map(({ id }) => id));
				await auth.oauth.login(AGY_PROVIDER, controller);
				const stored = auth.credentials.list(AGY_PROVIDER).findLast(({ id }) => !before.has(id))?.credential;
				return email ?? (stored?.type === "api_key" ? agyAccountEmail(stored.key) : undefined) ?? "The account";
			} finally {
				auth.close();
			}
		};
		const done = work().finally(() => this.#facts.clear());
		done.catch(error => link.reject(error));
		code.promise.catch(() => {});
		const id = crypto.randomUUID();
		this.#signIn = { id, abort, enterCode: code.resolve, done };
		return { id, url: await link.promise };
	}

	/** Finish the sign-in `id` with what the user pasted; returns the account's email. */
	async enterCode(id: string, code: string): Promise<{ label: string }> {
		const signIn = this.#signIn;
		if (signIn?.id !== id) throw new Error("This sign-in is over. Start again.");
		signIn.enterCode(code);
		try {
			return { label: await signIn.done };
		} finally {
			this.#signIn = undefined;
		}
	}

	/** Sign out of an account. An added one is forgotten; agy's own stays, to be signed in again. */
	async signOut(credentialId: number): Promise<void> {
		const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
		try {
			const credential = auth.credentials.list(AGY_PROVIDER).find(({ id }) => id === credentialId)?.credential;
			if (credential?.type !== "api_key") throw new Error("This account is not stored any more");
			if (credential.key !== AGY_PROVIDER_MARKER) {
				await auth.credentials.removeById(AGY_PROVIDER, credentialId);
			} else if ((await agy(credential.key, "logout")).exitCode !== 0) throw new Error("agy could not sign out");
		} finally {
			auth.close();
			this.#facts.clear();
		}
	}
}
