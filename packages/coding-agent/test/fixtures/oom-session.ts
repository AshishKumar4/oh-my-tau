/**
 * A session in a process of its own that runs its commands as a session does: it enters its scope as `main` does
 * (`enterSessionScope`), and a real AgentSession runs each prompt `RUN: <command>` through the real bash tool, and
 * answers any other with "Still here". It prints `{scope, cgroup}` once its scope is arranged, then takes one JSON
 * command a line on stdin and answers each with one JSON line:
 * - `{say}`: the prompt `say`; answers `{tool, answer}`, the bash tool's text if it ran and the session's reply.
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
import { enterSessionScope } from "@oh-my-pi/pi-natives";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const tell = (answer: object) => fs.writeSync(1, `${JSON.stringify(answer)}\n`);
const cwd = process.cwd();
const scope = await enterSessionScope(`omp-session-${process.pid}.scope`, "omp session test");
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
tell({ scope, cgroup: fs.readFileSync("/proc/self/cgroup", "utf8").trim().replace(/^0::/, "") });

const textOf = (message: (typeof agent.state.messages)[number] | undefined) =>
	message && "content" in message && Array.isArray(message.content)
		? message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n")
		: "";
let buffered = "";
for await (const chunk of process.stdin) {
	buffered += Buffer.from(chunk).toString();
	const lines = buffered.split("\n");
	buffered = lines.pop()!;
	for (const line of lines) {
		const { say } = JSON.parse(line) as { say: string };
		const from = agent.state.messages.length;
		await session.prompt(say);
		const added = agent.state.messages.slice(from);
		const tool = added.find(message => message.role === "toolResult");
		tell({ tool: tool && textOf(tool), answer: textOf(added.findLast(message => message.role === "assistant")) });
	}
}
await session.dispose();
