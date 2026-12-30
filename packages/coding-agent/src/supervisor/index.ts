/**
 * The supervisor of each session that can supervise: an interactive session of the terminal. The `/supervise`
 * command and the room's state find it here.
 */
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
	const supervisor = new Supervisor(session, {
		room: () => agentMesh()?.peers({ allProjects: true }) ?? [],
		changed: () => agentMesh()?.republish(),
	});
	supervisors.set(session, supervisor);
	void supervisor.start();
	// Another conversation in this terminal: what its journal records.
	const unsubscribe = session.registerSessionChangeCallback(() => void supervisor.start());
	return () => {
		unsubscribe();
		supervisors.delete(session);
		supervisor.close();
	};
}
