/**
 * `omp agent-session <agent> [--resume <session id>]`: runs one session of another agent in the working directory
 * until its program can no longer be started or the process is told to stop. The service starts it in a window of
 * its own; the apps reach it through the hub at its socket.
 */
import * as path from "node:path";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { canonicalProjectDir } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import {
	agentSessionEndpoint,
	agentTranscripts,
	forgetAgentSession,
	tellAgentSession,
} from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { discoverSessionAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { computeDefaultSessionDirAsync } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { postmortem } from "@oh-my-pi/pi-utils";
import { handover } from "../accounts/handover";
import { knownAgent } from "../known";
import { SessionServer } from "./server";
import { Session } from "./session";

export interface AgentSessionArgs {
	readonly agent: string;
	/** The id of a saved session of this agent to go on with. */
	readonly resume?: string;
}

/** Serves the session until the process is stopped. */
export async function runAgentSession(args: AgentSessionArgs): Promise<void> {
	const known = knownAgent(args.agent);
	// A program that is missing or too old is the session's problem to tell, not a reason to end.
	const start = await known.load();
	await Settings.init();
	const cwd = process.cwd();
	const sessionManager = args.resume
		? await openSaved(args.agent, args.resume)
		: SessionManager.create(
				cwd,
				await computeDefaultSessionDirAsync(cwd, new FileSessionStorage(), agentTranscripts(args.agent)),
			);
	// The program runs on the accounts of Omoi Agent, picked as for one of its own sessions.
	const auth = await discoverSessionAuthStorage(undefined, { settings, cwd: sessionManager.getCwd() });
	const accounts = handover(known.kind, auth, sessionManager.getSessionId());
	const pid = process.pid;
	const server = new SessionServer(
		known.name,
		{
			endpoint: agentSessionEndpoint(pid),
			tell: state => tellAgentSession(state),
			forget: () => forgetAgentSession(pid),
		},
		await canonicalProjectDir(sessionManager.getCwd()),
	);
	const session = new Session({
		kind: known.kind,
		sessionManager,
		settings: { mode: { approval: cfgToolsApprovalMode.get(settings) === "yolo" ? "yolo" : "ask", plan: false } },
		dialogs: server,
		start: async onEvent => start({ cwd: sessionManager.getCwd(), onEvent, ...(await accounts.start()) }),
		accounts,
	});
	const stopped = Promise.withResolvers<void>();
	postmortem.exitCleanlyOnStopSignals();
	const stopCleanup = postmortem.register("agent-session", async () => {
		await server.stop();
		await session.close();
		await sessionManager.close();
		auth.close();
		stopped.resolve();
	});
	try {
		// Served first: the session is there and readable while its program starts, and when it cannot.
		await server.start(session);
		await session.start();
		await stopped.promise;
	} finally {
		stopCleanup();
	}
}

/** The saved session `id` of `agent`, in whichever project folder it lies. */
async function openSaved(agent: string, id: string): Promise<SessionManager> {
	const root = agentTranscripts(agent);
	for await (const file of new Bun.Glob(`*/*_${id}.jsonl`).scan(root)) {
		const saved = path.join(root, file);
		return SessionManager.open(saved, path.dirname(saved), undefined, { throwIfMissing: true });
	}
	throw new Error(`No saved session ${id} of ${agent} is on this computer.`);
}
