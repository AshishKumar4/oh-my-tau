/**
 * Records an example of every frame of the remote protocol (docs/remote-protocol.md) from a real `omp remote stdio`,
 * in a home and on tmux servers of its own, into the `.jsonl` files beside it: one line a frame,
 * `{"from": "client" | "hub", "frame": …}`, in the order they went. Names, folders and the computer are made neutral.
 *
 *   bun test/remote/fixtures/record.ts
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ScreenClient } from "../screen-client";
import { CLI, type Frame, Home, Wire } from "../wire";

const HERE = import.meta.dir;

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what}`);
		await Bun.sleep(25);
	}
}

/** The frames of `wire` from `start` on, as a file of their own, with nothing of this computer or its user in them. */
function save(name: string, wire: Wire, home: Home, start: number): number {
	const swaps: [string, string][] = [
		[fs.realpathSync(home.path(".")), "/home/me"],
		[home.path("."), "/home/me"],
		[os.hostname().replace(/\.local$/, ""), "workstation"],
		[os.userInfo().username, "me"],
	];
	const lines = wire.log.slice(start).map(entry => {
		let json = JSON.stringify(entry);
		for (const [from, to] of swaps) json = json.replaceAll(from, to);
		return json;
	});
	fs.writeFileSync(path.join(HERE, `${name}.jsonl`), `${lines.join("\n")}\n`);
	return wire.log.length;
}

await using home = new Home();
fs.writeFileSync(
	home.path(".tmux.conf"),
	"set -g set-clipboard on\nset -g history-limit 1000\nbind -r M-Up resize-pane -U 5\n",
);
fs.mkdirSync(home.path("work"));
await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env, true);
let mark = 0;

// The first frames, a request and its answer, and one that fails.
await wire.next(frame => frame.t === "sessions" && Array.isArray(frame.sessions));
await wire.ask("recent");
await wire.ask("nonsense");
await until(() => wire.log.some(({ frame }) => frame.t === "sessions" && frame.theme !== undefined), "the theme");
mark = save("ready", wire, home, mark);

// Terminals: the list, a terminal the user starts in tmux, and what the client does.
await wire.ask("terminals");
await home.tmux([
	"new-session",
	"-d",
	"-s",
	"work",
	"-x",
	"100",
	"-y",
	"30",
	"-c",
	home.path("work"),
	"--",
	"sh",
	"-i",
]);
await wire.next(frame => frame.t === "terminals");
const started = (await wire.ask("terminal", { do: "start", cwd: home.path("work") })).data as {
	terminal: { id: string; panes: { id: string; pid: number }[] };
};
await wire.ask("terminal", { do: "rename", terminal: started.terminal.id, name: "build" });
await wire.ask("terminal", { do: "bindings", terminal: started.terminal.id });
await wire.ask("terminal", {
	do: "close",
	terminal: started.terminal.id,
	panes: started.terminal.panes.map(({ id, pid }) => ({ id, pid })),
});
await wire.next(frame => frame.t === "terminals" && Array.isArray(frame.gone));
mark = save("terminals", wire, home, mark);

// A screen: typing, styles, wide and joined characters, scrolling into history, its lines, a title, a copy, a bell,
// the alternate screen with the mouse, a new size, the window taken by another view, and the end.
const listed = (await wire.ask("terminals")).data as { group: string; panes: { id: string; pid: number }[] }[];
const pane = listed.find(terminal => terminal.group === "work")!.panes[0]!;
const view = new ScreenClient(wire, "a");
view.open(pane, 100, 30);
await view.until(() => view.steps.some(step => step.sizes === true));
view.send([{ t: "echo hi" }, { k: "Enter" }]);
await view.until(() => view.text().some(row => row === "hi"));
view.send([
	{ t: "printf '\\033[1;32mok\\033[0m e\\314\\201 \\360\\237\\207\\251\\360\\237\\207\\252 日本\\n'" },
	{ k: "Enter" },
]);
await view.until(() => view.text().some(row => row.startsWith("ok")));
view.send([{ t: "seq 1 60" }, { k: "Enter" }]);
await view.until(() => view.text().some(row => row === "60"));
await view.quiet();
await view.fetch(view.lines[0], Math.min(view.lines[1], view.lines[0] + 5));
view.send([{ t: "printf '\\033]2;a title\\007\\033]52;c;aGVsbG8=\\007\\007'" }, { k: "Enter" }]);
await view.until(() => view.bells > 0 && view.clips.length > 0);
view.send([
	{ t: "printf '\\033[?1049h\\033[?1000h\\033[Hfull screen'; read x; printf '\\033[?1000l\\033[?1049l'" },
	{ k: "Enter" },
]);
await view.until(() => view.modes.alternate === true && view.modes.mouse === "click");
view.send([{ m: ["press", "left", 0, 0, ""] }, { p: "pasted" }, { k: "Enter" }]);
await view.until(() => view.modes.alternate === undefined);
wire.send({ v: "a", size: [90, 24] });
await view.until(() => view.columns === 90);
const other = new ScreenClient(wire, "b");
other.open(pane, 80, 24);
await view.until(() => view.steps.some(step => step.sizes === false));
wire.send({ v: "b", close: true });
view.send([{ t: "exit" }, { k: "Enter" }]);
await view.until(() => view.ended !== undefined);
// A pane that runs another program than the client thinks.
const stale = new ScreenClient(wire, "c");
stale.open({ id: pane.id, pid: pane.pid }, 80, 24);
await stale.until(() => stale.ended !== undefined);
mark = save("screen", wire, home, mark);

// A session: started, listed, opened and followed, then ended.
const { pid } = (await wire.ask("start", { cwd: home.path("work") })).data as { pid: number };
const lists = (frame: Frame) =>
	frame.t === "sessions" && Array.isArray(frame.changed) && frame.changed.some(session => session.pid === pid);
await wire.next(lists);
wire.send({ op: "open", pid });
wire.send({ s: pid, f: { type: "follow", id: "follow" } });
await wire.next(frame => frame.s === pid && (frame.f as Frame).type === "response");
await wire.ask("end", { pid });
await wire.next(frame => frame.t === "closed" && frame.pid === pid);
await wire.next(frame => frame.t === "sessions" && Array.isArray(frame.gone));
mark = save("sessions", wire, home, mark);
