/**
 * The supervisor of each session that can supervise: an interactive session of the terminal. The `/supervise`
 * command finds it here.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { agentMesh } from "../irc/mesh";
import type { AgentSession } from "../session/agent-session";
import { Supervisor } from "./supervisor";

const supervisors = new WeakMap<AgentSession, Supervisor>();

/** The supervisor of `session`; none for a session that cannot supervise. */
export function supervisorOf(session: AgentSession): Supervisor | undefined {
	return supervisors.get(session);
}

/** Lets `session` supervise: it takes up what its journal records, and owns what `/supervise` assigns. */
export function bindSupervisor(session: AgentSession): () => void {
	const supervisor = new Supervisor(session, { room: () => agentMesh()?.peers({ allProjects: true }) ?? [] });
	supervisors.set(session, supervisor);
	const start = () =>
		void supervisor
			.start()
			.catch(error => logger.warn("A supervisor could not take up its sessions", { error: String(error) }));
	start();
	// Another conversation in this terminal: what its journal records.
	const unsubscribe = session.registerSessionChangeCallback(start);
	return () => {
		unsubscribe();
		supervisors.delete(session);
		supervisor.close();
	};
}
