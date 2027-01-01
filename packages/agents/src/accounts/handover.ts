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
		return new HomeHandover(
			of("antigravity-cli"),
			account => !isSignIn(account),
			async account => agyAccountHome(account.secret),
			false,
		);
	}
	return new TokenHandover(of, TOKEN_PROVIDERS[kind]);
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

	/**
	 * The program gets `account`'s token, or its key where `key`: from now on it is a secret of the session's. A key of
	 * agy's names its home, no secret.
	 */
	protected hand(account: Account, key = false): void {
		if (key || isSignIn(account)) this.#secrets.add(account.secret);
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

/** The account picked for the next turn, with the model it was picked for; none where the store serves none. */
interface Picked {
	readonly model: string | undefined;
	readonly account: Account | undefined;
}

/** A program that reads its account from its home: the home is made ready before each start. */
class HomeHandover extends AccountHandover {
	readonly #accounts: SessionAccounts;
	readonly #takes: (account: Account) => boolean;
	readonly #home: (account: Account) => Promise<string>;
	/** The program reads the token from its home only at its start: a renewed one needs a new start. */
	readonly #renews: boolean;
	#pick: Picked | undefined;
	/** The model the session asked for last. */
	#model: string | undefined;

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
		this.#model = model;
		const account = await this.#served(model);
		const serves = this.compare(account, this.#accounts);
		// The program starts again on the account picked: only then the pick is kept for its start.
		this.#pick = serves === "other" ? { model, account } : undefined;
		return serves;
	}

	override async reached(message: string, until: number | undefined): Promise<LimitMove> {
		this.#pick = undefined;
		return super.reached(message, until);
	}

	/** Starts on the account picked for the turn: a start that no turn picked for picks with the model asked last. */
	async start(): Promise<Pick<AgentStart, "home" | "credentials">> {
		const renewal = this.takeRenewal();
		const account = renewal || !this.#pick?.account ? await this.#served(this.#model, renewal) : this.#pick.account;
		this.#pick = undefined;
		if (account && account.secret === renewal?.refused)
			throw new Error(`The token of ${account.label} could not be renewed`);
		if (!account && this.#accounts.keeps()) throw new Error("No account of Omoi Agent serves this agent now");
		this.account = account;
		if (!account) return {};
		this.hand(account);
		return { home: await this.#home(account) };
	}
}

/** The provider a program asks its token of, where the session knows it before the program asks. */
const TOKEN_PROVIDERS: Partial<Record<AgentKind, string>> = { claude: "anthropic" };

/**
 * A program that asks for the token of a provider: it gets the account the session picked for the turn, never one
 * picked again by its asking. A provider it switches to gets its own pick, and the old one is forgotten.
 */
/** What a program asks of an account: its sign-in's token, or its key. */
type Secret = "sign-in" | "key";

class TokenHandover extends AccountHandover {
	readonly #of: (provider: string) => SessionAccounts;
	#provider: string | undefined;
	/** What the program asked for last: the turn's pick is of that. */
	#secret: Secret = "sign-in";
	#pick: (Picked & { readonly provider: string; readonly secret: Secret }) | undefined;

	constructor(of: (provider: string) => SessionAccounts, provider: string | undefined) {
		super();
		this.#of = of;
		this.#provider = provider;
	}

	get renewAt(): undefined {
		return undefined;
	}

	protected accountsOf(account: Account): SessionAccounts {
		return this.#of(account.provider);
	}

	async #pickFor(
		provider: string,
		model: string | undefined,
		renewal?: Renewal,
		secret: Secret = this.#secret,
	): Promise<Account | undefined> {
		const account = await this.#of(provider).pick(renewal, model);
		const picked = account && isSignIn(account) === (secret === "sign-in") ? account : undefined;
		this.#provider = provider;
		this.#secret = secret;
		this.#pick = { provider, secret, model, account: picked };
		return picked;
	}

	async serves(model: string | undefined): Promise<"same" | "other" | "none"> {
		const provider = this.#provider;
		if (provider === undefined) return "same";
		return this.compare(await this.#pickFor(provider, model), this.#of(provider));
	}

	override async reached(message: string, until: number | undefined): Promise<LimitMove> {
		const move = await super.reached(message, until);
		// The next token is the store's next pick, for the same model.
		const picked = this.#pick;
		if (picked) await this.#pickFor(picked.provider, picked.model, undefined, picked.secret);
		return move;
	}

	async start(): Promise<Pick<AgentStart, "home" | "credentials">> {
		return {
			credentials: {
				oauthToken: (provider, refused) => this.#handed(provider, "sign-in", refused),
				apiKey: provider => this.#handed(provider, "key"),
			},
		};
	}

	/**
	 * The turn's account of `provider`, its token or key as `secret` says: the turn's pick where it found one, else a
	 * pick made now. `refused`: the token the provider refused; the answer is then a renewed one or another account's.
	 */
	async #handed(provider: string, secret: Secret, refused?: string): Promise<string | undefined> {
		const renewal: Renewal | undefined =
			secret === "key"
				? undefined
				: refused !== undefined
					? { refused }
					: this.account?.provider === provider
						? this.takeRenewal()
						: undefined;
		const picked = this.#pick;
		// The turn's pick, where it found an account; a pick that found none is made anew.
		const account =
			picked?.provider === provider && picked.secret === secret && picked.account && !renewal
				? picked.account
				: await this.#pickFor(provider, picked?.model, renewal, secret);
		if (account && account.secret === refused) throw new Error(`The token of ${account.label} could not be renewed`);
		if (!account) {
			// The store keeps accounts of the provider and serves none: the program does not run on its own.
			if (this.#of(provider).keeps()) throw new Error(`No account of Omoi Agent serves ${provider} now`);
			this.account = undefined;
			return undefined;
		}
		this.account = account;
		this.hand(account, secret === "key");
		return account.secret;
	}
}

/** An OAuth sign-in, not a stored key. */
function isSignIn(account: Account): boolean {
	return account.expires !== undefined;
}
