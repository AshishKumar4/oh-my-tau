import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import { registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { applyModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ColdHistory, isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-history";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { useOwnAgentDir } from "./helpers/own-agent-dir";

useOwnAgentDir("@pi-agent-client-cold-agent-");

// An agent client (Antigravity CLI) keeps the conversation it has answered. omp leaves what it holds on disk, the
// way history behind a compaction stays there, and writes nothing new into the session file.

const API = "agy-cold-history-test";
const ROUNDS = 40;
const OLD_OUTPUT = "old tool output ".repeat(256);

/** What the stand-in agent client was sent, request by request; like agy, it reads only the newest message. */
const requests: Context[] = [];
/** Set by a test: the stand-in also reads everything it holds, as a brief for a new conversation does. */
let readsHeld: string[] | undefined;
registerCustomApi(API, (model, context) => {
	requests.push(context);
	if (readsHeld) for (const message of context.held ?? []) readsHeld.push(JSON.stringify(message.content));
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "## Goal\nCarry on.\n\n## Progress\nThe work so far." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1_000,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_010,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({
			type: "text_delta",
			contentIndex: 0,
			delta: "## Goal\nCarry on.\n\n## Progress\nThe work so far.",
			partial: message,
		});
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
});

const bundledAgy = getBundledModel("antigravity-cli", "gemini-4-neon");
const agy: Model = { ...bundledAgy, api: API };

/** A stand-in agent client that reads `file-0.md` … `file-{TOOL_ROUNDS - 1}.md`, one per request, then answers. */
const WORKING_API = "agy-cold-history-working-test";
const TOOL_ROUNDS = 6;
let workingRequests = 0;
registerCustomApi(WORKING_API, model => {
	const round = workingRequests++ % (TOOL_ROUNDS + 1);
	const content: AssistantMessage["content"] =
		round < TOOL_ROUNDS
			? [{ type: "toolCall", id: `work_${workingRequests}`, name: "read", arguments: { path: `file-${round}.md` } }]
			: [{ type: "text", text: "Read them all." }];
	const message: AssistantMessage = {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1_000,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_010,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: round < TOOL_ROUNDS ? "toolUse" : "stop",
		timestamp: Date.now(),
	};
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const [block] = content;
		if (block?.type === "toolCall") {
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: block, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		} else {
			stream.push({ type: "text_delta", contentIndex: 0, delta: "Read them all.", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		}
	});
	return stream;
});
const workingAgy: Model = { ...bundledAgy, api: WORKING_API };

/** A session file whose agent-client lane ran `ROUNDS` tool rounds, each result holding `output`. */
function writeLane(
	dir: string,
	output = OLD_OUTPUT,
	firstQuestion = "question 0",
	providerPayload?: Record<string, unknown>,
): string {
	const file = path.join(dir, "lane.jsonl");
	const cwd = dir;
	// The title slot ends its own line.
	const titleSlot = serializeTitleSlot({ title: "", source: "user", updatedAt: new Date(0).toISOString() });
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: Snowflake.next(), timestamp: new Date(0).toISOString(), cwd }),
	];
	let parentId: string | null = null;
	let time = 1;
	const append = (message: Record<string, unknown>) => {
		const id = Snowflake.next();
		lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: new Date(time).toISOString(), message }));
		parentId = id;
	};
	for (let round = 0; round < ROUNDS; round++) {
		append({ role: "user", content: round === 0 ? firstQuestion : `question ${round}`, timestamp: time++ });
		append({
			role: "assistant",
			content: [{ type: "toolCall", id: `call_${round}`, name: "read", arguments: { path: `file-${round}.md` } }],
			api: bundledAgy.api,
			provider: bundledAgy.provider,
			model: bundledAgy.id,
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: time++,
			...(providerPayload ? { providerPayload } : {}),
		});
		append({
			role: "toolResult",
			toolCallId: `call_${round}`,
			toolName: "read",
			content: [{ type: "text", text: `${output}${round}` }],
			isError: false,
			timestamp: time++,
		});
	}
	fs.writeFileSync(file, `${titleSlot}${lines.join("\n")}\n`);
	return file;
}

describe("an agent client's held history", () => {
	const sessions: AgentSession[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		requests.length = 0;
		readsHeld = undefined;
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	async function openLane(
		options: {
			output?: string;
			secret?: string;
			secrets?: string;
			firstQuestion?: string;
			model?: Model;
			providerPayload?: Record<string, unknown>;
		} = {},
	): Promise<{ session: AgentSession; entries: () => SessionEntry[]; settings: Settings }> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cold-history-"));
		dirs.push(dir);
		const secrets = options.secrets ?? (options.secret && `- type: plain\n  content: ${options.secret}\n`);
		if (secrets) fs.writeFileSync(path.join(dir, "secrets.yml"), secrets);
		const settings = Settings.isolated({ "harness.mode": "native", "secrets.enabled": !!secrets });
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorage.keys.setRuntime("antigravity-cli", "test-key");
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = await SessionManager.open(
			writeLane(dir, options.output, options.firstQuestion, options.providerPayload),
			dir,
		);
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
			sessionManager,
			settings,
			model: options.model ?? agy,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		sessions.push(session);
		return { session, entries: () => sessionManager.getBranch(), settings };
	}

	/** The tool results of every round before the last: what the agent client already holds. */
	const heldResults = (entries: SessionEntry[]) =>
		entries.filter(entry => entry.type === "message" && entry.message.role === "toolResult").slice(0, -1);

	test("stays on disk, and the client is sent only what follows its latest reply", async () => {
		const { session, entries } = await openLane();
		expect(heldResults(entries()).every(isColdEntry)).toBe(true);

		await session.prompt("next question");

		expect(requests).toHaveLength(1);
		const wire = JSON.stringify(requests[0]!.messages);
		expect(wire).not.toContain("question 0");
		expect(wire).toContain(`${OLD_OUTPUT}${ROUNDS - 1}`);
		expect(wire).toContain("next question");
		expect(heldResults(entries()).every(isColdEntry)).toBe(true);
	});

	test("leaving it for a model it would not fit, the client's own handoff briefs that model", async () => {
		const { session, entries } = await openLane();
		const reader: Model = { ...getBundledModel("anthropic", "claude-opus-5-5"), contextWindow: 30_000 };

		const result = await session.selectModel({ kind: "session", model: reader });

		expect(result).toMatchObject({ switched: true });
		// One request on the client's conversation: the handoff prompt after its latest reply, no history replayed.
		expect(requests).toHaveLength(1);
		const wire = JSON.stringify(requests[0]!.messages);
		expect(wire).not.toContain("question 0");
		expect(session.messages[0]).toMatchObject({ role: "compactionSummary" });
		// What the summary replaced was never read back: it is still on disk.
		const branch = entries();
		const summary = branch.findLast(entry => entry.type === "compaction");
		const kept = branch.findIndex(entry => summary?.type === "compaction" && entry.id === summary.firstKeptEntryId);
		expect(kept).toBeGreaterThan(0);
		expect(heldResults(branch.slice(0, kept)).every(isColdEntry)).toBe(true);
	});

	test("tool output the client received leaves memory once the client holds it, in a lane that grows", async () => {
		const { session, entries } = await openLane({ model: workingAgy });
		const dir = session.sessionManager.getCwd();
		for (let round = 0; round < TOOL_ROUNDS; round++) {
			fs.writeFileSync(path.join(dir, `file-${round}.md`), `fresh output ${round} `.repeat(4_096));
		}
		const outputs: WeakRef<object>[] = [];
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "toolResult") {
				outputs.push(new WeakRef(event.message.content));
			}
		});

		await session.prompt("read the files");
		// JavaScriptCore scans stacks conservatively: what a stale slot of a frame that ran still points to is collected
		// once a later turn wrote over it, which one turn does not always do. What the session holds stays at any turn.
		for (let turn = 0; turn < 5 && outputs.some(output => output.deref() !== undefined); turn++) {
			await Bun.sleep(1);
			Bun.gc(true);
		}

		expect(outputs).toHaveLength(TOOL_ROUNDS);
		const branch = entries();
		const asked = branch.findLastIndex(entry => entry.type === "message" && entry.message.role === "user");
		const fresh = branch
			.slice(asked)
			.filter(entry => entry.type === "message" && entry.message.role === "toolResult");
		expect(fresh).toHaveLength(TOOL_ROUNDS);
		// Every result before agy's latest reply is held: on disk, and its output no longer in memory.
		expect(fresh.every(isColdEntry)).toBe(true);
		expect(outputs.filter(output => output.deref() !== undefined)).toHaveLength(0);
	});

	test("a secret in a held tool result is redacted every time the client reads it", async () => {
		const secret = "held-history-secret-7f3a";
		const { session, entries } = await openLane({ secret, output: `token=${secret} ` });
		readsHeld = [];

		await session.prompt("next question");
		await session.prompt("and the one after");

		const read = readsHeld.join("\n");
		expect(read).toContain("token=");
		expect(read).not.toContain(secret);
		expect(heldResults(entries()).slice(0, -2).every(isColdEntry)).toBe(true);
	});

	test("a held message's secret label never spells a value a later message reveals", async () => {
		// A plain secret whose friendly label reads as a value the pattern protects.
		const { session } = await openLane({
			secrets:
				'- type: plain\n  content: OTHERSECRET\n  friendlyName: TOKABC123\n- type: regex\n  content: "tok_[a-z0-9]+"\n',
			firstQuestion: "first message carries OTHERSECRET",
		});
		readsHeld = [];

		await session.prompt("later message reveals tok_abc123");

		const read = [...readsHeld, JSON.stringify(requests.at(-1)?.messages)].join("\n");
		expect(read).toContain("first message carries");
		expect(read).not.toContain("OTHERSECRET");
		expect(read).not.toContain("tok_abc123");
		expect(read).not.toContain("TOKABC123_");
	});

	test("a lane on any other model runs no pass over its history on a turn", async () => {
		const other: Model = { ...getBundledModel("anthropic", "claude-opus-5-5"), api: API };
		const { session } = await openLane({ model: other });
		const passes = vi.spyOn(ColdHistory.prototype, "cool");

		await session.prompt("next question");
		await session.prompt("and the one after");

		expect(requests).toHaveLength(2);
		expect(passes).not.toHaveBeenCalled();
		passes.mockRestore();
	});

	test("after /clear, leaving the client summarizes nothing it held before", async () => {
		const { session } = await openLane();
		const reader: Model = { ...getBundledModel("anthropic", "claude-opus-5-5"), contextWindow: 30_000 };

		await session.resetSessionContext();
		const result = await session.selectModel({ kind: "session", model: reader });

		expect(result).toMatchObject({ switched: true });
		expect(requests).toHaveLength(0);
	});

	test("a preset leaving the client for a model it would not fit is summarized first, like a selection", async () => {
		const { session, settings } = await openLane({ output: "old tool output ".repeat(16_384) });
		cfgModelPresets.setEntry(settings, "opus", { modelRoles: { default: "anthropic/claude-opus-5-5" } });

		const result = await applyModelPreset(settings, session, "opus");

		expect(result).toMatchObject({ kind: "switched" });
		expect(requests).toHaveLength(1);
		expect(session.messages[0]).toMatchObject({ role: "compactionSummary" });
	});

	test("a long lane opens without reading the replies the client holds", async () => {
		const parseJson = JSON.parse;
		let heldReads = 0;
		const parse = vi
			.spyOn(JSON, "parse")
			.mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
				// The latest reply is not held: the client is answered after it.
				if (text.includes("held-reply-payload") && !text.includes(`"call_${ROUNDS - 1}"`)) heldReads++;
				return parseJson(text, reviver);
			});
		let session: AgentSession;
		try {
			// Over the size that loads as skeletons, without a compaction: the whole branch is the context.
			({ session } = await openLane({
				output: "o".repeat(220_000),
				providerPayload: { type: "test", note: "held-reply-payload" },
			}));
		} finally {
			parse.mockRestore();
		}
		expect(heldReads).toBe(0);
		expect(session.sessionManager.getBranch().filter(isColdEntry).length).toBeGreaterThan(ROUNDS);
	});
});
