/**
 * The session process behind its door: its agent's program, Omoi Agent's settings and accounts, its transcript and
 * the session itself, loaded and started after the door opened (see run.ts), or before it where the transcript is
 * still to be made: a copy, or a conversation begun outside.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { canonicalProjectDir } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { agentTranscript, agentTranscripts } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { discoverSessionAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { readSessionHeaderIdSync, readSessionHeaderPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { computeDefaultSessionDirAsync } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { isEnoent, postmortem } from "@oh-my-pi/pi-utils";
import { handover } from "../accounts/handover";
import { programsEnvironment } from "../environment";
import type { KnownAgent } from "../known";
import { importConversation, type SavedSource, savedConversation, savedSource } from "../saved";
import type { Door, SessionPlace } from "./door";
import { LINE_ENTRY, lineData, outstanding } from "./line";
import { showPage } from "./page";
import { readIn } from "./reading";
import type { AgentSessionArgs, Making, Opening } from "./run";
import { SessionServer } from "./server";
import { AGENT_SESSION_ENTRY, type AgentSessionRecord, Session, type SessionOptions, sessionRecord } from "./session";
import { Steps } from "./steps";

/**
 * Serves the session until the process is stopped: behind `door`, where the process opened it already on what
 * `opening` tells of the transcript, else at its own once the transcript is made.
 */
export async function serveAgentSession(front: {
	readonly args: AgentSessionArgs;
	readonly known: KnownAgent;
	readonly place: SessionPlace;
	readonly opening: Opening | Making;
	readonly door: Door | undefined;
	/** The process ends its early page and its door's cleanup here: the session's own take over. */
	readonly handOver: () => void;
}): Promise<void> {
	const { args, known, place, opening, door } = front;
	// Whatever finds or starts a program does so in the user's shell's environment, read by now.
	await programsEnvironment();
	// A program that is missing or too old is the session's problem to tell, not a reason to end.
	const start = await known.load();
	await Settings.init();
	const saved = savedSource(known.kind);
	// The copy of the conversation is work on an account: the account that serves it is asked for, as for a turn.
	const copy: CopyConversation = async (from, sessionId, at) => {
		const auth = await discoverSessionAuthStorage(undefined, { settings, cwd: at });
		try {
			const accounts = handover(known.kind, auth, sessionId);
			if ((await accounts.serves(from.model)) === "none")
				throw new Error(`No account of Omoi Agent serves ${known.name} now.`);
			const program = await start({ cwd: at, onEvent: () => {}, ...(await accounts.start()) });
			try {
				if (!program.capabilities.fork) throw new Error(`${program.name} cannot copy a conversation`);
				return await program.fork(from.conversation, undefined, from.model);
			} finally {
				await program.close();
			}
		} finally {
			auth.close();
		}
	};
	const sessionManager =
		opening.kind === "fork"
			? await forkConversation(await savedFile(args.agent, opening.id), copy, saved)
			: opening.kind === "import"
				? await openSaved(args.agent, opening.id)
				: opening.file !== undefined
					? await SessionManager.open(opening.file, path.dirname(opening.file), opening.storage, {
							throwIfMissing: true,
						})
					: SessionManager.create(
							opening.cwd,
							await computeDefaultSessionDirAsync(opening.cwd, opening.storage, agentTranscripts(known.kind)),
							opening.storage,
							{ sessionId: opening.sessionId },
						);
	// The program runs on the accounts of Omoi Agent, picked as for one of its own sessions.
	const auth = await discoverSessionAuthStorage(undefined, { settings, cwd: sessionManager.getCwd() });
	const accounts = handover(known.kind, auth, sessionManager.getSessionId());
	const served = await serveSession({
		name: known.name,
		place,
		...(door && { door }),
		session: {
			kind: known.kind,
			sessionManager,
			settings: { mode: { approval: cfgToolsApprovalMode.get(settings) === "yolo" ? "yolo" : "ask", plan: false } },
			start: async onEvent => start({ cwd: sessionManager.getCwd(), onEvent, ...(await accounts.start()) }),
			accounts,
			saved,
		},
	});
	// Its window shows what it is and does, and where it is opened.
	const hidePage = showPage(served.session, known.name);
	const stopped = Promise.withResolvers<void>();
	front.handOver();
	const stopCleanup = postmortem.register("agent-session", async () => {
		hidePage();
		await served.stop();
		auth.close();
		stopped.resolve();
	});
	try {
		await stopped.promise;
	} finally {
		stopCleanup();
	}
}

/** A session as {@link serveSession} serves it; the server asks the user the agent's questions. */
export interface ServedSession {
	readonly name: string;
	readonly place: SessionPlace;
	/** The door the process opened already; the server opens its own without. */
	readonly door?: Door;
	readonly session: Omit<SessionOptions, "dialogs">;
}

/**
 * Serves a session on its socket: at once, so that it is there and readable while it settles what a crash left and
 * while its program starts, and when it cannot start. Clients are answered once it settled.
 */
export async function serveSession(served: ServedSession): Promise<{ session: Session; stop(): Promise<void> }> {
	const { sessionManager } = served.session;
	const server = new SessionServer(served.name, served.place, await canonicalProjectDir(sessionManager.getCwd()));
	const session = new Session({ ...served.session, dialogs: server });
	await server.start(session, served.door);
	await session.start();
	return {
		session,
		stop: async () => {
			await server.stop();
			await session.close();
			await sessionManager.close();
		},
	};
}

/**
 * The file of the saved session `id` of `agent`, in whichever project folder it lies. A conversation begun in the
 * agent's own program gets one here, with its past.
 */
async function savedFile(agent: string, id: string): Promise<string> {
	const kept = await agentTranscript(agent, id);
	if (kept) return kept;
	const begun = await savedConversation(id);
	if (begun?.agent === agent) await importConversation(begun);
	const made = await agentTranscript(agent, id);
	if (!made) throw new Error(`No saved session ${id} of ${agent} is on this computer.`);
	return made;
}

async function openSaved(agent: string, id: string): Promise<SessionManager> {
	return openConversation(await savedFile(agent, id));
}

/** The program's copy of the conversation `from` names, for the new session `sessionId` in the folder `cwd`. */
export type CopyConversation = (from: AgentSessionRecord, sessionId: string, cwd: string) => Promise<string>;

/**
 * A new session on a copy of the saved session at `file` and of its agent's conversation, whether the other runs or
 * not: its transcript as it stands, a step still being written left out and a call still running cut off, and the
 * program's copy of its conversation (`copy`), which the transcript takes in by the one comparison (see `readIn`)
 * where the program keeps it in files (`saved`): what the user did in the program's own window since the other
 * session last read it comes in too. It is made out of sight beside the other, and becomes a saved session only once
 * it names its own conversation and holds nothing of the other's line: a copy that fails, or a process stopped
 * meanwhile, leaves none. It is opened for this process, as {@link openConversation} opens one.
 */
export async function forkConversation(
	file: string,
	copy: CopyConversation,
	saved?: Pick<SavedSource, "history">,
): Promise<SessionManager> {
	const cwd = (await readSessionHeaderPrefix(file))?.header.cwd;
	if (cwd === undefined) throw new Error(`${file} is no saved session`);
	const dir = path.dirname(file);
	const stage = await fs.promises.mkdtemp(path.join(dir, ".fork-"));
	try {
		const manager = await SessionManager.forkFrom(file, cwd, stage, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			repairInterruptedTail: true,
		});
		let staged: string | undefined;
		try {
			const from = sessionRecord(manager.getEntries());
			if (!from) throw new Error("The copied session names no conversation of the agent");
			const conversation = await copy(from, manager.getSessionId(), cwd);
			// What the other's line holds stays with it.
			for (const { message } of outstanding(manager.getBranch()).items)
				manager.appendCustomEntry(LINE_ENTRY, lineData({ op: "remove", id: message.id }));
			const record: AgentSessionRecord = { ...from, conversation };
			manager.appendCustomEntry(AGENT_SESSION_ENTRY, record);
			if (saved) {
				const events = await Array.fromAsync(saved.history(conversation, cwd));
				readIn(
					{
						manager,
						writer: now =>
							new Steps(
								{ append: message => manager.appendMessage(message), emit: () => {}, streaming: () => {} },
								() => ({ provider: from.agent, model: from.model ?? from.agent }),
								now,
							),
					},
					{ id: conversation },
					{ events, all: true },
					[],
				);
			}
			await manager.flush();
			staged = manager.getSessionFile();
		} finally {
			await manager.close();
		}
		if (!staged) throw new Error("The copy was not written");
		const published = path.join(dir, path.basename(staged));
		// Its own folder, its subagents' transcripts, goes first: the transcript, once found, is whole.
		await fs.promises.rename(staged.slice(0, -".jsonl".length), published.slice(0, -".jsonl".length)).catch(error => {
			if (!isEnoent(error)) throw error;
		});
		await fs.promises.rename(staged, published);
		return openConversation(published);
	} finally {
		await fs.promises.rm(stage, { recursive: true, force: true });
	}
}

/**
 * Opens the saved session at `file` for this process alone: it owns the session's lease, as an Omoi Agent session
 * does, from before it reads it until it ends; two processes would each deliver what its line holds.
 */
export async function openConversation(file: string): Promise<SessionManager> {
	const storage = new FileSessionStorage();
	const id = readSessionHeaderIdSync(file);
	if (id === undefined) throw new Error(`${file} is no saved session`);
	if (!storage.claimSession(id, file)) throw new Error("This conversation is open already");
	return SessionManager.open(file, path.dirname(file), storage, { throwIfMissing: true });
}
