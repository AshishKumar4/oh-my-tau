import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { setDisabledProviders } from "@oh-my-pi/pi-ai/oauth";
import { streamAntigravityCli } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { conversationCallLogPath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/call-usage";
import {
	AgyHost,
	describeToolArguments,
	type AgyConnection,
	type AgyHostOptions,
	type AgyHostSession,
	type AgyScheduler,
	type AgyStepOptions,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import {
	lateToolResultPrompt,
	messageDigest,
	PROMPT_BUDGET_BYTES,
	promptTexts,
	type SentBlocks,
	sentAfter,
	toolResultImagesPrompt,
	updatePrompt,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { assistantMessage } from "./helpers/uai2";
import type {
	AssistantMessage,
	Context,
	LiveSteerClaim,
	LiveSteering,
	Message,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import type {
	ClientCapabilities,
	ContentBlock,
	CreateElicitationResponse,
	PromptRequest,
	PromptResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionConfigOption,
	SessionNotification,
	ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import { isCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { setMessageOrigin } from "@oh-my-pi/pi-ai/utils/message-version";

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
});
const tools: Tool[] = [{ name: "lsp", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const notice = (text: string): Message => ({ role: "user", content: text, attribution: "agent", timestamp: 0 });

/** agy's conversation store, shared by every fake process: the prompts sent to each conversation, in runs. */
const savedConversations = new Map<string, string[][]>();

class Queue<T> {
	#items: T[] = [];
	#waiters: PromiseWithResolvers<T>[] = [];
	push(item: T): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(item);
		else this.#items.push(item);
	}
	next(): Promise<T> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift()!);
		const waiter = Promise.withResolvers<T>();
		this.#waiters.push(waiter);
		return waiter.promise;
	}
}

class Clock {
	readonly timers = new Map<object, { ms: number; callback(): void }>();
	readonly schedule: AgyScheduler = (ms, callback) => {
		const token = {};
		this.timers.set(token, { ms, callback });
		return {
			cancel: () => {
				this.timers.delete(token);
			},
		};
	};
	fire(ms: number): void {
		// Callbacks may schedule new timers; only fire the current matching batch.
		const ready = [...this.timers].filter(([, timer]) => timer.ms === ms);
		for (const [token, timer] of ready) {
			this.timers.delete(token);
			timer.callback();
		}
	}
}

interface FakePrompt {
	request: PromptRequest;
	response: PromiseWithResolvers<PromptResponse>;
}

class FakeAgy implements AgyTransport {
	readonly options: AgyTransportOptions;
	readonly prompts = new Queue<FakePrompt>();
	readonly cancellations = new Queue<void>();
	readonly promptHistory: FakePrompt[] = [];
	readonly loads: string[] = [];
	readonly created: string[] = [];
	readonly configurations: string[] = [];
	/** `_meta` of each session/new and session/load, in order. */
	readonly sessionMeta: unknown[] = [];
	/** What OMP declared it can do at initialize. */
	clientCapabilities: ClientCapabilities | undefined;
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	closed = false;
	cancelMode: "ack" | "hold" | "reject" = "ack";
	autoSteer = true;
	/** Prompts agy refuses while the running one waits for a permission or question answer, as agy 1.5.25 does. */
	refuseWhileAwaitingAnswer = 0;
	failLoad = false;
	/** No sign-in in this process's home: agy refuses to open a conversation. */
	signedOut = false;
	/** The sign-in is refused only once the conversation is open. */
	refused = false;
	/**
	 * The text blocks a load replays from the saved conversation, in runs agy answered: one user chunk per block, and
	 * prompts agy took back to back replay as one run (measured on 1.5.25). Unset, what agy's store holds of it:
	 * the prompts any process sent to that conversation.
	 */
	replayed: string[][] | undefined;
	configureGate: Promise<void> | undefined;
	currentId = "";
	#pending = new Set<FakePrompt>();

	constructor(options: AgyTransportOptions, roster?: readonly string[]) {
		this.options = options;
		const configOptions: SessionConfigOption[] = [
			{
				id: "thought_level",
				name: "Reasoning",
				type: "select",
				currentValue: "medium",
				options: [
					{ value: "medium", name: "Medium" },
					{ value: "high", name: "High" },
				],
			},
		];
		const models: SessionConfigOption[] = roster?.length
			? [
					{
						id: "model",
						name: "Model",
						type: "select",
						currentValue: roster[0] ?? model.id,
						options: roster.map(value => ({ value, name: value })),
					},
				]
			: [];
		this.connection = {
			signal: this.abort.signal,
			// agy 1.5.25 advertises the system-prompt addition it accepts.
			initialize: async params => {
				this.clientCapabilities = params.clientCapabilities;
				return {
					protocolVersion: 1,
					agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
				};
			},
			newSession: async params => {
				this.sessionMeta.push(params._meta);
				this.currentId = crypto.randomUUID();
				this.created.push(this.currentId);
				return { sessionId: this.currentId, configOptions: [...models, ...configOptions] };
			},
			loadSession: async params => {
				this.sessionMeta.push(params._meta);
				if (this.signedOut) throw new RequestError(-32000, "Authentication required");
				if (this.failLoad) throw new Error("Store version is incompatible");
				this.currentId = params.sessionId;
				this.loads.push(params.sessionId);
				for (const run of this.replayed ?? savedConversations.get(params.sessionId) ?? []) {
					for (const text of run) {
						this.options.onUpdate({
							sessionId: this.currentId,
							update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } },
						});
					}
					this.text("replayed text must not leak");
				}
				this.text("replayed text must not leak");
				return { configOptions: [...models, ...configOptions] };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async params => {
				await this.configureGate;
				if (this.refused) throw new RequestError(-32000, "Authentication required");
				if (roster && params.configId === "model" && !roster.includes(String(params.value))) {
					throw new Error(`Unknown model ID: ${params.value}`);
				}
				this.configurations.push(`${params.configId}:${params.value}`);
				const reasoning = String(params.value).startsWith("gpt-oss-") ? [] : configOptions;
				return { configOptions: [...models, ...reasoning] };
			},
			prompt: request => {
				if (this.#pending.size > 0 && this.refuseWhileAwaitingAnswer > 0) {
					this.refuseWhileAwaitingAnswer--;
					this.promptHistory.push({ request, response: Promise.withResolvers<PromptResponse>() });
					return Promise.reject(
						new Error(
							`Can't add this prompt to session ${request.sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
						),
					);
				}
				if (this.autoSteer) for (const old of this.#pending) old.response.resolve({ stopReason: "end_turn" });
				const prompt = { request, response: Promise.withResolvers<PromptResponse>() };
				const run = request.prompt.flatMap(block => (block.type === "text" ? [block.text] : []));
				savedConversations.set(request.sessionId, [...(savedConversations.get(request.sessionId) ?? []), run]);
				this.#pending.add(prompt);
				this.promptHistory.push(prompt);
				this.prompts.push(prompt);
				void prompt.response.promise.then(
					() => this.#pending.delete(prompt),
					() => this.#pending.delete(prompt),
				);
				return prompt.response.promise;
			},
			cancel: async () => {
				this.cancellations.push(undefined);
				if (this.cancelMode === "reject") throw new Error("cancel write failed");
				if (this.cancelMode === "ack") this.acknowledgeCancel();
			},
		};
	}

	acknowledgeCancel(): void {
		for (const prompt of this.#pending) prompt.response.resolve({ stopReason: "cancelled" });
	}
	text(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}
	/** agy ends one model reply. */
	usage(used = 1_000): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "usage_update", used, size: 1_000_000 },
		});
	}
	thought(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
		});
	}
	call(name = "lsp", args: Record<string, unknown> = { path: "a.txt" }, id = this.currentId): Promise<McpToolOutput> {
		this.options.onUpdate({
			sessionId: id,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: crypto.randomUUID(),
				title: `mcp_ide-tools_${name}`,
				status: "in_progress",
			},
		});
		return this.options.onCall(name, args, id);
	}
	/** agy announces or updates one of its own tool calls. */
	native(update: Omit<ToolCallUpdate, "sessionUpdate"> & { sessionUpdate?: "tool_call" | "tool_call_update" }): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "tool_call", title: "", ...update } as SessionNotification["update"],
		});
	}
	/** agy's `ask_question`, sent as a form elicitation; aborting `signal` stands for agy cancelling it. */
	ask(question: string, options: string[], signal?: AbortSignal): Promise<CreateElicitationResponse> {
		return this.options.onElicitation(
			{
				sessionId: this.currentId,
				mode: "form",
				message: question,
				requestedSchema: {
					type: "object",
					properties: { a1: { type: "string", enum: options } },
					required: ["a1"],
				},
			},
			signal,
		);
	}
	permission(toolCall: RequestPermissionRequest["toolCall"]): RequestPermissionResponse {
		return this.options.onPermission({
			sessionId: this.currentId,
			toolCall,
			options: [
				{ optionId: "yes", name: "Allow", kind: "allow_once" },
				{ optionId: "no", name: "Reject", kind: "reject_once" },
			],
		});
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		for (const prompt of this.#pending) prompt.response.reject(new Error("connection closed"));
		this.exit.resolve(0);
	}
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(options: AgyHostOptions = {}, roster?: readonly string[], session?: AgyHostSession) {
	const dir = await mkdtemp(path.join(tmpdir(), "agy-host-test-"));
	const started = new Queue<FakeAgy>();
	const clock = new Clock();
	const instances: FakeAgy[] = [];
	const host = new AgyHost(
		dir,
		{
			startupTimeoutMs: 500,
			cancelTimeoutMs: 60,
			announcementTimeoutMs: 30,
			schedule: clock.schedule,
			startTransport: async input => {
				const fake = new FakeAgy(input, roster);
				instances.push(fake);
				started.push(fake);
				return fake;
			},
			...options,
		},
		session,
	);
	cleanup.push(async () => {
		await host.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	return { host, started, instances, dir, clock };
}

/** What the session queues for a running turn. */
class Steering implements LiveSteering {
	readonly #queued: LiveSteerClaim["messages"][number][] = [];
	readonly #wakers = new Set<() => void>();
	readonly settled: string[] = [];
	/** What the session restates once agy lost part of the conversation; queued at once. */
	restated: string | undefined;
	contextLost(): void {
		if (this.restated !== undefined) this.queue(this.restated);
	}
	/** Queue user input, or developer input such as an advisor note. */
	queue(text: string, role: "user" | "developer" = "user"): void {
		this.#queued.push({ role, content: text, timestamp: 0 });
		for (const wake of this.#wakers) wake();
	}
	wait(signal: AbortSignal): Promise<void> {
		if (this.#queued.length > 0 || signal.aborted) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const wake = () => {
			this.#wakers.delete(wake);
			resolve();
		};
		this.#wakers.add(wake);
		signal.addEventListener("abort", wake, { once: true });
		return promise;
	}
	async claim(): Promise<LiveSteerClaim | undefined> {
		if (this.#queued.length === 0) return undefined;
		const messages = this.#queued.splice(0);
		return {
			messages,
			accept: () => this.settled.push("accepted"),
			reject: () => this.settled.push("rejected"),
		};
	}
}

/** A new OMP process whose agy replays `replayed` from each saved conversation it loads. */
async function restartWith(replayed: string[][]) {
	const state = await fixture({
		startTransport: async input => {
			const agy = new FakeAgy(input);
			agy.replayed = replayed;
			state.instances.push(agy);
			state.started.push(agy);
			return agy;
		},
	});
	return state;
}

function step(
	host: AgyHost,
	messages: Message[],
	extra: Partial<Context> = {},
	signal?: AbortSignal,
	options: Omit<AgyStepOptions, "signal"> = {},
	selected = model,
) {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(selected, stream);
	const done = host.step(selected, { messages, tools, ...extra }, { ...options, signal }, writer);
	done.catch(() => undefined);
	return { writer, done, stream };
}

function result(message: AssistantMessage, text = "actual file body"): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (!call || call.type !== "toolCall") throw new Error("Expected a tool call");
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

async function parked(options: AgyHostOptions = {}, firstOptions: AgyStepOptions = {}) {
	const state = await fixture(options);
	const messages = [user("read a.txt")];
	const first = step(state.host, messages, {}, undefined, firstOptions);
	const fake = await state.started.next();
	const prompt = await fake.prompts.next();
	fake.text("Reading now.");
	const output = fake.call();
	await first.done;
	return { ...state, fake, prompt, output, messages: [...messages, first.writer.output], first };
}

/** The text a step's assistant message shows. */
function replyText(message: AssistantMessage): string {
	return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

/** The user's words restated for agy after its own compaction, as the session sends them. */
function restatement(words: string): UserMessage & { content: string } {
	return {
		role: "user",
		content: `<user-words>${words}</user-words>`,
		attribution: "agent",
		restated: true,
		timestamp: Date.now(),
	};
}

function textOf(blocks: ContentBlock[]): string {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

describe("streamSimple's dispatch to agy", () => {
	it("passes on a request that must continue agy's conversation", async () => {
		const seen: (boolean | undefined)[] = [];
		vi.spyOn(AgyHost.prototype, "step").mockImplementation(async (_model, _context, options, writer) => {
			seen.push(options.continueConversation);
			writer.finish("stop", { type: "antigravityCli", conversationId: "c" });
		});
		const request = (continueConversation?: boolean) =>
			streamSimple(
				model,
				{ messages: [user("write the handoff")], tools },
				{
					apiKey: "test",
					sessionId: crypto.randomUUID(),
					continueConversation,
				},
			).result();

		await request(true);
		await request();

		expect(seen).toEqual([true, undefined]);
	});
});

describe("implicit host retention", () => {
	it("does not let a rejected overlapping request retire the running one", async () => {
		// Without a session-state map the provider makes its own host: its first step stays running.
		const running = Promise.withResolvers<void>();
		let active = false;
		const step = vi.spyOn(AgyHost.prototype, "step").mockImplementation(async () => {
			if (active) throw new Error("Antigravity CLI is already running a request for this session");
			active = true;
			await running.promise;
			active = false;
		});
		// Bun's spyOn cannot take getters: swap them on the prototype for this test only.
		const getters = ["hasActiveStep", "hasPendingTurn"].map(name => {
			const original = Object.getOwnPropertyDescriptor(AgyHost.prototype, name);
			if (!original) throw new Error(`AgyHost has no ${name}`);
			Object.defineProperty(AgyHost.prototype, name, { get: () => active, configurable: true });
			return { name, original };
		});
		const close = vi.spyOn(AgyHost.prototype, "close");
		vi.useFakeTimers();
		try {
			const sessionId = crypto.randomUUID();
			const ask = (text: string) =>
				streamAntigravityCli(model, { messages: [user(text)], tools }, { apiKey: "test", sessionId });
			ask("first");
			await Promise.resolve();
			expect(step).toHaveBeenCalledTimes(1);
			const rejected = await ask("second").result();
			expect(rejected.errorMessage).toContain("already running");

			vi.advanceTimersByTime(60 * 60_000);
			expect(close).not.toHaveBeenCalled();
		} finally {
			running.resolve();
			for (const { name, original } of getters) Object.defineProperty(AgyHost.prototype, name, original);
		}
	});
});

describe("AgyHost stateful steps", () => {
	it("rejects an ACP end that contains no usable model response", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		prompt.response.resolve({ stopReason: "end_turn" });
		await expect(run.done).rejects.toThrow("without a usable response");
		expect(fake.closed).toBe(true);
	});
	it("sends Claude's advertised effort ID and keeps a fixed-effort GPT model selectable", async () => {
		const claude = { ...model, id: "claude-opus-5-5" };
		const gpt = { ...model, id: "gpt-oss-120b-medium", reasoning: false };
		const state = await fixture({}, ["claude-opus-5-5-high", gpt.id]);
		const messages = [user("First question")];
		const first = step(state.host, messages, {}, undefined, { reasoning: "high" }, claude);
		const agy = await state.started.next();
		const claudePrompt = await Promise.race([
			agy.prompts.next(),
			first.done.then(() => {
				throw new Error("Missing Claude prompt");
			}),
		]);
		agy.text("Claude answered");
		claudePrompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const second = step(
			state.host,
			[...messages, first.writer.output, user("Second question")],
			{},
			undefined,
			{},
			gpt,
		);
		const gptPrompt = await Promise.race([
			agy.prompts.next(),
			second.done.then(() => {
				throw new Error("Missing GPT prompt");
			}),
		]);
		agy.text("GPT answered");
		gptPrompt.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(agy.configurations).toEqual(["model:claude-opus-5-5-high", "model:gpt-oss-120b-medium"]);
		expect(second.writer.output.content).toEqual([{ type: "text", text: "GPT answered" }]);
	});
	it("publishes host tools with mixed-type unions without collapsing their properties", async () => {
		// Shape of a typed `yield`: section variants make `data` an object|string union,
		// which the CCA pipeline could only replace with an empty-object fallback (#19502).
		const yieldTool: Tool = {
			name: "yield",
			description: "Submit result",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					type: { anyOf: [{ type: "string" }, { type: "array", minItems: 1, items: { type: "string" } }] },
					data: {
						anyOf: [
							{ type: "object", properties: { status: { enum: ["ok", "fail"], type: "string" } } },
							{ enum: ["ok", "fail"], type: "string" },
						],
					},
					error: { type: "string" },
				},
				required: [],
			},
		};
		const state = await fixture();
		step(state.host, [user("finish")], { tools: [yieldTool] });
		const fake = await state.started.next();
		const [published] = fake.options.tools;
		const props = published.inputSchema.properties;
		expect(props && typeof props === "object" ? Object.keys(props) : []).toEqual(["type", "data", "error"]);
		expect(published.inputSchema).toMatchObject({
			additionalProperties: false,
			properties: { data: { anyOf: [{ type: "object" }, { type: "string" }] } },
		});
	});
	it("parks and resumes multiple serial tool steps under exactly one ACP prompt", async () => {
		const state = await parked();
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		await Promise.resolve();
		expect(released).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		const second = step(state.host, [...state.messages, result(state.first.writer.output)]);
		expect(await state.output).toEqual({ content: [{ type: "text", text: "actual file body" }], isError: false });
		state.fake.text("Next file.");
		const nextOutput = state.fake.call("lsp", { path: "b.txt" });
		await second.done;
		const third = step(state.host, [
			...state.messages,
			result(state.first.writer.output),
			second.writer.output,
			result(second.writer.output, "second body"),
		]);
		await nextOutput;
		state.fake.text("Finished.");
		state.prompt.response.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 10, outputTokens: 7, totalTokens: 17 },
		});
		await third.done;
		expect(state.fake.promptHistory).toHaveLength(1);
		expect(third.writer.output.content).toEqual([{ type: "text", text: "Finished." }]);
		expect(state.host.hasPendingTurn).toBe(false);
	});

	it("cancels an aborted answer in place, so the next message continues the same conversation", async () => {
		const state = await fixture();
		const controller = new AbortController();
		const messages = [user("first question")];
		const results: ToolResultMessage[] = [];
		const first = step(state.host, messages, {}, controller.signal, {
			onToolResult: message => {
				results.push(message);
			},
		});
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("A partial answer");
		// agy's own tool calls in the aborted answer stay agy's: one finished, one cut off by the abort.
		fake.native({ toolCallId: "n1", title: "run_command", kind: "execute", status: "completed" });
		fake.native({ toolCallId: "n2", title: "run_command", kind: "execute", status: "in_progress" });
		controller.abort();
		await expect(first.done).rejects.toThrow("Request was aborted");
		await fake.cancellations.next();
		expect(fake.closed).toBe(false);

		const aborted: AssistantMessage = { ...first.writer.output, stopReason: "aborted" };
		expect(aborted.content.filter(block => block.type === "toolCall")).toHaveLength(2);
		const second = step(state.host, [...messages, aborted, ...results, user("second question")]);
		const prompt = await fake.prompts.next();
		// Only the new message is sent: no replay, no new or reloaded conversation, no restart.
		expect(textOf(prompt.request.prompt)).toBe("second question");
		expect(state.instances).toHaveLength(1);
		expect(fake.created).toHaveLength(1);
		expect(fake.loads).toEqual([]);
		fake.text("Second answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(second.writer.output.content).toEqual([{ type: "text", text: "Second answer." }]);
	});

	it("reports a cancelled turn's calls from agy's call log with the next step, counting each call once", async () => {
		const state = await fixture();
		const controller = new AbortController();
		const messages = [user("first question")];
		const first = step(state.host, messages, {}, controller.signal);
		const fake = await state.started.next();
		await fake.prompts.next();
		// agy's per-call log; a cancelled turn's ACP reply carries no usage at all.
		const log = conversationCallLogPath(state.dir, fake.created[0]!);
		await mkdir(path.dirname(log), { recursive: true });
		const call = (input: number, cached: number, output: number) =>
			`${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date().toISOString(), input_tokens: input, cache_read_tokens: cached, output_tokens: output })}\n`;
		await appendFile(log, call(70_000, 0, 900));
		fake.text("A partial answer");
		controller.abort();
		await expect(first.done).rejects.toThrow("Request was aborted");
		await fake.cancellations.next();

		const aborted: AssistantMessage = { ...first.writer.output, stopReason: "aborted" };
		const second = step(state.host, [...messages, aborted, user("second question")]);
		const prompt = await fake.prompts.next();
		await appendFile(log, call(2_000, 70_900, 40));
		fake.text("Second answer.");
		prompt.response.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 2_000, cachedReadTokens: 70_900, outputTokens: 40, totalTokens: 72_940 },
		});
		await second.done;

		expect(second.writer.output.usage).toMatchObject({ input: 72_000, cacheRead: 70_900, output: 940 });
		// Nothing logged since: the next step reports no calls again.
		const third = step(state.host, [
			...messages,
			aborted,
			user("second question"),
			second.writer.output,
			user("third"),
		]);
		const thirdPrompt = await fake.prompts.next();
		fake.text("Third answer.");
		thirdPrompt.response.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
		});
		await third.done;
		expect(third.writer.output.usage).toMatchObject({ input: 0, cacheRead: 0, output: 0 });
	});

	it("tells the step in which agy compacted the conversation on its own, once", async () => {
		const state = await fixture();
		const messages = [user("first question")];
		const first = step(state.host, messages);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const log = conversationCallLogPath(state.dir, fake.created[0]!);
		await mkdir(path.dirname(log), { recursive: true });
		const record = (source: string, type: string) =>
			`${JSON.stringify({ step_index: 1, source, type, created_at: new Date().toISOString(), input_tokens: 780_000, cache_read_tokens: 0, output_tokens: 8_000, content: "# Resuming from a compaction" })}\n`;
		await appendFile(log, record("SYSTEM", "CHECKPOINT"));
		fake.text("First answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		expect(first.writer.output.providerPayload).toMatchObject({ type: "antigravityCli", compacted: true });
		// Its summary is a call like any other.
		expect(first.writer.output.usage).toMatchObject({ input: 780_000, output: 8_000 });

		const second = step(state.host, [...messages, first.writer.output, user("second question")]);
		const next = await fake.prompts.next();
		await appendFile(log, record("MODEL", "PLANNER_RESPONSE"));
		fake.text("Second answer.");
		next.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(second.writer.output.providerPayload).toMatchObject({ type: "antigravityCli" });
		expect(second.writer.output.providerPayload).not.toHaveProperty("compacted");
	});

	it("keeps a parked turn when only the effort changes, and applies the effort from the next turn", async () => {
		const state = await parked();
		const toolResult = result(state.first.writer.output);
		const second = step(state.host, [...state.messages, toolResult], {}, undefined, { reasoning: "high" });
		// The held tool result returns into the same live ACP turn.
		expect(await state.output).toEqual({ content: [{ type: "text", text: "actual file body" }], isError: false });
		state.fake.text("Done with a.txt.");
		state.prompt.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(state.fake.closed).toBe(false);
		expect(state.fake.created).toHaveLength(1);
		expect(state.fake.promptHistory).toHaveLength(1);
		expect(state.fake.configurations).not.toContain("thought_level:high");

		const third = step(
			state.host,
			[...state.messages, toolResult, second.writer.output, user("now b.txt")],
			{},
			undefined,
			{ reasoning: "high" },
		);
		const prompt = await state.fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toBe("now b.txt");
		expect(state.fake.configurations).toContain("thought_level:high");
		state.fake.text("Done with b.txt.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await third.done;
		expect(state.fake.created).toHaveLength(1);
	});

	it("accepts steering before returning the held tool result and ignores the old prompt end", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		const next = step(state.host, [...state.messages, result(state.first.writer.output), user("also check b.txt")]);
		const steer = await state.fake.prompts.next();
		expect(released).toBe(false);
		expect(next.writer.done).toBe(false);
		state.prompt.response.resolve({ stopReason: "end_turn" });
		await state.output;
		expect(textOf(steer.request.prompt)).toBe("also check b.txt");
		state.fake.text("Steered response.");
		steer.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(next.writer.output.content).toEqual([{ type: "text", text: "Steered response." }]);
	});

	it("steers parked MCP images and links mixed and image-only MCP replies to their prompt envelopes", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		const firstImage = { type: "image" as const, data: "c21hbGw=", mimeType: "image/jpeg" };
		const firstCall = state.first.writer.output.content.find(block => block.type === "toolCall");
		if (!firstCall || firstCall.type !== "toolCall") throw new Error("Expected first tool call");
		const firstResult: ToolResultMessage = {
			...result(state.first.writer.output, "Read image file [image/jpeg]"),
			content: [{ type: "text", text: "Read image file [image/jpeg]" }, firstImage],
		};
		const second = step(state.host, [...state.messages, firstResult]);
		const imageSteer = await state.fake.prompts.next();
		expect(released).toBe(false);
		expect(imageSteer.request.prompt).toEqual([
			{ type: "text", text: `<tool_result id=${JSON.stringify(firstCall.id)} name="lsp">` },
			firstImage,
			{ type: "text", text: "</tool_result>" },
		]);
		state.prompt.response.resolve({ stopReason: "end_turn" });
		expect(await state.output).toEqual({
			content: [
				{ type: "text", text: "Read image file [image/jpeg]" },
				{
					type: "text",
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(firstCall.id)} name="lsp">`),
				},
			],
			isError: false,
		});
		state.fake.text("Checking second image.");
		const secondOutput = state.fake.call("lsp", { path: "b.png" });
		await second.done;

		const secondImage = { type: "image" as const, data: "c2Vjb25k", mimeType: "image/png" };
		const secondCall = second.writer.output.content.find(block => block.type === "toolCall");
		if (!secondCall || secondCall.type !== "toolCall") throw new Error("Expected second tool call");
		const imageOnlyResult: ToolResultMessage = {
			...result(second.writer.output),
			content: [secondImage],
		};
		const third = step(state.host, [
			...state.messages,
			firstResult,
			second.writer.output,
			imageOnlyResult,
			user("compare both"),
		]);
		const combinedSteer = await state.fake.prompts.next();
		imageSteer.response.resolve({ stopReason: "end_turn" });
		expect(await secondOutput).toEqual({
			content: [
				{
					type: "text",
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(secondCall.id)} name="lsp">`),
				},
			],
			isError: false,
		});
		expect(combinedSteer.request.prompt).toEqual([
			{ type: "text", text: `<tool_result id=${JSON.stringify(secondCall.id)} name="lsp">` },
			secondImage,
			{ type: "text", text: "</tool_result>" },
			{ type: "text", text: "compare both" },
		]);
		state.fake.text("Both show benches.");
		combinedSteer.response.resolve({ stopReason: "end_turn" });
		await third.done;
		expect(third.writer.output.content).toEqual([{ type: "text", text: "Both show benches." }]);
	});

	it("waits for confirmed cancellation before releasing a deadline-held MCP call or sending its late result", async () => {
		const state = await parked({ holdLimitMs: 20, cancelTimeoutMs: 300 });
		state.fake.cancelMode = "hold";
		let released = false;
		void state.output.then(() => {
			released = true;
		});
		state.clock.fire(20);
		await state.fake.cancellations.next();
		expect(released).toBe(false);
		const next = step(state.host, [...state.messages, result(state.first.writer.output, "late actual body")]);
		await Promise.resolve();
		expect(state.fake.promptHistory).toHaveLength(1);
		state.fake.acknowledgeCancel();
		expect((await state.output).isError).toBe(true);
		const late = await state.fake.prompts.next();
		expect(textOf(late.request.prompt)).toContain("late actual body");
		state.fake.text("Late result received.");
		late.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("sends agy nothing of its own while a detached tool runs, then the late result to the same conversation", async () => {
		const state = await parked({ holdLimitMs: 10 });
		state.clock.fire(10);
		await state.fake.cancellations.next();
		expect((await state.output).isError).toBe(true);
		expect(state.clock.timers.size).toBe(0);
		expect(state.fake.promptHistory).toHaveLength(1);

		const late = step(state.host, [...state.messages, result(state.first.writer.output, "late actual body")]);
		const prompt = await state.fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain("late actual body");
		state.fake.text("Late result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await late.done;
		expect(state.fake.created).toHaveLength(1);
		expect(late.writer.output.content).toEqual([{ type: "text", text: "Late result received." }]);
	});

	// Contract: the operator's pause (`disabledProviders`) admits no agy process and no agy turn,
	// whatever key reached the host.
	it("refuses turns and spawns while disabledProviders lists agy", async () => {
		const state = await parked({ holdLimitMs: 10 });
		try {
			state.clock.fire(10);
			await state.fake.cancellations.next();
			await state.output;
			setDisabledProviders(["antigravity-cli"]);
			const prompts = state.fake.promptHistory.length;
			await expect(
				step(state.host, [...state.messages, result(state.first.writer.output, "late body")]).done,
			).rejects.toThrow("listed in disabledProviders");
			expect(state.fake.promptHistory).toHaveLength(prompts);
			const fresh = await fixture();
			await expect(step(fresh.host, [user("hello")]).done).rejects.toThrow("listed in disabledProviders");
			expect(fresh.instances).toHaveLength(0);
		} finally {
			setDisabledProviders([]);
		}
	});

	// Contract: a pause that lands while the host awaits agy wins: the host stops, and no prompt,
	// tool result or new agy process follows it.
	describe("a pause landing mid-step", () => {
		afterEach(() => setDisabledProviders([]));

		it("before the first prompt, while agy applies the model settings", async () => {
			const gate = Promise.withResolvers<void>();
			const instances: FakeAgy[] = [];
			const state = await fixture({
				startTransport: async input => {
					const fake = new FakeAgy(input);
					fake.configureGate = gate.promise;
					instances.push(fake);
					return fake;
				},
			});
			const run = step(state.host, [user("hello")]);
			while (instances.length === 0) await Bun.sleep(0);
			setDisabledProviders(["antigravity-cli"]);
			gate.resolve();
			await expect(run.done).rejects.toThrow("listed in disabledProviders");
			expect(instances[0]?.promptHistory).toHaveLength(0);
			expect(instances[0]?.closed).toBe(true);
		});

		it("while a tool call is parked, before its result reaches agy", async () => {
			const state = await parked();
			setDisabledProviders(["antigravity-cli"]);
			expect(state.fake.closed).toBe(true);
			const next = step(state.host, [...state.messages, result(state.first.writer.output, "secret body")]);
			await expect(next.done).rejects.toThrow("listed in disabledProviders");
			expect(JSON.stringify(await state.output)).not.toContain("secret body");
			expect(state.fake.promptHistory).toHaveLength(1);
		});

		it("while the previous agy exits, before a new one starts", async () => {
			const state = await fixture();
			const first = step(state.host, [user("hello")]);
			const fake = await state.started.next();
			const prompt = await fake.prompts.next();
			fake.text("Hi.");
			prompt.response.resolve({ stopReason: "end_turn" });
			await first.done;
			const close = fake.close.bind(fake);
			fake.close = () => {
				setDisabledProviders(["antigravity-cli"]);
				close();
			};
			// Another tool roster moves agy to a new process.
			const moved = step(state.host, [user("hello"), first.writer.output, user("again")], { tools: [] });
			await expect(moved.done).rejects.toThrow("listed in disabledProviders");
			expect(state.instances).toHaveLength(1);
		});
	});

	// Antigravity terms §6(b): the store is agy's, shared with the user's own agy. Disposing a host
	// leaves every file of the conversations it created where agy wrote them.
	it("leaves the conversations it created in agy's store when disposed", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const id = fake.currentId;
		const appDir = path.join(state.dir, "antigravity-cli");
		const files = [
			path.join(appDir, "conversations", `${id}.db`),
			path.join(appDir, "conversations", `${id}.db-wal`),
			path.join(appDir, "annotations", `${id}.pbtxt`),
			path.join(appDir, "brain", id, "notes.md"),
		];
		for (const file of files) {
			await mkdir(path.dirname(file), { recursive: true });
			await Bun.write(file, "agy's");
		}
		fake.text("Hi.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		await state.host.dispose();
		for (const file of files) expect(await Bun.file(file).text()).toBe("agy's");
	});

	// Antigravity terms §6(b): OMP never edits agy's conversation store. A rollback reseeds a new
	// conversation through ACP instead of copying and truncating agy's database.
	it("reseeds a rolled-back transcript through ACP and leaves agy's conversation store untouched", async () => {
		const state = await fixture();
		const first = step(state.host, [user("remember 41")]);
		const fake = await state.started.next();
		const firstPrompt = await fake.prompts.next();
		const sourceId = fake.currentId;
		const store = path.join(state.dir, "antigravity-cli", "conversations", `${sourceId}.db`);
		await mkdir(path.dirname(store), { recursive: true });
		const db = new Database(store);
		cleanup.push(async () => {
			db.close();
		});
		for (const table of ["steps", "gen_metadata", "executor_metadata", "parent_references"]) {
			db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, body TEXT)`);
			db.run(`INSERT INTO ${table} VALUES (0, '41')`);
		}
		db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
		db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [sourceId, crypto.randomUUID()]);
		const storeFiles = async () => (await readdir(path.dirname(store))).sort();
		const before = await storeFiles();
		fake.text("Remembered 41.");
		firstPrompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const payload = first.writer.output.providerPayload;
		expect(payload?.type === "antigravityCli" ? payload.checkpoint : "wrong payload").toBeUndefined();
		const second = step(state.host, [user("remember 41"), first.writer.output, user("overwrite 77")]);
		const secondPrompt = await fake.prompts.next();
		fake.text("Remembered 77.");
		secondPrompt.response.resolve({ stopReason: "end_turn" });
		await second.done;

		const branch = step(state.host, [user("remember 41"), first.writer.output, user("what was the first number?")]);
		const branchPrompt = await fake.prompts.next();
		expect(fake.loads).toEqual([]);
		expect(fake.created).toHaveLength(2);
		expect(textOf(branchPrompt.request.prompt)).toContain("Remembered 41.");
		expect(textOf(branchPrompt.request.prompt)).toContain("what was the first number?");
		// No sidecar, no forked database: the store directory holds what agy wrote.
		expect(await storeFiles()).toEqual(before);
		expect(db.query("SELECT body FROM steps ORDER BY idx").all()).toEqual([{ body: "41" }]);
		fake.text("41");
		branchPrompt.response.resolve({ stopReason: "end_turn" });
		await branch.done;
	});

	it("kills a turn when cancellation is not acknowledged, then reseeds instead of resuming it", async () => {
		const state = await parked({ holdLimitMs: 10, cancelTimeoutMs: 15 });
		state.fake.cancelMode = "hold";
		state.clock.fire(10);
		await state.fake.cancellations.next();
		state.clock.fire(15);
		await state.fake.exited;
		expect(state.fake.closed).toBe(true);
		expect((await state.output).isError).toBe(true);
		const next = step(state.host, [...state.messages, result(state.first.writer.output, "result survives reseed")]);
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain("result survives reseed");
		restarted.text("Result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("does not treat an end_turn response as successful cancellation", async () => {
		const state = await parked({ holdLimitMs: 10, cancelTimeoutMs: 100 });
		state.fake.cancelMode = "hold";
		state.clock.fire(10);
		await state.fake.cancellations.next();
		state.prompt.response.resolve({ stopReason: "end_turn" });
		await state.fake.exited;
		expect(state.fake.closed).toBe(true);
		expect((await state.output).isError).toBe(true);
	});

	it("keeps the conversation when OMP rewrites agy's last reply, and reseeds when another reply replaced it", async () => {
		const state = await parked();
		const reply = state.first.writer.output;
		const rewritten: AssistantMessage = {
			...reply,
			content: reply.content.map(block => (block.type === "text" ? { ...block, text: "Rewritten text" } : block)),
		};
		// agy keeps the reply it wrote; the parked call gets its result in the same turn.
		const next = step(state.host, [user("read a.txt"), rewritten, result(rewritten)]);
		expect(await state.output).toEqual({ content: [{ type: "text", text: "actual file body" }], isError: false });
		state.fake.text("Done.");
		state.prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(state.fake.created).toHaveLength(1);
		expect(state.fake.promptHistory).toHaveLength(1);

		// A branch switch puts a different reply where agy's was: agy lacks it, so it starts over.
		const other: AssistantMessage = {
			...reply,
			content: [{ type: "text", text: "Another branch" }],
			stopReason: "stop",
			// Made later than any reply this test streams.
			timestamp: reply.timestamp + 60_000,
		};
		const branch = step(state.host, [user("read a.txt"), other, user("go on")]);
		const prompt = await state.fake.prompts.next();
		expect(state.fake.created).toHaveLength(2);
		expect(textOf(prompt.request.prompt)).toContain("Another branch");
		state.fake.text("Branch received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await branch.done;
	});

	it("restarts on tool-set changes and carries the actual result and historical images into the reseed", async () => {
		const state = await parked();
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		const toolResult = result(state.first.writer.output);
		toolResult.content.push(image);
		const next = step(state.host, [...state.messages, toolResult], {
			tools: [...tools, { name: "task", description: "Start a task", parameters: type({ text: "string" }) }],
		});
		const restarted = await state.started.next();
		const prompt = await restarted.prompts.next();
		expect(state.fake.closed).toBe(true);
		expect(restarted.options.tools).toHaveLength(2);
		expect(prompt.request.prompt).toContainEqual(image);
		restarted.text("Image received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("releasing a finished side request stops its agy and forgets it, while the main session continues", async () => {
		const states = new Map<string, ProviderSessionState>();
		const main = await fixture({}, undefined, { id: "main", key: "main-key", states });
		const side = await fixture({}, undefined, { id: "main:side", key: "side-key", states });
		states.set("main-key", main.host).set("side-key", side.host);
		const answer = async (state: typeof main, messages: Message[]) => {
			const run = step(state.host, messages);
			const fake = await state.started.next();
			const prompt = await fake.prompts.next();
			fake.text("Answered.");
			prompt.response.resolve({ stopReason: "end_turn" });
			await run.done;
			return { fake, output: run.writer.output };
		};
		const first = await answer(main, [user("hello")]);
		const aside = await answer(side, [user("summarize this")]);

		expect(main.host.releaseSession("main:side")).toBeUndefined();
		const released = side.host.releaseSession("main:side");
		expect([...states.keys()]).toEqual(["main-key"]);
		await released;
		expect(aside.fake.closed).toBe(true);
		expect(first.fake.closed).toBe(false);

		const next = step(main.host, [user("hello"), first.output, user("go on")]);
		const prompt = await first.fake.prompts.next();
		first.fake.text("Going on.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(replyText(next.writer.output)).toBe("Going on.");
	});

	it("keeps agy running between steps, however long the session waits for its next input", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		// agy tells the model that its background work stopped whenever its process starts anew: nothing here ends it.
		expect(state.clock.timers.size).toBe(0);
		const second = step(state.host, [user("hello"), first.writer.output, user("read a.txt")]);
		const continuation = await fake.prompts.next();
		fake.text("Reading.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(state.instances).toHaveLength(1);
		expect(fake.loads).toEqual([]);
	});

	it.each([
		["a question", ["the other fork's question"]],
		["a continue prompt of its own", ["Continue."]],
		["a question and this session's own last words", ["the other fork's question", "hello"]],
	])("in a new process, starts over when another fork moved the saved conversation on with %s", async (_, foreign) => {
		const state = await restartWith([["hello"]]);
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;

		// A fork sharing the saved conversation took another turn in it before this session's tools changed.
		const messages = [user("hello"), first.writer.output, user("read a.txt")];
		const second = step(state.host, messages, { tools: [] });
		const restarted = await state.started.next();
		restarted.replayed = [["hello"], ...foreign.map(text => [text])];
		const handoff = await restarted.prompts.next();
		expect(restarted.created).toHaveLength(1);
		const text = textOf(handoff.request.prompt);
		expect(text).toContain("<handoff>");
		expect(text).toContain("read a.txt");
		restarted.text("Reading.");
		handoff.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});

	it("reloads completed conversation state on a tool-set change without leaking replay chunks", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const id = state.host.conversationId;
		if (!id) throw new Error("Completed turn lost its conversation");
		const second = step(state.host, [user("hello"), first.writer.output, user("continue")], { tools: [] });
		const restarted = await state.started.next();
		const continuation = await restarted.prompts.next();
		expect(restarted.loads).toEqual([id]);
		expect(continuation.request.prompt).toEqual([{ type: "text", text: "continue" }]);
		expect(second.writer.output.content).toEqual([]);
		restarted.text("Continued.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});

	it("ignores post-terminal updates while the next step is still being configured", async () => {
		const state = await fixture();
		const first = step(state.host, [user("first")]);
		const fake = await state.started.next();
		const initial = await fake.prompts.next();
		fake.text("First answer.");
		initial.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const next = step(state.host, [user("first"), first.writer.output, user("second")]);
		fake.text("late text from the old turn");
		const prompt = await fake.prompts.next();
		expect(next.writer.output.content).toEqual([]);
		fake.text("Second answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(first.writer.output.content).toEqual([{ type: "text", text: "First answer." }]);
	});
	it("reseeds the supplied transcript when a native session load rejects", async () => {
		const state = await fixture();
		const first = step(state.host, [user("remember image")]);
		const fake = await state.started.next();
		const initial = await fake.prompts.next();
		fake.text("Remembered.");
		initial.response.resolve({ stopReason: "end_turn" });
		await first.done;
		// The store agy left is one this agy cannot read.
		savedConversations.delete(state.host.conversationId ?? "");
		const second = step(state.host, [user("remember image"), first.writer.output, user("continue")], { tools: [] });
		const reloader = await state.started.next();
		reloader.failLoad = true;
		const reseeded = await state.started.next();
		const prompt = await reseeded.prompts.next();
		expect(reloader.closed).toBe(true);
		expect(textOf(prompt.request.prompt)).toContain("Remembered.");
		reseeded.text("Continued from replay.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});

	it("stops and settles pending tools when a steering prompt rejects", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		const next = step(state.host, [...state.messages, result(state.first.writer.output), user("steer")]);
		const steer = await state.fake.prompts.next();
		steer.response.reject(new Error("prompt rejected"));
		await expect(next.done).rejects.toThrow("prompt rejected");
		expect((await state.output).isError).toBe(true);
		expect(state.fake.closed).toBe(true);
	});

	it("aborts setup promptly even when the pending configuration never settles", async () => {
		const state = await fixture();
		const abort = new AbortController();
		const run = step(state.host, [user("hi")], {}, abort.signal);
		const fake = await state.started.next();
		fake.configureGate = Promise.withResolvers<void>().promise;
		abort.abort();
		await expect(run.done).rejects.toThrow("aborted");
		expect(fake.closed).toBe(true);
	});

	it("aborts during steering without waiting for either ACP prompt", async () => {
		const state = await parked();
		state.fake.autoSteer = false;
		const abort = new AbortController();
		const next = step(
			state.host,
			[...state.messages, result(state.first.writer.output), user("steer")],
			{},
			abort.signal,
		);
		await state.fake.prompts.next();
		abort.abort();
		await expect(next.done).rejects.toThrow("aborted");
		expect((await state.output).isError).toBe(true);
		expect(state.fake.closed).toBe(true);
	});

	it("settles a parked tool and active step on process exit", async () => {
		const state = await parked();
		state.fake.exit.resolve(23);
		await state.output;
		expect(state.fake.closed).toBe(true);
		const next = step(state.host, [...state.messages, result(state.first.writer.output)]);
		const restarted = await state.started.next();
		await restarted.prompts.next();
		restarted.exit.resolve(24);
		await expect(next.done).rejects.toThrow("exited with code 24");
	});

	it("never emits unknown, foreign or unannounced tool calls", async () => {
		for (const kind of ["unknown", "foreign", "unannounced"] as const) {
			const state = await fixture();
			const run = step(state.host, [user("lsp")]);
			const fake = await state.started.next();
			await fake.prompts.next();
			const call =
				kind === "unannounced"
					? fake.options.onCall("lsp", { path: "a" }, fake.currentId)
					: fake.call(
							kind === "unknown" ? "missing" : "lsp",
							{ path: "a" },
							kind === "foreign" ? crypto.randomUUID() : fake.currentId,
						);
			if (kind === "unannounced" || kind === "foreign") state.clock.fire(30);
			expect((await call).isError).toBe(true);
			await expect(run.done).rejects.toThrow();
			expect(run.writer.output.content.some(block => block.type === "toolCall")).toBe(false);
			expect(fake.closed).toBe(true);
		}
	});

	it("returns invalid tool arguments to the model and parks a corrected call", async () => {
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("lsp", { path: 2 }, fake.currentId);
		const text = output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		const [diagnostic, schema] = text.split("Expected schema: ");
		const advertised = fake.options.tools.find(tool => tool.name === "lsp")?.inputSchema;
		if (!advertised) throw new Error("Missing read tool schema");
		expect(output.isError).toBe(true);
		expect(diagnostic).toContain("lsp");
		expect(diagnostic).toContain("path: expected string, received integer");
		expect(schema).toBe(JSON.stringify(advertised));
		expect(state.host.hasPendingTurn).toBe(true);
		const corrected = fake.call("lsp", { path: "a" });
		let released = false;
		void corrected.then(() => {
			released = true;
		});
		await run.done;
		expect(released).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		expect((await corrected).isError).toBe(true);
	});

	it("returns the expected schema when a required argument is missing", async () => {
		const fileTool: Tool = {
			name: "lsp",
			description: "Read a file",
			parameters: type({ file_path: "string" }),
		};
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")], { tools: [fileTool] });
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("lsp", { path: 2 }, fake.currentId);
		const text = textOf(output.content);
		const advertised = fake.options.tools.find(tool => tool.name === "lsp")?.inputSchema;
		if (!advertised) throw new Error("Missing read tool schema");
		expect(output.isError).toBe(true);
		expect(text).toContain("file_path: is required");
		expect(text).toContain("Expected schema: ");
		expect(text).toContain(JSON.stringify(advertised));
		expect(run.writer.output.content.some(block => block.type === "toolCall")).toBe(false);
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		await expect(run.done).rejects.toThrow("session closed");
	});

	it("bounds a large invalid-arguments diagnostic and keeps the turn active", async () => {
		const keys = Array.from({ length: 200 }, (_, index) => `key${index}`);
		const wide: Tool = {
			name: "wide",
			description: "Wide schema",
			parameters: type(Object.fromEntries(keys.map(key => [key, "string"]))),
		};
		const state = await fixture();
		const run = step(state.host, [user("wide")], { tools: [wide] });
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("wide", {}, fake.currentId);
		const text = output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text.length).toBeLessThanOrEqual(16_387);
		expect(text).toContain("more");
		expect(state.host.hasPendingTurn).toBe(true);
		state.host.close();
		await expect(run.done).rejects.toThrow("session closed");
	});

	it("bounds long diagnostic paths without dropping the expected schema", () => {
		const message = describeToolArguments(
			{
				name: "lsp",
				description: "Read",
				inputSchema: {
					type: "object",
					properties: {},
					additionalProperties: false,
				},
			},
			{ ["x".repeat(17_000)]: 1 },
		);
		expect(message).toContain("Expected schema:");
		expect(message.length).toBeLessThanOrEqual(16_387);
	});

	it("close clears pending calls and deadline timers without a later cancel", async () => {
		const state = await parked({ holdLimitMs: 10 });
		state.host.close();
		expect((await state.output).isError).toBe(true);
		state.clock.fire(10);
		expect(state.clock.timers.size).toBe(0);
		expect(state.fake.closed).toBe(true);
		expect(state.host.hasPendingTurn).toBe(false);
	});

	it("closes a transport that arrives after an abort during startup", async () => {
		const gate = Promise.withResolvers<AgyTransport>();
		let startup: AgyTransportOptions | undefined;
		const started = Promise.withResolvers<void>();
		const state = await fixture({
			startTransport: options => {
				startup = options;
				started.resolve();
				return gate.promise;
			},
		});
		const abort = new AbortController();
		const first = step(state.host, [user("hi")], {}, abort.signal);
		await started.promise;
		abort.abort();
		await expect(first.done).rejects.toThrow("aborted");
		if (!startup) throw new Error("Missing transport options");
		const late = new FakeAgy(startup);
		gate.resolve(late);
		await late.exited;
		expect(late.closed).toBe(true);
	});

	it("times out setup without leaking the old transport", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hi")]);
		const fake = await state.started.next();
		const gate = Promise.withResolvers<void>();
		fake.configureGate = gate.promise;
		const configuring = Promise.withResolvers<void>();
		const configure = fake.connection.setSessionConfigOption;
		fake.connection.setSessionConfigOption = params => {
			configuring.resolve();
			return configure(params);
		};
		await configuring.promise;
		state.clock.fire(500);
		await expect(first.done).rejects.toThrow("setup timed out");
		expect(fake.closed).toBe(true);
		gate.resolve();
	});

	it("does not subtract cache reads from ACP's already-uncached input usage", () => {
		const writer = new StepWriter(model, new AssistantMessageEventStream());
		writer.usage(408, {
			inputTokens: 319,
			outputTokens: 25,
			cachedReadTokens: 64,
			cachedWriteTokens: 0,
			thoughtTokens: 0,
			totalTokens: 408,
		});
		expect(writer.output.usage.input).toBe(319);
		expect(writer.output.usage.cacheRead).toBe(64);
		expect(writer.output.usage.output).toBe(25);
		expect(writer.output.usage.totalTokens).toBe(408);
		expect(writer.output.usage.contextTokens).toBe(408);
	});
	it("keeps completed stream output immutable and emits exactly one terminal event", () => {
		const stream = new AssistantMessageEventStream();
		const writer = new StepWriter(model, stream);
		writer.thinking("reasoning");
		writer.text("answer");
		writer.finish("stop", { type: "antigravityCli", conversationId: crypto.randomUUID() });
		const snapshot = JSON.stringify(writer.output);
		writer.text("late");
		writer.thinking("late");
		writer.usage(999);
		writer.fail({ stopReason: "error", message: "late failure", status: 500, id: 500, modelScoped: false });
		expect(JSON.stringify(writer.output)).toBe(snapshot);
		expect(stream.queue.map(event => event.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
	});
	it("rejects concurrent steps while the first request is still starting", async () => {
		const state = await fixture();
		const first = step(state.host, [user("first")]);
		const second = step(state.host, [user("second")]);
		await expect(second.done).rejects.toThrow("already running");
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
	});
});

describe("AgyHost quota retry notices", () => {
	async function quotaFailure(notify: (fake: FakeAgy, text: string) => void, notice: string) {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		notify(fake, notice);
		// agy keeps retrying until cancelled; later notices must not reach the transcript either.
		fake.text("⚠ API error (attempt 2): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.");
		const error: unknown = await run.done.then(
			() => undefined,
			cause => cause,
		);
		return { fake, run, error };
	}

	for (const [kind, notify] of [
		["message", (fake: FakeAgy, text: string) => fake.text(text)],
		["thought", (fake: FakeAgy, text: string) => fake.thought(text)],
	] as const) {
		it(`cancels the turn and fails with a 429 when a ${kind} chunk reports quota exhaustion`, async () => {
			const { fake, run, error } = await quotaFailure(
				notify,
				"⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
			);
			await fake.cancellations.next();
			const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
			expect(result.status).toBe(429);
			expect(result.message).toContain("RESOURCE_EXHAUSTED (code 429)");
			expect(AIError.isUsageLimitOutcome(result.status, result.message)).toBe(true);
			expect(run.writer.output.content).toEqual([]);
			expect(fake.closed).toBe(true);
		});

		it(`detects a quota notice split across ${kind} chunks`, async () => {
			const { fake, run, error } = await quotaFailure((fake, text) => {
				for (const chunk of text.split("|")) notify(fake, chunk);
			}, "⚠ API |error (attempt 1): |RESOURCE_|EXHAUSTED (code 429): Resource has been exhausted.");
			await fake.cancellations.next();
			const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
			expect(result.status).toBe(429);
			expect(result.message).toContain("RESOURCE_EXHAUSTED (code 429)");
			expect(run.writer.output.content).toEqual([]);
		});
	}

	it("resumes agy's saved conversation after a failed turn: a retry asks agy to continue, new input goes as is", async () => {
		let replayed: string[][] = [];
		const state = await fixture({
			startTransport: async input => {
				const agy = new FakeAgy(input);
				agy.replayed = replayed;
				state.instances.push(agy);
				state.started.push(agy);
				return agy;
			},
		});
		const first = step(state.host, [user("remember zebra")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Noted.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const reply = first.writer.output;
		const conversationId = fake.currentId;

		// agy runs into an exhausted quota on the next turn: OMP cancels it and stops the process.
		const failed = step(state.host, [user("remember zebra"), reply, user("what was it?")]);
		await fake.prompts.next();
		fake.text(
			"⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
		);
		await expect(failed.done).rejects.toThrow();
		await fake.cancellations.next();
		expect(fake.closed).toBe(true);

		// The agent retries the same request: agy already holds the question and owes its answer.
		replayed = [["remember zebra"], ["what was it?"]];
		const firstRetry = step(state.host, [user("remember zebra"), reply, user("what was it?")]);
		const retried = await state.started.next();
		const continued = await retried.prompts.next();
		expect(retried.loads).toEqual([conversationId]);
		expect(retried.created).toEqual([]);
		expect(continued.request.prompt).toEqual([{ type: "text", text: "Continue." }]);
		// The retry fails too; agy keeps the continue prompt, which the transcript never records.
		retried.text(
			"⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
		);
		await expect(firstRetry.done).rejects.toThrow();
		await retried.cancellations.next();

		replayed = [["remember zebra"], ["what was it?"], ["Continue."]];
		const retry = step(state.host, [user("remember zebra"), reply, user("what was it?")]);
		const agy = await state.started.next();
		const resumed = await agy.prompts.next();
		expect(agy.loads).toEqual([conversationId]);
		expect(agy.created).toEqual([]);
		expect(resumed.request.prompt).toEqual([{ type: "text", text: "Continue." }]);
		agy.text("Zebra.");
		resumed.response.resolve({ stopReason: "end_turn" });
		await retry.done;
		const answer = retry.writer.output;
		expect(answer.providerPayload).toMatchObject({ conversationId, textBlocks: 4 });

		// Another failure, kept in the transcript this time; the user moves on with new input.
		const history = [user("remember zebra"), reply, user("what was it?"), answer, user("and its colour?")];
		const failedAgain = step(state.host, history);
		await agy.prompts.next();
		agy.text(
			"⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
		);
		await expect(failedAgain.done).rejects.toThrow();
		await agy.cancellations.next();
		const errorReply: AssistantMessage = { ...failedAgain.writer.output, stopReason: "error" };
		replayed = [["remember zebra"], ["what was it?"], ["Continue."], ["Continue."], ["and its colour?"]];
		const moveOn = step(state.host, [...history, errorReply, user("never mind; list the runs")]);
		const third = await state.started.next();
		const next = await third.prompts.next();
		expect(third.loads).toEqual([conversationId]);
		expect(third.created).toEqual([]);
		expect(next.request.prompt).toEqual([{ type: "text", text: "never mind; list the runs" }]);
		third.text("Two runs.");
		next.response.resolve({ stopReason: "end_turn" });
		await moveOn.done;
	});

	it("streams lines before a split notice and still fails with a 429", async () => {
		const { fake, run, error } = await quotaFailure((fake, text) => {
			for (const chunk of text.split("|")) fake.text(chunk);
		}, "Working on it.\n⚠ API error (attempt 1): |RESOURCE_EXHAUSTED (code 429): quota.");
		await fake.cancellations.next();
		const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
		expect(result.status).toBe(429);
		expect(run.writer.output.content).toEqual([{ type: "text", text: "Working on it.\n" }]);
	});

	it("carries agy's reset window as a retry hint for the credential block", async () => {
		const { error } = await quotaFailure(
			(fake, text) => fake.text(text),
			"\n⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h40m0s.",
		);
		const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
		expect(extractProviderRetryHint(model.provider, result.message)).toBe((3 * 60 + 40) * 60_000);
	});

	it.each([
		["coded", ["⚠ RESOURCE_", "EXHAUSTED (code 429): Individual quota reached."]],
		["plain", ["⚠ Individual quota", " reached."]],
	])("reports a %s terminal quota warning as a provider error", async (_format, chunks) => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("\n");
		for (const chunk of chunks) fake.text(chunk);
		fake.text(" Please upgrade your subscription to increase your limits. Resets in 1h2m3s.\n");
		prompt.response.resolve({ stopReason: "end_turn" });
		const error: unknown = await run.done.catch(cause => cause);
		const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
		expect(result.status).toBe(429);
		expect(AIError.isUsageLimitOutcome(result.status, result.message)).toBe(true);
		expect(extractProviderRetryHint(model.provider, result.message)).toBe(3_723_000);
		// Nothing of the warning reaches the reply; a blank line streamed before it may.
		expect(run.writer.output.content.every(block => block.type === "text" && block.text.trim() === "")).toBe(true);
	});

	// agy ends a third-party model's exhausted turn with its own quota wording, split across chunks.
	it("reports a split third-party terminal quota warning as a provider error", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Looking.\n⚠ Third-party quota reached. Please switch to Gemini models ");
		fake.text("or upgrade your subscription to increase your limits. Resets in 3h22m19s.");
		prompt.response.resolve({ stopReason: "end_turn" });
		const error: unknown = await run.done.catch(cause => cause);
		const result = await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id });
		expect(result.status).toBe(429);
		expect(AIError.isUsageLimitOutcome(result.status, result.message)).toBe(true);
		expect(extractProviderRetryHint(model.provider, result.message)).toBe(((3 * 60 + 22) * 60 + 19) * 1000);
	});

	it("keeps warning lines as visible text when the turn continues past them", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const chunks = [
			"⚠ Third-party quota reached is what the log says.\n",
			"\nThe account needs a reset.",
			"\n⚠ Careful",
		];
		for (const chunk of chunks) fake.text(chunk);
		fake.usage();
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(run.writer.output.content).toEqual([{ type: "text", text: chunks.join("") }]);
	});

	// A warning line the model ends its reply on is followed by the reply's usage report (agy 1.6.1); one quoting
	// a 429 is a reply, and a false 429 would park a healthy account.
	it.each([
		"⚠ The log shows code 429 from yesterday.",
		"⚠ The README says the quota reached its cap last week.",
		"⚠ RESOURCE_EXHAUSTED errors are retried by the client.",
	])("completes a turn that ends on an ordinary warning: %s", async warning => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text(`Done.\n${warning}`);
		fake.usage();
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(run.writer.output.content).toEqual([{ type: "text", text: `Done.\n${warning}` }]);
	});

	it("cancels a silent 429 retry reported only in agy's native log", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		await fake.prompts.next();
		const log = conversationCallLogPath(state.dir, fake.created[0]!);
		const error =
			"API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).";
		await mkdir(path.dirname(log), { recursive: true });
		await appendFile(
			log,
			JSON.stringify({ source: "SYSTEM", type: "ERROR_MESSAGE", created_at: new Date().toISOString(), error }) +
				"\n",
		);
		const failure: unknown = await run.done.catch(cause => cause);
		await fake.cancellations.next();
		const result = await AIError.finalize(failure, { api: model.api, provider: model.provider, model: model.id });
		expect(result.status).toBe(429);
		expect(AIError.isUsageLimitOutcome(result.status, result.message)).toBe(true);
		expect(run.writer.output.content).toEqual([]);
	});

	it("keeps prose about API errors and quota codes as visible text", async () => {
		const state = await fixture();
		const run = step(state.host, [user("explain the error")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const prose = [
			"An API error (attempt 3): RESOURCE_EXHAUSTED means the quota ran out.",
			"\nRetry when you see code 429.",
			"\nAPI error (attempt 1): UNAVAILABLE ",
			"(code 503): try again.",
			"\nAPI",
			" errors are rare.",
			"\n⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h2m3s.\n",
			"This is an example, not an API failure.",
		];
		for (const chunk of prose) fake.text(chunk);
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(run.writer.output.content).toEqual([{ type: "text", text: prose.join("") }]);
		expect(fake.closed).toBe(false);
	});
});

// Contract: agy reports its own error as a final "⚠ <error>" line after its last model reply and answers the
// prompt end_turn (agy 1.6.1). That is no answer from the model: the error never reaches the transcript as the
// model's text, and the work continues in agy's conversation, which keeps everything up to the error.
describe("agy's own errors", () => {
	const verify = "\n⚠ PERMISSION_DENIED (code 403): Verify your account to continue.\n";

	async function pausedOnError() {
		const state = await fixture();
		const run = step(state.host, [user("check the runs")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Checking the runs.");
		fake.usage();
		fake.text(verify);
		prompt.response.resolve({ stopReason: "end_turn" });
		await Bun.sleep(1);
		return { ...state, run, fake };
	}

	function pauses(clock: { timers: Map<object, { ms: number }> }): number[] {
		return [...clock.timers.values()].map(timer => timer.ms).filter(ms => ms >= 30_000);
	}

	it("continues the same conversation after a pause when the step already has output", async () => {
		const { run, fake, clock, instances } = await pausedOnError();
		expect(fake.promptHistory).toHaveLength(1);
		expect(pauses(clock)).toEqual([30_000]);
		clock.fire(30_000);
		const resumed = await fake.prompts.next();
		expect(resumed.request).toEqual({ sessionId: fake.created[0], prompt: [{ type: "text", text: "Continue." }] });
		fake.text("All runs passed.");
		fake.usage();
		resumed.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const text = replyText(run.writer.output);
		expect(text).toContain("Checking the runs.");
		expect(text).toContain("All runs passed.");
		expect(text).not.toContain("Verify your account");
		expect(run.writer.output.stopReason).toBe("stop");
		expect(instances).toHaveLength(1);
		expect(fake.closed).toBe(false);
	});

	it("fails the step with agy's error once the last pause passes", async () => {
		const { run, fake, clock } = await pausedOnError();
		for (const pause of [30_000, 60_000, 120_000, 240_000]) {
			expect(pauses(clock)).toEqual([pause]);
			clock.fire(pause);
			const resumed = await fake.prompts.next();
			fake.text(verify);
			resumed.response.resolve({ stopReason: "end_turn" });
			await Bun.sleep(1);
		}
		const error = await run.done.then(
			() => undefined,
			(failure: unknown) => failure,
		);
		expect(String(error)).toContain("Verify your account to continue.");
		expect(AIError.retriable(AIError.classify(error))).toBe(true);
		expect(replyText(run.writer.output)).not.toContain("Verify your account");
		expect(pauses(clock)).toEqual([]);
	});

	it("fails a step without output as a transient error, so OMP retries the request", async () => {
		const state = await fixture();
		const run = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n");
		prompt.response.resolve({ stopReason: "end_turn" });
		const error = await run.done.then(
			() => undefined,
			(failure: unknown) => failure,
		);
		expect(String(error)).toContain("unknown model key MODEL_PLACEHOLDER_M535");
		expect(AIError.retriable(AIError.classify(error))).toBe(true);
		expect(pauses(state.clock)).toEqual([]);
		expect(fake.closed).toBe(true);
	});
});

// Contract: an agy process keeps the account it started on. When the user signs agy in to another account, every
// session moves its conversation to a new process on that account by itself: no OMP restart, no handoff, only the
// prompt cache is lost.
describe("following agy's sign-in", () => {
	async function signedIn(scope: string) {
		const account = { scope: scope as string | undefined };
		const state = await fixture({ signInScope: () => account.scope });
		return { ...state, account };
	}

	it("moves the conversation to a new process when agy signed in to another account between steps", async () => {
		const state = await signedIn("u-alice");
		const first = step(state.host, [user("hello")]);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		alice.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const id = state.host.conversationId;
		if (!id) throw new Error("Completed turn lost its conversation");

		// Signed out, nothing moves: a new process could not sign in.
		state.account.scope = undefined;
		const idle = step(state.host, [user("hello"), first.writer.output, user("still there?")]);
		const same = await alice.prompts.next();
		expect(state.instances).toHaveLength(1);
		alice.text("Yes.");
		same.response.resolve({ stopReason: "end_turn" });
		await idle.done;

		state.account.scope = "u-bob";
		const second = step(state.host, [
			user("hello"),
			first.writer.output,
			user("still there?"),
			idle.writer.output,
			user("continue"),
		]);
		const bob = await state.started.next();
		const continuation = await bob.prompts.next();
		expect(alice.closed).toBe(true);
		expect(bob.loads).toEqual([id]);
		expect(bob.created).toEqual([]);
		expect(continuation.request.prompt).toEqual([{ type: "text", text: "continue" }]);
		bob.text("Continued.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(replyText(second.writer.output)).toBe("Continued.");
	});

	it("continues on the new account when the quota runs out on an account agy signed out of", async () => {
		const state = await signedIn("u-alice");
		const run = step(state.host, [user("check the runs")]);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		alice.text("Checking the runs.");
		alice.usage();
		state.account.scope = "u-bob";
		alice.text("\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 127h53m50s.\n");
		prompt.response.resolve({ stopReason: "end_turn" });
		const bob = await state.started.next();
		const resumed = await bob.prompts.next();
		expect(alice.closed).toBe(true);
		expect(bob.loads).toEqual([alice.created[0]]);
		expect(resumed.request).toEqual({ sessionId: alice.created[0], prompt: [{ type: "text", text: "Continue." }] });
		bob.text("All runs passed.");
		bob.usage();
		resumed.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const text = replyText(run.writer.output);
		expect(text).toContain("Checking the runs.");
		expect(text).toContain("All runs passed.");
		expect(text).not.toContain("quota");
		expect(run.writer.output.stopReason).toBe("stop");
	});

	it.each([
		["a question", "the other fork's question"],
		["a continue prompt of its own", "Continue."],
	])(
		"does not continue on the new account a saved conversation another fork moved on with %s, and starts over after",
		async (_, foreign) => {
			const state = await signedIn("u-alice");
			const messages = [user("check the runs")];
			const run = step(state.host, messages);
			const alice = await state.started.next();
			const prompt = await alice.prompts.next();
			alice.text("Checking the runs.");
			alice.usage();
			// Meanwhile a fork sharing the saved conversation took a turn in it.
			savedConversations.get(alice.created[0]!)?.push([foreign]);
			state.account.scope = "u-bob";
			alice.text("\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 127h53m50s.\n");
			prompt.response.resolve({ stopReason: "end_turn" });
			const bob = await state.started.next();
			await expect(run.done).rejects.toThrow("another session moved it on");
			expect(bob.promptHistory).toHaveLength(0);

			// The failed step stopped its process: the next one starts a conversation of its own with a brief.
			const again = step(state.host, [...messages, run.writer.output, user("try again")]);
			const carol = await state.started.next();
			const handoff = await carol.prompts.next();
			expect(carol.created).toHaveLength(1);
			expect(handoff.request.sessionId).toBe(carol.created[0]);
			expect(textOf(handoff.request.prompt)).toContain("<handoff>");
			carol.text("On it.");
			handoff.response.resolve({ stopReason: "end_turn" });
			await again.done;
		},
	);

	it("continues on the new account also when the old process does not confirm that its retries stopped", async () => {
		const state = await signedIn("u-alice");
		const run = step(state.host, [user("check the runs")]);
		const alice = await state.started.next();
		await alice.prompts.next();
		alice.cancelMode = "reject";
		state.account.scope = "u-bob";
		alice.text("⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 127h.\n");
		const bob = await state.started.next();
		const resumed = await bob.prompts.next();
		expect(alice.closed).toBe(true);
		expect(bob.loads).toEqual([alice.created[0]]);
		bob.text("All runs passed.");
		resumed.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(replyText(run.writer.output)).toBe("All runs passed.");
	});

	it("stops an idle process on the account agy signed out of, and continues its conversation on the new one", async () => {
		const state = await signedIn("u-alice");
		const first = step(state.host, [user("hello")]);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		state.account.scope = "u-bob";
		// A running step keeps its process.
		state.host.leaveOldAccount();
		expect(alice.closed).toBe(false);
		alice.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const id = state.host.conversationId;
		if (!id) throw new Error("Completed turn lost its conversation");

		// Signed out, the idle process stays: no other account could serve the session.
		state.account.scope = undefined;
		state.host.leaveOldAccount();
		expect(alice.closed).toBe(false);
		state.account.scope = "u-bob";
		state.host.leaveOldAccount();
		expect(alice.closed).toBe(true);
		expect(state.instances).toHaveLength(1);

		const second = step(state.host, [user("hello"), first.writer.output, user("continue")]);
		const bob = await state.started.next();
		const continuation = await bob.prompts.next();
		expect(bob.loads).toEqual([id]);
		expect(continuation.request.prompt).toEqual([{ type: "text", text: "continue" }]);
		state.host.leaveOldAccount();
		expect(bob.closed).toBe(false);
		bob.text("Continued.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
		expect(replyText(second.writer.output)).toBe("Continued.");
	});

	it("delivers the result of a tool that outlived its process to the new account's process", async () => {
		const account = { scope: "u-alice" };
		const state = await parked({ holdLimitMs: 10, signInScope: () => account.scope });
		account.scope = "u-bob";
		// agy still waits for the tool: its turn is alive.
		state.host.leaveOldAccount();
		expect(state.fake.closed).toBe(false);
		state.clock.fire(10);
		await state.fake.cancellations.next();
		await state.output;
		await Bun.sleep(1);
		state.host.leaveOldAccount();
		expect(state.fake.closed).toBe(true);

		const late = step(state.host, [...state.messages, result(state.first.writer.output, "late actual body")]);
		const bob = await state.started.next();
		const prompt = await bob.prompts.next();
		expect(bob.loads).toEqual(state.fake.created);
		expect(textOf(prompt.request.prompt)).toContain("late actual body");
		bob.text("Late result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await late.done;
		expect(replyText(late.writer.output)).toBe("Late result received.");
	});

	it("still reports the quota when agy is signed in to the account that ran out", async () => {
		const state = await signedIn("u-alice");
		const run = step(state.host, [user("check the runs")]);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		alice.text("Checking the runs.");
		alice.usage();
		alice.text("\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 127h53m50s.\n");
		prompt.response.resolve({ stopReason: "end_turn" });
		const error = await run.done.then(
			() => undefined,
			(failure: unknown) => failure,
		);
		expect(String(error)).toContain("Antigravity CLI rate limited: Individual quota reached.");
		expect(state.instances).toHaveLength(1);
	});
});

// Contract: with several agy accounts, a spent quota moves the running step to the next account in the same
// conversation. The user sees one reply; the error surfaces only when no account is left.
describe("several agy accounts", () => {
	const QUOTA = "\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 127h53m50s.\n";

	async function pool(homes: string[], signedOut: string[] = []) {
		const refuse = new Set<string>();
		const state = await fixture({
			signInScope: () => undefined,
			startTransport: async input => {
				const agy = new FakeAgy(input);
				agy.signedOut = signedOut.includes(input.geminiDir);
				agy.refused = refuse.has(input.geminiDir);
				state.instances.push(agy);
				state.started.push(agy);
				return agy;
			},
		});
		const errors: Error[] = [];
		const [accountHome, ...rest] = homes;
		const nextAccountHome = async (error: Error) => {
			errors.push(error);
			return rest.shift();
		};
		return { ...state, errors, refuse, options: { accountHome, nextAccountHome } };
	}

	it("continues the reply on the next account when the quota runs out, and stays there", async () => {
		const state = await pool(["/accounts/alice", "/accounts/bob"]);
		const run = step(state.host, [user("check the runs")], {}, undefined, state.options);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		alice.text("Checking the runs.");
		alice.usage();
		alice.text(QUOTA);
		prompt.response.resolve({ stopReason: "end_turn" });
		const bob = await state.started.next();
		const resumed = await bob.prompts.next();
		expect(alice.closed).toBe(true);
		expect([alice.options.geminiDir, bob.options.geminiDir]).toEqual(["/accounts/alice", "/accounts/bob"]);
		expect(bob.loads).toEqual([alice.created[0]]);
		expect(resumed.request.prompt).toEqual([{ type: "text", text: "Continue." }]);
		expect(AIError.isUsageLimit(state.errors[0])).toBe(true);
		bob.text("All runs passed.");
		resumed.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const text = replyText(run.writer.output);
		expect(text).toContain("Checking the runs.");
		expect(text).toContain("All runs passed.");
		expect(text).not.toContain("quota");

		const next = step(state.host, [user("check the runs"), run.writer.output, user("thanks")], {}, undefined, {
			accountHome: "/accounts/bob",
		});
		const same = await bob.prompts.next();
		bob.text("You are welcome.");
		same.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(state.instances).toHaveLength(2);
	});

	it("keeps agy's call log when the conversation moves to another account: a compaction before the move is told", async () => {
		const state = await pool(["/accounts/alice", "/accounts/bob"]);
		const run = step(state.host, [user("check the runs")], {}, undefined, state.options);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		const log = conversationCallLogPath(state.dir, alice.created[0]!);
		await mkdir(path.dirname(log), { recursive: true });
		const checkpoint = { source: "SYSTEM", type: "CHECKPOINT", input_tokens: 780_000, output_tokens: 8_000 };
		await appendFile(log, `${JSON.stringify({ ...checkpoint, created_at: new Date().toISOString() })}\n`);
		alice.text("Checking the runs.");
		alice.usage();
		alice.text(QUOTA);
		prompt.response.resolve({ stopReason: "end_turn" });
		const bob = await state.started.next();
		const resumed = await bob.prompts.next();
		bob.text("All runs passed.");
		resumed.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(run.writer.output.providerPayload).toMatchObject({ type: "antigravityCli", compacted: true });
		expect(run.writer.output.usage).toMatchObject({ input: 780_000, output: 8_000 });
	});

	it.each([
		["ack", "has", "next"],
		["ack", "lacks", "next"],
		["reject", "has", "next"],
		["reject", "lacks", "next"],
		["reject", "has", "one after a refused"],
		["reject", "lacks", "one after a refused"],
	] as const)(
		"has agy read a steer on its way when the quota runs out once: cancel %s, the copy %s it, on the %s account",
		async (cancelMode, copy, account) => {
			const state = await pool(["/accounts/alice", "/accounts/bob", "/accounts/carol"]);
			const refused = account !== "next";
			if (refused) state.refuse.add("/accounts/bob");
			const steering = new Steering();
			const asked = user("check the runs");
			const run = step(state.host, [asked], {}, undefined, { ...state.options, liveSteering: steering });
			const alice = await state.started.next();
			await alice.prompts.next();
			alice.autoSteer = false;
			alice.cancelMode = cancelMode;
			alice.text("Checking. ");
			alice.usage();
			steering.queue("job 7 finished");
			await alice.prompts.next();
			const saved = [["check the runs"], ...(copy === "has" ? [["job 7 finished"]] : [])];
			savedConversations.set(alice.currentId, saved);
			alice.text(
				`⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 127h.\n`,
			);
			if (refused) await state.started.next();
			const agy = await state.started.next();
			const resumed = await agy.prompts.next();
			expect(agy.loads).toEqual([alice.created[0]]);
			agy.text("Noted.");
			agy.usage();
			await Bun.sleep(5);
			resumed.response.resolve({ stopReason: "end_turn" });
			await run.done;
			// Taken or not, the transcript has the message after the reply: its queue brings back one that was refused.
			expect(steering.settled).toHaveLength(1);
			// The reply names what agy took of it, once: the transcript then has it once after the reply.
			const taken = cancelMode === "ack" || copy === "has";
			const record = run.writer.output.providerPayload;
			expect(record?.type === "antigravityCli" && record.steered?.length).toBe(taken ? 1 : undefined);
			const next = step(
				state.host,
				[asked, run.writer.output, user("job 7 finished"), user("and the loss?")],
				{},
				undefined,
				{ ...state.options, accountHome: refused ? "/accounts/carol" : "/accounts/bob" },
			);
			const last = await agy.prompts.next();
			agy.text("0.3.");
			last.response.resolve({ stopReason: "end_turn" });
			await next.done;
			const sent = agy.promptHistory.map(({ request }) => textOf(request.prompt)).join("\n");
			expect(sent.split("job 7 finished").length - 1).toBe(copy === "has" ? 0 : 1);
			expect(sent.endsWith("and the loss?")).toBe(true);
		},
	);

	it("does not continue on the next account when a fork's continue prompt stands where its own last words were lost", async () => {
		const state = await pool(["/accounts/alice", "/accounts/bob"]);
		const first = step(state.host, [user("check the runs")], {}, undefined, state.options);
		const alice = await state.started.next();
		const opened = await alice.prompts.next();
		alice.text("Checking.");
		opened.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const messages = [user("check the runs"), first.writer.output, user("and the loss?")];
		const second = step(state.host, messages, {}, undefined, state.options);
		const prompt = await alice.prompts.next();
		savedConversations.set(alice.currentId, [["check the runs"], ["Continue."]]);
		alice.text("Loss");
		alice.usage();
		alice.text(QUOTA);
		prompt.response.resolve({ stopReason: "end_turn" });
		const bob = await state.started.next();
		await expect(second.done).rejects.toThrow("another session moved it on");
		expect(bob.promptHistory).toHaveLength(0);
	});

	it("sends input agy lost also when the first account it moves to is refused", async () => {
		const state = await pool(["/accounts/alice", "/accounts/bob", "/accounts/carol"]);
		const first = step(state.host, [user("check the runs")], {}, undefined, state.options);
		const alice = await state.started.next();
		const opened = await alice.prompts.next();
		alice.text("Checking.");
		opened.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const second = step(
			state.host,
			[user("check the runs"), first.writer.output, user("and the loss?")],
			{},
			undefined,
			state.options,
		);
		const prompt = await alice.prompts.next();
		// agy saved the first message only; bob's account loads the conversation and is refused after it.
		savedConversations.set(alice.currentId, [["check the runs"]]);
		state.refuse.add("/accounts/bob");
		alice.text("Loss");
		alice.usage();
		alice.text(QUOTA);
		prompt.response.resolve({ stopReason: "end_turn" });
		const bob = await state.started.next();
		const carol = await state.started.next();
		const resumed = await carol.prompts.next();
		expect(bob.loads).toEqual([alice.currentId]);
		expect(textOf(resumed.request.prompt)).toBe("and the loss?");
		carol.text("Loss 0.3.");
		resumed.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});

	it("passes over an account that is signed out, and reports the quota when none is left", async () => {
		const state = await pool(["/accounts/alice", "/accounts/bob", "/accounts/carol"], ["/accounts/bob"]);
		const run = step(state.host, [user("check the runs")], {}, undefined, state.options);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		alice.text("Checking the runs.");
		alice.usage();
		alice.text(QUOTA);
		prompt.response.resolve({ stopReason: "end_turn" });
		await state.started.next();
		const carol = await state.started.next();
		const resumed = await carol.prompts.next();
		expect(carol.options.geminiDir).toBe("/accounts/carol");
		expect(state.errors.map(error => AIError.status(error))).toEqual([429, 401]);
		carol.text("Still checking.");
		carol.usage();
		carol.text(QUOTA);
		resumed.response.resolve({ stopReason: "end_turn" });
		const error = await run.done.then(
			() => undefined,
			(failure: unknown) => failure,
		);
		expect(String(error)).toContain("Individual quota reached.");
		expect(state.instances).toHaveLength(3);
	});

	it("moves an idle session when OMP picks another account for it", async () => {
		const state = await pool(["/accounts/alice"]);
		const first = step(state.host, [user("hello")], {}, undefined, state.options);
		const alice = await state.started.next();
		const prompt = await alice.prompts.next();
		alice.text("Hello.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const second = step(state.host, [user("hello"), first.writer.output, user("continue")], {}, undefined, {
			accountHome: "/accounts/bob",
		});
		const bob = await state.started.next();
		const continuation = await bob.prompts.next();
		expect(bob.loads).toEqual(alice.created);
		expect(continuation.request.prompt).toEqual([{ type: "text", text: "continue" }]);
		bob.text("Continued.");
		continuation.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});
});

// Contract (Antigravity terms §6): agy is the agent. It runs its own file, shell, search and web tools, which
// OMP records as already executed and pairs with the results agy reports; OMP offers only its other tools over
// MCP, and OMP's tool set decides which of agy's actions may run.
describe("agy as its own agent", () => {
	it("records agy's own tool calls as executed and pairs each with its result before the step ends", async () => {
		const state = await fixture();
		const results: ToolResultMessage[] = [];
		const offered = [
			...tools,
			{ name: "bash", description: "Run", parameters: type({ command: "string" }) },
			{ name: "read", description: "Read a file or an OMP link", parameters: type({ path: "string" }) },
			{ name: "write", description: "Write a file or message an agent", parameters: type({ path: "string" }) },
			{ name: "edit", description: "Edit a file", parameters: type({ path: "string" }) },
		];
		const run = step(state.host, [user("run the tests")], { tools: offered }, undefined, {
			onToolResult: message => {
				results.push(message);
			},
		});
		const fake = await state.started.next();
		// OMP's shell and edit are agy's own tools: they are not offered over MCP. OMP's read and write stay, for
		// OMP's own links and for messaging agents.
		expect(fake.options.tools.map(tool => tool.name)).toEqual(["lsp", "read", "write"]);
		const prompt = await fake.prompts.next();
		fake.text("Running them.");
		fake.native({
			toolCallId: "n1",
			title: "run_command",
			kind: "execute",
			status: "in_progress",
			rawInput: { CommandLine: "bun test" },
		});
		fake.native({
			sessionUpdate: "tool_call_update",
			toolCallId: "n1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "3 pass" } }],
		});
		fake.native({ toolCallId: "n2", title: "view_file", kind: "read", status: "in_progress" });
		fake.text("All pass.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;

		const calls = run.writer.output.content.filter(block => block.type === "toolCall");
		// agy's shell runs show as OMP's bash, so OMP draws them with its own card; a tool OMP has no match for
		// keeps agy's name.
		expect(calls.map(call => [call.name, call.arguments])).toEqual([
			["bash", { command: "bun test" }],
			["view_file", { title: "view_file" }],
		]);
		expect(calls.every(call => isCursorExecResolved(call))).toBe(true);
		expect(run.writer.output.stopReason).toBe("stop");
		// The finished call carries agy's output; one still running when agy ended the turn (a background command)
		// says so, and is no error.
		expect(results.map(message => [message.toolCallId, message.isError, message.content])).toEqual([
			[calls[0]!.id, false, [{ type: "text", text: "3 pass" }]],
			[calls[1]!.id, false, [{ type: "text", text: "(still running when this step ended; agy gets its result)" }]],
		]);

		// The next request resumes past those results: agy already has them.
		const next = step(state.host, [user("run the tests"), run.writer.output, ...results, user("commit")], {
			tools: offered,
		});
		const followUp = await fake.prompts.next();
		expect(followUp.request.prompt).toEqual([{ type: "text", text: "commit" }]);
		fake.text("Committed.");
		followUp.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(fake.created).toHaveLength(1);
	});

	it("lets agy act only as far as the session's own tools allow", async () => {
		const state = await fixture();
		const readOnly = step(state.host, [user("look around")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const decide = (kind: ToolCallUpdate["kind"], title = "x") =>
			fake.permission({ toolCallId: crypto.randomUUID(), kind, title });
		// This session offers no file-writing or shell tool, so agy may not write or run commands either.
		expect(decide("edit")).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
		expect(decide("execute")).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
		expect(decide("think")).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
		// OMP's own tools over MCP pass; OMP's loop applies its own policy when it runs them.
		expect(decide("other", "mcp_ide-tools_lsp")).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await readOnly.done;
		// Outside a request nothing may run.
		expect(decide("think")).toEqual({ outcome: { outcome: "selected", optionId: "no" } });

		const writes = step(state.host, [user("look around"), readOnly.writer.output, user("fix it")], {
			tools: [...tools, { name: "edit", description: "Edit", parameters: type({ path: "string" }) }],
		});
		const second = await fake.prompts.next();
		expect(decide("edit")).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
		expect(decide("execute")).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
		fake.text("Fixed.");
		second.response.resolve({ stopReason: "end_turn" });
		await writes.done;
	});

	it("keeps agy's conversation across another model's turns, live and after a restart", async () => {
		const state = await fixture();
		const run = step(state.host, [user("remember zebra")]);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Noted.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const reply = run.writer.output;
		const other: AssistantMessage = {
			...reply,
			provider: "anthropic",
			api: "anthropic-messages",
			model: "claude-opus-5-5",
			providerPayload: undefined,
			content: [{ type: "text", text: "Opus says the stripes are white." }],
			timestamp: reply.timestamp + 2,
		};
		const history = [user("remember zebra"), reply, user("what colour?"), other, user("and now?")];

		// The same process: agy hears what it missed, then the new input, in its own conversation.
		const back = step(state.host, history);
		const synced = await fake.prompts.next();
		expect(fake.created).toHaveLength(1);
		const text = textOf(synced.request.prompt);
		expect(text).toContain("what colour?");
		expect(text).toContain("Opus says the stripes are white.");
		expect(text.indexOf("Opus says")).toBeLessThan(text.indexOf("and now?"));
		fake.text("Black too.");
		synced.response.resolve({ stopReason: "end_turn" });
		await back.done;

		// A new process loads agy's saved copy and syncs the same way, without a handoff.
		const restarted = await restartWith([["remember zebra"]]);
		const resumed = step(restarted.host, history);
		const agy = await restarted.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([fake.currentId]);
		expect(agy.created).toEqual([]);
		expect(textOf(next.request.prompt)).toContain("Opus says the stripes are white.");
		agy.text("Black too.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it("resumes agy's saved conversation after a restart only when it holds the recorded input", async () => {
		const first = await fixture();
		const run = step(first.host, [user("remember zebra")]);
		const fake = await first.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Noted.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const reply = run.writer.output;
		expect(reply.providerPayload).toMatchObject({ conversationId: fake.currentId, textBlocks: 1 });
		const history = [user("remember zebra"), reply, user("what was it?")];

		// A new process whose saved copy matches continues the conversation with only the new input.
		const restarted = await restartWith([["remember zebra"]]);
		const resumed = step(restarted.host, history);
		const agy = await restarted.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([fake.currentId]);
		expect(agy.created).toEqual([]);
		expect(next.request.prompt).toEqual([{ type: "text", text: "what was it?" }]);
		// The addition agy advertises rides on every session OMP opens or loads.
		expect(fake.sessionMeta).toEqual([{ antigravity: { systemPrompt: { append: expect.any(String) } } }]);
		expect(agy.sessionMeta).toEqual(fake.sessionMeta);
		agy.text("Zebra.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
		const answer = resumed.writer.output;
		expect(answer.providerPayload).toMatchObject({ conversationId: fake.currentId, textBlocks: 2 });

		// agy took the second prompt before it answered the first, so its load replays both as one run: the saved copy
		// still holds every recorded block, and only the new input goes to agy.
		const longer = [...history, answer, user("and its colour?")];
		const merged = await restartWith([["remember zebra", "what was it?"]]);
		const mergedRun = step(merged.host, longer);
		const mergedAgy = await merged.started.next();
		const mergedPrompt = await mergedAgy.prompts.next();
		expect(mergedAgy.loads).toEqual([fake.currentId]);
		expect(mergedAgy.created).toEqual([]);
		expect(mergedPrompt.request.prompt).toEqual([{ type: "text", text: "and its colour?" }]);
		mergedAgy.text("Black and white.");
		mergedPrompt.response.resolve({ stopReason: "end_turn" });
		await mergedRun.done;

		// An older build recorded no blocks: agy already holds the input that ends its replay, an exit cut that step
		// short, and gets only the rest.
		if (answer.providerPayload?.type !== "antigravityCli") throw new Error("Expected an agy step record");
		const { textBlocks: _, ...olderPayload } = answer.providerPayload;
		const olderAnswer: AssistantMessage = { ...answer, providerPayload: olderPayload };
		const older = await restartWith([["remember zebra", "what was it?"], ["and its colour?"]]);
		const olderRun = step(older.host, [...history, olderAnswer, user("and its colour?"), user("and its size?")]);
		const olderAgy = await older.started.next();
		const olderPrompt = await olderAgy.prompts.next();
		expect(olderAgy.created).toEqual([]);
		expect(olderPrompt.request.prompt).toEqual([{ type: "text", text: "and its size?" }]);
		olderAgy.text("Horse-sized.");
		olderPrompt.response.resolve({ stopReason: "end_turn" });
		await olderRun.done;

		// A saved copy that lacks a recorded prompt is not resumed: a new conversation starts with a handoff.
		const diverged = await restartWith([]);
		const fresh = step(diverged.host, history);
		const other = await diverged.started.next();
		const handoff = await other.prompts.next();
		expect(other.loads).toEqual([fake.currentId]);
		expect(other.created).toHaveLength(1);
		expect(textOf(handoff.request.prompt)).toContain("<handoff>");
		expect(textOf(handoff.request.prompt)).toContain("remember zebra");
		expect(handoff.request.prompt.at(-1)).toEqual({ type: "text", text: "what was it?" });
		other.text("Zebra.");
		handoff.response.resolve({ stopReason: "end_turn" });
		await fresh.done;
	});

	it("resumes after an exit cut short a step whose restated words waited, and sends them with the next input", async () => {
		const first = await fixture();
		const run = step(first.host, [user("remember zebra")]);
		const fake = await first.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Noted.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const reply = run.writer.output;
		const paste = "p".repeat(PROMPT_BUDGET_BYTES - 20_000);
		const restated = restatement("w".repeat(60_000));

		// The exit came after agy got the paste, which left no room for the restated words, before its reply was recorded.
		const cut = await restartWith([["remember zebra"], [paste]]);
		const resumed = step(cut.host, [user("remember zebra"), reply, restated, user(paste), user("what was it?")]);
		const agy = await cut.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([fake.currentId]);
		expect(agy.created).toEqual([]);
		expect(textOf(next.request.prompt)).toBe(`${restated.content}\nwhat was it?`);
		agy.text("Zebra.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it("keeps restated words a cancelled step held back owed, in this process and after a restart", async () => {
		const state = await fixture();
		const first = step(state.host, [user("remember zebra")]);
		const fake = await state.started.next();
		const opened = await fake.prompts.next();
		fake.text("Noted.");
		opened.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const reply = first.writer.output;
		const paste = "p".repeat(PROMPT_BUDGET_BYTES - 20_000);
		const restated = restatement("w".repeat(60_000));
		const history = [user("remember zebra"), reply, restated, user(paste)];
		const controller = new AbortController();
		const cut = step(state.host, history, {}, controller.signal);
		const prompt = await fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toBe(paste);
		fake.text("Reading the paste");
		controller.abort();
		await expect(cut.done).rejects.toThrow("Request was aborted");
		await fake.cancellations.next();
		const aborted: AssistantMessage = { ...cut.writer.output, stopReason: "aborted" };

		const next = step(state.host, [...history, aborted, user("what was it?")]);
		const nextPrompt = await fake.prompts.next();
		expect(textOf(nextPrompt.request.prompt)).toBe(`${restated.content}\nwhat was it?`);
		fake.text("Zebra.");
		nextPrompt.response.resolve({ stopReason: "end_turn" });
		await next.done;

		// A restart before that next input reads the same from the aborted reply, which agy answered after the paste.
		const restarted = await restartWith([["remember zebra"], [paste]]);
		const resumed = step(restarted.host, [...history, aborted, user("what was it?")]);
		const agy = await restarted.started.next();
		const resumedPrompt = await agy.prompts.next();
		expect(agy.loads).toEqual([fake.currentId]);
		expect(agy.created).toEqual([]);
		expect(textOf(resumedPrompt.request.prompt)).toBe(`${restated.content}\nwhat was it?`);
		agy.text("Zebra.");
		resumedPrompt.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it("resumes after an exit cut a reply short that answered a paste agy got, beside restated words it lacks", async () => {
		const first = await fixture();
		const run = step(first.host, [user("remember zebra")]);
		const fake = await first.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Noted.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const reply = run.writer.output;
		const paste = "p".repeat(PROMPT_BUDGET_BYTES - 20_000);
		const restated = restatement("w".repeat(60_000));
		// An older build left the cut-short reply unmarked.
		const unmarked: AssistantMessage = {
			...reply,
			content: [{ type: "text", text: "Reading the paste" }],
			stopReason: "aborted",
			providerPayload: undefined,
		};

		const cut = await restartWith([["remember zebra"], [paste]]);
		const resumed = step(cut.host, [
			user("remember zebra"),
			reply,
			restated,
			user(paste),
			unmarked,
			user("what was it?"),
		]);
		const agy = await cut.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([fake.currentId]);
		expect(agy.created).toEqual([]);
		expect(textOf(next.request.prompt)).toBe(`${restated.content}\nwhat was it?`);
		agy.text("Zebra.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it("resumes agy's saved conversation after an OMP exit cut a step short, sending only what agy lacks", async () => {
		const first = await fixture();
		const run = step(first.host, [user("remember zebra")]);
		const fake = await first.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Noted.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const reply = run.writer.output;

		// The exit came after agy got "and its colour?" but before its reply reached the transcript.
		const cut = await restartWith([["remember zebra"], ["and its colour?"]]);
		const resumed = step(cut.host, [user("remember zebra"), reply, user("and its colour?"), user("what was it?")]);
		const agy = await cut.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([fake.currentId]);
		expect(agy.created).toEqual([]);
		expect(next.request.prompt).toEqual([{ type: "text", text: "what was it?" }]);
		agy.text("Zebra, striped.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
		expect(resumed.writer.output.providerPayload).toMatchObject({ conversationId: fake.currentId, textBlocks: 3 });

		// agy holds a turn the transcript does not (one a rollback dropped): it starts over with a handoff.
		const rolledBack = await restartWith([["remember zebra"], ["a turn the transcript dropped"]]);
		const rolledBackRun = step(rolledBack.host, [user("remember zebra"), reply, user("what was it?")]);
		const rolledBackAgy = await rolledBack.started.next();
		const rolledBackPrompt = await rolledBackAgy.prompts.next();
		expect(rolledBackAgy.created).toHaveLength(1);
		expect(textOf(rolledBackPrompt.request.prompt)).toContain("<handoff>");
		rolledBackAgy.text("Zebra.");
		rolledBackPrompt.response.resolve({ stopReason: "end_turn" });
		await rolledBackRun.done;

		// An older build left the cut-short reply aborted without naming the conversation; agy's own call in it stays agy's.
		const unnamed: AssistantMessage = {
			...reply,
			content: [{ type: "toolCall", id: "agy_n1", name: "bash", arguments: { command: "ls" } }],
			stopReason: "aborted",
			providerPayload: undefined,
		};
		const listing: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "agy_n1",
			toolName: "bash",
			content: [{ type: "text", text: "a.txt" }],
			isError: false,
			timestamp: 0,
		};
		const older = await restartWith([["remember zebra"], ["and its colour?"]]);
		const olderRun = step(older.host, [
			user("remember zebra"),
			reply,
			user("and its colour?"),
			unnamed,
			listing,
			user("what was it?"),
		]);
		const olderAgy = await older.started.next();
		const olderPrompt = await olderAgy.prompts.next();
		expect(olderAgy.created).toEqual([]);
		expect(olderPrompt.request.prompt).toEqual([{ type: "text", text: "what was it?" }]);
		olderAgy.text("Zebra.");
		olderPrompt.response.resolve({ stopReason: "end_turn" });
		await olderRun.done;

		// agy never got "and its colour?": the aborted reply to it ran in another conversation, so this one lacks
		// that work and the request starts over with a handoff.
		const elsewhere = await restartWith([["remember zebra"]]);
		const elsewhereRun = step(elsewhere.host, [
			user("remember zebra"),
			reply,
			user("and its colour?"),
			unnamed,
			listing,
			user("what was it?"),
		]);
		const elsewhereAgy = await elsewhere.started.next();
		const handoff = await elsewhereAgy.prompts.next();
		expect(elsewhereAgy.created).toHaveLength(1);
		expect(textOf(handoff.request.prompt)).toContain("<handoff>");
		elsewhereAgy.text("Zebra.");
		handoff.response.resolve({ stopReason: "end_turn" });
		await elsewhereRun.done;

		// A step parked on an OMP tool: its result reaches agy as a late result in the resumed conversation.
		const parkedRun = step(first.host, [user("remember zebra"), reply, user("read a.txt")]);
		const parkedPrompt = await fake.prompts.next();
		void fake.call("lsp", { path: "a.txt" });
		await parkedRun.done;
		const parked = parkedRun.writer.output;
		expect(parked.stopReason).toBe("toolUse");
		parkedPrompt.response.resolve({ stopReason: "end_turn" });
		const late = await restartWith([["remember zebra"], ["read a.txt"]]);
		const lateRun = step(late.host, [
			user("remember zebra"),
			reply,
			user("read a.txt"),
			parked,
			result(parked),
			user("thanks"),
		]);
		const lateAgy = await late.started.next();
		const latePrompt = await lateAgy.prompts.next();
		expect(lateAgy.created).toEqual([]);
		expect(textOf(latePrompt.request.prompt)).toContain("actual file body");
		expect(latePrompt.request.prompt.at(-1)).toEqual({ type: "text", text: "thanks" });
		lateAgy.text("Done.");
		latePrompt.response.resolve({ stopReason: "end_turn" });
		await lateRun.done;
	});

	it("resumes agy's saved conversation after a restart when the last answer was aborted in place", async () => {
		const first = await fixture();
		const controller = new AbortController();
		const results: ToolResultMessage[] = [];
		const run = step(first.host, [user("watch the runs")], {}, controller.signal, {
			onToolResult: message => {
				results.push(message);
			},
		});
		const fake = await first.started.next();
		await fake.prompts.next();
		fake.text("Checking. ");
		fake.native({ toolCallId: "n1", title: "run_command", kind: "execute", status: "completed" });
		// Quitting OMP aborts the step: agy cancels the turn in place and keeps the conversation.
		controller.abort();
		await expect(run.done).rejects.toThrow("Request was aborted");
		await fake.cancellations.next();
		const aborted: AssistantMessage = { ...run.writer.output, stopReason: "aborted" };
		expect(aborted.providerPayload).toMatchObject({ conversationId: fake.currentId, textBlocks: 1 });

		const restarted = await restartWith([["watch the runs"]]);
		const resumed = step(restarted.host, [user("watch the runs"), aborted, ...results, user("status?")]);
		const agy = await restarted.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([fake.currentId]);
		expect(agy.created).toEqual([]);
		expect(next.request.prompt).toEqual([{ type: "text", text: "status?" }]);
		agy.text("Both runs are healthy.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});
});

// Contract: agy (1.5.0 on) reads a prompt sent during its turn as a steer and settles the prompt it replaces. A
// turn can last hours while agy waits on its own background tasks and timers, so the user's queued input goes to
// agy between two model replies instead of waiting for the turn to end.
describe("steering a running agy turn", () => {
	it("steers the turn between two replies, ends the step there, and continues the turn in the next request", async () => {
		const state = await fixture();
		const steering = new Steering();
		const results: ToolResultMessage[] = [];
		const run = step(state.host, [user("watch the runs")], {}, undefined, {
			liveSteering: steering,
			onToolResult: message => {
				results.push(message);
			},
		});
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("Checking the runs. ");
		// A command still running at the steer does not hold the step open.
		fake.native({
			toolCallId: "bg",
			title: "run_command",
			kind: "execute",
			status: "in_progress",
			rawInput: { CommandLine: "pytest" },
		});
		steering.queue("stop and tell me the status");
		// An advisor note reaches the session as developer input; agy takes it like the user's steering.
		steering.queue("<advisory>check the GPU use</advisory>", "developer");
		await Bun.sleep(5);
		// The reply is still streaming: the steer waits for it to end.
		expect(fake.promptHistory).toHaveLength(1);
		fake.usage();
		const steer = await fake.prompts.next();
		expect(steer.request.prompt).toEqual([
			{ type: "text", text: "stop and tell me the status" },
			{ type: "text", text: "<advisory>check the GPU use</advisory>" },
		]);
		// agy 1.5.25 answers the prompt a steer replaces end_turn as soon as it takes the steer (seen live), and
		// carries the turn on under the steer: the input is accepted and the step ends there.
		await run.done;
		expect(steering.settled).toEqual(["accepted"]);
		expect(run.writer.output.content.map(block => block.type)).toEqual(["text", "toolCall"]);
		expect(results.map(message => message.isError)).toEqual([false]);
		expect(run.writer.output.stopReason).toBe("stop");
		expect(run.writer.output.providerPayload).toMatchObject({ conversationId: fake.currentId, textBlocks: 3 });
		// agy goes on before the next request arrives; what it reports waits for that request. The command it ran
		// before the steer finishes meanwhile.
		fake.native({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed" });
		fake.text("Status: both runs are healthy. ");
		// The agent loop records the steer after the step and asks again: the request continues the running turn.
		const next = step(state.host, [
			user("watch the runs"),
			run.writer.output,
			user("stop and tell me the status"),
			{ role: "developer", content: "<advisory>check the GPU use</advisory>", timestamp: 0 },
		]);
		await Bun.sleep(5);
		fake.text("GPUs are idle.");
		fake.usage();
		steer.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(next.writer.output.content).toEqual([
			{ type: "text", text: "Status: both runs are healthy. GPUs are idle." },
		]);
		expect(fake.promptHistory).toHaveLength(2);
		expect(fake.created).toHaveLength(1);
	});

	it("brings what the session restates into a turn agy compacts in, or opens with a brief", async () => {
		const state = await fixture();
		const steering = new Steering();
		steering.restated = "PINNED: never touch production";
		const run = step(state.host, [user("watch the runs")], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		await fake.prompts.next();
		const log = conversationCallLogPath(state.dir, fake.currentId);
		await mkdir(path.dirname(log), { recursive: true });
		fake.text("Checking the runs. ");
		// agy compacts in the middle of a turn that can run on for hours: the session hears of it now.
		await appendFile(
			log,
			`${JSON.stringify({ source: "SYSTEM", type: "CHECKPOINT", created_at: new Date().toISOString(), input_tokens: 780_000, output_tokens: 8_000 })}\n`,
		);
		await Bun.sleep(400);
		fake.usage();
		const restated = await fake.prompts.next();
		expect(textOf(restated.request.prompt)).toBe("PINNED: never touch production");
		await run.done;
		expect(run.writer.output.providerPayload).toMatchObject({ compacted: true });

		// A new conversation that cannot hold the earlier one whole is told alike.
		const lost = await restartWith([]);
		const briefed = new Steering();
		briefed.restated = "PINNED: never touch production";
		const turns = Array.from({ length: 40 }, (_, index) => user(`question ${index} ${"q".repeat(8_000)}`));
		const reply: AssistantMessage = { ...run.writer.output, content: [{ type: "text", text: "Healthy." }] };
		const fresh = step(lost.host, [...turns, reply, user("and now?")], {}, undefined, { liveSteering: briefed });
		const agy = await lost.started.next();
		const brief = await agy.prompts.next();
		expect(textOf(brief.request.prompt)).toContain("<handoff>");
		agy.text("Looking. ");
		agy.usage();
		expect(textOf((await agy.prompts.next()).request.prompt)).toBe("PINNED: never touch production");
		await fresh.done;
		expect(fresh.writer.output.providerPayload).toMatchObject({ compacted: true });
	});

	const RESULT: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "wait",
		content: [{ type: "text", text: "job 7 finished" }],
		isError: false,
		timestamp: 1,
	};
	const lateResult = promptTexts(lateToolResultPrompt(RESULT));
	const SCREENSHOT: ToolResultMessage = {
		...RESULT,
		content: [
			{ type: "text", text: "the page is broken" },
			{ type: "image", data: "aGk=", mimeType: "image/png" },
		],
	};

	/** A conversation whose record is read after a restart. */
	interface Restart {
		/** Messages it was sent, each answered by a reply; one of several text blocks as a list. */
		sent: (string | string[])[];
		/** Every prompt agy was sent, as its text blocks, where OMP wrote more than the messages. */
		prompts?: string[][];
		/** What its saved copy holds. */
		held: string[];
		/** What the next request adds, a question unless given. */
		asks?: Message[];
		/** What agy gets then; without it the conversation starts over. */
		gets?: string[];
		/** An older build's record: how many blocks, not which. */
		counted?: number;
		/** Its last reply waits for the result of this call. */
		parked?: ToolResultMessage;
	}

	async function restarted({ sent, prompts, held, asks = [user("and then?")], gets, counted, parked }: Restart) {
		const first = await fixture();
		const run = step(first.host, [user("x")]);
		const fake = await first.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const id = crypto.randomUUID();
		const all = (prompts ?? sent.map(content => [content].flat())).reduce<SentBlocks>(sentAfter, { count: 0 });
		const history = sent.flatMap((content, index): Message[] => [
			typeof content === "string"
				? user(content)
				: { role: "user", content: content.map(text => ({ type: "text", text })), timestamp: 0 },
			{
				...run.writer.output,
				...(parked &&
					index === sent.length - 1 && {
						stopReason: "toolUse" as const,
						content: [{ type: "toolCall" as const, id: parked.toolCallId, name: parked.toolName, arguments: {} }],
					}),
				timestamp: index + 1,
				providerPayload: {
					type: "antigravityCli",
					conversationId: id,
					textBlocks: counted ?? all.count,
					...(counted === undefined && { newestBlocks: [...(all.newest ?? [])] }),
				},
			},
		]);
		const state = await restartWith(held.map(text => [text]));
		const resumed = step(state.host, [...history, ...asks]);
		const agy = await state.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([id]);
		if (gets) {
			expect(agy.created).toEqual([]);
			expect(promptTexts(next.request.prompt)).toEqual(gets);
		} else {
			expect(agy.created).toHaveLength(1);
			expect(textOf(next.request.prompt)).toContain("<handoff>");
		}
		agy.text("Going on.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	}

	const otherModel = assistantMessage([{ type: "text", text: "Another model moved the files." }], { timestamp: 50 });
	const update = (input: string, foreign: Message[] = [otherModel]) =>
		promptTexts(updatePrompt(foreign, [{ type: "text", text: input }]).blocks);
	const longWork = Array.from({ length: 6 }, (_, index) =>
		assistantMessage([{ type: "text", text: `${index} ${"w".repeat(15_000)}` }], { timestamp: 60 + index }),
	);
	const paste = "p".repeat(150_000);

	it.each<[string, Restart]>([
		[
			"its last words twice, the second lost",
			{ sent: ["continue", "continue"], held: ["continue"], gets: ["continue", "and then?"] },
		],
		[
			"all it was sent, and this session's next words an exit cut off",
			{ sent: ["hello"], held: ["hello", "and then?"], gets: ["Continue."] },
		],
		[
			"a late tool result it was sent, and not the last words sent after it",
			{
				sent: ["set it up", "hello"],
				prompts: [["set it up"], lateResult, ["hello"]],
				held: ["set it up", ...lateResult],
				gets: ["hello", "and then?"],
			},
		],
		[
			"a continue prompt it was sent, and not the last words sent after it",
			{
				sent: ["set it up", "hello"],
				prompts: [["set it up"], ["Continue."], ["hello"]],
				held: ["set it up", "Continue."],
				gets: ["hello", "and then?"],
			},
		],
		[
			"another model's work and the next words, sent before an exit",
			{
				sent: ["hello"],
				held: ["hello", ...update("and then?"), "and then?"],
				asks: [otherModel, user("and then?")],
				gets: ["Continue."],
			},
		],
		[
			"the late result of the call its last reply waits for, and the next words, sent before an exit",
			{
				sent: ["hello"],
				held: ["hello", ...lateResult, "and then?"],
				parked: RESULT,
				asks: [RESULT, user("and then?")],
				gets: ["Continue."],
			},
		],
		[
			"not the user's last word, the same as OMP's own prompt",
			{ sent: ["hello", "Continue."], held: ["hello"], gets: ["Continue.", "and then?"] },
		],
		[
			"a steer and a notice in the order they were queued, the transcript having the notice first",
			{
				sent: ["hello"],
				held: ["hello", "stop that", "job 7 finished"],
				asks: [notice("job 7 finished"), user("stop that"), user("and then?")],
				gets: ["and then?"],
			},
		],
		[
			"another model's long work and a question, sent before the paste that leaves it less room",
			{
				sent: ["hello"],
				held: ["hello", ...update("what changed?", longWork), "what changed?"],
				asks: [...longWork, user("what changed?"), user(paste)],
				gets: [paste],
			},
		],
		[
			"the images of the result its last reply waits for, and not the text that goes after them",
			{
				sent: ["hello"],
				held: ["hello", ...promptTexts(toolResultImagesPrompt(SCREENSHOT))],
				parked: SCREENSHOT,
				asks: [SCREENSHOT],
				gets: promptTexts(lateToolResultPrompt(SCREENSHOT)),
			},
		],
	])("after a restart, goes on with a copy that holds %s", (_, restart) => restarted(restart));

	it.each<[string, Restart]>([
		[
			"its last words again after another fork's question",
			{ sent: ["hello"], held: ["hello", "foreign question", "hello"] },
		],
		[
			"another fork's question where its own last words were lost",
			{ sent: ["set it up", "hello"], held: ["set it up", "foreign question", "hello", "foreign again"] },
		],
		[
			"another fork's words before the last ones they share",
			{ sent: ["set it up", "hello", "PINNED"], held: ["set it up", "foreign question", "PINNED"] },
		],
		[
			"its last words once of twice, then a fork's question that is this session's next too",
			{ sent: ["set it up", "continue", "continue"], held: ["set it up", "continue", "and then?"] },
		],
		[
			"a fork's continue prompt for its lost words",
			{ sent: ["set it up", "hello"], held: ["set it up", "Continue."] },
		],
		[
			"a fork's question before a continue prompt both were sent",
			{
				sent: ["set it up"],
				prompts: [["set it up"], ["Continue."]],
				held: ["set it up", "foreign question", "Continue."],
			},
		],
		[
			"a fork's late tool result for its lost words",
			{ sent: ["set it up", "hello"], held: ["set it up", ...lateResult] },
		],
		[
			"a fork's late tool result that says its lost words",
			{ sent: ["set it up", "job 7 finished"], held: ["set it up", ...lateResult] },
		],
		[
			"the first part of its last message",
			{ sent: ["set it up", ["look at this", "and that"]], held: ["set it up", "look at this"] },
		],
		[
			"another model's work this session lacks, and its next words",
			{ sent: ["hello"], held: ["hello", ...update("and then?"), "and then?"] },
		],
		[
			"its next words without the other model's work they go with",
			{ sent: ["hello"], held: ["hello", "and then?"], asks: [otherModel, user("and then?")] },
		],
		[
			"a late result of a fork's call instead of the one its last reply waits for",
			{
				sent: ["hello"],
				held: ["hello", ...lateResult, "and then?"],
				parked: { ...RESULT, toolCallId: "call_2" },
				asks: [{ ...RESULT, toolCallId: "call_2" }, user("and then?")],
			},
		],
		[
			"the first part of its last message, whose rest repeats an earlier one",
			{ sent: ["and that", ["look at this", "and that"]], held: ["and that", "look at this"] },
		],
		[
			"the second of its next messages without the first",
			{ sent: ["hello"], held: ["hello", "go on"], asks: [user("only the small one"), user("go on")] },
		],
		[
			"not a late tool result it was sent, which no message of the user's brings again",
			{ sent: ["set it up"], prompts: [["set it up"], lateResult], held: ["set it up"] },
		],
		[
			"its next words in another order",
			{ sent: ["hello"], held: ["hello", "go ahead", "stop"], asks: [user("stop"), user("go ahead")] },
		],
	])("after a restart, starts over on a copy that holds %s", (_, restart) => restarted(restart));

	// Builds before this one recorded how many blocks agy was sent, not which.
	it.each<[string, Restart]>([
		[
			"as many blocks as counted",
			{ counted: 2, sent: ["set it up", "hello"], held: ["set it up", "hello"], gets: ["and then?"] },
		],
		[
			"not its last words",
			{ counted: 2, sent: ["set it up", "hello"], held: ["set it up"], gets: ["hello", "and then?"] },
		],
		[
			"a message OMP has rewritten since, and one block fewer than counted",
			{
				counted: 4,
				sent: ["an early message", "what OMP shortened later", "go on", "and on"],
				held: ["a message as it was sent", "go on", "and on"],
				gets: ["and then?"],
			},
		],
		[
			"input the transcript never recorded, farther back, and one block more than counted",
			{
				counted: 4,
				sent: ["set it up", "go on", "and on", "once more"],
				held: ["set it up", "a peer's note agy took", "go on", "and on", "once more"],
				gets: ["and then?"],
			},
		],
		[
			"a late tool result it was sent last, and a peer's note the transcript records after it",
			{
				counted: 1 + lateResult.length,
				sent: ["set it up"],
				held: ["set it up", ...lateResult, "a peer's note"],
				asks: [user("a peer's note"), user("and then?")],
				gets: ["and then?"],
			},
		],
		[
			"another fork's question after its last words",
			{ counted: 1, sent: ["hello"], held: ["hello", "foreign question", "hello"] },
		],
		[
			"the first part of its last message",
			{ counted: 3, sent: ["set it up", ["look at this", "and that"]], held: ["set it up", "look at this"] },
		],
		[
			"the second part of its last message",
			{ counted: 3, sent: ["set it up", ["look at this", "and that"]], held: ["set it up", "and that"] },
		],
	])("after a restart, judges what an older build counted by its input: a copy that holds %s", (_, restart) =>
		restarted(restart),
	);

	it("starts over after a rewind past input agy took in the reply that stays", async () => {
		const state = await restartWith([["watch the runs"], ["and delete the old ones"]]);
		const steering = new Steering();
		const asked = user("watch the runs");
		const run = step(state.host, [asked], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("Checking. ");
		fake.usage();
		steering.queue("and delete the old ones");
		await fake.prompts.next();
		await run.done;
		fake.close();
		// The transcript keeps the reply that took it, and not the message.
		const after = step(state.host, [asked, run.writer.output, user("keep the old ones")]);
		const agy = await state.started.next();
		const brief = await agy.prompts.next();
		expect(agy.created).toHaveLength(1);
		const text = textOf(brief.request.prompt);
		expect(text).toContain("<handoff>");
		expect(text).not.toContain("and delete the old ones");
		agy.text("Kept.");
		brief.response.resolve({ stopReason: "end_turn" });
		await after.done;
	});

	it.each([
		["by this build's record", true],
		["by an older build's count", false],
	])("owes words a step held back once after the input beside them was lost, %s", async (_, exact) => {
		const restated = restatement("PINNED: never touch production");
		const first = await fixture();
		const big = "u".repeat(PROMPT_BUDGET_BYTES - 10);
		const asked = user("set it up");
		const one = step(first.host, [asked]);
		const fake = await first.started.next();
		const opened = await fake.prompts.next();
		fake.text("Done.");
		opened.response.resolve({ stopReason: "end_turn" });
		await one.done;
		const history = [asked, one.writer.output, restated, user(big)];
		const two = step(first.host, history);
		const second = await fake.prompts.next();
		expect(textOf(second.request.prompt)).toBe(big);
		fake.text("Read it.");
		second.response.resolve({ stopReason: "end_turn" });
		await two.done;
		expect(two.writer.output.providerPayload).toMatchObject({ withheld: [messageDigest(restated)] });

		const state = await restartWith([["set it up"]]);
		const record = two.writer.output.providerPayload;
		if (record?.type !== "antigravityCli") throw new Error("Expected an agy step record");
		const { newestBlocks: _newest, ...counted } = record;
		const reply = { ...two.writer.output, providerPayload: exact ? record : counted };
		const after = step(state.host, [...history, reply, user("and then?")]);
		const agy = await state.started.next();
		const opening = await agy.prompts.next();
		expect(agy.created).toEqual([]);
		agy.text("Going on.");
		opening.response.resolve({ stopReason: "end_turn" });
		await after.done;
		const sent = agy.promptHistory.map(({ request }) => textOf(request.prompt)).join("\n");
		expect(sent.split(big).length - 1).toBe(1);
		// There is no room for them beside it: they are owed still, and once.
		expect(after.writer.output.providerPayload).toMatchObject({ withheld: [messageDigest(restated)] });
	});

	it.each(["a question of the fork", "now"])(
		"starts over on a copy of as many blocks as it was sent, when it ends with %p and not with the last one sent",
		async forked => {
			const state = await fixture();
			const steering = new Steering();
			const run = step(state.host, [user("watch the runs")], {}, undefined, { liveSteering: steering });
			const fake = await state.started.next();
			await fake.prompts.next();
			fake.text("Checking the runs. ");
			fake.usage();
			steering.queue("stop and tell me the status");
			await fake.prompts.next();
			await run.done;
			// The process ended before agy saved the steer, and a fork of the session went on with a question of its own.
			const history = [user("watch the runs"), run.writer.output, user("stop and tell me the status"), user("now")];
			const restarted = await restartWith([["watch the runs"], [forked]]);
			const resumed = step(restarted.host, history);
			const agy = await restarted.started.next();
			const next = await agy.prompts.next();
			expect(agy.created).toHaveLength(1);
			expect(textOf(next.request.prompt)).toContain("<handoff>");
			expect(textOf(next.request.prompt)).toContain("stop and tell me the status");
			agy.text("Healthy.");
			next.response.resolve({ stopReason: "end_turn" });
			await resumed.done;
		},
	);

	it("knows after an abort what agy took meanwhile, and that it compacted", async () => {
		const state = await fixture();
		const steering = new Steering();
		const asked = user("watch the runs");
		const run = step(state.host, [asked], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		const opened = await fake.prompts.next();
		fake.autoSteer = false;
		fake.text("Checking. ");
		fake.usage();
		steering.queue("job 7 finished");
		await fake.prompts.next();
		const output = fake.call();
		await run.done;
		const history = [asked, run.writer.output, result(run.writer.output)];
		const controller = new AbortController();
		const next = step(state.host, history, {}, controller.signal);
		await output;
		// agy takes the steer once it has the tool's result, compacts, and the user stops the turn.
		opened.response.resolve({ stopReason: "end_turn" });
		await Bun.sleep(5);
		const log = conversationCallLogPath(state.dir, fake.currentId);
		await mkdir(path.dirname(log), { recursive: true });
		await appendFile(
			log,
			`${JSON.stringify({ source: "SYSTEM", type: "CHECKPOINT", created_at: new Date().toISOString(), input_tokens: 9, output_tokens: 1 })}\n`,
		);
		fake.text("Job 7");
		controller.abort();
		await expect(next.done).rejects.toThrow("Request was aborted");
		await fake.cancellations.next();
		const aborted: AssistantMessage = { ...next.writer.output, stopReason: "aborted" };
		expect(aborted.providerPayload).toMatchObject({ compacted: true });

		const after = step(state.host, [...history, aborted, user("job 7 finished"), user("go on")]);
		const prompt = await fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toBe("go on");
		fake.text("Going on.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await after.done;
	});

	it("sends input agy took in a step that then failed only when the saved copy lacks it", async () => {
		for (const saved of [[["watch the runs"], ["job 7 finished"]], [["watch the runs"]]]) {
			const state = await restartWith(saved);
			const steering = new Steering();
			const asked = user("watch the runs");
			const run = step(state.host, [asked], {}, undefined, { liveSteering: steering });
			const fake = await state.started.next();
			const opened = await fake.prompts.next();
			fake.autoSteer = false;
			fake.text("Checking. ");
			fake.usage();
			steering.queue("job 7 finished");
			await fake.prompts.next();
			const output = fake.call();
			await run.done;
			const history = [asked, run.writer.output, result(run.writer.output)];
			const next = step(state.host, history);
			await output;
			// agy takes the steer, and its process ends before the step does.
			opened.response.resolve({ stopReason: "end_turn" });
			await Bun.sleep(5);
			expect(steering.settled).toEqual(["accepted"]);
			fake.close();
			await expect(next.done).rejects.toThrow();

			const after = step(state.host, [...history, user("job 7 finished"), user("go on")]);
			const agy = await state.started.next();
			const prompt = await agy.prompts.next();
			expect(agy.created).toEqual([]);
			const sent = textOf(prompt.request.prompt);
			expect(sent.split("job 7 finished").length - 1).toBe(saved.length === 2 ? 0 : 1);
			expect(sent.endsWith("go on")).toBe(true);
			agy.text("Going on.");
			prompt.response.resolve({ stopReason: "end_turn" });
			await after.done;
		}
	});

	it("sends a steer agy refused, when its step ends at a tool call before it goes again", async () => {
		const state = await restartWith([["watch the runs"]]);
		const steering = new Steering();
		const asked = user("watch the runs");
		const run = step(state.host, [asked], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("Checking. ");
		fake.usage();
		fake.refuseWhileAwaitingAnswer = 1;
		steering.queue("job 7 finished");
		await Bun.sleep(5);
		// The step ends while the refused steer waits to go again: its record must not count it as on its way.
		void fake.call();
		await run.done;
		const payload = run.writer.output.providerPayload;
		if (payload?.type !== "antigravityCli") throw new Error("Expected an agy step record");
		expect(payload.textBlocks).toBe(1);
		expect(payload.newestBlocks).toHaveLength(1);
		fake.close();
		const history = [asked, run.writer.output, result(run.writer.output), user("job 7 finished")];
		const after = step(state.host, history);
		const agy = await state.started.next();
		const prompt = await agy.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain("job 7 finished");
		agy.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await after.done;
	});

	it("refuses a message longer than agy reads, as a brief does", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const opened = await fake.prompts.next();
		fake.text("Hello.");
		opened.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const second = step(state.host, [user("hello"), first.writer.output, user("x".repeat(PROMPT_BUDGET_BYTES + 1))]);
		await expect(second.done).rejects.toThrow(/accepts at most/);
	});

	it("tells the session of a compaction agy logged between two steps", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const opened = await fake.prompts.next();
		const log = conversationCallLogPath(state.dir, fake.currentId);
		await mkdir(path.dirname(log), { recursive: true });
		fake.text("Hello.");
		opened.response.resolve({ stopReason: "end_turn" });
		await first.done;
		await appendFile(
			log,
			`${JSON.stringify({ source: "SYSTEM", type: "CHECKPOINT", created_at: new Date().toISOString(), input_tokens: 9, output_tokens: 1 })}\n`,
		);
		const steering = new Steering();
		steering.restated = "PINNED: never touch production";
		const second = step(state.host, [user("hello"), first.writer.output, user("go on")], {}, undefined, {
			liveSteering: steering,
		});
		await fake.prompts.next();
		fake.text("Going on. ");
		fake.usage();
		expect(textOf((await fake.prompts.next()).request.prompt)).toBe("PINNED: never touch production");
		await second.done;
	});

	it("sends more than agy reads of one prompt in several, none cut", async () => {
		const state = await fixture();
		const first = step(state.host, [user("hello")]);
		const fake = await state.started.next();
		const opened = await fake.prompts.next();
		fake.text("Hello.");
		opened.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const long = [`A${"a".repeat(100_000)}`, `B${"b".repeat(100_000)}`, "and now?"];
		const second = step(state.host, [user("hello"), first.writer.output, ...long.map(user)]);
		const one = await fake.prompts.next();
		const two = await fake.prompts.next();
		expect(one.request.prompt).toEqual([{ type: "text", text: long[0]! }]);
		expect(two.request.prompt).toEqual(long.slice(1).map(text => ({ type: "text", text })));
		fake.text("Read both.");
		two.response.resolve({ stopReason: "end_turn" });
		await second.done;
	});

	it("keeps the conversation when agy lost a steer it had taken, and sends the steer again", async () => {
		// Seen on 1.5.25: agy saves a prompt that arrives while its tools run only after them, so a process that ends
		// before then loses it, and every load of the conversation replays one block fewer than it was sent.
		const state = await fixture();
		const steering = new Steering();
		const run = step(state.host, [user("watch the runs")], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("Checking the runs. ");
		fake.usage();
		steering.queue("stop and tell me the status");
		await fake.prompts.next();
		await run.done;
		const id = fake.currentId;
		savedConversations.set(id, [["watch the runs"]]);
		const history = [user("watch the runs"), run.writer.output, user("stop and tell me the status")];

		// The session's tools change: its next request starts a new process, which loads the conversation.
		const moved = step(state.host, [...history, user("and the loss?")], { tools: [] });
		const second = await state.started.next();
		const again = await second.prompts.next();
		expect(second.loads).toEqual([id]);
		expect(second.created).toEqual([]);
		expect(textOf(again.request.prompt)).toBe("stop and tell me the status\nand the loss?");
		second.text("Both healthy, loss 0.3.");
		again.response.resolve({ stopReason: "end_turn" });
		await moved.done;
		expect(moved.writer.output.providerPayload).toMatchObject({ conversationId: id, textBlocks: 3 });

		// A new OMP process that finds the same copy reads the same from the transcript, also past a later reply.
		const restarted = await restartWith([["watch the runs"]]);
		const later: AssistantMessage = {
			...moved.writer.output,
			content: [{ type: "text", text: "Both healthy." }],
			providerPayload: { type: "antigravityCli", conversationId: id, textBlocks: 2 },
		};
		const resumed = step(restarted.host, [...history, later, user("and the loss?")]);
		const third = await restarted.started.next();
		const next = await third.prompts.next();
		expect(third.loads).toEqual([id]);
		expect(third.created).toEqual([]);
		expect(textOf(next.request.prompt)).toBe("stop and tell me the status\nand the loss?");
		third.text("Loss 0.3.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it.each([
		["a block more than it counted", [["a block agy counts", "watch the runs"]]],
		[
			"a tool result it got late before the exit",
			[
				["watch the runs"],
				[
					textOf(
						lateToolResultPrompt({
							role: "toolResult",
							toolCallId: "agy_1",
							toolName: "wait",
							content: [{ type: "text", text: "Wait interrupted by message." }],
							isError: false,
							timestamp: 0,
						}).slice(0, 1),
					),
					"Wait interrupted by message.",
					"</tool_result>",
				],
			],
		],
	])("resumes a conversation that holds all its input and %s", async (_, replayed) => {
		const restarted = await restartWith(replayed);
		const id = crypto.randomUUID();
		const first = await fixture();
		const run = step(first.host, [user("watch the runs")]);
		const fake = await first.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Both healthy.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		const reply: AssistantMessage = {
			...run.writer.output,
			providerPayload: { type: "antigravityCli", conversationId: id, textBlocks: 1 },
		};
		const resumed = step(restarted.host, [user("watch the runs"), reply, user("and the loss?")]);
		const agy = await restarted.started.next();
		const next = await agy.prompts.next();
		expect(agy.loads).toEqual([id]);
		expect(agy.created).toEqual([]);
		expect(textOf(next.request.prompt)).toBe("and the loss?");
		agy.text("Loss 0.3.");
		next.response.resolve({ stopReason: "end_turn" });
		await resumed.done;
	});

	it.each(["before", "while"])(
		"records a steer agy takes %s the next step runs, its own having ended at a tool call, and sends it once",
		async when => {
			const state = await fixture();
			const steering = new Steering();
			const asked = user("watch the runs");
			const run = step(state.host, [asked], {}, undefined, { liveSteering: steering });
			const fake = await state.started.next();
			const opened = await fake.prompts.next();
			fake.autoSteer = false;
			fake.text("Checking. ");
			fake.usage();
			steering.queue("job 7 finished");
			const steer = await fake.prompts.next();
			// agy starts a tool of the session's before it takes the steer: the step ends at the call.
			const output = fake.call();
			await run.done;
			expect(run.writer.output.stopReason).toBe("toolUse");
			expect(steering.settled).toEqual([]);
			const toolResult = result(run.writer.output);
			const history = [asked, run.writer.output, toolResult];
			const take = async () => {
				opened.response.resolve({ stopReason: "end_turn" });
				await Bun.sleep(5);
				expect(steering.settled).toEqual(["accepted"]);
			};
			if (when === "before") await take();
			const next = step(state.host, history);
			await output;
			if (when === "while") await take();
			fake.text("Job 7 is done.");
			fake.usage();
			steer.response.resolve({ stopReason: "end_turn" });
			await next.done;
			const payload = next.writer.output.providerPayload;
			expect(payload?.type === "antigravityCli" && payload.steered?.length).toBe(1);

			// The transcript shows the steer after that step; agy holds it and gets only what is new.
			const third = step(state.host, [...history, next.writer.output, user("job 7 finished"), user("and job 8?")]);
			const last = await fake.prompts.next();
			expect(textOf(last.request.prompt)).toBe("and job 8?");
			fake.text("Running.");
			last.response.resolve({ stopReason: "end_turn" });
			await third.done;
		},
	);

	it("sends a steer again when agy refuses it while awaiting a permission answer, and keeps the conversation", async () => {
		const state = await fixture();
		const steering = new Steering();
		const run = step(state.host, [user("watch the runs")], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("Checking. ");
		fake.usage();
		// agy's permission request crosses the steer: agy refuses it and keeps its turn running.
		fake.refuseWhileAwaitingAnswer = 1;
		steering.queue("status?");
		const steer = await fake.prompts.next();
		expect(steer.request.prompt).toEqual([{ type: "text", text: "status?" }]);
		await run.done;
		// The second send was taken; the first, refused, cost nothing.
		expect(fake.promptHistory).toHaveLength(3);
		expect(steering.settled).toEqual(["accepted"]);
		expect(run.writer.output.stopReason).toBe("stop");
		expect(run.writer.output.providerPayload).toMatchObject({ conversationId: fake.currentId, textBlocks: 2 });

		// The next request brings new input while agy's turn still runs; a refusal there is sent again too.
		fake.refuseWhileAwaitingAnswer = 1;
		const next = step(state.host, [
			user("watch the runs"),
			run.writer.output,
			user("status?"),
			user("and the GPUs?"),
		]);
		await Bun.sleep(5);
		// Refused, the input waits for the reply agy is writing to close, then goes again.
		fake.text("Looking. ");
		fake.usage();
		const followUp = await fake.prompts.next();
		expect(followUp.request.prompt).toEqual([{ type: "text", text: "and the GPUs?" }]);
		fake.text("All healthy; GPUs idle.");
		fake.usage();
		followUp.response.resolve({ stopReason: "end_turn" });
		await next.done;
		expect(fake.created).toHaveLength(1);
		expect(fake.promptHistory).toHaveLength(5);
		expect(next.writer.output.content).toEqual([{ type: "text", text: "Looking. All healthy; GPUs idle." }]);
	});

	it("holds restated words back when agy ended the steered turn with nothing else to take, and sends them with the next input", async () => {
		const state = await fixture();
		const steering = new Steering();
		// The same words were restated once before, and agy has them: only the one held back goes again.
		const earlier = restatement("RULE: never push to main");
		const run = step(state.host, [earlier, user("watch the runs")], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("Checking the runs. ");
		steering.queue("stop and tell me the status");
		await Bun.sleep(5);
		fake.usage();
		const steer = await fake.prompts.next();
		await run.done;
		// agy answers the steer and ends its turn before the next request takes it over.
		fake.text("Both runs are healthy.");
		fake.usage();
		steer.response.resolve({ stopReason: "end_turn" });
		await Bun.sleep(5);
		const restated = restatement("RULE: never push to main");
		const history = [
			earlier,
			user("watch the runs"),
			run.writer.output,
			user("stop and tell me the status"),
			restated,
		];
		const next = step(state.host, history);
		await next.done;
		// No turn of agy's for them: the request ends with the turn agy ended.
		expect(fake.promptHistory).toHaveLength(2);
		expect(replyText(next.writer.output)).toContain("Both runs are healthy.");

		const later = step(state.host, [...history, next.writer.output, user("what now?")]);
		const prompt = await fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toBe(`${restated.content}\nwhat now?`);
		fake.text("Merge the branch.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await later.done;
	});

	it("keeps the new input whole within agy's prompt budget: restated words wait whole for an input they fit beside", async () => {
		const state = await fixture();
		const first = step(state.host, [user("first")]);
		const fake = await state.started.next();
		const opened = await fake.prompts.next();
		fake.text("Noted.");
		opened.response.resolve({ stopReason: "end_turn" });
		await first.done;
		const paste = "p".repeat(PROMPT_BUDGET_BYTES - 20_000);
		const restated = restatement("w".repeat(60_000));
		const history = [user("first"), first.writer.output, restated, user(paste)];
		const next = step(state.host, history);
		const prompt = await fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toBe(paste);
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;

		const later = step(state.host, [...history, next.writer.output, user("short")]);
		const laterPrompt = await fake.prompts.next();
		expect(textOf(laterPrompt.request.prompt)).toBe(`${restated.content}\nshort`);
		fake.text("Done.");
		laterPrompt.response.resolve({ stopReason: "end_turn" });
		await later.done;
	});

	it("lets agy act on the steer before the next request takes its turn over", async () => {
		const state = await fixture();
		const steering = new Steering();
		const offered: Tool[] = [...tools, { name: "bash", description: "Run", parameters: type({ command: "string" }) }];
		const run = step(state.host, [user("watch the runs")], { tools: offered }, undefined, {
			liveSteering: steering,
		});
		const fake = await state.started.next();
		fake.autoSteer = false;
		const first = await fake.prompts.next();
		fake.text("Checking. ");
		steering.queue("check the log");
		fake.usage();
		const steer = await fake.prompts.next();
		first.response.resolve({ stopReason: "end_turn" });
		await run.done;
		// Between the two requests agy asks to run a command, then calls an OMP tool.
		expect(fake.permission({ toolCallId: "p1", kind: "execute", title: "run_command" })).toMatchObject({
			outcome: { outcome: "selected", optionId: "yes" },
		});
		const call = fake.call("lsp", { path: "train.log" });
		let settled = false;
		void call.then(() => {
			settled = true;
		});
		await Bun.sleep(5);
		expect(settled).toBe(false);
		const next = step(state.host, [user("watch the runs"), run.writer.output, user("check the log")], {
			tools: offered,
		});
		await next.done;
		// The call waited for the request and parks in its step.
		expect(next.writer.output.stopReason).toBe("toolUse");
		const parked = next.writer.output.content.find(block => block.type === "toolCall");
		expect(parked).toMatchObject({ name: "lsp", arguments: { path: "train.log" } });
		expect(fake.promptHistory).toHaveLength(2);
		expect(settled).toBe(false);
		steer.response.resolve({ stopReason: "end_turn" });
		state.host.close();
		expect((await call).isError).toBe(true);
	});

	it("puts agy's questions to the user while its turn waits, and holds live steering until they are answered", async () => {
		const state = await fixture();
		const steering = new Steering();
		const asked: string[] = [];
		const answer = Promise.withResolvers<CreateElicitationResponse>();
		const run = step(state.host, [user("plan the runs")], {}, undefined, {
			liveSteering: steering,
			elicit: async request => {
				asked.push(request.message);
				return answer.promise;
			},
		});
		const fake = await state.started.next();
		await fake.prompts.next();
		// OMP declares forms, so agy asks through them instead of in its reply.
		expect(fake.clientCapabilities?.elicitation).toEqual({ form: {} });
		fake.text("I need a decision. ");
		fake.usage();
		const reply = fake.ask("Which run first?", ["Run 1", "Run 2"]);
		steering.queue("also check the GPUs");
		await Bun.sleep(5);
		expect(asked).toEqual(["Which run first?"]);
		// A steer now would read as the answer: it waits for the user's.
		expect(fake.promptHistory).toHaveLength(1);
		answer.resolve({ action: "accept", content: { a1: "Run 1" } });
		expect(await reply).toEqual({ action: "accept", content: { a1: "Run 1" } });
		const steer = await fake.prompts.next();
		expect(steer.request.prompt).toEqual([{ type: "text", text: "also check the GPUs" }]);
		await run.done;
	});

	it("refuses agy's questions where the session cannot ask, and cancels an open one when the request aborts", async () => {
		const state = await fixture();
		const headless = step(state.host, [user("plan the runs")]);
		const fake = await state.started.next();
		const first = await fake.prompts.next();
		// agy then asks in its reply.
		await expect(fake.ask("Which run first?", ["Run 1", "Run 2"])).rejects.toThrow("cannot ask the user");
		fake.text("Which run first?");
		first.response.resolve({ stopReason: "end_turn" });
		await headless.done;

		const controller = new AbortController();
		const opened = Promise.withResolvers<AbortSignal>();
		const asking = step(
			state.host,
			[user("plan the runs"), headless.writer.output, user("ask me")],
			{},
			controller.signal,
			{
				elicit: (_request, signal) => {
					opened.resolve(signal);
					return new Promise(() => {});
				},
			},
		);
		await fake.prompts.next();
		const reply = fake.ask("Which run first?", ["Run 1", "Run 2"]);
		const signal = await opened.promise;
		controller.abort();
		expect(signal.aborted).toBe(true);
		expect(await reply).toEqual({ action: "cancel" });
		await expect(asking.done).rejects.toThrow("Request was aborted");
	});

	it("leaves input for the next request when the step ends before agy can take it", async () => {
		const state = await fixture();
		const steering = new Steering();
		const run = step(state.host, [user("hello")], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Hi.");
		steering.queue("one more thing");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		await Bun.sleep(5);
		expect(fake.promptHistory).toHaveLength(1);
		// Never claimed (still queued for the agent loop) or explicitly refused: never lost.
		expect(steering.settled).not.toContain("accepted");
	});

	it("continues a conversation paused on agy's own error with the input steered meanwhile", async () => {
		const state = await fixture();
		const steering = new Steering();
		const run = step(state.host, [user("check the runs")], {}, undefined, { liveSteering: steering });
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		fake.text("Checking the runs.");
		fake.usage();
		fake.text("\n⚠ PERMISSION_DENIED (code 403): Verify your account to continue.\n");
		prompt.response.resolve({ stopReason: "end_turn" });
		await Bun.sleep(1);
		steering.queue("what is the status?");
		const steered = await fake.prompts.next();
		expect(steered.request.prompt).toEqual([{ type: "text", text: "what is the status?" }]);
		await run.done;
		expect(steering.settled).toEqual(["accepted"]);
		expect(replyText(run.writer.output)).not.toContain("Verify your account");
		// The input took the pause's place: no continue prompt follows.
		expect([...state.clock.timers.values()].filter(timer => timer.ms >= 30_000)).toEqual([]);
		expect(fake.promptHistory).toHaveLength(2);
	});
});

describe("what agy holds of the transcript", () => {
	const asked = (text: string, timestamp: number): Message => ({ role: "user", content: text, timestamp });

	/**
	 * `messages` as a session passes what agy holds (`Context.held`): the same message, each read counted. The
	 * session's views also convert and redact on read; here a read is all that matters.
	 */
	function holding(messages: readonly Message[]) {
		const reads: string[] = [];
		const views = messages.map(message => {
			const view = new Proxy(message, {
				get(target, key) {
					if (key === "content" || key === "providerPayload") reads.push(`${target.role}:${target.timestamp}`);
					return Reflect.get(target, key);
				},
			});
			setMessageOrigin(view, message);
			return view;
		});
		return { views, reads };
	}

	/** Two answered questions in one conversation; the transcript and agy's conversation id. */
	async function twoTurns() {
		const state = await fixture();
		const first = asked("first question", 1);
		const second = asked("second question", 2);
		const run1 = step(state.host, [first]);
		const fake = await state.started.next();
		const prompt1 = await fake.prompts.next();
		fake.text("First answer.");
		prompt1.response.resolve({ stopReason: "end_turn" });
		await run1.done;
		const reply1 = run1.writer.output;
		const run2 = step(state.host, [first, reply1, second]);
		const prompt2 = await fake.prompts.next();
		fake.text("Second answer.");
		prompt2.response.resolve({ stopReason: "end_turn" });
		await run2.done;
		const reply2 = run2.writer.output;
		return { state, fake, before: [first, reply1, second], reply2, conversationId: fake.currentId };
	}

	it("continues its conversation without reading what it holds", async () => {
		const { state, fake, before, reply2 } = await twoTurns();
		const { views, reads } = holding(before);
		const run = step(state.host, [reply2, asked("third question", 3)], { held: views });
		const prompt = await fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toBe("third question");
		expect(fake.created).toHaveLength(1);
		fake.text("Third answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(reads).toEqual([]);
	});

	it("resumes a saved conversation later, as a resumed subagent does, without reading what it holds", async () => {
		const { before, reply2, conversationId } = await twoTurns();
		const { views, reads } = holding(before);
		const later = await restartWith([["first question"], ["second question"]]);
		const run = step(later.host, [reply2, asked("third question", 3)], { held: views });
		const agy = await later.started.next();
		const prompt = await agy.prompts.next();
		expect(agy.loads).toEqual([conversationId]);
		expect(agy.created).toEqual([]);
		expect(textOf(prompt.request.prompt)).toBe("third question");
		agy.text("Third answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(reads).toEqual([]);
	});

	it("briefs a new conversation from what it holds when its own is lost", async () => {
		const { before, reply2 } = await twoTurns();
		const { views } = holding(before);
		const lost = await restartWith([]);
		const run = step(lost.host, [reply2, asked("third question", 3)], { held: views });
		const agy = await lost.started.next();
		const prompt = await agy.prompts.next();
		expect(agy.created).toHaveLength(1);
		const text = textOf(prompt.request.prompt);
		expect(text).toContain("first question");
		expect(text).toContain("second question");
		expect(text).toContain("third question");
		agy.text("Third answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
	});

	it("briefs a fork from what it holds when the other fork moved the saved conversation on", async () => {
		const { before, reply2, conversationId } = await twoTurns();
		const { views } = holding(before);
		const fork = await restartWith([["first question"], ["second question"], ["the other fork's question"]]);
		const run = step(fork.host, [reply2, asked("this fork's question", 3)], { held: views });
		const agy = await fork.started.next();
		const prompt = await agy.prompts.next();
		expect(agy.loads).toEqual([conversationId]);
		expect(agy.created).toHaveLength(1);
		const text = textOf(prompt.request.prompt);
		expect(text).toContain("first question");
		expect(text).toContain("second question");
		agy.text("Answered.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
	});

	it("continues after a cancelled answer on the input it holds before that answer", async () => {
		const state = await fixture();
		const controller = new AbortController();
		const first = asked("first question", 1);
		const run1 = step(state.host, [first], {}, controller.signal);
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("A partial answer");
		controller.abort();
		await expect(run1.done).rejects.toThrow("Request was aborted");
		await fake.cancellations.next();
		const aborted: AssistantMessage = { ...run1.writer.output, stopReason: "aborted" };
		// The session holds what precedes agy's latest reply, the cancelled one.
		const { views } = holding([first]);
		const run2 = step(state.host, [aborted, asked("second question", 2)], { held: views });
		const prompt = await fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toBe("second question");
		expect(fake.created).toHaveLength(1);
		expect(fake.loads).toEqual([]);
		fake.text("Second answer.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await run2.done;
	});

	it("refuses to start over when the request must continue the conversation", async () => {
		const { before, reply2 } = await twoTurns();
		const { views } = holding(before);
		const lost = await restartWith([]);
		const run = step(lost.host, [reply2, asked("write the handoff", 3)], { held: views }, undefined, {
			continueConversation: true,
		});
		await expect(run.done).rejects.toThrow("cannot continue its conversation");
		const agy = await lost.started.next();
		expect(agy.created).toEqual([]);
	});
});
