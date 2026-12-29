/**
 * The terminals processes run on, and the names a person gave the tmux windows of those terminals.
 */
import { $which } from "@oh-my-pi/pi-utils";
import { tmuxWorkspace } from "../home/tmux";

const TIMEOUT_MS = 2_000;

export interface ProcessTerminal {
	/** Such as `/dev/pts/7`, as tmux names the terminals of its panes. */
	tty: string;
	/** The name a person gave the tmux window on it. */
	name?: string;
}

async function controllingTerminals(pids: readonly number[]): Promise<string> {
	const ps = $which("ps");
	if (!ps) return "";
	const child = Bun.spawn([ps, "-o", "pid=,tty=", "-p", pids.join(",")], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: TIMEOUT_MS,
	});
	return new Response(child.stdout).text();
}

/** The terminal of each of `pids` that has one, inside tmux or not. */
export async function processTerminals(pids: readonly number[]): Promise<Map<number, ProcessTerminal>> {
	if (pids.length === 0) return new Map();
	const [windows, listed] = await Promise.all([tmuxWorkspace().windows(), controllingTerminals(pids)]);
	const names = new Map<string, string>();
	for (const window of windows) for (const pane of window.panes) if (window.name) names.set(pane.tty, window.name);
	return new Map(
		listed.split("\n").flatMap(line => {
			const [pid, terminal] = line.trim().split(/\s+/);
			// ps shows `?` (`??` on macOS) for a process without a terminal.
			if (!terminal || terminal.startsWith("?")) return [];
			const tty = `/dev/${terminal}`;
			return [[Number(pid), { tty, name: names.get(tty) }]];
		}),
	);
}
