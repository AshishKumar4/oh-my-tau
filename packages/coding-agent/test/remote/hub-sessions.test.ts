/** The hub's list of sessions comes from their own sockets at once; the daemon's room only adds to it. */
import { afterEach, beforeEach, describe, expect, it, mock, setDefaultTimeout, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { daemonEndpoint } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { homeRows } from "@oh-my-pi/pi-natives";
import {
	agentSessionEndpoint,
	agentSessionsDir,
	forgetAgentSession,
	tellAgentSession,
} from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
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
	/** Tells its followers that `status` changed; null takes a field away. */
	tell(status: Record<string, unknown>): void;
	/** Tells an entry of the conversation, `at` epoch ms, and writes it into its transcript, `late` ms later if given. */
	write(message: Record<string, unknown>, at: number, late?: number): void;
	readonly leaf: string;
	/** Goes on from an earlier entry, as `/tree` does: its file says so only with the next entry. */
	stepBack(leaf?: string): void;
	readonly sessionId: string;
}

/** The transcript a served session keeps for `conversation`. */
const transcriptOf = (cwd: string, conversation: string) => path.join(cwd, `${conversation}.jsonl`);

function serveSession(pid: number, title: string, cwd: string, endpoint = sessionEndpoint(pid)): ServedSession {
	let conversation = `session-${pid}`;
	const entries: { id: string }[] = [];
	let written = 0;
	let told = Promise.resolve();
	const followers = new Set<Bun.Socket<{ pending: string }>>();
	const server = Bun.listen<{ pending: string }>({
		unix: endpoint,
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
						answer({
							entries: entries.slice(-12),
							reset: true,
							hasMore: entries.length > 12,
							status: { sessionId: conversation, title },
						});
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
			this.tell({ sessionId: next });
		},
		tell(status) {
			for (const socket of followers) socket.write(`${JSON.stringify({ type: "status", status })}\n`);
		},
		get sessionId() {
			return conversation;
		},
		get leaf() {
			return entries.at(-1)?.id ?? "";
		},
		stepBack(leaf) {
			entries.splice(entries.findIndex(({ id }) => id === leaf) + 1);
			const snapshot = {
				entries: entries.slice(-12),
				reset: true,
				hasMore: entries.length > 12,
				status: { sessionId: conversation, title },
			};
			for (const socket of followers) socket.write(`${JSON.stringify({ type: "snapshot", snapshot })}\n`);
		},
		write(message, at, late) {
			const [timestamp, id] = [new Date(at).toISOString(), `e${written++}`];
			const entry = { type: "message", id, parentId: entries.at(-1)?.id ?? null, timestamp, message };
			entries.push(entry);
			fs.mkdirSync(cwd, { recursive: true });
			const append = () => fs.appendFileSync(transcriptOf(cwd, conversation), `${JSON.stringify(entry)}\n`);
			if (late === undefined) append();
			else setTimeout(append, late);
			// What a client hears has less: not who wrote in the user's voice.
			const { sentBy: _, ...told } = message;
			for (const socket of followers)
				socket.write(`${JSON.stringify({ type: "entry", entry: { ...entry, message: told } })}\n`);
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

	it("lists and serves the sessions of other agents by their agent, and lets them go with their end", async () => {
		const [codex, ended] = [roomMember("Gamma"), roomMember("Delta")];
		const tell = (pid: number, agent: string, title: string, running: number) =>
			tellAgentSession({
				pid,
				agent,
				title,
				sessionId: `session-${pid}`,
				sessionFile: null,
				project: home.join(title),
				status: "idle",
				agents: Array.from({ length: running }, (_, at) => ({ id: `A${at}`, status: "running", sessionFile: "" })),
			});
		await tell(codex.pid, "codex", "Gamma", 2);
		await tell(ended.pid, "agy", "Delta", 0);
		// One that crashed left its state behind, and its process number went to another program.
		const reused = roomMember("Epsilon");
		await tell(reused.pid, "pi", "Crashed", 0);
		const left = path.join(agentSessionsDir(), `${reused.pid}.json`);
		fs.writeFileSync(
			left,
			JSON.stringify({ ...JSON.parse(fs.readFileSync(left, "utf8")), startedAt: Date.now() - 86_400_000 }),
		);
		stops.push(() => session.stop());
		const session = serveSession(codex.pid, "Gamma", home.join("Gamma"), agentSessionEndpoint(codex.pid));

		const { hub, frames, client } = startHub();
		const listed = () =>
			hub
				.sessions()
				.map(({ agent, title, controllable, runningAgents }) => ({ agent, title, controllable, runningAgents }));
		await waitFor(() => (listed().some(({ controllable }) => controllable) ? true : undefined), "its socket", 5_000);
		expect(listed().sort((a, b) => (a.agent === "codex" ? -1 : b.agent === "codex" ? 1 : 0))).toEqual([
			{ agent: "codex", title: "Gamma", controllable: true, runningAgents: 2 },
			// Its process runs, and serves nothing yet.
			{ agent: "agy", title: "Delta", controllable: false, runningAgents: 0 },
		]);
		client.receive(JSON.stringify({ op: "open", pid: codex.pid }));
		client.receive(JSON.stringify({ s: codex.pid, f: { id: "follow", type: "follow" } }));
		await waitFor(() => (frames.some(frame => frame.s === codex.pid) ? true : undefined), "its frames", 5_000);

		process.kill(ended.pid);
		await waitFor(() => (listed().length === 1 ? true : undefined), "the end of the process", 5_000);
		await forgetAgentSession(codex.pid);
		await waitFor(() => (listed().length === 0 ? true : undefined), "the end of the session", 5_000);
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

	it("lists a session as working while its agents or its commands do after its turn, and ready once they end", async () => {
		const session = serveSession(process.pid, "Alpha", home.join("Alpha"));
		stops.push(() => session.stop());
		const { hub } = startHub();
		await waitFor(() => (hub.sessions()[0]?.controllable ? true : undefined), "the session's socket", 5_000);
		// Every client lists it by the core's rule, as Home does.
		const until = async (section: string, quiet?: string) => {
			await waitFor(
				() => {
					const [row] = homeRows(JSON.stringify(hub.sessions()), "[]", home.path());
					return row?.section === section && (quiet === undefined || row.quiet === quiet) ? true : undefined;
				},
				`${section}: ${quiet}`,
				5_000,
			);
		};
		await until("ready");

		session.tell({ jobs: 2 });
		await until("working", "2 commands running");
		expect(hub.sessions()[0]).toMatchObject({ status: "idle", runningJobs: 2 });
		session.tell({ agents: [{ id: "Scout", name: "scout", status: "running" }], jobs: 1 });
		await until("working", "1 agent working, 1 command running");
		session.tell({ agents: [{ id: "Scout", name: "scout", status: "completed" }], jobs: null });
		await until("ready");
		expect(hub.sessions()[0]?.runningJobs).toBeUndefined();
	});

	it("tells the final answer to the user's message until it is read on any device or they write again", async () => {
		const session = serveSession(process.pid, "Alpha", home.join("Alpha"));
		stops.push(() => session.stop());
		const start = Date.now();
		const words = (text: string) => [{ type: "text", text }];
		const asks = (text: string, at: number, more: object = {}) =>
			session.write({ role: "user", content: words(text), attribution: "user", ...more }, at);
		const says = (text: string, stopReason: string, at: number, more?: { late: number }) =>
			session.write({ role: "assistant", content: words(text), stopReason }, at, more?.late);
		// Answered before any hub kept marks: that is no news.
		asks("An old question", start - 60_000);
		says("An old answer", "stop", start - 50_000);
		// Asked before, and answered after: that is.
		asks("A question from before", start - 40_000);

		const phone = startHub();
		const mac = startHub();
		const replies = () => [phone, mac].map(({ hub }) => hub.sessions()[0]?.reply?.text);
		const both = (text: string | undefined) => async () => {
			await waitFor(() => (replies().every(reply => reply === text) ? true : undefined), `${text} on both`, 5_000);
		};
		await waitFor(
			() => ([phone, mac].every(({ hub }) => hub.sessions()[0]?.controllable) ? true : undefined),
			"the session on both",
			10_000,
		);
		await Bun.sleep(300);
		expect(replies()).toEqual([undefined, undefined]);
		const at = (seconds: number) => start + 60_000 + seconds * 1000;
		says("Its answer.", "stop", at(0));
		await both("Its answer.")();
		// Steps, and a turn that broke off, are no answers.
		asks("What is left?", at(1));
		says("I look at the list first.", "toolUse", at(2));
		says("Half a", "aborted", at(3));
		await Bun.sleep(300);
		expect(replies()).toEqual([undefined, undefined]);
		says("Two things are left.", "stop", at(4));
		await both("Two things are left.")();
		// What an agent, or a supervisor in the user's voice, wrote brings no answer to the user, and takes none away.
		asks("A lane is done", at(5), { attribution: "agent" });
		says("Noted.", "stop", at(6));
		asks("Go on", at(6.2), { sentBy: "supervisor" });
		says("I go on.", "stop", at(6.4));
		// A client that comes now finds it, however far up the question is.
		for (let step = 0; step < 40; step++) says(`Step ${step}`, "toolUse", at(6.5));
		const late = startHub();
		await waitFor(
			() => (late.hub.sessions()[0]?.reply?.text === "Two things are left." ? true : undefined),
			"the answer for one that comes later",
			10_000,
		);
		expect(replies()).toEqual(["Two things are left.", "Two things are left."]);

		// Read on the phone, it is read on the Mac, and for a client that comes later still.
		const { sessionId } = session;
		expect(await phone.ask({ op: "seen", sessionId, at: at(4) })).toMatchObject({ data: {} });
		await both(undefined)();
		const later = startHub();
		await waitFor(() => (later.hub.sessions()[0]?.controllable ? true : undefined), "the session there", 10_000);
		await Bun.sleep(300);
		expect(later.hub.sessions()[0]?.reply).toBeUndefined();

		// The next answer is news again, and goes once the user writes.
		asks("And then?", at(7));
		says("Then it is done.", "stop", at(8));
		await both("Then it is done.")();
		asks("Good", at(9));
		await both(undefined)();
		// Two devices mark at once: neither mark is lost.
		says("Thanks.", "stop", at(10));
		await both("Thanks.")();
		await Promise.all([
			phone.ask({ op: "seen", sessionId, at: at(10) }),
			mac.ask({ op: "seen", sessionId: "another", at: at(10) }),
		]);
		const kept = fs.readFileSync(path.join(home.path(), ".omp", "remote", "read.jsonl"), "utf8");
		expect(
			kept
				.trim()
				.split("\n")
				.slice(-2)
				.map(line => JSON.parse(line).sessionId)
				.sort(),
		).toEqual([sessionId, "another"].sort());

		// The user steps back before an answer nobody read: it is on a branch the session left, whatever its file ends with.
		asks("One more", at(11));
		const before = session.leaf;
		asks("Which one?", at(12));
		says("The left one.", "stop", at(13));
		await both("The left one.")();
		session.stepBack(before);
		await both(undefined)();
		// Its file lags behind what it tells, as a new session's does until its first reply.
		says("The right one.", "stop", at(14), { late: 1_000 });
		await both("The right one.")();

		// Back to before the first message: a branch of nothing has no answer, though the file still has one.
		session.stepBack();
		await both(undefined)();

		// Another conversation of the same process has none of it.
		session.show("session-other");
		await waitFor(
			() => (phone.hub.sessions()[0]?.sessionId === "session-other" ? true : undefined),
			"the switch",
			5_000,
		);
		expect(phone.hub.sessions()[0]?.reply).toBeUndefined();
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
