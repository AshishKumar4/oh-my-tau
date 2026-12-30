import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getBaseConfigRoot, isEnoent } from "@oh-my-pi/pi-utils";

function sessionsDir(): string {
	return path.join(getBaseConfigRoot(), "run", "sessions");
}

/** Local socket on which the live terminal session of process `pid` serves RPC (see `session-server.ts`). */
export function sessionEndpoint(pid: number): string {
	return ipcEndpoint(sessionsDir(), String(pid));
}

/**
 * The pids whose session socket lies in its folder: live, or left behind by a process that ended. Where sockets are
 * not files (named pipes), none.
 */
export async function sessionEndpointPids(): Promise<number[]> {
	const dir = sessionsDir();
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	return names.flatMap(name => {
		const pid = Number.parseInt(name, 10);
		return Number.isSafeInteger(pid) && pid > 0 && sessionEndpoint(pid) === path.join(dir, name) ? [pid] : [];
	});
}
