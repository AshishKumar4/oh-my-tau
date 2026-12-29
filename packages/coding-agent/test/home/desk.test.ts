/**
 * Home as a desktop app (`omp home` on a PTY, against a real tmux): the sidebar beside the window, the keys between
 * them, the window alone, and who sizes a window that several look at.
 */
import { describe, expect, it } from "bun:test";
import { BACK, Home, Lab, Pty, showing, until, windowState } from "./lab";

const TEST_MS = 60_000;
/** The prefix key of tmux, as the lab's server has it. */
const PREFIX = "\x02";

/** Whether the pane shows a line that is `text` and nothing more. */
async function showsLine(lab: Lab, target: string, text: string): Promise<boolean> {
	const lines = (await lab.tmux(["capture-pane", "-p", "-t", target])).split("\n");
	return lines.some(line => line.trimEnd() === text);
}

describe.skipIf(!Bun.which("tmux"))("Home as a desktop app", () => {
	it(
		"keeps the sidebar beside the window, moves between them with ctrl+\\, and shows the window alone after the prefix and z",
		async () => {
			await using lab = new Lab();
			const program = ["sh", "-c", "echo ready; exec cat -v"];
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "desk", "-x", "200", "-y", "50", "--", ...program]);
			await using pty = new Pty(160, 40);
			await using home = new Home(lab, pty);
			await home.listing("desk");
			// Looking shows the window beside the sidebar, as it is: nothing in tmux changes.
			await until(() => pty.rows().some(row => row.slice(36).startsWith("ready")), "the window beside the sidebar");
			expect(await windowState(lab, "=work:")).toBe("200x50 unmarked own");

			// In: the window gets every column the sidebar leaves, and the keys.
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "124x40 marked manual", "the room beside");
			expect(pty.rows().some(row => row.slice(0, 36).includes("omoi"))).toBe(true);
			pty.type("typed\r");
			await until(() => showsLine(lab, "=work:", "typed"), "what was typed");
			await until(() => pty.rows().some(row => row.slice(36).startsWith("typed")), "it beside the sidebar");

			// Out and in with the same key: in the sidebar, keys are Home's, and the window keeps its size.
			await home.back();
			pty.type("zz");
			await Bun.sleep(300);
			expect(await showing(lab, "=work:", "zz")).toBe(false);
			pty.type(BACK);
			await until(() => !home.inSidebar(), "the window again");
			expect(await windowState(lab, "=work:")).toBe("124x40 marked manual");

			// The prefix and z: the window alone, at Home's whole size, and back; neither key reaches the program.
			pty.type(`${PREFIX}z`);
			await until(async () => (await windowState(lab, "=work:")) === "160x40 marked manual", "the window alone");
			await until(() => !pty.sees("omoi"), "the sidebar out of view");
			pty.type("alone\r");
			await until(() => showsLine(lab, "=work:", "alone"), "what was typed alone");
			pty.type(`${PREFIX}z`);
			await until(async () => (await windowState(lab, "=work:")) === "124x40 marked manual", "the sidebar back");
			await until(() => pty.sees("omoi"), "the sidebar in view");

			// The prefix twice sends it once; with another key, both go.
			pty.type(`${PREFIX}${PREFIX}x\r${PREFIX}y\r`);
			await until(() => showsLine(lab, "=work:", "^By"), "the prefix with another key");
			expect(await showsLine(lab, "=work:", "^Bx")).toBe(true);
			expect(await showing(lab, "=work:", "^B^B")).toBe(false);

			// Leaving gives the window back as it was.
			await home.quit();
			expect(await windowState(lab, "=work:")).toBe("200x50 unmarked own");
		},
		TEST_MS,
	);

	it.each(["SIGHUP", "SIGTERM"] as const)(
		"gives a window its size back when the terminal goes away or Home is told to end: %s",
		async signal => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "kept", "-x", "120", "-y", "40", "--", "cat"]);
			await using pty = new Pty(150, 35);
			await using home = new Home(lab, pty);
			await home.listing("kept");
			await home.open();
			await until(async () => (await windowState(lab, "=work:")) === "114x35 marked manual", "Home's size");
			home.child.kill(signal);
			await home.child.exited;
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);

	it(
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
			// A slim sidebar of 7 columns in the first, a whole one of 36 in the second.
			await using first = new Pty(100, 30);
			await using firstHome = new Home(lab, first);
			await using second = new Pty(150, 35);
			await using secondHome = new Home(lab, second);
			// The slim sidebar names nothing: the window beside it tells.
			await until(() => first.rows().some(row => row.slice(7).startsWith("shared")), "the first to show it");
			await secondHome.listing("shared");

			await firstHome.open();
			await until(async () => (await windowState(lab, "=work:")) === "93x30 marked manual", "the first's size");
			await secondHome.open();
			await until(async () => (await windowState(lab, "=work:")) === "114x35 marked manual", "the second's size");

			// The first follows its terminal no more: it only looks.
			await firstHome.resize(98, 28);
			await Bun.sleep(400);
			expect(await windowState(lab, "=work:")).toBe("114x35 marked manual");
			// Out and in again, it is the latest.
			await firstHome.back();
			first.type(BACK);
			await until(async () => (await windowState(lab, "=work:")) === "91x28 marked manual", "the first's again");

			// The second leaves without giving back what is not its own; the last does.
			await secondHome.quit();
			await Bun.sleep(300);
			expect(await windowState(lab, "=work:")).toBe("91x28 marked manual");
			await firstHome.quit();
			expect(await windowState(lab, "=work:")).toBe("120x40 unmarked own");
		},
		TEST_MS,
	);
});
