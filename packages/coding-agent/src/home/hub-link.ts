/**
 * Home's end of a hub: the live session list, and requests by name. It speaks the frames a phone does (remote/hub.ts),
 * so the hub can as well be on another PC.
 */
import type { AgentOffer } from "@oh-my-pi/agents/known";
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import type { HubSession } from "../remote/hub";
import type { RecentWork } from "../remote/pc";

export interface HubPipe {
	send(text: string): void;
	close(): void;
}

/** What a hub answers, by request. */
interface HubAnswers {
	recent: RecentWork;
	/** The agents a session can run beside Omoi Agent. */
	agents: AgentOffer[];
	/** The new session, and the window it runs in. */
	start: { pid: number; window: string };
	answer: undefined;
	end: undefined;
	supervise: undefined;
	seen: undefined;
}

type HubOp = keyof HubAnswers;

interface HubResult<Op extends HubOp> {
	t: "result";
	id: number;
	data: HubAnswers[Op];
	error?: string;
}

/** What a hub sends to Home. */
type HubFrame =
	| { t: "sessions"; sessions?: HubSession[]; changed?: HubSession[]; gone?: number[] }
	| HubResult<HubOp>
	| { t: "closed"; pid: number };

interface Waiting {
	settle(result: HubResult<HubOp>): void;
	fail(reason: Error): void;
}

export class HubLink {
	readonly #sessions = signal<ReadonlyMap<number, HubSession> | undefined>(undefined);
	readonly #waiting = new Map<number, Waiting>();
	readonly #pipe: HubPipe;
	#requests = 0;

	constructor(open: (receive: (text: string) => void) => HubPipe) {
		this.#pipe = open(text => this.#receive(JSON.parse(text)));
	}

	/** Every live session by pid; undefined until the hub has sent them. */
	readonly sessions: Accessor<ReadonlyMap<number, HubSession> | undefined> = () => this.#sessions();

	/** Ask the hub for `op`; rejects with its reason in plain words. */
	ask<Op extends HubOp>(op: Op, fields: object = {}): Promise<HubAnswers[Op]> {
		const { promise, resolve, reject } = Promise.withResolvers<HubAnswers[Op]>();
		const id = ++this.#requests;
		this.#waiting.set(id, {
			settle(result: HubResult<Op>) {
				if (result.error === undefined) resolve(result.data);
				else reject(new Error(result.error));
			},
			fail: reject,
		});
		this.#pipe.send(JSON.stringify({ ...fields, op, id }));
		return promise;
	}

	close(): void {
		this.#pipe.close();
		for (const { fail } of this.#waiting.values()) fail(new Error("Home closed"));
		this.#waiting.clear();
	}

	#receive(frame: HubFrame): void {
		if (frame.t === "result") {
			this.#waiting.get(frame.id)?.settle(frame);
			this.#waiting.delete(frame.id);
		} else if (frame.t === "sessions" && (frame.sessions || frame.changed || frame.gone)) {
			const next = new Map(frame.sessions ? [] : this.#sessions.peek());
			for (const session of frame.sessions ?? frame.changed ?? []) next.set(session.pid, session);
			for (const pid of frame.gone ?? []) next.delete(pid);
			this.#sessions.set(next);
		}
	}
}
