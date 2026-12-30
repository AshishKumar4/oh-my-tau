/**
 * A live terminal session in a process of its own, for tests that stop it or keep it busy: the real InteractiveMode
 * on an in-memory terminal, its socket, and its file in `HOME`. Once it serves its socket it prints
 * `{file, sessionId}`, then takes one JSON command a line on stdin and answers each with one JSON line:
 * - `{do:"say", text, cacheRead?}`: a user message and an answer, written to the file: `{ids}`. The answer read
 *   `cacheRead` of its 100 prompt tokens from the cache.
 * - `{do:"back", to}`: the terminal steps back to entry `to`; the file gains nothing: `{ids: []}`.
 * - `{do:"busy", ms, text, after?}`: answers `{busy:true}`, holds its thread for `ms`, then writes the user message
 *   `text` before anything else of it runs: `{ids}`. `after: {back: id}` moves its branch back to entry `id` right
 *   after, at once as `/tree` moves it; `after: "new"` goes on with a new conversation, as `/new` does.
 * - `{do:"crowd", chars}`: two follow-ups of `chars` characters each wait in line, whole in its status: `{ids: []}`.
 * What it prints goes out at once, also right before it holds its thread.
 */
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "../../../src/config/model-registry";
import { Settings } from "../../../src/config/settings";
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
const mock = createMockModel({ id: model.id, provider: model.provider, responses: [{ content: ["An answer"] }] });
authStorage.keys.setRuntime(model.provider, "test-key");
const session = new AgentSession({
	agent: new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: mock.stream,
	}),
	sessionManager: SessionManager.create(cwd, cwd),
	settings: Settings.isolated({ "compaction.enabled": false }),
	modelRegistry: new ModelRegistry(authStorage),
});
const terminal = createModeTerminal();
const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
await mode.init();
const server = new SessionServer(mode);
mode.sessionServer = server;
await server.start();
void (async () => {
	for (;;) await submitInteractiveInput(mode, session, await mode.getUserInput());
})();

const { sessionManager } = session;
const say = (text: string, cacheRead = 0): string[] => {
	const answer = createAssistantMessage(`Answer to ${text}`);
	answer.usage = { ...answer.usage, input: 100 - cacheRead, cacheRead };
	return [
		sessionManager.appendMessage({ role: "user", content: text, timestamp: Date.now() }),
		sessionManager.appendMessage(answer),
	];
};
// The file is there from the first answer on.
const first = say("Hello");
tell({ file: sessionManager.getSessionFile(), sessionId: sessionManager.getSessionId(), ids: first });

let buffered = "";
for await (const chunk of process.stdin) {
	buffered += Buffer.from(chunk).toString();
	const lines = buffered.split("\n");
	buffered = lines.pop()!;
	for (const line of lines) {
		const command = JSON.parse(line) as {
			do: string;
			text?: string;
			to?: string;
			ms?: number;
			cacheRead?: number;
			chars?: number;
			after?: "new" | { back: string };
		};
		if (command.do === "say") tell({ ids: say(command.text!, command.cacheRead) });
		else if (command.do === "back") {
			await session.navigateTree(command.to!);
			tell({ ids: [] });
		} else if (command.do === "crowd") {
			for (const letter of ["a", "b"])
				session.agent.followUp({ role: "user", content: letter.repeat(command.chars!), timestamp: Date.now() });
			tell({ ids: [] });
		} else if (command.do === "busy") {
			tell({ busy: true });
			const until = Date.now() + command.ms!;
			while (Date.now() < until) {}
			const ids = [sessionManager.appendMessage({ role: "user", content: command.text!, timestamp: Date.now() })];
			if (command.after === "new") await mode.handleNewCommand();
			else if (command.after) sessionManager.branch(command.after.back);
			tell({ ids });
		}
	}
}
