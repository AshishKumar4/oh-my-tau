/**
 * Terminals over the wire: the list once, then what differs as tmux reports it, also of what the user does in tmux
 * itself; starting, renaming and closing; and the user's own prefix and key table.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { type TerminalsWorkspace, Terminals } from "../../src/remote/terminals";
import { until } from "../home/lab";
import { ScreenClient } from "./screen-client";
import { CLI, type Frame, Home, Wire } from "./wire";

interface Pane {
	id: string;
	pid: number;
	tty: string;
	active: boolean;
}

interface Terminal {
	id: string;
	server: string;
	group: string;
	index: number;
	name?: string;
	command?: string;
	cwd: string;
	layout: string;
	activeAt: number;
	panes: Pane[];
}

/** The next `terminals` frame that tells of `id`, changed or gone. */
function about(id: string) {
	return (frame: Frame) =>
		frame.t === "terminals" &&
		((frame.changed as Terminal[] | undefined)?.some(terminal => terminal.id === id) ||
			(frame.gone as string[] | undefined)?.includes(id)) === true;
}

const changedOf = (frame: Frame, id: string) => (frame.changed as Terminal[]).find(terminal => terminal.id === id)!;

describe("terminals over the wire", () => {
	it("lists them, tells what differs, and starts, renames and closes them", async () => {
		await using home = new Home();
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		await wire.next(frame => frame.t === "ready");
		// No tmux server runs yet.
		expect((await wire.ask("terminals")).data).toEqual([]);

		// One the user starts in tmux itself: the server comes, and with it the terminal.
		await home.tmux(["new-session", "-d", "-s", "work", "-x", "100", "-y", "30", "-c", home.path(".")]);
		const came = await wire.next(frame => frame.t === "terminals");
		const [theirs] = came.changed as Terminal[];
		expect(theirs).toMatchObject({ group: "work", index: 0, cwd: fs.realpathSync(home.path(".")) });
		expect(theirs!.layout).toMatch(/^[0-9a-f]{4},100x30,0,0,\d+$/);
		expect(theirs!.panes).toEqual([
			{
				id: expect.stringMatching(/%\d+$/),
				pid: expect.any(Number),
				tty: expect.stringMatching(/^\/dev\//),
				active: true,
			},
		]);

		// One the client starts: what differs comes before the answer.
		const folder = home.path("project");
		fs.mkdirSync(folder);
		const started = (await wire.ask("terminal", { do: "start", cwd: folder })).data as { terminal: Terminal };
		expect(started.terminal).toMatchObject({
			server: theirs!.server,
			cwd: fs.realpathSync(folder),
			group: expect.stringMatching(/^omoi-project-/),
		});

		// The user splits a window in tmux: its panes and layout differ.
		const target = theirs!.panes[0]!.id.slice(theirs!.panes[0]!.id.indexOf("%"));
		await home.tmux(["split-window", "-h", "-t", target]);
		const split = changedOf(await wire.next(about(theirs!.id)), theirs!.id);
		expect(split.panes).toHaveLength(2);
		expect(split.layout).toMatch(/^[0-9a-f]{4},100x30,0,0\{/);

		const renamed = wire.ask("terminal", { do: "rename", terminal: theirs!.id, name: "logs" });
		expect(changedOf(await wire.next(about(theirs!.id)), theirs!.id).name).toBe("logs");
		expect((await renamed).data).toEqual({});
		// An empty name gives it back to tmux, which names it after what runs in it: no name of its own.
		const unnamed = wire.ask("terminal", { do: "rename", terminal: theirs!.id, name: "" });
		expect(changedOf(await wire.next(about(theirs!.id)), theirs!.id).name ?? null).toBeNull();
		expect((await unnamed).data).toEqual({});

		// Closing names the panes the client saw, with their processes: one more came meanwhile, and nothing is closed.
		const seen = split.panes.map(({ id, pid }) => ({ id, pid }));
		expect(
			(await wire.ask("terminal", { do: "close", terminal: theirs!.id, panes: seen.map(pane => pane.id) })).error,
		).toBe("Name the panes the terminal has, each with its pid");
		await home.tmux(["split-window", "-v", "-t", target]);
		await wire.next(about(theirs!.id));
		expect((await wire.ask("terminal", { do: "close", terminal: theirs!.id, panes: seen })).error).toBe(
			"This window has closed or changed since Home showed it",
		);
		const listed = (await wire.ask("terminals")).data as Terminal[];
		const all = listed.find(terminal => terminal.id === theirs!.id)!.panes;
		// All but one, as the client saw them: with one more that came meanwhile, or another in its place, none is closed.
		const others = { do: "closeOthers", terminal: theirs!.id, keep: all[0]!.id };
		expect((await wire.ask("terminal", { ...others, panes: seen })).error).toBe(
			"This window has closed or changed since Home showed it",
		);
		expect((await home.tmux(["list-panes", "-t", "work"])).trim().split("\n")).toHaveLength(all.length);
		expect(await wire.ask("terminal", { ...others, panes: all })).toMatchObject({ data: {} });
		expect((await home.tmux(["list-panes", "-t", "work", "-F", "#{pane_pid}"])).trim()).toBe(String(all[0]!.pid));
		all.splice(1);
		expect(await wire.ask("terminal", { do: "close", terminal: theirs!.id, panes: all })).toMatchObject({ data: {} });
		expect(await home.tmux(["list-windows", "-a", "-F", "#{session_name}"])).not.toContain("work");

		// What a window writes moves its activity on, in time.
		const before = started.terminal.activeAt;
		// tmux keeps the activity in seconds: writing within the same second moves nothing on.
		await Bun.sleep(1_100);
		await home.tmux([
			"send-keys",
			"-t",
			started.terminal.panes[0]!.id.slice(started.terminal.panes[0]!.id.indexOf("%")),
			"echo written",
			"Enter",
		]);
		const active = await wire.next(about(started.terminal.id), 10_000);
		expect(changedOf(active, started.terminal.id).activeAt).toBeGreaterThan(before);

		// The server ends: its terminals go; it starts again, and they come.
		await home.tmux(["kill-server"]);
		expect((await wire.next(about(started.terminal.id))).gone).toContain(started.terminal.id);
		await home.tmux(["new-session", "-d", "-s", "again"]);
		expect(((await wire.next(frame => frame.t === "terminals")).changed as Terminal[])[0]).toMatchObject({
			group: "again",
		});
	}, 60_000);

	it("leaves no trace: nothing attached, and a session of destroy-unattached ends as its user leaves", async () => {
		await using home = new Home();
		await home.tmux(["new-session", "-d", "-s", "kept"]);
		await home.tmux(["new-session", "-d", "-s", "leaving"]);
		const terminal = new Bun.Terminal({ cols: 80, rows: 24, data() {} });
		const user = Bun.spawn(["tmux", "-S", home.socket(), "attach", "-t", "leaving"], { env: home.env, terminal });
		const attached = () => home.tmux(["list-sessions", "-F", "#{session_name} #{session_attached}"]);
		const deadline = Date.now() + 10_000;
		while (!(await attached()).includes("leaving 1") && Date.now() < deadline) await Bun.sleep(25);
		await home.tmux(["set-option", "-t", "leaving", "destroy-unattached", "on"]);

		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const listed = (await wire.ask("terminals")).data as Terminal[];
		const leaving = listed.find(terminal => terminal.group === "leaving")!;
		// A change the client hears of: the windows were read meanwhile.
		await home.tmux(["rename-window", "-t", "kept:0", "seen"]);
		await wire.next(frame => frame.t === "terminals");
		expect((await attached()).split("\n").filter(Boolean).sort()).toEqual(["kept 0", "leaving 1"]);
		expect((await home.tmux(["list-clients", "-F", "#{client_pid}"])).trim()).toBe(String(user.pid));

		// The user closes their terminal. Not `detach-client -s` from another client: with destroy-unattached on, that
		// crashes tmux 3.4 to 3.6 now and then (server_client_check_redraw reads the destroyed session's window).
		terminal.close();
		await user.exited;
		expect((await wire.next(about(leaving.id))).gone).toEqual([leaving.id]);
		expect(await attached()).toBe("kept 0\n");
	}, 30_000);

	it("gives the prefix and key table of the terminal's own tmux server", async () => {
		await using home = new Home();
		fs.writeFileSync(
			home.path(".tmux.conf"),
			[
				"set -g prefix C-a",
				"set -g prefix2 C-b",
				"set -g repeat-time 700",
				'bind \'"\' split-window -v -c "#{pane_current_path}"',
				"bind -r M-Up resize-pane -U 5",
				"bind '#' list-buffers",
				"bind '$' command-prompt -I '#S' { rename-session '%%' }",
				"",
			].join("\n"),
		);
		await home.tmux(["new-session", "-d"]);
		// The server where phones started sessions before, with keys of its own.
		await home.tmux(["new-session", "-d", "-s", "0", ";", "set", "-g", "prefix", "C-x"], "omp-remote");
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const terminals = (await wire.ask("terminals")).data as Terminal[];
		const [mine, old] = ["default.", "omp-remote."].map(server =>
			terminals.find(terminal => terminal.server.startsWith(server)),
		);
		expect(mine!.server).not.toBe(old!.server);
		expect((await wire.ask("terminal", { do: "bindings" })).error).toBe("Name the terminal");
		const theirs = (await wire.ask("terminal", { do: "bindings", terminal: old!.id })).data as { prefix: string };
		expect(theirs.prefix).toBe("C-x");
		// A terminal of that server as it ran before it started again names its keys no more.
		const before = old!.id.replace(/\.(\d+)@/, (_, pid) => `.${Number(pid) + 1}@`);
		expect((await wire.ask("terminal", { do: "bindings", terminal: before })).error).toBe(
			"This window has closed or changed since Home showed it",
		);
		const { data } = await wire.ask("terminal", { do: "bindings", terminal: mine!.id });
		const { prefix, prefix2, repeatTime, keys } = data as {
			prefix: string;
			prefix2: string;
			repeatTime: number;
			keys: { key: string; command: string; repeat: boolean }[];
		};
		expect({ prefix, prefix2, repeatTime }).toEqual({ prefix: "C-a", prefix2: "C-b", repeatTime: 700 });
		const byKey = new Map(keys.map(({ key, ...rest }) => [key, rest]));
		expect(byKey.get('"')).toEqual({ command: 'split-window -v -c "#{pane_current_path}"', repeat: false });
		expect(byKey.get("M-Up")).toEqual({ command: "resize-pane -U 5", repeat: true });
		expect(byKey.get("#")).toEqual({ command: "list-buffers", repeat: false });
		// As this tmux has it by default, which says it in words of its own.
		expect(await home.tmux(["list-keys", "-T", "prefix", "$"])).toContain(byKey.get("$")!.command);
		expect(byKey.get("%")).toEqual({ command: "split-window -h", repeat: false });
	}, 30_000);

	it("keeps the windows of a tmux server that does not answer for a while, and drops them once it ended", async () => {
		await using home = new Home();
		await home.tmux(["new-session", "-d", "-s", "work"]);
		const server = Number((await home.tmux(["display-message", "-p", "#{pid}"])).trim());
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const frames: Frame[] = [];
		wire.on(
			frame => frame.t === "terminals",
			frame => void frames.push(frame),
		);
		const [work] = (await wire.ask("terminals")).data as Terminal[];
		expect(work).toMatchObject({ group: "work" });
		// Stopped longer than a reading waits for tmux (5 s).
		process.kill(server, "SIGSTOP");
		try {
			await Bun.sleep(7_000);
		} finally {
			process.kill(server, "SIGCONT");
		}
		expect(frames.filter(frame => Array.isArray(frame.gone))).toEqual([]);
		await home.tmux(["kill-server"]);
		await until(() => frames.some(frame => (frame.gone as string[] | undefined)?.includes(work!.id)), "gone");
	}, 30_000);

	it("stops reading the windows when the only client leaves while its first list is read", async () => {
		const reading = Promise.withResolvers<void>();
		let reads = 0;
		const workspace: TerminalsWorkspace = {
			windows: async () => {
				reads++;
				await reading.promise;
				return [];
			},
			start: async () => ({ id: "", pid: 0 }),
			rename: async () => {},
			close: async () => {},
			target: () => {
				throw new Error("No terminal here");
			},
		};
		const terminals = new Terminals(workspace);
		const sent: object[] = [];
		const client = { send: (frame: object) => void sent.push(frame) };
		const listed = terminals.follow(client);
		terminals.leave(client);
		reading.resolve();
		await listed;
		await Bun.sleep(2_500);
		expect(reads).toBe(1);
		expect(sent).toEqual([]);
	}, 30_000);

	it("names nothing on a tmux server it does not list, by label or by socket", async () => {
		await using home = new Home();
		await home.tmux(["new-session", "-d", "--", "sleep", "1000"], "other");
		const [server, window, pane, pid] = (
			await home.tmux(["display-message", "-p", "#{pid} #{window_id} #{pane_id} #{pane_pid}"], "other")
		)
			.trim()
			.split(" ");
		const socket = (await home.tmux(["display-message", "-p", "#{socket_path}"], "other")).trim();
		const names = () => home.tmux(["list-windows", "-F", "#{window_name}"], "other");
		const before = await names();
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		expect((await wire.ask("terminals")).data).toEqual([]);
		for (const name of ["other", socket]) {
			const terminal = `${name}.${server}${window}`;
			const refused = `${terminal} names no tmux window or pane of this computer`;
			expect((await wire.ask("terminal", { do: "bindings", terminal })).error).toBe(refused);
			expect((await wire.ask("terminal", { do: "rename", terminal, name: "x" })).error).toBe(refused);
			const view = new ScreenClient(wire, name);
			view.open({ id: `${terminal}${pane}`, pid: Number(pid) }, 60, 20, false);
			await view.until(() => view.ended !== undefined);
			expect(view.ended).toBe(`${terminal}${pane} names no tmux window or pane of this computer`);
		}
		expect(await names()).toBe(before);
	}, 30_000);
});
