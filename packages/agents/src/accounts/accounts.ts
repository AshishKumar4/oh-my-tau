/**
 * The account a session of another agent runs on: an account of Omoi Agent's store, picked by the store's own
 * selection as for a session of Omoi Agent (its holds, blocks and order, and the account the session kept), or the
 * program's own sign-in where the store serves none. The store renews each token; its refresh token never leaves it.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";

/** An account of Omoi Agent's store, as the session runs on it now. */
export interface Account {
	readonly provider: string;
	/** Its row in the store. */
	readonly id: number;
	/** Who it is, as the chat names it. */
	readonly label: string;
	/** What the program runs on: an OAuth access token, or the key stored for the account. */
	readonly secret: string;
	/** When the access token runs out, epoch ms; undefined for a key. */
	readonly expires?: number;
	/** The provider's own id of the account, where it has one. */
	readonly accountId?: string;
}

/** How long before a token runs out the session renews it: a turn running then has that long to end first. */
export const RENEW_BEFORE_MS = 5 * 60_000;

/** A token renewed before its time: `refused` is the one the provider refused, when it did. */
export interface Renewal {
	readonly refused?: string;
}

/** The account met its limit: whether another one serves now, else when the first one serves again. */
export type LimitMove = { readonly moved: true } | { readonly moved: false; readonly until?: number };

/** The accounts of one provider for one session, which keeps the one it was given as Omoi Agent's sessions do. */
export class SessionAccounts {
	readonly #auth: AuthStorage;
	readonly #provider: string;
	readonly #sessionId: string;

	constructor(auth: AuthStorage, provider: string, sessionId: string) {
		this.#auth = auth;
		this.#provider = provider;
		this.#sessionId = sessionId;
	}

	/**
	 * The account to run on now, its token renewed first when it runs out soon; undefined where the store serves no
	 * account of the provider (none stored, all held or set aside, or a key from the environment or config serves it).
	 * With `model`, the store's holds of that model's family count too. With `renew`, the token is renewed now: ahead
	 * of its end, or in place of the one the provider refused.
	 */
	async pick(renew?: Renewal, model?: string): Promise<Account | undefined> {
		const resolved = await this.#auth.keys.getWithCredential(this.#provider, this.#sessionId, {
			...(model !== undefined && { modelId: model }),
			...(renew && { forceRefresh: true }),
			...(renew?.refused !== undefined && { refreshReason: "auth-recovery", rejectedAccessToken: renew.refused }),
		});
		if (resolved?.credentialId === undefined) return undefined;
		const row = this.#auth.credentials.list(this.#provider).find(stored => stored.id === resolved.credentialId);
		if (!row) return undefined;
		const { credential } = row;
		if (credential.type === "api_key") {
			return { provider: this.#provider, id: row.id, label: `${this.#provider} #${row.id}`, secret: credential.key };
		}
		return {
			provider: this.#provider,
			id: row.id,
			label: credential.email ?? credential.accountId ?? `${this.#provider} #${row.id}`,
			secret: resolved.oauthAccess ?? credential.access,
			expires: credential.expires,
			...(credential.accountId !== undefined && { accountId: credential.accountId }),
		};
	}

	/** Whether the store keeps accounts of the provider at all: without any, the program runs on its own sign-in. */
	keeps(): boolean {
		return this.#auth.credentials.has(this.#provider);
	}

	/** `account` met its limit: the store sets it aside as it does for Omoi Agent's sessions. */
	async reached(account: Account, message: string, until: number | undefined): Promise<LimitMove> {
		const marked = await this.#auth.limits.markReached(this.#provider, this.#sessionId, {
			credentialId: account.id,
			errorMessage: message,
			...(until !== undefined && { retryAfterMs: Math.max(0, until - Date.now()), providerTimed: true }),
		});
		if (marked.switched) return { moved: true };
		const first = [marked.retryAtMs, marked.blockedUntilMs].filter(at => at !== undefined);
		return { moved: false, ...(first.length > 0 && { until: Math.min(...first) }) };
	}
}
