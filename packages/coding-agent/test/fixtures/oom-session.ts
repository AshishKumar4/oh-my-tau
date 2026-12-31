/**
 * A session in a process of its own that runs its commands as a session does: it enters its scope as `main` does
 * (`enterSessionScope`, not waited for), and a real AgentSession runs each prompt `RUN: <command>` through the real
 * bash tool, and answers any other with "Still here". The command in its first argument runs at once, before the
 * placement settled. It prints `{scope, cgroup, first}` once its scope is arranged (`first`: that command's bash tool
 * text), then takes one JSON command a line on stdin and answers each with one JSON line:
 * - `{say}`: the prompt `say`; answers `{tool, answer, warnings}`, the bash tool's text if it ran, the session's
 *   reply, and every warning the session logged so far.
 * - `{long}`: starts the command `long` beside, in a shell of its own in this process, as an async job runs; answers
 *   `{started}` at once.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools";
import { enterSessionScope, sessionScopePlaced } from "@oh-my-pi/pi-coding-agent/subprocess/session-scope";
import { Shell } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const tell = (answer: object) => fs.writeSync(1, `${JSON.stringify(answer)}\n`);
// What the session logs stays in this process: its warnings, and where it was placed.
logger.setTransports({ console: false, file: false });
const warnings: string[] = [];
let scope: unknown;
logger.registerLogSink(({ level, message, context }) => {
	if (level === "warn") warnings.push(`${message} ${JSON.stringify(context ?? {})}`);
	if (message === "Session scope") scope = context?.scope;
});
const cwd = process.cwd();
await Settings.init({ inMemory: true, cwd });
const overrides = { "todo.enabled": false, "async.enabled": false, "bash.autoBackground.enabled": false };
const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...overrides });
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
let calls = 0;
const mock = createMockModel({
	handler: context => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult") return { content: ["The command is over"] };
		const content = last?.content ?? "";
		const text =
			typeof content === "string"
				? content
				: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		const command = /^RUN: ([\s\S]*)$/.exec(text)?.[1];
		if (command === undefined) return { content: ["Still here"] };
		return {
			content: [{ type: "toolCall", id: `call-${++calls}`, name: "bash", arguments: { command, timeout: 120 } }],
		};
	},
});
const bash = new BashTool({
	cwd,
	hasUI: false,
	settings,
	getSessionFile: () => null,
	getSessionId: () => null,
	getSessionSpawns: () => "*",
});
const agent = new Agent({
	getApiKey: () => "test-key",
	initialState: {
		model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
		systemPrompt: ["Test"],
		tools: [bash as never],
		messages: [],
	},
	convertToLlm,
	streamFn: mock.stream,
});
const session = new AgentSession({
	agent,
	sessionManager: SessionManager.inMemory(cwd),
	settings,
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
	toolRegistry: new Map([[bash.name, bash as never]]),
});
const textOf = (message: (typeof agent.state.messages)[number] | undefined) =>
	message && "content" in message && Array.isArray(message.content)
		? message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n")
		: "";
/** Runs the prompt `say`: the bash tool's text, if it ran, and the session's reply. */
async function prompt(say: string): Promise<{ tool?: string; answer: string }> {
	const from = agent.state.messages.length;
	await session.prompt(say);
	const added = agent.state.messages.slice(from);
	const tool = added.find(message => message.role === "toolResult");
	return { tool: tool && textOf(tool), answer: textOf(added.findLast(message => message.role === "assistant")) };
}
const command = process.argv[2];
// Placed as `main` places a session, without waiting; the first command, if any, starts at once.
enterSessionScope();
const first = command === undefined ? undefined : (await prompt(`RUN: ${command}`)).tool;
await sessionScopePlaced();
tell({ scope, cgroup: fs.readFileSync("/proc/self/cgroup", "utf8").trim().replace(/^0::/, ""), first });
let buffered = "";
for await (const chunk of process.stdin) {
	buffered += Buffer.from(chunk).toString();
	const lines = buffered.split("\n");
	buffered = lines.pop()!;
	for (const line of lines) {
		const request = JSON.parse(line) as { say: string } | { long: string };
		if ("long" in request) {
			// Beside what the session runs, as an async job runs: a shell of its own in this process.
			void new Shell().run({ command: request.long, cwd });
			tell({ started: true });
			continue;
		}
		tell({ ...(await prompt(request.say)), warnings });
	}
}
await session.dispose();
