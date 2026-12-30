/**
 * Adding an account from a phone or the apps: the providers `/login` offers, and the same sign-in it runs, its
 * questions going to the client as steps and what the user types coming back as answers. No key or token ever goes
 * to a client or a log.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { OAuthLoginController } from "@oh-my-pi/pi-ai/auth/types";
import { signInAgy } from "@oh-my-pi/pi-ai/providers/antigravity-cli/accounts";
import { resolveAgyBinary } from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { AGY_PROVIDER } from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { ANTHROPIC_WORKSPACES_URL, resolveAnthropicKeyWorkspace } from "@oh-my-pi/pi-ai/registry/api-key-validation";
import {
	getOAuthCredentialProvider,
	getOAuthProviders,
	isLoginListed,
	loginRiskWarning,
} from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthPrompt } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { buildAnthropicAuthConfig } from "@oh-my-pi/pi-ai/utils/anthropic-auth";
import { toError } from "@oh-my-pi/pi-utils";
import { Settings } from "../config/settings";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";

/** How long a sign-in may wait on the user before it is given up. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const PASTE = "Paste the code, or the address the browser ended on (an error page too), here.";

export interface Provider {
	id: string;
	name: string;
	/** A sign-in through a page, a code or a device code. */
	signIn: true;
	/** A plain API key too, into the provider's key pool. */
	key: boolean;
	/** What the sign-in puts at risk; an `add` goes on only once the user accepted it. */
	warning?: string;
}

export type SignInStep =
	| { kind: "open"; url: string; instructions?: string }
	| { kind: "progress"; message: string }
	| { kind: "paste"; message: string }
	| { kind: "ask"; message: string; placeholder?: string; secret?: boolean; allowEmpty?: boolean; choices?: string[] }
	| { kind: "done"; account: { provider: string; credentialId?: number; label: string } }
	| { kind: "failed"; reason: string };

/** What signing in to `provider` puts at risk, which the user accepts before it starts. */
export function warningOf(provider: string): string | undefined {
	return loginRiskWarning(provider);
}

/** The providers `/login` offers, with what signing in to each puts at risk. */
export async function listProviders(): Promise<Provider[]> {
	const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
	try {
		return getOAuthProviders()
			.filter(provider => isLoginListed(provider, auth.credentials))
			.map(({ id, name, acceptsApiKey }): Provider => {
				const warning = warningOf(id);
				return { id, name, signIn: true, key: acceptsApiKey === true, ...(warning ? { warning } : {}) };
			});
	} finally {
		auth.close();
	}
}

/** Sign out of one stored account, as /logout's disconnect does. */
export async function signOut(provider: string, credentialId: number): Promise<void> {
	const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
	try {
		// An account another process stored is found, not reported missing.
		await auth.credentials.reload();
		if (!(await auth.oauth.signOut(provider, credentialId)).removed)
			throw new Error("This account is not stored any more");
	} finally {
		auth.close();
	}
}

/** One sign-in a client runs: the flow's questions go out as numbered steps, the user's answers come back by number. */
export class SignIn {
	readonly id = crypto.randomUUID();
	readonly #abort = new AbortController();
	readonly signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)]);
	readonly #send: (n: number, step: SignInStep) => void;
	readonly #waiting = new Map<number, PromiseWithResolvers<string>>();
	#n = 0;

	constructor(send: (n: number, step: SignInStep) => void) {
		this.#send = send;
	}

	show(step: SignInStep): void {
		this.#send(++this.#n, step);
	}

	/** Show `step` and wait for what the user types for it; a flow that stops waiting aborts `signal`. */
	ask(step: Extract<SignInStep, { kind: "paste" | "ask" }>, signal?: AbortSignal): Promise<string> {
		const stop = AbortSignal.any(signal ? [this.signal, signal] : [this.signal]);
		if (stop.aborted) return Promise.reject(new Error("The sign-in was given up"));
		const n = ++this.#n;
		const answer = Promise.withResolvers<string>();
		const giveUp = () => answer.reject(new Error("The sign-in was given up"));
		stop.addEventListener("abort", giveUp, { once: true });
		this.#waiting.set(n, answer);
		this.#send(n, step);
		return answer.promise.finally(() => {
			this.#waiting.delete(n);
			stop.removeEventListener("abort", giveUp);
		});
	}

	/** What the user typed for step `n`. */
	reply(n: number, text: string): void {
		const answer = this.#waiting.get(n);
		if (!answer) throw new Error("Nothing waits for this answer now");
		answer.resolve(text);
	}

	cancel(): void {
		this.#abort.abort();
	}

	/** The callbacks `/login` gives a flow, each passed on as a step. A browser-cookie login needs the PC's own browser. */
	controller(accepted: boolean): OAuthLoginController {
		return {
			signal: this.signal,
			onAuth: ({ url, instructions }) => this.show({ kind: "open", url, ...(instructions ? { instructions } : {}) }),
			onProgress: message => this.show({ kind: "progress", message }),
			// Asked for any provider: a phone cannot reach a callback on the PC's localhost, but can paste where it ended.
			onManualCodeInput: signal => this.ask({ kind: "paste", message: PASTE }, signal),
			onPrompt: async ({ message, placeholder, secret, allowEmpty, riskAcknowledgement }: OAuthPrompt) => {
				if (riskAcknowledgement) return accepted ? "yes" : "";
				return this.ask({
					kind: "ask",
					message,
					...(placeholder ? { placeholder } : {}),
					...(secret ? { secret } : {}),
					...(allowEmpty ? { allowEmpty } : {}),
				});
			},
			onBrowserSession: async () => {
				throw new Error("This sign-in finishes in a browser on the PC: run /login there");
			},
		};
	}
}

type Added = Extract<SignInStep, { kind: "done" }>["account"];

/**
 * End `flow` with the account `work` added, or with why it could not. Given up or timed out, it ends then, also when
 * the provider's flow does not heed its signal: the storage it would add the account to is closed under it.
 */
async function settle(flow: SignIn, work: (auth: AuthStorage) => Promise<Added>): Promise<void> {
	const givenUp = Promise.withResolvers<never>();
	// Given up while the storage is still being opened, nothing races it yet: the flow's own check says so then.
	givenUp.promise.catch(() => {});
	const giveUp = () => givenUp.reject(new Error("The sign-in was given up"));
	flow.signal.addEventListener("abort", giveUp, { once: true });
	try {
		flow.signal.throwIfAborted();
		const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
		try {
			const adding = work(auth);
			// What it does once the flow ended is no longer the flow's to tell.
			adding.catch(() => {});
			flow.show({ kind: "done", account: await Promise.race([adding, givenUp.promise]) });
		} finally {
			auth.close();
		}
	} catch (error) {
		flow.show({ kind: "failed", reason: flow.signal.aborted ? "The sign-in was given up" : toError(error).message });
	} finally {
		flow.signal.removeEventListener("abort", giveUp);
	}
}

/**
 * Run a sign-in to `provider` as `/login` does, and end it with its `done` or `failed` step. For agy, `own` signs agy
 * itself in again (the account it runs on for everyone); otherwise one more Google account is added beside it.
 */
export function runSignIn(
	flow: SignIn,
	provider: string,
	{ accepted, own }: { accepted: boolean; own: boolean },
): Promise<void> {
	return settle(flow, async auth => {
		const storedAs = getOAuthCredentialProvider(provider);
		const before = new Set(auth.credentials.list(storedAs).map(({ id }) => id));
		const controller = flow.controller(accepted);
		let label: string | undefined;
		if (provider === AGY_PROVIDER) {
			if (own) label = await signInAgy(await resolveAgyBinary(), controller);
			// agy's own login asks whether to take agy's sign-in or add one more; the phone said which.
			const answer = own ? "" : "add";
			await auth.oauth.login(provider, {
				...controller,
				onPrompt: async prompt => (prompt.riskAcknowledgement ? (accepted ? "yes" : "") : answer),
			});
		} else {
			const identity = await auth.oauth.login(provider, controller);
			label = identity?.email ?? identity?.orgName ?? identity?.accountId;
		}
		const added = auth.credentials.list(storedAs).findLast(({ id }) => !before.has(id));
		return { provider: storedAs, ...(added ? { credentialId: added.id } : {}), label: label ?? provider };
	});
}

/** Add an API key to `provider`'s key pool. An Anthropic key that names no workspace asks for one, as `/login` does. */
export function runAddKey(flow: SignIn, provider: string, key: string): Promise<void> {
	return settle(flow, async auth => {
		const storedAs = getOAuthCredentialProvider(provider);
		const trimmed = key.trim();
		if (!trimmed) throw new Error("No API key was entered");
		const scope =
			storedAs === "anthropic"
				? await resolveAnthropicKeyWorkspace(
						trimmed,
						{
							pick: async workspaces => {
								const choices = workspaces.map(({ id, name }) => `${name} (${id})`);
								const choice = await flow.ask({
									kind: "ask",
									message: "This key is not scoped to a workspace. Pick the one its requests use",
									choices,
								});
								return workspaces[choices.indexOf(choice)]?.id;
							},
							ask: () =>
								flow.ask({
									kind: "ask",
									message: `This key is not scoped to a workspace and may not list them. Workspace ID (wrkspc_…), from ${ANTHROPIC_WORKSPACES_URL}:`,
								}),
						},
						{ baseUrl: buildAnthropicAuthConfig(trimmed).baseUrl, signal: flow.signal },
					)
				: {};
		if (!scope) throw new Error("No workspace was chosen; the key was not added");
		flow.signal.throwIfAborted();
		const row = await auth.credentials.addApiKey(storedAs, trimmed, scope);
		return { provider: storedAs, credentialId: row.id, label: "API key" };
	});
}
