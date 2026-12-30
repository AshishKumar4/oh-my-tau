/**
 * The tmux workspace against a real tmux: every test has servers of its own in a directory of its own.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SgrState } from "@oh-my-pi/pi-tui/text/ansi";
import { isRecord } from "@oh-my-pi/pi-utils";
import { inUserService, tmuxWorkspace } from "../../src/home/tmux";
import type { TerminalWindow } from "../../src/home/workspace";
import { type Called, FIXTURE, Lab, tmuxId, until, windowState } from "./lab";
import { socketOf } from "./lab-env";

const TEST_MS = 40_000;

/** Prints `text` without its words in a row, so that only its output on a screen shows them together. */
const printing = (text: string) => ["sh", "-c", `printf '%s %s\\n' ${text.split(" ").join(" ")}; exec sleep 1000`];

/** The workspace ids of the panes of `window`: its active one, and the others. */
async function panesOf(lab: Lab, window: TerminalWindow): Promise<{ active: string; others: string[] }> {
	const { active, others } = await namedPanesOf(lab, window);
	return { active: active.id, others: others.map(pane => pane.id) };
}

/** The panes of `window` now, each named with its process as a client names it. */
async function namedPanesOf(
	lab: Lab,
	window: TerminalWindow,
): Promise<{ active: { id: string; pid: number }; others: { id: string; pid: number }[] }> {
	const listed = await lab.tmux(["list-panes", "-t", tmuxId(window), "-F", "#{pane_active} #{pane_id} #{pane_pid}"]);
	const rows = listed.trim().split("\n");
	const named = (row: string) => {
		const [, pane, pid] = row.split(" ");
		return { id: `${window.id}${pane}`, pid: Number(pid) };
	};
	return {
		active: named(rows.find(row => row.startsWith("1 "))!),
		others: rows.filter(row => row.startsWith("0 ")).map(named),
	};
}

/** The tmux id of a pane in a workspace id, such as `%7` of `default.4242@3%7`. */
const tmuxPane = (pane: string) => pane.slice(pane.indexOf("%"));

describe.skipIf(!Bun.which("tmux"))("tmux workspace", () => {
	it(
		"lists each window once with what runs in it and the names people gave, and not the window of Home",
		async () => {
			await using lab = new Lab();
			const session = `my #1; "q" 's`;
			await lab.tmux(["new-session", "-d", "-s", session, "-x", "60", "-y", "15", "--", "sleep", "1000"]);
			await lab.tmux(["split-window", "-t", `=${session}:`, "--", "sleep", "1001"]);
			await lab.tmux(["new-window", "-d", "-t", `=${session}:`, "--", "cat", "-"]);
			// A session of the user's in the same group lists the same windows again.
			await lab.tmux(["new-session", "-d", "-t", `=${session}`, "-s", "twin"]);
			await lab.tmux(["new-session", "-d", "-s", "other", "--", "sleep", "1003"]);
			const [split, other] = (await lab.windows())
				.filter(window => window.group === session)
				.sort((a, b) => a.index - b.index);
			const name = `it's "a" #{b} ;c:d`;
			expect(await lab.call("rename", [other!.id, name])).toEqual({});

			const windows = (await lab.windows()).sort((a, b) => a.group.localeCompare(b.group) || a.index - b.index);
			expect(windows.map(({ group, index, name, command }) => ({ group, index, name, command }))).toEqual([
				{ group: session, index: 0, name: undefined, command: "sleep" },
				{ group: session, index: 1, name, command: "cat" },
				{ group: "other", index: 0, name: undefined, command: "sleep" },
			]);
			const pid = (await lab.tmux(["display-message", "-p", "#{pid}"])).trim();
			expect(windows[0]!.id).toBe(split!.id);
			expect(windows[0]!.id).toBe(`default.${pid}${tmuxId(windows[0]!)}`);
			expect(new Set(windows.map(window => window.server))).toEqual(new Set([`default.${pid}`]));
			expect(windows[0]!.panes.map(pane => pane.id)).toEqual([
				expect.stringMatching(new RegExp(`^default\\.${pid}@\\d+%\\d+$`)),
				expect.stringMatching(new RegExp(`^default\\.${pid}@\\d+%\\d+$`)),
			]);
			expect(new Set(windows[0]!.panes.map(pane => pane.tty)).size).toBe(2);
			expect(windows[1]!.activeAt).toBeGreaterThan(Date.now() - 60_000);

			// Home in a window of the same server: the list leaves that window out.
			const out = lab.path("listed-by-home");
			const home = ["sh", "-c", 'exec "$0" "$1" windows > "$2"', process.execPath, FIXTURE, out];
			await lab.tmux(["new-window", "-d", "-t", `=${session}:`, "--", ...home]);
			const listed = await until(
				() => (fs.existsSync(out) ? fs.readFileSync(out, "utf8").trim() : undefined),
				"Home's list",
			);
			const seen: Called = JSON.parse(listed);
			expect(Array.isArray(seen.value) && seen.value.map(window => window.id).sort()).toEqual(
				windows.map(window => window.id).sort(),
			);

			// The server where phones started sessions before is listed while it runs.
			await lab.tmux(["new-session", "-d", "-s", "0", "--", "sleep", "1002"], "omp-remote");
			const old = (await lab.windows()).filter(window => window.id.startsWith("omp-remote."));
			expect(old.map(({ group, command }) => ({ group, command }))).toEqual([{ group: "0", command: "sleep" }]);
			// Its session `0` is not one of the default server's.
			expect(old[0]!.server).toMatch(/^omp-remote\.\d+$/);
			expect(await lab.sessions()).toEqual([session, "other", "twin"].sort());
		},
		TEST_MS,
	);

	it(
		"lists the folder of a window as it is, with a newline, control characters, backslashes, $ and |",
		async () => {
			await using lab = new Lab();
			const folder = lab.path("a\nb\x01c\\1 $HOME;d\x1fe|f");
			fs.mkdirSync(folder);
			await lab.tmux(["new-session", "-d", "-s", "work", "-c", folder, "--", "cat"]);
			const [window] = await lab.windows();
			expect(window?.cwd).toBe(folder);
		},
		TEST_MS,
	);

	it(
		"pictures the active pane in true color and wide characters, every row on its own, or the pane asked for",
		async () => {
			await using lab = new Lab();
			const art = [
				"\\033[38;2;255;100;0m日本語 orange\\n",
				// A bar of two full rows: the second row carries the first one's color.
				`\\033[48;2;10;20;30m${"x".repeat(160)}\\033[0m\\n`,
				"\\033]8;;https://example.com\\033\\\\link\\033]8;;\\033\\\\ after\\n",
			].join("");
			await lab.tmux(["new-session", "-d", "-s", "work", "-x", "80", "-y", "24", "--", ...printing("not active")]);
			// The new pane is the active one, and prints once it has its size.
			await lab.tmux(["split-window", "-t", "=work:", "--", "sh", "-c", `printf '${art}'; exec sleep 1000`]);
			const [window] = await lab.windows();
			const rows = await until(async () => {
				const { value } = await lab.call("picture", [window!.id]);
				return Array.isArray(value) && value.some(row => String(row).includes("after"))
					? value.map(String)
					: undefined;
			}, "the picture");

			expect(rows[0]).toContain("\x1b[38;2;255;100;0m");
			expect(rows[0]).toContain("日本語 orange");
			// No row leaves a color on for the next.
			expect(rows.filter(row => !new SgrState().feed(row).plain)).toEqual([]);
			// The bar fills the next two rows; each of them opens its own background.
			for (const row of [rows[1]!, rows[2]!]) {
				const opening = new SgrState().feed(row.slice(0, row.indexOf("x")));
				expect(opening.background).toBe("\x1b[48;2;10;20;30m");
			}
			expect(rows.join("\n")).not.toContain("\x1b]8");
			expect(rows.join("\n")).toContain("link after");
			expect(rows.join("\n")).not.toContain("not active");
			const [quiet] = (await panesOf(lab, window!)).others;
			const { value: alone } = await lab.call("picture", [quiet!]);
			expect(Array.isArray(alone) && alone.join("\n")).toContain("not active");
			expect((await lab.call("picture", [`${window!.id}%99`])).error).toBeTruthy();
		},
		TEST_MS,
	);

	it(
		"refuses to open, rename or close what is no longer the window Home listed",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "--", "cat", "-"]);
			const [window] = await lab.windows();
			const { active } = await panesOf(lab, window!);
			const restarted = window!.id.replace(/\.\d+@/, ".1@");
			const refused = "This window has closed or changed since Home showed it";
			expect((await lab.call("rename", [restarted, "x"])).error).toBe(refused);
			expect((await lab.call("close", [restarted])).error).toBe(refused);

			// A pane the user added since Home listed the window.
			await lab.tmux(["split-window", "-d", "-t", tmuxId(window!), "--", "cat", "-"]);
			expect((await lab.call("close", [window!.id, JSON.stringify(window!.panes)])).error).toBe(refused);
			// The same numbers on a server that started again.
			const [listed] = window!.panes;
			const elsewhere = lab.openPane({ ...listed!, id: `${restarted}${tmuxPane(active)}` });
			await elsewhere.child.exited;
			expect(elsewhere.events()).toBe(`error ${refused}\n`);
			// Another process in the same pane.
			await lab.tmux(["respawn-pane", "-k", "-t", tmuxPane(active), "--", "cat", "-"]);
			expect(await lab.sessions()).toEqual(["work"]);

			// All of its panes, but one with the program it ran before: tmux kept the pane's id.
			const now = await namedPanesOf(lab, window!);
			const before = [{ ...now.active, pid: listed!.pid }, ...now.others];
			expect((await lab.call("close", [window!.id, JSON.stringify(before)])).error).toBe(refused);
			expect(await lab.sessions()).toEqual(["work"]);
			expect(await lab.call("close", [window!.id, JSON.stringify([now.active, ...now.others])])).toEqual({});
			expect(await lab.sessions()).toEqual([]);
		},
		TEST_MS,
	);

	it(
		"starts each terminal in a session of its own, starting the server when none runs, only in a folder",
		async () => {
			await using lab = new Lab();
			// The user's own setting ends every session without a client as soon as a client comes or goes.
			fs.writeFileSync(lab.path(".tmux.conf"), "set -g destroy-unattached on\n");
			const cwd = lab.path(`a #{b} "c" it's;`);
			fs.mkdirSync(cwd);
			const where = lab.path("where");
			const { value } = await lab.call("start", [cwd, "sh", "-c", `pwd > '${where}'; exec sleep 1000`]);
			if (!isRecord(value)) throw new Error("start answered nothing");
			const id = String(value.id);
			const pid = Number(value.pid);
			expect(id).toMatch(/^default\.\d+@\d+$/);
			await until(() => fs.existsSync(where) && fs.readFileSync(where, "utf8").trim(), "the command to run");
			expect(fs.readFileSync(where, "utf8").trim()).toBe(cwd);
			// The login shell gives its process to the command, once it wrote where it runs.
			await until(
				() => fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0] === "sleep",
				"the command in the shell's process",
			);
			expect((await lab.windows()).map(window => window.id)).toEqual([id]);
			// The size of a screen, as its own, though no client shows it yet.
			expect(await windowState(lab, `=${(await lab.sessions())[0]}:`)).toBe("140x45 unmarked own");

			const shell = await lab.call("start", [cwd]);
			expect(shell.error).toBeUndefined();
			const sessions = await lab.sessions();
			expect(sessions).toHaveLength(2);
			for (const session of sessions) expect(session).toMatch(/^omoi-a-b-c-it-s-[0-9a-f]{6}$/);
			const shown = await lab.tmux(["list-windows", "-a", "-F", "#{window_id} #{pane_current_path}"]);
			expect(shown).toContain(`${id.slice(id.indexOf("@"))} ${cwd}`);
			expect((await lab.call("start", [lab.path("nowhere")])).error).toBe(
				`${lab.path("nowhere")} is not a folder on this PC`,
			);
		},
		TEST_MS,
	);

	it(
		"reaches a server started by label at the same socket, as one a Home before or the user started",
		async () => {
			await using lab = new Lab();
			// As the user, or a Home that reached its servers by label, started it: tmux names the socket alike.
			const started = Bun.spawn(["tmux", "-f", "/dev/null", "-L", "default", "new-session", "-d", "cat"], {
				env: lab.env,
			});
			expect(await started.exited).toBe(0);
			const pid = (await lab.tmux(["display-message", "-p", "#{pid}"])).trim();
			const [window] = await lab.windows();
			expect(window?.id).toStartWith(`default.${pid}@`);
			expect((await lab.call("picture", [window!.id])).error).toBeUndefined();
		},
		TEST_MS,
	);

	it(
		"starts its server in a folder of the user's alone, as tmux makes it, and in none open to others",
		async () => {
			await using lab = new Lab();
			const folder = path.join(fs.realpathSync(lab.path(".")), `tmux-${process.getuid?.()}`);
			expect(fs.existsSync(folder)).toBe(false);
			expect((await lab.call("start", [lab.path(".")])).error).toBeUndefined();
			expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
			fs.chmodSync(folder, 0o707);
			expect((await lab.call("start", [lab.path(".")])).error).toBe(`directory ${folder} has unsafe permissions`);
			expect(await lab.sessions()).toHaveLength(1);
		},
		TEST_MS,
	);

	it(
		"lists no server whose socket folder tmux would not use by label: a link, one open to others, one it cannot read",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "--", "cat"]);
			const folder = path.dirname(lab.socket());
			expect(await lab.windows()).toHaveLength(1);
			// tmux takes the folder as it stands, as lstat sees it.
			fs.mkdirSync(lab.path("linked"));
			fs.symlinkSync(folder, path.join(lab.path("linked"), path.basename(folder)));
			expect((await lab.call("windows", [], { ...lab.env, TMUX_TMPDIR: lab.path("linked") })).value).toEqual([]);
			try {
				for (const mode of [0o707, 0o000]) {
					fs.chmodSync(folder, mode);
					expect((await lab.call("windows")).value).toEqual([]);
				}
			} finally {
				fs.chmodSync(folder, 0o700);
			}
		},
		TEST_MS,
	);

	it(
		"starts nothing, and reaches no other server, once the folder of TMUX_TMPDIR is gone",
		async () => {
			await using lab = new Lab();
			// tmux by label would look in /tmp then: this one only runs what names its socket.
			fs.mkdirSync(lab.path("bin"));
			fs.writeFileSync(
				lab.path("bin/tmux"),
				`#!/bin/sh\ncase " $* " in *" -S "*) exec ${Bun.which("tmux")} "$@" ;; esac\necho "named no socket: $*" >&2\nexit 1\n`,
				{ mode: 0o755 },
			);
			const gone = lab.path("gone");
			const env = { ...lab.env, PATH: `${lab.path("bin")}:${lab.env.PATH}`, TMUX_TMPDIR: gone };
			const started = await lab.call("start", [lab.path(".")], env);
			expect(started.error).toContain(path.join(gone, `tmux-${process.getuid?.()}`));
			expect(started.error).not.toContain("named no socket");
			expect((await lab.call("windows", [], env)).value).toEqual([]);
		},
		TEST_MS,
	);

	it("a tmux command of a test that names no server of its own fails, and reaches none of the user's", () => {
		const listed = Bun.spawnSync(["tmux", "-L", "default", "list-sessions"], { stderr: "pipe" });
		expect(listed.exitCode).not.toBe(0);
		expect(listed.stdout.toString()).toBe("");
		// Each tmux says so in words of its own, of the folder of the test process.
		expect(listed.stderr.toString()).toContain(path.join(Bun.env.TMUX_TMPDIR!, `tmux-${process.getuid?.()}`));
	});

	it(
		"asks a socket that no server serves no more, until a server makes it anew",
		async () => {
			await using lab = new Lab();
			const socket = lab.path("left");
			const real = Bun.which("tmux")!;
			const server = async (...args: string[]) => {
				const child = Bun.spawn([real, "-f", "/dev/null", "-S", socket, ...args], { env: lab.env, stdout: "pipe" });
				const said = await new Response(child.stdout).text();
				expect(await child.exited).toBe(0);
				return said.trim();
			};
			const searched = Bun.env.PATH;
			try {
				await server("new-session", "-d", "cat");
				// Killed, a server leaves its socket.
				const pid = Number(await server("display-message", "-p", "#{pid}"));
				process.kill(pid, "SIGKILL");
				await until(() => !fs.existsSync(`/proc/${pid}`), "the server's end");
				expect(fs.existsSync(socket)).toBe(true);
				const asked = lab.path("asked");
				fs.mkdirSync(lab.path("bin"));
				fs.writeFileSync(lab.path("bin/tmux"), `#!/bin/sh\necho "$*" >> '${asked}'\nexec ${real} "$@"\n`, {
					mode: 0o755,
				});
				Bun.env.PATH = `${lab.path("bin")}:${searched}`;
				const workspace = tmuxWorkspace({ servers: [socket] });
				for (let at = 0; at < 3; at++) expect(await workspace.windows()).toEqual([]);
				expect(fs.readFileSync(asked, "utf8").trim().split("\n")).toHaveLength(1);
				await server("new-session", "-d", "cat");
				expect(await workspace.windows()).toHaveLength(1);
			} finally {
				Bun.env.PATH = searched;
				await Bun.spawn([real, "-S", socket, "kill-server"], { env: lab.env, stderr: "ignore" }).exited;
			}
		},
		TEST_MS,
	);

	it(
		"starts a phone's session with `launch`, so that an omp started as omoi does not open Home there",
		async () => {
			await using lab = new Lab();
			const launcher = lab.path("omoi");
			const argv = lab.path("argv");
			fs.writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\nexec sleep 1000\n`, { mode: 0o755 });
			// A compiled omp started by the launcher `omoi` starts its sessions by that launcher.
			const child = Bun.spawn([process.execPath, FIXTURE, "session", lab.path("."), "a-session"], {
				env: { ...lab.env, PI_COMPILED: "1" },
				argv0: launcher,
				stdout: "pipe",
				stderr: "inherit",
			});
			const { value, error }: Called = JSON.parse((await new Response(child.stdout).text()).trim());
			expect(error).toBeUndefined();
			if (!isRecord(value)) throw new Error("startSession answered nothing");
			expect(String(value.window)).toMatch(/^default\.\d+@\d+$/);
			expect(Number(value.pid)).toBeGreaterThan(0);
			const started = await until(
				() => (fs.existsSync(argv) ? fs.readFileSync(argv, "utf8").trim() : undefined),
				"the launcher to run",
			);
			expect(started.split("\n")).toEqual(["launch", "--resume", "a-session"]);
		},
		TEST_MS,
	);

	it(
		"knows the terminal of a process and the name of its window",
		async () => {
			await using lab = new Lab();
			await lab.tmux(["new-session", "-d", "-s", "work", "-n", "named by me", "--", "sleep", "1000"]);
			const shown = await lab.tmux(["display-message", "-p", "-t", "=work:", "#{pane_pid} #{pane_tty}"]);
			const [pid, tty] = shown.trim().split(" ");
			expect((await lab.call("terminals", [pid!])).value).toEqual({ [pid!]: { tty, name: "named by me" } });
		},
		TEST_MS,
	);

	it(
		"starts the first terminal after tmux-continuum has restored the saved sessions, beside them",
		async () => {
			const plugins = ["tmux-resurrect", "tmux-continuum"].map(name => path.join(os.homedir(), name));
			if (!plugins.every(dir => fs.existsSync(dir))) return;
			await using lab = new Lab();
			for (const plugin of plugins) fs.cpSync(plugin, lab.path(path.basename(plugin)), { recursive: true });
			const saved = lab.path("resurrect");
			// tmux-continuum restores only on the only tmux server of the user: it counts them with ps.
			fs.mkdirSync(lab.path("bin"));
			fs.writeFileSync(
				lab.path("bin/ps"),
				`#!/bin/sh\ncase "$*" in *"command pid"*) exit 0 ;; esac\nexec ${Bun.which("ps")} "$@"\n`,
				{
					mode: 0o755,
				},
			);
			const env = { ...lab.env, PATH: `${lab.path("bin")}:${lab.env.PATH}` };
			// A saved session whose name begins the names of Home's: tmux-resurrect finds sessions by such beginnings.
			const saving = { ...env, TMUX_TMPDIR: lab.path("saving") };
			fs.mkdirSync(saving.TMUX_TMPDIR);
			const socket = socketOf(saving.TMUX_TMPDIR, "default");
			const old = (...args: string[]) =>
				Bun.spawn(["tmux", "-f", "/dev/null", "-S", socket, ...args], { env: saving }).exited;
			await old("new-session", "-d", "-s", "omoi", "-n", "saved", "-c", lab.path("."), "--", "sh");
			await old("set-option", "-g", "@resurrect-dir", saved);
			await Bun.spawn(["bash", lab.path("tmux-resurrect/scripts/save.sh"), "quiet"], { env: saving }).exited;
			await old("kill-server");
			expect(fs.existsSync(path.join(saved, "last"))).toBe(true);
			fs.writeFileSync(
				lab.path(".tmux.conf"),
				[
					`set -g @resurrect-dir '${saved}'`,
					"set -g @continuum-restore 'on'",
					`run-shell ${lab.path("tmux-resurrect/resurrect.tmux")}`,
					`run-shell ${lab.path("tmux-continuum/continuum.tmux")}`,
					"",
				].join("\n"),
			);

			const child = Bun.spawn([process.execPath, FIXTURE, "start", lab.path("."), "sleep", "1000"], {
				env,
				stdout: "pipe",
			});
			const answered: Called = JSON.parse((await new Response(child.stdout).text()).trim());
			const { value } = answered;
			if (!isRecord(value)) throw new Error(`start answered nothing: ${JSON.stringify(answered)}`);
			const id = String(value.id);
			// tmux runs the user's configuration, and the restore it starts, before the command that started the server.
			const windows = await lab.tmux(["list-windows", "-a", "-F", "#{session_name} #{window_name} #{window_id}"]);
			const [restored, mine] = windows.trim().split("\n");
			expect(restored).toStartWith("omoi saved ");
			expect(mine).toMatch(new RegExp(`^omoi-[^ ]+-[0-9a-f]{6} [^ ]+ ${id.slice(id.indexOf("@"))}$`));
			const command = () => fs.readFileSync(`/proc/${value.pid}/cmdline`, "utf8").split("\0")[0];
			await until(() => command() === "sleep", "the login shell to give way to the command");
			expect(command()).toBe("sleep");
		},
		TEST_MS,
	);
});

it("leaves the control group for the server it starts only in a service of the user's own systemd", () => {
	const user = (unit: string) => `0::/user.slice/user-1000.slice/user@1000.service/${unit}`;
	expect(inUserService(user("app.slice/omoi.service"), 1000)).toBe(true);
	// A service of the system's, such as a CI runner: there is no systemd of the user's to start a scope in.
	expect(inUserService("0::/system.slice/actions.runner.omoi.service", 1000)).toBe(false);
	// A terminal of the user's, and the user's systemd itself.
	expect(inUserService("0::/user.slice/user-1000.slice/session-3.scope", 1000)).toBe(false);
	expect(inUserService(user("init.scope"), 1000)).toBe(false);
	expect(inUserService(user("app.slice/omoi.service"), 1001)).toBe(false);
	// cgroup v1 lists the hierarchy of systemd among others.
	expect(inUserService(`12:pids:/user.slice\n1:name=systemd:${user("omoi.service").slice(3)}`, 1000)).toBe(true);
});

it("without tmux lists no window, and says what to install to open or start one", async () => {
	await using lab = new Lab();
	const env = { ...lab.env, PATH: lab.path("bin") };
	expect(await lab.call("windows", [], env)).toEqual({ value: [] });
	expect((await lab.call("start", [lab.path("")], env)).error).toContain("install the tmux package");
	const events = lab.path("events");
	fs.writeFileSync(events, "");
	const open = Bun.spawn(
		[process.execPath, FIXTURE, "view", JSON.stringify({ id: "default.1@1%1", pid: 1 }), events],
		{ env },
	);
	await open.exited;
	expect(fs.readFileSync(events, "utf8")).toContain("install the tmux package");
});
