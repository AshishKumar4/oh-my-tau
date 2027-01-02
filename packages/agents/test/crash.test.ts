/**
 * The session process killed for real while a message is on its way, and started again on its transcript: every
 * message is then in exactly one place, in the conversation, in the line or left to the user, and none goes twice.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { isRecord, readLines } from "@oh-my-pi/pi-utils";
import { Client, childEnvironment, entryOf, type Frame, home, stops, useHomes } from "./harness";
import type { Mishap, StandInOptions } from "./stand-in";

setDefaultTimeout(30_000);

/** A session process on a stand-in whose store outlives it, as `omp agent-session` is one. */
class SessionProcess {
	readonly lines: Record<string, unknown>[] = [];
	readonly endpoint = ipcEndpoint(home.path(), `agent-${crypto.randomUUID().slice(0, 8)}`);
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	#wake = Promise.withResolvers<void>();

	constructor(
		options: {
			file?: string;
			fork?: string;
			standIn?: StandInOptions & { slowOpen?: boolean; startFails?: boolean };
		} = {},
	) {
		const config = {
			cwd: home.join("project"),
			sessionDir: home.join("sessions"),
			file: options.file,
			fork: options.fork,
			endpoint: this.endpoint,
			store: home.join("stand-in-store.json"),
			standIn: options.standIn,
		};
		fs.mkdirSync(config.cwd, { recursive: true });
		this.#child = Bun.spawn(["bun", path.join(import.meta.dir, "session-process.ts"), JSON.stringify(config)], {
			cwd: config.cwd,
			env: childEnvironment(),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		void this.#read();
		stops.push(() => this.kill());
	}

	async #read(): Promise<void> {
		for await (const bytes of readLines(this.#child.stdout)) {
			const line: unknown = JSON.parse(new TextDecoder().decode(bytes));
			if (isRecord(line)) this.lines.push(line);
			this.#wake.resolve();
			this.#wake = Promise.withResolvers<void>();
		}
	}

	/** The first line from the process that `matches`, once it came. */
	async line(matches: (line: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
		for (;;) {
			const found = this.lines.find(matches);
			if (found) return found;
			await this.#wake.promise;
		}
	}

	/** A client on its socket once it serves, following the session. */
	async client(): Promise<Client> {
		await this.line(line => "state" in line);
		const client = new Client(this.endpoint);
		stops.push(async () => client.close());
		await client.next(frame => frame.type === "ready");
		await client.call({ type: "negotiate_protocol", protocolVersion: 2 });
		return client;
	}

	/** The transcript's file, as the session tells it. */
	async file(): Promise<string> {
		const told = await this.line(line => typeof line.file === "string");
		return String(told.file);
	}

	/** Tells the stand-in `command`; settles once it is done, before anything more goes on the socket. */
	async tell(command: { mishap: Mishap } | { end: true } | { open: true }): Promise<void> {
		const id = crypto.randomUUID();
		this.#child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		this.#child.stdin.flush();
		await this.line(line => line.told === id);
	}

	/** The process's exit code, once it ended. */
	exited(): Promise<number> {
		return this.#child.exited;
	}

	/** Kills the process at once, as a crash does: nothing of it runs on. */
	async kill(): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
	}
}

/** The user messages of the transcript at `file`, as they are on disk. */
function written(file: string): { submission?: string; text: string }[] {
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line.trim())
		.flatMap(line => {
			const entry: unknown = JSON.parse(line);
			if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) return [];
			const { message } = entry;
			if (message.role !== "user") return [];
			const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
			return [{ ...(typeof message.submission === "string" && { submission: message.submission }), text }];
		});
}

/** The numbers of the inputs each conversation of the stand-in program holds. */
function savedConversations(): string[][] {
	const saved: unknown = JSON.parse(fs.readFileSync(home.join("stand-in-store.json"), "utf8"));
	if (!isRecord(saved) || !isRecord(saved.conversations)) return [];
	return Object.values(saved.conversations).map(inputs =>
		Array.isArray(inputs)
			? inputs.flatMap(input => (isRecord(input) && typeof input.id === "string" ? [input.id] : []))
			: [],
	);
}

/** The numbers of the inputs the stand-in program ever took, in order. */
function takenByProgram(): string[] {
	const saved: unknown = JSON.parse(fs.readFileSync(home.join("stand-in-store.json"), "utf8"));
	if (!isRecord(saved) || !Array.isArray(saved.taken)) return [];
	return saved.taken.flatMap(input => (isRecord(input) && typeof input.id === "string" ? [input.id] : []));
}

const hung = (id: string) => (line: Record<string, unknown>) => line.hung === id;
const isSelect = (frame: Frame) => frame.type === "extension_ui_request" && frame.method === "select";

/** The numbers a follow's snapshot tells as taken. */
function takenIn(answer: Frame): string[] {
	const status = isRecord(answer.data) && isRecord(answer.data.status) ? answer.data.status : {};
	return Array.isArray(status.taken)
		? status.taken.flatMap(item => (isRecord(item) && typeof item.submission === "string" ? [item.submission] : []))
		: [];
}

/** A frame that brings the entry of `submission`: its own, or the answer to a follow whose page holds it. */
const brings = (submission: string) => (frame: Frame) =>
	entryOf(submission)(frame) ||
	(frame.type === "response" &&
		frame.command === "follow" &&
		isRecord(frame.data) &&
		Array.isArray(frame.data.entries) &&
		frame.data.entries.some(entry => entryOf(submission)({ type: "entry", entry })));
const answerTo = (id: string) => (frame: Frame) => frame.type === "response" && frame.id === id;

describe("a session process killed while a message is on its way", () => {
	useHomes();

	it("finds its conversation and writes the message the program had, once", async () => {
		const first = new SessionProcess();
		const client = await first.client();
		await client.call({ type: "follow" });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "First words", submission: "m1" });
		await first.line(hung("m1"));
		const file = await first.file();
		await first.kill();

		const second = new SessionProcess({ file });
		const again = await second.client();
		await again.call({ type: "follow" });
		// The app sends again what it has not seen in the conversation.
		const resent = await again.call({ type: "prompt", message: "First words", submission: "m1" });
		expect(resent.answer.success).toBe(true);
		expect(written(file).filter(message => message.submission === "m1")).toHaveLength(1);
		expect(takenByProgram()).toEqual(["m1"]);
	});

	it("keeps a change made to a waiting message", async () => {
		const first = new SessionProcess();
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "Long job", submission: "m1" });
		await client.next(entryOf("m1"));
		await client.call({ type: "follow_up", message: "Draft", submission: "m2" });
		const edited = await client.call({ type: "edit_queued_message", submission: "m2", message: "Final words" });
		expect(isRecord(edited.answer.data) && edited.answer.data.edited).toBe(true);
		const file = await first.file();
		await first.kill();

		const second = new SessionProcess({ file });
		const again = await second.client();
		await again.call({ type: "follow" });
		await again.next(brings("m2"));
		expect(written(file).find(message => message.submission === "m2")?.text).toBe("Final words");
		expect(takenByProgram()).toEqual(["m1", "m2"]);
	});

	it("asks the user of a message the program cannot tell of, until they answer, across a restart", async () => {
		const standIn = { tellsNoInputs: true };
		const first = new SessionProcess({ standIn });
		const client = await first.client();
		await client.call({ type: "follow" });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "Maybe arrived", submission: "m1" });
		await first.line(hung("m1"));
		const file = await first.file();
		await first.kill();

		// Asked, and kept in `taken` so that no client sends it again by itself.
		const second = new SessionProcess({ file, standIn });
		const asked = await second.client();
		const followed = await asked.call({ type: "follow" });
		expect(takenIn(followed.answer)).toEqual(["m1"]);
		await asked.next(isSelect);
		await second.kill();

		// Still asked after another restart; the answer settles it.
		const third = new SessionProcess({ file, standIn });
		const last = await third.client();
		await last.call({ type: "follow" });
		const question = await last.next(isSelect);
		const [, arrived] = Array.isArray(question.options) ? question.options : [];
		last.send({ type: "extension_ui_response", id: question.id, value: arrived });
		await last.next(entryOf("m1"));
		expect(written(file).filter(message => message.submission === "m1")).toHaveLength(1);
		expect(takenByProgram()).toEqual(["m1"]);
	});

	it("asks again at once a question put away unanswered, and asks when the program cannot start", async () => {
		const standIn = { tellsNoInputs: true };
		const first = new SessionProcess({ standIn });
		const client = await first.client();
		await client.call({ type: "follow" });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "Maybe arrived", submission: "m1" });
		await first.line(hung("m1"));
		const file = await first.file();
		await first.kill();

		// The program does not start: the user is asked all the same.
		const second = new SessionProcess({ file, standIn: { ...standIn, startFails: true } });
		const asked = await second.client();
		await asked.call({ type: "follow" });
		const question = await asked.next(isSelect);
		asked.send({ type: "extension_ui_response", id: question.id, cancelled: true });
		const again = await asked.next(frame => isSelect(frame) && frame.id !== question.id);
		const [sendAgain] = Array.isArray(again.options) ? again.options : [];
		asked.send({ type: "extension_ui_response", id: again.id, value: sendAgain });
		await asked.next(
			frame => isRecord(frame.status) && Array.isArray(frame.status.waiting) && frame.status.waiting.length === 1,
		);
		expect(written(file).filter(message => message.submission === "m1")).toHaveLength(0);
	});

	it("gives each waiting message its own place, whatever left the line before it", async () => {
		const first = new SessionProcess();
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "Long job", submission: "m1" });
		await client.next(entryOf("m1"));
		for (const submission of ["a", "b", "c", "d"])
			await client.call({ type: "follow_up", message: submission, submission });
		await client.call({ type: "remove_waiting_message", submission: "a" });
		await client.call({ type: "remove_waiting_message", submission: "b" });
		await client.call({ type: "follow_up", message: "e", submission: "e" });
		const file = await first.file();
		await first.kill();

		const second = new SessionProcess({ file });
		const again = await second.client();
		await again.call({ type: "follow" });
		for (const submission of ["c", "d", "e"]) {
			await again.next(brings(submission));
			await second.tell({ end: true });
		}
		expect(takenByProgram()).toEqual(["m1", "c", "d", "e"]);
	});

	it("counts no command among the inputs the program holds", async () => {
		const standIn = { keepsNoIds: true };
		const first = new SessionProcess({ standIn });
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "first", submission: "m1" });
		await client.next(entryOf("m1"));
		await first.tell({ end: true });
		await client.call({ type: "prompt", message: "/status" });
		await client.next(frame => frame.type === "entry" && JSON.stringify(frame.entry).includes("/status"));
		await first.tell({ end: true });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "real", submission: "m3" });
		await first.line(hung("m3"));
		const file = await first.file();
		await first.kill();

		// The program holds "first" and "real": the command left nothing there, so "real" arrived and goes not again.
		const second = new SessionProcess({ file, standIn });
		const again = await second.client();
		await again.call({ type: "follow" });
		await again.next(brings("m3"));
		expect(takenByProgram()).toEqual(["m1", "m3"]);
		expect(written(file).filter(message => message.submission === "m3")).toHaveLength(1);
	});

	it("copies a conversation another process runs, as far as it got, and leaves that one as it goes", async () => {
		const standIn = { capabilities: { fork: true } };
		const first = new SessionProcess({ standIn });
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "Done one", submission: "m1" });
		await client.next(entryOf("m1"));
		await first.tell({ end: true });
		await client.call({ type: "prompt", message: "Still running", submission: "m2" });
		await client.next(entryOf("m2"));
		const file = await first.file();

		const copy = new SessionProcess({ fork: file, standIn });
		const other = await copy.client();
		const followed = await other.call({ type: "follow" });
		expect(JSON.stringify(followed.answer)).toContain("Still running");
		await other.call({ type: "prompt", message: "Only in the copy", submission: "m3" });
		await other.next(brings("m3"));
		expect(await copy.file()).not.toBe(file);

		// The first goes on as it was, in its own conversation.
		await first.tell({ end: true });
		await client.call({ type: "prompt", message: "Only in the first", submission: "m4" });
		await client.next(entryOf("m4"));
		const conversations = savedConversations();
		expect(conversations).toContainEqual(["m1", "m2", "m4"]);
		expect(conversations).toContainEqual(["m1", "m2", "m3"]);
		expect(written(file).map(message => message.submission)).toEqual(["m1", "m2", "m4"]);
	});

	it("leaves no session of a copy that failed or was stopped, and makes one that names its own conversation", async () => {
		const standIn = { capabilities: { fork: true } };
		const first = new SessionProcess({ standIn });
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "Runs in the first", submission: "m1" });
		await client.next(entryOf("m1"));
		await client.call({ type: "follow_up", message: "Waits in the first", submission: "m2" });
		const file = await first.file();
		const saved = () => Array.from(new Bun.Glob("*.jsonl").scanSync(path.dirname(file)));

		const refused = new SessionProcess({ fork: file, standIn: { capabilities: { fork: false } } });
		expect(await refused.exited()).not.toBe(0);
		expect(saved()).toEqual([path.basename(file)]);

		const stopped = new SessionProcess({ fork: file, standIn: { ...standIn, forkHangs: true } });
		await stopped.line(line => line.forking === true);
		await stopped.kill();
		expect(saved()).toEqual([path.basename(file)]);

		const copy = new SessionProcess({ fork: file, standIn });
		const other = await copy.client();
		await other.call({ type: "follow" });
		await other.call({ type: "prompt", message: "Only in the copy", submission: "m3" });
		await other.next(brings("m3"));
		expect(saved()).toHaveLength(2);
		// The copy went on in a conversation of its own, with nothing of the first's line.
		expect(savedConversations()).toContainEqual(["m1", "m3"]);
		expect(written(await copy.file()).map(message => message.submission)).toEqual(["m1", "m3"]);
	});

	it("takes a message two clients send at once only once, and keeps the change told last", async () => {
		const first = new SessionProcess({ standIn: { slowOpen: true } });
		const one = await first.client();
		const two = await first.client();
		// Both send the same message while the session settles; only one is taken.
		one.send({ id: "a", type: "prompt", message: "Once", submission: "m1" });
		two.send({ id: "b", type: "prompt", message: "Once", submission: "m1" });
		await first.tell({ open: true });
		await one.next(answerTo("a"));
		await two.next(answerTo("b"));
		await one.call({ type: "follow" });
		await one.next(brings("m1"));
		await two.call({ type: "follow_up", message: "Draft", submission: "m2" });
		one.send({ id: "c", type: "edit_queued_message", submission: "m2", message: "First change" });
		two.send({ id: "d", type: "edit_queued_message", submission: "m2", message: "Second change" });
		await one.next(answerTo("c"));
		await two.next(answerTo("d"));
		const told = await one.call({ type: "get_status" });
		const file = await first.file();
		await first.kill();

		const second = new SessionProcess({ file });
		const again = await second.client();
		await again.call({ type: "follow" });
		await again.next(brings("m2"));
		const words = written(file).find(message => message.submission === "m2")?.text;
		expect(JSON.stringify(told.answer)).toContain(String(words));
		expect(written(file).filter(message => message.submission === "m1")).toHaveLength(1);
		expect(takenByProgram()).toEqual(["m1", "m2"]);
	});

	it("keeps the user's stop across a restart: what waited goes with their next message", async () => {
		const first = new SessionProcess();
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "Long job", submission: "m1" });
		await client.next(entryOf("m1"));
		await client.call({ type: "follow_up", message: "Later", submission: "m2" });
		await client.call({ type: "abort" });
		const file = await first.file();
		await first.kill();

		const second = new SessionProcess({ file });
		const again = await second.client();
		await again.call({ type: "follow" });
		await again.call({ type: "prompt", message: "Now", submission: "m3" });
		await again.next(brings("m3"));
		await second.tell({ end: true });
		await again.next(brings("m2"));
		expect(takenByProgram()).toEqual(["m1", "m3", "m2"]);
	});

	it("opens a conversation in one process alone", async () => {
		const first = new SessionProcess();
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "Mine", submission: "m1" });
		await client.next(entryOf("m1"));
		const file = await first.file();

		const second = new SessionProcess({ file });
		await second.line(line => typeof line.refused === "string");
		expect(await second.exited()).not.toBe(0);
		// The first goes on.
		await client.call({ type: "follow_up", message: "Still here", submission: "m2" });
		await first.tell({ end: true });
		await client.next(entryOf("m2"));
	});

	it("answers a client that comes while it settles what the crash left only once it settled it", async () => {
		const first = new SessionProcess();
		const client = await first.client();
		await client.call({ type: "follow" });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "On its way", submission: "m1" });
		await first.line(hung("m1"));
		const file = await first.file();
		await first.kill();

		// The program is slow to open the conversation: the app's resend comes while the session settles it.
		const second = new SessionProcess({ file, standIn: { slowOpen: true } });
		const again = await second.client();
		again.send({ id: "resend-1", type: "prompt", message: "On its way", submission: "m1" });
		again.send({ id: "follow-1", type: "follow" });
		await second.tell({ open: true });
		const resent = await again.next(answerTo("resend-1"));
		await again.next(answerTo("follow-1"));
		expect(resent.success).toBe(true);
		expect(written(file).filter(message => message.submission === "m1")).toHaveLength(1);
		expect(takenByProgram()).toEqual(["m1"]);
	});

	it("knows the message on its way by its words only among what came after the last one it knows", async () => {
		const standIn = { keepsNoIds: true };
		const first = new SessionProcess({ standIn });
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "continue", submission: "m1" });
		await client.next(entryOf("m1"));
		await first.tell({ end: true });
		await first.tell({ mishap: "hangsBefore" });
		await client.call({ type: "prompt", message: "continue", submission: "m2" });
		await first.line(hung("m2"));
		const file = await first.file();
		await first.kill();

		// The conversation holds one "continue", which the transcript has: the second never arrived, and goes now.
		const second = new SessionProcess({ file, standIn });
		const again = await second.client();
		await again.call({ type: "follow" });
		await again.next(brings("m2"));
		await second.tell({ end: true });
		await second.tell({ mishap: "hangs" });
		await again.call({ type: "prompt", message: "continue", submission: "m3" });
		await second.line(hung("m3"));
		await second.kill();

		// This time it arrived: it is written, and not sent again.
		const third = new SessionProcess({ file, standIn });
		const last = await third.client();
		await last.call({ type: "follow" });
		const resent = await last.call({ type: "prompt", message: "continue", submission: "m3" });
		expect(resent.answer.success).toBe(true);
		expect(written(file).map(message => message.submission)).toEqual(["m1", "m2", "m3"]);
		expect(takenByProgram()).toEqual(["m1", "m2", "m3"]);
	});

	it("settles a message in doubt from before by the conversation once the program is back, and asks no more", async () => {
		const first = new SessionProcess();
		const client = await first.client();
		await client.call({ type: "follow" });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "Held by the program", submission: "m1" });
		await first.line(hung("m1"));
		const file = await first.file();
		await first.kill();

		// The program does not start: the message is in doubt, noted so.
		const second = new SessionProcess({ file, standIn: { startFails: true } });
		const asked = await second.client();
		await asked.call({ type: "follow" });
		await asked.next(isSelect);
		await second.kill();

		// The program is back and holds it: it is written once, and nobody is asked.
		const third = new SessionProcess({ file });
		const last = await third.client();
		await last.call({ type: "follow" });
		await last.next(brings("m1"));
		expect(last.indexOf(isSelect)).toBe(-1);
		expect(written(file).filter(message => message.submission === "m1")).toHaveLength(1);
		expect(takenByProgram()).toEqual(["m1"]);
	});
	it("places by its words a message the user said arrived, once the program is back", async () => {
		const standIn = { keepsNoIds: true };
		const first = new SessionProcess({ standIn });
		const client = await first.client();
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "first", submission: "m0" });
		await client.next(entryOf("m0"));
		await first.tell({ end: true });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "saved", submission: "m1" });
		await first.line(hung("m1"));
		const file = await first.file();
		await first.kill();

		// The program cannot start; the user says the message arrived.
		const second = new SessionProcess({ file, standIn: { ...standIn, startFails: true } });
		const asked = await second.client();
		await asked.call({ type: "follow" });
		const question = await asked.next(isSelect);
		const [, arrived] = Array.isArray(question.options) ? question.options : [];
		asked.send({ type: "extension_ui_response", id: question.id, value: arrived });
		await asked.next(entryOf("m1"));
		await second.kill();

		// The program is back, holding it without its id: it is the message the user said arrived, written once.
		const third = new SessionProcess({ file, standIn });
		const last = await third.client();
		await last.call({ type: "follow" });
		await last.call({ type: "prompt", message: "next", submission: "m2" });
		await last.next(brings("m2"));
		expect(written(file).map(message => message.text)).toEqual(["first", "saved", "next"]);
	});
});
