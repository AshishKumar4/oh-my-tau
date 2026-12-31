/** The hub's list of sessions comes from their own sockets at once; the daemon's room only adds to it. */
import { afterEach, beforeEach, describe, expect, it, mock, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { daemonEndpoint } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { Hub, type HubSession } from "@oh-my-pi/pi-coding-agent/remote/hub";
import { sessionEndpoint } from "@oh-my-pi/pi-coding-agent/remote/session-endpoint";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const MEMBER = path.join(import.meta.dir, "fixtures", "room-member.ts");

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for await (const chunk of stream) {
		text += decoder.decode(chunk, { stream: true });
		if (text.includes("\n")) break;
	}
	return text.split("\n", 1)[0] ?? "";
}

/** A session's socket that answers what the hub asks of it, as a terminal session does. */
interface ServedSession {
	stop(): void;
	/** Shows `conversation` from now on; its `get_status` answers wait for `told`. */
	show(conversation: string, told?: Promise<void>): void;
	/** Writes an entry of the conversation, `at` epoch ms. */
	write(message: Record<string, unknown>, at: number): void;
}

/** The transcript a served session keeps for `conversation`. */
const transcriptOf = (cwd: string, conversation: string) => path.join(cwd, `${conversation}.jsonl`);

function serveSession(pid: number, title: string, cwd: string): ServedSession {
	let conversation = `session-${pid}`;
	const entries: object[] = [];
	let told = Promise.resolve();
	const followers = new Set<Bun.Socket<{ pending: string }>>();
	const server = Bun.listen<{ pending: string }>({
		unix: sessionEndpoint(pid),
		socket: {
			open(socket) {
				socket.data = { pending: "" };
			},
			close(socket) {
				followers.delete(socket);
			},
			data(socket, chunk) {
				const lines = (socket.data.pending + chunk.toString()).split("\n");
				socket.data.pending = lines.pop() ?? "";
				for (const line of lines.filter(Boolean)) {
					const request: unknown = JSON.parse(line);
					if (!isRecord(request)) continue;
					const answer = (data?: object) =>
						socket.write(
							`${JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data })}\n`,
						);
					if (request.type === "follow") {
						followers.add(socket);
						answer({ entries, reset: true, hasMore: false, status: { sessionId: conversation, title } });
					} else if (request.type === "get_status") {
						const shown = conversation;
						void told.then(() =>
							answer({ sessionId: shown, sessionName: title, sessionFile: transcriptOf(cwd, shown), cwd }),
						);
					} else answer();
				}
			},
		},
	});
	return {
		stop: () => server.stop(true),
		show(next, answered = Promise.resolve()) {
			conversation = next;
			told = answered;
			for (const socket of followers)
				socket.write(`${JSON.stringify({ type: "status", status: { sessionId: next } })}\n`);
		},
		write(message, at) {
			const entry = { type: "message", id: `e${entries.length}`, timestamp: new Date(at).toISOString(), message };
			entries.push(entry);
			for (const socket of followers) socket.write(`${JSON.stringify({ type: "entry", entry })}\n`);
		},
	};
}

describe.skipIf(process.platform === "win32")("the hub's sessions", () => {
	let home: TempDir;
	let daemon: IsolatedDaemon;
	const stops: (() => void)[] = [];

	beforeEach(async () => {
		home = TempDir.createSync("@pi-hub-sessions-");
		spyOn(os, "homedir").mockReturnValue(home.path());
		daemon = await IsolatedDaemon.create();
		fs.mkdirSync(path.dirname(sessionEndpoint(process.pid)), { recursive: true });
	});

	afterEach(async () => {
		for (const stop of stops.splice(0)) stop();
		await daemon.dispose();
		mock.restore();
		home.removeSync();
	});

	/**
	 * A session process that joins the room as `title` in `/room/project`, with its transcript `sessionFile` if given,
	 * once {@link join} is called.
	 */
	function roomMember(title: string, sessionFile?: string) {
		// The daemon's folder is this test's (`IsolatedDaemon` sets it in `process.env`).
		const child = Bun.spawn(
			[process.execPath, MEMBER, title, "/room/project", ...(sessionFile ? [sessionFile] : [])],
			{
				stdin: "pipe",
				stdout: "pipe",
				env: process.env,
			},
		);
		stops.push(() => child.kill());
		return {
			pid: child.pid,
			alive: () => child.exitCode === null && child.signalCode === null,
			async join() {
				child.stdin.write("join\n");
				await child.stdin.flush();
				daemon.track(Number(await firstLine(child.stdout)));
			},
		};
	}

	function startHub() {
		const hub = new Hub();
		stops.push(() => hub.stop());
		const frames: Record<string, unknown>[] = [];
		const client = hub.connect(text => {
			frames.push(JSON.parse(text));
			return true;
		});
		hub.start();
		/** The answer to `request`, as the client gets it. */
		const ask = async (request: Record<string, unknown>) => {
			const id = crypto.randomUUID();
			client.receive(JSON.stringify({ ...request, id }));
			return waitFor(() => frames.find(frame => frame.t === "result" && frame.id === id), "an answer", 5_000);
		};
		return { hub, frames, client, ask };
	}

	it("lists and serves the sessions of their sockets while the daemon does not answer, and takes the room after", async () => {
		// A daemon that takes the connection and never answers the hello.
		const silent = Bun.listen({ unix: daemonEndpoint(), socket: { data() {} } });
		// The session Beta: it joins the room once told to.
		const other = roomMember("Beta");
		for (const [pid, title] of [
			[process.pid, "Alpha"],
			[other.pid, "Beta"],
		] as const) {
			const session = serveSession(pid, title, home.join(title));
			stops.push(() => session.stop());
		}
		// What a process that ended left behind.
		fs.writeFileSync(sessionEndpoint(2 ** 22 + 1), "");

		const { hub, frames, client } = startHub();
		const listed = (): HubSession[] => hub.sessions().sort((a, b) => a.pid - b.pid);
		await waitFor(() => (listed().length === 2 ? true : undefined), "the sessions of the sockets", 5_000);
		expect(listed().map(({ pid, title, project, controllable }) => ({ pid, title, project, controllable }))).toEqual(
			[
				{ pid: process.pid, title: "Alpha", project: home.join("Alpha"), controllable: true },
				{ pid: other.pid, title: "Beta", project: home.join("Beta"), controllable: true },
			].sort((a, b) => a.pid - b.pid),
		);

		// Opened and followed, its frames come through.
		client.receive(JSON.stringify({ op: "open", pid: other.pid }));
		client.receive(JSON.stringify({ s: other.pid, f: { id: "follow", type: "follow" } }));
		await waitFor(() => (frames.some(frame => frame.s === other.pid) ? true : undefined), "its frames", 5_000);
		expect(frames).not.toContainEqual({ t: "closed", pid: other.pid });

		// The daemon comes, and Beta joins its room.
		silent.stop(true);
		fs.rmSync(daemonEndpoint(), { force: true });
		await other.join();
		await waitFor(() => (hub.peer(other.pid)?.project === "/room/project" ? true : undefined), "the room", 30_000);

		// One row each, and neither left the list meanwhile.
		expect(listed().map(({ pid }) => pid)).toEqual([process.pid, other.pid].sort((a, b) => a - b));
		const gone = frames.flatMap(frame => (frame.t === "sessions" && Array.isArray(frame.gone) ? frame.gone : []));
		expect(gone).toEqual([]);
	});

	it("goes by what the socket says of its conversation, and ends nothing while it and the room disagree", async () => {
		// The room names a transcript: the hub reads it once the socket goes down.
		const roomTranscript = home.join("room.jsonl");
		fs.writeFileSync(roomTranscript, "");
		const beta = roomMember("Beta", roomTranscript);
		const served = serveSession(beta.pid, "Beta", home.join("Beta"));
		stops.push(() => served.stop());
		const { hub, ask } = startHub();
		await beta.join();
		const roomConversation = `session-${beta.pid}`;
		await waitFor(
			() => (hub.peer(beta.pid)?.project === "/room/project" && hub.sessions()[0]?.controllable ? true : undefined),
			"the room and the socket",
			30_000,
		);
		expect(hub.peer(beta.pid)?.sessionFile).toBe(transcriptOf(home.join("Beta"), roomConversation));

		// The terminal shows another conversation; the room, jammed, still names the first.
		const told = Promise.withResolvers<void>();
		served.show("session-other", told.promise);
		await waitFor(() => (hub.peer(beta.pid)?.sessionId === "session-other" ? true : undefined), "the switch", 5_000);
		// Not the first conversation's transcript, until the session says where the other keeps its own.
		expect(hub.peer(beta.pid)?.sessionFile).toBeNull();
		for (const sessionId of [roomConversation, "session-other", undefined]) {
			expect(await ask({ op: "end", pid: beta.pid, ...(sessionId && { sessionId }) })).toMatchObject({
				error: expect.any(String),
			});
		}
		expect(beta.alive()).toBe(true);

		told.resolve();
		await waitFor(
			() =>
				hub.peer(beta.pid)?.sessionFile === transcriptOf(home.join("Beta"), "session-other") ? true : undefined,
			"its transcript",
			5_000,
		);

		// Its socket goes down: what it said last still stands against the room.
		served.stop();
		await waitFor(() => (hub.sessions()[0]?.controllable === false ? true : undefined), "the socket down", 5_000);
		expect(await ask({ op: "end", pid: beta.pid, sessionId: roomConversation })).toMatchObject({
			error: expect.any(String),
		});
		expect(beta.alive()).toBe(true);
	});

	it("tells the final answer to the user's message until it is read on any device or they write again", async () => {
		const session = serveSession(process.pid, "Alpha", home.join("Alpha"));
		stops.push(() => session.stop());
		const start = Date.now();
		const words = (text: string) => [{ type: "text", text }];
		const says = (text: string, stopReason: string, at: number) =>
			session.write({ role: "assistant", content: words(text), stopReason }, at);
		// Answered before any hub kept marks: that is no news.
		session.write({ role: "user", content: words("An old question") }, start - 60_000);
		says("An old answer", "stop", start - 50_000);

		const phone = startHub();
		const mac = startHub();
		const replies = () => [phone, mac].map(({ hub }) => hub.sessions()[0]?.reply?.text);
		await waitFor(
			() => ([phone, mac].every(({ hub }) => hub.sessions()[0]?.controllable) ? true : undefined),
			"the session on both",
			10_000,
		);
		expect(replies()).toEqual([undefined, undefined]);
		// Steps, a turn that broke off, and what an agent's message brought are no answers to the user.
		const at = (seconds: number) => start + seconds * 1000;
		session.write({ role: "user", content: words("What is left?") }, at(1));
		says("I look at the list first.", "toolUse", at(2));
		says("Half a", "aborted", at(3));
		await Bun.sleep(300);
		expect(replies()).toEqual([undefined, undefined]);
		says("Two things are left.", "stop", at(4));
		await waitFor(
			() => (replies().every(text => text === "Two things are left.") ? true : undefined),
			"the answer",
			5_000,
		);
		session.write({ role: "user", attribution: "agent", content: words("A lane is done") }, at(5));
		says("Noted.", "stop", at(6));
		await Bun.sleep(300);
		expect(replies()).toEqual(["Two things are left.", "Two things are left."]);

		// Read on the phone, it is read on the Mac, and for a client that comes later.
		const sessionId = `session-${process.pid}`;
		expect(await phone.ask({ op: "seen", sessionId, at: at(4) })).toMatchObject({ data: {} });
		await waitFor(() => (replies().every(text => text === undefined) ? true : undefined), "read on both", 5_000);
		const later = startHub();
		await waitFor(() => (later.hub.sessions()[0]?.controllable ? true : undefined), "the session there", 10_000);
		expect(later.hub.sessions()[0]?.reply).toBeUndefined();

		// The next answer is news again, and goes once the user writes.
		session.write({ role: "user", content: words("And then?") }, at(7));
		says("Then it is done.", "stop", at(8));
		await waitFor(() => (replies().every(text => text === "Then it is done.") ? true : undefined), "the next", 5_000);
		session.write({ role: "user", content: words("Good") }, at(9));
		await waitFor(() => (replies().every(text => text === undefined) ? true : undefined), "their words", 5_000);
	});

	it("begins again with a session whose socket comes after its watch gave up waiting", async () => {
		const beta = roomMember("Beta");
		const { hub } = startHub();
		await beta.join();
		await waitFor(() => (hub.peer(beta.pid) ? true : undefined), "the room", 30_000);
		// Longer than a watch waits for a socket.
		await Bun.sleep(31_000);
		expect(hub.sessions()[0]?.controllable).toBe(false);

		const served = serveSession(beta.pid, "Beta", home.join("Beta"));
		stops.push(() => served.stop());
		await waitFor(() => (hub.sessions()[0]?.controllable ? true : undefined), "its socket", 5_000);
	});
});
