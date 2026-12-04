import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { setDisabledProviders } from "@oh-my-pi/pi-ai/oauth";
import { conversationCallLogPath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/call-usage";
import {
	AgyHost,
	describeToolArguments,
	type AgyConnection,
	type AgyHostOptions,
	type AgyScheduler,
	type AgyStepOptions,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { AssistantMessage, Context, Message, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ContentBlock, PromptRequest, PromptResponse, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";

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
const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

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
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	closed = false;
	cancelMode: "ack" | "hold" | "reject" = "ack";
	autoSteer = true;
	failLoad = false;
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
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				this.currentId = crypto.randomUUID();
				this.created.push(this.currentId);
				return { sessionId: this.currentId, configOptions: [...models, ...configOptions] };
			},
			loadSession: async params => {
				if (this.failLoad) throw new Error("Store version is incompatible");
				this.currentId = params.sessionId;
				this.loads.push(params.sessionId);
				this.text("replayed text must not leak");
				return { configOptions: [...models, ...configOptions] };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async params => {
				await this.configureGate;
				if (roster && params.configId === "model" && !roster.includes(String(params.value))) {
					throw new Error(`Unknown model ID: ${params.value}`);
				}
				this.configurations.push(`${params.configId}:${params.value}`);
				const reasoning = String(params.value).startsWith("gpt-oss-") ? [] : configOptions;
				return { configOptions: [...models, ...reasoning] };
			},
			prompt: request => {
				if (this.autoSteer) for (const old of this.#pending) old.response.resolve({ stopReason: "end_turn" });
				const prompt = { request, response: Promise.withResolvers<PromptResponse>() };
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
	thought(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
		});
	}
	call(name = "read", args: Record<string, unknown> = { path: "a.txt" }, id = this.currentId): Promise<McpToolOutput> {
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
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(options: AgyHostOptions = {}, roster?: readonly string[]) {
	const dir = await mkdtemp(path.join(tmpdir(), "agy-host-test-"));
	const started = new Queue<FakeAgy>();
	const clock = new Clock();
	const instances: FakeAgy[] = [];
	const host = new AgyHost(dir, {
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
	});
	cleanup.push(async () => {
		await host.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	return { host, started, instances, dir, clock };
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

function textOf(blocks: ContentBlock[]): string {
	return blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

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
		const nextOutput = state.fake.call("read", { path: "b.txt" });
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
		const first = step(state.host, messages, {}, controller.signal);
		const fake = await state.started.next();
		await fake.prompts.next();
		fake.text("A partial answer");
		controller.abort();
		await expect(first.done).rejects.toThrow("Request was aborted");
		await fake.cancellations.next();
		expect(fake.closed).toBe(false);

		const aborted: AssistantMessage = { ...first.writer.output, stopReason: "aborted" };
		const second = step(state.host, [...messages, aborted, user("second question")]);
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
			{ type: "text", text: `<tool_result id=${JSON.stringify(firstCall.id)} name="read">` },
			firstImage,
			{ type: "text", text: "</tool_result>" },
		]);
		state.prompt.response.resolve({ stopReason: "end_turn" });
		expect(await state.output).toEqual({
			content: [
				{ type: "text", text: "Read image file [image/jpeg]" },
				{
					type: "text",
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(firstCall.id)} name="read">`),
				},
			],
			isError: false,
		});
		state.fake.text("Checking second image.");
		const secondOutput = state.fake.call("read", { path: "b.png" });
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
					text: expect.stringContaining(`<tool_result id=${JSON.stringify(secondCall.id)} name="read">`),
				},
			],
			isError: false,
		});
		expect(combinedSteer.request.prompt).toEqual([
			{ type: "text", text: `<tool_result id=${JSON.stringify(secondCall.id)} name="read">` },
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

	it("keeps a detached tool's conversation warm with at most two check-ins, then sends the late result to it", async () => {
		const state = await parked({ holdLimitMs: 10, checkInIntervalMs: 50 });
		state.clock.fire(10);
		await state.fake.cancellations.next();
		expect((await state.output).isError).toBe(true);
		for (const delay of [0, 50]) {
			state.clock.fire(delay);
			const checkIn = await state.fake.prompts.next();
			expect(textOf(checkIn.request.prompt)).toContain("Reply with only the word: waiting");
			// A tool call during a check-in is refused and leaves the conversation live.
			expect((await state.fake.call()).isError).toBe(true);
			state.fake.text("waiting");
			checkIn.response.resolve({ stopReason: "end_turn" });
			await Bun.sleep(0);
		}
		// Past two check-ins a longer wait costs more to keep warm than one cold reload.
		expect([...state.clock.timers.values()].some(timer => timer.ms === 50)).toBe(false);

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
	// whatever key reached the host, and stops a live host's scheduled check-ins.
	it("refuses turns and spawns and skips check-ins while disabledProviders lists agy", async () => {
		const state = await parked({ holdLimitMs: 10, checkInIntervalMs: 50 });
		try {
			state.clock.fire(10);
			await state.fake.cancellations.next();
			await state.output;
			setDisabledProviders(["antigravity-cli"]);
			const prompts = state.fake.promptHistory.length;
			state.clock.fire(0);
			await Bun.sleep(0);
			expect(state.fake.promptHistory).toHaveLength(prompts);
			await expect(
				step(state.host, [...state.messages, result(state.first.writer.output, "late body")]).done,
			).rejects.toThrow("listed in disabledProviders");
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

	it("cancels an in-flight check-in as soon as the late result arrives", async () => {
		const state = await parked({ holdLimitMs: 10, checkInIntervalMs: 50 });
		state.clock.fire(10);
		await state.fake.cancellations.next();
		await state.output;
		state.clock.fire(0);
		const checkIn = await state.fake.prompts.next();
		const late = step(state.host, [...state.messages, result(state.first.writer.output, "late actual body")]);
		await state.fake.cancellations.next();
		expect(await checkIn.response.promise).toEqual({ stopReason: "cancelled" });
		const prompt = await state.fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain("late actual body");
		state.fake.text("Late result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await late.done;
		expect(state.fake.created).toHaveLength(1);
		expect(state.clock.timers.size).toBe(0);
	});

	it("keeps the conversation when a check-in fails, and stops checking in", async () => {
		const state = await parked({ holdLimitMs: 10, checkInIntervalMs: 50 });
		state.clock.fire(10);
		await state.fake.cancellations.next();
		await state.output;
		state.clock.fire(0);
		const checkIn = await state.fake.prompts.next();
		checkIn.response.reject(new Error("429 RESOURCE_EXHAUSTED"));
		await Bun.sleep(0);
		expect(state.clock.timers.size).toBe(0);

		const late = step(state.host, [...state.messages, result(state.first.writer.output, "late actual body")]);
		const prompt = await state.fake.prompts.next();
		expect(textOf(prompt.request.prompt)).toContain("late actual body");
		state.fake.text("Late result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await late.done;
		expect(state.fake.created).toHaveLength(1);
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

	it("cancels and reseeds an edited assistant prefix instead of silently reusing history", async () => {
		const state = await parked();
		const edited = {
			...state.first.writer.output,
			content: state.first.writer.output.content.map(block =>
				block.type === "text" ? { ...block, text: "Edited text" } : block,
			),
		};
		const next = step(state.host, [state.messages[0]!, edited, result(edited)]);
		await state.fake.cancellations.next();
		const prompt = await state.fake.prompts.next();
		expect((await state.output).isError).toBe(true);
		expect(state.fake.created).toHaveLength(2);
		expect(textOf(prompt.request.prompt)).toContain("Edited text");
		state.fake.text("Edited history received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await next.done;
	});

	it("restarts on tool-set changes and carries the actual result and historical images into the reseed", async () => {
		const state = await parked();
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		const toolResult = result(state.first.writer.output);
		toolResult.content.push(image);
		const next = step(state.host, [...state.messages, toolResult], {
			tools: [...tools, { name: "write", description: "Write", parameters: type({ text: "string" }) }],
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
			const run = step(state.host, [user("read")]);
			const fake = await state.started.next();
			await fake.prompts.next();
			const call =
				kind === "unannounced"
					? fake.options.onCall("read", { path: "a" }, fake.currentId)
					: fake.call(
							kind === "unknown" ? "missing" : "read",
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
		const output = await fake.call("read", { path: 2 }, fake.currentId);
		const text = output.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		const [diagnostic, schema] = text.split("Expected schema: ");
		const advertised = fake.options.tools.find(tool => tool.name === "read")?.inputSchema;
		if (!advertised) throw new Error("Missing read tool schema");
		expect(output.isError).toBe(true);
		expect(diagnostic).toContain("read");
		expect(diagnostic).toContain("path: expected string, received integer");
		expect(schema).toBe(JSON.stringify(advertised));
		expect(state.host.hasPendingTurn).toBe(true);
		const corrected = fake.call("read", { path: "a" });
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
			name: "read",
			description: "Read a file",
			parameters: type({ file_path: "string" }),
		};
		const state = await fixture();
		const run = step(state.host, [user("read a.txt")], { tools: [fileTool] });
		const fake = await state.started.next();
		await fake.prompts.next();
		const output = await fake.call("read", { path: 2 }, fake.currentId);
		const text = textOf(output.content);
		const advertised = fake.options.tools.find(tool => tool.name === "read")?.inputSchema;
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
				name: "read",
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
		writer.finish("stop", { type: "antigravityCli", conversationId: crypto.randomUUID(), digest: "a".repeat(64) });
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
		prompt.response.resolve({ stopReason: "end_turn" });
		await run.done;
		expect(run.writer.output.content).toEqual([{ type: "text", text: chunks.join("") }]);
	});

	// A final warning is a quota notice only in agy's own words; one quoting a 429 is a reply, and
	// a false 429 would park a healthy account.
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
