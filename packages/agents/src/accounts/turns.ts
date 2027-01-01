/**
 * The accounts of Omoi Agent in a session's turns: the account that serves a turn is asked for before it begins, a
 * store that failed is asked again after a pause that grows, the token is renewed between turns, and a turn that met
 * its account's limit, or whose token the provider refused, goes on with the next account in the user's stead.
 */
import { queueChipText } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { Agent, AgentConversation, AgentInput, TurnEndReason } from "../agent";
import { type Delivery, userMessage } from "../session/delivery";
import { holdsInput } from "../session/line";
import type { AccountsInUse } from "./handover";

/** The first pause before a store that failed is asked again, and the longest. */
const STORE_PAUSE_MS = 1_000;
const STORE_PAUSE_MOST_MS = 5 * 60_000;

/** What the session says for the user when a turn goes on after its account's limit. */
const CONTINUE = "Continue.";

/** What the accounts' turns need of the session. */
export interface TurnsHost {
	/** Undefined when the program runs on its own sign-in. */
	readonly accounts: AccountsInUse | undefined;
	readonly delivery: Delivery;
	/** Whether the message `label` names arrived, as the user tells (see `Dialogs.doubt`). */
	doubt(label: string, signal: AbortSignal): Promise<"again" | "arrived" | undefined>;
	/** The model turns run with now. */
	model(): string | undefined;
	program(): Agent | undefined;
	/** A turn runs. */
	working(): boolean;
	/** The conversation as it last opened. */
	opened(): AgentConversation | undefined;
	/** Starts the program again, on the conversation it had; the old one is heard no more. */
	restart(program: Agent): Promise<Agent>;
	/** Why no turn goes now, as the session's problem. */
	problem(problem: string): void;
	redact(text: string): string;
	/** A line in the chat: the account the turn went on with, or the limit it stopped at. */
	mark(text: string, details: Record<string, unknown>): void;
	/** The session sends the turn's next input in its own name: the turn runs again. */
	begin(): void;
	/** The turn is over for good. */
	turnOver(): void;
	/** Tells the user what went wrong. */
	notice(message: string): void;
	/** Something may go now. */
	pump(): void;
}

export class AccountTurns {
	readonly #host: TurnsHost;
	/** The accounts that met their limit in the running turn, by their rows: the session goes around them once. */
	readonly #limited = new Set<number>();
	/** The token ran out in the running turn and was renewed: once a turn. */
	#renewedInTurn = false;
	/** When the limit the program told of last ends, epoch ms. */
	#limitUntil: number | undefined;
	/** The running turn's input went again after a move: it goes once. */
	#resent = false;
	/** How long the session waits before it asks a store that failed again; it grows with each failure. */
	#storePause = STORE_PAUSE_MS;
	#storeRetry: NodeJS.Timeout | undefined;
	/** The turn moves to another start of the program: nothing else is sent meanwhile. */
	#moving = false;
	#renewal: NodeJS.Timeout | undefined;
	/** The token is to be renewed as soon as no turn runs. */
	#renewDue = false;
	/** The user is asked whether the conversation on the next account holds the last input. */
	#asking: AbortController | undefined;

	constructor(host: TurnsHost) {
		this.#host = host;
	}

	/** The turn moves to another start of the program: nothing else is sent meanwhile. */
	get moving(): boolean {
		return this.#moving;
	}

	/** A turn begins: it goes around the accounts, and renews a refused token, once. */
	turnBegins(): void {
		this.#resent = false;
		this.#limited.clear();
		this.#renewedInTurn = false;
	}

	/** The program told when the limit it met ends. */
	rateLimited(until: number | undefined): void {
		this.#limitUntil = until;
	}

	/**
	 * Before a turn, the store is asked which account serves it now, with its model: the program goes on, starts again
	 * on the account that serves, or no turn begins and the session tells why.
	 */
	async admit(program: Agent): Promise<Agent | undefined> {
		const { accounts } = this.#host;
		if (!accounts) return program;
		const model = this.#host.model();
		let serves: "same" | "other" | "none";
		try {
			serves = await accounts.serves(model);
		} catch (error) {
			// The store failed or is busy: the message waits, and the store is asked again after a pause that grows.
			const pause = this.#storePause;
			this.#storePause = Math.min(pause * 2, STORE_PAUSE_MOST_MS);
			this.#host.problem(
				`Omoi Agent's accounts did not answer (${error instanceof Error ? error.message : String(error)}); asking again in ${Math.round(pause / 1000)} s.`,
			);
			clearTimeout(this.#storeRetry);
			this.#storeRetry = setTimeout(() => this.#host.pump(), pause);
			this.#storeRetry.unref();
			return undefined;
		}
		this.#storePause = STORE_PAUSE_MS;
		// What the store said for one model starts no turn with another.
		if (this.#host.model() !== model) return this.admit(program);
		if (serves === "same") return program;
		if (serves === "none") {
			this.#host.problem(`No account of Omoi Agent serves ${program.name} now: the message waits.`);
			return undefined;
		}
		this.#moving = true;
		try {
			return await this.#host.restart(program);
		} finally {
			this.#moving = false;
		}
	}

	/** The program runs on an account whose refused token the session can renew, and has not yet in this turn. */
	renewsRefused(): boolean {
		return this.#host.accounts?.current !== undefined && !this.#renewedInTurn;
	}

	/**
	 * The turn ended for `reason`: true when it goes on, with the next account after a limit or with a renewed token
	 * after the provider refused it; false when it is over.
	 */
	goesOn(reason: TurnEndReason, error: string | undefined): boolean {
		this.#asking?.abort();
		const { accounts, delivery } = this.#host;
		const program = this.#host.program();
		if (!accounts || !program || delivery.held) return false;
		if (reason === "limit" && accounts.current !== undefined && program.capabilities.movesAccounts) {
			void this.#goOn(program, accounts, () => this.#nextAccount(accounts, error));
			return true;
		}
		if (reason === "signed_out" && this.renewsRefused()) {
			this.#renewedInTurn = true;
			void this.#goOn(program, accounts, async () => {
				accounts.renew(true);
				return true;
			});
			return true;
		}
		return false;
	}

	/**
	 * The account met its limit: it is set aside and the turn goes on with the next one; false when every account met
	 * its limit, and the turn stops with the time the first one serves again.
	 */
	async #nextAccount(accounts: AccountsInUse, message: string | undefined): Promise<boolean> {
		const met = accounts.current;
		if (met !== undefined) this.#limited.add(met.id);
		const move = await accounts.reached(this.#host.redact(message ?? ""), this.#limitUntil);
		if (move.moved) return true;
		this.#stopAtLimit(move.until ?? this.#limitUntil);
		return false;
	}

	/**
	 * Moves the turn to a new start of the program, on the account `prepare` makes ready, and goes on where it stopped:
	 * with "Continue." in the user's stead, which the chat shows as its own line, when the conversation as it opened
	 * again holds the input the agent took last; else with that input itself, once. Once around the accounts in a turn.
	 */
	async #goOn(program: Agent, accounts: AccountsInUse, prepare: () => Promise<boolean>): Promise<void> {
		const host = this.#host;
		const { delivery } = host;
		this.#moving = true;
		try {
			if (!(await prepare())) return;
			const next = await host.restart(program);
			const account = accounts.current;
			if (account !== undefined && this.#limited.has(account.id)) return this.#stopAtLimit(this.#limitUntil);
			const last = delivery.lastTaken;
			const opened = host.opened();
			const known = last && opened ? holdsInput(opened, last) : undefined;
			// Where the conversation cannot tell, the user does; only absence told sends the input again.
			const held = known ?? (last && (await this.#askHolds(last.input)));
			if (!last || held === undefined || (!held && this.#resent)) {
				host.problem(
					`${next.name} went on with ${account?.label ?? "its own sign-in"} without your last message: send it again if its answer lacks it.`,
				);
				return host.turnOver();
			}
			const input: AgentInput = held ? { id: crypto.randomUUID(), text: CONTINUE } : last.input;
			const went = await delivery.serial(async () => {
				// The user may have stopped the agent meanwhile: then nothing goes.
				if (delivery.held || host.program() !== next) return false;
				host.mark(`Went on with ${account?.label ?? "its own sign-in"}`, {
					account: account?.label,
					...(held && { input: input.id }),
				});
				await delivery.durable();
				this.#resent = !held;
				delivery.own(input);
				host.begin();
				return true;
			});
			if (!went) return host.turnOver();
			await next.prompt(input);
		} catch (error) {
			host.turnOver();
			if (host.program() && !delivery.held) host.notice(String(error));
		} finally {
			this.#moving = false;
		}
		host.pump();
	}

	/**
	 * Whether the conversation on the next account holds `input`, as the user tells where nothing else does: true for
	 * "it arrived", false to send it again, undefined while nobody answers.
	 */
	async #askHolds(input: AgentInput): Promise<boolean | undefined> {
		const asking = new AbortController();
		this.#asking = asking;
		try {
			const answer = await this.#host
				.doubt(queueChipText(userMessage(input, input.id, undefined)), asking.signal)
				.catch(() => undefined);
			return answer === undefined ? undefined : answer === "arrived";
		} finally {
			if (this.#asking === asking) this.#asking = undefined;
		}
	}

	/** Every account met its limit in this turn: the session stops, telling when the first one serves again. */
	#stopAtLimit(until: number | undefined): void {
		const when = until === undefined ? "" : `; the first serves again at ${new Date(until).toLocaleString()}`;
		const problem = `Every account met its limit${when}.`;
		this.#host.mark(problem, { until });
		this.#host.turnOver();
		this.#host.problem(problem);
	}

	/** Renews the token shortly before it runs out, between two turns. */
	renewLater(): void {
		clearTimeout(this.#renewal);
		const at = this.#host.accounts?.renewAt;
		if (at === undefined) return;
		this.#renewal = setTimeout(
			() => {
				const program = this.#host.program();
				if (this.#host.working() || this.#moving || !program) this.#renewDue = true;
				else void this.#renewNow(program);
			},
			Math.max(0, at - Date.now()),
		);
		this.#renewal.unref();
	}

	/** No turn runs: a renewal that came due meanwhile begins now; false when none was due. */
	renewIfDue(): boolean {
		const program = this.#host.program();
		if (!this.#renewDue || !program) return false;
		void this.#renewNow(program);
		return true;
	}

	async #renewNow(program: Agent): Promise<void> {
		const { accounts } = this.#host;
		if (!accounts) return;
		this.#renewDue = false;
		this.#moving = true;
		try {
			accounts.renew(false);
			await this.#host.restart(program);
		} catch {
			// The program did not start: the session told why, and the next message starts it again.
		} finally {
			this.#moving = false;
		}
		this.#host.pump();
	}

	/** The session ends: no timer runs and nobody is asked any more. */
	close(): void {
		clearTimeout(this.#renewal);
		clearTimeout(this.#storeRetry);
		this.#asking?.abort();
	}
}
