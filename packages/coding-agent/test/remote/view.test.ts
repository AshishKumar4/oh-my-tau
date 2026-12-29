/**
 * A view of a pane over the wire, beyond its cells: the window's size goes to the latest view that takes the room,
 * also between two services, and comes back as it was; what is typed, clicked and copied, the title, and how a view
 * ends.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { ScreenClient } from "./screen-client";
import { CLI, Home, Wire } from "./wire";

/** A shell in a window of 100 x 30 on the home's server, as the client names its pane. */
async function shell(home: Home, command: readonly string[] = ["sh", "-i"]) {
	const shown = await home.tmux([
		"new-session",
		"-d",
		"-x",
		"100",
		"-y",
		"30",
		"-P",
		"-F",
		"#{pid} #{window_id} #{pane_id} #{pane_pid}",
		"--",
		...command,
	]);
	const [server, window, pane, pid] = shown.trim().split(" ");
	return { id: `default.${server}${window}${pane}`, pid: Number(pid), pane: pane!, window: window! };
}

async function windowSize(home: Home, window: string): Promise<string> {
	return (await home.tmux(["display-message", "-p", "-t", window, "#{window_width}x#{window_height}"])).trim();
}

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what}`);
		await Bun.sleep(25);
	}
}

describe("a view of a pane over the wire", () => {
	it("gives the window to the latest view that takes the room, and back as it was", async () => {
		await using home = new Home();
		const pane = await shell(home);
		await using first = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		await using second = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const a = new ScreenClient(first, "a");
		const b = new ScreenClient(second, "b");

		a.open(pane, 80, 20);
		await a.until(() => a.steps.some(step => step.sizes === true));
		await until(async () => (await windowSize(home, pane.window)) === "80x20", "the size of the first");
		expect([a.columns, a.rows]).toEqual([80, 20]);

		// Another service, as a Mac open elsewhere: the latest has the window, the first goes on looking.
		b.open(pane, 90, 25);
		await b.until(() => b.steps.some(step => step.sizes === true));
		await a.until(() => a.steps.some(step => step.sizes === false));
		await until(async () => (await windowSize(home, pane.window)) === "90x25", "the size of the second");
		await a.until(() => a.columns === 90 && a.rows === 25);

		// Taken back.
		first.send({ v: "a", sizes: true });
		await b.until(() => b.steps.filter(step => step.sizes === false).length === 1);
		await until(async () => (await windowSize(home, pane.window)) === "80x20", "the size taken back");

		// The one that sized last gives it back as it was before any of them, as its service ends.
		first.child.stdin.end();
		expect(await first.child.exited).toBe(0);
		expect(await windowSize(home, pane.window)).toBe("100x30");
		// The other takes it again, and its connection ends by a hangup: the size goes back all the same.
		second.send({ v: "b", sizes: true });
		await until(async () => (await windowSize(home, pane.window)) === "90x25", "the size taken again");
		second.child.kill("SIGHUP");
		await second.child.exited;
		expect(await windowSize(home, pane.window)).toBe("100x30");
	}, 60_000);

	it("runs the commands of the user's keys on the pane, with its target put in", async () => {
		await using home = new Home();
		const pane = await shell(home);
		fs.mkdirSync(home.path("sub"));
		await home.tmux(["send-keys", "-t", pane.pane, `cd ${home.path("sub")}`, "Enter"]);
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const named = { id: pane.id, pid: pane.pid };
		const command = (text: string, on = named) => wire.ask("terminal", { do: "command", pane: on, command: text });
		expect((await command("split-window -h")).error).toBe("Open the pane first");
		const client = new ScreenClient(wire, "keys");
		client.open(pane, 100, 30, false);
		await client.until(() => client.rows > 0);
		// Another program in the same pane is not the one the view shows.
		expect((await command("split-window -h", { ...named, pid: named.pid + 1 })).error).toBe("Open the pane first");
		const panes = async () =>
			(await home.tmux(["list-panes", "-t", pane.window, "-F", "#{pane_id} #{pane_current_path}"]))
				.trim()
				.split("\n");

		// As list-keys writes the user's bindings: in the pane's window, from the pane's folder.
		expect(await command('split-window -v -c "#{pane_current_path}"')).toMatchObject({ data: {} });
		expect((await panes()).map(line => line.split(" ")[1])).toEqual([
			fs.realpathSync(home.path("sub")),
			fs.realpathSync(home.path("sub")),
		]);
		expect(await command("next-layout")).toMatchObject({ data: {} });
		expect(await command("new-window")).toMatchObject({ data: {} });
		expect((await home.tmux(["list-windows", "-F", "#{session_name}"])).trim().split("\n")).toHaveLength(2);

		// What it cannot put the pane's target in, and what tmux refuses, needs tmux itself: nothing of it runs.
		expect((await command("split-window ; kill-server")).error).toStartWith("This needs tmux itself");
		expect((await command("if-shell true { kill-server }")).error).toStartWith("This needs tmux itself");
		expect((await command("select-window -t :0")).error).toStartWith("This needs tmux itself");
		expect((await command("kill-server")).error).toStartWith("This needs tmux itself");
		expect(await panes()).toHaveLength(2);
	}, 60_000);

	it("passes on what is typed and clicked, and tells the title, a copy and how it ends", async () => {
		await using home = new Home();
		fs.writeFileSync(home.path(".tmux.conf"), "set -g set-clipboard on\n");
		const pane = await shell(home);
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const client = new ScreenClient(wire, 1);
		client.open(pane, 100, 30, false);
		await client.until(() => client.rows > 0);

		client.send([{ t: "printf '\\033]2;a title\\007\\033]52;c;aGVsbG8=\\007'" }, { k: "Enter" }]);
		await client.until(() => client.modes.title === "a title" && client.clips.includes("hello"));

		// A program that asked for the mouse gets the click as it asked for it.
		client.send([{ t: "printf '\\033[?1000h\\033[?1006h'; cat -v" }, { k: "Enter" }]);
		await client.until(() => client.modes.mouse === "click");
		client.send([{ m: ["press", "left", 4, 2, "C"] }]);
		await client.until(() => client.text().some(row => row.includes("^[[<16;3;5M")));

		// A name that is not one of tmux's keys reaches nothing.
		client.send([{ k: "-X" }, { k: "send-keys" }, { k: "\n" }, { k: "C-c" }]);
		await client.until(() => client.modes.mouse === undefined || client.text().some(row => row.includes("^C")));

		// The program ends, and so does the view.
		client.send([{ t: "exit" }, { k: "Enter" }]);
		await client.until(() => client.ended !== undefined);
		expect(client.ended).toBe("closed");
		expect(client.text().join("\n")).not.toContain("send-keys");

		// What was typed into a view closed before its first picture still reaches its pane, once that showed.
		const other = await shell(home);
		const typed = home.path("typed");
		wire.send({ v: "brief", op: "view", pane: { id: other.id, pid: other.pid }, columns: 100, rows: 30 });
		wire.send({ v: "brief", input: [{ t: `touch ${typed}` }, { k: "Enter" }] });
		wire.send({ v: "brief", close: true });
		await until(() => fs.existsSync(typed), "what was typed before the pane showed");

		// A pane that runs another program than the one listed is not opened.
		const late = new ScreenClient(wire, "late");
		late.open({ id: other.id, pid: other.pid + 1 }, 100, 30);
		await late.until(() => late.ended !== undefined);
		expect(late.ended).toBe("changed");
	}, 60_000);
});
