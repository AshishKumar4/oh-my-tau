import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils";

/** Local socket on which the live terminal session of process `pid` serves RPC (see `session-server.ts`). */
export function sessionEndpoint(pid: number): string {
	return ipcEndpoint(path.join(getBaseConfigRoot(), "run", "sessions"), String(pid));
}
