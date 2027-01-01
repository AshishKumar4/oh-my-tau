/**
 * A session on pi's stand-in, which keeps its conversations as pi does, read back by the reader of its files: pi
 * keeps no id of the session's inputs, only its own entries, so the comparison knows each input by its entry.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AgentEvent, AgentMode } from "../src/agent";
import { type PiFolders, piAgent } from "../src/agents/pi";
import { piSaved } from "../src/saved";
import { entryOf, type Frame, home, run, type Running, stops, useHomes } from "./harness";
import { standinProgram } from "./standins/launch";

useHomes();

setDefaultTimeout(30_000);

const YOLO: AgentMode = { approval: "yolo", plan: false };

/** pi's folders, in the test's home. */
function folders(): PiFolders {
	return {
		own: home.join("pi-own"),
		homes: home.join("pi-homes"),
		models: home.join("models.db"),
		// Where the stand-in keeps pi's files: in the folder it works in, as pi keeps them in its own.
		sessions: home.join("project", ".pi-sessions"),
	};
}

/**
 * A session on pi, reading its files; `file`: a transcript to go on with. `starts`: whether pi starts now; a start it
 * refuses is a pi that is not installed.
 */
async function session(file?: string, starts: () => boolean = () => true): Promise<Running> {
	const binary = await standinProgram(home.path(), "pi");
	return run({
		kind: "pi",
		mode: YOLO,
		...(file !== undefined && { file }),
		start: async (onEvent: (event: AgentEvent) => void, cwd: string) => {
			if (!starts()) throw new Error("pi is not installed");
			return piAgent({ cwd, onEvent }, binary, folders());
		},
		saved: piSaved(folders().sessions),
	});
}

async function closed(running: Running): Promise<string> {
	const file = running.session.sessionManager.getSessionFile();
	if (!file) throw new Error("The session keeps no file");
	await running.session.sessionManager.flush();
	for (const stop of stops.splice(0)) await stop();
	return file;
}

async function turn(running: Running, submission: string, text: string): Promise<void> {
	const from = running.client.frames.length;
	await running.client.call({ type: "prompt", message: text, submission });
	await running.client.next(entryOf(submission), from);
	await running.client.next(frame => frame.type === "live" && frame.phase === "end", from);
}

/** A turn in pi's own window on `conversation`, as the user types it there: any words are only words there. */
async function outside(conversation: string, text: string): Promise<void> {
	const before = Bun.env.STANDIN_VANISH;
	Bun.env.STANDIN_VANISH = "0";
	try {
		await typedThere(conversation, text);
	} finally {
		if (before === undefined) delete Bun.env.STANDIN_VANISH;
		else Bun.env.STANDIN_VANISH = before;
	}
}

async function typedThere(conversation: string, text: string): Promise<void> {
	const ended = Promise.withResolvers<void>();
	const agent = piAgent(
		{
			cwd: home.join("project"),
			onEvent: (event: AgentEvent) => {
				if (event.type === "turn_end") ended.resolve();
			},
		},
		await standinProgram(home.path(), "pi"),
		folders(),
	);
	await agent.open(conversation, { mode: YOLO });
	await agent.prompt({ id: crypto.randomUUID(), text });
	await ended.promise;
	await agent.close();
}

const isSelect = (frame: Frame) => frame.type === "extension_ui_request" && frame.method === "select";

function typed(running: Running): string[] {
	return running
		.messages()
		.filter(message => message.role === "user")
		.map(message => message.text);
}

describe("a session on pi's conversation, which also goes on in pi's own window", () => {
	it("places a message the user said arrived once, and takes the same words typed there later as new", async () => {
		let starts = true;
		const first = await session(undefined, () => starts);
		await turn(first, "m1", "one");
		// pi keeps the message and ends; it does not start again, so the user is asked, and says it arrived.
		starts = false;
		await first.client.call({ type: "prompt", message: "vanish", submission: "m2" });
		const question = await first.client.next(isSelect);
		const [, arrived] = Array.isArray(question.options) ? question.options : [];
		first.client.send({ type: "extension_ui_response", id: question.id, value: arrived });
		await first.client.next(entryOf("m2"));
		const conversation = first.session.conversation;
		if (conversation === undefined) throw new Error("No conversation");

		const second = await session(await closed(first));
		await outside(conversation, "vanish again");
		await outside(conversation, "vanish");
		const third = await session(await closed(second));
		expect(typed(third)).toEqual(["one", "vanish", "vanish again", "vanish"]);
	});
});
