/**
 * Home as a desktop app (`omp home` on a PTY, against a real tmux): the sidebar beside the window, the keys between
 * them, the window alone, and who sizes a window that several look at.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { encodeTspJson } from "@oh-my-pi/pi-tui/native/apc";
import { BACK, Home, Lab, Pty, showing, until, windowState } from "./lab";
import { keysTest, windowsTest } from "./tmux-at";

/** The Home installed before this one, as it may still run in another terminal of the same PC. */
const OLDER = [path.join(os.homedir(), ".bun", "bin", "omp")];
const hasOlder = fs.existsSync(OLDER[0]!);

const TEST_MS = 60_000;
/** The prefix key of tmux, as the lab's server has it. */
const PREFIX = "\x02";

/** Whether the pane shows a line that is `text` and nothing more. */
async function showsLine(lab: Lab, target: string, text: string): Promise<boolean> {
	const lines = (await lab.tmux(["capture-pane", "-p", "-t", target])).split("\n");
	return lines.some(line => line.trimEnd() === text);
}

describe.skipIf(!Bun.which("tmux"))("Home as a desktop app", () => {
	keysTest(
		"keeps the sidebar beside the window, moves between them with ctrl+\\, and shows the window alone after the prefix and z",
		async () => {
			await using lab = new Lab();
			const program = ["sh", "-c", "echo ready; exec cat -v"];
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "desk", "-x", "200", "-y", "50", "--", ...program]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("desk");
			// Looking shows the window beside the sidebar, as it is: nothing in tmux changes.
			await until(() => pty.rows().some(row => row.slice(37).startsWith("ready")), "the window beside the sidebar");
			expect(await windowState(lab, "=work:")).toBe("200x50 unmarked own");

			// In: the window gets every column the sidebar leaves, and the keys.
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "the room beside");
			expect(pty.rows().some(row => row.slice(0, 36).includes("omoi"))).toBe(true);
			pty.type("typed\r");
			await until(() => showsLine(lab, "=work:", "typed"), "what was typed");
			await until(() => pty.rows().some(row => row.slice(37).startsWith("typed")), "it beside the sidebar");

			// Out and in with the same key: in the sidebar, keys are Home's, and the window keeps its size.
			await home.back();
			pty.type("zz");
			await Bun.sleep(300);
			expect(await showing(lab, "=work:", "zz")).toBe(false);
			pty.type(BACK);
			await until(() => !home.inSidebar(), "the window again");
			expect(await windowState(lab, "=work:")).toBe("123x40 marked manual");

			// The prefix and z: the window alone, at Home's whole size, and back; neither key reaches the program.
			pty.type(`${PREFIX}z`);
			await until(async () => (await windowState(lab, "=work:")) === "160x40 marked manual", "the window alone");
			await until(() => !pty.sees("omoi"), "the sidebar out of view");
			pty.type("alone\r");
			await until(() => showsLine(lab, "=work:", "alone"), "what was typed alone");
			pty.type(`${PREFIX}z`);
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "the sidebar back");
			await until(() => pty.sees("omoi"), "the sidebar in view");

			// The prefix twice sends it once, by tmux's own key for it; a key bound to nothing does nothing.
			pty.type(`${PREFIX}${PREFIX}x\r${PREFIX}yw\r`);
			await until(() => showsLine(lab, "=work:", "w"), "what follows");
			expect(await showsLine(lab, "=work:", "^Bx")).toBe(true);
			expect(await showing(lab, "=work:", "^B^B")).toBe(false);
			expect(await showing(lab, "=work:", "yw")).toBe(false);

			// Leaving gives the window back as it was.
			await home.quit();
			expect(await windowState(lab, "=work:")).toBe("200x50 unmarked own");
		},
		TEST_MS,
	);

	windowsTest.each(["SIGHUP", "SIGTERM"] as const)(
		"gives a window its size back when the terminal goes away or Home is told to end: %s",
		async signal => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "kept", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(150, 35);
			await using home = new Home(lab, pty);
			await home.listing("kept");
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "113x35 marked manual", "Home's size");
			home.child.kill(signal);
			await home.child.exited;
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);

	windowsTest(
		"lets the latest to go in size a window: an earlier Home only looks until it goes in again, and only the last gives the size back",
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
				"sh",
				"-c",
				"echo shared; exec cat",
			]);
			// A slim sidebar of 7 columns in the first, a whole one of 36 in the second; an empty column beside each.
			await using first = new Pty(100, 30);
			await using firstHome = new Home(lab, first);
			await using second = new Pty(150, 35);
			await using secondHome = new Home(lab, second);
			// The slim sidebar names nothing: the window beside it tells.
			await until(() => first.rows().some(row => row.slice(8).startsWith("shared")), "the first to show it");
			await secondHome.listing("shared");

			await firstHome.open();
			await until(async () => (await windowState(lab, "=work:")) === "92x30 marked manual", "the first's size");
			await secondHome.open();
			await until(async () => (await windowState(lab, "=work:")) === "113x35 marked manual", "the second's size");

			// The first follows its terminal no more: it only looks.
			await firstHome.resize(98, 28);
			await Bun.sleep(400);
			expect(await windowState(lab, "=work:")).toBe("113x35 marked manual");
			// Out and in again, it is the latest.
			await firstHome.back();
			first.type(BACK);
			await until(async () => (await windowState(lab, "=work:")) === "90x28 marked manual", "the first's again");

			// The second leaves without giving back what is not its own; the last does.
			await secondHome.quit();
			await Bun.sleep(300);
			expect(await windowState(lab, "=work:")).toBe("90x28 marked manual");
			await firstHome.quit();
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);

	windowsTest.skipIf(!hasOlder)(
		"shares a window with an older Home in either order: each keeps the size before both, and the window ends as it was",
		async () => {
			for (const olderFirst of [false, true]) {
				await using lab = new Lab();
				const program = ["sh", "-c", "echo shared; exec cat"];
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
					...program,
				]);
				await using pty = new Pty(150, 35);
				await using home = new Home(lab, pty);
				await using olderPty = new Pty(140, 30);
				await using older = new Home(lab, olderPty, OLDER);
				await home.listing("shared");
				await until(() => olderPty.sees("shared"), "the older Home's list");
				const mark = async () => (await lab.tmux(["show-options", "-wqv", "-t", "=work:", "@omoi-home"])).trim();
				// The older Home opens the window at a size of its own, however the Home installed lays itself out: the
				// size the mark names as its, the size before both kept.
				let olderSize = "";
				const olderIn = async () => {
					olderPty.type("\r");
					await until(async () => {
						const ours = /^\d+ 120x40 (\d+x\d+)$/.exec(await mark())?.[1];
						if (!ours || ours === "113x35" || (await windowState(lab, "=work:")) !== `${ours} marked manual`)
							return false;
						olderSize = ours;
						return true;
					}, "the older size");
				};
				const newIn = async () => {
					await home.open();
					await until(async () => (await windowState(lab, "=work:")) === "113x35 marked manual", "this size");
					expect(await mark()).toMatch(/^\d+ 120x40 113x35$/);
				};
				const olderOut = async () => {
					olderPty.type(BACK);
					await Bun.sleep(300);
					olderPty.type("q");
					await older.child.exited;
				};
				if (olderFirst) {
					await olderIn();
					await newIn();
					// The latest gives the size back; the older one then finds nothing of its own.
					await home.quit();
					expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
					await olderOut();
				} else {
					await newIn();
					await olderIn();
					// This Home only looks now, and its terminal's size changes nothing.
					await home.resize(148, 34);
					await Bun.sleep(400);
					expect(await windowState(lab, "=work:")).toBe(`${olderSize} marked manual`);
					await olderOut();
					await home.quit();
				}
				expect({ olderFirst, state: await windowState(lab, "=work:") }).toEqual({
					olderFirst,
					state: "120x40 unmarked own",
				});
			}
		},
		2 * TEST_MS,
	);

	windowsTest(
		"lets go of a window when the selection moves to what has none, or a search finds nothing",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "first", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(150, 35);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "113x35 marked manual", "Home's size");
			await home.back();
			pty.type("/zzz");
			await until(async () => (await windowState(lab, "=work:")) === "120x40 unmarked own", "the size back");
			await until(async () => (await lab.tmux(["list-clients", "-F", "#{client_name}"])).trim() === "", "no client");
		},
		TEST_MS,
	);

	windowsTest(
		"keeps a drag that leaves the pane on its edge for the program, and goes on",
		async () => {
			await using lab = new Lab();
			// Drags reported in the oldest encoding, which has no room for a column left of the pane.
			const program = ["sh", "-c", "printf 'drag here\\033[?1002h'; exec cat"];
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "drags", "-x", "120", "-y", "40", "--", ...program]);
			await using pty = new Pty(150, 35);
			await using home = new Home(lab, pty);
			await home.listing("drags");
			await home.open();
			await until(() => pty.sees("drag here"), "the program");
			// From the pane's tenth column into the sidebar, and back.
			pty.type("\x1b[<0;48;5M\x1b[<32;3;5M\x1b[<32;48;6M\x1b[<0;48;6m");
			await until(() => showing(lab, "=work:", "^[[M@!%"), "the drag at the pane's first column");
			expect(home.child.exitCode).toBeNull();
			await home.back();
			expect(home.inSidebar()).toBe(true);
		},
		TEST_MS,
	);

	it(
		"opens a dead pane that tmux keeps once, says why, and opens it again only when asked",
		async () => {
			await using lab = new Lab();
			const attaches = lab.path("attaches");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "kept", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["set-option", "-w", "-t", "=work:", "remain-on-exit", "on"]);
			await lab.tmux(["set-hook", "-g", "client-attached", `run-shell "echo attached >> ${attaches}"`]);
			await lab.tmux(["respawn-pane", "-k", "-t", "=work:", "true"]);
			await until(
				async () => (await lab.tmux(["display-message", "-p", "-t", "=work:", "#{pane_dead}"])).trim() === "1",
				"a dead pane",
			);
			await using pty = new Pty(150, 35);
			await using home = new Home(lab, pty);
			await home.listing("kept");
			await Bun.sleep(3_500);
			const count = () => (fs.existsSync(attaches) ? fs.readFileSync(attaches, "utf8").split("\n").length - 1 : 0);
			expect(count()).toBeLessThanOrEqual(1);
		},
		TEST_MS,
	);

	windowsTest(
		"shows all panes of a window, sizes it whole, and gives back its size and how its panes were laid out",
		async () => {
			await using lab = new Lab();
			const program = (name: string) => ["sh", "-c", `echo ${name}; exec cat -v`];
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"split",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("left"),
			]);
			await lab.tmux(["split-window", "-h", "-t", "=work:", "--", ...program("right")]);
			const layout = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=work:", "#{window_layout}"])).trim();
			const before = await layout();
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("split");
			await until(() => pty.sees("left") && pty.sees("right"), "both panes beside the sidebar");
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");

			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "Home's size");
			// The active pane is the one split off: what is typed goes there.
			pty.type("abc\r");
			await until(() => showsLine(lab, "=work:.1", "abc"), "the typing in the active pane");
			// A click on the other pane makes it the active one, and what is typed follows.
			const at = pty.rows().findIndex(row => row.includes("left"));
			const col = pty.rows()[at]!.indexOf("left") + 2;
			pty.type(`\x1b[<0;${col};${at + 3}M\x1b[<0;${col};${at + 3}m`);
			await until(
				async () => (await lab.tmux(["display-message", "-p", "-t", "=work:.0", "#{pane_active}"])).trim() === "1",
				"the left pane active",
			);
			pty.type("def\r");
			await until(() => showsLine(lab, "=work:.0", "def"), "the typing in the left pane");

			await home.quit();
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
			expect(await layout()).toBe(before);
		},
		TEST_MS,
	);

	keysTest(
		"after the prefix, the user's own keys: split, the next pane, a key of their own, a new window and back, close a pane",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key y split-window -v\n");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "keys", "-x", "120", "-y", "40", "--", "cat"]);
			const panes = async () =>
				(await lab.tmux(["list-panes", "-t", "=work:keys", "-F", "#{pane_id}"])).trim().split("\n");
			const active = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=work:keys", "#{pane_id}"])).trim();
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("keys");
			await home.open();
			await until(async () => (await windowState(lab, "=work:keys")) === "123x40 marked manual", "Home's size");

			// tmux's % splits side by side, in the window Home shows, which stays at Home's size.
			pty.type(`${PREFIX}%`);
			await until(async () => (await panes()).length === 2, "two panes");
			await until(
				async () => (await windowState(lab, "=work:keys")) === "123x40 marked manual",
				"still Home's size",
			);
			const [first, second] = await panes();
			expect(await active()).toBe(second);
			// o goes to the next pane.
			pty.type(`${PREFIX}o`);
			await until(async () => (await active()) === first, "the first pane active");
			// A key of the user's own config: y splits below.
			pty.type(`${PREFIX}y`);
			await until(async () => (await panes()).length === 3, "three panes");

			// c makes a new window in the same tmux session, and Home goes into it; p back to the one before.
			pty.type(`${PREFIX}c`);
			await until(
				async () =>
					(await lab.tmux(["list-windows", "-t", "=work", "-F", "#{window_id}"])).trim().split("\n").length === 2,
				"a new window",
			);
			await until(
				async () => (await windowState(lab, "=work:1")) === "123x40 marked manual",
				"the new window at Home's size",
			);
			expect(home.inSidebar()).toBe(false);
			pty.type(`${PREFIX}p`);
			await until(
				async () => (await windowState(lab, "=work:keys")) === "123x40 marked manual",
				"back in the first",
			);

			// x asks, as Home asks, and y closes the active pane.
			pty.type(`${PREFIX}x`);
			await until(() => pty.sees("Close this pane of"), "Home asking");
			await Bun.sleep(400);
			pty.type("y");
			await until(async () => (await panes()).length === 2, "a pane closed");
		},
		TEST_MS,
	);

	keysTest(
		"shows the user's keys a while after the prefix, and puts them away with the next key",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "keys", "-x", "120", "-y", "40", "--", "cat", "-v"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("keys");
			await home.open();
			pty.type(PREFIX);
			await until(() => pty.sees("your tmux keys") && pty.sees("split side by side"), "the keys after the prefix");
			pty.type("y");
			await until(() => !pty.sees("your tmux keys"), "the keys put away");
			// All of them, each with its words beside it.
			pty.type(`${PREFIX}?`);
			await until(() => pty.sees("resize-pane") && pty.sees("scroll and copy"), "every key");
			pty.type("\x1b");
			await until(() => !pty.sees("your tmux keys"), "every key put away");
			pty.type("q\r");
			await until(() => showsLine(lab, "=work:", "q"), "what is typed after");
		},
		TEST_MS,
	);

	it(
		"draws its rows in Tern, which has no native Home yet, and takes keys there",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "tern", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(150, 35);
			await using home = new Home(lab, pty, undefined, { TERM_PROGRAM: "tern" });
			// Tern answers the hello of its protocol, as it does.
			pty.type(encodeTspJson("r", { r: "hello", v: 1, term: "tern", kinds: ["col", "text"], hour12: true }));
			await home.listing("tern");
			pty.type("/");
			await until(() => pty.sees("/ "), "the search, from a key");
		},
		TEST_MS,
	);
});
