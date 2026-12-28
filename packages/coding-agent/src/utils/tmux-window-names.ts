/**
 * The names a person gave their tmux windows. A window that tmux itself names, after whatever runs in it, has none.
 */
import { $which } from "@oh-my-pi/pi-utils";

const TIMEOUT_MS = 2_000;
/** Separated by a character no name holds. */
const FORMAT = "#{automatic-rename}\t#{pane_current_command}\t#{pane_tty}\t#{window_name}";

async function read(command: string, args: readonly string[]): Promise<string> {
	const binary = $which(command);
	if (!binary) return "";
	const child = Bun.spawn([binary, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		timeout: TIMEOUT_MS,
	});
	return new Response(child.stdout).text();
}

/** Name by terminal, for the panes `tmux` lists. */
function namesByTerminal(listed: string): Map<string, string> {
	return new Map(
		listed.split("\n").flatMap(line => {
			const [isAutomatic, command, terminal, ...rest] = line.split("\t");
			const name = rest.join(" ").trim();
			return terminal && name && isAutomatic === "0" && name !== command ? [[terminal, name]] : [];
		}),
	);
}

/** The name of the window this process runs in. */
export async function ownWindowName(): Promise<string | undefined> {
	const pane = process.env.TMUX && process.env.TMUX_PANE;
	if (!pane) return undefined;
	return namesByTerminal(await read("tmux", ["display-message", "-p", "-t", pane, FORMAT]))
		.values()
		.next().value;
}

/** The window names of other processes, by pid. */
export async function windowNames(pids: readonly number[]): Promise<Map<number, string>> {
	if (pids.length === 0) return new Map();
	const [listed, processes] = await Promise.all([
		read("tmux", ["list-panes", "-a", "-F", FORMAT]),
		read("ps", ["-o", "pid=,tty=", "-p", pids.join(",")]),
	]);
	const names = namesByTerminal(listed);
	return new Map(
		processes.split("\n").flatMap(line => {
			const [pid, terminal] = line.trim().split(/\s+/);
			const name = terminal && names.get(`/dev/${terminal}`);
			return name ? [[Number(pid), name]] : [];
		}),
	);
}
