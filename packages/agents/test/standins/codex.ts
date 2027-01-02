/**
 * A stand-in for `codex app-server`, for tests: it keeps no model, and each prompt's first word picks what the turn
 * does. Its threads are kept in `$CODEX_HOME/standin-threads.json`, so a thread goes on across starts; every message
 * it reads is appended to `$CODEX_HOME/standin.log`.
 *
 * Prompts: `run` (a command, asked for first unless the thread never asks), `edit` (a file change), `plan` (a plan),
 * `ask` (a question for the user), `wait` (holds until a steer or an interrupt), `limit` (the account's limit),
 * `helper` (one of Codex's own agents), `flaky` (two retries before it answers), `fast` (the turn ends before its start is answered), anything else (one line of
 * text). Otherwise a start is answered before the turn's first notification. `codex --version` tells its version.
 * `skills` tells its skills changed. While `$CODEX_HOME/standin-resume-fails` is there, it cannot read a thread it has. `crash` prints its key outside any
 * frame and on stderr, and exits.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";

if (process.argv.includes("--version")) {
	process.stdout.write("codex-cli 0.177.1\n");
	process.exit(0);
}

type Json = Record<string, unknown>;
type HeldItem = {
	type: "userMessage";
	id: string;
	clientId: string | null;
	content: { type: "text"; text: string; text_elements: [] }[];
};
/** A thread as Codex saves it: each turn with every item it completed, and how it ended. */
interface Thread {
	turns: { id: string; status?: string; items: Json[] }[];
	approvalPolicy: string;
}

const words = (input: unknown): string =>
	Array.isArray(input)
		? input.flatMap(part => (part && typeof part === "object" && "text" in part ? [String(part.text)] : [])).join(" ")
		: "";

const home = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "/", ".codex");
const store = path.join(home, "standin-threads.json");
const threads = new Map<string, Thread>(
	fs.existsSync(store) ? Object.entries(readThreads(fs.readFileSync(store, "utf8"))) : [],
);
function readThreads(text: string): Record<string, Thread> {
	const value: unknown = JSON.parse(text);
	const threads: Record<string, Thread> = {};
	if (!isRecord(value)) return threads;
	for (const [id, thread] of Object.entries(value)) {
		if (!isRecord(thread) || !Array.isArray(thread.turns)) continue;
		threads[id] = {
			approvalPolicy: String(thread.approvalPolicy ?? "on-request"),
			turns: thread.turns.filter(isRecord).map(turn => ({
				id: String(turn.id),
				...(typeof turn.status === "string" && { status: turn.status }),
				items: (Array.isArray(turn.items) ? turn.items : []).filter(isRecord),
			})),
		};
	}
	return threads;
}
const save = () => {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(store, JSON.stringify(Object.fromEntries(threads)));
};
const record = (value: unknown) => {
	fs.mkdirSync(home, { recursive: true });
	fs.appendFileSync(path.join(home, "standin.log"), `${JSON.stringify(value)}\n`);
};

// Which variables it was started with, by name: the test reads whose sign-ins reached it.
record({ environment: Object.keys(process.env).sort() });

const write = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const notify = (method: string, params: object) => write({ method, params });
let nextRequest = 0;
const waiting = new Map<number, (result: Json) => void>();
function ask(method: string, params: object): Promise<Json> {
	const id = ++nextRequest;
	write({ id, method, params });
	const { promise, resolve } = Promise.withResolvers<Json>();
	waiting.set(id, resolve);
	return promise;
}

let active: { thread: string; turn: string; steered: (input: HeldItem) => void; stop: () => void } | undefined;
let total = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };

function userItem(input: unknown, clientId: unknown): HeldItem {
	return {
		type: "userMessage",
		id: `item-${crypto.randomUUID().slice(0, 8)}`,
		clientId: typeof clientId === "string" ? clientId : null,
		content: [{ type: "text", text: words(input), text_elements: [] }],
	};
}

function item(thread: string, turn: string, value: Json, completed = true) {
	notify("item/started", { threadId: thread, turnId: turn, item: value, startedAtMs: Date.now() });
	if (!completed) return;
	notify("item/completed", { threadId: thread, turnId: turn, item: value, completedAtMs: Date.now() });
	// The user's inputs are saved as they come.
	if (value.type !== "userMessage") keep(thread, turn, value);
}

/** Saves a completed item in its turn, as Codex keeps a thread. */
function keep(thread: string, turn: string, value: Json) {
	const saved = threads.get(thread)?.turns.find(candidate => candidate.id === turn);
	if (!saved) return;
	saved.items.push(value);
	save();
}

function say(thread: string, turn: string, text: string) {
	const id = `msg-${crypto.randomUUID().slice(0, 8)}`;
	notify("item/started", { threadId: thread, turnId: turn, item: { type: "agentMessage", id, text: "" } });
	for (const piece of text.match(/.{1,5}/gs) ?? [])
		notify("item/agentMessage/delta", { threadId: thread, turnId: turn, itemId: id, delta: piece });
	notify("item/completed", { threadId: thread, turnId: turn, item: { type: "agentMessage", id, text } });
	keep(thread, turn, { type: "agentMessage", id, text });
}

function spend(thread: string, turn: string) {
	const last = {
		totalTokens: 1200,
		inputTokens: 1000,
		cachedInputTokens: 400,
		outputTokens: 200,
		reasoningOutputTokens: 50,
	};
	total = {
		totalTokens: total.totalTokens + last.totalTokens,
		inputTokens: total.inputTokens + last.inputTokens,
		cachedInputTokens: total.cachedInputTokens + last.cachedInputTokens,
		outputTokens: total.outputTokens + last.outputTokens,
		reasoningOutputTokens: total.reasoningOutputTokens + last.reasoningOutputTokens,
	};
	notify("thread/tokenUsage/updated", {
		threadId: thread,
		turnId: turn,
		tokenUsage: { total, last, modelContextWindow: 272000 },
	});
}

function end(thread: string, turn: string, status: string, error: Json | null = null) {
	active = undefined;
	const saved = threads.get(thread)?.turns.find(candidate => candidate.id === turn);
	if (saved) {
		saved.status = status;
		save();
	}
	notify("turn/completed", { threadId: thread, turn: { id: turn, status, error, items: [] } });
}

async function play(thread: string, turn: string, text: string) {
	const [first, ...rest] = text.trim().split(/\s+/);
	const never = threads.get(thread)?.approvalPolicy === "never";
	switch (first) {
		case "skills":
			notify("skills/changed", {});
			say(thread, turn, "Skills changed.");
			return end(thread, turn, "completed");
		case "crash":
			// It prints its own key where nobody reads it as a frame, and dies.
			process.stdout.write(`not a frame: ${process.env.CODEX_API_KEY}\n`);
			process.stderr.write(`fatal: ${process.env.CODEX_API_KEY}\n`);
			process.exit(3);
			break;
		case "run": {
			const command = rest.join(" ") || "ls";
			const id = `cmd-${crypto.randomUUID().slice(0, 8)}`;
			const running = {
				type: "commandExecution",
				id,
				command,
				cwd: process.cwd(),
				status: "inProgress",
				commandActions: [],
			};
			item(thread, turn, running, false);
			if (!never) {
				const answer = await ask("item/commandExecution/requestApproval", {
					threadId: thread,
					turnId: turn,
					itemId: id,
					command,
					reason: "It lists the files",
				});
				if (answer.decision === "decline" || answer.decision === "cancel") {
					item(thread, turn, { ...running, status: "declined" });
					return end(thread, turn, "completed");
				}
			}
			notify("item/commandExecution/outputDelta", { threadId: thread, turnId: turn, itemId: id, delta: "a.txt\n" });
			notify("item/commandExecution/outputDelta", { threadId: thread, turnId: turn, itemId: id, delta: "b.txt\n" });
			const ran = { ...running, status: "completed", aggregatedOutput: "a.txt\nb.txt\n", exitCode: 0 };
			notify("item/completed", { threadId: thread, turnId: turn, item: ran });
			keep(thread, turn, ran);
			say(thread, turn, "Two files.");
			spend(thread, turn);
			return end(thread, turn, "completed");
		}
		case "mcp": {
			// A tool of an MCP server whose name has an underscore of its own.
			item(thread, turn, {
				type: "mcpToolCall",
				id: `mcp-${crypto.randomUUID().slice(0, 8)}`,
				server: "team_docs",
				tool: "lookup",
				arguments: { query: rest.join(" ") },
				status: "completed",
				result: { content: [{ type: "text", text: "Found it." }] },
			});
			say(thread, turn, "Looked it up.");
			return end(thread, turn, "completed");
		}
		case "picture": {
			// A picture it looked at, and one it made, told in base64 and saved.
			const seen = path.join(process.cwd(), "seen.png");
			fs.writeFileSync(seen, Buffer.from("aGk=", "base64"));
			item(thread, turn, { type: "imageView", id: `view-${crypto.randomUUID().slice(0, 8)}`, path: seen });
			item(thread, turn, {
				type: "imageGeneration",
				id: `image-${crypto.randomUUID().slice(0, 8)}`,
				status: "completed",
				revisedPrompt: "A red fox",
				result: "Zm94",
				savedPath: path.join(process.cwd(), "fox.png"),
			});
			say(thread, turn, "Two pictures.");
			return end(thread, turn, "completed");
		}
		case "edit": {
			// Codex names files by their full paths; a new file comes as its whole text.
			const file = path.join(process.cwd(), rest[0] ?? "a.txt");
			const changes = [
				{ path: file, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-old\n+new\n" },
				{ path: path.join(process.cwd(), "new.txt"), kind: { type: "add" }, diff: "hello\n" },
			];
			item(thread, turn, {
				type: "fileChange",
				id: `patch-${crypto.randomUUID().slice(0, 8)}`,
				changes,
				status: "completed",
			});
			say(thread, turn, "Edited.");
			return end(thread, turn, "completed");
		}
		case "plan":
			notify("turn/plan/updated", {
				threadId: thread,
				turnId: turn,
				explanation: null,
				plan: [
					{ step: "Read the code", status: "completed" },
					{ step: "Fix the bug", status: "inProgress" },
					{ step: "Run the tests", status: "pending" },
				],
			});
			say(thread, turn, "Planned.");
			return end(thread, turn, "completed");
		case "ask": {
			const answer = await ask("item/tool/requestUserInput", {
				threadId: thread,
				turnId: turn,
				itemId: "ask-1",
				isBlocking: true,
				autoResolutionMs: null,
				questions: [
					{
						id: "color",
						header: "Color",
						question: "Which color?",
						isOther: false,
						isSecret: false,
						options: [
							{ label: "Blue", description: "Calm" },
							{ label: "Red", description: "Loud" },
						],
					},
				],
			});
			const color =
				isRecord(answer.answers) && isRecord(answer.answers.color) ? answer.answers.color.answers : undefined;
			say(thread, turn, `You chose ${Array.isArray(color) ? color.join(", ") : "nothing"}.`);
			return end(thread, turn, "completed");
		}
		case "flaky":
			for (const attempt of [1, 2]) {
				notify("error", {
					threadId: thread,
					turnId: turn,
					willRetry: true,
					error: { message: `Reconnecting... ${attempt}/5`, codexErrorInfo: null, additionalDetails: null },
				});
				// Codex waits between its tries, as the real one backs off.
				await Bun.sleep(300);
			}
			say(thread, turn, "Back again.");
			return end(thread, turn, "completed");
		case "limit":
			notify("account/rateLimits/updated", {
				rateLimits: {
					limitId: "codex",
					primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2_000_000_000 },
					secondary: null,
				},
			});
			return end(thread, turn, "failed", {
				message: "You've hit your usage limit.",
				codexErrorInfo: "usageLimitExceeded",
				additionalDetails: null,
			});
		case "helper": {
			const helper = `thread-${crypto.randomUUID().slice(0, 8)}`;
			const call = {
				type: "collabAgentToolCall",
				id: "collab-1",
				tool: "spawnAgent",
				status: "inProgress",
				senderThreadId: thread,
				receiverThreadIds: [helper],
				prompt: "Look at the tests",
				model: "gpt-5.5-mini",
				reasoningEffort: null,
				agentsStates: {},
			};
			item(thread, turn, call, false);
			item(helper, "helper-turn", {
				type: "commandExecution",
				id: "helper-cmd",
				command: "bun test",
				cwd: process.cwd(),
				status: "completed",
				aggregatedOutput: "ok",
				exitCode: 0,
				commandActions: [],
			});
			notify("item/completed", {
				threadId: thread,
				turnId: turn,
				item: {
					...call,
					status: "completed",
					agentsStates: { [helper]: { status: "completed", message: "All pass" } },
				},
			});
			say(thread, turn, "The helper is done.");
			return end(thread, turn, "completed");
		}
		case "wait": {
			const { promise, resolve } = Promise.withResolvers<"stopped" | HeldItem>();
			active = { thread, turn, steered: input => resolve(input), stop: () => resolve("stopped") };
			say(thread, turn, "Waiting.");
			const next = await promise;
			if (next === "stopped") return end(thread, turn, "interrupted");
			item(thread, turn, next);
			say(thread, turn, `Steered: ${next.content[0]?.text ?? ""}`);
			return end(thread, turn, "completed");
		}
		default:
			notify("item/reasoning/summaryTextDelta", {
				threadId: thread,
				turnId: turn,
				itemId: "r1",
				delta: "Thinking it over.",
				summaryIndex: 0,
			});
			say(thread, turn, `Done: ${text}`);
			spend(thread, turn);
			return end(thread, turn, "completed");
	}
}

async function answer(id: number, method: string, params: Json): Promise<Json> {
	switch (method) {
		case "initialize":
			return { userAgent: "codex_cli_rs/0.177.1 (standin)" };
		case "thread/start": {
			const id = `thread-${crypto.randomUUID().slice(0, 8)}`;
			threads.set(id, { turns: [], approvalPolicy: String(params.approvalPolicy ?? "on-request") });
			save();
			notify("thread/started", { thread: { id } });
			return { thread: { id, turns: [] }, model: params.model ?? "gpt-5.5", reasoningEffort: "medium" };
		}
		case "thread/resume": {
			const threadId = String(params.threadId);
			const thread = threads.get(threadId);
			if (thread && fs.existsSync(path.join(home, "standin-resume-fails"))) {
				// Its store is busy: it has the thread, and cannot read it now.
				throw Object.assign(new Error(`failed to read thread: busy`), { code: -32603 });
			}
			if (!thread) throw Object.assign(new Error(`no rollout found for thread id ${threadId}`), { code: -32600 });
			thread.approvalPolicy = String(params.approvalPolicy ?? thread.approvalPolicy);
			save();
			return { thread: { id: threadId }, model: params.model ?? "gpt-5.5", reasoningEffort: "medium" };
		}
		case "thread/turns/list": {
			const saved = threads.get(String(params.threadId))?.turns ?? [];
			const all = params.sortDirection === "asc" ? [...saved] : [...saved].reverse();
			const turns = all.slice(0, Number(params.limit ?? 50));
			return { data: turns, nextCursor: turns.length < all.length ? "more" : null, backwardsCursor: null };
		}
		case "thread/list": {
			const wanted = Array.isArray(params.includedThreadIds)
				? params.includedThreadIds.map(String)
				: [...threads.keys()];
			return {
				data: params.archived === true ? [] : wanted.filter(id => threads.has(id)).map(id => ({ id })),
				nextCursor: null,
			};
		}
		case "thread/fork": {
			const source = threads.get(String(params.threadId));
			const id = `thread-${crypto.randomUUID().slice(0, 8)}`;
			const through = source?.turns.findIndex(turn => turn.id === params.lastTurnId) ?? -1;
			threads.set(id, {
				turns: source ? source.turns.slice(0, through >= 0 ? through + 1 : undefined) : [],
				approvalPolicy: source?.approvalPolicy ?? "on-request",
			});
			save();
			return { thread: { id }, model: "gpt-5.5", reasoningEffort: "medium" };
		}
		case "thread/revert": {
			const thread = threads.get(String(params.threadId));
			const at = thread?.turns.findIndex(turn => turn.id === params.beforeTurnId) ?? -1;
			if (thread && at >= 0) thread.turns = thread.turns.slice(0, at);
			save();
			return { thread: { id: params.threadId }, turnsBackwardsCursor: null, itemsBackwardsCursor: null };
		}
		case "thread/unsubscribe":
			return {};
		case "thread/compact/start": {
			const threadId = String(params.threadId);
			// As Codex does for a client of its second protocol: the compaction is an item, begun and, a while later, done.
			const compaction = { type: "contextCompaction", id: "compaction-1" };
			item(threadId, "compact", compaction, false);
			setTimeout(
				() =>
					notify("item/completed", { threadId, turnId: "compact", item: compaction, completedAtMs: Date.now() }),
				300,
			);
			return {};
		}
		case "model/list":
			return {
				data: [
					{
						id: "m1",
						model: "gpt-5.5",
						displayName: "GPT-5.5",
						hidden: false,
						supportedReasoningEfforts: [
							{ reasoningEffort: "low", description: "" },
							{ reasoningEffort: "medium", description: "" },
							{ reasoningEffort: "high", description: "" },
						],
						defaultReasoningEffort: "medium",
						inputModalities: ["text", "image"],
						isDefault: true,
					},
					{
						id: "m2",
						model: "gpt-5.5-mini",
						displayName: "GPT-5.5 mini",
						hidden: false,
						supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }],
						defaultReasoningEffort: "low",
						inputModalities: ["text"],
						isDefault: false,
					},
					{
						id: "m3",
						model: "secret",
						displayName: "Secret",
						hidden: true,
						supportedReasoningEfforts: [],
						defaultReasoningEffort: "low",
						inputModalities: ["text"],
						isDefault: false,
					},
				],
				nextCursor: null,
			};
		case "skills/list":
			return {
				data: [
					{
						cwd: process.cwd(),
						skills: [
							{
								name: "release",
								description: "Cut a release",
								path: "/skills/release/SKILL.md",
								scope: "user",
								enabled: true,
								pluginId: null,
							},
						],
						errors: [],
					},
				],
			};
		case "turn/start": {
			const threadId = String(params.threadId);
			const thread = threads.get(threadId);
			if (!thread) throw new Error("no such thread");
			if (typeof params.approvalPolicy === "string") thread.approvalPolicy = params.approvalPolicy;
			// `refuse`: Codex answers that it starts no turn with it, and keeps nothing of it.
			if (words(params.input).startsWith("refuse"))
				throw Object.assign(new Error("Free usage limit reached"), { code: -32603 });
			const turn = `turn-${crypto.randomUUID().slice(0, 8)}`;
			const input = userItem(params.input, params.clientUserMessageId);
			thread.turns.push({ id: turn, items: [input] });
			save();
			const begin = () => {
				notify("turn/started", { threadId, turn: { id: turn, status: "inProgress", items: [] } });
				item(threadId, turn, input);
				void play(threadId, turn, words(params.input));
			};
			if (words(params.input).startsWith("fast")) begin();
			else setImmediate(begin);
			return { turn: { id: turn, status: "inProgress", items: [] } };
		}
		case "turn/steer": {
			const running = active;
			if (!running || running.turn !== params.expectedTurnId)
				throw Object.assign(new Error("no active turn to steer"), { code: -32600 });
			const input = userItem(params.input, params.clientUserMessageId);
			threads.get(running.thread)?.turns.at(-1)?.items.push(input);
			save();
			queueMicrotask(() => running.steered(input));
			return { turnId: running.turn };
		}
		case "turn/interrupt":
			active?.stop();
			return {};
		default:
			throw Object.assign(new Error(`unknown method ${method} (${id})`), { code: -32601 });
	}
}

for await (const line of console) {
	if (!line.trim()) continue;
	const message: unknown = JSON.parse(line);
	if (!isRecord(message)) continue;
	record(message);
	const { id, method } = message;
	if (typeof method !== "string") {
		if (typeof id === "number") waiting.get(id)?.(isRecord(message.result) ? message.result : {});
		continue;
	}
	if (typeof id !== "number") continue;
	answer(id, method, isRecord(message.params) ? message.params : {}).then(
		result => write({ id, result }),
		error => write({ id, error: { code: error.code ?? -32603, message: error.message } }),
	);
}
