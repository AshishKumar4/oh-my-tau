/**
 * The agents Omoi runs as sessions beside Omoi Agent. The one list of them: what the apps offer, what the service
 * starts and what the session process runs all come from here.
 */
import type { AgentKind, StartAgent } from "./agent";
import type { FoundProgram } from "./wire/find";

export interface KnownAgent {
	readonly kind: AgentKind;
	/** The name people know it by: "Claude Code". */
	readonly name: string;
	/** Its program on this computer, or the sentence that says what is wrong and what to do. */
	find(): Promise<FoundProgram>;
	/** What starts it, loaded once it is needed. */
	load(): Promise<StartAgent>;
}

/** In the order the apps offer them. */
export const KNOWN_AGENTS: readonly KnownAgent[] = [
	{
		kind: "codex",
		name: "Codex",
		find: () => import("./wire/codex/program").then(({ findCodex }) => findCodex()),
		load: () => import("./agents/codex").then(({ startCodex }) => startCodex),
	},
	{
		kind: "claude",
		name: "Claude Code",
		find: () => import("./wire/claude/program").then(({ findClaude }) => findClaude()),
		load: () => import("./agents/claude").then(({ startClaude }) => startClaude),
	},
	{
		kind: "agy",
		name: "Antigravity CLI",
		find: () => import("./agents/agy").then(({ findAgy }) => findAgy()),
		load: () => import("./agents/agy").then(({ startAgy }) => startAgy),
	},
];
=======
		kind: "codex",
		name: "Codex",
		find: () => import("./wire/codex/program").then(({ findCodex }) => findCodex()),
		load: () => import("./agents/codex").then(({ startCodex }) => startCodex),
>>>>>>> agents/a
	},
];

/** An agent as the apps offer it. */
export interface AgentOffer {
	id: AgentKind;
	name: string;
	/** Why it cannot start now, and what to do about it. */
	problem?: string;
}

export function knownAgent(kind: AgentKind): KnownAgent {
	const known = KNOWN_AGENTS.find(agent => agent.kind === kind);
	if (!known) throw new Error(`Omoi knows no agent called ${kind}.`);
	return known;
}

export function agentOffers(): Promise<AgentOffer[]> {
	return Promise.all(
		KNOWN_AGENTS.map(async ({ kind, name, find }) => {
			const program = await find();
			return program.found ? { id: kind, name } : { id: kind, name, problem: program.message };
		}),
	);
}
