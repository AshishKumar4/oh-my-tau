/**
 * A view of a pane over the wire, beyond its cells: the window's size goes to the latest view that takes the room,
 * also between two services, and comes back as it was; what is typed, clicked and copied, the title, and how a view
 * ends.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { WAITING_INPUT } from "../../src/remote/view";
import { until } from "../home/lab";
import { ScreenClient } from "./screen-client";
import { CLI, Home, Wire } from "./wire";
import { keysTest, windowsTest } from "../home/tmux-at";

/** Where tmux has the keys, as a `command` answers it. */
interface Keys {
	terminal: string;
	pane: { id: string; pid: number };
}

/** The active window of the home's only session and its active pane, as ids of the list. */
async function activeOf(home: Home): Promise<Keys> {
	const [server, window, pane, pid] = (
		await home.tmux(["display-message", "-p", "#{pid} #{window_id} #{pane_id} #{pane_pid}"])
	)
		.trim()
		.split(" ");
	const terminal = `default.${server}${window}`;
	return { terminal, pane: { id: `${terminal}${pane}`, pid: Number(pid) } };
}

describe("a view of a pane over the wire", () => {
	windowsTest(
		"gives the window to the latest view that takes the room, and back as it was",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using first = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			await using second = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const a = new ScreenClient(first, "a");
			const b = new ScreenClient(second, "b");

			a.open(pane, 80, 20);
			await a.until(() => a.steps.some(step => step.sizes === true));
			await until(async () => (await home.windowSize(pane.window)) === "80x20", "the size of the first");
			expect([a.columns, a.rows]).toEqual([80, 20]);

			// Another service, as a Mac open elsewhere: the latest has the window, the first goes on looking.
			b.open(pane, 90, 25);
			await b.until(() => b.steps.some(step => step.sizes === true));
			await a.until(() => a.steps.some(step => step.sizes === false));
			await until(async () => (await home.windowSize(pane.window)) === "90x25", "the size of the second");
			await a.until(() => a.columns === 90 && a.rows === 25);

			// Taken back.
			first.send({ v: "a", sizes: true });
			await b.until(() => b.steps.filter(step => step.sizes === false).length === 1);
			await until(async () => (await home.windowSize(pane.window)) === "80x20", "the size taken back");

			// The one that sized last gives it back as it was before any of them, as its service ends.
			first.child.stdin.end();
			expect(await first.child.exited).toBe(0);
			expect(await home.windowSize(pane.window)).toBe("100x30");
			// The other takes it again, and its connection ends by a hangup: the size goes back all the same.
			second.send({ v: "b", sizes: true });
			await until(async () => (await home.windowSize(pane.window)) === "90x25", "the size taken again");
			second.child.kill("SIGHUP");
			await second.child.exited;
			expect(await home.windowSize(pane.window)).toBe("100x30");
		},
		60_000,
	);

	windowsTest(
		"puts back what a service that was killed left behind, as the next one starts",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			const killed = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(killed, "a");
			view.open(pane, 60, 20);
			await view.until(() => view.steps.some(step => step.sizes === true));
			killed.child.kill("SIGKILL");
			await killed.child.exited;
			expect(await home.windowSize(pane.window)).toBe("60x20");
			// What it loaded to pass on and had not, and what a process that runs has loaded.
			const buffers = async () => (await home.tmux(["list-buffers", "-F", "#{buffer_name}"])).trim().split("\n");
			await home.tmux(["set-buffer", "-b", `omoi-${killed.child.pid}-0badcafe-0`, "half a paste"]);
			await home.tmux(["set-buffer", "-b", `omoi-${process.pid}-0badcafe-0`, "on its way"]);
			// One the user named so, that only looks like those.
			await home.tmux(["set-buffer", "-b", `omoi-${killed.child.pid}-notes`, "the user's"]);

			await using next = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			await next.next(frame => frame.t === "ready");
			await until(async () => (await home.windowSize(pane.window)) === "100x30", "the size given back");
			await until(async () => !(await buffers()).includes(`omoi-${killed.child.pid}-0badcafe-0`), "the buffer gone");
			expect((await buffers()).sort()).toEqual(
				[`omoi-${killed.child.pid}-notes`, `omoi-${process.pid}-0badcafe-0`].sort(),
			);
		},
		60_000,
	);

	windowsTest(
		"refuses a room tmux cannot give, and leaves the window to the view that has it",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const a = new ScreenClient(wire, "a");
			a.open(pane, 80, 20);
			await a.until(() => a.steps.some(step => step.sizes === true));

			const room = "Give the room as 2 to 10000 columns and 1 to 10000 rows";
			for (const [v, columns, rows] of [
				["wide", 20_000, 10],
				["narrow", 1, 10],
				["flat", 10, 0],
			] as const) {
				const refused = new ScreenClient(wire, v);
				refused.open(pane, columns, rows);
				await refused.until(() => refused.ended !== undefined);
				expect(refused.ended).toBe(room);
			}
			expect(a.steps.some(step => step.sizes === false)).toBe(false);
			// A view that grows past it ends, and gives back what it changed.
			const grows = new ScreenClient(wire, "grows");
			grows.open(pane, 70, 15, false);
			await grows.until(() => grows.rows > 0);
			wire.send({ v: "grows", size: [70, 10_001] });
			await grows.until(() => grows.ended !== undefined);
			expect(grows.ended).toBe(room);

			wire.send({ v: "a", close: true });
			await until(async () => (await home.windowSize(pane.window)) === "100x30", "the size given back");
		},
		60_000,
	);

	windowsTest(
		"sizes a split window whole for a view that asks, gives its layout back, and not a window of a size its own",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await home.tmux(["split-window", "-d", "-t", pane.pane]);
			const layout = async () =>
				(await home.tmux(["display-message", "-p", "-t", pane.window, "#{window_layout}"])).trim();
			const before = await layout();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 60, 20);
			await view.until(() => view.steps.length > 0);
			expect(view.steps[0]!.sizes).toBe(true);
			expect(await home.windowSize(pane.window)).toBe("60x20");
			wire.send({ v: "a", close: true });
			await until(async () => (await home.windowSize(pane.window)) === "100x30", "the size given back");
			expect(await layout()).toBe(before);

			// A size the user gave the window stays: a view that asks hears that it does not size it, also asked again.
			await home.tmux(["set-option", "-w", "-t", pane.window, "window-size", "manual"]);
			const refused = new ScreenClient(wire, "b");
			refused.open(pane, 60, 20);
			await refused.until(() => refused.steps.length > 0);
			expect(refused.steps[0]!.sizes).toBe(false);
			wire.send({ v: "b", sizes: true });
			await refused.until(() => refused.steps.filter(step => step.sizes === false).length === 2);
			expect(await home.windowSize(pane.window)).toBe("100x30");
			// One that only looks hears nothing of it.
			const looks = new ScreenClient(wire, "c");
			looks.open(pane, 60, 20, false);
			await looks.until(() => looks.steps.length > 0);
			expect(looks.steps[0]!.sizes).toBeUndefined();
		},
		60_000,
	);

	windowsTest(
		"keeps a client to its limits: views at once, and what waits to be typed",
		async () => {
			await using home = new Home();
			const pane = await home.shell(["sleep", "1000"]);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const views = Array.from({ length: 33 }, (_, at) => new ScreenClient(wire, at));
			for (const view of views) view.open(pane, 60, 20, false);
			const last = views.at(-1)!;
			await last.until(() => last.ended !== undefined);
			expect(last.ended).toBe("At most 32 views are open at once");
			await views[0]!.until(() => views[0]!.rows > 0);
			expect(views.slice(0, 32).every(view => view.ended === undefined)).toBe(true);

			const first = views[0]!;
			first.send([{ p: "x".repeat(WAITING_INPUT + 1) }]);
			await first.until(() => first.ended !== undefined);
			expect(first.ended).toBe(`More was typed than waits at once: ${WAITING_INPUT} bytes`);
		},
		60_000,
	);

	windowsTest(
		"bounds what waits to be typed for all of a client's views together, in bytes",
		async () => {
			await using home = new Home();
			const [one, two] = [await home.shell(["sleep", "1000"]), await home.shell(["sleep", "1000"])];
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			await wire.next(frame => frame.t === "ready");
			const [a, b] = [new ScreenClient(wire, "a"), new ScreenClient(wire, "b")];
			// tmux holds still while both pastes come: neither pane shows, so all of both waits. Three bytes a character.
			const server = Number((await home.tmux(["display-message", "-p", "#{pid}"])).trim());
			process.kill(server, "SIGSTOP");
			try {
				a.open(one, 60, 20, false);
				b.open(two, 60, 20, false);
				a.send([{ p: "日".repeat(WAITING_INPUT / 3 / 2) }]);
				b.send([{ p: "日".repeat(WAITING_INPUT / 3 / 2 + 1) }]);
				// Answered in order: the service has read both.
				await wire.ask("ping");
				expect([a.rows, b.rows]).toEqual([0, 0]);
			} finally {
				process.kill(server, "SIGCONT");
			}
			await b.until(() => b.ended !== undefined);
			expect(b.ended).toBe(`More was typed than waits at once: ${WAITING_INPUT} bytes`);
			await a.until(() => a.rows > 0);
			expect(a.ended).toBeUndefined();
		},
		60_000,
	);

	windowsTest.each([1, 2])(
		"gives a window back whose sizing %d tmux carried out but never answered",
		async loses => {
			await using home = new Home();
			const pane = await home.shell();
			const bin = home.path("bin");
			fs.mkdirSync(bin);
			const fixture = path.join(import.meta.dir, "fixtures", "tmux-loses-reply.ts");
			fs.writeFileSync(path.join(bin, "tmux"), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, {
				mode: 0o755,
			});
			const env = {
				...home.env,
				PATH: `${bin}:${home.env.PATH}`,
				REAL_TMUX: Bun.which("tmux")!,
				LOSES: String(loses),
			};
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], env);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 60, 20);
			if (loses > 1) {
				await view.until(() => view.rows === 20);
				wire.send({ v: "a", size: [70, 25] });
			}
			await view.until(() => view.ended !== undefined);
			await until(async () => (await home.windowSize(pane.window)) === "100x30", "the size given back");
			expect((await home.tmux(["show-options", "-wqv", "-t", pane.window, "@omoi-home"])).trim()).toBe("");
		},
		60_000,
	);

	it("ends a view on a tmux older than 3.3 with what opening it needs, and attaches nothing to the server", async () => {
		await using home = new Home();
		const pane = await home.shell();
		// The tmux of the computer says it is 3.2a; it is the one on the PATH in every other way.
		const bin = home.path("bin");
		fs.mkdirSync(bin);
		const real = Bun.which("tmux")!;
		fs.writeFileSync(
			`${bin}/tmux`,
			`#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux 3.2a"; exit 0; fi\nexec '${real}' "$@"\n`,
			{ mode: 0o755 },
		);
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], {
			...home.env,
			PATH: `${bin}:${home.env.PATH}`,
		});
		const view = new ScreenClient(wire, "older");
		view.open(pane, 100, 30, false);
		await view.until(() => view.ended !== undefined);
		expect(view.ended).toBe("Opening a window needs tmux 3.3 or newer; this computer has tmux 3.2a");
		expect((await home.tmux(["list-clients", "-F", "#{client_control_mode}"])).trim()).toBe("");
	}, 60_000);

	it("answers a command with what the user's keys need on a tmux older than 3.4, and types on", async () => {
		await using home = new Home();
		const pane = await home.shell();
		// The tmux of the computer says it is 3.3a; it is the one on the PATH in every other way.
		const bin = home.path("bin");
		fs.mkdirSync(bin);
		const real = Bun.which("tmux")!;
		fs.writeFileSync(
			`${bin}/tmux`,
			`#!/bin/sh\nif [ "$1" = "-V" ]; then echo "tmux 3.3a"; exit 0; fi\nexec '${real}' "$@"\n`,
			{ mode: 0o755 },
		);
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], {
			...home.env,
			PATH: `${bin}:${home.env.PATH}`,
		});
		const view = new ScreenClient(wire, "older");
		view.open(pane, 100, 30, false);
		await view.until(() => view.rows > 0);
		const named = { id: pane.id, pid: pane.pid };
		const answer = await wire.ask("terminal", { do: "command", pane: named, command: "split-window" });
		expect(answer.error).toBe("Your tmux keys need tmux 3.4 or newer in Home; this PC has tmux 3.3a. Typing works.");
		expect((await home.tmux(["list-panes", "-t", pane.window])).trim().split("\n")).toHaveLength(1);
		view.send([{ t: "echo typed-on" }, { k: "Enter" }], 0);
		await view.until(() => view.text().some(line => line.includes("typed-on")));
	}, 60_000);

	keysTest(
		"runs a command through a view of the pane that is open, beside one that closes",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const [closing, open] = [new ScreenClient(wire, "closing"), new ScreenClient(wire, "open")];
			closing.open(pane, 100, 30, false);
			open.open(pane, 100, 30, false);
			await open.until(() => open.rows > 0);
			await closing.until(() => closing.rows > 0);
			wire.send({ v: "closing", close: true });
			const named = { id: pane.id, pid: pane.pid };
			const answer = await wire.ask("terminal", { do: "command", pane: named, command: "split-window" });
			expect(answer.error).toBeUndefined();
			expect((await home.tmux(["list-panes", "-t", pane.window])).trim().split("\n")).toHaveLength(2);
		},
		60_000,
	);

	keysTest(
		"runs the commands of the user's keys as written for the pane, and leaves the owner's other clients where they were",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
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
			const current = async () => (await home.tmux(["display-message", "-p", "#{window_id}"])).trim();
			const before = await current();

			// As list-keys writes the user's bindings: in the pane's window, from the pane's folder. The answer names where
			// tmux has the keys then: the pane the split made.
			const split = (await command('split-window -v -c "#{pane_current_path}"')).data as Keys;
			expect((await panes()).map(line => line.split(" ")[1])).toEqual([
				fs.realpathSync(home.path("sub")),
				fs.realpathSync(home.path("sub")),
			]);
			expect(split).toEqual(await activeOf(home));
			expect(split.pane.id).not.toBe(pane.id);
			// From the view's pane, which is not the active one: it runs there, the active pane stays as it was, and the keys
			// are there after it, in the window it ran in.
			expect((await command("next-layout")).data).toMatchObject({ pane: split.pane });
			expect(await activeOf(home)).toEqual(split);
			// A new window: the answer names it, and the session's current window, which a client of the owner shows, stays.
			const made = (await command("new-window")).data as Keys;
			expect(made.terminal).not.toBe(split.terminal);
			expect(await current()).toBe(before);
			expect((await command("new-window -d")).data).toMatchObject({ terminal: split.terminal });
			expect((await home.tmux(["list-windows", "-F", "#{session_name}"])).trim().split("\n")).toHaveLength(3);
			// Lists run whole, targets of their own too; what tmux refuses comes in its own words, and nothing of it runs.
			await command("split-window -h \\; select-layout even-vertical");
			expect(await panes()).toHaveLength(3);
			// What changes the session's current window by itself does so for all of the session's clients, as in tmux; the
			// keys stay in the window it ran in.
			expect(
				(await command(`select-window -t ${made.terminal.slice(made.terminal.lastIndexOf("@"))}`)).data,
			).toMatchObject({
				terminal: split.terminal,
			});
			expect(await current()).toBe(made.terminal.slice(made.terminal.lastIndexOf("@")));
			expect((await command("split-window \\; no-such-command")).error).toContain("unknown command");
			expect(await panes()).toHaveLength(3);
		},
		60_000,
	);

	keysTest(
		"answers where tmux has the keys after a command on a pane of the old server too",
		async () => {
			await using home = new Home();
			await home.tmux(["new-session", "-d", "-x", "100", "-y", "30", "--", "sh", "-i"], "omp-remote");
			const [server, window, id, pid] = (
				await home.tmux(["display-message", "-p", "#{pid} #{window_id} #{pane_id} #{pane_pid}"], "omp-remote")
			)
				.trim()
				.split(" ");
			const pane = { id: `omp-remote.${server}${window}${id}`, pid: Number(pid) };
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const client = new ScreenClient(wire, "old");
			client.open(pane, 100, 30, false);
			await client.until(() => client.rows > 0);
			const keys = (await wire.ask("terminal", { do: "command", pane, command: "split-window" })).data as Keys;
			expect(keys.terminal).toBe(`omp-remote.${server}${window}`);
			expect(keys.pane.id).toStartWith(`omp-remote.${server}${window}%`);
			expect(keys.pane.id).not.toBe(pane.id);
		},
		60_000,
	);

	keysTest(
		"passes on what is typed and clicked, and tells the title, a copy and how it ends",
		async () => {
			await using home = new Home();
			fs.writeFileSync(home.path(".tmux.conf"), "set -g set-clipboard on\n");
			const pane = await home.shell();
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
			const other = await home.shell();
			const typed = home.path("typed");
			wire.send({ v: "brief", op: "view", pane: { id: other.id, pid: other.pid }, columns: 100, rows: 30 });
			wire.send({ v: "brief", input: [{ t: `touch ${typed}` }, { k: "Enter" }] });
			wire.send({ v: "brief", close: true });
			await until(() => fs.existsSync(typed), "what was typed before the pane showed");

			// A pane that runs another program than the one listed is not opened; a command sent at once does not run.
			const late = new ScreenClient(wire, "late");
			const changed = { id: other.id, pid: other.pid + 1 };
			late.open(changed, 100, 30);
			const command = await wire.ask("terminal", { do: "command", pane: changed, command: "split-window" });
			expect(command.error).toBe("This window has closed or changed since Home showed it");
			await late.until(() => late.ended !== undefined);
			expect(late.ended).toBe("changed");
		},
		60_000,
	);
});
