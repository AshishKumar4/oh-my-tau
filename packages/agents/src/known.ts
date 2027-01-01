/**
 * The agents Omoi runs as sessions beside Omoi Agent. The one list of them: what the apps offer, what the service
 * starts and what the session process runs all come from here.
 */
import * as path from "node:path";
import type { AgentKind, StartAgent } from "./agent";
import {
	ACP_PROGRAMS,
	type AcpProgram,
	acpFile,
	findAcpProgram,
	type NamedAcpAgent,
	namedAcpAgents,
	startAcpProgram,
} from "./agents/acp-programs";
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
	{
		kind: "pi",
		name: "pi",
		find: () => import("./wire/pi/program").then(({ findPi }) => findPi()),
		load: () => import("./agents/pi").then(({ startPi }) => startPi),
	},
	{
		kind: "omp",
		name: "Oh My Pi",
		find: () => import("./agents/omp").then(({ findOmp }) => findOmp()),
		load: () => import("./agents/omp").then(({ startOmp }) => startOmp),
	},
];

/** An agent that speaks ACP as it is, Omoi's or the user's; Omoi keeps what it needs for it beside `acp.json`. */
function acpAgent(program: AcpProgram, places: AgentPlaces): KnownAgent {
	const find = () => findAcpProgram(program, places.env);
	const folder = path.join(path.dirname(places.acpFile ?? acpFile()), program.id);
	return {
		kind: program.id,
		name: program.name,
		find,
		load: async () => async start => {
			const found = await find();
			if (!found.found) throw new Error(found.message);
			return startAcpProgram(program, found, folder)(start);
		},
	};
}

/**
 * Where the agents are read from: the user's `acp.json`, and the environment their programs are found in; the one
 * programs are found in without (see `programsEnvironment`).
 */
export interface AgentPlaces {
	readonly acpFile?: string;
	readonly env?: Record<string, string | undefined>;
}

/** Every agent Omoi runs, read now: its own, the ACP agents it knows, and those of the user's `acp.json`. */
function allAgents(places: AgentPlaces = {}): { agents: KnownAgent[]; named: NamedAcpAgent[] } {
	const own = [...KNOWN_AGENTS, ...ACP_PROGRAMS.map(program => acpAgent(program, places))];
	const named = namedAcpAgents(new Set(own.map(agent => agent.kind)), places.acpFile);
	const theirs = named.flatMap(agent => (agent.program ? [acpAgent(agent.program, places)] : []));
	return { agents: [...own, ...theirs], named };
}

/** An agent as the apps offer it. */
export interface AgentOffer {
	id: AgentKind;
	name: string;
	/** Why it cannot start now, and what to do about it. */
	problem?: string;
}

export function knownAgent(kind: AgentKind, places?: AgentPlaces): KnownAgent {
	const known = allAgents(places).agents.find(agent => agent.kind === kind);
	if (!known) throw new Error(`Omoi knows no agent called ${kind}.`);
	return known;
}

/** The name of an agent; of one Omoi does not know, its kind. */
export function agentName(kind: AgentKind, places?: AgentPlaces): string {
	return allAgents(places).agents.find(agent => agent.kind === kind)?.name ?? kind;
}

/**
 * The agents to offer: Omoi's own, each with what keeps it from starting; an ACP agent Omoi knows only where it is
 * installed, so that nobody is offered what they do not have; the user's, each with what is wrong with its entry.
 */
export async function agentOffers(places?: AgentPlaces): Promise<AgentOffer[]> {
	const { agents, named } = allAgents(places);
	const wrong = named.flatMap(agent =>
		agent.problem ? [{ id: agent.id, name: agent.name, problem: agent.problem }] : [],
	);
	const offers = await Promise.all(
		agents.map(async ({ kind, name, find }): Promise<AgentOffer | undefined> => {
			const program = await find();
			if (program.found) return { id: kind, name };
			// One Omoi knows that is not installed is not offered; one that is, too old or broken, says so.
			const absent = program.reason === "missing" && ACP_PROGRAMS.some(acp => acp.id === kind);
			return absent ? undefined : { id: kind, name, problem: program.message };
		}),
	);
	return [...offers.flatMap(offer => (offer ? [offer] : [])), ...wrong];
}
