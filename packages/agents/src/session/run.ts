/**
 * `omp agent-session <agent> [--resume <session id>]`: runs one session of another agent in the working directory
 * until its program can no longer be started or the process is told to stop. The service starts it in a window of
 * its own; the apps reach it through the hub at its socket.
 */
import * as fs from "node:fs";
import { canonicalProjectDir } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import {
	agentSessionEndpoint,
	agentTranscript,
	forgetAgentSession,
	tellAgentSession,
} from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { readSessionHeaderPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { postmortem } from "@oh-my-pi/pi-utils";
import { useUserEnvironment } from "../environment";
import { knownAgent } from "../known";
import { Door, type SessionPlace } from "./door";
import { showStarting } from "./page";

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

/**
 * What the session's transcript is, known before anything of the session loads: a new one, with its id, or a saved
 * one this process claimed (see `openConversation`).
 */
export interface Opening {
	readonly kind: "open";
	readonly cwd: string;
	readonly sessionId: string;
	/** The saved transcript; none for a new session. */
	readonly file?: string;
	readonly title?: string;
	/** The storage that holds the claim of the saved transcript. */
	readonly storage: FileSessionStorage;
}

/**
 * Serves the session until the process is stopped. It is there first: where its transcript is known now, its door
 * opens and its state is told before anything else of it loads, and its window shows it starting; the rest of it,
 * and its agent's program, start behind. A copy, and a conversation begun outside, are made first.
 */
export async function runAgentSession(args: AgentSessionArgs): Promise<void> {
	leaveTerminal();
	postmortem.exitCleanlyOnStopSignals();
	// Its programs are found and started as in the user's terminal; the shell is read meanwhile.
	useUserEnvironment();
	const known = knownAgent(args.agent);
	const pid = process.pid;
	const place: SessionPlace = {
		endpoint: agentSessionEndpoint(pid),
		tell: state => tellAgentSession(state),
		forget: () => forgetAgentSession(pid),
	};
	const opening = await opens(args);
	let door: Door | undefined;
	let hidePage = () => {};
	let stopCleanup = () => {};
	if (opening.kind === "open") {
		const opened = await Door.open(place);
		door = opened;
		stopCleanup = postmortem.register("agent-session-door", async () => {
			await opened.close();
			await place.forget();
		});
		await place.tell({
			pid,
			agent: known.kind,
			project: await canonicalProjectDir(opening.cwd),
			sessionFile: opening.file ?? null,
			sessionId: opening.sessionId,
			cwd: opening.cwd,
			status: "idle",
			lastActivity: Date.now(),
			agents: [],
			...(opening.title !== undefined && { title: opening.title }),
		});
		hidePage = showStarting(known.name, opening.cwd, opening.title);
	}
	const { serveAgentSession } = await import("./serve");
	await serveAgentSession({
		args,
		known,
		place,
		opening,
		door,
		handOver: () => {
			hidePage();
			stopCleanup();
		},
	});
}

/** A transcript still to be made before the session is there: a copy of saved session `id`, or one begun outside. */
export type Making = { readonly kind: "fork"; readonly id: string } | { readonly kind: "import"; readonly id: string };

/**
 * The transcript the session opens, where it is known without loading the session: a new one, or a saved one it
 * keeps, claimed for this process; else the one still to be made.
 */
async function opens(args: AgentSessionArgs): Promise<Opening | Making> {
	const storage = new FileSessionStorage();
	if (args.fork !== undefined) return { kind: "fork", id: args.fork };
	if (args.resume === undefined) return { kind: "open", cwd: process.cwd(), sessionId: Bun.randomUUIDv7(), storage };
	const file = await agentTranscript(args.agent, args.resume);
	if (!file) return { kind: "import", id: args.resume };
	const header = (await readSessionHeaderPrefix(file))?.header;
	if (!header) throw new Error(`${file} is no saved session`);
	if (!storage.claimSession(header.id, file)) throw new Error("This conversation is open already");
	return {
		kind: "open",
		cwd: header.cwd,
		sessionId: header.id,
		file,
		...(header.title !== undefined && { title: header.title }),
		storage,
	};
}
