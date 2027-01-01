/**
 * The session process killed for real while a message is on its way, and started again on its transcript: every
 * message is then in exactly one place, in the conversation, in the line or left to the user, and none goes twice.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { isRecord, readLines } from "@oh-my-pi/pi-utils";
import { Client, entryOf, type Frame, home, stops, useHomes } from "./harness";
import type { Mishap, StandInOptions } from "./stand-in";

setDefaultTimeout(30_000);

/** A session process on a stand-in whose store outlives it, as `omp agent-session` is one. */
class SessionProcess {
	readonly lines: Record<string, unknown>[] = [];
	readonly endpoint = ipcEndpoint(home.path(), `agent-${crypto.randomUUID().slice(0, 8)}`);
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	#wake = Promise.withResolvers<void>();

	constructor(options: { file?: string; standIn?: StandInOptions & { slowOpen?: boolean } } = {}) {
		const config = {
			cwd: home.join("project"),
			sessionDir: home.join("sessions"),
			file: options.file,
			endpoint: this.endpoint,
			store: home.join("stand-in-store.json"),
			standIn: options.standIn,
		};
		fs.mkdirSync(config.cwd, { recursive: true });
		this.#child = Bun.spawn(["bun", path.join(import.meta.dir, "session-process.ts"), JSON.stringify(config)], {
			cwd: config.cwd,
			env: { ...Bun.env, HOME: home.path() },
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

/** The numbers of the inputs the stand-in program ever took, in order. */
function takenByProgram(): string[] {
	const saved: unknown = JSON.parse(fs.readFileSync(home.join("stand-in-store.json"), "utf8"));
	if (!isRecord(saved) || !Array.isArray(saved.taken)) return [];
	return saved.taken.flatMap(input => (isRecord(input) && typeof input.id === "string" ? [input.id] : []));
}

const hung = (id: string) => (line: Record<string, unknown>) => line.hung === id;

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

	it("leaves to the user a message the program cannot tell of", async () => {
		const first = new SessionProcess({ standIn: { tellsNoInputs: true } });
		const client = await first.client();
		await client.call({ type: "follow" });
		await first.tell({ mishap: "hangs" });
		await client.call({ type: "prompt", message: "Maybe arrived", submission: "m1" });
		await first.line(hung("m1"));
		const file = await first.file();
		await first.kill();

		const second = new SessionProcess({ file, standIn: { tellsNoInputs: true } });
		const again = await second.client();
		const followed = await again.call({ type: "follow" });
		const snapshot = isRecord(followed.answer.data) ? followed.answer.data : {};
		// Neither in the conversation nor taken: the app shows it taken back, and the user decides.
		expect(isRecord(snapshot.status) && snapshot.status.taken).toEqual([]);
		expect(written(file).filter(message => message.submission === "m1")).toHaveLength(0);
		expect(takenByProgram()).toEqual(["m1"]);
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
});
