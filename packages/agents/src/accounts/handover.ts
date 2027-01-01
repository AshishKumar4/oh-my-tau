/**
 * How each program takes the session's account: Codex in a home of the account's own, agy in the home Omoi Agent
 * signed the account in, every other one by the access token it asks for. The account is picked again at each start,
 * so a start after a limit, or after the token ran out, runs on what the store serves then.
 */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { agyAccountHome } from "@oh-my-pi/pi-ai/providers/antigravity-cli/accounts";
import type { AgentKind, AgentStart } from "../agent";
import { type Account, type LimitMove, RENEW_BEFORE_MS, type Renewal, SessionAccounts } from "./accounts";
import { codexHomeFor } from "./codex";

/** What the session asks of its accounts. */
export interface AccountsInUse {
	/** Who the program runs on since it last started; undefined on its own sign-in. */
	readonly current: string | undefined;
	/** When the program has to start again on a renewed token, epoch ms; undefined when it renews by itself. */
	readonly renewAt: number | undefined;
	/** The account the program runs on met its limit. */
	reached(message: string, until: number | undefined): Promise<LimitMove>;
	/** The next start takes a renewed token: ahead of the token's end, or in place of one the provider refused. */
	renew(refused: boolean): void;
}

export interface Handover extends AccountsInUse {
	/** What the program starts with: the account's home, or the tokens it asks for. */
	start(): Promise<Pick<AgentStart, "home" | "credentials">>;
}

/** The provider each program runs on where it has one; the others ask by provider. */
const PROVIDERS: Partial<Record<AgentKind, string>> = { codex: "openai-codex", agy: "antigravity-cli" };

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
	const provider = PROVIDERS[kind];
	// Codex runs on a sign-in, agy on the account its stored marker names: anything else leaves the program its own.
	if (provider === "openai-codex") {
		return new HomeHandover(of(provider), async account => (isSignIn(account) ? codexHomeFor(account) : undefined), true);
	}
	if (provider === "antigravity-cli") {
		return new HomeHandover(of(provider), async account => (isSignIn(account) ? undefined : agyAccountHome(account.secret)), false);
	}
	return new TokenHandover(of);
}

abstract class AccountHandover implements Handover {
	protected account: Account | undefined;
	#renewal: Renewal | undefined;

	get current(): string | undefined {
		return this.account?.label;
	}

	abstract get renewAt(): number | undefined;
	abstract start(): Promise<Pick<AgentStart, "home" | "credentials">>;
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

	async reached(message: string, until: number | undefined): Promise<LimitMove> {
		const account = this.account;
		if (!account) return { moved: false, ...(until !== undefined && { until }) };
		return this.accountsOf(account).reached(account, message, until);
	}
}

/** A program that reads its account from its home: the home is made ready before each start. */
class HomeHandover extends AccountHandover {
	readonly #accounts: SessionAccounts;
	readonly #home: (account: Account) => Promise<string | undefined>;
	/** The program reads the token from its home only at its start: a renewed one needs a new start. */
	readonly #renews: boolean;

	constructor(accounts: SessionAccounts, home: (account: Account) => Promise<string | undefined>, renews: boolean) {
		super();
		this.#accounts = accounts;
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

	async start(): Promise<Pick<AgentStart, "home" | "credentials">> {
		const account = await this.#accounts.pick(this.takeRenewal());
		const home = account && (await this.#home(account));
		this.account = home === undefined ? undefined : account;
		return home === undefined ? {} : { home };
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

	async start(): Promise<Pick<AgentStart, "home" | "credentials">> {
		return {
			credentials: {
				oauthToken: async provider => {
					const renewal = this.account?.provider === provider ? this.takeRenewal() : undefined;
					const account = await this.#of(provider).pick(renewal);
					// A stored key is not a sign-in: such a program runs on its own.
					if (!account || !isSignIn(account)) return undefined;
					this.account = account;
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
