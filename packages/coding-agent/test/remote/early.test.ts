/**
 * CONTRACT 3d: a busy session opens at once. A live session runs in a process of its own, so that it can be stopped
 * (SIGSTOP) or keep its thread busy, and the PC opens it as `omp remote` does.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { MeshPeer } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { OpenSession } from "@oh-my-pi/pi-coding-agent/remote/open-session";
import { sessionEndpoint } from "@oh-my-pi/pi-coding-agent/remote/session-endpoint";
import { TempDir } from "@oh-my-pi/pi-utils";
import { until } from "../home/lab";

const LIVE_SESSION = path.join(import.meta.dir, "fixtures", "live-session.ts");
/** How long the session stays stopped, and how soon the PC answers all the same. */
const STOPPED_MS = 5_000;
const AT_ONCE_MS = 200;

interface Shown {
	entries: { id: string }[];
	reset: boolean;
	hasMore: boolean;
	status: Record<string, unknown>;
	reply?: unknown;
}
/** A frame of the session as the phone gets it, and when it came. */
interface Frame {
	type: string;
	id?: string;
	command?: string;
	success?: boolean;
	data?: Shown;
	snapshot?: Shown;
	entry?: { id: string };
	at: number;
}
const ids = (shown: Shown | undefined) => shown?.entries.map(entry => entry.id);

/** What the session's process answers. */
interface Told {
	file?: string;
	sessionId?: string;
	ids?: string[];
	busy?: boolean;
}

/** The session's process; it answers each command with one line. */
class LiveSession implements AsyncDisposable {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	readonly #lines: AsyncIterator<string>;
	file = "";
	sessionId = "";
	/** The entries of its first message and answer. */
	hello: string[] = [];

	private constructor(home: string) {
		this.#child = Bun.spawn([process.execPath, LIVE_SESSION], {
			env: { ...process.env, HOME: home },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		this.#lines = (async function* (stdout: ReadableStream<Uint8Array>) {
			const decoder = new TextDecoder();
			let buffered = "";
			for await (const chunk of stdout) {
				buffered += decoder.decode(chunk, { stream: true });
				const lines = buffered.split("\n");
				buffered = lines.pop()!;
				yield* lines;
			}
		})(this.#child.stdout);
	}

	static async start(home: string): Promise<LiveSession> {
		const session = new LiveSession(home);
		const { file, sessionId, ids } = await session.next();
		if (!file || !sessionId || !ids) throw new Error("The session told no file");
		Object.assign(session, { file, sessionId, hello: ids });
		return session;
	}

	get pid(): number {
		return this.#child.pid;
	}

	async next(): Promise<Told> {
		const { value, done } = await this.#lines.next();
		if (done) throw new Error(`The session ended: ${this.#child.exitCode ?? this.#child.signalCode}`);
		return JSON.parse(value);
	}

	/** The entries the session tells of next. */
	async ids(): Promise<string[]> {
		const { ids } = await this.next();
		if (!ids) throw new Error("The session told no entries");
		return ids;
	}

	tell(command: object): void {
		this.#child.stdin.write(`${JSON.stringify(command)}\n`);
		this.#child.stdin.flush();
	}

	/** The entries a command wrote. */
	do(command: object): Promise<string[]> {
		this.tell(command);
		return this.ids();
	}

	/** What the room says of it: a session at work in its file. */
	room = (): MeshPeer => ({
		pid: this.pid,
		project: path.dirname(this.file),
		sessionFile: this.file,
		sessionId: this.sessionId,
		status: "idle",
		agents: [],
	});

	async [Symbol.asyncDispose](): Promise<void> {
		this.#child.kill("SIGCONT");
		this.#child.kill("SIGKILL");
		await this.#child.exited;
	}
}

/** Between the PC and a session's socket: passes everything on, or keeps what the session says until let go. */
class Relay implements AsyncDisposable {
	readonly #server: net.Server;
	readonly #held: Buffer[] = [];
	#isHolding = false;
	#pc: net.Socket | undefined;

	private constructor(to: string) {
		this.#server = net.createServer(pc => {
			this.#pc = pc;
			const session = net.createConnection(to);
			pc.on("data", chunk => session.write(chunk));
			session.on("data", chunk => (this.#isHolding ? this.#held.push(Buffer.from(chunk)) : pc.write(chunk)));
			pc.on("close", () => session.destroy());
			session.on("close", () => pc.destroy());
		});
	}

	/** A relay at `at` to the socket `to`. */
	static async open(at: string, to: string): Promise<Relay> {
		const relay = new Relay(to);
		fs.mkdirSync(path.dirname(at), { recursive: true });
		await new Promise<void>(resolve => relay.#server.listen(at, resolve));
		return relay;
	}

	hold(): void {
		this.#isHolding = true;
	}

	/** What the session said while held. */
	get heard(): string {
		return Buffer.concat(this.#held).toString();
	}

	release(): void {
		this.#isHolding = false;
		this.#pc?.write(Buffer.concat(this.#held.splice(0)));
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.#pc?.destroy();
		await new Promise(resolve => this.#server.close(resolve));
	}
}

/** One phone's view of an open session: every frame, when it came. */
class Phone {
	readonly frames: Frame[] = [];
	readonly session: OpenSession;

	constructor(live: LiveSession) {
		this.session = new OpenSession(
			live.pid,
			live.room,
			json => (this.frames.push({ ...JSON.parse(json), at: performance.now() }), true),
			() => {},
		);
	}

	answer(id: string): Promise<Frame> {
		return until(() => this.frames.find(frame => frame.type === "response" && frame.id === id), `the answer ${id}`);
	}

	snapshots(): Shown[] {
		return this.frames.flatMap(frame => frame.snapshot ?? []);
	}

	/** The entries the phone holds now, as a client keeps them: a reset replaces, the rest adds. */
	entries(): string[] {
		let held: string[] = [];
		for (const frame of this.frames) {
			const shown = frame.command === "follow" ? frame.data : frame.snapshot;
			if (shown) held = [...(shown.reset ? [] : held), ...ids(shown)!];
			else if (frame.entry) held.push(frame.entry.id);
		}
		return held;
	}
}

describe.skipIf(process.platform === "win32")("a follow that waits for nothing (CONTRACT 3d)", () => {
	let home: TempDir;
	let homedir: ReturnType<typeof spyOn>;

	beforeEach(() => {
		home = TempDir.createSync("@pi-early-");
		homedir = spyOn(os, "homedir").mockReturnValue(home.path());
	});

	afterEach(() => {
		homedir.mockRestore();
		home.removeSync();
	});

	it("opens a stopped session at once from its file, takes what the phone sends, and goes live once it runs", async () => {
		await using live = await LiveSession.start(home.path());
		const second = await live.do({ do: "say", text: "Second", cacheRead: 75 });
		const phone = new Phone(live);
		process.kill(live.pid, "SIGSTOP");
		const stoppedAt = performance.now();
		try {
			phone.session.receive({ type: "follow", id: "follow", early: true });
			const follow = await phone.answer("follow");
			expect(follow.at - stoppedAt).toBeLessThan(AT_ONCE_MS);
			expect(ids(follow.data)).toEqual([...live.hello, ...second]);
			expect(follow.data?.status).toMatchObject({ sessionId: live.sessionId, asking: true });
			expect(follow.data?.status.taken).toBeUndefined();

			// Older pages come from the file meanwhile, and what the phone sends waits for the session.
			const askedAt = performance.now();
			phone.session.receive({ type: "get_history_page", id: "older", before: second[0] });
			const older = await phone.answer("older");
			expect(older.at - askedAt).toBeLessThan(AT_ONCE_MS);
			expect(ids(older.data)).toEqual(live.hello);
			phone.session.receive({ type: "prompt", id: "prompt", message: "Third" });
			await Bun.sleep(STOPPED_MS - (performance.now() - stoppedAt));
			expect(phone.snapshots()).toEqual([]);
		} finally {
			process.kill(live.pid, "SIGCONT");
		}

		const now = await until(() => phone.snapshots()[0], "the session's own state");
		expect(now).toMatchObject({ entries: [], reset: false, status: { sessionId: live.sessionId, taken: [] } });
		expect(now.status.asking).toBeUndefined();
		// As the terminal's status line has it: 75 of the 200 prompt tokens came from the cache.
		expect(now.status.cacheHitPercent).toBe(37.5);
		expect(await phone.answer("prompt")).toMatchObject({ success: true });
		await until(() => phone.frames.some(frame => frame.type === "entry"), "the prompt's entries");
		await until(() => phone.entries().length === 6, "the answer to the prompt");
		const file = (await Bun.file(live.file).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(line => line.type === "message");
		expect(phone.entries()).toEqual(file.map(line => line.id));
		phone.session.close();
	}, 30_000);

	it("brings what the session wrote after the page and before its answer once", async () => {
		await using live = await LiveSession.start(home.path());
		const phone = new Phone(live);
		// The session holds its thread, then writes a message before it reads the follow.
		live.tell({ do: "busy", ms: 1_500, text: "Meanwhile" });
		expect(await live.next()).toEqual({ busy: true });
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect(ids((await phone.answer("follow")).data)).toEqual(live.hello);
		const meanwhile = await live.ids();

		const now = await until(() => phone.snapshots()[0], "the session's own state");
		expect(now.reset).toBe(false);
		expect(ids(now)).toEqual(meanwhile);
		const after = await live.do({ do: "say", text: "After" });
		await until(() => phone.entries().length === 5, "what came after");
		expect(phone.entries()).toEqual([...live.hello, ...meanwhile, ...after]);
		phone.session.close();
	}, 30_000);

	it("ends asking with what the room knows when the session answers with an error", async () => {
		await using live = await LiveSession.start(home.path());
		// The line, whole in the status, makes the session's answer larger than one frame: it answers with an error.
		await live.do({ do: "crowd", chars: 600_000 });
		const phone = new Phone(live);
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect((await phone.answer("follow")).data?.status).toMatchObject({ asking: true });

		const now = await until(() => phone.snapshots()[0], "the end of asking");
		expect(now).toMatchObject({ entries: [], reset: false, status: { sessionId: live.sessionId } });
		expect(now.status.asking).toBeUndefined();
		expect(phone.entries()).toEqual(live.hello);
		phone.session.close();
	}, 30_000);

	it("tells each line once, in order, that the session wrote after its error and told of after it", async () => {
		const sessionHome = home.join("session");
		fs.mkdirSync(sessionHome);
		await using live = await LiveSession.start(sessionHome);
		await live.do({ do: "crowd", chars: 600_000 });
		// The PC reaches the session through a relay, which holds what the session says until the test lets it go.
		homedir.mockReturnValue(sessionHome);
		const socket = sessionEndpoint(live.pid);
		homedir.mockReturnValue(home.path());
		await using relay = await Relay.open(sessionEndpoint(live.pid), socket);
		relay.hold();
		const phone = new Phone(live);
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect((await phone.answer("follow")).data?.status).toMatchObject({ asking: true });
		await until(() => relay.heard.includes('"command":"follow"'), "the session's answer");

		// The session writes on after its error, more than a page, and its word of that comes behind the error.
		const between: string[] = [];
		for (let n = 0; n < 9; n++) between.push(...(await live.do({ do: "say", text: `Between ${n}` })));
		await until(() => between.every(id => relay.heard.includes(`"${id}"`)), "the word of what it wrote");
		relay.release();
		const now = await until(() => phone.snapshots()[0], "the end of asking");
		expect(now.status.asking).toBeUndefined();
		// The newest page of the file: from then on the file alone tells the conversation, and the session's word of
		// an entry goes unheard.
		const written = [...live.hello, ...between];
		expect(ids(now)).toEqual(written.slice(-now.entries.length));
		const after = await live.do({ do: "say", text: "After" });
		await until(() => phone.entries().includes(after.at(-1)!), "what came after");
		const held = phone.entries();
		expect(held).toEqual([...written, ...after].slice(-held.length));
		expect(held.length).toBeGreaterThanOrEqual(now.entries.length + after.length);
		phone.session.close();
	}, 30_000);

	it("replaces the page when the session is on another branch than its file's last line", async () => {
		await using live = await LiveSession.start(home.path());
		const left = await live.do({ do: "say", text: "Left" });
		// The terminal steps back to the first answer: its file gains nothing.
		await live.do({ do: "back", to: live.hello[1] });
		const phone = new Phone(live);
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect(ids((await phone.answer("follow")).data)).toEqual([...live.hello, ...left]);

		const now = await until(() => phone.snapshots()[0], "the session's own state");
		expect(now).toMatchObject({ reset: true, status: { sessionId: live.sessionId } });
		expect(ids(now)).toEqual(live.hello);
		expect(phone.entries()).toEqual(live.hello);
		phone.session.close();
	}, 30_000);
});
