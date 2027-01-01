import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	StreamFn,
} from "@oh-my-pi/pi-agent-core/types";
import type { SettledSteering } from "@oh-my-pi/pi-agent-core/live-steering";
import type { LiveSteerClaim, LiveSteering, Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createUserMessage } from "./helpers";

/** Marks user text so tests can see the provider received the converted view. */
function convertToLlm(messages: AgentMessage[]): Message[] {
	const out: Message[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			out.push({ ...message, content: `<user>${message.content}</user>` });
		} else if (message.role === "assistant" || message.role === "toolResult") {
			out.push(message);
		} else if (message.role === "custom") {
			out.push({ role: "developer", content: String(message.content), timestamp: message.timestamp });
		}
	}
	return out;
}

/** Text of a provider message; tool results and tool-call-only turns read as "". */
function textOf(message: Message): string {
	if (message.role === "toolResult") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

interface SteeredRunOptions {
	/** Steering already queued when the first provider call opens. */
	initialQueue?: AgentMessage[];
	/** First response; later ones are plain text. */
	first?: MockResponse;
	tools?: AgentTool[];
	getToolContext?: AgentLoopConfig["getToolContext"];
	/** Runs as each provider call opens, counted from 1. */
	onCall?: (call: number) => void;
	onAsidesLeft?: AgentLoopConfig["onAsidesLeft"];
}

/** A tool that answers at once. */
const probe: AgentTool = {
	name: "probe",
	label: "Probe",
	description: "",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
};

/**
 * Runs a three-response conversation whose first provider call runs `steer`
 * against the live-steering source it was offered; returns the text of every
 * provider call's context.
 */
async function runSteered(
	steer: (live: LiveSteering, queue: AgentMessage[]) => Promise<void>,
	setup: SteeredRunOptions = {},
): Promise<{ contexts: string[][]; transcript: AgentMessage[]; events: AgentEvent[] }> {
	const queue: AgentMessage[] = [];
	const mock = createMockModel({
		responses: [setup.first ?? { content: ["first"] }, { content: ["second"] }, { content: ["third"] }],
	});
	const contexts: string[][] = [];
	const streamFn: StreamFn = async (model, context, options) => {
		contexts.push(context.messages.map(textOf));
		if (contexts.length === 1) {
			if (!options?.liveSteering) throw new Error("live steering was not offered");
			queue.push(...(setup.initialQueue ?? []));
			await steer(options.liveSteering, queue);
		}
		return mock.stream(model, context, options);
	};
	const config: AgentLoopConfig = {
		model: mock.model,
		convertToLlm,
		getSteeringMessages: async () => queue.splice(0),
		waitForSteeringMessages: async () => {},
		getToolContext: setup.getToolContext,
	};
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: setup.tools ?? [] };
	const run = agentLoop([createUserMessage("start")], context, config, undefined, streamFn);
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return { contexts, transcript: await run.result(), events };
}

/**
 * Starts an `Agent` run whose provider stream stays open until aborted and
 * claims one steer live without settling it, as while `response.steer` awaits
 * its acknowledgement; resolves once claimed.
 */
async function startLiveSteeredRun(): Promise<{ agent: Agent; steer: AgentMessage; running: Promise<void> }> {
	const claimed = Promise.withResolvers<void>();
	const agent = new Agent({
		streamFn: async (_model, _context, options) => {
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			const stream = new AssistantMessageEventStream();
			signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
			await live.wait(signal);
			if (!(await live.claim(signal))) throw new Error("steer was not claimed");
			claimed.resolve();
			return stream;
		},
	});
	const running = agent.prompt("start");
	const steer = createUserMessage("use tabs");
	agent.steer(steer);
	await claimed.promise;
	return { agent, steer, running };
}

/** Transcript user messages the UI marks as delivered live. */
const liveSteeredTexts = (transcript: AgentMessage[]) =>
	transcript
		.filter(message => message.role === "user" && message.liveSteered)
		.map(message => textOf(message as Message));

describe("agent loop live steering", () => {
	it("records accepted steering right after the steered response and holds later input for the next boundary", async () => {
		let claimedView: string[] | undefined;
		const { contexts, transcript } = await runSteered(async (live, queue) => {
			queue.push(createUserMessage("use tabs"));
			const claim = await live.claim(new AbortController().signal);
			claimedView = claim?.messages.map(textOf);
			claim?.accept();
			// Queued after the server took the first steer.
			queue.push(createUserMessage("also lint"));
		});

		// The provider submits the same bytes the transcript later replays.
		expect(claimedView).toEqual(["<user>use tabs</user>"]);
		// The continuation carries only the delivered steering…
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "<user>use tabs</user>"]);
		// …and later input arrives at the following boundary.
		expect(contexts[2]).toEqual([
			"<user>start</user>",
			"first",
			"<user>use tabs</user>",
			"second",
			"<user>also lint</user>",
		]);
		// Only the delivered steer is marked in the transcript.
		expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
	});

	it("delivers rejected steering at the next boundary ahead of input queued after it", async () => {
		const { contexts, transcript } = await runSteered(async (live, queue) => {
			queue.push(createUserMessage("use tabs"));
			const claim = await live.claim(new AbortController().signal);
			queue.push(createUserMessage("also lint"));
			claim?.reject();
		});

		expect(contexts[1]).toEqual(["<user>start</user>", "first", "<user>use tabs</user>", "<user>also lint</user>"]);
		expect(contexts).toHaveLength(2);
		expect(liveSteeredTexts(transcript)).toEqual([]);
	});

	it("offers a note as developer input, and sends it with the next request when the provider rejects it", async () => {
		let roles: string[] | undefined;
		const card: AgentMessage = {
			role: "custom",
			customType: "note",
			content: "heads up",
			display: true,
			timestamp: Date.now(),
		};
		const { contexts } = await runSteered(
			async live => {
				// A provider that steers user input only (Codex) rejects it.
				const claim = await live.claim(new AbortController().signal);
				roles = claim?.messages.map(message => message.role);
				claim?.reject();
			},
			{ initialQueue: [card] },
		);

		expect(roles).toEqual(["developer"]);
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "heads up"]);
	});

	it("soft-interrupts the tool batch of the response that took live steering", async () => {
		// The steer left the queue, so the batch's queue peek never sees it; the
		// loop must still signal foreground tools (bash auto-backgrounds on it).
		const schema = type({});
		let steeringSignal: AbortSignal | undefined;
		let softInterrupted = false;
		const work: AgentTool<typeof schema, Record<string, never>> = {
			name: "work",
			label: "Work",
			description: "Foreground work that yields to steering",
			parameters: schema,
			async execute() {
				// The steer is pending before the batch starts, so the signal is
				// already up when the tool runs.
				softInterrupted = steeringSignal?.aborted === true;
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const { contexts, transcript } = await runSteered(
			async (live, queue) => {
				queue.push(createUserMessage("use tabs"));
				(await live.claim(new AbortController().signal))?.accept();
			},
			{
				first: { content: [{ type: "toolCall", id: "call-1", name: "work", arguments: {} }] },
				tools: [work],
				getToolContext: toolCall => {
					steeringSignal = toolCall?.steeringSignal;
					return { toolCall } as AgentToolContext;
				},
			},
		);

		expect(softInterrupted).toBe(true);
		expect(contexts[1]).toEqual(["<user>start</user>", "", "", "<user>use tabs</user>"]);
		expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
	});

	describe("an agent client, whose one response is its whole turn", () => {
		/**
		 * As the session converts them: peer messages are user input, every other notice (advisor notes, finished
		 * jobs) developer input.
		 */
		const convertWithAsides = (messages: AgentMessage[]): Message[] =>
			messages.flatMap((message): Message[] =>
				message.role === "custom"
					? [
							{
								role: message.customType === "irc" ? "user" : "developer",
								content: `<aside>${message.content}</aside>`,
								timestamp: message.timestamp,
							},
						]
					: convertToLlm([message]),
			);
		const notice = (text: string): AgentMessage => ({
			role: "custom",
			customType: "advisor",
			content: text,
			display: true,
			timestamp: Date.now(),
		});
		const peerMessage = (text: string): AgentMessage => ({
			role: "custom",
			customType: "irc",
			content: text,
			display: true,
			timestamp: Date.now(),
		});

		async function runAgentClient(
			steer: (live: LiveSteering, queue: AgentMessage[], asides: AgentMessage[]) => Promise<void>,
			setup: SteeredRunOptions = {},
		): Promise<{ contexts: string[][]; transcript: AgentMessage[] }> {
			const queue: AgentMessage[] = [];
			const asides: AgentMessage[] = [];
			const mock = createMockModel({ responses: [setup.first ?? { content: ["first"] }, { content: ["second"] }] });
			const contexts: string[][] = [];
			const streamFn: StreamFn = async (_model, context, options) => {
				contexts.push(context.messages.map(textOf));
				if (contexts.length === 1) {
					if (!options?.liveSteering) throw new Error("live steering was not offered");
					await steer(options.liveSteering, queue, asides);
				}
				setup.onCall?.(contexts.length);
				return mock.stream(mock.model, context, options);
			};
			const config: AgentLoopConfig = {
				model: { ...mock.model, provider: "antigravity-cli" },
				convertToLlm: convertWithAsides,
				getSteeringMessages: async () => queue.splice(0),
				// Only the aside peek can wake a wait here.
				waitForSteeringMessages: () => new Promise(() => {}),
				hasAsideMessages: () => asides.length > 0,
				getAsideMessages: async () => asides.splice(0),
				getToolContext: setup.getToolContext,
				onAsidesLeft: setup.onAsidesLeft,
			};
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: setup.tools ?? [] };
			const run = agentLoop([createUserMessage("start")], context, config, undefined, streamFn);
			await Array.fromAsync(run);
			return { contexts, transcript: await run.result() };
		}

		it("takes advisor notes live as developer input, and steering queued after one still goes live", async () => {
			const claimed: string[][] = [];
			const { contexts } = await runAgentClient(async (live, queue) => {
				const signal = new AbortController().signal;
				queue.push(notice("check the budget"));
				const note = await live.claim(signal);
				claimed.push(note?.messages.map(message => `${message.role}:${textOf(message)}`) ?? []);
				note?.accept();
				queue.push(createUserMessage("use tabs"));
				const steer = await live.claim(signal);
				claimed.push(steer?.messages.map(message => `${message.role}:${textOf(message)}`) ?? []);
				steer?.accept();
			});

			// A provider that steers user input only (Codex) rejects the note; an agent client takes it.
			expect(claimed).toEqual([["developer:<aside>check the budget</aside>"], ["user:<user>use tabs</user>"]]);
			expect(contexts[1]?.slice(-2)).toEqual(["<aside>check the budget</aside>", "<user>use tabs</user>"]);
		});

		it("takes peer messages live with the user's steering, and the next response continues from them", async () => {
			let claimedView: string[] | undefined;
			const { contexts, transcript } = await runAgentClient(async (live, queue, asides) => {
				const signal = new AbortController().signal;
				asides.push(peerMessage("lane-a: done"));
				await live.wait(signal);
				queue.push(createUserMessage("use tabs"));
				const claim = await live.claim(signal);
				claimedView = claim?.messages.map(textOf);
				claim?.accept();
			});

			expect(claimedView).toEqual(["<user>use tabs</user>", "<aside>lane-a: done</aside>"]);
			// The client ends its response where it took the input up; its answer is the next response.
			expect(contexts[1]).toEqual([
				"<user>start</user>",
				"first",
				"<user>use tabs</user>",
				"<aside>lane-a: done</aside>",
			]);
			expect(contexts).toHaveLength(2);
			expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
		});

		it("records what the client takes only after its response ended at a tool call, and hands none of it back", async () => {
			const running = Promise.withResolvers<void>();
			const taken = Promise.withResolvers<void>();
			const { contexts, transcript } = await runAgentClient(
				async (live, queue, asides) => {
					asides.push(peerMessage("lane-a: done"));
					queue.push(createUserMessage("use tabs"));
					const claim = await live.claim(new AbortController().signal);
					// agy takes the input while the tool runs its response ended at.
					void running.promise.then(() => {
						claim?.accept();
						taken.resolve();
					});
				},
				{
					first: { content: [{ type: "toolCall", name: "probe", arguments: {} }] },
					tools: [
						{
							name: "probe",
							label: "Probe",
							description: "",
							parameters: type({}),
							execute: async () => {
								running.resolve();
								await taken.promise;
								return { content: [{ type: "text", text: "ok" }] };
							},
						},
					],
				},
			);

			expect(contexts[1]).toEqual([
				"<user>start</user>",
				"",
				"",
				"<user>use tabs</user>",
				"<aside>lane-a: done</aside>",
			]);
			expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
			expect(contexts.flat().filter(text => text.includes("use tabs"))).toHaveLength(contexts.length - 1);
		});

		it("records what the client takes while its next response runs, without another request for it", async () => {
			let claim: LiveSteerClaim | undefined;
			const { contexts, transcript } = await runAgentClient(
				async (live, _queue, asides) => {
					asides.push(peerMessage("lane-a: done"));
					claim = await live.claim(new AbortController().signal);
				},
				{
					first: { content: [{ type: "toolCall", name: "probe", arguments: {} }] },
					tools: [probe],
					// The second response answers it: agy took it once the tool's result was there.
					onCall: call => {
						if (call === 2) claim?.accept();
					},
				},
			);

			expect(contexts).toHaveLength(2);
			expect(convertWithAsides(transcript).map(textOf)).toEqual([
				"<user>start</user>",
				"",
				"",
				"second",
				"<aside>lane-a: done</aside>",
			]);
		});

		it("hands the host the peer messages the client settles only after the run ended", async () => {
			const left: SettledSteering[] = [];
			for (const settle of ["accept", "reject"] as const) {
				let claim: LiveSteerClaim | undefined;
				const { transcript } = await runAgentClient(
					async (live, queue, asides) => {
						asides.push(peerMessage("lane-a: done"));
						queue.push(createUserMessage("use tabs"));
						claim = await live.claim(new AbortController().signal);
					},
					{
						first: { stopReason: "error", errorMessage: "agy exited" },
						onAsidesLeft: settled => left.push(settled),
					},
				);
				expect(convertWithAsides(transcript).map(textOf)).toEqual(["<user>start</user>", ""]);
				claim?.[settle]();
			}
			// The steering is the agent's to take back; only the asides have no other owner.
			expect(left.map(({ accepted, deferred }) => [accepted.length, deferred.length])).toEqual([
				[1, 0],
				[0, 1],
			]);
		});

		it("keeps the peer messages a failed turn took, and hands its steering back", async () => {
			const { contexts, transcript } = await runAgentClient(
				async (live, queue, asides) => {
					asides.push(peerMessage("lane-a: done"));
					queue.push(createUserMessage("use tabs"));
					(await live.claim(new AbortController().signal))?.accept();
				},
				{ first: { stopReason: "error", errorMessage: "agy exited" } },
			);

			expect(contexts).toHaveLength(1);
			expect(convertWithAsides(transcript).map(textOf)).toEqual([
				"<user>start</user>",
				"",
				"<aside>lane-a: done</aside>",
			]);
			expect(liveSteeredTexts(transcript)).toEqual([]);
		});
	});

	it("requeues live steering when its run aborts, even after the queue was replaced", async () => {
		// The steer left the queue for the response (before any ack); queue edits
		// (Alt+Up, Esc's clear) must not lose it, and the empty-submit interrupt redelivers it.
		const { agent, steer, running } = await startLiveSteeredRun();
		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekLiveSteeredMessages()).toEqual([steer]);

		agent.replaceQueues([], []);
		agent.abort();
		await running;

		expect(agent.peekLiveSteeredMessages()).toEqual([]);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
	});

	it("drops withdrawn live steering from the aborted run", async () => {
		// Esc hands the steer back to the editor: the abort must neither requeue nor record it.
		const { agent, steer, running } = await startLiveSteeredRun();

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [steer], followUp: [] });
		agent.abort();
		await running;

		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		expect(agent.state.messages).not.toContain(steer);
	});

	it("drops the prepared context of withdrawn live steering carried into the next turn", async () => {
		// The steer was taken live by a response that ended normally, so the next turn carries it
		// with its prepared context; Esc before that turn's model call must withdraw both.
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		let calls = 0;
		const agent = new Agent({
			initialState: { model: mock.model },
			streamFn: async (model, context, options) => {
				if (++calls === 1) {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					await live.wait(signal);
					(await live.claim(signal))?.accept();
				}
				return mock.stream(model, context, options);
			},
		});
		agent.prepareQueuedMessages = messages => ({
			commit: () => messages.map(message => createUserMessage(`context for ${textOf(message as Message)}`)),
		});
		const held = Promise.withResolvers<void>();
		let beforeCalls = 0;
		agent.addBeforeModelCall(async (_context, signal) => {
			if (++beforeCalls !== 2) return;
			held.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
		});
		const ended: AgentMessage[][] = [];
		const started: AgentMessage[] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") ended.push(event.messages);
			if (event.type === "message_start") started.push(event.message);
		});
		const running = agent.prompt("start");
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await held.promise;

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [steer], followUp: [] });
		agent.abort();
		await running;

		const userTexts = (messages: AgentMessage[]) =>
			messages.filter(m => m.role === "user").map(m => textOf(m as Message));
		expect(userTexts(agent.state.messages)).toEqual(["start"]);
		expect(userTexts(started)).toEqual(["start"]);
		expect(ended.flatMap(userTexts)).toEqual(["start"]);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});
});
