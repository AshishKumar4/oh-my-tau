/**
 * A terminal opened within the real Home (`omp home` on a PTY), against a real tmux: what a person does with it, and
 * what stays as it was on the server and in the person's other clients.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { BACK, Home, Lab, Pty, showing, until, windowState } from "./lab";
import { keysTest, windowsTest } from "./tmux-at";

const TEST_MS = 60_000;
/** A program that says it is ready, then each line it reads. */
const LINES = ["sh", "-c", 'echo ready; while read line; do echo "got:$line"; done'];

/** The tmux processes `pid` started; an attached client names itself `tmux: client`. */
function tmuxChildren(pid: number): number[] {
	return fs.readdirSync("/proc").flatMap(name => {
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
		} catch {
			// Not a process, or one that ended meanwhile.
			return [];
		}
		const command = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
		const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
		return /^tmux\b/.test(command) && parent === pid ? [Number(name)] : [];
	});
}

/** Home's clients of tmux, once it started them: a window may show before its own client is there. */
function clientsOf(pid: number): Promise<number[]> {
	return until(() => {
		const found = tmuxChildren(pid);
		return found.length > 0 ? found : undefined;
	}, "Home's client of tmux");
}

describe.skipIf(!Bun.which("tmux"))("a terminal within Home", () => {
	keysTest(
		"takes what is typed, ctrl+c and C-b too, marks a paste as its program asked, takes Home's size and gives it back",
		async () => {
			await using lab = new Lab();
			const program = "printf '\\033[?2004h'; exec cat -v";
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"typing",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				"sh",
				"-c",
				program,
			]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("typing");
			await home.open();
			await until(
				async () => (await windowState(lab, "=work:")) === "66x25 marked manual",
				"the size of the open window",
			);

			pty.type("typed by a person\r");
			await until(() => showing(lab, "=work:", "typed by a person"), "the typing in the pane");
			// C-b twice: tmux's own key sends the prefix.
			pty.type("\x02\x02x");
			await until(() => showing(lab, "=work:", "^Bx"), "C-b in the pane");
			pty.type("\x03");
			// cat -v stops at ctrl+c: the window ends, and Home comes back.
			await until(() => home.inSidebar(), "Home's sidebar after the pane ended");
		},
		TEST_MS,
	);

	windowsTest(
		"marks a paste as its program asked, follows Home's size, and gives the window its size back as Home ends",
		async () => {
			await using lab = new Lab();
			const program = "printf '\\033[?2004h'; exec cat -v";
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"pasting",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				"sh",
				"-c",
				program,
			]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("pasting");
			await home.open();
			pty.type("\x1b[200~pasted\nlines\x1b[201~");
			await until(() => showing(lab, "=work:", "^[[200~pasted"), "the marked paste in the pane");
			expect(await showing(lab, "=work:", "lines^[[201~")).toBe(true);

			await home.resize(64, 20);
			await until(
				async () => (await windowState(lab, "=work:")) === "64x20 marked manual",
				"the window at Home's size",
			);
			// Back in the sidebar, the window beside it keeps the size; as Home ends, it gets its own back.
			await home.back();
			expect(await windowState(lab, "=work:")).toBe("64x20 marked manual");
			await home.quit();
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);

	windowsTest(
		"takes text, a paste and Enter in the order typed, also with the key that opens it, and leaves none of it in tmux's message log",
		async () => {
			await using lab = new Lab();
			const program = "printf '\\033[?2004h'; exec cat -v";
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "ordered", "--", "sh", "-c", program]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("ordered");
			// One read of the terminal: the key that opens the pane, then what is typed while it opens.
			pty.type("\recho \x1b[200~first secret\x1b[201~\r");
			await until(() => showing(lab, "=work:", "echo ^[[200~first secret^[[201~"), "the first line, in order");
			pty.type("echo \x1b[200~second secret\x1b[201~\r");
			await until(() => showing(lab, "=work:", "echo ^[[200~second secret^[[201~"), "the second line, in order");
			const log = await lab.tmux(["show-messages"]);
			// tmux logs the commands of Home's client: the typing went by them, and none of it stands there.
			expect(log).toContain("paste-buffer");
			expect(log).not.toContain("secret");
			expect(log).not.toContain("echo");
		},
		TEST_MS,
	);

	windowsTest(
		"goes in and back in one read, and gives Home what follows the back key in the same read, none of it to the pane",
		async () => {
			await using lab = new Lab();
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"leaving",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				"cat",
				"-v",
			]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("leaving");
			// Looking changes nothing; in and back in one read: the sidebar has the focus, and the window Home's size.
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
			pty.type(`\r${BACK}`);
			await until(async () => (await windowState(lab, "=work:")) === "66x25 marked manual", "Home's size");
			await until(() => home.inSidebar(), "the sidebar with the focus");
			await home.open();
			pty.type("before\r");
			await until(() => showing(lab, "=work:", "before"), "the typing before");
			// Back, then a search of Home's for what follows it.
			pty.type(`${BACK}/xyzzy`);
			await until(() => pty.sees("/ xyzzy"), "Home's search for what followed");
			await Bun.sleep(300);
			expect(await showing(lab, "=work:", "xyzzy")).toBe(false);
		},
		TEST_MS,
	);

	windowsTest(
		"gives a window its size back only as Home left it: the owner's own size stays, and a window split meanwhile is sized no more",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "owned", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["new-window", "-d", "-n", "split", "-t", "=work:", "--", "cat"]);
			expect(await windowState(lab, "=work:1")).toBe("120x40 unmarked own");
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("owned");
			await home.open();
			await until(
				async () => (await windowState(lab, "=work:0")) === "66x25 marked manual",
				"the size of the open window",
			);
			// The owner gives the window a size of their own: Home sizes it no more, and leaves that size.
			await lab.tmux(["resize-window", "-t", "=work:0", "-x", "100", "-y", "30"]);
			await home.resize(64, 20);
			await Bun.sleep(200);
			expect(await windowState(lab, "=work:0")).toBe("100x30 marked manual");
			// Moving on from a window gives it back: here, only the mark goes.
			await home.back();
			await home.select("split");
			await until(
				async () => (await windowState(lab, "=work:0")) === "100x30 unmarked manual",
				"only the mark gone",
			);

			await home.open();
			await until(
				async () => (await windowState(lab, "=work:1")) === "64x20 marked manual",
				"the size of the open window",
			);
			await lab.tmux(["split-window", "-d", "-t", "=work:1", "--", "cat"]);
			await home.resize(62, 22);
			await Bun.sleep(200);
			expect(await windowState(lab, "=work:1")).toBe("64x20 marked manual");
			await home.back();
			await home.select("owned");
			await until(async () => (await windowState(lab, "=work:1")) === "120x40 unmarked own", "the size before Home");

			// A policy the owner gives a window, before Home opens it or meanwhile, is theirs too.
			await lab.tmux(["kill-pane", "-t", "=work:1.1"]);
			await home.select("split");
			await home.open();
			await until(
				async () => (await windowState(lab, "=work:1")) === "62x22 marked manual",
				"the size of the open window",
			);
			await lab.tmux(["set-option", "-w", "-t", "=work:1", "window-size", "largest"]);
			await home.resize(58, 18);
			await home.back();
			await home.select("owned");
			await until(async () => (await windowState(lab, "=work:1")) === "62x22 unmarked largest", "the new policy");
			await home.select("split");
			await home.open();
			await Bun.sleep(300);
			expect(await windowState(lab, "=work:1")).toBe("62x22 unmarked largest");
			await home.quit();
			expect(await windowState(lab, "=work:1")).toBe("62x22 unmarked largest");
		},
		TEST_MS,
	);

	windowsTest(
		"scrolls through the pane's history with the wheel, and gives the wheel to a program that asked for the mouse",
		async () => {
			await using lab = new Lab();
			const program = "seq 1 200; read line; printf '\\033[?1000h\\033[?1006h'; exec cat -v";
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"scrolling",
				"-x",
				"80",
				"-y",
				"24",
				"--",
				"sh",
				"-c",
				program,
			]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("scrolling");
			await home.open();
			await until(() => pty.sees("200"), "the end of the output");
			// Wheel up, at the middle of the pane, as SGR mouse reports.
			for (let at = 0; at < 10; at++) pty.type("\x1b[<64;20;10M");
			await until(() => pty.sees("170") && !pty.sees("200"), "earlier rows");
			pty.type("x\r");
			await until(() => pty.sees("200"), "the live screen again, after typing");
			await until(
				async () => (await lab.tmux(["display-message", "-p", "-t", "=work:", "#{mouse_sgr_flag}"])).trim() === "1",
				"the program to ask for the mouse",
			);
			pty.type("\x1b[<64;20;10M");
			await until(() => showing(lab, "=work:", "^[[<64;20;10M"), "the wheel in the program");
		},
		TEST_MS,
	);

	windowsTest(
		"comes back when the program ends while the user types, and what is typed reaches no other pane and does nothing in Home",
		async () => {
			await using lab = new Lab();
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"ending",
				"-x",
				"80",
				"-y",
				"24",
				"--",
				"sh",
				"-c",
				"read line",
			]);
			await lab.tmux(["new-window", "-d", "-n", "other", "-t", "=work:", "--", "cat", "-v"]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("ending");
			await home.open();
			pty.type("end\r");
			for (let at = 0; at < 20; at++) {
				// Each of these does something in Home: a new terminal, opening a row, searching.
				pty.type("zt\r/");
				await Bun.sleep(20);
			}
			await until(() => home.inSidebar(), "Home's sidebar after the pane ended");
			const other = await lab.tmux(["capture-pane", "-p", "-t", "=work:"]);
			expect(other).not.toContain("z");
			await home.listing("other");
			await Bun.sleep(1_000);
			expect(await lab.sessions()).toEqual(["work"]);
			expect(home.inSidebar()).toBe(true);
			// Once the typing has stopped, keys are Home's again.
			await home.open();
			await home.back();
		},
		TEST_MS,
	);

	it(
		"opens no window on a tmux older than 3.3, and says in one line what it needs",
		async () => {
			await using lab = new Lab();
			const real = Bun.which("tmux")!;
			const bin = lab.path("bin");
			fs.mkdirSync(bin);
			// The tmux of the computer says it is 3.2a; it is the one on the PATH in every other way.
			fs.writeFileSync(
				`${bin}/tmux`,
				`#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux 3.2a"; exit 0; fi\nexec '${real}' "$@"\n`,
				{ mode: 0o755 },
			);
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "older", "--", "cat"]);
			await using pty = new Pty(120, 30);
			await using home = new Home(lab, pty, undefined, { PATH: `${bin}:${lab.env.PATH}` });
			await home.listing("older");
			pty.type("\r");
			await until(() => pty.sees("needs tmux 3.3 or newer"), "what opening a window needs");
			expect(home.inSidebar()).toBe(true);
			// No client of Home's attached to the user's server, which tmux 3.2 could end.
			expect((await lab.tmux(["list-clients", "-F", "#{client_control_mode}"])).trim()).toBe("");
		},
		TEST_MS,
	);

	windowsTest(
		"comes back when the program ends in a pane that remain-on-exit keeps",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "kept", "--", "sh", "-c", "read line"]);
			await lab.tmux(["set-option", "-w", "-t", "=work:", "remain-on-exit", "on"]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("kept");
			await home.open();
			pty.type("end\r");
			await until(() => home.inSidebar(), "Home's sidebar after the program ended");
			expect((await lab.tmux(["display-message", "-p", "-t", "=work:", "#{pane_dead}"])).trim()).toBe("1");
		},
		TEST_MS,
	);

	windowsTest(
		"runs the line when Enter and the back key come in one read, passes on text typed right before the back key, and goes in again at once with Enter after it",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "lines", "--", ...LINES]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("lines");
			await home.open();
			// What is typed waits for the window's first frame, and the back key lets go of what waits.
			await until(() => pty.sees("ready"), "the window's first frame");
			pty.type(`the line\r${BACK}`);
			await until(() => home.inSidebar(), "Home's sidebar");
			await until(() => showing(lab, "=work:", "got:the line"), "the line, run");
			await home.open();
			await until(() => pty.sees("got:the line"), "the window's frame again");
			// Text, the back key and Enter in one read: the text reaches the pane, and the user is in it again.
			pty.type(`half${BACK}\r`);
			await until(() => !home.inSidebar(), "the window again");
			pty.type("again\r");
			await until(() => showing(lab, "=work:", "got:halfagain"), "the line of the text before and after");
			// In the list, x and Enter close the window: after the Enter that opens it again, they are for the pane.
			pty.type(`${BACK}\rx\r`);
			await until(() => showing(lab, "=work:", "got:x"), "what was typed right after opening it again");
			expect((await lab.windows()).map(window => window.name)).toEqual(["lines"]);
		},
		TEST_MS,
	);

	windowsTest(
		"gives a click made while it opens to a program that asked for the mouse",
		async () => {
			await using lab = new Lab();
			const program = "printf '\\033[1;45Hready\\n\\033[?1000h\\033[?1006h'; exec cat -v";
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "clicked", "--", "sh", "-c", program]);
			await until(
				async () => (await lab.tmux(["display-message", "-p", "-t", "=work:", "#{mouse_sgr_flag}"])).trim() === "1",
				"the program to ask for the mouse",
			);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("clicked");
			await until(() => pty.sees("ready"), "the pane beside the covering sidebar");
			// The key that opens it and a click at row 5, column 50 of the terminal, the pane's too, in one read: the
			// click is where the user saw the pane.
			pty.type("\r\x1b[<0;50;5M\x1b[<0;50;5m");
			await until(() => showing(lab, "=work:", "^[[<0;50;5M^[[<0;50;5m"), "the click in the program");
		},
		TEST_MS,
	);

	windowsTest(
		"takes the pane out of copy mode another client put it in, as typing q would, before what is typed",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "copying", "--", ...LINES]);
			await using user = new Pty(80, 25);
			const client = lab.attach(user, "work");
			await until(() => user.sees("[work]"), "the user's client");
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("copying");
			await home.open();
			const inMode = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=work:", "#{pane_in_mode}"])).trim();
			user.type("\x02[");
			await until(async () => (await inMode()) === "1", "copy mode in the user's client");
			pty.type("typed\r");
			await until(() => showing(lab, "=work:", "got:typed"), "the line, run by the program");
			expect(await inMode()).toBe("0");
			client.kill();
			await client.exited;
		},
		TEST_MS,
	);

	windowsTest(
		"keeps what is typed in a folder of its own, makes it again when it went, and comes back saying why once the runtime directory is gone",
		async () => {
			await using lab = new Lab();
			const runtime = lab.path("run");
			fs.mkdirSync(runtime, { mode: 0o700 });
			lab.env.XDG_RUNTIME_DIR = runtime;
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "typed", "--", ...LINES]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("typed");
			await home.open();
			pty.type("first\r");
			await until(() => showing(lab, "=work:", "got:first"), "the first line");
			const folder = path.join(runtime, "omp", "home");
			expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
			expect(fs.readdirSync(folder)).toEqual([]);
			fs.rmSync(path.join(runtime, "omp"), { recursive: true });
			pty.type("second\r");
			await until(() => showing(lab, "=work:", "got:second"), "the second line, through a new folder");
			fs.rmSync(runtime, { recursive: true });
			pty.type("third\r");
			await until(() => home.inSidebar(), "Home's sidebar");
			await until(() => pty.sees("could not reach"), "Home saying why");
			expect(await showing(lab, "=work:", "third")).toBe(false);
			expect(fs.existsSync(runtime)).toBe(false);
			expect(home.child.exitCode).toBeNull();
		},
		TEST_MS,
	);

	windowsTest(
		"passes on nothing after typing that tmux could not read, which could run half a line",
		async () => {
			await using lab = new Lab();
			fs.mkdirSync(lab.path("run"));
			lab.env.XDG_RUNTIME_DIR = lab.path("run");
			const typed = lab.path("run/omp/home");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "unread", "--", ...LINES]);
			const server = Number((await lab.tmux(["display-message", "-p", "#{pid}"])).trim());
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("unread");
			await home.open();
			await lab.tmux(["send-keys", "-t", "=work:", "half"]);
			// Home has what tmux sent of it, and waits for nothing of tmux's when it stops.
			await until(() => pty.sees("half"), "the half line in Home");
			process.kill(server, "SIGSTOP");
			try {
				pty.type("of it");
				await Bun.sleep(300);
				pty.type("\r");
				await Bun.sleep(300);
				// What Home wrote for tmux to read, which tmux reads only once it goes on: unreadable by then.
				const written = await until(() => {
					const names = fs.existsSync(typed) ? fs.readdirSync(typed) : [];
					return names.length > 0 ? names : undefined;
				}, "what Home wrote for tmux");
				for (const name of written) fs.chmodSync(path.join(typed, name), 0);
			} finally {
				process.kill(server, "SIGCONT");
			}
			await until(() => pty.sees("tmux could not read"), "Home saying why it came back");
			await Bun.sleep(300);
			expect(await lab.tmux(["capture-pane", "-p", "-t", "=work:"])).not.toContain("got:");
			expect(await lab.tmux(["list-buffers"])).toBe("");
			expect(fs.readdirSync(lab.path("run/omp/home"))).toEqual([]);
		},
		TEST_MS,
	);

	windowsTest(
		"goes on with a pane nobody types in once a stopped server does, however long that took",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "quiet", "--", ...LINES]);
			const server = Number((await lab.tmux(["display-message", "-p", "#{pid}"])).trim());
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("quiet");
			await home.open();
			// What Home asks as it opens the window has to be answered in time: the pane is one at rest.
			await until(() => pty.sees("ready"), "the window's first frame");
			await Bun.sleep(300);
			process.kill(server, "SIGSTOP");
			await Bun.sleep(7_000);
			process.kill(server, "SIGCONT");
			await Bun.sleep(300);
			expect(pty.sees("tmux did not answer")).toBe(false);
			pty.type("after\r");
			await until(() => showing(lab, "=work:", "got:after"), "what was typed, in the same pane");
			expect(home.inSidebar()).toBe(false);
		},
		TEST_MS,
	);

	// Home asks tmux for a word once all is still: what is typed after that waits no longer for its answer.
	windowsTest.each([0, 800])(
		"comes back at once from a stopped server, puts the pane away within the time tmux has to answer, and goes in again once the server goes on: typed %i ms after it stopped",
		async still => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "stopped", "--", ...LINES]);
			const server = Number((await lab.tmux(["display-message", "-p", "#{pid}"])).trim());
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("stopped");
			await home.open();
			const clients = await clientsOf(home.child.pid);
			process.kill(server, "SIGSTOP");
			try {
				await Bun.sleep(still);
				pty.type("unanswered\r");
				const back = Date.now();
				await home.back();
				expect(Date.now() - back).toBeLessThan(1_000);
				// In again at once, which tmux not answering cannot hold up: the pane ends once its time to answer is over.
				pty.type("\r");
				await until(() => pty.sees("tmux did not answer"), "Home saying that tmux did not answer", 25_000);
				expect(home.inSidebar()).toBe(true);
				await until(
					() => !tmuxChildren(home.child.pid).some(pid => clients.includes(pid)),
					"the client of the first time put away",
					15_000,
				);
				expect(home.child.exitCode).toBeNull();
			} finally {
				process.kill(server, "SIGCONT");
			}
			// A key right after it did not open counts as typed for it; a person reads why first.
			await Bun.sleep(600);
			await home.open();
			pty.type("after\r");
			await until(() => showing(lab, "=work:", "got:after"), "the pane, open again");
		},
		TEST_MS,
	);

	windowsTest.each(["another session stays", "the server stays without one"])(
		"leaves the server running when the session of an open pane ends while Home is held up, and %s",
		async rest => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "ending", "--", "cat"]);
			const server = (await lab.tmux(["display-message", "-p", "#{pid}"])).trim();
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("ending");
			await home.open();
			if (rest === "another session stays")
				await lab.tmux(["new-session", "-d", "-s", "other", "-n", "staying", "--", "cat"]);
			else await lab.tmux(["set-option", "-s", "exit-empty", "off"]);
			const clients = await clientsOf(home.child.pid);
			for (const client of clients) process.kill(client, "SIGSTOP");
			try {
				await lab.tmux(["kill-session", "-t", "=work"]);
				// tmux looks at what its clients subscribed to once a second.
				await Bun.sleep(2_500);
			} finally {
				// Home may have put away a client that did not answer.
				for (const client of tmuxChildren(home.child.pid)) process.kill(client, "SIGCONT");
			}
			// A server that crashed would have been started anew by this.
			await lab.tmux(["new-session", "-d", "-s", "after", "--", "cat"]);
			expect((await lab.tmux(["display-message", "-p", "#{pid}"])).trim()).toBe(server);
			await until(() => home.inSidebar(), "Home back in its sidebar");
			await until(() => !tmuxChildren(home.child.pid).some(pid => clients.includes(pid)), "the client put away");
			expect(home.child.exitCode).toBeNull();
		},
		TEST_MS,
	);

	windowsTest(
		"leaves a policy its owner gives a window once a second Home gave the size back, while the first is still open",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "shared", "-x", "120", "-y", "40", "--", "cat"]);
			await using first = new Pty(66, 25);
			await using second = new Pty(64, 20);
			await using one = new Home(lab, first);
			await using two = new Home(lab, second);
			await one.listing("shared");
			await two.listing("shared");
			await one.open();
			await until(async () => (await windowState(lab, "=work:")) === "66x25 marked manual", "the first Home's size");
			await two.open();
			await until(
				async () => (await windowState(lab, "=work:")) === "64x20 marked manual",
				"the second Home's size",
			);
			// The second took the room last: it gives the size back as it ends, and the first one only looks since.
			await two.quit();
			await until(async () => (await windowState(lab, "=work:")) === "120x40 unmarked own", "the size before Home");
			await lab.tmux(["set-option", "-w", "-t", "=work:", "window-size", "largest"]);
			await one.resize(62, 22);
			await Bun.sleep(300);
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked largest");
			await one.quit();
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked largest");
		},
		TEST_MS,
	);

	windowsTest(
		"comes back when the server is killed",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "killed", "--", "cat"]);
			await using pty = new Pty(66, 25);
			await using home = new Home(lab, pty);
			await home.listing("killed");
			await home.open();
			await lab.tmux(["kill-server"]);
			await until(() => home.inSidebar(), "Home's sidebar after the server ended");
			expect(home.child.exitCode).toBeNull();
		},
		TEST_MS,
	);

	windowsTest(
		"lets two Homes show one window, each come back on its own, and gives the window its size back as the last to size it ends",
		async () => {
			await using lab = new Lab();
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"shared",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				"cat",
				"-v",
			]);
			await using first = new Pty(66, 25);
			await using second = new Pty(64, 20);
			await using one = new Home(lab, first);
			await using two = new Home(lab, second);
			await one.listing("shared");
			await two.listing("shared");
			await one.open();
			await two.open();
			second.type("from the second\r");
			await until(() => first.sees("from the second"), "the second's typing in the first");
			await one.back();
			second.type("still open\r");
			await until(() => showing(lab, "=work:", "still open"), "the second still open");
			await two.quit();
			await until(async () => (await windowState(lab, "=work:")) === "120x40 unmarked own", "the window's own size");
		},
		TEST_MS,
	);

	windowsTest(
		"leaves the window and focus of the user's own client as they were, and gives a split window back its size and layout",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "mine", "-x", "100", "-y", "30", "--", "cat"]);
			await lab.tmux([
				"new-window",
				"-d",
				"-n",
				"split",
				"-t",
				"=work:",
				"--",
				"sh",
				"-c",
				"printf 'the left\\n'; exec cat",
			]);
			await lab.tmux([
				"split-window",
				"-d",
				"-h",
				"-t",
				"=work:1",
				"--",
				"sh",
				"-c",
				"printf 'the right\\n'; exec cat",
			]);
			await using user = new Pty(100, 31);
			const client = lab.attach(user, "work");
			await until(() => user.sees("[work]"), "the user's client");
			const state = async () =>
				(await lab.tmux([
					"list-windows",
					"-t",
					"=work",
					"-F",
					"#{window_index} #{window_active} #{window_width}x#{window_height} #{pane_active}",
				])) +
				(await lab.tmux([
					"list-panes",
					"-t",
					"=work:1",
					"-F",
					"#{pane_id} #{pane_active} #{pane_width}x#{pane_height}",
				]));
			const before = await state();
			const layout = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=work:1", "#{window_layout}"])).trim();
			const laidOut = await layout();
			// What the user's client has as active, without the sizes Home gives the split window while it is in it.
			const focus = async () => (await state()).replace(/\d+x\d+/g, "");
			await using pty = new Pty(60, 20);
			await using home = new Home(lab, pty);
			await home.listing("mine");
			await home.select("split");
			await home.open();
			await until(() => pty.sees("the left") && pty.sees("the right"), "both panes within Home");
			expect(await focus()).toBe(before.replace(/\d+x\d+/g, ""));
			pty.type("typed\r");
			await until(() => showing(lab, "=work:1.0", "typed"), "the typing in the active pane");
			// Moving on gives it back its size, and its panes as they were laid out.
			await home.back();
			await home.select("mine");
			await until(async () => (await state()) === before, "the split window as it was");
			expect(await layout()).toBe(laidOut);
			expect(user.sees("[work]")).toBe(true);
			client.kill();
			await client.exited;
		},
		TEST_MS,
	);

	windowsTest(
		"keeps up on a terminal that takes 100 KB a second: ctrl+c reaches yes soon, and no backlog piles up",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "slow", "-x", "120", "-y", "40", "--", "sh", "-i"]);
			await using pty = new Pty(120, 41, 100_000);
			await using home = new Home(lab, pty);
			await home.listing("slow");
			await home.open();
			pty.type("yes\r");
			const memory = () =>
				Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${home.child.pid}/status`, "utf8"))?.[1]) / 1024;
			// Around 400 MB, however long it goes on; what the terminal does not take would be gigabytes in this time.
			const megabytes: number[] = [];
			for (let at = 0; at < 10; at++) {
				await Bun.sleep(500);
				megabytes.push(memory());
			}
			// Timed apart from this process, whose reading stands still while the terminal is slow.
			const ended = `[ "$(tmux -S '${lab.socket()}' display-message -p -t =work: '#{pane_current_command}')" = sh ]`;
			const timer = Bun.spawn(
				["sh", "-c", `s=$(date +%s%N); until ${ended}; do :; done; echo $(( ($(date +%s%N) - s) / 1000000 ))`],
				{ env: lab.env, stdout: "pipe" },
			);
			pty.type("\x03");
			const answered = Number((await new Response(timer.stdout).text()).trim());
			expect(answered).toBeLessThan(1_000);
			expect(Math.max(...megabytes)).toBeLessThan(800);
			pty.type("echo done\r");
			await until(() => pty.sees("done"), "the screen after yes", 15_000);
			pty.type(BACK);
		},
		TEST_MS,
	);

	windowsTest(
		"gives a window a Home sized its size before back once that Home is gone, and leaves one of a running Home",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["new-session", "-d", "-s", "other", "-x", "120", "-y", "40", "--", "cat"]);
			const [first, second] = (await lab.windows()).sort((a, b) => a.group.localeCompare(b.group));
			const killed = lab.openPane(second!.panes[0]!, { columns: 80, rows: 20 });
			const running = lab.openPane(first!.panes[0]!, { columns: 70, rows: 20 });
			await until(() => killed.events().includes("open") && running.events().includes("open"), "both open");
			killed.child.kill("SIGKILL");
			await killed.child.exited;
			expect(await windowState(lab, "=work:")).toBe("80x20 marked manual");
			expect(await lab.call("tidy")).toEqual({});
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
			expect(await windowState(lab, "=other:")).toBe("70x20 marked manual");
			running.child.kill("SIGUSR2");
			await running.child.exited;
			expect(running.events()).toBe("open\nclosed\n");
			expect(await windowState(lab, "=other:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);

	windowsTest(
		"takes no window's size for a view of a program that is not there any more, from one that holds it",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-x", "120", "-y", "40", "--", "cat"]);
			const [window] = await lab.windows();
			const pane = window!.panes[0]!;
			const holds = lab.openPane(pane, { columns: 70, rows: 20 });
			await until(() => holds.events().includes("open"), "the view that holds it");
			expect(await windowState(lab, "=work:")).toBe("70x20 marked manual");
			// Another view of the same pane, named with a process that is not there, takes no size. It shows the window as
			// it is; the service tells its client that pane is another.
			const stale = lab.openPane({ ...pane, pid: pane.pid + 1 }, { columns: 80, rows: 25 });
			await Bun.sleep(1500);
			expect(await windowState(lab, "=work:")).toBe("70x20 marked manual");
			stale.child.kill("SIGUSR2");
			await stale.child.exited;
			holds.child.kill("SIGUSR2");
			await holds.child.exited;
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);

	it(
		"does not open a window that sends what is typed to all its panes, and says why",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat"]);
			await lab.tmux(["split-window", "-t", "=work:", "--", "cat"]);
			await lab.tmux(["set-option", "-w", "-t", "=work:", "synchronize-panes", "on"]);
			const [window] = await lab.windows();
			const open = lab.openPane(window!.panes[0]!);
			await open.child.exited;
			expect(open.events()).toContain("synchronize-panes");
		},
		TEST_MS,
	);
});
