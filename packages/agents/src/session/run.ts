/**
 * `omp agent-session <agent> [--resume <session id>]`: runs one session of another agent in the working directory
 * until its program can no longer be started or the process is told to stop. The service starts it in a window of
 * its own; the apps reach it through the hub at its socket.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { canonicalProjectDir } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import {
	agentSessionEndpoint,
	agentTranscript,
	agentTranscripts,
	forgetAgentSession,
	tellAgentSession,
} from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { discoverSessionAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { readSessionHeaderIdSync, readSessionHeaderPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { computeDefaultSessionDirAsync } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { postmortem } from "@oh-my-pi/pi-utils";
import { handover } from "../accounts/handover";
import { knownAgent } from "../known";
import { importConversation, savedConversation, savedSource } from "../saved";
import { showPage } from "./page";
import { type SessionPlace, SessionServer } from "./server";
import { Session, type SessionOptions } from "./session";

export interface AgentSessionArgs {
	readonly agent: string;
	/** The id of a saved session of this agent to go on with. */
	readonly resume?: string;
	/** The id of a saved session of this agent to copy: the new session goes on in a copy of its conversation. */
	readonly fork?: string;
}

/**
 * Variables that name the terminal a process sits in (Omoi Agent's `getTerminalId` falls back to them): an agent
 * session has none.
 */
const TERMINAL_VARIABLES =
	/^(ZELLIJ_.*|TMUX_PANE|CMUX_SURFACE_ID|KITTY_WINDOW_ID|WEZTERM_PANE|TERM_SESSION_ID|WT_SESSION)$/;

/**
 * An agent session is no terminal's session, though the service runs it in a window: it reads no input there, and
 * nothing names that terminal, so no terminal's `--continue` ever finds its transcript, and the programs it starts do
 * not think they sit there. The service finds the window by the controlling terminal, which stays.
 */
function leaveTerminal(): void {
	fs.closeSync(0);
	fs.openSync("/dev/null", "r");
	// The stream read its flag when fd 0 was the terminal: it tells the truth again.
	process.stdin.isTTY = false;
	for (const name of Object.keys(process.env)) if (TERMINAL_VARIABLES.test(name)) delete process.env[name];
}

/** Serves the session until the process is stopped. */
export async function runAgentSession(args: AgentSessionArgs): Promise<void> {
	leaveTerminal();
	const known = knownAgent(args.agent);
	// A program that is missing or too old is the session's problem to tell, not a reason to end.
	const start = await known.load();
	await Settings.init();
	const cwd = process.cwd();
	const sessionManager = args.resume
		? await openSaved(args.agent, args.resume)
		: args.fork
			? await forkSaved(args.agent, args.fork)
			: SessionManager.create(
					cwd,
					await computeDefaultSessionDirAsync(cwd, new FileSessionStorage(), agentTranscripts(args.agent)),
				);
	// The program runs on the accounts of Omoi Agent, picked as for one of its own sessions.
	const auth = await discoverSessionAuthStorage(undefined, { settings, cwd: sessionManager.getCwd() });
	const accounts = handover(known.kind, auth, sessionManager.getSessionId());
	const pid = process.pid;
	const served = await serveSession({
		name: known.name,
		place: {
			endpoint: agentSessionEndpoint(pid),
			tell: state => tellAgentSession(state),
			forget: () => forgetAgentSession(pid),
		},
		session: {
			kind: known.kind,
			sessionManager,
			settings: { mode: { approval: cfgToolsApprovalMode.get(settings) === "yolo" ? "yolo" : "ask", plan: false } },
			start: async onEvent => start({ cwd: sessionManager.getCwd(), onEvent, ...(await accounts.start()) }),
			accounts,
			forks: args.fork !== undefined,
			saved: savedSource(known.kind),
		},
	});
	// Its window shows what it is and does, and where it is opened.
	const hidePage = showPage(served.session, known.name);
	const stopped = Promise.withResolvers<void>();
	postmortem.exitCleanlyOnStopSignals();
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
	await server.start(session);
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

async function forkSaved(agent: string, id: string): Promise<SessionManager> {
	return forkConversation(await savedFile(agent, id));
}

/**
 * A new session beside the saved one at `file`, its transcript a copy of that one's as it stands, read without
 * disturbing a process that runs it: a step it is still writing is left out, a call it still runs is cut off. The
 * session then copies the agent's conversation (see the `forks` option).
 */
export async function forkConversation(file: string): Promise<SessionManager> {
	const cwd = (await readSessionHeaderPrefix(file))?.header.cwd;
	if (cwd === undefined) throw new Error(`${file} is no saved session`);
	return SessionManager.forkFrom(file, cwd, path.dirname(file), new FileSessionStorage(), {
		suppressBreadcrumb: true,
		repairInterruptedTail: true,
	});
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
