/**
 * A whole tmux window in the real Home (`omp home` on a PTY), against a real tmux: each pane's share of Home's size and
 * the layout given back; the user's own keys, run as tmux would run them for the pane in view, and where what is typed
 * goes after them; and the owner's other clients, which stay where they are.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type LayoutCell, layoutText, panePlaces, parseLayout, scaleLayout } from "../../src/home/tmux-layout";
import { Home, Lab, Pty, showing, until, windowState } from "./lab";
import { keysTest, windowsTest } from "./tmux-at";

const TEST_MS = 60_000;
/** The prefix key of tmux, as the lab's server has it. */
const PREFIX = "\x02";

/** SGR mouse reports as a terminal sends them, at column `x`, row `y` of the screen, from 1. */
const press = (x: number, y: number) => `\x1b[<0;${x};${y}M`;
const drag = (x: number, y: number) => `\x1b[<32;${x};${y}M`;
const release = (x: number, y: number) => `\x1b[<0;${x};${y}m`;
const click = (x: number, y: number) => press(x, y) + release(x, y);

async function layoutOf(lab: Lab, target: string): Promise<string> {
	return (await lab.tmux(["display-message", "-p", "-t", target, "#{window_layout}"])).trim();
}

/** The columns and rows of each pane of `target`, in tmux's order. */
async function sizes(lab: Lab, target: string): Promise<number[][]> {
	return panePlaces(await layoutOf(lab, target)).map(place => [place.columns, place.rows]);
}

/** `layout` with its cells given to `ids` in order, as `select-layout` gives them to the panes of a window. */
function withPanes(layout: string, ids: readonly string[]): string {
	let at = 0;
	const give = (cell: LayoutCell): LayoutCell =>
		cell.kind === "pane" ? { ...cell, pane: Number(ids[at++]!.slice(1)) } : { ...cell, cells: cell.cells.map(give) };
	return layoutText(give(parseLayout(layout)!));
}

/** What each pane of `layout` is at `columns` by `rows`, each its share of it. */
function shares(layout: string, columns: number, rows: number): number[][] {
	return panePlaces(layoutText(scaleLayout(parseLayout(layout)!, columns, rows))).map(place => [
		place.columns,
		place.rows,
	]);
}

/**
 * A window `name` in a session of its own of that name, `columns` by `rows`, its `count` panes laid out as `cells` gives
 * them (sizes, `{}` and `[]`, by tmux's numbers of the panes): the layout tmux made of it.
 */
async function laidOut(
	lab: Lab,
	name: string,
	count: number,
	cells: (ids: number[]) => string,
	[columns, rows] = [120, 40],
): Promise<string> {
	const program = (at: number) => ["sh", "-c", `printf 'pane ${at}\\n'; exec cat`];
	const size = ["-x", String(columns), "-y", String(rows)];
	await lab.tmux(["new-session", "-d", "-s", name, "-n", name, ...size, "--", ...program(0)]);
	for (let at = 1; at < count; at++) await lab.tmux(["split-window", "-d", "-t", `=${name}:`, "--", ...program(at)]);
	const ids = (await lab.tmux(["list-panes", "-t", `=${name}:`, "-F", "#{pane_id}"]))
		.trim()
		.split("\n")
		.map(id => Number(id.slice(1)));
	await lab.tmux(["select-layout", "-t", `=${name}:`, layoutText(parseLayout(`0000,${cells(ids)}`)!)]);
	return layoutOf(lab, `=${name}:`);
}

describe.skipIf(!Bun.which("tmux"))("a whole window within Home", () => {
	windowsTest(
		"gives uneven panes their shares of Home's size, and their layout back, after a terminal that was lost too",
		async () => {
			await using lab = new Lab();
			const before = await laidOut(lab, "uneven", 2, ([a, b]) => `120x40,0,0{15x40,0,0,${a},104x40,16,0,${b}}`);
			await using pty = new Pty(134, 30);
			let home = new Home(lab, pty);
			try {
				await home.listing("uneven");
				await home.open();
				// The room beside the sidebar: 97 columns. tmux alone takes as many columns from each pane.
				await until(async () => (await windowState(lab, "=uneven:")) === "97x30 marked manual", "Home's size");
				expect(await sizes(lab, "=uneven:")).toEqual(shares(before, 97, 30));
				// Beside the slim sidebar, 67.
				await home.resize(75, 30);
				await until(async () => (await windowState(lab, "=uneven:")) === "67x30 marked manual", "the smaller size");
				expect(await sizes(lab, "=uneven:")).toEqual(shares(before, 67, 30));
				// The terminal is lost: the next Home gives the size and the layout back.
				home.child.kill("SIGKILL");
				await home.child.exited;
			} finally {
				await home[Symbol.asyncDispose]();
			}
			home = new Home(lab, pty);
			await using _next = home;
			await until(async () => (await windowState(lab, "=uneven:")) === "120x40 unmarked own", "the size back");
			expect(await layoutOf(lab, "=uneven:")).toBe(before);
		},
		TEST_MS,
	);

	keysTest.each([
		[168, 70],
		[82, 156],
	])(
		"gives a window of %i|%i its layout back as Home leaves, with the split the user made in Home within",
		async (left, right) => {
			await using lab = new Lab();
			await laidOut(
				lab,
				"big",
				2,
				([a, b]) => `239x65,0,0{${left}x65,0,0,${a},${right}x65,${left + 1},0,${b}}`,
				[239, 65],
			);
			await lab.tmux(["select-pane", "-t", "=big:.1"]);
			await using pty = new Pty(160, 65);
			await using home = new Home(lab, pty);
			await home.listing("big");
			await home.open();
			await until(async () => (await windowState(lab, "=big:")) === "123x65 marked manual", "Home's size");
			// The right pane split, one above the other, by the user's key in Home.
			pty.type(`${PREFIX}"`);
			await until(async () => (await sizes(lab, "=big:")).length === 3, "the split");
			await home.quit();
			expect(await windowState(lab, "=big:")).toBe("239x65 unmarked own");
			const [first, ...split] = await sizes(lab, "=big:");
			expect([first![0], ...split.map(([columns]) => columns)]).toEqual([left, right, right]);
		},
		TEST_MS,
	);

	keysTest(
		"gives a window its layout back with the split made in Home within, also after that Home was lost",
		async () => {
			await using lab = new Lab();
			await laidOut(lab, "big", 2, ([a, b]) => `239x65,0,0{168x65,0,0,${a},70x65,169,0,${b}}`, [239, 65]);
			await lab.tmux(["select-pane", "-t", "=big:.1"]);
			await using pty = new Pty(160, 65);
			let home = new Home(lab, pty);
			try {
				await home.listing("big");
				await home.open();
				await until(async () => (await windowState(lab, "=big:")) === "123x65 marked manual", "Home's size");
				pty.type(`${PREFIX}"`);
				await until(async () => (await sizes(lab, "=big:")).length === 3, "the split");
				home.child.kill("SIGKILL");
				await home.child.exited;
			} finally {
				await home[Symbol.asyncDispose]();
			}
			// The next Home tidies up after it.
			home = new Home(lab, pty);
			await using _next = home;
			await until(async () => (await windowState(lab, "=big:")) === "239x65 unmarked own", "the size back");
			const [first, ...split] = await sizes(lab, "=big:");
			expect([first![0], ...split.map(([columns]) => columns)]).toEqual([168, 70, 70]);
		},
		TEST_MS,
	);

	windowsTest(
		"gives three panes their shares, and a room smaller than four panes need the least of each, then all back",
		async () => {
			await using lab = new Lab();
			const three = await laidOut(
				lab,
				"three",
				3,
				([a, b, c]) => `120x40,0,0{60x40,0,0,${a},30x40,61,0,${b},28x40,92,0,${c}}`,
			);
			const four = await laidOut(
				lab,
				"four",
				4,
				([a, b, c, d]) => `120x40,0,0[120x30,0,0,${a},120x3,0,31,${b},120x2,0,35,${c},120x2,0,38,${d}]`,
			);
			await using pty = new Pty(134, 30);
			await using home = new Home(lab, pty);
			await home.select("three");
			await home.open();
			await until(async () => (await windowState(lab, "=three:")) === "97x30 marked manual", "Home's size");
			expect(await sizes(lab, "=three:")).toEqual(shares(three, 97, 30));
			await home.back();
			await home.select("four");
			await until(async () => (await layoutOf(lab, "=three:")) === three, "the three panes as they were");
			// Six rows of room; four panes one above another need seven.
			await home.resize(134, 6);
			await home.open();
			await until(async () => (await windowState(lab, "=four:")) === "97x7 marked manual", "the least size");
			// Rows enough to see the sidebar's selected row again.
			await home.resize(134, 30);
			await home.quit();
			expect(await windowState(lab, "=four:")).toBe("120x40 unmarked own");
			expect(await layoutOf(lab, "=four:")).toBe(four);
			expect(await windowState(lab, "=three:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);

	keysTest(
		"keeps a zoom as it gives the layout back, and gives none back to panes that are not the same any more",
		async () => {
			await using lab = new Lab();
			const zoomed = await laidOut(lab, "zoomed", 2, ([a, b]) => `120x40,0,0{80x40,0,0,${a},39x40,81,0,${b}}`);
			const swapped = await laidOut(lab, "swapped", 2, ([a, b]) => `120x40,0,0{80x40,0,0,${a},39x40,81,0,${b}}`);
			const isZoomed = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=zoomed:", "#{window_zoomed_flag}"])).trim() === "1";
			await using pty = new Pty(134, 30);
			await using home = new Home(lab, pty);
			await home.select("zoomed");
			await home.open();
			await until(async () => (await windowState(lab, "=zoomed:")) === "97x30 marked manual", "Home's size");
			pty.type(`${PREFIX}z`);
			await until(isZoomed, "the zoom");
			await home.back();
			await home.select("swapped");
			await home.open();
			await until(async () => (await windowState(lab, "=swapped:")) === "97x30 marked manual", "Home's size");
			// The user swaps the panes while Home has the window: the layout it saved is of panes in another order.
			await lab.tmux(["swap-pane", "-d", "-s", "=swapped:.0", "-t", "=swapped:.1"]);
			await home.quit();
			expect(await layoutOf(lab, "=zoomed:")).toBe(zoomed);
			expect(await isZoomed()).toBe(true);
			expect(await windowState(lab, "=swapped:")).toBe("120x40 unmarked own");
			const [a, b] = panePlaces(swapped).map(place => place.id);
			const now = await layoutOf(lab, "=swapped:");
			expect(panePlaces(now).map(place => place.id)).toEqual([b, a]);
			// Given back blindly, the saved cells would take the panes in their new order: 80 columns for the other one.
			expect(now).not.toBe(withPanes(swapped, [b!, a!]));
		},
		TEST_MS,
	);

	windowsTest(
		"gives the owner's split windows, 82|156 and 32 over 32 at 239x65, their shares on a smaller screen, and back as they were",
		async () => {
			await using lab = new Lab();
			const big: [number, number] = [239, 65];
			const beside = await laidOut(lab, "beside", 2, ([a, b]) => `239x65,0,0{82x65,0,0,${a},156x65,83,0,${b}}`, big);
			const above = await laidOut(lab, "above", 2, ([a, b]) => `239x65,0,0[239x32,0,0,${a},239x32,0,33,${b}]`, big);
			// A laptop's terminal over SSH: 123 columns beside the sidebar.
			await using pty = new Pty(160, 45);
			await using home = new Home(lab, pty);
			await home.select("beside");
			await home.open();
			await until(async () => (await windowState(lab, "=beside:")) === "123x45 marked manual", "Home's size");
			expect(await sizes(lab, "=beside:")).toEqual(shares(beside, 123, 45));
			await home.back();
			await home.select("above");
			await home.open();
			await until(async () => (await windowState(lab, "=above:")) === "123x45 marked manual", "Home's size");
			expect(await sizes(lab, "=above:")).toEqual(shares(above, 123, 45));
			await home.quit();
			expect(await windowState(lab, "=beside:")).toBe("239x65 unmarked own");
			expect(await layoutOf(lab, "=beside:")).toBe(beside);
			expect(await windowState(lab, "=above:")).toBe("239x65 unmarked own");
			expect(await layoutOf(lab, "=above:")).toBe(above);
		},
		TEST_MS,
	);

	keysTest(
		"runs a key as written for the pane in view, goes where tmux has the keys after it, and leaves the owner's client where it was",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(
				lab.path("tmux.conf"),
				'bind-key y new-window -n made "printf NEWWIN; exec cat"\nbind-key K kill-window -t :=0\n',
			);
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"first",
				"-x",
				"100",
				"-y",
				"30",
				"--",
				"sh",
				"-c",
				"printf AAAA; exec cat",
			]);
			await lab.tmux([
				"new-window",
				"-d",
				"-t",
				"=work:",
				"-n",
				"second",
				"--",
				"sh",
				"-c",
				"printf BBBB; exec cat",
			]);
			await using user = new Pty(100, 31);
			const client = lab.attach(user, "work");
			await until(() => user.sees("AAAA"), "the owner's client on the first window");
			const current = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=work:", "#{window_index}"])).trim();
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.select("second");
			await home.open();
			await until(() => pty.sees("BBBB"), "the second window in Home");
			// A new window of the user's key: Home goes into it; the owner's client draws nothing of it, nor of the second.
			pty.type(`${PREFIX}y`);
			await until(() => pty.sees("NEWWIN"), "Home in the new window");
			pty.type("typed-there\r");
			await until(
				() => showing(lab, "=work:2", "typed-there").catch(() => false),
				"what is typed after it, in the new window",
			);
			expect(await current()).toBe("0");
			expect(user.written).not.toContain("BBBB");
			expect(user.written).not.toContain("NEWWIN");
			// A key that ends the window the session had current: there is nothing to put back, and Home goes on.
			pty.type(`${PREFIX}K`);
			await until(
				async () => !(await lab.tmux(["list-windows", "-t", "=work", "-F", "#{window_index}"])).includes("0"),
				"the first window gone",
			);
			pty.type("still-here\r");
			await until(() => showing(lab, "=work:2", "still-here"), "typing in the new window still");
			client.kill();
			await client.exited;
		},
		TEST_MS,
	);

	keysTest(
		"sends what is typed right after a split into the pane the split made, and closes only the pane asked about in a zoomed window",
		async () => {
			await using lab = new Lab();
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
				"sh",
				"-c",
				"printf 'first\\n'; exec cat",
			]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("splits");
			await home.open();
			pty.type(`${PREFIX}%after-split\r`);
			await until(
				() => showing(lab, "=work:.1", "after-split").catch(() => false),
				"what was typed, in the new pane",
			);
			expect(await showing(lab, "=work:.0", "after-split")).toBe(false);
			// Zoomed, the user's key to close a pane asks for that pane alone, and the window goes on.
			pty.type(`${PREFIX}z`);
			await until(() => !pty.sees("first"), "the new pane alone");
			pty.type(`${PREFIX}x`);
			await until(() => pty.sees("Close this pane"), "the question");
			await Bun.sleep(400);
			pty.type("y");
			await until(
				async () => (await lab.tmux(["list-panes", "-t", "=work:"])).trim().split("\n").length === 1,
				"one pane",
			);
			await until(() => pty.sees("first"), "the first pane in Home");
			expect(home.inSidebar()).toBe(false);
		},
		TEST_MS,
	);

	keysTest(
		"lets go of tmux's zoom as the second z asks, after a split of a window of one pane",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "one", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("one");
			await home.open();
			pty.type(`${PREFIX}%`);
			await until(
				async () => (await lab.tmux(["list-panes", "-t", "=work:"])).trim().split("\n").length === 2,
				"two panes",
			);
			const zoomed = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=work:", "#{window_zoomed_flag}"])).trim();
			pty.type(`${PREFIX}z`);
			await until(async () => (await zoomed()) === "1", "zoomed");
			pty.type(`${PREFIX}z`);
			await until(async () => (await zoomed()) === "0", "not zoomed again");
		},
		TEST_MS,
	);

	keysTest(
		"reads the user's keys as the prefix comes, and the session's own prefix too",
		async () => {
			await using lab = new Lab();
			const program = (name: string) => ["-n", name, "--", "sh", "-c", `printf 'in ${name}'; exec cat`];
			await lab.tmux(["new-session", "-d", "-s", "work", "-x", "120", "-y", "40", ...program("first")]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", ...program("second")]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("first");
			await home.open();
			await until(() => pty.sees("in first"), "the first window");
			pty.type(`${PREFIX}n`);
			await until(() => pty.sees("in second"), "the second window");
			// Bound while Home is open, in the session's prefix.
			await lab.tmux(["bind-key", "Y", "split-window", "-h"]);
			await lab.tmux(["set-option", "-t", "work", "prefix", "C-a"]);
			// tmux tells of a changed option within a second.
			await Bun.sleep(1500);
			pty.type("\x01Y");
			await until(
				async () => (await lab.tmux(["list-panes", "-t", "=work:second"])).trim().split("\n").length === 2,
				"the split of the new key",
			);
		},
		TEST_MS,
	);

	keysTest(
		"passes on what a pane in view copies, and nothing of one tmux's zoom hides",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "set -g set-clipboard on\n");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "copies", "-x", "120", "-y", "40", "--", "sh"]);
			await lab.tmux(["split-window", "-d", "-h", "-t", "=work:", "--", "sh"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("copies");
			await home.open();
			const copy = (pane: string, text: string) =>
				lab.tmux([
					"send-keys",
					"-t",
					`=work:.${pane}`,
					`printf '\\033]52;c;%s\\007' $(printf ${text} | base64)`,
					"Enter",
				]);
			await copy("1", "seen");
			await until(() => pty.copies.includes("seen"), "the copy of a pane in view");
			pty.type(`${PREFIX}z`);
			await until(
				async () =>
					(await lab.tmux(["display-message", "-p", "-t", "=work:", "#{window_zoomed_flag}"])).trim() === "1",
				"the zoom",
			);
			await copy("1", "hidden");
			await copy("0", "shown");
			await until(() => pty.copies.includes("shown"), "the copy of the zoomed pane");
			expect(pty.copies).not.toContain("hidden");
		},
		TEST_MS,
	);

	windowsTest(
		"shows the part of a window wider than Home where the active pane's cursor is",
		async () => {
			await using lab = new Lab();
			// A size the user gave it, wider than Home: the right pane begins past all Home has room for.
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "wide", "-x", "400", "-y", "30", "--", "cat"]);
			await lab.tmux(["set-option", "-w", "-t", "=work:", "window-size", "manual"]);
			await lab.tmux(["split-window", "-h", "-t", "=work:", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("wide");
			await home.open();
			pty.type("right-pane-text");
			await until(() => pty.sees("right-pane-text"), "the active pane's text in view");
			expect(await windowState(lab, "=work:")).toBe("400x30 unmarked manual");
		},
		TEST_MS,
	);

	keysTest(
		"takes back no window another Home holds by a key of the user's; only going in again takes it",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "shared", "-x", "120", "-y", "40", "--", "sh"]);
			await using firstPty = new Pty(150, 35);
			await using first = new Home(lab, firstPty);
			await using secondPty = new Pty(140, 30);
			await using second = new Home(lab, secondPty);
			await first.listing("shared");
			await second.listing("shared");
			await first.open();
			await until(async () => (await windowState(lab, "=work:")) === "113x35 marked manual", "the first's size");
			await second.open();
			await until(async () => (await windowState(lab, "=work:")) === "103x30 marked manual", "the second's size");
			firstPty.type(`${PREFIX}%`);
			await until(
				async () => (await lab.tmux(["list-panes", "-t", "=work:"])).trim().split("\n").length === 2,
				"the split",
			);
			await Bun.sleep(300);
			expect(await windowState(lab, "=work:")).toBe("103x30 marked manual");
		},
		TEST_MS,
	);

	keysTest(
		"closes no pane asked about once another program took it over, says why, and stays in the window",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "respawned", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("respawned");
			await home.open();
			pty.type(`${PREFIX}x`);
			await until(() => pty.sees("Close this pane"), "the question");
			const program = ["sh", "-c", "sleep 2; printf respawned; exec cat"];
			await lab.tmux(["respawn-pane", "-k", "-t", "=work:.0", "--", ...program]);
			// Answered once tmux told Home of the new program, within a second.
			await Bun.sleep(1500);
			pty.type("y");
			await Bun.sleep(800);
			expect((await lab.tmux(["list-panes", "-t", "=work:"])).trim().split("\n")).toHaveLength(2);
			await until(() => pty.sees("so it stays"), "why the pane stays");
			expect(home.inSidebar()).toBe(false);
			// Once Home shows what runs there now, the user's keys act for it. tmux tells of another process in a pane
			// within a second; till then Home shows what it writes as the old one's, and takes no keys for it.
			await until(() => pty.sees("respawned"), "the pane's new program in Home");
			pty.type("typed-there\r");
			await until(() => showing(lab, "=work:.0", "typed-there"), "typing in the pane's new program");
		},
		TEST_MS,
	);

	keysTest(
		"runs a new window in the session Home lists the window in, not the one tmux would find for it",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "alpha", "-n", "linked", "-x", "120", "-y", "40", "--", "cat"]);
			// The window is in another session too, the one tmux would find for it, used last; Home lists it in the first.
			await lab.tmux(["new-session", "-d", "-s", "zulu", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["link-window", "-s", "=alpha:linked", "-t", "=zulu:"]);
			await lab.tmux(["select-window", "-t", "=zulu:linked"]);
			const windows = async (session: string) =>
				(await lab.tmux(["list-windows", "-t", `=${session}`, "-F", "#{window_id}"])).trim().split("\n").length;
			const [inAlpha, inZulu] = [await windows("alpha"), await windows("zulu")];
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("linked");
			await home.open();
			pty.type(`${PREFIX}c`);
			await until(
				async () => (await windows("alpha")) === inAlpha + 1,
				"a new window in the session it was listed in",
			);
			expect(await windows("zulu")).toBe(inZulu);
		},
		TEST_MS,
	);

	it(
		"takes away layouts an older Home left beside no mark of its own",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "left", "-x", "120", "-y", "40", "--", "cat"]);
			// Of a Home whose process ended.
			const ended = Bun.spawn(["true"]);
			await ended.exited;
			await lab.tmux(["set-option", "-w", "-t", "=work:", "@omoi-layout", `${ended.pid}.1 - c0de,120x40,0,0,0`]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("left");
			await until(
				async () => (await lab.tmux(["show-options", "-wqv", "-t", "=work:", "@omoi-layout"])).trim() === "",
				"the layouts left behind gone",
			);
		},
		TEST_MS,
	);

	keysTest(
		"runs `kill-pane -a` as tmux does, keeping the pane in view, and asks nothing",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key K kill-pane -a\n");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "keys", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-h", "-t", "=work:", "--", "cat"]);
			const panes = async () =>
				(await lab.tmux(["list-panes", "-t", "=work:", "-F", "#{pane_id}#{?pane_active, active,}"]))
					.trim()
					.split("\n");
			const kept = (await panes()).find(pane => pane.endsWith(" active"))!.split(" ")[0]!;
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("keys");
			await home.open();
			pty.type(`${PREFIX}K`);
			await until(async () => (await panes()).length === 1, "the other panes closed");
			expect(await panes()).toEqual([`${kept} active`]);
			expect(pty.sees("Close this pane")).toBe(false);
			pty.type("still-typed\r");
			await until(() => showing(lab, kept, "still-typed"), "typing in the pane kept");
		},
		TEST_MS,
	);

	keysTest(
		"runs each command of a list written with `\\;`, and types after it where the last one left the keys",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), "bind-key L split-window \\; split-window -h\n");
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "keys", "-x", "120", "-y", "40", "--", "cat"]);
			const panes = async () =>
				(await lab.tmux(["list-panes", "-t", "=work:", "-F", "#{pane_id}#{?pane_active, active,}"]))
					.trim()
					.split("\n");
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("keys");
			await home.open();
			pty.type(`${PREFIX}L`);
			pty.type("in-the-last\r");
			await until(async () => (await panes()).length === 3, "both splits of the list");
			const last = (await panes()).find(pane => pane.endsWith(" active"))!.split(" ")[0]!;
			await until(() => showing(lab, last, "in-the-last"), "what was typed, in the pane the list made last");
		},
		TEST_MS,
	);

	windowsTest(
		"sends a click to no program that took the pane over after the frame clicked on, and to the new one once shown",
		async () => {
			await using lab = new Lab();
			const program = (word: string) => ["sh", "-c", `printf '\\033[?1000h\\033[?1006h${word}'; exec cat -v`];
			await lab.tmux([
				"new-session",
				"-d",
				"-s",
				"work",
				"-n",
				"clicks",
				"-x",
				"120",
				"-y",
				"40",
				"--",
				...program("before"),
			]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("clicks");
			await home.open();
			await until(() => pty.sees("before"), "the first program");
			const reported = async () => (await lab.tmux(["capture-pane", "-p", "-t", "=work:"])).includes("^[[<");
			// Home is held up while another program takes the pane over, and tmux tells of it; the user clicks on what
			// they see, the old program.
			home.child.kill("SIGSTOP");
			await lab.tmux(["respawn-pane", "-k", "-t", "=work:", "--", ...program("")]);
			await Bun.sleep(1500);
			pty.type(click(80, 10));
			home.child.kill("SIGCONT");
			await until(() => !pty.sees("before"), "the new program in Home");
			await Bun.sleep(500);
			expect(await reported()).toBe(false);
			pty.type(click(80, 10));
			await until(reported, "the click on the new program, in it");
		},
		TEST_MS,
	);

	windowsTest(
		"reads the list of windows no more than it would when a pane closes as Home starts to show its window",
		async () => {
			await using lab = new Lab();
			const real = Bun.which("tmux")!;
			const bin = lab.path("bin");
			const calls = lab.path("calls");
			const closed = lab.path("closed");
			fs.mkdirSync(bin);
			// Home's first client in control mode starts once the second pane is gone: the list Home read had it.
			fs.writeFileSync(
				path.join(bin, "tmux"),
				`#!/bin/sh\necho "$*" >> '${calls}'\ncase " $* " in *" -C "*) if [ ! -e '${closed}' ]; then : > '${closed}'; '${real}' -L default kill-pane -t %1; fi ;; esac\nexec '${real}' "$@"\n`,
				{ mode: 0o755 },
			);
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "closing", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", "cat"]);
			const reads = () =>
				fs.existsSync(calls)
					? fs
							.readFileSync(calls, "utf8")
							.split("\n")
							.filter(line => line.includes("list-panes -a")).length
					: 0;
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty, undefined, { PATH: `${bin}:${lab.env.PATH}` });
			await home.listing("closing");
			await home.open();
			await until(() => fs.existsSync(closed), "the pane closed as Home attached");
			await Bun.sleep(1000);
			const before = reads();
			await Bun.sleep(3000);
			// Once a second, and for what changed.
			expect(reads() - before).toBeLessThanOrEqual(6);
		},
		TEST_MS,
	);

	windowsTest(
		"keeps one client of tmux for a window of four panes",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "four", "-x", "120", "-y", "40", "--", "cat"]);
			for (let at = 1; at < 4; at++) await lab.tmux(["split-window", "-d", "-h", "-t", "=work:", "--", "cat"]);
			await lab.tmux(["select-layout", "-t", "=work:", "tiled"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("four");
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "Home's size");
			const controls = (await lab.tmux(["list-clients", "-F", "#{client_control_mode}"])).trim().split("\n");
			expect(controls.filter(mode => mode === "1")).toHaveLength(1);
		},
		TEST_MS,
	);

	windowsTest(
		"resizes a pane once a frame as its edge is dragged",
		async () => {
			await using lab = new Lab();
			const resized = lab.path("resized");
			fs.writeFileSync(lab.path("tmux.conf"), `set-hook -g after-resize-pane "run-shell 'echo x >> ${resized}'"\n`);
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "edges", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-h", "-t", "=work:", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("edges");
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "123x40 marked manual", "Home's size");
			const [first] = await sizes(lab, "=work:");
			// The window begins after the sidebar's 37 columns; its edge is right of the first pane.
			const edge = 38 + first![0]!;
			// A press is on what the user sees: the edge has to stand there first.
			await until(() => pty.rows()[4]?.[edge - 1] === "│", "the edge in Home's frame");
			let moves = press(edge, 5);
			for (let at = 1; at <= 20; at++) moves += drag(edge - at, 5);
			pty.type(moves + release(edge - 20, 5));
			await until(
				async () => (await sizes(lab, "=work:"))[0]![0] === first![0]! - 20,
				"the pane as wide as dragged",
			);
			await Bun.sleep(300);
			expect(fs.readFileSync(resized, "utf8").split("\n").filter(Boolean).length).toBeLessThanOrEqual(5);
		},
		TEST_MS,
	);

	windowsTest(
		"shows a pane again that went to another window and came back with its program",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "moves", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", "sh", "-c", "printf back-again; exec cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("moves");
			await home.open();
			await until(() => pty.sees("back-again"), "the second pane");
			await lab.tmux(["break-pane", "-d", "-s", "=work:moves.1"]);
			await until(() => !pty.sees("back-again"), "the pane gone from the window");
			await lab.tmux(["join-pane", "-d", "-s", "=work:1.0", "-t", "=work:moves.0"]);
			await until(() => pty.sees("back-again"), "the pane back in the window");
		},
		TEST_MS,
	);

	windowsTest(
		"waits for a key's command that takes long, as tmux does, and types after it where tmux has the keys",
		async () => {
			await using lab = new Lab();
			fs.writeFileSync(lab.path("tmux.conf"), 'bind-key R run-shell "sleep 6"\n');
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "slow", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("slow");
			await home.open();
			pty.type(`${PREFIX}R`);
			pty.type("after-wait\r");
			await until(() => showing(lab, "=work:", "after-wait"), "what was typed after it", 15_000);
			expect(home.inSidebar()).toBe(false);
			expect(home.child.exitCode).toBeNull();
		},
		TEST_MS,
	);

	keysTest(
		"follows a pane the user's key breaks out into a window of its own",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "breaks", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-t", "=work:", "--", "sh", "-c", "printf broken-out; exec cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("breaks");
			await home.open();
			pty.type(`${PREFIX}!`);
			await until(
				async () =>
					(await lab.tmux(["list-windows", "-t", "=work", "-F", "#{window_id}"])).trim().split("\n").length === 2,
				"the pane in a window of its own",
			);
			pty.type("typed-in-new\r");
			await until(() => showing(lab, "=work:1", "typed-in-new"), "typing in the new window");
			expect(pty.sees("broken-out")).toBe(true);
		},
		TEST_MS,
	);

	keysTest(
		"is back in the window after any answer to a question asked there; in the sidebar once the window is gone, and no stray key acts there",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "asks", "-x", "120", "-y", "40", "--", "cat"]);
			await lab.tmux(["split-window", "-d", "-t", "=work:", "--", "cat"]);
			await lab.tmux(["new-window", "-d", "-t", "=work:", "-n", "other", "--", "cat"]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("asks");
			await home.open();
			const ask = async (key: string, question: string) => {
				pty.type(`${PREFIX}${key}`);
				await until(() => pty.sees(question), "the question");
				// Read, all of it.
				await Bun.sleep(400);
			};
			await ask("x", "Close this pane");
			pty.type("n");
			await until(() => !pty.sees("Close this pane"), "the question answered");
			expect(home.inSidebar()).toBe(false);
			pty.type("answered-no\r");
			await until(() => showing(lab, "=work:asks.0", "answered-no"), "typing in the pane again");
			await ask("x", "Close this pane");
			pty.type("\x1b");
			await until(() => !pty.sees("Close this pane"), "the question put away");
			expect(home.inSidebar()).toBe(false);
			await ask("&", "Close the window");
			pty.type("y");
			pty.type("q");
			await until(() => home.inSidebar(), "the sidebar, the window gone");
			await Bun.sleep(800);
			expect(home.child.exitCode).toBeNull();
		},
		TEST_MS,
	);

	keysTest(
		"looks through the session's windows itself: next round, by number, and the last one gone into in that session alone",
		async () => {
			await using lab = new Lab();
			const window = (session: string, name: string) => [
				"-n",
				name,
				"--",
				"sh",
				"-c",
				`printf 'in ${name}'; exec cat`,
			];
			await lab.tmux(["new-session", "-d", "-s", "alpha", "-x", "120", "-y", "40", ...window("alpha", "first")]);
			await lab.tmux(["new-window", "-d", "-t", "=alpha:", ...window("alpha", "second")]);
			await lab.tmux(["new-window", "-d", "-t", "=alpha:", ...window("alpha", "third")]);
			await lab.tmux(["new-session", "-d", "-s", "zulu", "-x", "120", "-y", "40", ...window("zulu", "elsewhere")]);
			const current = async () =>
				(await lab.tmux(["display-message", "-p", "-t", "=alpha:", "#{window_name}"])).trim();
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.select("first");
			await home.open();
			await home.back();
			// Looked at in another session, after: not gone into.
			await home.select("elsewhere");
			await until(() => pty.sees("in elsewhere"), "the other session's window beside the sidebar");
			await home.select("third");
			await home.open();
			await until(() => pty.sees("in third"), "the third window");
			pty.type(`${PREFIX}l`);
			await until(() => pty.sees("in first"), "the last window gone into in this session");
			pty.type(`${PREFIX}2`);
			await until(() => pty.sees("in third"), "window 2");
			pty.type(`${PREFIX}n`);
			await until(() => pty.sees("in first"), "the first window, round");
			// None of it changed the session's own windows.
			expect(await current()).toBe("first");
			pty.type(`${PREFIX}[`);
			await until(() => pty.sees("the mouse wheel"), "what copy mode is in Home");
		},
		TEST_MS,
	);
});
