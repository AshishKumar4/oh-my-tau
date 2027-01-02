/**
 * What a client reaches, all on one connection: every live session of this user with the question it waits on, the
 * sessions it opens, and the usage, settings and work of this PC. A phone comes through the gateway; a client on this
 * computer, or through SSH, through `omp remote stdio`. `docs/remote-protocol.md` is the reference.
 *
 *   hub    {t:"ready", name, v, features, home}      first, after the gateway's handshake; a client uses only the
 *                                                    features named there
 *   hub    {t:"sessions", sessions}                  on connect, then {t:"sessions", changed?, gone?} with what differs,
 *                                                    and {t:"sessions", theme: {dark?, light?}} with the terminal's themes
 *   phone  {id, op:"usage" | "recent" | "settings"}  {id, op:"agents"}               {id, op:"stats", range?: "24h" | "7d" | "30d" | "all"}
 *          {id, op:"unpin", pid, at}                 drops what was pinned at that time for the session's agents
 *          {id, op:"answer", pid, response}          {id, op:"start", cwd, agent? | sessionId? | fork?} {id, op:"end", pid}
 *          {id, op:"folders", path}                  the folders that continue a path typed so far, to start in
 *          {id, op:"set", setting, value | null}     {id, op:"hold", provider, credentialId, held, until?, family?}
 *                                                    {id, op:"unblock" | "use" | "signOut", provider, credentialId}
 *          {id, op:"providers"}                      the providers an account can be added of, as /login offers them
 *          {id, op:"add", provider, how:"signIn" | "key", accepted?, own?, key?} answers {signIn} at once; the steps
 *                                                    of /login's sign-in come as {t:"signIn", signIn, n, step}; a step
 *                                                    that asks is answered by {id, op:"signInReply", signIn, n, text},
 *          {id, op:"signInCancel", signIn}           and this gives it up
 *          {id, op:"signIn", add?, accepted?} answers {warning} until the user accepts it, then {id, url}: the phone
 *                                                    opens it, and sends what Google shows there with
 *          {id, op:"signInCode", signIn, code}
 *   hub    {t:"result", id, data} | {t:"result", id, error}
 *   hub    {t:"ping", n}                             over stdio, once the client sent {op:"pong", n:0}: it answers
 *   phone  {op:"pong", n}                            each as it reads it, and the line is shared as `outbox.ts` says
 *
 *   phone  {op:"open", pid} | {op:"close", pid}      open and close a session; its conversation is read from its
 *                                                    transcript, the rest goes over its socket
 *   phone  {id, op:"list" | "read" | "stop" | "stat" | "watch" | "unwatch", ...}   the computer's files (`files.ts`)
 *   both   {s: pid, f: frame}                        its frames
 *   hub    {t:"closed", pid}                         it ended, or could not be opened
 */
import { createConnection, type Socket } from "node:net";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { scheduler } from "node:timers/promises";
import { agentOffers } from "@oh-my-pi/agents/known";
import { AGY_PROVIDER } from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import * as path from "node:path";
import { getInstallId, getLogsDir, isRecord, logger, Snowflake, toError } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { daemonClient, openTunnel } from "../daemon/client";
import { GLOBAL_SCOPE } from "../daemon/protocol";
import { foldersAt } from "../home/folders";
import { tmuxWorkspace } from "../home/tmux";
import { InputStream, type Recipient, type Ticket } from "../home/input-stream";
import { CHANGED, ChangedError } from "../home/tmux-server";
import { type Answer, isSamePane, type PaneRef } from "../home/workspace";
import type { ToldEntry } from "../session/branch-file";
import { answerToUser } from "../session/conversation";
import { NO_PINS, type Pin, PinBoard } from "../session/pin-board";
import { USER_TURN_CUSTOM_TYPES } from "../session/transcript/messages";
import { askToSupervise } from "../supervisor/session-link";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	lineReader,
	type MeshDown,
	type MeshPeer,
	RejoinBackoff,
} from "../irc/mesh-protocol";
import type {
	RpcExtensionUIRequest,
	RpcFollowFrame,
	RpcFollowSnapshot,
	RpcFollowStatus,
	RpcSessionStatus,
} from "../modes/rpc/rpc-types";
import { RpcFrameDecoder } from "../modes/rpc/rpc-frame";
import { isClosedTodo } from "../tools/details/todo";
import { parseHtmlForm } from "../tools/html-form/parse";
import { nameCard } from "../utils/title-card";
import { type ProcessTerminal, processTerminals } from "../utils/process-terminals";
import type * as AccountsModule from "./accounts";
import type * as Pc from "./pc";
import type { AgyAccounts } from "./agy";
import { pcName } from "./identity";
import { type LinkListener, RunningReply, type SessionLink, type Told } from "./link";
import { cut } from "./compact";
import { Files, plain, resolvePath } from "./files";
import { OpenSession, runningReply } from "./open-session";
import { type How, mergeChanges } from "./outbox";
import { ReadMarks } from "./read-marks";
import { agentSessionEndpoint, agentSessions, type AgentSessionState, isAgentSessionRunning } from "./agent-sessions";
import { sessionEndpoint, sessionEndpointPids } from "./session-endpoint";
import { paneNamed, Terminals } from "./terminals";
import { pictureAt, pictureIn } from "./picture";
import { Transcript } from "./transcript";
import { bytesOf, isCount, PaneView, STEP_MS, TOO_MUCH, typedOf, type ViewName, WAITING_INPUT } from "./view";

/** What the hub can do beyond the sessions, by name; a client uses only what is named here. */
const FEATURES: readonly string[] = [
	"terminals",
	"input-stream",
	"folders",
	"supervise",
	"accounts",
	"replies",
	"agents",
	"files",
	"pins",
	"pictures",
];

/** More folders than these are not looked through on a small screen: typing on narrows them. */
const FOLDERS_LIMIT = 200;

/** The longest name a client may give a view: what frames carry beside a paste stays small. */
const VIEW_NAME_CHARS = 256;

function isViewName(value: unknown): value is ViewName {
	return (
		(typeof value === "string" && value.length <= VIEW_NAME_CHARS) ||
		(typeof value === "number" && Number.isFinite(value))
	);
}

/** The first frame on every transport; `home` lets a client show paths as `~/…`, which stay absolute on the wire. */
export function readyFrame(): {
	t: "ready";
	name: string;
	v: 1;
	features: readonly string[];
	home: string;
	machine: string;
} {
	// The same under every name and address the computer is reached by; the id itself is for the accounts' services.
	const machine = new Bun.CryptoHasher("sha256").update(`omp remote ${getInstallId()}`).digest("hex").slice(0, 32);
	return { t: "ready", name: pcName(), v: 1, features: FEATURES, home: os.homedir(), machine };
}

const CHANGE_DELAY_MS = 150;
/** How often the hub looks which sessions have a socket and which processes ended. */
const PEER_CHECK_MS = 1_000;
/** A line changes with every word; a list is read more slowly than that. */
const LINE_DELAY_MS = 1500;
/** The frames after which a session's pins are read again: what it tells of itself, and what a command put out. */
const PIN_NEWS = new Set(["status", "snapshot", "response", "command_output"]);
const LINE_CHARS = 140;
/** How much of an answer an alert can show. */
const REPLY_CHARS = 400;
/** How soon a file is looked at again for an entry its session told, and how seldom at last. */
const BEHIND_MS = 200;
const BEHIND_MOST_MS = 5_000;
const TERMINALS_MS = 15_000;
const OUTPUT_LINES = 2;
/** A session joins the room before its socket is up; one that never opens it is of an older build. */
const SOCKET_WAIT_MS = 30_000;
const SOCKET_RETRY_MS = 500;

type Dialog = Extract<RpcExtensionUIRequest, { method: "select" | "editor" | "form_fields" }>;

export interface HubSession {
	pid: number;
	/** The agent it runs, such as `codex`; absent for Omoi Agent. */
	agent?: string;
	sessionId?: string;
	/** What the owner calls it: the name of its tmux window. */
	name?: string;
	/** The terminal it runs on, such as `/dev/pts/7`; in tmux, the terminal of one of its window's panes. */
	tty?: string;
	/** What it is about, headed by that name. */
	title?: string;
	project: string;
	cwd?: string;
	status: "asking" | "working" | "idle";
	/** The request the session waits on, as the session's own connection would carry it. */
	dialog?: Dialog;
	/** What it does now, or the last thing it said. */
	line?: string;
	/** The tool behind {@link line}, or `thinking` or `writing`; absent at rest. */
	doing?: string;
	/** The end of what its command puts out. */
	output?: string;
	model?: string;
	contextPercent?: number;
	cost?: number;
	/** Todos done, and all of them. */
	todos?: [done: number, all: number];
	todo?: string;
	/** Running agents. */
	agents?: { id: string; name: string }[];
	/** Epoch ms of the last change of `status`. */
	since: number;
	runningAgents: number;
	/** Background commands it started and waits on; absent for none, and from a session of an older build. */
	runningJobs?: number;
	/** It takes a name live (`name_session`); a session of an older build takes its window's name when it starts again. */
	canName?: boolean;
	/** Why its last turn failed. */
	problem?: string;
	/** The question it asks in its terminal only. */
	asks?: string;
	/** False for a session of an older build, which can be read but not written to. */
	controllable: boolean;
	/** The conversation (`sessionId`) that supervises it. */
	supervisedBy?: string;
	/** Its final answer to the user's last message, until they read it on any device or write again (CONTRACT 3f). */
	reply?: Reply;
}

/** When a session answered, and how the answer begins. */
export interface Reply {
	at: number;
	text: string;
}

/** How a command went: where tmux has the keys after it, or why it did not run. */
type Outcome = { answer: Answer } | { error: string };

/** Where tmux has the keys, as the wire names it. */
function placeOf({ terminal, pane }: Answer): { terminal: string; pane: { id: string; pid: number } } {
	return { terminal, pane: { id: pane.id, pid: pane.pid } };
}

/**
 * Sends to the phone; false while more than the network takes is waiting. `stream` names what the frame keeps its
 * order within (a session, a view, the list); with `merge`, a change of a list that still waits takes this one in.
 */
export type Send = (text: string, stream: string, how?: How) => boolean;

/**
 * What a transport that orders frames is told besides them: the streams the phone follows ahead of need; when a
 * stream that sends much has nothing waiting there, so that it sends the next of its pieces at the line's pace; and the
 * pongs a client sends as frames, where the transport has no pings of its own (`outbox.ts`).
 */
export interface Ahead {
	later(stream: string, later: boolean): void;
	pong(mark: number): void;
}

const mergeSessions = mergeChanges("pid");
const mergeTerminals = mergeChanges("id");

/** The stream a frame of the hub keeps its order within, and how it goes besides. */
function streamOf(frame: Record<string, unknown>): { stream: string; how?: How } {
	if (typeof frame.s === "number") return { stream: `s:${frame.s}` };
	// A list or a file goes in pieces of its own: nothing else waits behind them.
	if (frame.t === "list" || frame.t === "read") return { stream: `f:${String(frame.id)}` };
	// A session's end goes before anything after it: the list that follows may tell where it went on.
	if (frame.t === "closed") return { stream: `s:${frame.pid}`, how: { barrier: true } };
	if (frame.v !== undefined) return { stream: `v:${frame.v}`, how: { urgent: true } };
	// The whole list is the base the changes after it build on: it is never merged.
	if (frame.t === "sessions") return { stream: "list", how: frame.sessions ? undefined : { merge: mergeSessions } };
	// With the answers: the answer to `terminals` is the base its changes build on.
	if (frame.t === "terminals") return { stream: "main", how: { merge: mergeTerminals } };
	return { stream: "main" };
}

/** Sessions one phone may have open at a time. */
const MAX_OPEN = 8;
/**
 * History answers that may wait for a client's transport to take more: a client that asks more meanwhile hears that
 * it should wait. Each answer holds 500 lines at most.
 */
const LINES_WAITING = 64;
/**
 * Views one client may have open at a time. Each is a tmux control client, about 2 MB of its own, and holds the
 * pane's screen and history here, about 3 MB at 100 columns with a full history: enough for every pane of a few
 * split windows at once.
 */
const MAX_VIEWS = 32;

/**
 * One connected client. What it does in its views goes into one stream, in the order it came (CONTRACT 3b): typing
 * goes to the pane of its view; what comes behind a command of its own whose outcome it had not seen goes where tmux
 * has the keys after that command, in whatever window. Commands of other clients never redirect it.
 */
export class HubClient {
	readonly #hub: Hub;
	readonly #send: Send;
	readonly #open = new Map<number, OpenSession>();
	readonly #views = new Map<ViewName, PaneView>();
	readonly #stream: InputStream<PaneView>;
	/** The newest command the client numbered, which what comes behind it unseen follows. */
	#latest: { n: number; ticket: Ticket } | undefined;
	/** Bytes of the client's commands in the stream, until they ran: the stream counts what it delivers. */
	#commandBytes = 0;
	/**
	 * Commands that run, or ran and whose outcome was not told yet, within a step of starting: the views hold their
	 * steps meanwhile, so that none shows what a command did before the client heard how it went. One that runs
	 * longer, as a `run-shell` of a script, holds them no more: the screen is never more than a step late.
	 */
	#holds = 0;
	/** Answers of history lines that wait for the transport to take more, as the steps of views do. */
	readonly #lines: (() => void)[] = [];
	#closed: Promise<void> | undefined;
	#flowing = true;
	readonly #ahead: Ahead | undefined;
	readonly #files: Files;

	constructor(hub: Hub, send: Send, ahead?: Ahead) {
		this.#hub = hub;
		this.#send = send;
		this.#ahead = ahead;
		this.#files = new Files({
			send: (frame, sent) => (sent ? this.step(frame, sent) : this.send(frame)),
			flowing: () => this.#flowing,
		});
		this.#stream = new InputStream<PaneView>(
			pane => hub.workspace.port(pane),
			view => view.dropped(),
		);
	}

	get holding(): boolean {
		return this.#holds > 0 || (!this.#ahead && !this.#flowing);
	}

	/** Bytes that wait to reach the panes, or to run on them. */
	get #waiting(): number {
		return this.#stream.waiting + this.#commandBytes;
	}

	/**
	 * Runs `command` in the stream, on the pane `to` resolves to. `told` hears how it went, and must tell the client at
	 * once: the steps that show what it did go only after that.
	 */
	#run(command: string, to: Recipient, view: PaneView, told: (outcome: Outcome) => void): Ticket {
		const bytes = Buffer.byteLength(command);
		this.#commandBytes += bytes;
		let release: (() => void) | undefined;
		const run = (pane: PaneRef, signal: AbortSignal) => {
			this.#holds++;
			const timer = setTimeout(() => release?.(), STEP_MS);
			release = () => {
				release = undefined;
				clearTimeout(timer);
				this.#holds--;
				for (const each of this.#views.values()) each.released();
			};
			return this.#hub.workspace.port(pane).run(command, pane, signal);
		};
		const ticket = this.#stream.act(run, to, view);
		ticket.ran
			.then(
				(answer): Outcome => ({ answer }),
				(error: unknown): Outcome => ({ error: error instanceof ChangedError ? CHANGED : toError(error).message }),
			)
			.then(outcome => {
				this.#commandBytes -= bytes;
				told(outcome);
				release?.();
			});
		return ticket;
	}

	send(frame: Record<string, unknown>): void {
		const { stream, how } = streamOf(frame);
		this.#sendText(JSON.stringify(frame), stream, how);
	}

	/** A frame of a stream that sends one after the other, as a view's steps; `sent` is called once it is on its way. */
	step(frame: Record<string, unknown>, sent: () => void): void {
		const { stream, how } = streamOf(frame);
		this.#sendText(JSON.stringify(frame), stream, { ...how, sent });
		// A transport without an outbox has each frame at once, and says with it whether it takes more.
		if (!this.#ahead) queueMicrotask(sent);
	}

	/**
	 * What the user did in `view`, in order: each item to the pane they saw there, or behind the newest command whose number
	 * is above `seen`, the last one whose outcome the user could see. A client without `seen` numbers no commands. `done`
	 * hears once all of it went out, was answered or was dropped.
	 */
	input(view: PaneView, input: readonly unknown[], seen: unknown, done: () => void): void {
		for (const item of input) {
			if (!isRecord(item)) continue;
			if (this.#waiting + bytesOf(item) > WAITING_INPUT) return view.tooMuch();
			const latest = this.#latest;
			const to: Recipient =
				latest && typeof seen === "number" && seen < latest.n ? { behind: latest.ticket } : { pane: view.seen };
			if (typeof item.c === "string") {
				if (item.c && isCount(item.n)) this.#numbered(view, item.c, item.n, to);
				continue;
			}
			const typed = typedOf(item);
			if (typed) this.#stream.input(typed, to, view);
		}
		this.#stream.mark(done, { pane: view.seen }, view);
	}

	/** Runs command `n` of the client; it hears the outcome at once, in a frame of its own, while the view is open. */
	#numbered(view: PaneView, command: string, n: number, to: Recipient): void {
		const ticket = this.#run(command, to, view, outcome => {
			if (!view.open || this.#views.get(view.v) !== view) return;
			this.send({ v: view.v, ran: "answer" in outcome ? { n, ...placeOf(outcome.answer) } : { n, ...outcome } });
		});
		this.#latest = { n, ticket };
	}

	/** Settles once all the stream took so far went out, was answered or was dropped. */
	idle(): Promise<void> {
		return this.#stream.idle();
	}

	#sendText(text: string, stream: string, how?: How): boolean {
		this.#flowing = this.#send(text, stream, how);
		return this.#flowing;
	}

	receive(text: string): void {
		let request: unknown;
		try {
			request = JSON.parse(text);
		} catch {
			return this.send({ t: "result", error: "Bad request" });
		}
		if (!isRecord(request)) return;
		const pid = Number(request.pid);
		if (typeof request.s === "number") this.#open.get(request.s)?.receive(request.f);
		else if (request.op === "view") this.#openView(request);
		// At once, behind all that came before it: the client learns that its connection is read.
		else if (request.op === "ping") this.send({ t: "result", id: request.id, data: {} });
		else if (request.op === "pong") this.#ahead?.pong(Number(request.n));
		else if (request.op === "lines") this.#readLines(request);
		else if (request.op === "picture") void this.#showPicture(request);
		else if (request.op === "terminal" && request.do === "command") this.#command(request);
		else if (request.op === undefined && isViewName(request.v)) this.#views.get(request.v)?.receive(request);
		else if (request.op === "open") this.#openSession(pid, request.later === true);
		else if (request.op === "close") this.#closeSession(pid);
		else if (!this.#files.receive(request)) void this.#hub.answer(request, this);
	}

	/** The network caught up: answer what waits, and step on. */
	drained(): void {
		this.#flowing = true;
		while (this.#flowing && this.#lines.length > 0) this.#lines.shift()!();
		for (const view of this.#views.values()) view.released();
		// Last: the pieces of files take what the screens and lines left.
		this.#files.drained();
	}

	/** The client is gone; settles once the panes it looked at gave back what they changed. */
	close(): Promise<void> {
		this.#closed ??= (async () => {
			this.#hub.disconnect(this);
			this.#files.close();
			// A Map goes on past the entries deleted as it is walked: each session closes once.
			for (const session of this.#open.values()) session.close();
			const views = [...this.#views.values()];
			for (const view of views) view.close();
			// What it typed still reaches its panes; a command of its that runs, as a long `run-shell`, is given up, and
			// those that wait run no more: nobody is there to hear how they went.
			this.#stream.leave();
			await Promise.all(views.map(view => view.closed));
			await this.#stream.close();
		})();
		return this.#closed;
	}

	peersChanged(): void {
		for (const session of this.#open.values()) session.peerChanged();
	}

	/** A view of a pane, by the client's name for it; one of the same name that is open closes first. */
	#openView(request: Record<string, unknown>): void {
		const { v } = request;
		if (!isViewName(v)) return;
		this.#views.get(v)?.close();
		this.#views.delete(v);
		if (this.#views.size >= MAX_VIEWS)
			return this.send({ v, n: 1, end: `At most ${MAX_VIEWS} views are open at once` });
		const view = PaneView.open(this.#hub.workspace, v, request, this, () => {
			if (this.#views.get(v) === view) this.#views.delete(v);
		});
		if (typeof view === "string") return this.send({ v, n: 1, end: view });
		this.#views.set(v, view);
	}

	/**
	 * A command bound to a key, on a pane this client has open, after all it sent before: as a client without the
	 * stream's numbers asks for it.
	 */
	#command(request: Record<string, unknown>): void {
		const { id, command } = request;
		const pane = paneNamed(request.pane);
		// A view that closes runs nothing more; another of the same pane may.
		const view = [...this.#views.values()].find(view => view.open && isSamePane(view.pane, pane));
		const refuse = (error: string) => this.send({ t: "result", id, error });
		if (!pane) return refuse("Name the pane and its pid");
		if (typeof command !== "string" || !command) return refuse("Name the command");
		if (!view) return refuse("Open the pane first");
		if (this.#waiting + Buffer.byteLength(command) > WAITING_INPUT) {
			view.tooMuch();
			return refuse(TOO_MUCH);
		}
		// Where tmux has the keys then: a window or pane the command made, so the client need not guess.
		this.#run(command, { pane: view.pane }, view, outcome =>
			this.send({ t: "result", id, ...("answer" in outcome ? { data: placeOf(outcome.answer) } : outcome) }),
		);
	}

	#readLines(request: Record<string, unknown>): void {
		const { id, v, from, to } = request;
		const view = isViewName(v) ? this.#views.get(v) : undefined;
		if (!view) return this.send({ t: "result", id, error: "This view is closed" });
		if (!Number.isInteger(from) || !Number.isInteger(to))
			return this.send({ t: "result", id, error: "Name the lines" });
		// Read when the answer goes: what the client numbers so is what the view's steps told it.
		// In the view's stream: its steps use the styles the lines bring.
		const answer = () => {
			const frame = { t: "result", id, data: view.lines(Number(from), Number(to)) };
			const { stream, how } = streamOf({ v: view.v });
			this.#sendText(JSON.stringify(frame), stream, how);
		};
		if (this.#flowing && this.#lines.length === 0) answer();
		else if (this.#lines.length < LINES_WAITING) this.#lines.push(answer);
		else this.send({ t: "result", id, error: `At most ${LINES_WAITING} answers of lines wait at once` });
	}

	/**
	 * A picture of an entry of a session the client has open, or in a file, as small as it shows. Each answer is a stream
	 * of its own, and none is made in a session's turn: nothing else waits for one.
	 */
	async #showPicture({ id, pid, entry, index, path, base, most }: Record<string, unknown>): Promise<void> {
		const pixels = Number(most) || 0;
		const made = async () => {
			if (path !== undefined) return pictureAt(await resolvePath(path, base), pixels);
			const whole = await this.#open.get(Number(pid))?.whole(String(entry));
			if (!whole) throw new Error("This entry cannot be read now");
			return pictureIn(whole, Number(index) || 0, pixels);
		};
		const answer = await made().then(
			data => ({ data }),
			error => ({ error: plain(error) }),
		);
		this.#sendText(JSON.stringify({ t: "result", id, ...answer }), `p:${String(id)}`);
	}

	/** The phone wants no more of it. It hears nothing back: `closed` is for a session that ended by itself. */
	#closeSession(pid: number): void {
		const session = this.#open.get(pid);
		this.#open.delete(pid);
		session?.close();
	}

	/** Opens `pid`, or tells again whether the phone follows it ahead of need (`later`) or looks at it. */
	#openSession(pid: number, later: boolean): void {
		this.#ahead?.later(`s:${pid}`, later);
		// Open already: what the phone asked of it is still to be answered.
		if (this.#open.has(pid)) return;
		if (!this.#hub.peer(pid) || this.#open.size >= MAX_OPEN) return this.send({ t: "closed", pid });
		const session = new OpenSession(
			() => this.#hub.peer(pid),
			() => this.#hub.link(pid),
			json => this.#sendText(`{"s":${pid},"f":${json}}`, `s:${pid}`),
			() => {
				if (this.#open.get(pid) !== session) return;
				this.#open.delete(pid);
				this.send({ t: "closed", pid });
			},
		);
		this.#open.set(pid, session);
	}
}

/** The last line with words in it, without Markdown marks, short enough for two lines on a phone. */
function lastLine(text: string): string | undefined {
	const line = text.split("\n").findLast(line => /\p{L}/u.test(line) && !line.trimStart().startsWith("```"));
	const plain = line?.replace(/^[\s>]+|[*`#|]/g, "").trim();
	if (!plain) return undefined;
	return (plain.length > LINE_CHARS ? `…${plain.slice(-LINE_CHARS)}` : plain).toWellFormed();
}

/** The newest entries of a session the hub keeps, for a phone when the session's file does not tell them. */
const TOLD_ENTRIES = 16;

type Json = Record<string, unknown>;

/**
 * What a list shows of one session: from its own socket, as a client that never answers by itself, or from its
 * transcript when it serves none. Its socket is the session's {@link SessionLink}: every phone that has the session
 * open goes through it.
 */
export class SessionWatch implements SessionLink {
	readonly #pid: number;
	readonly #endpoint: string;
	readonly #changed: (delay?: number) => void;
	readonly #closed: (wasReady: boolean) => void;
	#socket: Socket;
	/** Open requests, oldest first. */
	readonly #dialogs = new Map<string, Dialog>();
	#tool: { id: string; name: string; line: string } | undefined;
	#output: string | undefined;
	#status: RpcFollowStatus = {};
	/** The reply so far, or the last one. */
	#said = "";
	#thought = "";
	#phase: string | undefined;
	#ready = false;
	#isClosed = false;
	#isBusy = false;
	#askedAt: number | undefined;
	#lastAt: number | undefined;
	#problem: string | undefined;
	/** The user's last message has no final answer yet, as far as is known. */
	#isOwed = false;
	#answered: Reply | undefined;
	/** The conversation both are of. */
	#answerOf: string | undefined;
	/** The look at its file for them that runs, or waits for the file. */
	#lookUp: AbortController | undefined;
	readonly #readUpTo: (sessionId: string) => Promise<number>;
	#asks: string | undefined;
	#model: string | undefined;
	#transcript: Transcript | undefined;
	#leaf: string | null = null;
	/** It answered on its socket once: from then on its own word lists it, room or not. */
	#seen = false;
	/** The conversation its socket named last; what its transcript tells meanwhile does not change it. */
	#told: string | undefined;
	/** Its last `get_status` answer: where the conversation it names keeps its transcript, and where it works. */
	#where: Partial<Pick<RpcSessionStatus, "sessionId" | "sessionFile" | "cwd">> = {};
	/** What the user pinned for the conversation of `#where`, beside its transcript, and the pins the phones have. */
	#board: { file: string; board: PinBoard } | undefined;
	#pinned: readonly Pin[] = NO_PINS;
	/** What it told on its socket that a follow would answer: its newest entries, and the last of its branch. */
	#branch: Pick<Told, "entries" | "hasMore" | "leaf" | "isAppended"> = {
		entries: [],
		hasMore: false,
		leaf: null,
		isAppended: false,
	};
	/** The last of its branch, and when it was written. */
	#toldLast: ToldEntry | undefined;
	readonly #reply = new RunningReply();
	#greeting: Json | undefined;
	/** The number of the last frame the phones heard. */
	#seq = 0;
	readonly #listeners = new Set<LinkListener>();
	/** Settle once the socket of this attempt connected, and once its follow was answered; both, once it closed. */
	#attempt = { connected: Promise.withResolvers<void>(), settled: Promise.withResolvers<void>() };

	/** `readUpTo`: up to when the answers of a conversation are read. */
	constructor(
		pid: number,
		endpoint: string,
		changed: (delay?: number) => void,
		closed: (wasReady: boolean) => void,
		readUpTo: (sessionId: string) => Promise<number>,
	) {
		this.#pid = pid;
		this.#endpoint = endpoint;
		this.#readUpTo = readUpTo;
		this.#changed = changed;
		this.#closed = closed;
		this.#socket = this.#connect();
	}

	/** Tries the socket again. What the transcript told until now stays. */
	retry(): void {
		// One attempt at a time, once the last one closed: a wake and a scheduled retry may both come.
		if (this.#isClosed || !this.#socket.destroyed) return;
		this.#socket = this.#connect();
	}

	#connect(): Socket {
		const socket = createConnection(this.#endpoint);
		const attempt = { connected: Promise.withResolvers<void>(), settled: Promise.withResolvers<void>() };
		this.#attempt = attempt;
		const decoder = new RpcFrameDecoder();
		const read = lineReader(line => {
			const frame = decoder.push(line);
			if (isRecord(frame)) this.#heard(frame);
		});
		socket.on("connect", () => attempt.connected.resolve());
		socket.on("data", (chunk: Buffer) => {
			// A socket another attempt took the place of says nothing any more.
			if (this.#socket === socket) read(chunk);
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			attempt.connected.resolve();
			attempt.settled.resolve();
			if (this.#socket !== socket) return;
			const wasReady = this.#ready;
			this.#ready = false;
			this.#dialogs.clear();
			this.#greeting = undefined;
			// What it held of the session goes with the socket, and what was asked through it: the phones hear so.
			for (const listener of this.#listeners) listener.down(wasReady);
			this.#changed();
			this.#closed(wasReady);
		});
		const requests = [
			{ type: "negotiate_protocol", protocolVersion: 2 },
			{ type: "set_form_dialog", format: "fields" },
			{ type: "follow", limit: 12 },
			{ type: "get_status" },
		];
		for (const request of requests) socket.write(`${JSON.stringify(request)}\n`);
		return socket;
	}

	/** Its transcript ends in the middle of a turn. */
	get isBusy(): boolean {
		return this.#isBusy;
	}

	/** Epoch ms of the last prompt that is known, or of the first thing that is. */
	get askedAt(): number | undefined {
		return this.#askedAt;
	}

	/** Epoch ms of the last thing it wrote. */
	get lastAt(): number | undefined {
		return this.#lastAt;
	}

	get isConnecting(): boolean {
		return this.#socket.connecting;
	}

	get ready(): boolean {
		return this.#ready;
	}

	get isLive(): boolean {
		return this.#ready;
	}

	get isConnected(): boolean {
		return !this.#socket.connecting && !this.#socket.destroyed;
	}

	connected(): Promise<void> {
		return this.#attempt.connected.promise;
	}

	settled(): Promise<void> {
		return this.#attempt.settled.promise;
	}

	told(): Told {
		return {
			seq: this.#seq,
			status: this.#status,
			reply: this.#reply.frames(),
			...this.#branch,
			entries: [...this.#branch.entries],
			greeting: this.#greeting,
			dialogs: [...this.#dialogs.values()],
		};
	}

	listen(listener: LinkListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	send(frame: Json): boolean {
		if (!this.isConnected) return false;
		this.#send(frame);
		// The first answer settles a dialog everywhere.
		if (frame.type === "extension_ui_response" && typeof frame.id === "string") this.#settle(frame.id);
		return true;
	}

	/** A frame of the session: what it tells goes into what the hub knows first, then to the phones. */
	#heard(frame: Json): void {
		const wasReady = this.#ready;
		this.#onFrame(frame);
		// What is pinned, whenever the session tells of itself: its status, a snapshot, where its transcript is, and
		// what a command put out, as `/keep` and `/kept` do. One stat, and the same array while nothing changed.
		const repinned =
			PIN_NEWS.has(String(frame.type)) && (frame.type !== "response" || frame.id === undefined) && this.#repin();
		// The session answered its follow: what it told is whole from here on, before anything it tells after.
		if (!wasReady && this.#ready) {
			const told = this.told();
			for (const listener of this.#listeners) listener.live(told);
			return;
		}
		// An answer to a phone reaches it whatever else, also when the session's follow failed; the answers to the
		// watch's own questions, which have no id, are its alone.
		if (frame.type === "response") {
			if (frame.id !== undefined) this.#tellPhones(frame);
		} else if (wasReady && this.#ready && frame.type !== "ready") {
			// Before its follow answered, a new client hears what the session does, not what changed of it.
			this.#tellPhones(frame);
		}
		// Told after the frame: a snapshot the session sent has no pins of its own.
		if (repinned && wasReady && this.#ready) this.#tellPins();
	}

	/** Looks whether somebody else pinned or unpinned: the session tells nothing of what another service did. */
	lookAtPins(): void {
		if (this.#repin() && this.#ready) this.#tellPins();
	}

	#tellPins(): void {
		this.#tellPhones({ type: "status", status: { pins: this.#status.pins ?? null } });
	}

	/** What is pinned now, in the status; true when it is another array than the phones were told. */
	#repin(): boolean {
		const pins = this.#board?.board.pins ?? NO_PINS;
		if (pins === this.#pinned) return false;
		this.#pinned = pins;
		this.#status = { ...this.#status, pins: pins.length > 0 ? [...pins] : undefined };
		return true;
	}

	/**
	 * Unpins what was pinned at `at`, whoever else pins meanwhile: every agent of the session reads the board before its
	 * next step. False while its conversation is not known.
	 */
	unpin(at: number): boolean {
		if (!this.#board) return false;
		this.#board.board.change(pins => (pins.some(pin => pin.at === at) ? pins.filter(pin => pin.at !== at) : pins));
		this.lookAtPins();
		return true;
	}

	#tellPhones(frame: Json): void {
		this.#seq++;
		for (const listener of this.#listeners) listener.heard(frame, this.#seq);
	}

	/**
	 * A dialog answered through the PC is over for every client of the PC: the session tells no cancel to the client
	 * that answered it, which is all of them.
	 */
	#settle(id: string): void {
		if (!this.#dialogs.delete(id)) return;
		this.#changed();
		if (this.#ready)
			this.#tellPhones({ type: "extension_ui_request", id: Snowflake.next(), method: "cancel", targetId: id });
	}

	/**
	 * The session as its own socket tells it, once it answered there; the room tells the same of its members. Its
	 * transcript only as the answer that named this conversation told it.
	 */
	get peer(): MeshPeer | undefined {
		if (!this.#seen) return undefined;
		const { sessionId, title, working } = this.#status;
		const where = this.#where.sessionId === sessionId ? this.#where : {};
		const cwd = this.#status.cwd ?? where.cwd;
		return {
			pid: this.#pid,
			project: cwd ?? "",
			sessionFile: where.sessionFile ?? null,
			sessionId,
			cwd,
			status: working ? "running" : "idle",
			agents: [],
			title,
		};
	}

	/** The conversation its socket shows now; undefined while the socket is down. */
	get liveSessionId(): string | undefined {
		return this.#ready ? this.#status.sessionId : undefined;
	}

	/** The conversation its socket showed last, down or not; undefined before it answered. */
	get toldSessionId(): string | undefined {
		return this.#told;
	}

	/** Its socket came (back): one that gave up waiting for it tries again. */
	wake(): void {
		this.retry();
	}

	/** Reads the transcript of the conversation in place of the socket. */
	async read(sessionId: string, file: string): Promise<void> {
		if (this.#isClosed || this.#transcript?.file === file) return;
		this.#closeTranscript();
		this.#forget();
		const transcript = new Transcript(file);
		this.#transcript = transcript;
		const show = async (): Promise<void> => {
			const added = await transcript.since(this.#leaf);
			const entries = added ?? (await transcript.page()).entries;
			// The socket opened meanwhile, or another file took its place.
			if (this.#transcript !== transcript) return;
			const isFirst = this.#leaf === null;
			this.#leaf = transcript.leaf;
			for (const entry of entries) {
				this.#entry(entry);
				if (!isFirst) this.#listenForAnswer(entry, sessionId, file);
			}
			if (isFirst) this.#findAnswer(sessionId, file);
			this.#changed(LINE_DELAY_MS);
		};
		transcript.watch(() => void show().catch(() => {}));
		await show();
	}

	get dialog(): Dialog | undefined {
		return this.#dialogs.values().next().value;
	}

	get streaming(): boolean {
		return this.#status.working === true;
	}

	/** What a row of the list shows beside the title. */
	facts(isWorking: boolean): Partial<HubSession> {
		const { model, contextPercent, cost, todos, agents, jobs } = this.#status;
		const tasks = (todos ?? []).flatMap(phase => phase.tasks);
		const isWriting = this.#phase === "text";
		return {
			line: this.#line(isWorking),
			doing: isWorking ? (this.#tool?.name ?? (isWriting ? "writing" : "thinking")) : undefined,
			output: isWorking && this.#tool ? this.#output : undefined,
			model: model?.name ?? this.#model,
			contextPercent,
			cost,
			todos: tasks.length > 0 ? [tasks.filter(isClosedTodo).length, tasks.length] : undefined,
			todo: tasks.find(task => task.status === "in_progress")?.content,
			agents: agents?.flatMap(({ id, name, status }) => (status === "running" ? [{ id, name }] : [])),
			runningJobs: jobs,
			canName: this.#greeting?.supportsNaming === true || undefined,
			problem: isWorking ? undefined : this.#problem,
			asks: isWorking ? this.#asks : undefined,
		};
	}

	/** One line for a list: its running tool, its latest thought, or the end of what it said. */
	#line(isWorking: boolean): string | undefined {
		if (isWorking && this.#tool) return this.#tool.line;
		if (isWorking && this.#phase === "thinking") return lastLine(this.#thought) ?? "Thinking";
		return lastLine(this.#said);
	}

	answer(response: Record<string, unknown>): boolean {
		if (typeof response.id !== "string" || !this.#dialogs.has(response.id)) return false;
		this.#send({ ...response, type: "extension_ui_response" });
		this.#settle(response.id);
		return true;
	}

	close(): void {
		this.#isClosed = true;
		this.#lookUp?.abort();
		this.#closeTranscript();
		this.#socket.destroy();
	}

	/** It shows a conversation that has no transcript yet. */
	forgetFile(): void {
		if (!this.#transcript) return;
		this.#closeTranscript();
		this.#forget();
		this.#changed();
	}

	#closeTranscript(): void {
		this.#transcript?.close();
		this.#transcript = undefined;
	}

	/** What was known until now is of another conversation, or comes again. */
	#forget(): void {
		this.#branch = { entries: [], hasMore: false, leaf: null, isAppended: false };
		this.#toldLast = undefined;
		this.#reply.reset(undefined);
		this.#status = {};
		this.#pinned = NO_PINS;
		this.#said = "";
		this.#thought = "";
		this.#phase = undefined;
		this.#tool = undefined;
		this.#output = undefined;
		this.#problem = undefined;
		this.#asks = undefined;
		this.#model = undefined;
		this.#askedAt = undefined;
		this.#lastAt = undefined;
		this.#isBusy = false;
		this.#leaf = null;
	}

	#show(snapshot: RpcFollowSnapshot): void {
		this.#forget();
		// Another conversation has other pins: what its transcript is comes with the next status.
		if (snapshot.status.sessionId !== this.#where.sessionId) this.#board = undefined;
		this.#status = snapshot.status;
		for (const entry of snapshot.entries) this.#entry(entry);
		this.#branch.hasMore ||= snapshot.hasMore;
		this.#branch.isAppended = false;
		const running = runningReply(snapshot);
		const reply = running ?? [];
		if (reply.some(({ text }) => text)) this.#said = "";
		this.#thought = "";
		for (const frame of reply) this.#live(frame);
		this.#reply.reset(running);
	}

	#live(frame: Extract<RpcFollowFrame, { type: "live" }>): void {
		const { phase, text, thinking } = frame;
		this.#reply.add(frame);
		if (phase === "start") [this.#said, this.#thought, this.#tool] = ["", "", undefined];
		if (phase) this.#phase = phase;
		this.#thought += thinking ?? "";
		this.#said += text ?? "";
	}

	/**
	 * Whether the user's last message has its final answer, as the session's own file tells it: there alone it is known
	 * whose words a message holds. The branch is the one that ends with the newest entry it told.
	 */
	#findAnswer(sessionId: string | undefined, sessionFile: string | undefined): void {
		this.#lookUp?.abort();
		this.#lookUp = undefined;
		// What a transcript tells is in the file, on the branch the file selects; a branch without entries holds no answer.
		const leaf = this.#transcript ? undefined : this.#toldLast;
		const isEmpty = !this.#transcript && !leaf;
		if (this.#answerOf !== sessionId || isEmpty)
			[this.#answerOf, this.#isOwed, this.#answered] = [sessionId, false, undefined];
		if (!sessionId || !sessionFile || isEmpty) return;
		const lookUp = new AbortController();
		this.#lookUp = lookUp;
		const look = async (): Promise<void> => {
			const since = await this.#readUpTo(sessionId);
			for (let wait = BEHIND_MS, size = -1; ; wait = Math.min(wait * 1.5, BEHIND_MOST_MS)) {
				// Looked at again only once it grew.
				const { size: now } = await fs.stat(sessionFile).catch(() => ({ size: 0 }));
				if (lookUp.signal.aborted) return;
				const isSame = now === size;
				size = now;
				const found = isSame
					? ({ state: "behind" } as const)
					: await answerToUser(sessionFile, { since, leaf, signal: lookUp.signal });
				if (lookUp.signal.aborted) return;
				// The session tells an entry as it writes it: in the file a moment later, or with its first reply when it is
				// new. The next entry that counts starts another look instead of this one.
				if (found.state === "behind") {
					this.#isOwed = true;
					await scheduler.wait(wait, { signal: lookUp.signal });
					continue;
				}
				this.#isOwed = found.state === "waits";
				this.#answered =
					found.state === "answered"
						? { at: found.answer.at, text: cut(found.answer.text, REPLY_CHARS).text }
						: undefined;
				this.#lookUp = undefined;
				return this.#changed(0);
			}
		};
		look().catch((error: unknown) => {
			if (lookUp.signal.aborted) return;
			this.#lookUp = undefined;
			logger.warn("Could not look for an answer to the user", { pid: this.#pid, error: String(error) });
		});
	}

	/** An entry told as it comes: words that may be the user's own, or the end of a turn that may answer them. */
	#listenForAnswer(entry: object, sessionId: string | undefined, sessionFile: string | undefined): void {
		if (!isRecord(entry)) return;
		const message = isRecord(entry.message) ? entry.message : undefined;
		const mayBeWords =
			entry.type === "custom_message"
				? USER_TURN_CUSTOM_TYPES.has(String(entry.customType))
				: (message?.role === "user" && message.attribution !== "agent") ||
					(message?.role === "toolResult" && message.toolName === "ask");
		const endsTurn =
			message?.role === "assistant" && !["toolUse", "error", "aborted"].includes(String(message.stopReason));
		if (mayBeWords || (endsTurn && (this.#isOwed || this.#lookUp))) this.#findAnswer(sessionId, sessionFile);
	}

	/** Its answer to the user's last message, while its socket or its transcript still tells of that conversation. */
	replyIn(sessionId: string | undefined): Reply | undefined {
		return sessionId !== undefined && sessionId === this.#answerOf ? this.#answered : undefined;
	}

	/** An assistant's entry has what it said and the tools it starts now; a result ends its tool. */
	#entry(entry: object): void {
		if (!isRecord(entry)) return;
		this.#tell(entry);
		const at = Date.parse(String(entry.timestamp)) || undefined;
		const message = isRecord(entry.message) ? entry.message : undefined;
		if (message) {
			this.#lastAt = at;
			if (message.role === "user") this.#askedAt = at;
			this.#askedAt ??= at;
			this.#isBusy = message.role !== "assistant" || message.stopReason === "toolUse";
		}
		if (message?.role === "toolResult" && message.toolCallId === this.#tool?.id)
			[this.#tool, this.#asks] = [undefined, undefined];
		if (message?.role === "user") this.#problem = undefined;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
		if (typeof message.model === "string") this.#model = message.model.split("/").at(-1);
		const { stopReason, errorMessage } = message;
		this.#problem = stopReason === "error" ? lastLine(String(errorMessage ?? "It stopped with an error")) : undefined;
		const blocks = message.content.filter(isRecord);
		const text = blocks.flatMap(block => (typeof block.text === "string" ? [block.text] : [])).join("\n");
		if (text) this.#said = text;
		const call = blocks.findLast(block => block.type === "toolCall");
		if (!call) return;
		const args = isRecord(call.arguments) ? call.arguments : {};
		// What it is for says more on a phone than the command itself.
		const subject = [INTENT_FIELD, "description", "title", "command", "file_path", "path", "pattern", "query", "url"]
			.map(key => args[key])
			.find(value => typeof value === "string" && value);
		const name = String(call.name);
		// `ask_question` is agy's own.
		const isAsking = name === "ask" || name === "ask_question";
		const questions = isAsking && Array.isArray(args.questions) ? args.questions.filter(isRecord) : [];
		this.#asks = questions.map(({ question }) => String(question ?? "")).find(Boolean);
		this.#output = undefined;
		this.#tool = { id: String(call.id), name, line: lastLine(String(subject ?? "").split("\n", 1)[0]!) ?? name };
	}

	/** An entry the session told on its socket: the newest of the branch it is on. A reply it saves is written no more. */
	#tell(entry: Json): void {
		const branch = this.#branch;
		branch.entries.push(entry);
		if (branch.entries.length > TOLD_ENTRIES) {
			branch.entries.shift();
			branch.hasMore = true;
		}
		branch.leaf = typeof entry.id === "string" ? entry.id : null;
		branch.isAppended = true;
		// One told without its time is new.
		this.#toldLast =
			branch.leaf === null ? undefined : { id: branch.leaf, at: Date.parse(String(entry.timestamp)) || Date.now() };
		if (isRecord(entry.message) && entry.message.role === "assistant") this.#reply.reset(undefined);
	}

	#send(frame: object): void {
		this.#socket.write(`${JSON.stringify(frame)}\n`);
	}

	#onFrame(frame: Record<string, unknown>): void {
		switch (frame.type) {
			case "ready":
				this.#greeting = frame;
				return;
			case "response":
				// A phone's: the session answers it, and the phone hears it.
				if (frame.id !== undefined) return;
				if (frame.command === "follow") this.#attempt.settled.resolve();
				if (!isRecord(frame.data)) return;
				if (frame.command === "get_status") {
					const { sessionId, sessionFile, cwd } = frame.data as unknown as RpcSessionStatus;
					this.#where = { sessionId, sessionFile, cwd };
					if (sessionFile !== this.#board?.file)
						this.#board = sessionFile ? { file: sessionFile, board: new PinBoard(sessionFile) } : undefined;
					this.#findAnswer(sessionId, sessionFile);
					break;
				}
				if (frame.command !== "follow") return;
				this.#ready = true;
				this.#seen = true;
				this.#closeTranscript();
				this.#show(frame.data as unknown as RpcFollowSnapshot);
				this.#told = this.#status.sessionId;
				break;
			case "snapshot":
				this.#show((frame as { snapshot: RpcFollowSnapshot }).snapshot);
				this.#told = this.#status.sessionId;
				// Another conversation: another transcript, perhaps elsewhere.
				this.#send({ type: "get_status" });
				break;
			case "entry": {
				const { entry } = frame as { entry: object };
				this.#entry(entry);
				this.#listenForAnswer(entry, this.#where.sessionId, this.#where.sessionFile);
				break;
			}
			case "status": {
				// Null takes a field away.
				const changes = Object.entries(frame.status as object).map(([key, value]) => [key, value ?? undefined]);
				this.#status = { ...this.#status, ...Object.fromEntries(changes) };
				this.#told = this.#status.sessionId;
				// Another conversation, or the same moved elsewhere: its transcript is asked anew.
				if (changes.some(([key]) => key === "sessionId" || key === "cwd")) this.#send({ type: "get_status" });
				if (!this.streaming) this.#tool = undefined;
				break;
			}
			case "tool": {
				const { toolCallId, output } = frame as { toolCallId: string; output?: string };
				if (!output || toolCallId !== this.#tool?.id) return;
				this.#output = output.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");
				return this.#changed(LINE_DELAY_MS);
			}
			case "live":
				this.#live(frame as Extract<RpcFollowFrame, { type: "live" }>);
				return this.#changed(LINE_DELAY_MS);
			case "extension_ui_request": {
				const request = frame as RpcExtensionUIRequest;
				if (request.method === "cancel") this.#dialogs.delete(request.targetId);
				// A form that waited before this connection chose its format.
				else if (request.method === "form") {
					const { sections, cards } = parseHtmlForm(request.html);
					this.#dialogs.set(request.id, { ...request, method: "form_fields", form: { sections, cards } });
				} else if (request.method === "select" || request.method === "editor" || request.method === "form_fields")
					this.#dialogs.set(request.id, request);
				else return;
				break;
			}
			default:
				return;
		}
		this.#changed();
	}
}

function isRunning(pid: number): boolean {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
}

export class Hub {
	readonly #lifetime = new AbortController();
	/**
	 * What this PC answers beyond its sessions and terminals: settings, accounts, usage and statistics. They load with
	 * the first request for them, a third of a second that a client which starts with its sessions does not wait for.
	 */
	#pc: Promise<{ pc: typeof Pc; accounts: typeof AccountsModule; agy: AgyAccounts }> | undefined;
	/** The sign-ins clients run now, by id; one per client. */
	readonly #signIns = new Map<string, { flow: AccountsModule.SignIn; client: HubClient }>();
	/** The tmux servers of this computer: what a client names in them is found there, and nowhere else. */
	readonly workspace = tmuxWorkspace();
	/** The tmux windows of this computer, for the clients that follow them. */
	readonly #windows = new Terminals(this.workspace);
	readonly #clients = new Set<HubClient>();
	readonly #watches = new Map<number, SessionWatch>();
	#terminals = new Map<number, ProcessTerminal>();
	#terminalTimer: NodeJS.Timeout | undefined;
	#terminalsAsked = 0;
	#peerTimer: NodeJS.Timeout | undefined;
	/** What the room tells of its members. */
	#peers = new Map<number, MeshPeer>();
	/** Running processes whose session socket lies in its folder: listed once they answer there, room or not. */
	#sockets = new Set<number>();
	/** The running sessions of other agents, which are in no room. */
	#agents = new Map<number, AgentSessionState>();
	readonly #rejoinBackoff = new RejoinBackoff();
	readonly #read = new ReadMarks();
	#timer: NodeJS.Timeout | undefined;
	/** When {@link #timer} runs. */
	#due = 0;
	/** Each session as the phones have it, its JSON, and when its line last went out. */
	#sent = new Map<number, { session: HubSession; json: string; lineAt: number }>();

	start(): void {
		// The list never waits for the room: a busy daemon may not answer for minutes.
		this.#checkProcesses();
		this.#peerTimer = setInterval(() => this.#checkProcesses(), PEER_CHECK_MS).unref();
		this.#joinRoom();
		// What a Home or a service that ended without tidying up left on the user's windows goes back.
		this.workspace
			.tidy()
			.catch(error =>
				logger.warn("Could not give back what an earlier Home or service changed", { error: String(error) }),
			);
	}

	#joinRoom(): void {
		this.#join().catch(error => {
			logger.warn("Remote hub could not join the session room", { error: String(error) });
			this.#rejoinLater();
		});
	}

	stop(): void {
		this.#lifetime.abort();
		clearTimeout(this.#terminalTimer);
		clearTimeout(this.#timer);
		clearInterval(this.#peerTimer);
		for (const watch of this.#watches.values()) watch.close();
	}

	/** Every session the room or a socket tells of, once. */
	#pids(): Set<number> {
		return new Set([...this.#peers.keys(), ...this.#sockets, ...this.#agents.keys()]);
	}

	sessions(): HubSession[] {
		return [...this.#pids()].flatMap(pid => {
			const peer = this.peer(pid);
			if (!peer) return [];
			const watch = this.#watches.get(peer.pid);
			const terminal = this.#terminals.get(peer.pid);
			const live = watch?.ready ? watch : undefined;
			// The room only tells that its process runs.
			const working = live ? live.streaming : (watch?.isBusy ?? false);
			const dialog = live?.dialog;
			const facts = watch?.facts(working);
			const reply = watch?.replyIn(peer.sessionId);
			const status = dialog || (!live && facts?.asks) ? "asking" : working ? "working" : "idle";
			const other = this.#agents.get(pid);
			const session: HubSession = {
				pid: peer.pid,
				agent: other?.agent,
				sessionId: peer.sessionId,
				name: terminal?.name,
				tty: terminal?.tty,
				title: peer.title && nameCard(peer.title, terminal?.name),
				project: peer.project,
				cwd: peer.cwd,
				status,
				dialog,
				...facts,
				asks: live ? undefined : facts?.asks,
				problem: other?.problem ?? facts?.problem,
				reply: reply && peer.sessionId && !this.#read.isRead(peer.sessionId, reply.at) ? reply : undefined,
				since: (working && !dialog ? watch?.askedAt : watch?.lastAt) ?? peer.lastActivity ?? Date.now(),
				runningAgents: this.#member(pid)
					? peer.agents.filter(agent => agent.status === "running").length
					: (facts?.agents?.length ?? 0),
				controllable: live !== undefined,
				supervisedBy: this.#member(pid)?.supervisedBy?.supervisor,
			};
			return [session];
		});
	}

	/** Reads the terminals now, and on as long as a phone looks: tmux does not say when a window's name changes. */
	#readTerminals(): void {
		clearTimeout(this.#terminalTimer);
		const turn = ++this.#terminalsAsked;
		processTerminals([...this.#pids()])
			.then(
				terminals => {
					// A newer reading knows more sessions.
					if (turn !== this.#terminalsAsked) return;
					this.#terminals = terminals;
					this.#changed();
				},
				error => logger.warn("Could not read the terminals of the sessions", { error: String(error) }),
			)
			.finally(() => {
				if (this.#clients.size === 0 || this.#lifetime.signal.aborted) return;
				clearTimeout(this.#terminalTimer);
				this.#terminalTimer = setTimeout(() => this.#readTerminals(), TERMINALS_MS);
			});
	}

	/** What a session tells of itself beside its socket: in the room, or as another agent's in its file. */
	#member(pid: number): MeshPeer | undefined {
		return this.#peers.get(pid) ?? this.#agents.get(pid);
	}

	/**
	 * The session, as the room and its own socket tell it. What the socket says of its conversation wins: in a jam the
	 * room may still name the one it left.
	 */
	peer(pid: number): MeshPeer | undefined {
		const room = this.#member(pid);
		const watch = this.#watches.get(pid);
		if (!room) return this.#sockets.has(pid) ? watch?.peer : undefined;
		const own = watch?.liveSessionId === undefined ? undefined : watch.peer;
		if (!own) return room;
		// The room's transcript and title only where it names the same conversation.
		const same = own.sessionId === room.sessionId;
		return {
			...room,
			sessionId: own.sessionId,
			title: own.title ?? (same ? room.title : undefined),
			sessionFile: own.sessionFile ?? (same ? room.sessionFile : null),
			cwd: own.cwd ?? room.cwd,
		};
	}

	/** The hub's one connection to the session, which the phones that open it share. */
	link(pid: number): SessionLink | undefined {
		return this.#watches.get(pid);
	}

	/**
	 * The conversation the session shows, for an act that ends something: undefined while nothing tells it, or the
	 * last word of its socket, down or not, and the room name different ones.
	 */
	#conversationOf(pid: number): string | undefined {
		const told = this.#watches.get(pid)?.toldSessionId;
		const room = this.#member(pid)?.sessionId;
		if (told !== undefined && room !== undefined && told !== room) return undefined;
		return told ?? room;
	}

	connect(send: Send, ahead?: Ahead): HubClient {
		// Bring the others up to date first: from here on all phones have the same list.
		this.#publish();
		const client = new HubClient(this, send, ahead);
		this.#clients.add(client);
		this.#readTerminals();
		client.send({ t: "sessions", sessions: [...this.#sent.values()].map(({ session }) => session) });
		// A setting that cannot be read leaves the phone without its theme, and nothing else.
		this.#loadPc()
			.then(({ pc }) => pc.themeNames())
			.then(
				theme => client.send({ t: "sessions", theme }),
				error => logger.warn("Could not read the theme for a phone", { error: String(error) }),
			);
		return client;
	}

	disconnect(client: HubClient): void {
		this.#clients.delete(client);
		this.#windows.leave(client);
		this.#giveUpSignIn(client);
	}

	#giveUpSignIn(client: HubClient): void {
		for (const [id, signIn] of this.#signIns) {
			if (signIn.client !== client) continue;
			signIn.flow.cancel();
			this.#signIns.delete(id);
		}
	}

	async #join(): Promise<void> {
		const { signal } = this.#lifetime;
		const daemon = await daemonClient();
		if (daemon.welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION)
			throw new Error("the OMP daemon runs another version; it updates when its sessions restart");
		// A member that never advertises itself: it receives the roster and stays out of it.
		const { tunnel } = await openTunnel(
			daemon,
			{ kind: AGENT_MESH_KIND, scope: GLOBAL_SCOPE, key: AGENT_MESH_ROOM_KEY, label: "agent mesh" },
			signal,
		);
		signal.addEventListener("abort", () => tunnel.close(), { once: true });
		tunnel.start(
			lineReader(message => {
				if (isRecord(message)) this.#onRoom(message as unknown as MeshDown);
			}),
			() => this.#rejoinLater(),
		);
	}

	#rejoinLater(): void {
		if (!this.#lifetime.signal.aborted) setTimeout(() => this.#joinRoom(), this.#rejoinBackoff.next()).unref();
	}

	#onRoom(message: MeshDown): void {
		if (message.t === "roster") {
			this.#rejoinBackoff.reset();
			const missing = [...this.#peers.values()].filter(({ pid }) => !message.peers.some(peer => peer.pid === pid));
			// A daemon that starts anew has an empty room until its sessions have joined again.
			const staying = missing.filter(({ pid }) => isRunning(pid));
			this.#peers = new Map([...message.peers, ...staying].map(peer => [peer.pid, peer]));
		} else if (message.t === "peer") this.#peers.set(message.peer.pid, message.peer);
		else return;
		this.#peersChanged();
	}

	/**
	 * Sessions with a socket of a running process come, and those that stayed without the room saying so leave with
	 * their process. A socket a process that ended left behind is not listed.
	 */
	#checkProcesses(): void {
		for (const watch of this.#watches.values()) watch.lookAtPins();
		this.#read.refresh().then(
			isNew => {
				if (isNew) this.#changed();
			},
			error => logger.warn("Could not read which answers were read", { error: String(error) }),
		);
		agentSessions().then(
			states => {
				if (this.#lifetime.signal.aborted) return;
				const running = new Map(states.map(state => [state.pid, state]));
				if (JSON.stringify([...running]) === JSON.stringify([...this.#agents])) return;
				this.#agents = running;
				this.#peersChanged();
			},
			error => logger.warn("Could not read the sessions of other agents", { error: String(error) }),
		);
		sessionEndpointPids().then(
			pids => {
				if (this.#lifetime.signal.aborted) return;
				const sockets = new Set(pids.filter(isRunning));
				const ended = [...this.#peers.keys()].filter(pid => !isRunning(pid));
				for (const pid of ended) this.#peers.delete(pid);
				const same = sockets.size === this.#sockets.size && [...sockets].every(pid => this.#sockets.has(pid));
				for (const pid of sockets) if (!this.#sockets.has(pid)) this.#watches.get(pid)?.wake();
				this.#sockets = sockets;
				if (ended.length > 0 || !same) this.#peersChanged();
			},
			error => logger.warn("Could not read the session sockets", { error: String(error) }),
		);
	}

	#peersChanged(): void {
		const pids = this.#pids();
		for (const [pid, watch] of this.#watches) {
			if (pids.has(pid)) continue;
			watch.close();
			this.#watches.delete(pid);
		}
		const joined = [...pids].filter(pid => !this.#watches.has(pid));
		for (const pid of joined) this.#watch(pid);
		if (joined.length > 0) this.#readTerminals();
		for (const client of this.#clients) client.peersChanged();
		for (const peer of [...this.#peers.values(), ...this.#agents.values()]) this.#readIfSilent(peer);
		this.#changed();
	}

	#watch(pid: number): void {
		let waitsSince = Date.now();
		const watch = new SessionWatch(
			pid,
			this.#agents.has(pid) ? agentSessionEndpoint(pid) : sessionEndpoint(pid),
			delay => this.#changed(delay),
			wasReady => {
				if (this.#watches.get(pid) !== watch) return;
				this.#readIfSilent(this.#member(pid));
				// A session that restarts keeps its pid and opens its socket anew.
				if (wasReady) waitsSince = Date.now();
				if (Date.now() - waitsSince > SOCKET_WAIT_MS) return;
				setTimeout(() => watch.retry(), SOCKET_RETRY_MS).unref();
			},
			sessionId => this.#read.readUpTo(sessionId),
		);
		this.#watches.set(pid, watch);
	}

	/** A session that serves no socket shows what its transcript tells. */
	#readIfSilent(peer: MeshPeer | undefined): void {
		const watch = peer && this.#watches.get(peer.pid);
		if (!peer || !watch || watch.ready || watch.isConnecting) return;
		if (!peer.sessionFile || !peer.sessionId) return watch.forgetFile();
		watch.read(peer.sessionId, peer.sessionFile).catch(error => {
			logger.debug("Could not read a transcript for the session list", { error: String(error) });
		});
	}

	/** Tell every phone what differs, at most once per {@link CHANGE_DELAY_MS}. */
	#changed(delay = CHANGE_DELAY_MS): void {
		if (this.#lifetime.signal.aborted) return;
		const at = Date.now() + delay;
		if (this.#timer && this.#due <= at) return;
		clearTimeout(this.#timer);
		this.#due = at;
		this.#timer = setTimeout(() => this.#publish(), delay);
	}

	#publish(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const now = Date.now();
		let due = Number.POSITIVE_INFINITY;
		const sent = new Map<number, { session: HubSession; json: string; lineAt: number }>();
		const changed: HubSession[] = [];
		for (const listed of this.sessions()) {
			const before = this.#sent.get(listed.pid);
			let session = listed;
			let lineAt = before?.lineAt ?? now;
			if (before && (listed.line !== before.session.line || listed.output !== before.session.output)) {
				// A line changes with every step: alone, it goes out once per LINE_DELAY_MS; with anything else, at once.
				const kept = { ...listed, line: before.session.line, output: before.session.output };
				if (now < before.lineAt + LINE_DELAY_MS && JSON.stringify(kept) === before.json) {
					session = kept;
					due = Math.min(due, before.lineAt + LINE_DELAY_MS);
				} else lineAt = now;
			}
			const json = JSON.stringify(session);
			if (before?.json !== json) changed.push(session);
			sent.set(listed.pid, { session, json, lineAt });
		}
		const gone = [...this.#sent.keys()].filter(pid => !sent.has(pid));
		this.#sent = sent;
		if (due < Number.POSITIVE_INFINITY) this.#changed(due - now);
		if (changed.length === 0 && gone.length === 0) return;
		const frame = {
			t: "sessions",
			...(changed.length > 0 ? { changed } : {}),
			...(gone.length > 0 ? { gone } : {}),
		};
		for (const client of this.#clients) client.send(frame);
	}

	async answer(request: Record<string, unknown>, client: HubClient): Promise<void> {
		const { id } = request;
		try {
			client.send({ t: "result", id, data: await this.#run(request, client) });
		} catch (error) {
			client.send({ t: "result", id, error: toError(error).message });
		}
	}

	#loadPc(): Promise<{ pc: typeof Pc; accounts: typeof AccountsModule; agy: AgyAccounts }> {
		// Latency boundary: a start of `omp remote stdio` is felt at every connection of a desktop app.
		this.#pc ??= Promise.all([import("./pc"), import("./accounts"), import("./agy")]).then(
			([pc, accounts, { AgyAccounts }]) => ({ pc, accounts, agy: new AgyAccounts() }),
		);
		return this.#pc;
	}

	/** Start adding an account for `client`, whose sign-in so far gives way. Answers at once; the steps follow. */
	async #add(request: Record<string, unknown>, client: HubClient): Promise<{ signIn: string }> {
		const { accounts } = await this.#loadPc();
		const { provider, how, key } = request;
		if (typeof provider !== "string") throw new Error("Name a provider");
		if (how !== "signIn" && how !== "key") throw new Error("Sign in, or enter a key");
		if (how === "key" && typeof key !== "string") throw new Error("Enter the key");
		const accepted = request.accepted === true;
		if (how === "signIn" && !accepted && accounts.warningOf(provider)) throw new Error("Accept the warning first");
		this.#giveUpSignIn(client);
		const flow: AccountsModule.SignIn = new accounts.SignIn((n, step) =>
			client.send({ t: "signIn", signIn: flow.id, n, step }),
		);
		this.#signIns.set(flow.id, { flow, client });
		const run =
			how === "key"
				? accounts.runAddKey(flow, provider, key as string)
				: accounts.runSignIn(flow, provider, { accepted, own: request.own === true });
		void run.then(() => this.#signIns.delete(flow.id));
		return { signIn: flow.id };
	}

	/** The sign-in a request of `client` names. */
	#signInOf(request: Record<string, unknown>, client: HubClient): AccountsModule.SignIn {
		const signIn = this.#signIns.get(String(request.signIn));
		if (signIn?.client !== client) throw new Error("This sign-in is over. Start again.");
		return signIn.flow;
	}

	async #run(request: Record<string, unknown>, client: HubClient): Promise<unknown> {
		switch (request.op) {
			case "terminals":
				return this.#windows.follow(client);
			case "terminal":
				return this.#windows.act(request);
			case "seen":
				if (typeof request.sessionId !== "string" || typeof request.at !== "number")
					throw new Error("Name a conversation and the answer that was read");
				await this.#read.mark(request.sessionId, request.at);
				this.#changed(0);
				return {};
			case "end": {
				const pid = Number(request.pid);
				if (!this.peer(pid)) throw new Error("This session is not running any more");
				const conversation = this.#conversationOf(pid);
				if (conversation === undefined) throw new Error("Which conversation its terminal shows is not known now");
				if (typeof request.sessionId === "string" && request.sessionId !== conversation)
					throw new Error("Its terminal shows another conversation now");
				const agent = this.#agents.get(pid);
				if (agent && !isAgentSessionRunning(agent)) throw new Error("This session is not running any more");
				// As closing its terminal does: the session saves and can be resumed.
				process.kill(pid, "SIGTERM");
				return {};
			}
			case "report": {
				// What iOS told the phone of a crash of the app. A phone that heard no answer sends it again.
				const { name, value } = request;
				if (typeof name !== "string" || !/^report-[0-9A-Fa-f-]{36}$/.test(name) || typeof value !== "string")
					throw new Error("Not a report");
				await Bun.write(path.join(getLogsDir(), `phone-${name}.json`), value);
				return {};
			}
			case "supervise": {
				const { conversation, supervisor } = request;
				const prior = typeof request.prior === "string" ? request.prior : null;
				if (typeof conversation !== "string") throw new Error("Name a session");
				// Who takes it, or who lets go of it: that session does it, as `/supervise` in it does.
				const by = typeof supervisor === "string" ? supervisor : prior;
				if (by === null) return {};
				const peer = [...this.#peers.values()].find(({ sessionId }) => sessionId === by);
				if (!peer) throw new Error("The session that supervises does not run");
				await askToSupervise(peer.pid, {
					supervisor: by,
					conversation,
					owned: typeof supervisor === "string",
					prior,
				});
				return {};
			}
			case "unpin": {
				if (typeof request.at !== "number") throw new Error("Name a pin");
				if (!this.#watches.get(Number(request.pid))?.unpin(request.at))
					throw new Error("This session cannot be reached now");
				return {};
			}
			case "answer": {
				const watch = this.#watches.get(Number(request.pid));
				if (!isRecord(request.response) || !watch?.answer(request.response))
					throw new Error("This question is already answered");
				return {};
			}
			case "add":
				return this.#add(request, client);
			case "signInReply":
				this.#signInOf(request, client).reply(Number(request.n), String(request.text));
				return {};
			case "signInCancel":
				this.#signInOf(request, client).cancel();
				return {};
			default:
				return this.#runPc(request);
		}
	}

	async #runPc(request: Record<string, unknown>): Promise<unknown> {
		const { pc, accounts, agy } = await this.#loadPc();
		switch (request.op) {
			case "providers":
				return accounts.listProviders();
			case "usage":
				return pc.usageSummary(agy);
			case "stats":
				return pc.statsSummary(typeof request.range === "string" ? request.range : undefined);
			case "recent":
				return pc.recentWork();
			case "agents":
				return agentOffers();
			case "folders":
				if (typeof request.path !== "string") throw new Error("Name a folder");
				return { folders: (await foldersAt(request.path)).slice(0, FOLDERS_LIMIT) };
			case "start":
				if (typeof request.cwd !== "string") throw new Error("Choose a folder");
				return pc.startSession(request.cwd, {
					sessionId: typeof request.sessionId === "string" ? request.sessionId : undefined,
					agent: typeof request.agent === "string" ? request.agent : undefined,
					fork: typeof request.fork === "string" ? request.fork : undefined,
				});
			case "settings":
				return pc.listSettings();
			case "set":
				if (typeof request.setting !== "string") throw new Error("Name a setting");
				await pc.changeSetting(request.setting, request.value);
				return {};
			case "hold":
				if (typeof request.provider !== "string") throw new Error("Name an account");
				await pc.holdAccount(request.provider, Number(request.credentialId), {
					held: request.held === true,
					until: typeof request.until === "number" ? request.until : undefined,
					family: typeof request.family === "string" ? request.family : undefined,
				});
				return {};
			case "use":
				if (typeof request.provider !== "string") throw new Error("Name an account");
				await pc.useOnly(request.provider, Number(request.credentialId));
				return {};
			case "signIn":
				return agy.signIn({ add: request.add === true, accepted: request.accepted === true });
			case "signInCode":
				return agy.enterCode(String(request.signIn), String(request.code));
			case "signOut":
				if (typeof request.provider !== "string") throw new Error("Name an account");
				// agy's own sign-in signs agy out; any other account goes as /logout takes it.
				if (request.provider === AGY_PROVIDER) await agy.signOut(Number(request.credentialId));
				else await accounts.signOut(request.provider, Number(request.credentialId));
				return {};
			case "unblock":
				if (typeof request.provider !== "string") throw new Error("Name an account");
				await pc.unblockAccount(request.provider, Number(request.credentialId));
				return {};
			default:
				throw new Error(`Unknown request: ${String(request.op)}`);
		}
	}
}
