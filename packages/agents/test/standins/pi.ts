/**
 * A stand-in for `pi --mode rpc`, for tests. Conversations are kept in `.pi-sessions` of the working folder, so
 * another process there resumes them with `--session <id>`. Each prompt's first word picks what the run does:
 * `work` (thinking, text, a command whose output grows, an edit with its patch, usage), `ask` (an extension's
 * dialog), `wait` (holds until a steer or an abort), `fail` (a provider error), anything else (one line of text).
 */
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) {
	process.stdout.write("0.85.1\n");
	process.exit(0);
}
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dir = path.join(process.cwd(), ".pi-sessions");

interface Saved {
	id: string;
	users: { entryId: string; text: string }[];
	model: { provider: string; id: string };
	thinking: string;
}

const save = (saved: Saved) => {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${saved.id}.json`), JSON.stringify(saved));
};
const load = (id: string): Saved => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"));

const resumed = flag("--session");
if (resumed && !fs.existsSync(path.join(dir, `${resumed}.json`))) {
	process.stderr.write(`No session found matching '${resumed}'\n`);
	process.exit(1);
}
let session: Saved = resumed
	? load(resumed)
	: { id: crypto.randomUUID(), users: [], model: { provider: "standin", id: "model-a" }, thinking: "medium" };
save(session);

const write = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const respond = (id: string | undefined, command: string, data?: unknown) =>
	write({ id, type: "response", command, success: true, ...(data !== undefined && { data }) });

/** The run now: steers it was given, and whether it was aborted. */
let run: { steers: string[]; aborted: boolean; wake?: () => void } | undefined;
const uiAnswers = new Map<string, (value: Record<string, unknown>) => void>();

function addUser(text: string) {
	session.users.push({ entryId: crypto.randomUUID().slice(0, 8), text });
	save(session);
	write({ type: "message_start", message: { role: "user", content: text } });
	write({ type: "message_end", message: { role: "user", content: text } });
}

function say(text: string, stopReason = "stop", errorMessage?: string) {
	write({ type: "message_start", message: { role: "assistant", content: [] } });
	write({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
	for (const piece of text.match(/.{1,5}/gs) ?? []) {
		write({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: piece } });
	}
	write({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason,
			...(errorMessage && { errorMessage }),
			usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, totalTokens: 170, cost: { total: 0.002 } },
		},
	});
}

async function next(): Promise<string | undefined> {
	const current = run;
	if (!current) return undefined;
	while (!current.aborted && current.steers.length === 0) {
		const { promise, resolve } = Promise.withResolvers<void>();
		current.wake = resolve;
		await promise;
	}
	return current.aborted ? undefined : current.steers.shift();
}

async function runPrompt(text: string) {
	run = { steers: [], aborted: false };
	write({ type: "agent_start" });
	addUser(text);
	const word = text.trim().split(/\s+/)[0];
	switch (word) {
		case "work": {
			write({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Hmm." },
			});
			say(`Working on ${session.model.provider}/${session.model.id} at ${session.thinking}.`, "toolUse");
			write({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
			write({
				type: "tool_execution_update",
				toolCallId: "t1",
				toolName: "bash",
				partialResult: { content: [{ type: "text", text: "a.txt\n" }] },
			});
			write({
				type: "tool_execution_end",
				toolCallId: "t1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "a.txt\nb.txt\n" }] },
				isError: false,
			});
			const file = path.join(process.cwd(), "a.txt");
			write({
				type: "tool_execution_start",
				toolCallId: "t2",
				toolName: "edit",
				args: { path: file, edits: [{ oldText: "one", newText: "two" }] },
			});
			write({
				type: "tool_execution_end",
				toolCallId: "t2",
				toolName: "edit",
				result: {
					content: [{ type: "text", text: "Edited a.txt" }],
					details: { diff: "-1 one\n+1 two", patch: `--- ${file}\n+++ ${file}\n@@ -1 +1 @@\n-one\n+two\n` },
				},
				isError: false,
			});
			say("Done.");
			break;
		}
		case "ask": {
			const id = crypto.randomUUID();
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			uiAnswers.set(id, resolve);
			write({ type: "extension_ui_request", id, method: "select", title: "Pick a color", options: ["Red", "Blue"] });
			const answer = await promise;
			say(`You chose ${typeof answer.value === "string" ? answer.value : "nothing"}.`);
			break;
		}
		case "wait": {
			say("Waiting.");
			const steer = await next();
			if (steer === undefined) {
				say("", "aborted");
				break;
			}
			addUser(steer);
			say(`Heard: ${steer}`);
			break;
		}
		case "fail":
			say("", "error", "429 Too Many Requests");
			break;
		default:
			say(`Echo: ${text}`);
	}
	write({ type: "agent_end", messages: [] });
	run = undefined;
	write({ type: "agent_settled" });
}

let buffered = "";
process.stdin.on("data", chunk => {
	buffered += chunk.toString();
	let newline = buffered.indexOf("\n");
	while (newline >= 0) {
		const line = buffered.slice(0, newline);
		buffered = buffered.slice(newline + 1);
		newline = buffered.indexOf("\n");
		if (!line.trim()) continue;
		const command = JSON.parse(line);
		const id: string | undefined = command.id;
		switch (command.type) {
			case "extension_ui_response":
				uiAnswers.get(command.id)?.(command);
				uiAnswers.delete(command.id);
				break;
			case "get_state":
				respond(id, command.type, {
					sessionId: session.id,
					model: session.model,
					thinkingLevel: session.thinking,
					isStreaming: run !== undefined,
				});
				break;
			case "set_model":
				session.model = { provider: command.provider, id: command.modelId };
				save(session);
				respond(id, command.type, session.model);
				break;
			case "set_thinking_level":
				session.thinking = command.level;
				save(session);
				respond(id, command.type);
				break;
			case "get_available_models":
				respond(id, command.type, {
					models: [
						{ provider: "standin", id: "model-a", name: "Model A", reasoning: true, input: ["text", "image"] },
						{ provider: "standin", id: "model-b", name: "Model B", reasoning: false, input: ["text"] },
					],
				});
				break;
			case "get_available_thinking_levels":
				respond(id, command.type, { levels: ["off", "low", "medium", "high", "xhigh"] });
				break;
			case "get_commands":
				respond(id, command.type, { commands: [{ name: "skill:review", description: "Review", source: "skill" }] });
				break;
			case "get_fork_messages":
				respond(id, command.type, { messages: session.users });
				break;
			case "get_session_stats":
				respond(id, command.type, { contextUsage: { tokens: 4200, contextWindow: 128000, percent: 3 } });
				break;
			case "prompt":
				respond(id, command.type);
				void runPrompt(command.message);
				break;
			case "steer":
				respond(id, command.type);
				run?.steers.push(command.message);
				run?.wake?.();
				break;
			case "clear_queue": {
				const steering = run?.steers.splice(0) ?? [];
				respond(id, command.type, { steering, followUp: [] });
				break;
			}
			case "abort":
				if (run) {
					run.aborted = true;
					run.wake?.();
				}
				respond(id, command.type);
				break;
			case "compact":
				write({ type: "compaction_start", reason: "manual" });
				write({ type: "compaction_end", reason: "manual", result: { summary: "short" }, aborted: false });
				respond(id, command.type, { summary: "short" });
				break;
			case "fork":
			case "clone": {
				const at = command.type === "fork" ? session.users.findIndex(user => user.entryId === command.entryId) : -1;
				session = {
					...session,
					id: crypto.randomUUID(),
					users: at >= 0 ? session.users.slice(0, at) : session.users,
				};
				save(session);
				respond(id, command.type, { cancelled: false });
				break;
			}
			default:
				write({
					id,
					type: "response",
					command: command.type,
					success: false,
					error: `Unknown command: ${command.type}`,
				});
		}
	}
});
process.stdin.on("end", () => process.exit(0));
