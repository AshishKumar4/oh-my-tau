/**
 * An Oh My Pi that is not Omoi, as an agent over `omp --mode rpc`: pi's protocol with more of its own. A turn ends at
 * its prompt's `prompt_result`; its subagents are told; a turn is gone back to in place. Its tools are Omoi's.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { $whichAll, isEnoent } from "@oh-my-pi/pi-utils";
import type { Agent, AgentStart, StartAgent } from "../agent";
import { type FoundProgram, findProgram, type ProgramSpec } from "../wire/find";
import { decode, type RpcAgentSpec, rpcAgent } from "./rpc";
import { programsEnvironment } from "../environment";

export const OMP_PROGRAM: ProgramSpec = {
	name: "Oh My Pi",
	command: "omp",
	// `switch_session` by the session's id, which the copy of a fork reads back by.
	minVersion: "19.4.2",
	install: "install it from https://github.com/can1357/oh-my-pi (Omoi's own omp does not count).",
	update: "update it with `omp update`.",
	version: output => /\bomp\/(\d+\.\d+\.\d+)/.exec(output)?.[1],
};

const restoredQueue = type({ steering: "unknown[]" });

async function realPath(file: string): Promise<string | undefined> {
	try {
		return await fs.realpath(file);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Omoi's own omp: the program that runs now, or an `omp` whose `omoi` beside it is the same file. */
async function isOmoi(candidate: string): Promise<boolean> {
	const real = await realPath(candidate);
	if (real === (await realPath(process.execPath))) return true;
	return real !== undefined && real === (await realPath(path.join(path.dirname(candidate), "omoi")));
}

/** An omp that is not Omoi: at `where` (a setting), or the first on PATH. */
export async function findOmp(
	options: { where?: string; env?: Record<string, string | undefined> } = {},
): Promise<FoundProgram> {
	if (options.where !== undefined) return findProgram(OMP_PROGRAM, options);
	const env = options.env ?? (await programsEnvironment());
	// Of the copies that are not Omoi, the first that works with Omoi; else the first one's problem.
	let first: FoundProgram | undefined;
	for (const candidate of $whichAll("omp", { PATH: env.PATH ?? "" })) {
		if (await isOmoi(candidate)) continue;
		const checked = await findProgram(OMP_PROGRAM, { env, where: candidate });
		if (checked.found) return checked;
		first ??= checked;
	}
	return (
		first ?? {
			found: false,
			reason: "missing",
			message: `${OMP_PROGRAM.name} is not installed: ${OMP_PROGRAM.install}`,
		}
	);
}

export const OMP: RpcAgentSpec = {
	kind: "omp",
	name: "Oh My Pi",
	capabilities: {
		steer: true,
		resume: true,
		fork: true,
		rewind: true,
		images: true,
		models: true,
		efforts: true,
		movesAccounts: false,
		compact: true,
		plan: false,
		// Its RPC mode asks nothing: it runs as it is set to.
		approvals: false,
	},
	resume: conversation => ["--resume", conversation],
	tool: (name, args) => ({ tool: name, args }),
	commands: "get_available_commands",
	endsAt: "prompt_result",
	forkCuts: "after",
	copyWhole: "fork",
	stop: async client => {
		const restored = decode(restoredQueue, await client.request({ type: "abort_and_restore_queue" }), "queue");
		return restored.steering.length;
	},
	// The run is over: nothing is left to abort but the queue to take back.
	dropQueue: async client => {
		await client.request({ type: "abort_and_restore_queue" });
	},
	framing: "v2",
	reasoningLevels: ["minimal", "low", "medium", "high", "xhigh"],
	subagents: true,
};

export const startOmp: StartAgent = async start => {
	const found = await findOmp();
	if (!found.found) throw new Error(found.message);
	return ompAgent(start, found.path);
};

/** The omp at `program`, found beforehand. */
export function ompAgent(start: AgentStart, program: string): Agent {
	return rpcAgent(OMP, start, program);
}
