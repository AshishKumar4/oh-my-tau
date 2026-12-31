/**
 * CONTRACT 3d: a busy session opens at once. A live session runs in a process of its own, so that it can be stopped
 * (SIGSTOP) or keep its thread busy, and the PC opens it as `omp remote` does: through the hub's one link to it, which
 * the list keeps from the session's start.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { MeshPeer } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import type { SessionWatch } from "@oh-my-pi/pi-coding-agent/remote/hub";
import { OpenSession } from "@oh-my-pi/pi-coding-agent/remote/open-session";
import { sessionEndpoint } from "@oh-my-pi/pi-coding-agent/remote/session-endpoint";
import { TempDir } from "@oh-my-pi/pi-utils";
import { until } from "../home/lab";
import { linkTo } from "./wire";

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
	entry?: { id: string; message?: { submission?: string } };
	status?: Record<string, unknown>;
	at: number;
}
const ids = (shown: Shown | undefined) => shown?.entries.map(entry => entry.id);

/** The lines of a transcript. */
function linesOf(file: string): { type: string; id: string; parentId: string | null }[] {
	return fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
}

/** The ids of every message of a transcript, in its order. */
function messagesOf(file: string): string[] {
	return linesOf(file)
		.filter(line => line.type === "message")
		.map(line => line.id);
}

/** The ids of the messages on the branch of a transcript's last line, oldest first. */
function branchOf(file: string): string[] {
	const lines = linesOf(file);
	const byId = new Map(lines.map(line => [line.id, line]));
	const branch: string[] = [];
	for (let line = lines.at(-1); line; line = line.parentId ? byId.get(line.parentId) : undefined)
		if (line.type === "message") branch.unshift(line.id);
	return branch;
}

/**
 * Where the phone heard of its numbered message `submission` (CONTRACT 3c): the frame whose `taken` first lists it,
 * the answer to it, its entry, and the first frame after that no longer lists it, as a client keeps `taken`. A message
 * is never taken for taken back: it was listed before its answer, and its entry came before it left the list.
 */
function heardOf(frames: Frame[], submission: string) {
	const at = { listed: -1, answered: -1, entered: -1, dropped: -1 };
	let taken: unknown[] = [];
	frames.forEach((frame, n) => {
		const whole = frame.command === "follow" ? frame.data : frame.snapshot;
		if (whole) taken = (whole.status.taken as unknown[]) ?? [];
		else if (frame.type === "status" && frame.status && "taken" in frame.status)
			taken = (frame.status.taken as unknown[]) ?? [];
		const isListed = taken.some(item => (item as { submission?: string }).submission === submission);
		if (isListed && at.listed < 0) at.listed = n;
		if (!isListed && at.listed >= 0 && at.dropped < 0) at.dropped = n;
		if (frame.type === "response" && frame.command === "prompt" && at.answered < 0) at.answered = n;
		if (frame.entry?.message?.submission === submission) at.entered = n;
	});
	return {
		...at,
		isTakenBefore: at.listed >= 0 && at.listed < at.answered,
		isEnteredBefore: at.entered >= 0 && at.dropped >= 0 && at.entered < at.dropped,
	};
}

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
	/** The hub's link to the session. */
	readonly link: SessionWatch;

	/** `room`: what the room tells of the session, by default what `live` tells. */
	constructor(live: LiveSession, room: () => MeshPeer = live.room) {
		this.link = linkTo(live.pid);
		this.session = new OpenSession(
			room,
			() => this.link,
			json => (this.frames.push({ ...JSON.parse(json), at: performance.now() }), true),
			() => {},
		);
	}

	/** Once the session answered on the hub's link, as it has long before a phone opens it. */
	async linked(): Promise<void> {
		await until(() => this.link.isLive, "the hub's link");
	}

	close(): void {
		this.session.close();
		this.link.close();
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
		phone.close();
	}, 30_000);

	it("brings what the session wrote after the page and before its answer on the link once", async () => {
		await using live = await LiveSession.start(home.path());
		// The session holds its thread, then writes a message before it reads anything; the hub connects meanwhile.
		live.tell({ do: "busy", ms: 1_500, text: "Meanwhile" });
		expect(await live.next()).toEqual({ busy: true });
		const phone = new Phone(live);
		phone.session.receive({ type: "follow", id: "follow", early: true });
		const follow = await phone.answer("follow");
		expect(ids(follow.data)).toEqual(live.hello);
		expect(follow.data?.status).toMatchObject({ asking: true });
		const meanwhile = await live.ids();

		const now = await until(() => phone.snapshots()[0], "the session's own state");
		expect(now.reset).toBe(false);
		expect(ids(now)).toEqual(meanwhile);
		const after = await live.do({ do: "say", text: "After" });
		await until(() => phone.entries().length === 5, "what came after");
		expect(phone.entries()).toEqual([...live.hello, ...meanwhile, ...after]);
		phone.close();
	}, 30_000);

	it("ends asking with what the room knows when the session goes before it answered on the link", async () => {
		await using live = await LiveSession.start(home.path());
		const phone = new Phone(live);
		process.kill(live.pid, "SIGSTOP");
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect((await phone.answer("follow")).data?.status).toMatchObject({ asking: true });

		// It ends while stopped: the link goes down before the session said anything on it.
		process.kill(live.pid, "SIGKILL");
		const now = await until(() => phone.snapshots()[0], "the end of asking");
		expect(now).toMatchObject({ entries: [], reset: false, status: { sessionId: live.sessionId } });
		expect(now.status.asking).toBeUndefined();
		expect(phone.entries()).toEqual(live.hello);
		phone.close();
	}, 30_000);

	it("opens a session whose thread is held for 5 s at once and whole, and then tells only what changed", async () => {
		await using live = await LiveSession.start(home.path());
		const second = await live.do({ do: "say", text: "Second", cacheRead: 75 });
		const phone = new Phone(live);
		await phone.linked();
		live.tell({ do: "busy", ms: STOPPED_MS, text: "Meanwhile" });
		expect(await live.next()).toEqual({ busy: true });
		const heldAt = performance.now();

		phone.session.receive({ type: "follow", id: "follow", early: true });
		const follow = await phone.answer("follow");
		expect(follow.at - heldAt).toBeLessThan(AT_ONCE_MS);
		// As the session itself would answer: not asking, its status whole, and the page on the branch it told.
		expect(ids(follow.data)).toEqual([...live.hello, ...second]);
		expect(follow.data?.status).toMatchObject({ sessionId: live.sessionId, taken: [], cacheHitPercent: 37.5 });
		expect(follow.data?.status.asking).toBeUndefined();
		expect(phone.frames.find(frame => frame.type === "ready")).toBeDefined();

		// Older pages come from the file meanwhile, and a numbered message waits for the session.
		phone.session.receive({ type: "get_history_page", id: "older", before: second[0] });
		expect(ids((await phone.answer("older")).data)).toEqual(live.hello);
		phone.session.receive({ type: "prompt", id: "prompt", message: "Third", submission: "s1" });
		const meanwhile = await live.ids();
		expect(performance.now() - heldAt).toBeGreaterThan(STOPPED_MS - AT_ONCE_MS);
		expect(await phone.answer("prompt")).toMatchObject({ success: true });
		await until(() => phone.entries().length === 7, "the answer to the prompt");

		// Each entry once, as the file has them, and no conversation anew: only what changed came after the answer.
		expect(phone.entries()).toEqual(messagesOf(live.file));
		expect(phone.entries()).toContain(meanwhile[0]!);
		expect(phone.snapshots()).toEqual([]);
		expect(heardOf(phone.frames, "s1")).toMatchObject({ isTakenBefore: true, isEnteredBefore: true });
		phone.close();
	}, 30_000);

	it("never takes a message for taken back or arrived when the terminal moved to another branch meanwhile", async () => {
		await using live = await LiveSession.start(home.path());
		const left = await live.do({ do: "say", text: "Left" });
		const phone = new Phone(live);
		await phone.linked();
		// Held, then the terminal goes back to the first answer before it reads what the phone sent.
		live.tell({ do: "busy", ms: 2_000, text: "Meanwhile", after: { back: live.hello[1] } });
		expect(await live.next()).toEqual({ busy: true });
		phone.session.receive({ type: "follow", id: "follow", early: true });
		// What the hub knows: the branch the session told before it was held.
		expect(ids((await phone.answer("follow")).data)).toEqual([...live.hello, ...left]);
		phone.session.receive({ type: "prompt", id: "prompt", message: "Right", submission: "r1" });
		await live.ids();

		expect(await phone.answer("prompt")).toMatchObject({ success: true });
		await until(() => phone.entries().length === 4, "the answer on the other branch");
		// The branch anew, then the message on it: listed before its answer, in the conversation before it left the list.
		const [moved] = phone.snapshots();
		expect(moved).toMatchObject({ reset: true });
		expect(phone.entries().slice(0, 2)).toEqual(live.hello);
		expect(heardOf(phone.frames, "r1")).toMatchObject({ isTakenBefore: true, isEnteredBefore: true });
		expect(phone.entries()).toEqual(branchOf(live.file));
		phone.close();
	}, 30_000);

	it("never takes a message for taken back or arrived when the terminal went on with another conversation meanwhile", async () => {
		await using live = await LiveSession.start(home.path());
		const phone = new Phone(live);
		await phone.linked();
		live.tell({ do: "busy", ms: 2_000, text: "Meanwhile", after: "new" });
		expect(await live.next()).toEqual({ busy: true });
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect((await phone.answer("follow")).data?.status).toMatchObject({ sessionId: live.sessionId });
		// Written for the conversation the phone shows, which the terminal leaves before it reads this.
		phone.session.receive({
			type: "prompt",
			id: "prompt",
			message: "For the first one",
			submission: "f1",
			sessionId: live.sessionId,
		});
		await live.ids();

		const answer = await phone.answer("prompt");
		const conversation = await until(
			() => phone.snapshots().find(shown => shown.status.sessionId !== live.sessionId),
			"the other conversation",
		);
		expect(conversation).toMatchObject({ reset: true });
		const heard = heardOf(phone.frames, "f1");
		if (answer.success) {
			// Taken before the terminal left: in the first conversation, which the phone heard before it left the list.
			expect(messagesOf(live.file).length).toBeGreaterThan(2);
			expect(heard).toMatchObject({ isTakenBefore: true, isEnteredBefore: true });
		} else {
			// Read after: refused, never listed, never in a conversation.
			expect(answer).toMatchObject({ success: false });
			expect(heard).toMatchObject({ listed: -1, entered: -1 });
		}
		phone.close();
	}, 30_000);

	it("answers from what the session told on the link, and tells once, in order, what it wrote after", async () => {
		const sessionHome = home.join("session");
		fs.mkdirSync(sessionHome);
		await using live = await LiveSession.start(sessionHome);
		// The PC reaches the session through a relay, which holds what the session says until the test lets it go.
		homedir.mockReturnValue(sessionHome);
		const socket = sessionEndpoint(live.pid);
		homedir.mockReturnValue(home.path());
		await using relay = await Relay.open(sessionEndpoint(live.pid), socket);
		const phone = new Phone(live);
		await phone.linked();
		relay.hold();

		// The session writes on, more than a page, and its word of that waits in the relay.
		const between: string[] = [];
		for (let n = 0; n < 30; n++) between.push(...(await live.do({ do: "say", text: `Between ${n}` })));
		await until(() => between.every(id => relay.heard.includes(`"${id}"`)), "the word of what it wrote");
		phone.session.receive({ type: "follow", id: "follow", early: true });
		const follow = await phone.answer("follow");
		// The page ends where the session's word did, however far its file went on.
		expect(ids(follow.data)).toEqual(live.hello);
		expect(follow.data?.status.asking).toBeUndefined();

		relay.release();
		const after = await live.do({ do: "say", text: "After" });
		await until(() => phone.entries().includes(after.at(-1)!), "what came after");
		expect(phone.entries()).toEqual([...live.hello, ...between, ...after]);
		expect(phone.snapshots()).toEqual([]);
		phone.close();
	}, 30_000);

	it("replaces the page when the session is on another branch than its file's last line", async () => {
		await using live = await LiveSession.start(home.path());
		const left = await live.do({ do: "say", text: "Left" });
		// The terminal steps back to the first answer: its file gains nothing.
		await live.do({ do: "back", to: live.hello[1] });
		const phone = new Phone(live);
		process.kill(live.pid, "SIGSTOP");
		try {
			phone.session.receive({ type: "follow", id: "follow", early: true });
			expect(ids((await phone.answer("follow")).data)).toEqual([...live.hello, ...left]);
		} finally {
			process.kill(live.pid, "SIGCONT");
		}

		const now = await until(() => phone.snapshots()[0], "the session's own state");
		expect(now).toMatchObject({ reset: true, status: { sessionId: live.sessionId } });
		expect(ids(now)).toEqual(live.hello);
		expect(phone.entries()).toEqual(live.hello);
		phone.close();
	}, 30_000);

	it("opens on the branch the session told, not its file's last line", async () => {
		await using live = await LiveSession.start(home.path());
		await live.do({ do: "say", text: "Left" });
		await live.do({ do: "back", to: live.hello[1] });
		const phone = new Phone(live);
		await phone.linked();
		phone.session.receive({ type: "follow", id: "follow", early: true });
		const follow = await phone.answer("follow");
		expect(follow.data).toMatchObject({ reset: true });
		expect(ids(follow.data)).toEqual(live.hello);
		await Bun.sleep(200);
		expect(phone.snapshots()).toEqual([]);
		phone.close();
	}, 30_000);
	it("tells a numbered message the session took while it first answered the link, all in one burst, in its order", async () => {
		const sessionHome = home.join("session");
		fs.mkdirSync(sessionHome);
		await using live = await LiveSession.start(sessionHome);
		homedir.mockReturnValue(sessionHome);
		const socket = sessionEndpoint(live.pid);
		homedir.mockReturnValue(home.path());
		await using relay = await Relay.open(sessionEndpoint(live.pid), socket);
		// All the session says to the hub waits, its answer to the link's follow first.
		relay.hold();
		const phone = new Phone(live);
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect((await phone.answer("follow")).data?.status).toMatchObject({ asking: true });
		phone.session.receive({ type: "prompt", id: "prompt", message: "Taken in the burst", submission: "b1" });
		// The session takes it, answers, writes it and its answer, and lets it go: all of it held.
		await until(
			() => /"command":"prompt"/.test(relay.heard) && relay.heard.includes("An answer"),
			"the turn",
			20_000,
		);
		await Bun.sleep(300);
		relay.release();

		await until(() => phone.entries().length === 4, "the message and its answer");
		expect(heardOf(phone.frames, "b1")).toMatchObject({ isTakenBefore: true, isEnteredBefore: true });
		expect(phone.entries()).toEqual(messagesOf(live.file));
		phone.close();
	}, 30_000);

	it("keeps asking while the room tells of another conversation, and shows that one anew once asking ends", async () => {
		await using live = await LiveSession.start(home.path());
		const room = { ...live.room() };
		const phone = new Phone(live, () => room);
		process.kill(live.pid, "SIGSTOP");
		phone.session.receive({ type: "follow", id: "follow", early: true });
		expect((await phone.answer("follow")).data?.status).toMatchObject({ asking: true });

		// The terminal went on with a conversation not written yet, as the room tells.
		Object.assign(room, { sessionId: "conversation-b", sessionFile: home.join("conversation-b.jsonl") });
		phone.session.peerChanged();
		await Bun.sleep(300);
		expect(phone.snapshots()).toEqual([]);

		// The session ends before it answered: asking ends with the room's conversation, anew.
		process.kill(live.pid, "SIGKILL");
		const now = await until(() => phone.snapshots()[0], "the end of asking");
		expect(now).toMatchObject({ entries: [], reset: true, status: { sessionId: "conversation-b" } });
		expect(now.status.asking).toBeUndefined();
		expect(phone.entries()).toEqual([]);
		phone.close();
	}, 30_000);

	it("without early, answers at once from what the session told, and tells its messages after in their order", async () => {
		const sessionHome = home.join("session");
		fs.mkdirSync(sessionHome);
		await using live = await LiveSession.start(sessionHome);
		homedir.mockReturnValue(sessionHome);
		const socket = sessionEndpoint(live.pid);
		homedir.mockReturnValue(home.path());
		await using relay = await Relay.open(sessionEndpoint(live.pid), socket);
		const phone = new Phone(live);
		await phone.linked();
		phone.session.receive({ type: "follow", id: "first", early: true });
		await phone.answer("first");
		// What the session says to the hub waits, while it takes the message, answers, writes it and lets it go.
		relay.hold();
		phone.session.receive({ type: "prompt", id: "prompt", message: "Before the follow", submission: "w1" });
		await until(
			() => /"command":"prompt"/.test(relay.heard) && relay.heard.includes("An answer"),
			"the turn",
			20_000,
		);
		await Bun.sleep(300);
		phone.session.receive({ type: "follow", id: "again" });
		const again = await phone.answer("again");
		expect(again.data?.status.asking).toBeUndefined();

		relay.release();
		await until(() => phone.entries().length === 4, "the message and its answer");
		expect(heardOf(phone.frames, "w1")).toMatchObject({ isTakenBefore: true, isEnteredBefore: true });
		expect(phone.entries()).toEqual(messagesOf(live.file));
		phone.close();
	}, 30_000);
	it("answers a follow with what the session told when it came, also while a read before it holds the line", async () => {
		const sessionHome = home.join("session");
		fs.mkdirSync(sessionHome);
		await using live = await LiveSession.start(sessionHome);
		homedir.mockReturnValue(sessionHome);
		const socket = sessionEndpoint(live.pid);
		homedir.mockReturnValue(home.path());
		await using relay = await Relay.open(sessionEndpoint(live.pid), socket);
		// An agent's file that cannot be read until the test lets it: a question about it waits that long.
		const pipe = home.join("agent.jsonl");
		expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
		const room = { ...live.room(), agents: [{ id: "agent-1", status: "running" as const, sessionFile: pipe }] };
		const phone = new Phone(live, () => room);
		await phone.linked();
		phone.session.receive({ type: "follow", id: "first", early: true });
		await phone.answer("first");
		relay.hold();
		phone.session.receive({ type: "prompt", id: "prompt", message: "Behind a read", submission: "q1" });
		await until(
			() => /"command":"prompt"/.test(relay.heard) && relay.heard.includes("An answer"),
			"the turn",
			20_000,
		);
		await Bun.sleep(300);

		// A read that waits holds what the phone asked after it; the session's word comes meanwhile.
		phone.session.receive({ type: "get_entry", id: "nowhere", entryId: "nowhere" });
		phone.session.receive({ type: "follow", id: "again", early: true });
		const told = phone.link.told().seq;
		relay.release();
		await until(() => phone.link.told().seq > told + 3, "the session's word");
		// The file ends at once for each reading of it now.
		await until(() => {
			try {
				fs.closeSync(fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
			} catch (error) {
				// No reading of it yet.
				if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error;
			}
			return phone.frames.some(frame => frame.id === "nowhere");
		}, "the read");
		await phone.answer("again");
		await until(() => phone.entries().length === 4, "the message and its answer");
		expect(heardOf(phone.frames, "q1")).toMatchObject({ isTakenBefore: true, isEnteredBefore: true });
		expect(phone.entries()).toEqual(messagesOf(live.file));
		phone.close();
	}, 30_000);
});
