import { afterAll, beforeAll } from "bun:test";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

/**
 * Give the suite that calls it an agent directory of its own for its whole run: the blobs its sessions write, the
 * records gc reads and the breadcrumbs go there, never to the developer's.
 */
export function useOwnAgentDir(prefix: string): void {
	let agent: TempDir | undefined;
	let previous: string | undefined;
	beforeAll(() => {
		previous = getAgentDir();
		agent = TempDir.createSync(prefix);
		setAgentDir(agent.path());
	});
	afterAll(() => {
		if (previous !== undefined) setAgentDir(previous);
		agent?.removeSync();
	});
}
