import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

interface MessagesRequest {
	system?: unknown;
	tools?: unknown[];
	messages: unknown[];
}

type Event = Record<string, unknown>;

/** A Messages API SSE stream; each block is `[content_block, ...deltas]`. */
function sse(id: string, blocks: Event[][], delta: Event): Response {
	const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
	const message = { id, type: "message", role: "assistant", content: [], model: "claude-opus-5-5", usage };
	const events: Event[] = [
		{ type: "message_start", message: { ...message, stop_reason: null, stop_sequence: null } },
		...blocks.flatMap(([block, ...deltas], index) => [
			{ type: "content_block_start", index, content_block: block },
			...deltas.map(inner => ({ type: "content_block_delta", index, delta: inner })),
			{ type: "content_block_stop", index },
		]),
		{ type: "message_delta", delta: { stop_sequence: null, ...delta }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const thinking = (text: string, signature?: string): Event[] => [
	{ type: "thinking", thinking: "", signature: "" },
	{ type: "thinking_delta", thinking: text },
	...(signature ? [{ type: "signature_delta", signature }] : []),
];

/** One signed-thinking answer; `readPath` ends it with a `read` call. */
function answer(turn: number, readPath?: string): Response {
	const blocks = [
		thinking(`plan ${turn}`, `sig-${turn}`),
		[
			{ type: "text", text: "" },
			{ type: "text_delta", text: `answer ${turn}` },
		],
	];
	if (readPath) {
		const input = { type: "input_json_delta", partial_json: JSON.stringify({ path: readPath }) };
		blocks.push([{ type: "tool_use", id: `toolu_${turn}`, name: "read", input: {} }, input]);
	}
	return sse(`msg_${turn}`, blocks, { stop_reason: readPath ? "tool_use" : "end_turn" });
}

const compactionAnswer = (content = "summary", signature = "sig-compact") =>
	sse("msg_compact", [[{ type: "compaction", content, signature }]], {
		stop_reason: "compaction",
	});

const captured = () =>
	new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }), {
		status: 400,
		headers: { "content-type": "application/json" },
	});

/** Cache breakpoints follow the end of each request, so they are left out of the comparison. */
function withoutCacheControl(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value), (key, inner) => (key === "cache_control" ? undefined : inner));
}

/** The compaction request replays exactly the first messages the live request sent. */
function expectPrefix(compaction: MessagesRequest, live: MessagesRequest): void {
	expect(compaction.messages.length).toBeGreaterThan(0);
	expect(withoutCacheControl(compaction.messages)).toEqual(
		withoutCacheControl(live.messages.slice(0, compaction.messages.length)),
	);
}

const ENV = {
	// A provider proxy moves first-party requests off the Cowork transport onto `globalThis.fetch`.
	PI_PROXY_ANTHROPIC: "http://proxy.example.test:8080",
	// A message-thread turn sends only its new messages; these compare full replays.
	PI_ANTHROPIC_MESSAGE_THREADS: "0",
};

interface Ctx {
	session: AgentSession;
	tempDir: TempDir;
	/** A reminder change is what a date rollover or a cwd move produces; the cwd is the deterministic one. */
	moveCwd(): void;
	/** Ends the session and resumes its journal in a new one, as a restart does. */
	resume(): Promise<void>;
}

describe("AgentSession Anthropic native compaction", () => {
	const previous = Object.fromEntries(Object.keys(ENV).map(key => [key, Bun.env[key]]));

	beforeEach(() => {
		Object.assign(Bun.env, ENV);
		__resetProxyCache();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		__resetProxyCache();
	});

	/** Runs `drive` on a real session whose Messages API requests are recorded and answered by `respond`. */
	async function record(
		respond: (request: number, ctx: Ctx) => Response,
		drive: (ctx: Ctx) => Promise<void>,
	): Promise<MessagesRequest[]> {
		using tempDir = TempDir.createSync("@pi-anthropic-native-compaction-");
		const model = getBundledModel("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected bundled claude-opus-5-5");
		const requests: MessagesRequest[] = [];
		const ctx = { tempDir } as Ctx;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (!String(input).startsWith("https://api.anthropic.com/v1/messages")) {
					throw new Error(`Unexpected request to ${String(input)}`);
				}
				requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return respond(requests.length, ctx);
			}),
		);
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		let sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const open = () =>
			createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
				// Intent tracing is off by default outside the interactive TUI; the prefix check needs its field,
				// which omp's native surface carries (a captured harness profile serves the vendor's own schema).
				settings: Settings.isolated({
					"harness.mode": "native",
					"compaction.methodOrder": ["remote"],
					"compaction.keepRecentTokens": 1,
					"tools.intentTracing": true,
				}),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
		ctx.session = (await open()).session;
		ctx.moveCwd = () => vi.spyOn(sessionManager, "getCwd").mockReturnValue(tempDir.join("moved"));
		ctx.resume = async () => {
			await sessionManager.flush();
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			await ctx.session.dispose();
			sessionManager = await SessionManager.open(file);
			ctx.session = (await open()).session;
		};
		try {
			await drive(ctx);
		} finally {
			await ctx.session.dispose();
			authStorage.close();
		}
		return requests;
	}

	async function prompt(session: AgentSession, count: number): Promise<void> {
		for (let i = 1; i <= count; i++) await session.prompt(`question ${i}`);
	}

	it("sends the summarized prefix with the live turn's system prompt, tools and message bytes", async () => {
		// Two live turns answer; the native compaction request and its soft fallback are only captured.
		const [, live, compaction] = await record(
			request => (request <= 2 ? answer(request) : captured()),
			async ({ session }) => {
				await prompt(session, 2);
				await expect(session.compact()).rejects.toThrow("captured");
			},
		);
		// The live turn carries the injected intent field and the first-turn date/cwd reminder; so must compaction.
		expect(JSON.stringify(live.tools)).toContain('"i"');
		expect(JSON.stringify(live.messages[0])).toContain("<system-reminder>");
		expect(compaction.system).toEqual(live.system);
		expect(compaction.tools).toEqual(live.tools);
		expectPrefix(compaction, live);
	});

	it("keeps every summarized message when a reminder change mid tool loop inserted a control turn", async () => {
		const [, , , live, compaction] = await record(
			(request, { tempDir, moveCwd }) => {
				if (request !== 2) return request <= 4 ? answer(request) : captured();
				// The reminder changes while the tool runs: its continuation has no new user turn.
				moveCwd();
				return answer(request, tempDir.join("notes.txt"));
			},
			async ({ session, tempDir }) => {
				await Bun.write(tempDir.join("notes.txt"), "notes\n");
				await prompt(session, 3);
				await expect(session.compact()).rejects.toThrow("captured");
			},
		);
		// The cut keeps only the last answer: the request is exactly the third turn's, the inserted control included.
		expect(JSON.stringify(compaction.messages)).not.toContain("answer 4");
		expect(withoutCacheControl(compaction.messages)).toEqual(withoutCacheControl(live.messages));
	});

	it("replays a later compaction's prefix as sent, without disturbing the live reminder state", async () => {
		// The second compaction (native request, then its soft fallback) is only captured.
		let capturing = false;
		const requests = await record(
			request => (request === 3 ? compactionAnswer() : capturing ? captured() : answer(request)),
			async ({ session, moveCwd }) => {
				await prompt(session, 2);
				await session.compact();
				await session.prompt("third question");
				moveCwd();
				await session.prompt("fourth question");
				capturing = true;
				await expect(session.compact()).rejects.toThrow("captured");
				capturing = false;
				await session.prompt("fifth question");
			},
		);
		const [live, compaction, next] = [requests[4]!, requests[5]!, requests.at(-1)!];
		// The user's words the first compaction kept stand where it stands, and the next compaction request sends them
		// there too: the prefix the kept tail's thinking was signed against.
		expect(JSON.stringify(compaction.messages).split("<user-words>")).toHaveLength(2);
		expectPrefix(compaction, live);
		// The next live turn still sends every earlier message unchanged.
		expect(withoutCacheControl(next.messages.slice(0, live.messages.length))).toEqual(
			withoutCacheControl(live.messages),
		);
	});

	it("keeps the signed answer right after the first block through a second compaction, a new turn and a resume", async () => {
		const requests = await record(
			request =>
				request === 3
					? compactionAnswer()
					: request === 5
						? compactionAnswer("second summary", "sig-compact-2")
						: answer(request),
			async ctx => {
				await prompt(ctx.session, 2);
				await ctx.session.compact();
				// The answer that follows the first block is the one the second compaction keeps.
				await ctx.session.prompt("third question");
				await ctx.session.compact();
				await ctx.session.prompt("fifth question");
				await ctx.resume();
				await ctx.session.prompt("sixth question");
			},
		);
		const [beforeSecond, second, afterSecond, resumed] = [requests[3]!, requests[4]!, requests[5]!, requests[6]!];
		const text = (request: MessagesRequest) => JSON.stringify(request.messages);
		// The second compaction request is the live prefix, the first block at its place, up to the answer it keeps.
		expectPrefix(second, beforeSecond);
		expect(text(second).split("<user-words>")).toHaveLength(2);
		expect(text(second)).toContain("third question");
		expect(text(second)).not.toContain("answer 4");
		// After it: the new block alone, and the kept answer with its signed thinking right behind the second summary.
		const head = JSON.stringify(afterSecond.messages[0]);
		expect(head).toContain("sig-compact-2");
		expect(head).toContain("sig-4");
		expect(text(afterSecond).split("<user-words>")).toHaveLength(2);
		expect(text(afterSecond)).toContain("third question");
		// A resumed session sends the same history.
		expect(withoutCacheControl(resumed.messages.slice(0, afterSecond.messages.length))).toEqual(
			withoutCacheControl(afterSecond.messages),
		);
	});
});
