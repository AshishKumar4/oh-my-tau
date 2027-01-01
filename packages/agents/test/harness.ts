/**
 * The session process's own parts, with an agent the test picks and a client on its socket that speaks as the hub and
 * the apps do.
 */
import { afterEach, beforeEach, expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import { createConnection, type Socket } from "node:net";
import * as os from "node:os";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import type { ToldAgentSession } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import type { Agent, AgentEvent, AgentMode } from "../src/agent";
import type { AccountsInUse } from "../src/accounts/handover";
import { SessionServer } from "../src/session/server";
import { Session } from "../src/session/session";
import type { SavedSource } from "../src/saved";
import { StandIn, type StandInOptions, StandInStore } from "./stand-in";

export type Frame = Record<string, unknown>;

/** A client on the session's socket that keeps every frame in the order it came. */
export class Client {
	readonly frames: Frame[] = [];
	readonly #socket: Socket;
	#wake = Promise.withResolvers<void>();
	#calls = 0;

	constructor(endpoint: string) {
		this.#socket = createConnection(endpoint);
		let buffered = "";
		this.#socket.on("data", chunk => {
			buffered += chunk.toString();
			const lines = buffered.split("\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) this.frames.push(JSON.parse(line));
			this.#wake.resolve();
			this.#wake = Promise.withResolvers<void>();
		});
	}

	send(frame: Frame): void {
		this.#socket.write(`${JSON.stringify(frame)}\n`);
	}

	/** The first frame from `from` on that `matches`, once it came; fails when none comes within the deadline. */
	async next(matches: (frame: Frame) => boolean, from = 0): Promise<Frame> {
		const deadline = AbortSignal.timeout(5_000);
		for (;;) {
			const found = this.frames.slice(from).find(matches);
			if (found) return found;
			const gone = Promise.withResolvers<never>();
			const fail = () => gone.reject(new Error(`No such frame; got ${JSON.stringify(this.frames.slice(-6))}`));
			deadline.addEventListener("abort", fail, { once: true });
			try {
				await Promise.race([this.#wake.promise, gone.promise]);
			} finally {
				deadline.removeEventListener("abort", fail);
			}
		}
	}

	async call(command: Frame): Promise<{ answer: Frame; at: number }> {
		const id = `call-${++this.#calls}`;
		this.send({ id, ...command });
		const answer = await this.next(frame => frame.type === "response" && frame.id === id);
		return { answer, at: this.frames.indexOf(answer) };
	}

	indexOf(matches: (frame: Frame) => boolean, from = 0): number {
		const at = this.frames.slice(from).findIndex(matches);
		return at === -1 ? -1 : from + at;
	}

	close(): void {
		this.#socket.destroy();
	}
}

export const takenOf = (frame: Frame): { submission: string }[] | undefined => {
	const status = frame.type === "status" ? frame.status : frame.type === "snapshot" ? undefined : undefined;
	return isRecord(status) && Array.isArray(status.taken) ? status.taken : undefined;
};
export const tells = (submission: string) => (frame: Frame) =>
	takenOf(frame)?.some(item => item.submission === submission) === true;
export const drops = (submission: string) => (frame: Frame) =>
	takenOf(frame) !== undefined && !takenOf(frame)?.some(item => item.submission === submission);
export const entryOf = (submission: string) => (frame: Frame) =>
	frame.type === "entry" && isRecord(frame.entry) && isRecord(frame.entry.message)
		? frame.entry.message.submission === submission
		: false;
/** A frame with an entry of the custom type `type`. */
export const customOf = (type: string) => (frame: Frame) =>
	frame.type === "entry" && isRecord(frame.entry) && frame.entry.customType === type;

const ASK: AgentMode = { approval: "ask", plan: false };

export interface Running {
	session: Session;
	server: SessionServer;
	client: Client;
	agents: StandIn[];
	store: StandInStore;
	states: ToldAgentSession[];
	/** The first state written that `matches`, once it is. */
	state(matches: (state: ToldAgentSession) => boolean): Promise<ToldAgentSession>;
	/** The stand-in the session runs on now. */
	agent(): StandIn;
	/** The transcript's messages, as written. */
	messages(): { role: string; text: string; submission?: string; stopReason?: string }[];
}

export let home: TempDir;

/**
 * The environment a process a test starts runs in: this one's, without the session variables of whatever runs the
 * tests, in the test's own home.
 */
export function childEnvironment(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(Bun.env)) {
		if (value !== undefined && !/^(PI|OMP)_/.test(name) && !/^XDG_(DATA|STATE|CACHE|CONFIG)_HOME$/.test(name))
			env[name] = value;
	}
	return { ...env, HOME: home.path(), ...extra };
}
export const stops: (() => Promise<void>)[] = [];

/** Each test of the file runs in a home of its own, and what it started stops after it. */
export function useHomes(): void {
	beforeEach(() => {
		home = TempDir.createSync("@agents-session-");
		spyOn(os, "homedir").mockReturnValue(home.path());
	});
	afterEach(async () => {
		for (const stop of stops.splice(0).reverse()) await stop();
		await home.remove();
	});
}

export async function run(
	options: {
		standIn?: StandInOptions;
		store?: StandInStore;
		file?: string;
		mode?: AgentMode;
		/** Starts that fail before one succeeds, with this reason. */
		failures?: string[];
		/** The agent's kind, as the session names it. */
		kind?: string;
		/** Starts the agent the session runs on; a stand-in without it. */
		start?: (onEvent: (event: AgentEvent) => void, cwd: string) => Promise<Agent>;
		/** The accounts the agent runs on. */
		accounts?: AccountsInUse;
		/** The session reads back the stand-in program's conversations, as it does a program's files. */
		reads?: boolean;
		/** Where the program keeps its conversations, in place of the stand-in's. */
		saved?: Pick<SavedSource, "history" | "cursor">;
		/** The program's conversation the session goes on with, where the transcript names none. */
		conversation?: string;
	} = {},
): Promise<Running> {
	const cwd = home.join("project");
	fs.mkdirSync(cwd, { recursive: true });
	const sessionDir = home.join("sessions");
	const sessionManager = options.file
		? await SessionManager.open(options.file, sessionDir)
		: SessionManager.create(cwd, sessionDir);
	const store = options.store ?? new StandInStore();
	const agents: StandIn[] = [];
	const states: ToldAgentSession[] = [];
	const stateWaiters = new Set<() => void>();
	const endpoint = ipcEndpoint(home.path(), `agent-${crypto.randomUUID().slice(0, 8)}`);
	const server = new SessionServer(
		"Stand-in",
		{
			endpoint,
			tell: async state => {
				states.push(state);
				for (const wake of stateWaiters) wake();
			},
			forget: async () => {},
		},
		cwd,
	);
	const session = new Session({
		kind: options.kind ?? "stand-in",
		sessionManager,
		settings: { mode: options.mode ?? ASK },
		dialogs: server,
		accounts: options.accounts,
		...(options.reads && { saved: store.source(!options.standIn?.keepsNoIds) }),
		...(options.saved && { saved: options.saved }),
		...(options.conversation !== undefined && { conversation: options.conversation }),
		start: async (onEvent: (event: AgentEvent) => void) => {
			const failure = options.failures?.shift();
			if (failure !== undefined) throw new Error(failure);
			if (options.start) return options.start(onEvent, cwd);
			const agent = new StandIn(store, onEvent, options.standIn);
			agents.push(agent);
			return agent;
		},
	});
	await server.start(session);
	await session.start();
	const client = new Client(endpoint);
	await client.next(frame => frame.type === "ready");
	await client.call({ type: "negotiate_protocol", protocolVersion: 2 });
	await client.call({ type: "set_form_dialog", format: "fields" });
	const followed = await client.call({ type: "follow" });
	expect(followed.answer.success).toBe(true);
	stops.push(async () => {
		client.close();
		await server.stop();
		await session.close();
		await sessionManager.close();
	});
	return {
		session,
		server,
		client,
		agents,
		store,
		states,
		state: async matches => {
			for (;;) {
				const found = states.find(matches);
				if (found) return found;
				const { promise, resolve } = Promise.withResolvers<void>();
				stateWaiters.add(resolve);
				await promise;
				stateWaiters.delete(resolve);
			}
		},
		agent: () => {
			const last = agents.at(-1);
			if (!last) throw new Error("No stand-in started");
			return last;
		},
		messages: () =>
			sessionManager.getBranch().flatMap(entry => {
				if (entry.type !== "message") return [];
				const { message } = entry;
				if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return [];
				const text =
					typeof message.content === "string"
						? message.content
						: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
				return [
					{
						role: message.role,
						text,
						...(message.role === "user" &&
							message.submission !== undefined && { submission: message.submission }),
						...(message.role === "assistant" && { stopReason: message.stopReason }),
					},
				];
			}),
	};
}
