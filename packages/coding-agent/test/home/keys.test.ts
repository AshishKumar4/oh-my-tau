/**
 * The user's own tmux keys in the real Home (`omp home` on a PTY), against a real tmux: run for the pane in view with
 * nothing of the session borrowed, a script given up as the user leaves, and what the user types or clicks after a
 * key going where it went as Home took it; the owner's layouts across Home's own commands, and after an older Home.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { layoutText, parseLayout, tmuxResize } from "../../src/home/tmux-layout";
import { Home, Lab, Pty, showing, until, windowState } from "./lab";
import { keysTest, windowsTest } from "./tmux-at";

const TEST_MS = 60_000;
/** The prefix key of tmux, as the lab's server has it. */
const PREFIX = "\x02";
const press = (x: number, y: number) => `\x1b[<0;${x};${y}M`;
const release = (x: number, y: number) => `\x1b[<0;${x};${y}m`;

/** A program that shows `name`, then what it reads, Enter as `^M`, nothing of it echoed by the terminal. */
const program = (name: string) => ["sh", "-c", `printf '${name}'; stty raw -echo; exec cat -v`];

/**
 * A `tmux` for Home's PATH, by which what tmux tells a window's own client reaches Home `ms` late; the client the user's
 * commands run on, and every other use of tmux, as they are. Stopping a client of control mode would not do it: tmux
 * writes to its output itself.
 */
function lateWindowClient(lab: Lab, ms: number): Record<string, string> {
	const real = Bun.which("tmux")!;
	const bin = lab.path("bin");
	const late = lab.path("late.ts");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		late,
		`for await (const chunk of Bun.stdin.stream()) setTimeout(() => process.stdout.write(chunk), ${ms});\n`,
	);
	fs.writeFileSync(
		`${bin}/tmux`,
		`#!/bin/sh\ncase " $* " in *" -C "*no-output*) ;; *" -C "*) '${real}' "$@" | '${process.execPath}' '${late}'; exit ;; esac\nexec '${real}' "$@"\n`,
		{ mode: 0o755 },
	);
	return { PATH: `${bin}:${lab.env.PATH}` };
}

const current = async (lab: Lab, session: string) =>
	(await lab.tmux(["display-message", "-p", "-t", `=${session}:`, "#{window_name}"])).trim();
const panes = async (lab: Lab, target: string) =>
	(await lab.tmux(["list-panes", "-t", target, "-F", "#{pane_id}#{?pane_active, active,}"])).trim().split("\n");
const layoutOf = async (lab: Lab, target: string) =>
	(await lab.tmux(["display-message", "-p", "-t", target, "#{window_layout}"])).trim();

describe.skipIf(!Bun.which("tmux"))("the user's tmux keys within Home", () => {
	windowsTest(
		"runs a key's script for the pane in view with the owner's client left on its window, all the while",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), 'bind-key R run-shell "sleep 2"\n');
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "first", "-x", "100", "-y", "30", "--", "cat"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "second", "--", ...program("SECOND")]);
			await using user = new Pty(100, 31);
			const client = lab.attach(user, "work");
			await until(
				async () => (await lab.tmux(["list-clients", "-F", "#{client_name}"])).trim() !== "",
				"the client",
			);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.select("second");
			await home.open();
			await until(() => pty.sees("SECOND"), "the second window in Home");
			pty.type(`${PREFIX}R`);
			pty.type("after-script");
			// While the script runs, the session's current window is the owner's, the first.
			for (let at = 0; at < 6; at++) {
				expect(await current(lab, "work")).toBe("first");
				await Bun.sleep(250);
			}
			await until(() => showing(lab, "=work:second", "after-script"), "what was typed after the script");
			expect(await current(lab, "work")).toBe("first");
			client.kill();
			await client.exited;
		},
		TEST_MS,
	);

	keysTest(
		"gives up a key's script that never ends once the user leaves the window, and quits",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), 'bind-key R run-shell "sleep 600"\n');
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "hangs", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("hangs");
			await home.open();
			pty.type(`${PREFIX}R`);
			pty.type("behind-it\r");
			await Bun.sleep(500);
			await home.back();
			pty.type("q");
			const quit = await Promise.race([home.child.exited.then(() => true), Bun.sleep(8_000).then(() => false)]);
			expect(quit).toBe(true);
			expect(await showing(lab, "=work:", "behind-it")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"goes to the sidebar when the last pane of a window among others closes, and types into no other window",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "first", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "closing", "--", "cat"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "third", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.select("closing");
			await home.open();
			pty.type(`${PREFIX}x`);
			await until(() => pty.sees("Close this pane"), "the question");
			await Bun.sleep(400);
			// Typed right behind the answer: for where tmux has the keys after the pane closed, which is nowhere.
			pty.type("ystray\r");
			await until(() => home.inSidebar(), "the sidebar, the window gone");
			await Bun.sleep(800);
			for (const window of ["first", "third"]) expect(await showing(lab, `=work:${window}`, "stray")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"types what comes right after the prefix and n into the next window, and after c into the new one",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), 'bind-key c new-window -c "$HOME"\n');
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "first", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "second", "--", "cat"]);
			await using user = new Pty(100, 31);
			const client = lab.attach(user, "work");
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			pty.type(`${PREFIX}nto-second\r`);
			await until(() => showing(lab, "=work:second", "to-second"), "the typing in the next window");
			expect(await showing(lab, "=work:first", "to-second")).toBe(false);
			pty.type(`${PREFIX}cto-new\r`);
			await until(
				async () =>
					(await lab.tmux(["list-windows", "-t", "=work", "-F", "#{window_id}"])).trim().split("\n").length === 3,
				"the new window",
			);
			await until(() => showing(lab, "=work:2", "to-new").catch(() => false), "the typing in the new window");
			expect(await showing(lab, "=work:second", "to-new")).toBe(false);
			// The owner's client stays where it was.
			expect(await current(lab, "work")).toBe("first");
			client.kill();
			await client.exited;
		},
		TEST_MS,
	);

	keysTest(
		"after the prefix and x, takes Enter typed with it for the question, which reaches no program",
		async () => {
			await using lab = new Lab();
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"asks",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("ASKS"),
			]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", ...program("OTHER")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("asks");
			await home.open();
			await until(() => pty.sees("ASKS"), "the program");
			// The keys after the prefix are read as it comes: x and Enter wait for them, in their places.
			pty.type(`${PREFIX}x\r`);
			await until(() => pty.sees("Close this pane"), "the question");
			await Bun.sleep(500);
			expect(await showing(lab, "=work:.0", "^M")).toBe(false);
			expect(pty.sees("Close this pane")).toBe(true);
		},
		TEST_MS,
	);

	keysTest(
		"makes the pane in view active with a key bound to select-pane, as it stays, though another client moved since",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key S select-pane\n");
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"two",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("LEFT"),
			]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:", "--", ...program("RIGHT")]);
			const [left, right] = (await panes(lab, "=work:")).map(pane => pane.split(" ")[0]!);
			await using pty = new Pty(160, 40);
			// What tmux tells the window's own client reaches Home two seconds late.
			await using home = new Home(lab, pty, undefined, lateWindowClient(lab, 2000));
			await home.listing("two");
			await home.open();
			await until(() => pty.sees("RIGHT"), "both panes", 20_000);
			// The prefix, and Home's keys read for it.
			pty.type(PREFIX);
			await Bun.sleep(3000);
			// Another client makes the right pane active, which Home has not heard of when the user's key comes.
			await lab.tmux(["select-pane", "-t", right!]);
			pty.type("S");
			await until(async () => (await panes(lab, "=work:")).includes(`${left} active`), "the pane in view active");
			await Bun.sleep(3000);
			expect(await panes(lab, "=work:")).toContain(`${left} active`);
		},
		TEST_MS,
	);

	keysTest(
		"runs a key of two groups as tmux does: an error in the first, and the second runs all the same",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key G {\n  select-pane -t %999\n  split-window\n}\n");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "groups", "-x", "120", "-y", "40", "--", "cat"]);
			expect(await lab.tmux(["list-keys", "-T", "prefix", "G"])).toContain("\\;\\;");
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("groups");
			await home.open();
			pty.type(`${PREFIX}G`);
			await until(async () => (await panes(lab, "=work:")).length === 2, "the split of the second group");
		},
		TEST_MS,
	);

	windowsTest(
		"keeps the layout the owner gave the panes elsewhere, across a click of the user's in Home, as Home leaves",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "split", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("split");
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "Home's size");
			// The owner moves the edge between the panes in a terminal of their own.
			await lab.tmux(["resize-pane", "-t", "=work:.0", "-x", "30"]);
			const theirs = await layoutOf(lab, "=work:");
			await Bun.sleep(500);
			// The user clicks into the right pane in Home.
			const row = pty.rows().findIndex(line => line.includes("│")) + 1;
			const x = 37 + 1 + 31 + 5;
			pty.type(press(x, row) + release(x, row));
			await until(async () => (await panes(lab, "=work:"))[1]!.endsWith(" active"), "the right pane active");
			await home.quit();
			// Back at the window's own size, the owner's edge where tmux puts it, not the layout before Home.
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
			expect(await layoutOf(lab, "=work:")).toBe(layoutText(tmuxResize(parseLayout(theirs)!, 120, 40)));
		},
		TEST_MS,
	);

	windowsTest(
		"lays the owner's panes out as before again after an older Home gave back only the size of one that was killed",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "big", "-n", "big", "-x", "239", "-y", "65", "--", "cat"]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=big:", "--", "cat"]);
			const ids = (await panes(lab, "=big:")).map(pane => Number(pane.split(" ")[0]!.slice(1)));
			await lab.tmux([
				"select-layout",
				"-t",
				"=big:",
				layoutText(parseLayout(`0000,239x65,0,0{82x65,0,0,${ids[0]},156x65,83,0,${ids[1]}}`)!),
			]);
			const before = await layoutOf(lab, "=big:");
			await using pty = new Pty(180, 45);
			let home = new Home(lab, pty);
			await home.listing("big");
			await home.open();
			await until(async () => (await windowState(lab, "=big:")).startsWith("143x45 marked"), "Home's size");
			home.child.kill("SIGKILL");
			await home.child.exited;
			await home[Symbol.asyncDispose]();
			// What the installed Home does for a sizer that ended: the size and the policy back, its marks gone, no more.
			await lab.tmux(["resize-window", "-t", "=big:", "-x", "239", "-y", "65"]);
			await lab.tmux(["set-option", "-wu", "-t", "=big:", "window-size"]);
			await lab.tmux(["set-option", "-wu", "-t", "=big:", "@omoi-home"]);
			await lab.tmux(["set-option", "-wu", "-t", "=big:", "@omoi-sizer"]);
			expect(await layoutOf(lab, "=big:")).not.toBe(before);
			home = new Home(lab, pty);
			await using _next = home;
			await until(async () => (await layoutOf(lab, "=big:")) === before, "the owner's split back");
			expect((await lab.tmux(["show-options", "-wqv", "-t", "=big:", "@omoi-layout"])).trim()).toBe("");
		},
		TEST_MS,
	);

	windowsTest(
		"takes no picture after picture of a pane one column wide, nor of panes under a border line",
		async () => {
			await using lab = new Lab();
			const captures = lab.path("captures");
			fs.writeFileSync(
				lab.path("tmux.conf"),
				`set -g pane-border-status top\nset-hook -g after-capture-pane "run-shell 'echo c >> ${captures}'"\n`,
			);
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "thin", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["set-option", "-w", "-t", "=work:", "window-size", "manual"]);
			await lab.tmux(["split-window", "-h", "-l", "1", "-t", "=work:", "--", "cat"]);
			await using pty = new Pty(160, 45);
			await using home = new Home(lab, pty);
			await home.listing("thin");
			await home.open();
			await Bun.sleep(1500);
			const count = () => (fs.existsSync(captures) ? fs.readFileSync(captures, "utf8").split("\n").length - 1 : 0);
			const settled = count();
			await Bun.sleep(2000);
			expect(count() - settled).toBe(0);
		},
		TEST_MS,
	);

	windowsTest(
		"takes no new picture of panes whose cells a change of the layout kept, as one zooms and back",
		async () => {
			await using lab = new Lab();
			const captures = lab.path("captures");
			fs.writeFileSync(
				lab.path("tmux.conf"),
				`set-hook -g after-capture-pane "run-shell 'echo c >> ${captures}'"\n`,
			);
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "three", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:.1", "--", "cat"]);
			await using pty = new Pty(160, 45);
			await using home = new Home(lab, pty);
			await home.listing("three");
			await home.open();
			await Bun.sleep(1500);
			const count = () => (fs.existsSync(captures) ? fs.readFileSync(captures, "utf8").split("\n").length - 1 : 0);
			const settled = count();
			// The panes swap places, each the same size as the other was: the cells stay.
			await lab.tmux(["swap-pane", "-d", "-s", "=work:.1", "-t", "=work:.2"]);
			await Bun.sleep(1500);
			expect(count() - settled).toBeLessThanOrEqual(3 * 2);
			// No capture-pane for a pane whose cell stayed: two of the three moved, and each is a picture of 3.
			expect(count() - settled).toBeLessThan(3 * 3);
		},
		TEST_MS,
	);

	windowsTest(
		"stays in a window that another session lets go of, linked into its own",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "alpha", "-n", "linked", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["new-session", "-d", "-s", "zulu", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["link-window", "-s", "=alpha:linked", "-t", "=zulu:"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("linked");
			await home.open();
			await lab.tmux(["unlink-window", "-t", "=zulu:linked"]);
			await Bun.sleep(1000);
			expect(home.inSidebar()).toBe(false);
			pty.type("still-in\r");
			await until(() => showing(lab, "=alpha:linked", "still-in"), "typing in the window still");
		},
		TEST_MS,
	);

	windowsTest(
		"keeps the window's view of a program that hides its cursor where that program is, on its right",
		async () => {
			await using lab = new Lab();
			const hidden = ["sh", "-c", "printf '\\033[?25lRIGHT-PANE'; exec cat"];
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "wide", "-x", "400", "-y", "30", "--", "cat"]);
			await lab.tmux(["set-option", "-w", "-t", "=work:", "window-size", "manual"]);
			await lab.tmux(["split-window", "-h", "-t", "=work:", "--", ...hidden]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("wide");
			await home.open();
			await until(() => pty.sees("RIGHT-PANE"), "the active pane's program in view");
		},
		TEST_MS,
	);

	keysTest(
		"learns of the session's prefix also when a pane closed as Home attached, which ended its first picture",
		async () => {
			await using lab = new Lab();
			const real = Bun.which("tmux")!;
			const bin = lab.path("bin");
			const closed = lab.path("closed");
			fs.mkdirSync(bin);
			fs.writeFileSync(
				`${bin}/tmux`,
				`#!/bin/sh\ncase " $* " in *" -C "*) if [ ! -e '${closed}' ]; then : > '${closed}'; '${real}' -L default kill-pane -t %1; fi ;; esac\nexec '${real}' "$@"\n`,
				{ mode: 0o755 },
			);
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key Y split-window -h\n");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "closing", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty, undefined, { PATH: `${bin}:${lab.env.PATH}` });
			await home.listing("closing");
			await home.open();
			await until(() => fs.existsSync(closed), "the pane closed as Home attached");
			await lab.tmux(["set-option", "-t", "work", "prefix", "C-a"]);
			// tmux tells of a changed option within a second.
			await Bun.sleep(1500);
			pty.type("\x01Y");
			await until(async () => (await panes(lab, "=work:")).length === 2, "the split of the session's prefix");
		},
		TEST_MS,
	);

	it(
		"with a tmux older than 3.4, types on, and the prefix says what the keys need",
		async () => {
			await using lab = new Lab();
			const real = Bun.which("tmux")!;
			const bin = lab.path("bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(
				`${bin}/tmux`,
				`#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux 3.3a"; exit 0; fi\nexec '${real}' "$@"\n`,
				{ mode: 0o755 },
			);
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "older", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty, undefined, { PATH: `${bin}:${lab.env.PATH}` });
			await home.listing("older");
			await home.open();
			pty.type(`${PREFIX}%`);
			await until(() => pty.sees("need tmux 3.4"), "what the keys need");
			pty.type("typed-on\r");
			await until(() => showing(lab, "=work:", "typed-on"), "typing in the window");
			expect((await panes(lab, "=work:")).length).toBe(1);
		},
		TEST_MS,
	);

	windowsTest(
		"pastes right after the prefix while the keys are read, and Enter behind the paste goes after it",
		async () => {
			await using lab = new Lab();
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"pastes",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("PASTES"),
			]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("pastes");
			await home.open();
			await until(() => pty.sees("PASTES"), "the program");
			// All in one: the prefix, a paste, Enter; the keys after the prefix are still being read.
			pty.type(`${PREFIX}\x1b[200~pasted\x1b[201~\r`);
			await until(() => showing(lab, "=work:", "pasted^M"), "the paste, then Enter");
		},
		TEST_MS,
	);

	keysTest(
		"runs each group of a key only while the pane in view still runs its program: none after a group respawned it",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key Y {\n  respawn-pane -k cat\n  send-keys -l TYPED\n}\n");
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"respawns",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("FIRST"),
			]);
			const pid = async () => (await lab.tmux(["display-message", "-p", "-t", "=work:", "#{pane_pid}"])).trim();
			const first = await pid();
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("respawns");
			await home.open();
			await until(() => pty.sees("FIRST"), "the program");
			pty.type(`${PREFIX}Y`);
			await until(async () => (await pid()) !== first, "the pane respawned");
			await Bun.sleep(800);
			expect(await showing(lab, "=work:", "TYPED")).toBe(false);
			// The program that took the pane over, of the same size, shows, and takes what is typed.
			pty.type("into-the-new-one");
			await until(() => showing(lab, "=work:", "into-the-new-one"), "the typing in the new program");
		},
		TEST_MS,
	);

	keysTest(
		"types right after a split into the new pane, also while the window's own client has not heard of it yet",
		async () => {
			await using lab = new Lab();
			// What tmux tells the window's own client reaches Home three seconds late; the user's commands run on another.
			const late = lateWindowClient(lab, 3000);
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key % split-window -h cat\n");
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"splits",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("OLD"),
			]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "other", "--", "cat"]);
			const ids = async () => (await panes(lab, "=work:splits")).map(pane => pane.split(" ")[0]!);
			const [old] = await ids();
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty, undefined, late);
			await home.listing("splits");
			await home.open();
			await until(() => pty.sees("OLD"), "the program", 20_000);
			// The prefix, and Home's keys read for it.
			pty.type(PREFIX);
			await Bun.sleep(6500);
			pty.type("%");
			await until(async () => (await ids()).length === 2, "the split");
			// Before the window's own client hears of the split: a frame drawn after tmux answered, as the sidebar changes.
			await lab.tmux(["rename-window", "-t", "=work:other", "renamed"]);
			await until(() => pty.sees("renamed"), "the sidebar's change");
			pty.type("into-new");
			const fresh = (await ids()).find(id => id !== old)!;
			await until(() => showing(lab, fresh, "into-new"), "the typing in the new pane");
			expect(await showing(lab, old!, "into-new")).toBe(false);
		},
		TEST_MS,
	);

	windowsTest(
		"keeps the layout the owner gave the panes while a key's script ran, as Home leaves",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), 'bind-key R run-shell "sleep 2"\n');
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "split", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("split");
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "Home's size");
			pty.type(`${PREFIX}R`);
			await Bun.sleep(500);
			// While the script runs, the owner moves the edge between the panes in a terminal of their own.
			await lab.tmux(["resize-pane", "-t", "=work:.0", "-x", "30"]);
			const theirs = await layoutOf(lab, "=work:");
			await Bun.sleep(2500);
			await home.quit();
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
			expect(await layoutOf(lab, "=work:")).toBe(layoutText(tmuxResize(parseLayout(theirs)!, 120, 40)));
		},
		TEST_MS,
	);

	windowsTest(
		"keeps the zoom as it lays the owner's panes out as before after an older Home gave back only the size",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "big", "-n", "big", "-x", "239", "-y", "65", "--", "cat"]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=big:", "--", "cat"]);
			const ids = (await panes(lab, "=big:")).map(pane => Number(pane.split(" ")[0]!.slice(1)));
			await lab.tmux([
				"select-layout",
				"-t",
				"=big:",
				layoutText(parseLayout(`0000,239x65,0,0{82x65,0,0,${ids[0]},156x65,83,0,${ids[1]}}`)!),
			]);
			await lab.tmux(["resize-pane", "-Z", "-t", "=big:.0"]);
			const before = await layoutOf(lab, "=big:");
			await using pty = new Pty(180, 45);
			let home = new Home(lab, pty);
			await home.listing("big");
			await home.open();
			await until(async () => (await windowState(lab, "=big:")).startsWith("143x45 marked"), "Home's size");
			home.child.kill("SIGKILL");
			await home.child.exited;
			await home[Symbol.asyncDispose]();
			// What the installed Home does for a sizer that ended: the size and the policy back, its marks gone, no more.
			await lab.tmux(["resize-window", "-t", "=big:", "-x", "239", "-y", "65"]);
			await lab.tmux(["set-option", "-wu", "-t", "=big:", "window-size"]);
			await lab.tmux(["set-option", "-wu", "-t", "=big:", "@omoi-home"]);
			await lab.tmux(["set-option", "-wu", "-t", "=big:", "@omoi-sizer"]);
			expect(await layoutOf(lab, "=big:")).not.toBe(before);
			home = new Home(lab, pty);
			await using _next = home;
			await until(async () => (await layoutOf(lab, "=big:")) === before, "the owner's split back");
			const zoomed = await lab.tmux(["display-message", "-p", "-t", "=big:", "#{window_zoomed_flag} #{pane_index}"]);
			expect(zoomed.trim()).toBe("1 0");
		},
		TEST_MS,
	);

	keysTest(
		"goes on from where the first of two keys of the prefix and n led, to a window Home has not listed yet too",
		async () => {
			await using lab = new Lab();
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"first",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("A"),
			]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "second", "--", ...program("B")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			await until(() => pty.sees("A"), "the first window");
			// The prefix, and Home's keys read for it.
			pty.type(PREFIX);
			await Bun.sleep(1000);
			// A third window, which Home's list has not yet: two keys to the next window and typing, all at once.
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "third", "--", ...program("C")]);
			pty.type(`n${PREFIX}ntyped`);
			await until(() => showing(lab, "=work:third", "typed"), "the typing in the third window");
			for (const window of ["first", "second"]) expect(await showing(lab, `=work:${window}`, "typed")).toBe(false);
			await until(() => pty.sees("C"), "Home in the third window");
		},
		TEST_MS,
	);

	keysTest(
		"pastes into the pane clicked last while a key's script runs, also the one the frame showed active",
		async () => {
			await using lab = new Lab();
			const started = lab.path("started");
			fs.writeFileSync(lab.path("tmux.conf"), `bind-key R run-shell "touch ${started}; sleep 2"\n`);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"two",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("LEFT"),
			]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:", "--", ...program("RIGHT")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("two");
			await home.open();
			await until(() => pty.sees("RIGHT"), "both panes");
			// The panes at Home's size, as the frame shows them then.
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "Home's size");
			await Bun.sleep(500);
			// Where a pane shows `text`, right of the sidebar, which may name the programs too.
			const at = (text: string) => {
				const row = pty.rows().findIndex(line => line.indexOf(text, 37) >= 0);
				return [pty.rows()[row]!.indexOf(text, 37) + 1, row + 1] as const;
			};
			const [rightX, rightY] = at("RIGHT");
			const [leftX, leftY] = at("LEFT");
			pty.type(`${PREFIX}R`);
			await until(() => fs.existsSync(started), "the script running");
			// The right pane, then the left one again, which the frame still shows active, and a paste.
			pty.type(press(rightX, rightY) + release(rightX, rightY));
			pty.type(press(leftX, leftY) + release(leftX, leftY));
			pty.type("\x1b[200~pasted\x1b[201~");
			await until(() => showing(lab, "=work:.0", "pasted"), "the paste in the left pane");
			expect(await showing(lab, "=work:.1", "pasted")).toBe(false);
		},
		TEST_MS,
	);

	it(
		"quits after typing into a window that could not open, its only pane dead before its first picture",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "stays", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "dead", "--", "sh", "-c", "sleep 1"]);
			await lab.tmux(["set-option", "-w", "-t", "=work:dead", "remain-on-exit", "on"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.select("dead");
			await until(
				async () => (await lab.tmux(["display-message", "-p", "-t", "=work:dead", "#{pane_dead}"])).trim() === "1",
				"the pane dead",
			);
			// In, and typing at once: before a picture of it, which finds its only pane dead.
			pty.type("\rtyped-before-it-showed");
			await until(() => home.inSidebar(), "the sidebar, the window not opened", 20_000);
			// What is typed right after a window ended was meant for it: a moment later, q quits.
			await Bun.sleep(1000);
			pty.type("q");
			const quit = await Promise.race([home.child.exited.then(() => true), Bun.sleep(8_000).then(() => false)]);
			expect(quit).toBe(true);
		},
		TEST_MS,
	);

	keysTest(
		"goes on to a window of the session a key of the prefix led to, in another session too, behind a key's script",
		async () => {
			await using lab = new Lab();
			const started = lab.path("started");
			fs.writeFileSync(lab.path("tmux.conf"), `bind-key R run-shell "touch ${started}; sleep 2"\n`);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"alpha",
				"-n",
				"alone",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("AAA"),
			]);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"beta",
				"-n",
				"bzero",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("B0"),
			]);
			await lab.tmux(["new-window", "-d", "-t", "=beta:", "-n", "bone", "--", ...program("B1")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("alone");
			await home.open();
			await until(() => pty.sees("AAA"), "the window of the session of one window");
			pty.type(`${PREFIX}R`);
			await until(() => fs.existsSync(started), "the script running");
			// Behind the script: to the next window, which is of the next session, then to its window 0, and a paste.
			pty.type(`${PREFIX}n${PREFIX}0\x1b[200~pasted\x1b[201~`);
			await until(() => showing(lab, "=beta:bzero", "pasted"), "the paste in window 0 of the second session");
			expect(await showing(lab, "=alpha:alone", "pasted")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"keeps what comes behind a key's script that a key of the prefix led to another window, as Home goes there",
		async () => {
			await using lab = new Lab();
			const started = lab.path("started");
			fs.writeFileSync(
				lab.path("tmux.conf"),
				`bind-key R run-shell "touch ${started}; sleep 2" \\; select-pane -t :.1\n`,
			);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"first",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("AAA"),
			]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "split", "--", ...program("BLEFT")]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:split", "--", ...program("BRIGHT")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			await until(() => pty.sees("AAA"), "the first window");
			pty.type(PREFIX);
			await Bun.sleep(1000);
			// To the next window, and the script there, which then makes its right pane the active one.
			pty.type(`n${PREFIX}R`);
			await until(() => fs.existsSync(started), "the script running");
			await until(() => pty.sees("BLEFT"), "Home in the next window");
			pty.type("\x1b[200~pasted\x1b[201~");
			await until(() => showing(lab, "=work:split.1", "pasted"), "the paste in the pane the script made active");
			expect(await showing(lab, "=work:split.0", "pasted")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"lets go of a click on a pane its window took away, held behind a key of the prefix and n that waited for a script",
		async () => {
			await using lab = new Lab();
			const started = lab.path("started");
			fs.writeFileSync(lab.path("tmux.conf"), `bind-key R run-shell "touch ${started}; sleep 2"\n`);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"two",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("LEFT"),
			]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:two", "--", ...program("RIGHT")]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "next", "--", ...program("NEXT")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("two");
			await home.open();
			await until(() => pty.sees("RIGHT"), "both panes");
			await until(async () => (await windowState(lab, "=work:two")) === "123x40 marked manual", "Home's size");
			await Bun.sleep(500);
			const row = pty.rows().findIndex(line => line.indexOf("RIGHT", 37) >= 0);
			const col = pty.rows()[row]!.indexOf("RIGHT", 37) + 1;
			pty.type(`${PREFIX}R`);
			await until(() => fs.existsSync(started), "the script running");
			// To the next window, then a click on the right pane of this one, both while the script runs.
			pty.type(`${PREFIX}n`);
			await Bun.sleep(100);
			pty.type(press(col, row + 1) + release(col, row + 1));
			await until(() => pty.sees("NEXT"), "Home in the next window", 10_000);
			await Bun.sleep(500);
			pty.type("typed");
			await until(() => showing(lab, "=work:next", "typed"), "the typing in the window shown");
			for (const pane of ["=work:two.0", "=work:two.1"]) expect(await showing(lab, pane, "typed")).toBe(false);
			// The click went nowhere: the left pane is still the active one.
			expect((await panes(lab, "=work:two"))[0]).toEndWith(" active");
		},
		TEST_MS,
	);

	keysTest(
		"gives up a key that waits forever, run in the window a key of the prefix and n went to, as the user leaves that",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key W wait-for never-signalled\n");
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"first",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("AAA"),
			]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "second", "--", ...program("BBB")]);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"other",
				"-n",
				"third",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("CCC"),
			]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.select("first");
			await home.open();
			await until(() => pty.sees("AAA"), "the first window");
			pty.type(PREFIX);
			await Bun.sleep(1000);
			pty.type(`n${PREFIX}W`);
			await until(() => pty.sees("BBB"), "Home in the second window");
			await Bun.sleep(1000);
			// Out of it, into the third window: the key waiting there is given up, and nothing holds the typing there up.
			await home.back();
			await home.select("third");
			await home.open();
			pty.type("free");
			await until(() => showing(lab, "=other:third", "free"), "the typing in the third window", 10_000);
		},
		TEST_MS,
	);

	keysTest(
		"goes to the next window from the one the prefix and c made, with what is typed after it, typed at once",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key c new-window\n");
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"first",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("AAA"),
			]);
			await lab.tmux(["new-window", "-d", "-t", "=work:5", "-n", "fifth", "--", ...program("FIFTH")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			await until(() => pty.sees("AAA"), "the first window");
			pty.type(PREFIX);
			await Bun.sleep(1000);
			// A new window, number 1, then the next one from it, number 5, and typing: all at once.
			pty.type(`c${PREFIX}ntyped`);
			await until(() => showing(lab, "=work:fifth", "typed"), "the typing in the window after the new one", 15_000);
			expect(await showing(lab, "=work:first", "typed")).toBe(false);
			expect(await showing(lab, "=work:1", "typed")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"waits behind a key's script that never ends as tmux does, with the next window and what is typed after it, until the back key gives all of it up",
		async () => {
			await using lab = new Lab();
			const started = lab.path("started");
			fs.writeFileSync(lab.path("tmux.conf"), `bind-key R run-shell "touch ${started}; sleep 600"\n`);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"first",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("AAA"),
			]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "second", "--", ...program("BBB")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			await until(() => pty.sees("AAA"), "the first window");
			pty.type(`${PREFIX}R`);
			await until(() => fs.existsSync(started), "the script running");
			pty.type(`${PREFIX}ntyped`);
			await Bun.sleep(6_000);
			expect(pty.sees("BBB")).toBe(false);
			for (const window of ["=work:first", "=work:second"]) expect(await showing(lab, window, "typed")).toBe(false);
			// Out of the window at once, and back in: nothing waits any more.
			await home.back();
			await home.open();
			pty.type("free");
			await until(() => showing(lab, "=work:first", "free"), "the typing after the back key");
			expect(await showing(lab, "=work:first", "typed")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"splits the window the prefix and c made, and types into the new part, all typed at once",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key c new-window\nbind-key % split-window -h\n");
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"first",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("AAA"),
			]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			await until(() => pty.sees("AAA"), "the first window");
			pty.type(PREFIX);
			await Bun.sleep(1000);
			pty.type(`c${PREFIX}%typed`);
			await until(
				async () => (await panes(lab, "=work:1").catch(() => [])).length === 2,
				"the new window split",
				15_000,
			);
			await until(() => showing(lab, "=work:1.1", "typed"), "the typing in the new part");
			expect(await showing(lab, "=work:1.0", "typed")).toBe(false);
			expect((await panes(lab, "=work:first")).length).toBe(1);
		},
		TEST_MS,
	);

	keysTest(
		"goes on behind a key's script, run in a window of one pane a key of the prefix and n went to, once it ends",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), 'bind-key S run-shell "sleep 2"\n');
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"dev",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("DEV"),
			]);
			for (let at = 0; at < 2; at++)
				await lab.tmux(["split-window", "-d", "-t", "=work:dev", "--", ...program("DEV")]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "logs", "--", ...program("LOGS")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.select("dev");
			await home.open();
			await until(() => pty.sees("DEV"), "the first window");
			pty.type(`${PREFIX}n`);
			await until(() => pty.sees("LOGS"), "Home in the window of one pane", 10_000);
			await Bun.sleep(500);
			const at = performance.now();
			pty.type(`${PREFIX}S${PREFIX}0typed`);
			await until(() => showing(lab, "=work:dev", "typed"), "the typing in the first window", 15_000);
			// The script took 2 seconds: the next key went on as it ended, not as the 5 seconds a navigation waits ran out.
			expect(performance.now() - at).toBeLessThan(4_000);
			expect(await showing(lab, "=work:logs", "typed")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"clicks in its turn behind the prefix and o twice, held by a script: what is typed after it goes to the pane clicked",
		async () => {
			await using lab = new Lab();
			const started = lab.path("started");
			fs.writeFileSync(lab.path("tmux.conf"), `bind-key R run-shell "touch ${started}; sleep 1"\n`);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"two",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("LEFT"),
			]);
			await lab.tmux(["split-window", "-h", "-d", "-t", "=work:two", "--", ...program("RIGHT")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("two");
			await home.open();
			await until(() => pty.sees("RIGHT"), "both panes");
			await until(async () => (await windowState(lab, "=work:two")) === "123x40 marked manual", "Home's size");
			await Bun.sleep(500);
			const row = pty.rows().findIndex(line => line.indexOf("RIGHT", 37) >= 0);
			const col = pty.rows()[row]!.indexOf("RIGHT", 37) + 1;
			pty.type(`${PREFIX}R`);
			await until(() => fs.existsSync(started), "the script running");
			// To the right pane and back, then a click on the right one and typing, all while the script runs.
			pty.type(`${PREFIX}o${PREFIX}o${press(col, row + 1)}${release(col, row + 1)}typed`);
			await until(() => showing(lab, "=work:two.1", "typed"), "the typing in the pane clicked", 10_000);
			expect(await showing(lab, "=work:two.0", "typed")).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"ends a long mix of keys, windows, splits, clicks and a script, typed at once, as it ends typed slowly",
		async () => {
			const mix = mixOf(514, 30);
			const slowly = await afterMix(mix, true);
			const atOnce = await afterMix(mix, false);
			expect(atOnce).toEqual(slowly);
			// It typed into several panes of several windows.
			const typedInto = Object.entries(slowly).filter(([, text]) => /t\d/.test(text));
			expect(new Set(typedInto.map(([pane]) => pane.split(".")[0])).size).toBeGreaterThan(1);
			expect(typedInto.length).toBeGreaterThan(2);
		},
		240_000,
	);
});

/** A step of the mix: what the user types, and how long typing it slowly waits after it. */
interface Step {
	readonly typed: string;
	readonly name: string;
}

/** Window 0's two panes, as Home shows them on a screen of 160 by 40: the window from column 37, 123 wide. */
const LEFT = { x: 37 + 5 + 1, y: 10 };
const RIGHT = { x: 37 + 70 + 1, y: 10 };

/**
 * `length` steps of keys the user might type in window 0 of a session that starts with it, split in two, numbered by
 * `seed`: words, a script that runs a while, new windows, the next one, window 0, splits, and clicks on the panes of
 * window 0 where it shows. None fails, so what is typed at once and slowly means the same.
 */
function mixOf(seed: number, length: number): Step[] {
	let state = seed;
	const random = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	let windows = 1;
	let current = 0;
	const splits = new Map<number, number>();
	const steps: Step[] = [];
	while (steps.length < length) {
		const pick = Math.floor(random() * 8);
		if (pick <= 1) steps.push({ name: "word", typed: `t${steps.length} ` });
		else if (pick === 2) steps.push({ name: "script", typed: `${PREFIX}S` });
		else if (pick === 3 && windows < 4) {
			steps.push({ name: "new window", typed: `${PREFIX}c` });
			current = windows++;
		} else if (pick === 4 && windows > 1) {
			steps.push({ name: "next", typed: `${PREFIX}n` });
			current = (current + 1) % windows;
		} else if (pick === 5 && current !== 0) {
			steps.push({ name: "window 0", typed: `${PREFIX}0` });
			current = 0;
		} else if (pick === 6 && current !== 0 && (splits.get(current) ?? 0) < 2) {
			steps.push({ name: "split", typed: `${PREFIX}%` });
			splits.set(current, (splits.get(current) ?? 0) + 1);
		} else if (pick === 7 && current === 0) {
			const { x, y } = random() < 0.5 ? LEFT : RIGHT;
			steps.push({ name: "click", typed: press(x, y) + release(x, y) });
		}
	}
	return steps;
}

/** What each pane of the session shows after `mix`, typed into Home at once, or `slowly`: a step once the one before showed. */
async function afterMix(mix: readonly Step[], slowly: boolean): Promise<Record<string, string>> {
	await using lab = new Lab();
	fs.writeFileSync(
		lab.path("tmux.conf"),
		'set -g default-command "exec cat"\nbind-key c new-window\nbind-key % split-window -h\nbind-key S run-shell "sleep 0.5"\n',
	);
	await lab.tmux(["new-session", "-d", "-s", "work", "-n", "zero", "-x", "120", "-y", "40", "--", "cat"]);
	await lab.tmux(["split-window", "-h", "-d", "-t", "=work:zero", "--", "cat"]);
	await using pty = new Pty(160, 40);
	await using home = new Home(lab, pty);
	await home.listing("zero");
	await home.open();
	await until(async () => (await windowState(lab, "=work:zero")) === "123x40 marked manual", "Home's size");
	await Bun.sleep(500);
	if (slowly)
		for (const step of mix) {
			pty.type(step.typed);
			await Bun.sleep(step.name === "script" ? 1_500 : 1_000);
		}
	else pty.type(mix.map(step => step.typed).join(""));
	// Until nothing changes a while.
	const shown = async () => {
		const listed = await lab.tmux(["list-panes", "-s", "-t", "=work", "-F", "#{window_index}.#{pane_index}"]);
		const each = await Promise.all(
			listed
				.trim()
				.split("\n")
				.map(async pane => {
					const text = await lab.tmux(["capture-pane", "-p", "-t", `=work:${pane}`]);
					return [pane, text.trim()] as const;
				}),
		);
		return Object.fromEntries(each);
	};
	let last = await shown();
	for (let still = 0; still < 3;) {
		await Bun.sleep(1_000);
		const now = await shown();
		still = JSON.stringify(now) === JSON.stringify(last) ? still + 1 : 0;
		last = now;
	}
	return last;
}
