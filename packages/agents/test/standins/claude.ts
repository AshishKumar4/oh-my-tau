/**
 * A stand-in for `claude -p` speaking stream-json, for tests: it keeps no model, and each prompt's first word picks
 * what the turn does. Every frame it reads is appended to `$STANDIN_LOG`, after one line with its arguments.
 *
 * Prompts: `work` (thinking, text, Bash asked for, Edit, TodoWrite), `ask` (AskUserQuestion), `plan` (ExitPlanMode),
 * `wait` (holds until a steer or an interrupt), `limit` (the account's limit), `compact`, `subagent`, anything else
 * (one line of text). The account is `$CLAUDE_CONFIG_DIR/standin-account`; without it the stand-in is signed out.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
	const at = args.indexOf(name);
	return at >= 0 ? args[at + 1] : undefined;
};
const log = process.env.STANDIN_LOG;
const record = (value: unknown) => {
	if (log) fs.appendFileSync(log, `${JSON.stringify(value)}\n`);
};
record({ args, configDir: process.env.CLAUDE_CONFIG_DIR ?? null });
/** Whether a credential reached the stand-in through its environment. */
const credentialInEnvironment = Object.keys(process.env).some(name => /OAUTH_TOKEN$|API_KEY$|AUTH_TOKEN$/.test(name));

const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.HOME ?? "/", ".claude");
const accountFile = path.join(configDir, "standin-account");
// A token from the host comes on file descriptor 3, as Claude Code reads it; the stand-in keeps it in memory only.
let oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ? fs.readFileSync(3, "utf8") : undefined;
const email = oauthToken
	? "oauth@example.com"
	: fs.existsSync(accountFile)
		? fs.readFileSync(accountFile, "utf8").trim()
		: undefined;
const resumed = flag("--resume");
const sessionId = flag("--session-id") ?? (resumed && !args.includes("--fork-session") ? resumed : crypto.randomUUID());
if (args.includes("--version")) {
	process.stdout.write("2.1.354 (Claude Code)\n");
	process.exit(0);
}

// The conversation, saved as Claude Code saves it: one entry a line, each naming its parent.
const projectDir = path.join(configDir, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
const transcript = (id: string) => path.join(projectDir, `${id}.jsonl`);
let last: string | null = null;
/** A fork's copy: like Claude Code, the stand-in writes it, and the point a resume went back to, with a message. */
const copied: object[] = [];
if (resumed) {
	if (!fs.existsSync(transcript(resumed))) {
		process.stderr.write(`No conversation found with session ID: ${resumed}\n`);
		process.exit(1);
	}
	const entries: { uuid: string; parentUuid: string | null }[] = fs
		.readFileSync(transcript(resumed), "utf8")
		.split("\n")
		.filter(line => line.trim())
		.map(line => JSON.parse(line))
		// Titles and the like are no messages.
		.filter(entry => typeof entry.uuid === "string");
	const at = flag("--resume-session-at") ?? entries.at(-1)?.uuid ?? null;
	if (at && !entries.some(entry => entry.uuid === at)) {
		process.stderr.write(`No message found with message.uuid of: ${at}\n`);
		process.exit(1);
	}
	last = at;
	if (args.includes("--fork-session")) {
		// As Claude's own fork: each record copied under a fresh uuid, naming the one it was copied from.
		const byId = new Map(entries.map(entry => [entry.uuid, entry]));
		const chain: typeof entries = [];
		for (
			let entry = at ? byId.get(at) : undefined;
			entry;
			entry = entry.parentUuid ? byId.get(entry.parentUuid) : undefined
		) {
			chain.unshift(entry);
		}
		const fresh = new Map(chain.map(entry => [entry.uuid, crypto.randomUUID()]));
		for (const entry of chain) {
			copied.push({
				...entry,
				sessionId,
				uuid: fresh.get(entry.uuid),
				parentUuid: entry.parentUuid ? (fresh.get(entry.parentUuid) ?? null) : null,
				forkedFrom: { sessionId: resumed, messageUuid: entry.uuid },
			});
		}
		last = at ? (fresh.get(at) ?? null) : null;
	}
}
function save(entry: { type: string; uuid: string; message?: object; [field: string]: unknown }) {
	fs.mkdirSync(projectDir, { recursive: true });
	for (const kept of copied.splice(0)) fs.appendFileSync(transcript(sessionId), `${JSON.stringify(kept)}\n`);
	fs.appendFileSync(
		transcript(sessionId),
		`${JSON.stringify({ ...entry, parentUuid: last, sessionId, cwd: process.cwd(), timestamp: new Date().toISOString() })}\n`,
	);
	last = entry.uuid;
}

let model = flag("--model") ?? "claude-standin-1";
let effort = flag("--effort") ?? "medium";
let mode = flag("--permission-mode") ?? "default";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const write = (told: Record<string, unknown>) => {
	// As Claude: an answer's message tells why it stopped, at a call or at its end.
	const said = told.type === "assistant" && isRecord(told.message) ? told.message : undefined;
	const calls =
		Array.isArray(said?.content) && said.content.some(block => isRecord(block) && block.type === "tool_use");
	const frame = said ? { ...told, message: { stop_reason: calls ? "tool_use" : "end_turn", ...said } } : told;
	process.stdout.write(`${JSON.stringify(frame)}\n`);
	// Each message it tells is kept in the transcript too, a tool's result with what the tool told; a subagent's go to
	// a transcript of its own.
	const message = frame.message;
	if ((frame.type !== "assistant" && frame.type !== "user") || typeof frame.uuid !== "string") return;
	if (typeof message !== "object" || message === null || frame.parent_tool_use_id) return;
	save({
		type: frame.type,
		uuid: frame.uuid,
		message: { role: frame.type, ...message },
		...(frame.tool_use_result !== undefined && { toolUseResult: frame.tool_use_result }),
	});
};
/** The uuids of the user messages the running turn took. */
let taken: string[] = [];
const common = () => ({ uuid: crypto.randomUUID(), session_id: sessionId });

let turn: { steer: (text: string, uuid: string | undefined) => void; interrupt: () => void } | undefined;
const pending = new Map<string, (response: Record<string, unknown>) => void>();

function ask(request: Record<string, unknown>): Promise<Record<string, unknown>> {
	const id = crypto.randomUUID();
	write({ type: "control_request", request_id: id, request });
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	pending.set(id, resolve);
	return promise;
}

function stream(event: object, parent: string | null = null) {
	write({ type: "stream_event", event, parent_tool_use_id: parent, user_message_uuids: taken, ...common() });
}

function block(index: number, content: { type: "text"; text: string } | { type: "thinking"; thinking: string }) {
	const empty = content.type === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
	stream({ type: "content_block_start", index, content_block: empty });
	const whole = content.type === "text" ? content.text : content.thinking;
	for (const piece of whole.match(/.{1,6}/gs) ?? []) {
		stream({
			type: "content_block_delta",
			index,
			delta:
				content.type === "text" ? { type: "text_delta", text: piece } : { type: "thinking_delta", thinking: piece },
		});
	}
	stream({ type: "content_block_stop", index });
	const entry = common();
	write({ type: "assistant", message: { id: "msg", model, content: [content] }, parent_tool_use_id: null, ...entry });
}

async function toolCall(
	index: number,
	name: string,
	input: Record<string, unknown>,
	result: { content: string | unknown[]; isError?: boolean; structured?: unknown },
	parent: string | null = null,
): Promise<string> {
	const id = `toolu_${crypto.randomUUID().slice(0, 8)}`;
	stream({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }, parent);
	const json = JSON.stringify(input);
	stream(
		{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(0, 5) } },
		parent,
	);
	stream(
		{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(5) } },
		parent,
	);
	stream({ type: "content_block_stop", index }, parent);
	write({
		type: "assistant",
		message: { id: "msg", model, content: [{ type: "tool_use", id, name, input }] },
		parent_tool_use_id: parent,
		...common(),
	});
	write({
		type: "user",
		message: {
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: id, content: result.content, is_error: result.isError ?? false },
			],
		},
		parent_tool_use_id: parent,
		...(result.structured !== undefined && { tool_use_result: result.structured }),
		...common(),
	});
	return id;
}

async function permitted(name: string, input: Record<string, unknown>, id: string): Promise<Record<string, unknown>> {
	return ask({
		subtype: "can_use_tool",
		tool_name: name,
		input,
		tool_use_id: id,
		title: `Claude wants to use ${name}`,
	});
}

function result(fields: { subtype?: string; isError?: boolean; text?: string; terminal?: string; errors?: string[] }) {
	// Claude names a conversation by its first turn, in the saved conversation only.
	if (!fs.readFileSync(transcript(sessionId), "utf8").includes('"ai-title"')) {
		fs.appendFileSync(
			transcript(sessionId),
			`${JSON.stringify({ type: "ai-title", aiTitle: "A stand-in's work", sessionId })}\n`,
		);
	}
	write({
		type: "result",
		subtype: fields.subtype ?? "success",
		is_error: fields.isError ?? false,
		result: fields.text ?? "",
		...(fields.errors && { errors: fields.errors }),
		num_turns: 1,
		stop_reason: "end_turn",
		terminal_reason: fields.terminal ?? "completed",
		total_cost_usd: 0.0125,
		usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 },
		modelUsage: {
			[model]: {
				inputTokens: 120,
				outputTokens: 40,
				cacheReadInputTokens: 1000,
				cacheCreationInputTokens: 0,
				costUSD: 0.0125,
				contextWindow: 200000,
			},
		},
		...common(),
	});
}

/** Skills added while it runs. */
const skills: string[] = [];

async function runTurn(text: string, uuid: string | undefined, content: unknown) {
	const earlier = last;
	taken = uuid ? [uuid] : [];
	// Kept as it came: words, pictures or both.
	save({ type: "user", uuid: uuid ?? crypto.randomUUID(), message: { role: "user", content } });
	// `vanish`: Claude kept the message, then ended before it told anything of it.
	if (text.trim().split(/\s+/)[0] === "vanish") process.exit(1);
	write({
		type: "system",
		subtype: "init",
		cwd: process.cwd(),
		model,
		permissionMode: mode,
		claude_code_version: "2.1.354",
		tools: ["Bash", "Edit", "Read", "TodoWrite", "AskUserQuestion", "Agent"],
		slash_commands: ["compact", "review", ...skills],
		skills,
		capabilities: ["interrupt_receipt_v1"],
		...common(),
	});
	// A skill the user adds shows in the next turn's commands.
	if (text.trim() === "learn") skills.push("tidy");
	if (!email) {
		write({
			type: "assistant",
			message: {
				id: "msg",
				model: "<synthetic>",
				content: [{ type: "text", text: "Not logged in · Please run /login" }],
			},
			parent_tool_use_id: null,
			error: "authentication_failed",
			...common(),
		});
		result({ isError: true, text: "Not logged in · Please run /login" });
		return;
	}
	stream({
		type: "message_start",
		message: { id: "msg", model, usage: { input_tokens: 120, cache_read_input_tokens: 1000 } },
	});
	const word = text.trim().split(/\s+/)[0]?.replace(/^\//, "");
	switch (word) {
		case "work": {
			block(0, { type: "thinking", thinking: "Let me look at the files." });
			block(1, { type: "text", text: `Working with ${model} at ${effort}.` });
			const command = { command: "ls", description: "List files" };
			const id = `toolu_bash`;
			stream({
				type: "content_block_start",
				index: 2,
				content_block: { type: "tool_use", id, name: "Bash", input: {} },
			});
			stream({
				type: "content_block_delta",
				index: 2,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(command) },
			});
			stream({ type: "content_block_stop", index: 2 });
			write({
				type: "assistant",
				message: { id: "msg", model, content: [{ type: "tool_use", id, name: "Bash", input: command }] },
				parent_tool_use_id: null,
				...common(),
			});
			const answer = mode === "bypassPermissions" ? { behavior: "allow" } : await permitted("Bash", command, id);
			const allowed = answer.behavior === "allow";
			write({
				type: "user",
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: id,
							content: allowed ? "a.txt\nb.txt" : String(answer.message),
							is_error: !allowed,
						},
					],
				},
				parent_tool_use_id: null,
				...(allowed && { tool_use_result: { stdout: "a.txt\nb.txt", stderr: "", interrupted: false } }),
				...common(),
			});
			await toolCall(
				3,
				"Edit",
				{ file_path: `${process.cwd()}/a.txt`, old_string: "one", new_string: "two" },
				{
					content: "The file a.txt has been updated.",
					structured: {
						filePath: `${process.cwd()}/a.txt`,
						oldString: "one",
						newString: "two",
						originalFile: "one\n",
						structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-one", "+two"] }],
						userModified: false,
						replaceAll: false,
					},
				},
			);
			await toolCall(
				4,
				"TodoWrite",
				{
					todos: [
						{ content: "List files", status: "completed", activeForm: "Listing files" },
						{ content: "Edit a.txt", status: "in_progress", activeForm: "Editing a.txt" },
					],
				},
				{ content: "Todos have been modified successfully." },
			);
			block(5, { type: "text", text: "Done." });
			stream({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } });
			stream({ type: "message_stop" });
			result({ text: "Done." });
			return;
		}
		case "ask": {
			const input = {
				questions: [
					{
						question: "Which color?",
						header: "Color",
						multiSelect: false,
						options: [
							{ label: "Red", description: "Warm" },
							{ label: "Blue", description: "Cool" },
						],
					},
				],
			};
			const id = "toolu_ask";
			write({
				type: "assistant",
				message: { id: "msg", model, content: [{ type: "tool_use", id, name: "AskUserQuestion", input }] },
				parent_tool_use_id: null,
				...common(),
			});
			const answer = await permitted("AskUserQuestion", input, id);
			const chosen = answerOf(answer.updatedInput, "Which color?") ?? "(none)";
			write({
				type: "user",
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: id, content: `Answered: ${chosen}` }],
				},
				parent_tool_use_id: null,
				...common(),
			});
			block(0, { type: "text", text: `You chose ${chosen}.` });
			result({ text: `You chose ${chosen}.` });
			return;
		}
		case "plan": {
			const input = { plan: "# Plan\n\n1. Edit a.txt\n2. Run the tests" };
			const id = "toolu_plan";
			write({
				type: "assistant",
				message: { id: "msg", model, content: [{ type: "tool_use", id, name: "ExitPlanMode", input }] },
				parent_tool_use_id: null,
				...common(),
			});
			const answer = await permitted("ExitPlanMode", input, id);
			if (answer.behavior === "allow") mode = "default";
			write({
				type: "user",
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: id,
							content: answer.behavior === "allow" ? "Plan approved." : String(answer.message),
							is_error: answer.behavior !== "allow",
						},
					],
				},
				parent_tool_use_id: null,
				...common(),
			});
			block(0, { type: "text", text: answer.behavior === "allow" ? "Starting." : "I will revise the plan." });
			result({ text: "" });
			return;
		}
		case "wait": {
			block(0, { type: "text", text: "Waiting." });
			const waited = Promise.withResolvers<{ steer: string } | "interrupted">();
			turn = {
				steer: (text, id) => {
					if (id) taken = [...taken, id];
					save({ type: "user", uuid: id ?? crypto.randomUUID(), message: { role: "user", content: text } });
					waited.resolve({ steer: text });
				},
				interrupt: () => waited.resolve("interrupted"),
			};
			const outcome = await waited.promise;
			turn = undefined;
			if (outcome === "interrupted") {
				const marker = [{ type: "text", text: "[Request interrupted by user]" }];
				save({ type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: marker } });
				write({
					type: "user",
					message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
					parent_tool_use_id: null,
					...common(),
				});
				result({
					subtype: "error_during_execution",
					isError: true,
					terminal: "aborted_streaming",
					errors: ["Request was aborted."],
				});
				return;
			}
			block(1, { type: "text", text: `Heard: ${outcome.steer}` });
			result({ text: `Heard: ${outcome.steer}` });
			return;
		}
		case "limit": {
			const resetsAt = 1_900_000_000;
			write({
				type: "rate_limit_event",
				rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour", utilization: 1 },
				...common(),
			});
			write({
				type: "assistant",
				message: {
					id: "msg",
					model: "<synthetic>",
					content: [{ type: "text", text: "You've hit your limit · resets 5am" }],
				},
				parent_tool_use_id: null,
				error: "rate_limit",
				...common(),
			});
			result({ isError: true, text: "You've hit your limit · resets 5am", terminal: "blocking_limit" });
			return;
		}
		case "token": {
			// Says which token it runs on by its last character, never the token.
			const where = credentialInEnvironment ? " (and one in the environment)" : "";
			block(0, { type: "text", text: `Token ${oauthToken?.at(-1) ?? "none"}${where}` });
			result({ text: "" });
			return;
		}
		case "refresh": {
			const answer = await ask({ subtype: "oauth_token_refresh", token_state: "refused", refused_call: "model" });
			if (typeof answer.accessToken === "string") oauthToken = answer.accessToken;
			block(0, { type: "text", text: `Token ${oauthToken?.at(-1) ?? "none"}` });
			result({ text: "" });
			return;
		}
		case "compact": {
			// As Claude: a conversation with nothing before the command has nothing to compact.
			if (earlier === null) {
				result({ isError: true, text: "Not enough messages to compact." });
				return;
			}
			write({ type: "system", subtype: "status", status: "compacting", ...common() });
			write({
				type: "system",
				subtype: "compact_boundary",
				compact_metadata: { trigger: "manual", pre_tokens: 150000, post_tokens: 9000 },
				...common(),
			});
			write({ type: "system", subtype: "status", status: null, compact_result: "success", ...common() });
			result({ text: "" });
			return;
		}
		case "picture": {
			// A picture read: Claude gives it back as the result's image block.
			const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } };
			await toolCall(0, "Read", { file_path: `${process.cwd()}/picture.png` }, { content: [picture] });
			block(1, { type: "text", text: "A picture." });
			result({ text: "A picture." });
			return;
		}
		case "subagent": {
			const input = {
				description: "Read the notes",
				prompt: "Read notes.md and sum it up",
				subagent_type: "general-purpose",
			};
			const id = "toolu_agent";
			write({
				type: "assistant",
				message: { id: "msg", model, content: [{ type: "tool_use", id, name: "Agent", input }] },
				parent_tool_use_id: null,
				...common(),
			});
			write({
				type: "system",
				subtype: "task_started",
				task_id: "task_1",
				tool_use_id: id,
				description: "Read the notes",
				subagent_type: "general-purpose",
				task_type: "local_agent",
				prompt: input.prompt,
				...common(),
			});
			await toolCall(0, "Read", { file_path: `${process.cwd()}/notes.md` }, { content: "1\tnotes" }, id);
			write({
				type: "system",
				subtype: "task_progress",
				task_id: "task_1",
				tool_use_id: id,
				description: "Read the notes",
				usage: { total_tokens: 900, tool_uses: 1, duration_ms: 1200 },
				last_tool_name: "Read",
				summary: "Reading notes.md",
				...common(),
			});
			write({
				type: "system",
				subtype: "task_notification",
				task_id: "task_1",
				tool_use_id: id,
				status: "completed",
				summary: "The notes say hello.",
				output_file: "",
				usage: { total_tokens: 1000, tool_uses: 1, duration_ms: 1500 },
				...common(),
			});
			write({
				type: "user",
				message: {
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "The notes say hello." }] },
					],
				},
				parent_tool_use_id: null,
				...common(),
			});
			block(1, { type: "text", text: "The subagent read the notes." });
			result({ text: "The subagent read the notes." });
			return;
		}
		default:
			block(0, { type: "text", text: `Echo: ${text}${uuid ? ` (${uuid})` : ""}` });
			result({ text: `Echo: ${text}` });
	}
}

const queue: { text: string; uuid?: string; content: unknown }[] = [];
let running = false;

async function drain() {
	if (running) return;
	running = true;
	while (queue.length) {
		const next = queue.shift();
		if (next) await runTurn(next.text, next.uuid, next.content);
	}
	running = false;
}

function answerOf(input: unknown, question: string): string | undefined {
	if (!input || typeof input !== "object" || !("answers" in input)) return undefined;
	const { answers } = input;
	if (!answers || typeof answers !== "object" || !(question in answers)) return undefined;
	const answer: unknown = Reflect.get(answers, question);
	return typeof answer === "string" ? answer : undefined;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part =>
			part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "",
		)
		.join("");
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
		const frame = JSON.parse(line);
		record(frame);
		if (frame.type === "control_response") {
			const resolve = pending.get(frame.response.request_id);
			pending.delete(frame.response.request_id);
			resolve?.(frame.response.response ?? {});
			continue;
		}
		if (frame.type === "control_request") {
			const request = frame.request;
			let response: Record<string, unknown> = {};
			switch (request.subtype) {
				case "initialize":
					response = {
						models: [
							{
								value: "default",
								resolvedModel: "claude-standin-1",
								displayName: "Default (recommended)",
								description: "Use the default model (currently Standin 1) · $1/$2 per Mtok",
								supportsEffort: true,
								supportedEffortLevels: ["low", "medium", "high"],
							},
							{
								value: "standin",
								resolvedModel: "claude-standin-1",
								displayName: "Standin",
								description: "Standin 1 · For everything · $1/$2 per Mtok",
								supportsEffort: true,
								supportedEffortLevels: ["low", "medium", "high"],
							},
							{
								value: "claude-standin-2",
								resolvedModel: "claude-standin-2",
								displayName: "Standin 2",
								description: "Standin 2 · Faster",
								supportsEffort: false,
							},
						],
						account: email ? { email, subscriptionType: "max" } : {},
						commands: [
							{ name: "compact", description: "Compact the conversation", argumentHint: "" },
							{ name: "review", description: "Review the changes", argumentHint: "" },
						],
						claude_code_version: "2.1.354",
					};
					break;
				case "set_model":
					model = request.model === "default" ? "claude-standin-1" : request.model;
					break;
				case "apply_flag_settings":
					effort = request.settings.effortLevel ?? "medium";
					break;
				case "set_permission_mode":
					mode = request.mode;
					response = { mode };
					break;
				case "interrupt":
					turn?.interrupt();
					break;
				default:
					write({
						type: "control_response",
						response: { subtype: "error", request_id: frame.request_id, error: `unknown ${request.subtype}` },
					});
					continue;
			}
			write({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response } });
			continue;
		}
		if (frame.type === "user" && frame.shouldQuery === false) {
			// Recorded without a turn: Claude Code writes its context entries at such a point.
			save({ type: "attachment", uuid: crypto.randomUUID() });
			write({ type: "system", subtype: "init", cwd: process.cwd(), model, permissionMode: mode, ...common() });
			write({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", ...common() });
			continue;
		}
		if (frame.type === "user") {
			const text = textOf(frame.message.content);
			if (turn && frame.priority === "next") {
				turn.steer(text, frame.uuid);
				continue;
			}
			queue.push({ text, uuid: frame.uuid, content: frame.message.content });
			void drain();
		}
	}
});
process.stdin.on("end", async () => {
	while (running) await Bun.sleep(5);
	process.exit(0);
});
