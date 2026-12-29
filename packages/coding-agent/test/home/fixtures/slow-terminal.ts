/**
 * A terminal that takes about `rate` bytes a second, as over a slow SSH connection, with Home in it: Home opens the
 * window `id`, whose shell runs `yes`, and the user presses ctrl+c; then a burst far faster than the terminal, which
 * ends with mouse off and bracketed paste on; then the shell ends in the middle of one more. Prints, as one line of
 * JSON, how soon `yes` ended, Home's memory meanwhile, the screen and modes after the first burst, and the modes the
 * terminal is left with.
 *
 *   slow-terminal.ts <id> <events> <rate>
 */
import * as fs from "node:fs";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";

const [id, events, rate] = process.argv.slice(2);
const COLUMNS = 160;
const ROWS = 45;
const pane = id!.slice(id!.indexOf("@"));
let fast = false;
const received: Uint8Array[] = [];
const terminal = new Bun.Terminal({
	cols: COLUMNS,
	rows: ROWS,
	data: (_terminal, data) => {
		received.push(data);
		// Nothing more is read meanwhile: the PTY fills up, and Home's writes wait, as they do for a slow terminal.
		if (!fast) Bun.sleepSync((data.length / Number(rate)) * 1000);
	},
});
const tmux = (...args: string[]) =>
	Bun.spawnSync(["tmux", ...args])
		.stdout.toString()
		.trim();
const home = Bun.spawn([process.execPath, `${import.meta.dir}/workspace.ts`, "open", id!, events!], { terminal });
const memory = () => Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${home.pid}/status`, "utf8"))?.[1]);

await Bun.sleep(1_500);
tmux("send-keys", "-t", pane, "yes", "Enter");
const megabytes: number[] = [];
for (let at = 0; at < 10; at++) {
	await Bun.sleep(500);
	megabytes.push(memory() / 1024);
}
// Timed apart from this process, whose reading stands still while the terminal is slow.
const until = `s=$(date +%s%N); until [ "$(tmux display-message -p -t ${pane} '#{pane_current_command}')" = sh ]; do :; done`;
const timer = Bun.spawn(["sh", "-c", `${until}; echo $(( ($(date +%s%N) - s) / 1000000 ))`], { stdout: "pipe" });
terminal.write("\x03");
const answered = Number((await new Response(timer.stdout).text()).trim());
await Bun.sleep(2_000);
megabytes.push(memory() / 1024);
// What ends the burst comes while what the terminal cannot take is dropped, by Home or by tmux: only tmux drawing
// everything anew shows it.
const burst = `'${process.execPath}' '${import.meta.dir}/burst.ts'`;
tmux("send-keys", "-t", pane, burst, "Enter");
await Bun.sleep(3_000);
fast = true;
await Bun.sleep(1_000);

const screen = new VirtualTerminal({ cols: COLUMNS, rows: ROWS, scrollback: 0 });
const bytes = Buffer.concat(received);
await new Promise<void>(resolve => screen.write(bytes, resolve));
const rows = Array.from(
	{ length: ROWS },
	(_, row) => screen.buffer.active.getLine(row)?.translateToString(true).trimEnd() ?? "",
);
const modes = (...names: string[]) => {
	const text = Buffer.concat(received).toString("latin1");
	return Object.fromEntries(
		names.map(mode => [mode, text.lastIndexOf(`\x1b[?${mode}h`) > text.lastIndexOf(`\x1b[?${mode}l`)]),
	);
};
const seen = {
	answered,
	megabytes,
	shown: rows.slice(1),
	pane: tmux("capture-pane", "-p", "-t", pane)
		.split("\n")
		.map(row => row.trimEnd()),
	modes: modes("1000", "1006", "2004"),
};

fast = false;
tmux("set-option", "-g", "mouse", "on");
tmux("send-keys", "-t", pane, "yes | head -c 20000000; exit", "Enter");
await home.exited;
fast = true;
await Bun.sleep(1_000);
console.log(JSON.stringify({ ...seen, left: modes("1000", "1006", "1049", "2004") }));
terminal.close();
process.exit(0);
