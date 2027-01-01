/**
 * A stand-in for `pi --mode rpc`, for tests, and in omp's dialect (`STANDIN_DIALECT=omp`) for an omp's. Conversations
 * are kept in `.pi-sessions` of the working folder, so another process there resumes them: pi's `--session-id <id>`
 * makes one it does not have, omp's `--resume <id>` does not. Each prompt's first word picks what the run does:
 * `work` (thinking, text, a command whose output grows, an edit with its patch, a subagent in omp, usage), `ask` (an
 * extension's dialog), `wait` (holds until a steer or an abort), `fail` (a provider's limit), `signout` (pi's own
 * sign-in ran out), `refused` (the provider refused the key), `key` (tells the key it runs on, the links of its folder, and whether it has a sign-in of Claude
 * Code), `nostats` (its stats fail once), `crash` (prints a marker every way it can, then exits with 3), anything else
 * (one line of text).
 */
import * as fs from "node:fs";
import * as path from "node:path";

const omp = process.env.STANDIN_DIALECT === "omp";
const args = process.argv.slice(2);
if (args.includes("--version")) {
	process.stdout.write(omp ? "omp/19.4.5\n" : "0.85.1\n");
	process.exit(0);
}
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dir = path.join(process.cwd(), ".pi-sessions");

interface Saved {
	id: string;
	users: { entryId: string; text: string; images: number }[];
	/** Entries of branches the conversation left, which the active one does not hold. */
	abandoned: { id: string; parentId: string | null; type: string; message: object }[];
	model: { provider: string; id: string };
	thinking: string;
	/** pi's: the last entry of its session file. */
	leaf?: string;
	/** Its name: the user's, or the one omp gave it. */
	name?: string;
	/** pi's session file, once it wrote one. */
	file?: string;
}

/** Entries of a conversation with no answer yet: pi writes none of them before its first answer. */
let unwritten: string[] = [];

/** Whether pi's file of the conversation is on disk: once it had an answer. */
const written = () => session.file !== undefined && fs.existsSync(session.file);

/**
 * pi's session file, as pi keeps it: `<sessions>/--<folder>--/<time>_<id>.jsonl`, a header, then each message as it
 * ended, on its branch; written from the conversation's first answer on, with what came before it.
 */
function keep(message: Record<string, unknown>, id = crypto.randomUUID().slice(0, 8)) {
	if (omp) return;
	const entry = { type: "message", id, parentId: session.leaf ?? null, timestamp: new Date().toISOString(), message };
	session.leaf = id;
	save(session);
	if (written() && session.file) {
		fs.appendFileSync(session.file, `${JSON.stringify(entry)}\n`);
		return;
	}
	unwritten.push(JSON.stringify(entry));
	if (message.role !== "assistant") return;
	const folder = `--${process
		.cwd()
		.replace(/^[/\\]/, "")
		.replace(/[/\\:]/g, "-")}--`;
	session.file = path.join(dir, folder, `${new Date().toISOString().replace(/[:.]/g, "-")}_${session.id}.jsonl`);
	fs.mkdirSync(path.dirname(session.file), { recursive: true });
	const header = {
		type: "session",
		version: 3,
		id: session.id,
		timestamp: new Date().toISOString(),
		cwd: process.cwd(),
	};
	fs.writeFileSync(session.file, `${[JSON.stringify(header), ...unwritten].join("\n")}\n`);
	unwritten = [];
	save(session);
}

const save = (saved: Saved) => {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${saved.id}.json`), JSON.stringify(saved));
};
const load = (id: string): Saved => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"));

const resumed = flag(omp ? "--resume" : "--session-id");
const held = resumed !== undefined && fs.existsSync(path.join(dir, `${resumed}.json`));
if (omp && resumed && !held) {
	process.stderr.write(`No session found matching '${resumed}'\n`);
	process.exit(1);
}
/** pi's folder, when it is given one: its sign-ins (`auth.json`) and settings, as pi reads them. */
const agentDir = process.env.PI_CODING_AGENT_DIR;
const readJson = (name: string): Record<string, Record<string, unknown>> => {
	const file = agentDir && path.join(agentDir, name);
	return file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
};
const auth = readJson("auth.json");
const settings: Record<string, unknown> = readJson("settings.json");
/** As pi has it: its Codex models need a sign-in; a key serves the others. */
const hasAuth = (provider: string) =>
	auth[provider]?.type === "oauth" || (auth[provider]?.type === "api_key" && provider !== "openai-codex");
/** pi's default model from its settings, when it has a sign-in for it; pi's stand-in for none otherwise. */
const defaultModel = (): { provider: string; id: string } => {
	const { defaultProvider, defaultModel: id } = settings;
	if (typeof defaultProvider !== "string" || typeof id !== "string") return { provider: "standin", id: "model-a" };
	return hasAuth(defaultProvider) ? { provider: defaultProvider, id } : { provider: "unknown", id: "unknown" };
};

let session: Saved =
	resumed && held
		? load(resumed)
		: {
				id: resumed ?? crypto.randomUUID(),
				users: [],
				abandoned: [],
				model: defaultModel(),
				thinking: "medium",
			};
save(session);

const write = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
if (omp) write({ type: "ready" });

/** What the user said, as pi keeps it: words alone, or pictures first. */
const content = (text: string, images: number) =>
	images === 0
		? text
		: [
				...Array.from({ length: images }, () => ({ type: "image", data: "aGk=", mimeType: "image/png" })),
				...(text ? [{ type: "text", text }] : []),
			];

/** The active branch: each message of the user, then its reply. */
const branch = () =>
	session.users.flatMap((user, index) => [
		{
			id: user.entryId,
			parentId: index === 0 ? null : `${session.users[index - 1]?.entryId}-r`,
			type: "message",
			message: { role: "user", content: content(user.text, user.images) },
		},
		{ id: `${user.entryId}-r`, parentId: user.entryId, type: "message", message: { role: "assistant", content: [] } },
	]);

/** Every entry in the order written, the branches left included, and the leaf of the active one. */
const entries = () => {
	const active = branch();
	return { entries: [...session.abandoned, ...active], leafId: active.at(-1)?.id ?? null };
};

/** The key the run goes out with: from the folder of `PI_CODING_AGENT_DIR`, else pi's own sign-in. */
function key(): string {
	const home = process.env.PI_CODING_AGENT_DIR;
	if (!home) return "own";
	const credential = auth[session.model.provider];
	const links = fs
		.readdirSync(home)
		.filter(entry => fs.lstatSync(path.join(home, entry)).isSymbolicLink())
		.sort();
	const seen = [...args, ...Object.values(process.env)].some(value => value?.includes("token"));
	const secret = credential?.type === "oauth" ? credential.access : credential?.key;
	return `${typeof secret === "string" ? secret : "none"}, links ${links.join(" ")}${seen ? ", in argv or env" : ""}`;
}

let failStats = false;
const respond = (id: string | undefined, command: string, data?: unknown) =>
	write({ id, type: "response", command, success: true, ...(data !== undefined && { data }) });

/** The run now: steers it was given, and whether it was aborted. */
let run: { steers: string[]; aborted: boolean; wake?: () => void } | undefined;
const uiAnswers = new Map<string, (value: Record<string, unknown>) => void>();

function addUser(text: string, images = 0) {
	const entryId = crypto.randomUUID().slice(0, 8);
	session.users.push({ entryId, text, images });
	save(session);
	// pi's entries are the same in its file and as it tells them.
	keep({ role: "user", content: content(text, images) }, entryId);
	write({ type: "message_start", message: { role: "user", content: content(text, images) } });
	write({ type: "message_end", message: { role: "user", content: content(text, images) } });
}

function say(text: string, stopReason = "stop", errorMessage?: string) {
	write({ type: "message_start", message: { role: "assistant", content: [] } });
	write({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
	for (const piece of text.match(/.{1,5}/gs) ?? []) {
		write({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: piece } });
	}
	const message = {
		role: "assistant",
		provider: session.model.provider,
		model: session.model.id,
		content: [{ type: "text", text }],
		stopReason,
		...(errorMessage && { errorMessage }),
		usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, totalTokens: 170, cost: { total: 0.002 } },
	};
	keep(message);
	write({ type: "message_end", message });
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

async function runPrompt(text: string, images: number, request: string | undefined) {
	run = { steers: [], aborted: false };
	let result: { status: string; error?: { message: string; httpStatus?: number } } = { status: "completed" };
	write({ type: "agent_start" });
	// `vanish` (plain words for a process started with STANDIN_VANISH=0): pi keeps the message as it does any (in its
	// file once the conversation has an answer), then ends before it tells anything of it.
	if (text.trim().split(/\s+/)[0] === "vanish" && process.env.STANDIN_VANISH !== "0") {
		if (written()) {
			const entryId = crypto.randomUUID().slice(0, 8);
			session.users.push({ entryId, text, images });
			keep({ role: "user", content: content(text, images) }, entryId);
		}
		process.exit(1);
	}
	addUser(text, images);
	const credential = auth[session.model.provider];
	// pi renews a sign-in about to run out first; one it cannot renew fails the run.
	const expires = typeof credential?.expires === "number" ? credential.expires : Number.POSITIVE_INFINITY;
	const outOfDate = credential?.type === "oauth" && expires < Date.now() + 5 * 60_000;
	const word = outOfDate ? "out-of-date" : text.trim().split(/\s+/)[0];
	switch (word) {
		case "out-of-date":
			say(
				"",
				"error",
				`OAuth refresh failed for ${session.model.provider}: OpenAI Codex token refresh failed (401): Could not validate your refresh token. Please try signing in again.`,
			);
			break;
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
			// A picture read: its result carries it.
			write({ type: "tool_execution_start", toolCallId: "t6", toolName: "read", args: { path: "picture.png" } });
			write({
				type: "tool_execution_end",
				toolCallId: "t6",
				toolName: "read",
				result: {
					content: [
						{ type: "text", text: "Read picture.png" },
						{ type: "image", data: "aGk=", mimeType: "image/png" },
					],
				},
				isError: false,
			});
			if (omp) {
				const subagent = { id: "s1", agent: "explore", agentSource: "bundled", index: 0 };
				write({
					type: "subagent_lifecycle",
					payload: { ...subagent, status: "started", description: "Look around", parentToolCallId: "t3" },
				});
				write({
					type: "subagent_progress",
					payload: {
						index: 0,
						agent: "explore",
						agentSource: "bundled",
						progress: { lastIntent: "Reading", currentTool: "read", toolCount: 2, tokens: 900 },
					},
				});
				write({ type: "subagent_lifecycle", payload: { ...subagent, status: "completed" } });
				// Its to-dos, a task given up among them, and a web search with what it found.
				write({ type: "tool_execution_start", toolCallId: "t4", toolName: "todo", args: { op: "init" } });
				write({
					type: "tool_execution_end",
					toolCallId: "t4",
					toolName: "todo",
					result: {
						content: [{ type: "text", text: "3 tasks" }],
						details: {
							op: "init",
							storage: "session",
							phases: [
								{
									name: "Build",
									tasks: [
										{ content: "Read the code", status: "completed" },
										{ content: "Fix the bug", status: "in_progress" },
										{ content: "Rewrite it all", status: "abandoned" },
									],
								},
								{ name: "Check", tasks: [{ content: "Run the tests", status: "pending" }] },
							],
						},
					},
					isError: false,
				});
				write({ type: "tool_execution_start", toolCallId: "t5", toolName: "web_search", args: { query: "bun" } });
				write({
					type: "tool_execution_end",
					toolCallId: "t5",
					toolName: "web_search",
					result: {
						content: [{ type: "text", text: "Bun is fast" }],
						details: {
							response: { provider: "exa", sources: [{ title: "Bun", url: "https://bun.sh", snippet: "x" }] },
						},
					},
					isError: false,
				});
				// omp names the conversation after its first turn.
				session.name ??= "Fix the bug";
			}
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
				result = { status: "aborted" };
				break;
			}
			addUser(steer);
			say(`Heard: ${steer}`);
			break;
		}
		case "fail":
			say("", "error", "429 Too Many Requests");
			result = { status: "error", error: { message: "Too Many Requests", httpStatus: 429 } };
			break;
		case "signout":
			say(
				"",
				"error",
				'OAuth refresh failed for openai-codex: 401 {"error":{"message":"Your refresh token has expired."}}',
			);
			break;
		case "refused":
			say("", "error", '401 {"error":{"message":"Invalid bearer token"}}');
			break;
		case "key":
			say(`Key: ${key()}${process.env.CLAUDE_CODE_OAUTH_TOKEN === undefined ? "" : ", with Claude Code's sign-in"}`);
			break;
		case "nostats":
			failStats = true;
			say("No stats.");
			break;
		case "crash":
			process.stdout.write("not json: crash-marker\n");
			write({ type: "message_end", message: "crash-marker" });
			process.stderr.write("crash-marker\n");
			process.exit(3);
		default:
			say(`Echo: ${text}`);
	}
	write({ type: "agent_end", messages: [], ...(omp && { yielded: true }) });
	run = undefined;
	if (omp) write({ type: "prompt_result", id: request, agentInvoked: true, ...result });
	else write({ type: "agent_settled" });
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
					...(written() && session.file && { sessionFile: session.file }),
					...(session.name && { sessionName: session.name }),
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
						// pi lists the models it has a sign-in or a key for: of Codex, its default and a newer one.
						...(defaultModel().provider === "unknown" || defaultModel().provider === "standin"
							? []
							: [{ ...defaultModel(), name: defaultModel().id, reasoning: true, input: ["text"] }]),
						...(hasAuth("openai-codex")
							? [
									{
										provider: "openai-codex",
										id: "gpt-6.1-sol",
										name: "GPT-6.1 Sol",
										reasoning: true,
										input: ["text"],
									},
								]
							: []),
					],
				});
				break;
			case "get_available_thinking_levels":
				respond(id, command.type, { levels: ["off", "low", "medium", "high", "xhigh"] });
				break;
			case "get_commands":
				respond(id, command.type, {
					commands: [
						{ name: "skill:review", description: "Review", source: "skill" },
						{ name: "fix", description: "Fix it", source: "prompt" },
						{ name: "plan", source: "extension" },
					],
				});
				break;
			case "get_session_stats":
				if (failStats) {
					failStats = false;
					write({ id, type: "response", command: command.type, success: false, error: "No stats now" });
					break;
				}
				respond(id, command.type, { contextUsage: { tokens: 4200, contextWindow: 128000, percent: 3 } });
				break;
			case "prompt":
				// omp runs its own slash commands at once, without the model.
				if (omp && command.message.startsWith("/")) {
					respond(id, command.type, { agentInvoked: false });
					break;
				}
				// `refuse`: answered no before the run, as pi answers a prompt it has no model or key for.
				if (command.message.trim() === "refuse") {
					write({
						id,
						type: "response",
						command: command.type,
						success: false,
						error: "No API key found for standin.",
					});
					break;
				}
				respond(id, command.type);
				void runPrompt(command.message, command.images?.length ?? 0, id);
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
			case "abort_and_restore_queue": {
				const steering = (run?.steers.splice(0) ?? []).map(text => ({ text }));
				if (run) {
					run.aborted = true;
					run.wake?.();
				}
				respond(id, command.type, { steering, followUp: [] });
				break;
			}
			case "negotiate_protocol":
				respond(id, command.type, { protocolVersion: 2 });
				break;
			case "set_subagent_subscription":
				respond(id, command.type);
				break;
			case "get_available_commands":
				respond(id, command.type, { commands: [{ name: "review", description: "Review", source: "builtin" }] });
				// omp tells when its commands change: a skill it found since.
				write({ type: "available_commands_update", commands: [] });
				break;
			case "get_entries":
				respond(id, command.type, entries());
				break;
			case "navigate_tree": {
				// Going to a message of the user leaves the conversation before it: pi's next entry goes on from there,
				// on a branch of its own in the file.
				const at = session.users.findIndex(user => user.entryId === command.entryId);
				const left = branch().slice(2 * at);
				session.users = session.users.slice(0, at);
				session.abandoned.push(...left);
				const lines = [
					...(written() && session.file ? fs.readFileSync(session.file, "utf8").trim().split("\n").slice(1) : []),
					...unwritten,
				];
				const target = lines.map(line => JSON.parse(line)).find(entry => entry.id === command.entryId);
				if (target) session.leaf = target.parentId ?? undefined;
				save(session);
				respond(id, command.type, { cancelled: false });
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
				// As pi: nothing to compact in a conversation without a message.
				if (session.users.length === 0) {
					write({ id, type: "response", command: command.type, success: false, error: "Nothing to compact" });
					break;
				}
				write({ type: "compaction_start", reason: "manual" });
				write({
					type: "compaction_end",
					reason: "manual",
					result: { summary: "short", tokensBefore: 4200 },
					aborted: false,
				});
				respond(id, command.type, { summary: "short", tokensBefore: 4200 });
				break;
			case "fork":
			case "clone": {
				// pi's fork copies what comes before the user's message it names; omp's, up to the entry it names.
				const at =
					command.type !== "fork" || command.entryId === undefined
						? session.users.length
						: omp
							? session.users.findIndex(user => `${user.entryId}-r` === command.entryId) + 1
							: session.users.findIndex(user => user.entryId === command.entryId);
				const cut = session.users[at]?.entryId;
				const from = written() ? session.file : undefined;
				session = { ...session, id: crypto.randomUUID(), users: session.users.slice(0, at), file: undefined };
				unwritten = [];
				if (from && !omp) {
					// As pi: a file of its own, with the source's entries before the cut under their ids.
					const lines = fs.readFileSync(from, "utf8").trim().split("\n").slice(1);
					const end = cut === undefined ? lines.length : lines.findIndex(line => JSON.parse(line).id === cut);
					const kept = lines.slice(0, end < 0 ? lines.length : end);
					const header = {
						type: "session",
						version: 3,
						id: session.id,
						timestamp: new Date().toISOString(),
						cwd: process.cwd(),
					};
					session.file = path.join(
						path.dirname(from),
						`${new Date().toISOString().replace(/[:.]/g, "-")}_${session.id}.jsonl`,
					);
					fs.writeFileSync(session.file, `${[JSON.stringify(header), ...kept].join("\n")}\n`);
					session.leaf = kept.length > 0 ? JSON.parse(kept.at(-1) ?? "{}").id : undefined;
				}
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
