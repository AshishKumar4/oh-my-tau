/**
 * A stand-in for `agy acp --gemini-dir <home>` speaking ACP, for tests. Conversations are kept in the home, so
 * another process on the same home loads them. Each prompt's first word picks what the turn does: `work` (thinking,
 * text, a command asked for, an edit with its diff, the plan, usage), `ask` (a form), `wait` (holds until cancelled or
 * steered), `limit` (agy's quota line), `signout`, `die` (ends before it tells anything), `refuse` (answers the prompt
 * with an error, keeping the message with `--keeps-refused`), `key` (tells the key it runs on), `hush` (ends the turn
 * saying nothing), anything else (one line of text). As it loads a conversation it tells each message again, a
 * picture or text a chunk, each with its message's id but with `--no-message-ids`, and with `--between` something
 * else after each picture.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	AgentSideConnection,
	ndJsonStream,
	type PromptResponse,
	RequestError,
	type SessionConfigOption,
	type SessionUpdate,
} from "@oh-my-pi/pi-utils/acp";

const args = process.argv.slice(2);
const home = args[args.indexOf("--gemini-dir") + 1] ?? ".";
const sessionsDir = path.join(home, "sessions");

interface Saved {
	said: { role: "user" | "agent"; text: string; images?: number }[];
	config: SessionConfigOption[];
}

const freshConfig = (): SessionConfigOption[] => [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: "gemini-standin-pro",
		options: [
			{ value: "gemini-standin-pro", name: "Pro" },
			{ value: "gemini-standin-flash", name: "Flash" },
		],
	},
	{
		id: "thought_level",
		name: "Thinking",
		category: "thought_level",
		type: "select",
		currentValue: "medium",
		options: [
			{ value: "low", name: "Low" },
			{ value: "medium", name: "Medium" },
			{ value: "high", name: "High" },
		],
	},
];
const modes = {
	currentModeId: "default",
	availableModes: [
		{ id: "default", name: "Default" },
		{ id: "plan", name: "Plan" },
	],
};

const load = (id: string): Saved => JSON.parse(fs.readFileSync(path.join(sessionsDir, `${id}.json`), "utf8"));
const save = (id: string, saved: Saved) => {
	fs.mkdirSync(sessionsDir, { recursive: true });
	fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify(saved));
};
const current = (saved: Saved, id: string) => {
	const option = saved.config.find(candidate => candidate.id === id);
	return option?.type === "select" ? option.currentValue : "";
};

/** The prompt that runs the turn now; a new prompt in a turn replaces it, as agy takes a steer. */
let running: Running | undefined;

/** A turn: what it was told since it began, and whom it answers. */
class Running {
	readonly steered: string[] = [];
	cancelled = false;
	#wake: (() => void) | undefined;
	constructor(public end: (response: PromptResponse) => void) {}
	tell(steer: string | undefined) {
		if (steer === undefined) this.cancelled = true;
		else this.steered.push(steer);
		this.#wake?.();
	}
	/** Waits for a steer or a cancel, one that came already included. */
	async next(): Promise<string | undefined> {
		while (!this.cancelled && this.steered.length === 0) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#wake = resolve;
			await promise;
		}
		return this.cancelled ? undefined : this.steered.shift();
	}
}
let asking = 0;

const input = new WritableStream<Uint8Array>({
	write(chunk) {
		process.stdout.write(chunk);
	},
});

new AgentSideConnection(
	connection => {
		const tell = (sessionId: string, update: SessionUpdate) => connection.sessionUpdate({ sessionId, update });
		const say = async (sessionId: string, saved: Saved, text: string) => {
			saved.said.push({ role: "agent", text });
			await tell(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
		};
		return {
			initialize: () => ({
				protocolVersion: 1,
				agentCapabilities: {
					// `--no-load`: an ACP agent that loads no conversation again.
					loadSession: !args.includes("--no-load"),
					promptCapabilities: { image: true },
					sessionCapabilities: { fork: {} },
				},
			}),
			newSession: () => {
				const sessionId = crypto.randomUUID();
				save(sessionId, { said: [], config: freshConfig() });
				return { sessionId, configOptions: freshConfig(), modes };
			},
			loadSession: async ({ sessionId }) => {
				if (!fs.existsSync(path.join(sessionsDir, `${sessionId}.json`))) {
					throw RequestError.resourceNotFound(sessionId);
				}
				const saved = load(sessionId);
				for (const [index, said] of saved.said.entries()) {
					const sessionUpdate = said.role === "user" ? "user_message_chunk" : "agent_message_chunk";
					const id = args.includes("--no-message-ids") ? {} : { messageId: `m${index}` };
					for (let image = 0; image < (said.images ?? 0); image++) {
						await tell(sessionId, {
							sessionUpdate,
							content: { type: "image", data: "aGk=", mimeType: "image/png" },
							...id,
						});
						// `--between`: something of the turn's own between a message's chunks, as an agent may tell.
						if (args.includes("--between")) await tell(sessionId, { sessionUpdate: "plan", entries: [] });
					}
					await tell(sessionId, { sessionUpdate, content: { type: "text", text: said.text }, ...id });
				}
				// What it tells of the session itself comes while it loads, too.
				await tell(sessionId, {
					sessionUpdate: "available_commands_update",
					availableCommands: [{ name: "review", description: "Review the changes", input: null }],
				});
				await tell(sessionId, { sessionUpdate: "session_info_update", title: "A stand-in's conversation" });
				return { configOptions: saved.config, modes };
			},
			unstable_forkSession: ({ sessionId }) => {
				const copy = crypto.randomUUID();
				save(copy, load(sessionId));
				return { sessionId: copy, configOptions: load(sessionId).config, modes };
			},
			setSessionConfigOption: ({ sessionId, configId, value }) => {
				const saved = load(sessionId);
				saved.config = saved.config.map(option =>
					option.id === configId && option.type === "select" && typeof value === "string"
						? { ...option, currentValue: value }
						: option,
				);
				save(sessionId, saved);
				return { configOptions: saved.config };
			},
			setSessionMode: () => ({}),
			cancel: () => running?.tell(undefined),
			prompt: async ({ sessionId, prompt }): Promise<PromptResponse> => {
				const text = prompt.map(block => (block.type === "text" ? block.text : "")).join("");
				if (running) {
					if (asking > 0) {
						throw RequestError.internalError(
							undefined,
							"Can't add this prompt to the session: the running prompt is waiting for a permission or question answer",
						);
					}
					const { promise, resolve } = Promise.withResolvers<PromptResponse>();
					const replaced = running.end;
					running.end = resolve;
					running.tell(text);
					replaced({ stopReason: "end_turn" });
					return promise;
				}
				if (text.trim() === "signout") throw new RequestError(-32000, "Not logged in: run agy to sign in");
				if (text.trim() === "die") process.exit(1);
				const saved = load(sessionId);
				const images = prompt.filter(block => block.type === "image").length;
				if (text.trim() === "refuse") {
					// As OpenCode at its free limit: the message is kept (with `--keeps-refused`), the prompt answered no.
					if (args.includes("--keeps-refused")) {
						saved.said.push({ role: "user", text });
						save(sessionId, saved);
					}
					throw RequestError.internalError({ errorName: "provider.free-limit" }, "Free usage limit reached.");
				}
				saved.said.push({ role: "user", text, ...(images > 0 && { images }) });
				const { promise, resolve } = Promise.withResolvers<PromptResponse>();
				const turn = new Running(resolve);
				running = turn;
				// The prompt that answers is the last one the turn took.
				const finish = (response: PromptResponse) => {
					save(sessionId, saved);
					const last = running;
					running = undefined;
					last?.end(response);
				};
				void (async () => {
					const word = text.trim().split(/\s+/)[0];
					switch (word) {
						case "work": {
							await tell(sessionId, {
								sessionUpdate: "agent_thought_chunk",
								content: { type: "text", text: "Looking around." },
							});
							await say(
								sessionId,
								saved,
								`Working on ${current(saved, "model")} at ${current(saved, "thought_level")}.`,
							);
							await tell(sessionId, {
								sessionUpdate: "tool_call",
								toolCallId: "call-1",
								title: "ls",
								name: "run_command",
								kind: "execute",
								status: "pending",
								rawInput: { CommandLine: "ls" },
							});
							asking++;
							const answer = await connection.requestPermission({
								sessionId,
								toolCall: { toolCallId: "call-1", title: "ls", kind: "execute" },
								options: [
									{ optionId: "yes", name: "Allow", kind: "allow_once" },
									{ optionId: "no", name: "Deny", kind: "reject_once" },
								],
							});
							asking--;
							const allowed = answer.outcome.outcome === "selected" && answer.outcome.optionId === "yes";
							await tell(sessionId, {
								sessionUpdate: "tool_call_update",
								toolCallId: "call-1",
								status: "in_progress",
								content: [{ type: "content", content: { type: "text", text: allowed ? "a.txt\n" : "" } }],
							});
							await tell(sessionId, {
								sessionUpdate: "tool_call_update",
								toolCallId: "call-1",
								status: allowed ? "completed" : "failed",
								content: [
									{ type: "content", content: { type: "text", text: allowed ? "a.txt\nb.txt\n" : "denied" } },
								],
							});
							const file = path.join(process.cwd(), "a.txt");
							await tell(sessionId, {
								sessionUpdate: "tool_call",
								toolCallId: "call-2",
								title: file,
								name: "write_file",
								kind: "edit",
								status: "completed",
								rawInput: { Path: file, Content: "two\n" },
								locations: [{ path: file }],
								content: [{ type: "diff", path: file, oldText: "one\n", newText: "two\n" }],
							});
							await tell(sessionId, {
								sessionUpdate: "plan",
								entries: [
									{ content: "List files", priority: "high", status: "completed" },
									{ content: "Edit a.txt", priority: "medium", status: "in_progress" },
								],
							});
							await tell(sessionId, {
								sessionUpdate: "usage_update",
								used: 1200,
								size: 200000,
								cost: { amount: 0.01, currency: "USD" },
							});
							await say(sessionId, saved, "Done.");
							finish({
								stopReason: "end_turn",
								usage: { totalTokens: 160, inputTokens: 120, outputTokens: 40, cachedReadTokens: 1000 },
							});
							return;
						}
						case "picture": {
							// A picture a call read, and one it says in its message.
							const picture = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
							await tell(sessionId, {
								sessionUpdate: "tool_call",
								toolCallId: "call-3",
								title: "picture.png",
								kind: "read",
								status: "completed",
								content: [{ type: "content", content: picture }],
							});
							await tell(sessionId, { sessionUpdate: "agent_message_chunk", content: picture });
							await say(sessionId, saved, "Two pictures.");
							finish({ stopReason: "end_turn" });
							return;
						}
						case "ask": {
							asking++;
							const answer = await connection.unstable_createElicitation({
								mode: "form",
								sessionId,
								message: "A question",
								requestedSchema: {
									type: "object",
									properties: {
										color: {
											type: "string",
											title: "Color",
											description: "Which color?",
											enum: ["Red", "Blue"],
										},
									},
								},
							});
							asking--;
							const color = answer.action === "accept" ? String(answer.content?.color) : "(none)";
							await say(sessionId, saved, `You chose ${color}.`);
							finish({ stopReason: "end_turn" });
							return;
						}
						case "wait": {
							await say(sessionId, saved, "Waiting.");
							const outcome = await turn.next();
							if (outcome === undefined) {
								finish({ stopReason: "cancelled" });
								return;
							}
							saved.said.push({ role: "user", text: outcome });
							await say(sessionId, saved, `Heard: ${outcome}`);
							finish({ stopReason: "end_turn" });
							return;
						}
						case "key": {
							// The key it runs on, as OpenCode and Gemini CLI take one, and the sign-in Gemini's settings choose.
							const key = process.env.OPENCODE_API_KEY ?? process.env.GEMINI_API_KEY ?? "own";
							const file = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
							const chosen = file
								? JSON.parse(fs.readFileSync(file, "utf8")).security?.auth?.selectedType
								: undefined;
							await say(sessionId, saved, `Key: ${key}${chosen ? `, ${chosen}` : ""}`);
							finish({ stopReason: "end_turn" });
							return;
						}
						case "hush":
							finish({ stopReason: "end_turn" });
							return;
						case "limit":
							await say(sessionId, saved, "⚠ Individual quota reached. Resets in 1h0m0s.");
							finish({ stopReason: "end_turn" });
							return;
						default:
							await say(sessionId, saved, `Echo: ${text}`);
							finish({ stopReason: "end_turn" });
					}
				})();
				return promise;
			},
		};
	},
	ndJsonStream(input, Bun.stdin.stream()),
);
