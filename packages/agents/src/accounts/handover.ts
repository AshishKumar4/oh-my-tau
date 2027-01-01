/**
 * How each program takes the session's account: Codex in a home of the account's own, agy in the home Omoi Agent
 * signed the account in, every other one by the access token it asks for. The store is asked again before every turn
 * and at each start, so the program runs on what the store serves then: its holds, blocks and limits hold here too.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { agyAccountHome } from "@oh-my-pi/pi-ai/providers/antigravity-cli/accounts";
import type { AgentKind, AgentStart } from "../agent";
import { type Account, type LimitMove, RENEW_BEFORE_MS, type Renewal, SessionAccounts } from "./accounts";
import { codexHomeFor } from "./codex";

/** What the session asks of its accounts. */
export interface AccountsInUse {
	/** The account the program runs on since it last started, by its row; undefined on its own sign-in. */
	readonly current: { readonly id: number; readonly label: string } | undefined;
	/** When the program has to start again on a renewed token, epoch ms; undefined when it renews by itself. */
	readonly renewAt: number | undefined;
	/**
	 * Which account the store serves the next turn of `model` now: the one the program runs on, another one (the
	 * program starts again on it), or none while the store keeps accounts of the program's provider.
	 */
	serves(model: string | undefined): Promise<"same" | "other" | "none">;
	/** The account the program runs on met its limit. */
	reached(message: string, until: number | undefined): Promise<LimitMove>;
	/** The next start takes a renewed token: ahead of the token's end, or in place of one the provider refused. */
	renew(refused: boolean): void;
	/** Every token handed to the program so far: the session cuts each out of whatever it writes or tells. */
	readonly secrets: readonly string[];
}

export interface Handover extends AccountsInUse {
	/** What the program starts with: the account's home, or the tokens it asks for. */
	start(): Promise<Pick<AgentStart, "home" | "credentials">>;
}

/** The session `sessionId`'s accounts for `kind`, from Omoi Agent's store. */
export function handover(kind: AgentKind, auth: AuthStorage, sessionId: string): Handover {
	const accounts = new Map<string, SessionAccounts>();
	const of = (provider: string): SessionAccounts => {
		let found = accounts.get(provider);
		if (!found) {
			found = new SessionAccounts(auth, provider, sessionId);
			accounts.set(provider, found);
		}
		return found;
	};
	// Codex runs on a sign-in, agy on the account its stored marker names: anything else leaves the program its own.
	if (kind === "codex") return new HomeHandover(of("openai-codex"), isSignIn, codexHomeFor, true);
	if (kind === "agy") {
		return new HomeHandover(of("antigravity-cli"), account => !isSignIn(account), async account => agyAccountHome(account.secret), false);
	}
	return new TokenHandover(of);
}

abstract class AccountHandover implements Handover {
	protected account: Account | undefined;
	#renewal: Renewal | undefined;
	readonly #secrets = new Set<string>();

	get current(): { id: number; label: string } | undefined {
		return this.account && { id: this.account.id, label: this.account.label };
	}

	get secrets(): readonly string[] {
		return [...this.#secrets];
	}

	abstract get renewAt(): number | undefined;
	abstract start(): Promise<Pick<AgentStart, "home" | "credentials">>;
	abstract serves(model: string | undefined): Promise<"same" | "other" | "none">;
	protected abstract accountsOf(account: Account): SessionAccounts;

	renew(refused: boolean): void {
		this.#renewal = refused && this.account ? { refused: this.account.secret } : {};
	}

	/** The renewal asked for since the last pick, once. */
	protected takeRenewal(): Renewal | undefined {
		const renewal = this.#renewal;
		this.#renewal = undefined;
		return renewal;
	}

	/** The program gets `account`'s token: from now on it is a secret of the session's. */
	protected hand(account: Account): void {
		if (isSignIn(account)) this.#secrets.add(account.secret);
	}

	/** How `served` stands to the account the program runs on. */
	protected compare(served: Account | undefined, accounts: SessionAccounts): "same" | "other" | "none" {
		if (served) return served.id === this.account?.id ? "same" : "other";
		if (accounts.keeps()) return "none";
		return this.account ? "other" : "same";
	}

	async reached(message: string, until: number | undefined): Promise<LimitMove> {
		const account = this.account;
		if (!account) return { moved: false, ...(until !== undefined && { until }) };
		return this.accountsOf(account).reached(account, message, until);
	}
}

/** A program that reads its account from its home: the home is made ready before each start. */
class HomeHandover extends AccountHandover {
	readonly #accounts: SessionAccounts;
	readonly #takes: (account: Account) => boolean;
	readonly #home: (account: Account) => Promise<string>;
	/** The program reads the token from its home only at its start: a renewed one needs a new start. */
	readonly #renews: boolean;

	constructor(
		accounts: SessionAccounts,
		takes: (account: Account) => boolean,
		home: (account: Account) => Promise<string>,
		renews: boolean,
	) {
		super();
		this.#accounts = accounts;
		this.#takes = takes;
		this.#home = home;
		this.#renews = renews;
	}

	get renewAt(): number | undefined {
		const expires = this.account?.expires;
		return this.#renews && expires !== undefined ? expires - RENEW_BEFORE_MS : undefined;
	}

	protected accountsOf(): SessionAccounts {
		return this.#accounts;
	}

	async #served(model: string | undefined, renewal?: Renewal): Promise<Account | undefined> {
		const account = await this.#accounts.pick(renewal, model);
		return account && this.#takes(account) ? account : undefined;
	}

	async serves(model: string | undefined): Promise<"same" | "other" | "none"> {
		return this.compare(await this.#served(model), this.#accounts);
	}

	async start(): Promise<Pick<AgentStart, "home" | "credentials">> {
		const account = await this.#served(undefined, this.takeRenewal());
		if (!account && this.#accounts.keeps()) throw new Error("No account of Omoi Agent serves this agent now");
		this.account = account;
		if (!account) return {};
		this.hand(account);
		return { home: await this.#home(account) };
	}
}

/** A program that asks for the token of a provider, when it starts and when it runs out. */
class TokenHandover extends AccountHandover {
	readonly #of: (provider: string) => SessionAccounts;

	constructor(of: (provider: string) => SessionAccounts) {
		super();
		this.#of = of;
	}

	get renewAt(): undefined {
		return undefined;
	}

	protected accountsOf(account: Account): SessionAccounts {
		return this.#of(account.provider);
	}

	async serves(model: string | undefined): Promise<"same" | "other" | "none"> {
		const provider = this.account?.provider;
		if (provider === undefined) return "same";
		const accounts = this.#of(provider);
		const served = await accounts.pick(undefined, model);
		return this.compare(served && isSignIn(served) ? served : undefined, accounts);
	}

	async start(): Promise<Pick<AgentStart, "home" | "credentials">> {
		return {
			credentials: {
				oauthToken: async provider => {
					const renewal = this.account?.provider === provider ? this.takeRenewal() : undefined;
					const account = await this.#of(provider).pick(renewal);
					// A stored key is not a sign-in: such a program runs on its own.
					if (!account || !isSignIn(account)) return undefined;
					this.account = account;
					this.hand(account);
					return account.secret;
				},
			},
		};
	}
}

/** An OAuth sign-in, not a stored key. */
function isSignIn(account: Account): boolean {
	return account.expires !== undefined;
}
