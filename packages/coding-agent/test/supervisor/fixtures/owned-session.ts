/**
 * A terminal session in a process of its own, for a supervisor to own: the real InteractiveMode on an in-memory
 * terminal, its socket, and its file in `HOME`. Its model answers every message with "Understood: <message>". The
 * owner's quiet time for a supervisor's message is the first argument, and how long its model takes for an answer the
 * second, both in milliseconds. Once it serves its socket it
 * prints `{file, sessionId}`, then takes one JSON command a line on stdin:
 * - `{do:"type", text}`: the owner sends `text` from its terminal, as Enter does, its draft left as it is; answers
 *   `{}` at once.
 * - `{do:"draft", text}`: the owner types `text` into its composer, key by key, and leaves it there; answers `{}`.
 * - `{do:"ask", text}`: its agent asks the owner `text` with the `ask` tool; answers `{}`.
 * - `{do:"answer", answers, notes}`: the owner answers an `ask` with these fields; answers `{}`.
 * - `{do:"compact"}`: it compacts; answers `{}` once it did.
 * - `{do:"suggest", text}`: its composer shows `text` as the suggested next message, in ghost text; answers `{}` once
 *   it shows.
 * - `{do:"screen"}`: answers `{screen}`, the lines of its terminal, its history first.
 * - `{do:"resume"}`: the owner resumes its conversation, which draws it anew; answers `{}` once it did.
 * - `{do:"end"}`: ends the room daemon its runtime dir holds, and with it; answers `{}`, then exits.
 * What it prints goes out at once.
 */
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { isPidAlive } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../../src/config/model-registry";
import { Settings } from "../../../src/config/settings";
import { probeDaemon } from "../../../src/daemon/client";
import { submitInteractiveInput } from "../../../src/main";
import { InteractiveMode } from "../../../src/modes/interactive-mode";
import { SessionServer } from "../../../src/remote/session-server";
import { AgentSession } from "../../../src/session/agent-session";
import { SessionManager } from "../../../src/session/session-manager";
import { initTheme } from "../../../src/ui/theme/service";
import { createAssistantMessage, createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { createModeTerminal } from "../../helpers/mode-terminal";
import { getTestModel } from "../../helpers/model-fixtures";

const tell = (answer: object) => fs.writeSync(1, `${JSON.stringify(answer)}\n`);

initTheme();
const cwd = process.env.HOME!;
await Settings.init({ inMemory: true, cwd });
const authStorage = createInMemoryAuthStorage();
const model = getTestModel("anthropic", candidate => candidate.id === "claude-sonnet-4-5");
const mock = createMockModel({
	id: model.id,
	provider: model.provider,
	handler: async context => {
		await Bun.sleep(Number(process.argv[3]));
		const last = context.messages.findLast(message => message.role === "user");
		const text =
			typeof last?.content === "string"
				? last.content
				: (last?.content.map(part => (part.type === "text" ? part.text : "")).join("") ?? "");
		return { content: [`Understood: ${text}`] };
	},
});
authStorage.keys.setRuntime(model.provider, "test-key");
const session = new AgentSession({
	agent: new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: mock.stream,
	}),
	// A compaction's summary asks the same model.
	sideStreamFn: mock.stream,
	sessionManager: SessionManager.create(cwd, cwd),
	// It compacts only when told, and keeps little: a short conversation has something to compact.
	settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
	modelRegistry: new ModelRegistry(authStorage),
});
const terminal = createModeTerminal();
const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
await mode.init();
const server = new SessionServer(mode, { ownerQuietMs: Number(process.argv[2]) });
mode.sessionServer = server;
await server.start();
void (async () => {
	for (;;) await submitInteractiveInput(mode, session, await mode.getUserInput());
})();

// The file is there from the first answer on.
const { sessionManager } = session;
sessionManager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
sessionManager.appendMessage(createAssistantMessage("Hello, owner"));
tell({ file: sessionManager.getSessionFile(), sessionId: sessionManager.getSessionId() });

let buffered = "";
for await (const chunk of process.stdin) {
	buffered += Buffer.from(chunk).toString();
	const lines = buffered.split("\n");
	buffered = lines.pop()!;
	for (const line of lines) {
		const command = JSON.parse(line) as { do: string; text: string; answers: object[]; notes: object[] };
		if (command.do === "end") {
			await endDaemon();
			tell({});
			process.exit(0);
		}
		if (command.do === "screen") {
			tell({ screen: [...terminal.scrollback(), ...terminal.screen()] });
			continue;
		}
		if (command.do === "type") {
			// Where Enter sends it (input-controller.ts): to the input loop that waits for it, or, between turns, while the
			// loop ends the last one, as a prompt of its own. The loop alone lost what came in a turn's last steps.
			if (mode.onInputCallback) mode.onInputCallback(mode.startPendingSubmission({ text: command.text }));
			else
				void mode.withLocalSubmission(command.text, () =>
					session.prompt(command.text, { streamingBehavior: "steer" }),
				);
		} else if (command.do === "draft") {
			terminal.type(command.text);
			await terminal.settle();
		} else if (command.do === "answer") {
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "ask-1",
				toolName: "ask",
				content: [{ type: "text", text: "answered" }],
				details: { answers: command.answers, notes: command.notes },
				isError: false,
				timestamp: Date.now(),
			});
		} else if (command.do === "ask") {
			sessionManager.appendMessage({
				...createAssistantMessage(command.text),
				content: [
					{ type: "text", text: command.text },
					{ type: "toolCall", id: "ask-1", name: "ask", arguments: { questions: [{ question: command.text }] } },
				],
				stopReason: "toolUse",
			});
		} else if (command.do === "compact") {
			await session.compact();
		} else if (command.do === "suggest") {
			mode.composer.setPredictions({ choices: () => [command.text], shown() {}, accepted() {} });
			await terminal.waitFor(screen => screen.some(row => row.includes(command.text)));
		} else if (command.do === "resume") {
			await mode.handleResumeSession(sessionManager.getSessionFile()!);
			await terminal.settle();
		}
		tell({});
	}
}

/** The room daemon of its own runtime dir (`OMP_DAEMON_DIR`), shut down and gone, when one runs. */
async function endDaemon(): Promise<void> {
	const daemon = await probeDaemon();
	if (!daemon) return;
	const { pid } = daemon.welcome.daemon;
	try {
		await daemon.request({ op: "shutdown" });
	} finally {
		daemon.close();
	}
	while (isPidAlive(pid)) await Bun.sleep(25);
}
