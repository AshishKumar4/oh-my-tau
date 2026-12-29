/**
 * The terminals of this user in tmux. New windows go to the default server, as windows of the session `omoi`; Home
 * lists those of every server it knows.
 *
 * Opening a window makes a view: a session of its own, marked by the option `@omoi-view`, into which the window is
 * linked, with a line of Home's own at the top and a key table of its own. Nothing of the user's sessions changes, and
 * tmux ends the view once no client is attached to it; the window lives on in the user's session. A window the user
 * makes in a view is linked into that session at once, so that none lives in a view alone.
 *
 * Listing, pictures and starting need tmux 3.1; opening needs 3.4, for `send-keys -K`, and says so.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SgrState, sgrParams, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { $which, isEnoent, logger } from "@oh-my-pi/pi-utils";
// tmux reads single-quoted words as a POSIX shell does.
import { quotePosixArgument as quote } from "../utils/shell-quote";
import { BACK_KEY, type OpenWindow, type TerminalWindow, type WindowHeader, type Workspace } from "./workspace";

const TIMEOUT_MS = 5_000;
const MISSING =
	"Terminals here need tmux, which is not installed: install the tmux package, such as with `apt install tmux` or `brew install tmux`";
const CHANGED = "This window has closed or changed since Home showed it";
const OPENS_FROM = [3, 4] as const;
/** The session that holds the windows Home and the phone start. */
const START_SESSION = "omoi";
/** Where phones started sessions before they went to {@link START_SESSION}; listed while it runs. */
const OLD_SERVER = "omp-remote";
/** For a session nobody looks at yet: what runs in it lays out for a screen, not for 80x24. */
const START_SIZE = "-x 140 -y 45";
/** Marks a view; its name and its key table start with {@link VIEW_PREFIX}. */
const VIEW_MARK = "@omoi-view";
const VIEW_PREFIX = "omoi-view-";
const BACK = BACK_KEY.replace("ctrl+", "C-");
/** The key a view binds to show its pane to a client that switched to it, which only the client itself can do. */
const SELECT_KEY = "User0";
/** Separate the fields and rows tmux lists: a path may hold a newline, and nothing holds these. */
const FIELD = "\x1f";
const ROW = "\x1e\n";

interface Server {
	/** How ids name it: the label of `tmux -L`, or the path of its socket. */
	name: string;
	socket: string;
	/** How tmux reaches it: by label tmux makes the directory of the socket, which a server that never ran lacks. */
	flags: readonly string[];
}

function socketDirectory(): string {
	const base = path.join(Bun.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.()}`);
	// tmux names its sockets by the real path, and so does `$TMUX`.
	try {
		return fs.realpathSync(base);
	} catch (error) {
		if (isEnoent(error)) return base;
		throw error;
	}
}

/** The server of a label, as with `tmux -L`, or of a socket path. */
function serverOf(name: string): Server {
	if (name.includes("/")) return { name, socket: name, flags: ["-S", name] };
	return { name, socket: path.join(socketDirectory(), name), flags: ["-L", name] };
}

/** The server this process runs in, if it runs in tmux. */
function ownServer(): Server | undefined {
	const socket = Bun.env.TMUX?.split(",")[0];
	if (!socket) return undefined;
	return serverOf(path.dirname(socket) === socketDirectory() ? path.basename(socket) : socket);
}

/** A window or a pane, as an id of the workspace names it. */
interface Target {
	server: Server;
	/** The pid of the server: windows of a server that started again are other windows of the same numbers. */
	pid: string;
	window: string;
	pane?: string;
}

/** Ids are `default.4242@3` for a window and `default.4242@3%7` for a pane of it. */
function targetOf(id: string): Target {
	const match = /^(.+)\.(\d+)(@\d+)(%\d+)?$/.exec(id);
	if (!match) throw new Error(`${id} names no tmux window or pane`);
	return { server: serverOf(match[1]!), pid: match[2]!, window: match[3]!, pane: match[4] };
}

/** `@3`, or `@3.%7`, which tmux finds no more once the pane has left the window. */
function tmuxTarget({ window, pane }: Target): string {
	return pane ? `${window}.${pane}` : window;
}

/** `value` as one argument on tmux's command line, which reads a trailing `;` as the end of a command. */
export function tmuxArgument(value: string): string {
	const trailingSemicolon = /(\\*);$/u.exec(value);
	if (!trailingSemicolon) return value;
	const backslashes = trailingSemicolon[1]!.length;
	return `${value.slice(0, -backslashes - 1)}${"\\".repeat(backslashes + 1)};`;
}

/** `text` taken as it is where tmux expands formats, such as names and start directories. */
export function tmuxLiteral(text: string): string {
	return text.replaceAll("#", "##");
}

/** Several tmux commands as one command line, which tmux runs as one. */
function commandLine(...commands: readonly (readonly string[])[]): string[] {
	return commands.flatMap((command, at) => (at === 0 ? command : [";", ...command]));
}

/** Run one tmux command line on `server`, after `wrap` such as `systemd-run`, and return what it prints. */
async function tmux(server: Server, args: readonly string[], wrap: readonly string[] = []): Promise<string> {
	const binary = $which("tmux");
	if (!binary) throw new Error(MISSING);
	// -u: names and pictures come through as UTF-8 whatever the locale of this process.
	const child = Bun.spawn([...wrap, binary, "-u", ...server.flags, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: TIMEOUT_MS,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(stderr.trim() || `tmux ${args[0]} failed`);
	return stdout;
}

/**
 * Runs `act` on the window of `target` if it still is that window, with exactly `panes` when they are given. tmux
 * checks and acts as one, and says `done` when it did.
 */
async function onlyIfSame(target: Target, act: string, panes?: readonly string[]): Promise<void> {
	const same = [`#{==:#{pid},${target.pid}}`, `#{==:#{window_id},${target.window}}`];
	if (panes) same.push(`#{==:#{P:#{pane_id} },${panes.map(pane => `${pane} `).join("")}}`);
	const condition = same.reduce((all, one) => `#{&&:${all},${one}}`);
	const said = await tmux(target.server, [
		"if-shell",
		"-F",
		"-t",
		target.window,
		condition,
		`${act} ; display-message -p done`,
	]);
	if (said.trim() !== "done") throw new Error(CHANGED);
}

/** The name a person gave a window. One that tmux names after whatever runs in it has none. */
function personalName(automaticRename: string, name: string, command: string): string | undefined {
	return automaticRename === "0" && name && name !== command ? name : undefined;
}

interface Pane {
	session: string;
	group: string;
	view: string;
	pid: string;
	window: string;
	index: string;
	automaticRename: string;
	name: string;
	activity: string;
	active: string;
	command: string;
	shell: string;
	cwd: string;
	tty: string;
	id: string;
}

/** What {@link paneOf} reads, in its order. */
const PANE_FORMAT = [
	"#{session_name}",
	"#{session_group}",
	`#{${VIEW_MARK}}`,
	"#{pid}",
	"#{window_id}",
	"#{window_index}",
	"#{automatic-rename}",
	"#{window_name}",
	"#{window_activity}",
	"#{pane_active}",
	"#{pane_current_command}",
	"#{b:default-shell}",
	"#{pane_current_path}",
	"#{pane_tty}",
	"#{pane_id}",
].join(FIELD);

function paneOf(row: string): Pane {
	const [
		session,
		group,
		view,
		pid,
		window,
		index,
		automaticRename,
		name,
		activity,
		active,
		command,
		shell,
		cwd,
		tty,
		id,
	] = row.split(FIELD);
	return {
		session,
		group,
		view,
		pid,
		window,
		index,
		automaticRename,
		name,
		activity,
		active,
		command,
		shell,
		cwd,
		tty,
		id,
	};
}

/** Each window once, from a session of the user's where it has one: a view and a group list it again. */
function windowsOf(server: Server, panes: readonly Pane[]): TerminalWindow[] {
	const leads = new Map<string, Pane>();
	for (const pane of panes) {
		const lead = leads.get(pane.window);
		if (!lead || (lead.view && !pane.view)) leads.set(pane.window, pane);
	}
	return [...leads.values()].map(lead => {
		const id = `${server.name}.${lead.pid}${lead.window}`;
		const mine = panes.filter(pane => pane.window === lead.window && pane.session === lead.session);
		const active = mine.find(pane => pane.active === "1") ?? lead;
		return {
			id,
			group: lead.group || lead.session,
			index: Number(lead.index),
			name: personalName(lead.automaticRename, lead.name, active.command),
			// The shell the window started with waits for a command.
			command: active.command && active.command !== active.shell ? active.command : undefined,
			cwd: active.cwd,
			panes: mine.map(pane => ({ id: `${id}${pane.id}`, tty: pane.tty })),
			activeAt: Number(lead.activity) * 1000,
		};
	});
}

/** Rows of a capture, each its own: tmux carries colors from row to row, and links are not colors. */
function rowsOf(captured: string): string[] {
	const state = new SgrState();
	const lines = captured.endsWith("\n") ? captured.slice(0, -1) : captured;
	return lines.split("\n").map(line => {
		let row = state.open();
		for (const token of tokens(line)) {
			if (!token.escape) row += token.text;
			else if (sgrParams(token.text) !== undefined) {
				row += token.text;
				state.feed(token.text);
			}
		}
		return state.plain ? row : `${row}\x1b[0m`;
	});
}

/** Whether this process runs in a systemd service, whose stop would end a tmux server it starts. */
function inService(): boolean {
	try {
		return fs.readFileSync("/proc/self/cgroup", "utf8").trimEnd().endsWith(".service");
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** `command` through the user's login shell, so that it finds the PATH of their terminal. */
function loginShell(command: readonly string[]): string[] {
	const shell = /\/(ba|z)?sh$/.test(Bun.env.SHELL ?? "") ? Bun.env.SHELL! : "/bin/sh";
	return [shell, "-lic", 'exec "$@"', path.basename(command[0]!), ...command];
}

/**
 * The line above a view showing `window`. What it says comes from options of the view: tmux shows those as they are,
 * where text in the format itself would be read as formats, styles and dates.
 */
function headerFormat(window: string): string {
	const named = (name: string) => `#[fg=#{@omoi-ink} bold] #{q/e:${name}}#[nobold]`;
	const detail = "#{?#{!=:#{@omoi-detail},},#[fg=#{@omoi-soft}]  #{q/e:@omoi-detail},}";
	return [
		// Runs what the user's own status line runs, such as the saves of tmux-continuum, and shows none of it.
		"#{?#{E:@omoi-status},,}",
		"#[range=left]#[fg=#{@omoi-accent} bold] ← omoi #[norange]",
		// The title and the detail give way first when the line is short.
		"#[fg=#{@omoi-soft} nobold]#[list=on align=left]#[list=left-marker]#[list=right-marker]…#[list=on]",
		// A window the user made in the view goes by its own name.
		`#{?#{==:#{window_id},${window}},${named("@omoi-title")}${detail},${named("window_name")}}`,
		"#[nolist align=right]  ",
		"#{?#{!=:#{@omoi-news},},#[fg=#{@omoi-accent}]#{q/e:@omoi-news}  ,}",
		`#[fg=#{@omoi-soft}]${BACK_KEY} `,
	].join("");
}

/** The commands that put `header` in the options the line of the view `session` shows. */
function headerCommands(session: string, { title, detail = "", news = "", colors }: WindowHeader): string[][] {
	const set = (option: string, value: string) => ["set-option", "-t", session, "--", option, tmuxArgument(value)];
	// A control character would break the line.
	const line = (text: string) => text.replace(/[\x00-\x1f\x7f]+/g, " ");
	return [
		set("@omoi-title", line(title)),
		set("@omoi-detail", line(detail)),
		set("@omoi-news", line(news)),
		set("@omoi-ink", colors.ink),
		set("@omoi-soft", colors.soft),
		set("@omoi-accent", colors.accent),
		set("status-style", `bg=${colors.ground},fg=${colors.ink}`),
	];
}

function versionAtLeast(version: string, [major, minor]: readonly [number, number]): boolean {
	const [, a, b] = /(\d+)\.(\d+)/.exec(version) ?? [];
	return Number(a) > major || (Number(a) === major && Number(b) >= minor);
}

/** What tmux tells of the window to open, read as one before the view is made. */
interface Facts {
	window: string;
	pane: string;
	/** Whether {@link pane} is the active pane of the window: no client needs one of its own to show it. */
	active: boolean;
	cwd: string;
	/** The user's session the window is in, by id; none when it is only in views. */
	origin?: string;
	/** Key tables of views that have ended. */
	stale: string[];
	/** The user's key bindings of the root table. */
	root: string[];
	/** The client that shows Home, with the session and window it shows, when Home runs in this server. */
	home?: { client: string; session: string; window: string };
}

/** How a view gets its client, and how that client comes back. */
interface Seat {
	/** Flags of the client that makes the view. */
	flags: string;
	/** Takes the client back when the user asks to. */
	back: string;
	/** Takes the client back once the opened window has ended. */
	end: string;
	/** Commands that fill the view before its hooks are set. */
	first: readonly string[][];
	/** Commands that end making the view. */
	last: readonly string[][];
}

class View implements OpenWindow {
	readonly closed: Promise<void>;
	readonly #target: Target;
	readonly #name = `${VIEW_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
	/** The view, as tmux commands name it. */
	readonly #session = `=${this.#name}:`;
	#header: WindowHeader;
	#done = false;

	constructor(target: Target, header: WindowHeader) {
		this.#target = target;
		this.#header = header;
		this.closed = this.#run().finally(() => {
			this.#done = true;
		});
	}

	show(header: WindowHeader): void {
		this.#header = header;
		if (this.#done) return;
		tmux(this.#target.server, commandLine(...headerCommands(this.#session, header))).catch(error =>
			logger.debug("Could not change the line above a tmux window", { error: String(error) }),
		);
	}

	async #run(): Promise<void> {
		const facts = await this.#facts();
		const server = this.#target.server;
		// Left by a Home that could not remove them. A view and its table are made in one command line, so a table
		// without its session belongs to no view.
		if (facts.stale.length > 0)
			await tmux(server, commandLine(...facts.stale.map(table => ["unbind-key", "-a", "-T", table]))).catch(error =>
				logger.debug("Could not remove the key tables of ended views", { error: String(error) }),
			);
		const file = path.join(os.tmpdir(), `${this.#name}.tmux.conf`);
		const seat = facts.home ? this.#switchSeat(facts, facts.home) : this.#attachSeat();
		fs.writeFileSync(file, this.#keyTable(facts, seat), { mode: 0o600 });
		try {
			const commands = this.#commands(facts, seat, file);
			if (facts.home) await this.#switch(commands, facts.home.client);
			else await this.#attach(commands);
		} finally {
			fs.rmSync(file, { force: true });
			// The table goes with the view; while a client is still in the view, the next open removes it.
			const gone = `#{?#{S:#{?#{==:#{session_name},${this.#name}},1,}},,1}`;
			const cleanup = commandLine(
				["if-shell", "-F", gone, `unbind-key -a -T ${this.#name}`],
				...(facts.home && !facts.active ? [["refresh-client", "-t", facts.home.client, "-f", "!active-pane"]] : []),
			);
			await tmux(server, cleanup).catch(error =>
				logger.debug("Could not clean up after a view", { error: String(error) }),
			);
		}
	}

	/** Reads, as one, the window and pane to open, the user's root key table, and the client that shows Home. */
	async #facts(): Promise<Facts> {
		const { server, pid, window, pane } = this.#target;
		const homePane = Bun.env.TMUX_PANE;
		const here = homePane !== undefined && ownServer()?.socket === server.socket;
		const fields = (...values: string[]) => values.join(FIELD);
		const shown = await tmux(
			server,
			commandLine(
				[
					"display-message",
					"-p",
					"-t",
					tmuxTarget(this.#target),
					fields("#{pid}", "#{version}", "#{window_id}", "#{pane_id}", "#{pane_active}", "#{pane_current_path}"),
				],
				[
					"list-windows",
					"-a",
					"-f",
					`#{==:#{window_id},${window}}`,
					"-F",
					fields("origin", "#{session_id}", `#{${VIEW_MARK}}`),
				],
				["list-sessions", "-F", fields("session", "#{session_name}")],
				...(here
					? [
							[
								"list-clients",
								"-F",
								fields(
									"client",
									"#{client_name}",
									"#{pane_id}",
									"#{client_activity}",
									"#{session_id}",
									"#{window_id}",
								),
							],
						]
					: []),
				["list-keys"],
			),
		);
		const [first = "", ...rest] = shown.split("\n");
		const [running = "", version = "", shownWindow = "", shownPane = "", active = "", cwd = ""] = first.split(FIELD);
		if (running !== pid || shownWindow !== window || (pane !== undefined && shownPane !== pane))
			throw new Error(CHANGED);
		if (!versionAtLeast(version, OPENS_FROM))
			throw new Error(`Opening a window needs tmux ${OPENS_FROM.join(".")} or newer; this PC has tmux ${version}`);
		const tagged = (tag: string) =>
			rest.filter(line => line.startsWith(`${tag}${FIELD}`)).map(line => line.split(FIELD).slice(1));
		const sessions = new Set(tagged("session").map(([name]) => name));
		const bindings = rest.filter(line => line.startsWith("bind-key"));
		const tables = new Set(bindings.map(line => /^bind-key\s+(?:-r\s+)?-T\s+(\S+)/.exec(line)?.[1] ?? ""));
		// The client that shows Home, which the user has just used.
		const [home] = tagged("client")
			.filter(([, shows]) => shows === homePane)
			.sort((a, b) => Number(b[2]) - Number(a[2]));
		if (here && !home) throw new Error("No tmux client shows Home");
		return {
			window,
			pane: shownPane,
			active: active === "1",
			cwd,
			origin: tagged("origin").find(([, view]) => !view)?.[0],
			stale: [...tables].filter(table => table.startsWith(VIEW_PREFIX) && !sessions.has(table)),
			root: bindings.filter(line => /^bind-key\s+(?:-r\s+)?-T\s+root\s/.test(line)),
			home: home && { client: home[0]!, session: home[3]!, window: home[4]! },
		};
	}

	/** The key table of the view: the user's root table, so a view keeps their mouse and keys, and the way back. */
	#keyTable({ root, window, pane }: Facts, { back }: Seat): string {
		const table = `-T ${this.#name} `;
		return [
			...root.map(line => line.replace(/-T +root +/, table)),
			`bind-key ${table}${quote(BACK)} { ${back} }`,
			`bind-key ${table}MouseDown1StatusLeft { ${back} }`,
			`bind-key ${table}${SELECT_KEY} select-pane -t ${quote(`${this.#session}${window}.${pane}`)}`,
			"",
		].join("\n");
	}

	/** Home has the terminal: tmux attaches in it, nested when Home runs in another server. */
	#attachSeat(): Seat {
		// Killing the view ends nothing of the user's, and it is gone before tmux leaves the terminal to Home.
		const end = `kill-session -t ${quote(`=${this.#name}`)}`;
		return {
			// Its own active pane: what it shows of the window, the user's other terminals do not.
			flags: "active-pane",
			back: end,
			end,
			first: [],
			last: [["set-option", "-t", this.#session, "detach-on-destroy", "on"]],
		};
	}

	/** Home runs in this server: the client that shows it switches to the view and back. */
	#switchSeat({ active }: Facts, home: NonNullable<Facts["home"]>): Seat {
		const client = quote(home.client);
		const there = quote(`${home.session}:${home.window}`);
		const unflag = active ? "" : `refresh-client -t ${client} -f '!active-pane' ; `;
		return {
			flags: "active-pane,ignore-size,no-output",
			back: `${unflag}switch-client -c ${client} -t ${there}`,
			// tmux tells no client what a hook does, so the control client learns of it by being let go.
			end: `${unflag}switch-client -c ${client} -t ${there} ; detach-client -s ${quote(this.#session)}`,
			first: [
				// Home's own window too: when the opened one ends, the view shows Home until the client is back there.
				["link-window", "-d", "-s", home.window, "-t", this.#session],
			],
			// Only the client itself can choose its own pane, as it does with a key.
			last: active
				? [["switch-client", "-c", home.client, "-t", this.#session]]
				: [
						["refresh-client", "-t", home.client, "-f", "active-pane"],
						["switch-client", "-c", home.client, "-t", this.#session],
						["send-keys", "-K", "-c", home.client, SELECT_KEY],
					],
		};
	}

	/** Makes the view and puts a client in it, as one command line. */
	#commands({ window, pane, cwd, origin }: Facts, { flags, end, first, last }: Seat, keys: string): string[] {
		const session = this.#session;
		const set = (option: string, value: string) => ["set-option", "-t", session, option, value];
		const shown = `${session}${window}.${pane}`;
		const ended = quote(`#{&&:#{==:#{hook_window},${window}},#{!=:#{session_attached},0}}`);
		const made = quote("#{==:#{window_linked_sessions},1}");
		const linkMade = `link-window -d -s #{hook_window} -t ${quote(`${origin}:`)}`;
		return commandLine(
			// Fails, before anything is made, once the pane has left the window or the window has ended.
			["capture-pane", "-p", "-S", "0", "-E", "0", "-t", `${window}.${pane}`],
			["new-session", "-f", flags, "-s", this.#name, ...(cwd ? ["-c", tmuxLiteral(cwd)] : []), "--", "cat", "-"],
			set("destroy-unattached", "on"),
			set(VIEW_MARK, "1"),
			// In place of the window new-session had to make.
			["link-window", "-k", "-s", window, "-t", `${session}{start}`],
			// For the client making the view, whose active pane is its own.
			["select-pane", "-t", shown],
			...first,
			["source-file", keys],
			["set-option", "-F", "-t", session, "@omoi-status", "#{?#{==:#{status},off},,#{status-format}}"],
			set("status", "on"),
			set("status-position", "top"),
			set("status-format[0]", headerFormat(window)),
			...headerCommands(session, this.#header),
			set("key-table", this.#name),
			// A window the user makes in the view goes to the user's session.
			...(origin
				? [["set-hook", "-t", session, "window-linked", `if-shell -F ${made} { run-shell -C ${quote(linkMade)} }`]]
				: []),
			// The view ends with the window it opened, which tmux removes from it.
			["set-hook", "-t", session, "window-unlinked", `if-shell -F ${ended} { ${end} }`],
			...last,
		);
	}

	/** Attaches in this terminal until the user is back. */
	async #attach(commands: readonly string[]): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		// -u: an SSH connection often names no locale, and Home itself draws Unicode as well.
		const child = Bun.spawn([binary, "-u", ...this.#target.server.flags, ...commands], {
			stdin: "inherit",
			// tmux draws on the terminal of its stdin; what it says as it leaves stays off the screen.
			stdout: "pipe",
			stderr: "pipe",
			env: { ...Bun.env, TMUX: undefined, TMUX_PANE: undefined },
		});
		const [, stderr] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		// tmux reports on stderr only what failed before it attached.
		if (stderr.trim()) throw new Error(stderr.trim());
	}

	/** A control client makes the view and tells when the user's client leaves it. */
	async #switch(commands: readonly string[], client: string): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		const server = this.#target.server;
		const child = Bun.spawn([binary, "-u", ...server.flags, "-C", ...commands], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			await untilLeft(child.stdout, client, this.#name);
			// The user is elsewhere now, by their own choice: the end of the window must not take them back. The view
			// goes at once, which ends nothing of the user's.
			const unhooked = commandLine(
				["set-hook", "-u", "-t", this.#session, "window-unlinked"],
				["kill-session", "-t", `=${this.#name}`],
			);
			await tmux(server, unhooked).catch(error => logger.debug("Could not end a view", { error: String(error) }));
		} finally {
			// The control client goes, and with it the last client of the view.
			child.stdin.end();
			await child.exited;
		}
	}
}

/** Whether a line from a control client says that `client` left `view`, or that the view ended. */
function left(line: string, client: string, view: string): boolean {
	const [kind, ...words] = line.split(" ");
	switch (kind) {
		case "%exit":
			return true;
		case "%client-detached":
			return words[0] === client;
		case "%client-session-changed":
			return words[0] === client && words.slice(2).join(" ") !== view;
		case "%session-changed":
			// The view has ended, and tmux has put the control client in another session.
			return words.slice(1).join(" ") !== view;
	}
	return false;
}

/** Reads a control client until `client` leaves `view`, or the view or the server ends. */
async function untilLeft(stdout: ReadableStream<Uint8Array>, client: string, view: string): Promise<void> {
	// Released, not cancelled: a subprocess whose output was cancelled never tells that it exited.
	const reader = stdout.getReader();
	const decoder = new TextDecoder();
	let block: string[] = [];
	let buffered = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			buffered += decoder.decode(value, { stream: true });
			const lines = buffered.split("\n");
			buffered = lines.pop()!;
			for (const line of lines) {
				if (line.startsWith("%begin")) block = [];
				else if (line.startsWith("%error")) throw new Error(block.join("\n") || "tmux could not open the window");
				else if (!line.startsWith("%")) block.push(line);
				else if (left(line, client, view)) return;
			}
		}
	} finally {
		reader.releaseLock();
	}
}

class TmuxWorkspace implements Workspace {
	readonly #servers: readonly Server[];

	constructor(servers: readonly string[]) {
		const own = ownServer();
		const all = [...servers.map(serverOf), ...(own ? [own] : [])];
		this.#servers = all.filter((server, at) => all.findIndex(other => other.socket === server.socket) === at);
	}

	async windows(): Promise<TerminalWindow[]> {
		if (!$which("tmux")) return [];
		return (await Promise.all(this.#servers.map(server => this.#windowsOf(server)))).flat();
	}

	async #windowsOf(server: Server): Promise<TerminalWindow[]> {
		// A server that never ran has no socket; one that crashed leaves one that refuses.
		if (!fs.existsSync(server.socket)) return [];
		const listed = await tmux(server, ["list-panes", "-a", "-F", PANE_FORMAT + ROW.trimEnd()]).catch(error => {
			logger.debug("A tmux server did not list its windows", { server: server.name, error: String(error) });
			return "";
		});
		const panes = listed.split(ROW).filter(Boolean).map(paneOf);
		// Not the window Home runs in: opened, it would show Home inside Home.
		const own = ownServer()?.socket === server.socket ? Bun.env.TMUX_PANE : undefined;
		const homes = new Set(panes.filter(pane => pane.id === own).map(pane => pane.window));
		return windowsOf(
			server,
			panes.filter(pane => !homes.has(pane.window)),
		);
	}

	async picture(id: string): Promise<string[]> {
		const target = targetOf(id);
		// -N keeps the colored spaces at the end of a row, such as of a full-width bar.
		return rowsOf(await tmux(target.server, ["capture-pane", "-p", "-e", "-N", "-t", tmuxTarget(target)]));
	}

	open(id: string, header: WindowHeader): OpenWindow {
		return new View(targetOf(id), header);
	}

	async start(cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }> {
		// tmux would start in the home directory instead.
		if (!path.isAbsolute(cwd) || !(await fs.promises.stat(cwd).catch(() => undefined))?.isDirectory())
			throw new Error(`${cwd} is not a folder on this PC`);
		const server = this.#servers[0]!;
		const argv = command?.length ? ["--", ...loginShell(command)] : [];
		const format = "#{pid} #{window_id} #{pane_pid}";
		const options = ["-d", "-c", tmuxLiteral(cwd), "-P", "-F", format, ...argv].map(quote).join(" ");
		const scope = inService() ? $which("systemd-run") : null;
		const exists = `#{S:#{?#{==:#{session_name},${START_SESSION}},1,}}`;
		const started = await tmux(
			server,
			commandLine(
				// Starts the server, with the user's configuration, when it does not run; tmux runs the rest as one.
				["start-server"],
				[
					"if-shell",
					"-F",
					exists,
					`new-window -t ${quote(`=${START_SESSION}:`)} ${options}`,
					`new-session -s ${START_SESSION} ${START_SIZE} ${options}`,
				],
			),
			// Outside the service's control group, or stopping the service would end the server it started.
			scope ? [scope, "--user", "--scope", "--quiet", "--collect", "--"] : [],
		);
		const [pid = "", window = "", panePid] = started.trim().split(" ");
		if (!window.startsWith("@") || !(Number(panePid) > 0)) throw new Error("tmux did not start the terminal");
		return { id: `${server.name}.${pid}${window}`, pid: Number(panePid) };
	}

	async rename(id: string, name: string): Promise<void> {
		const target = targetOf(id);
		await onlyIfSame(target, `rename-window -t ${target.window} -- ${quote(tmuxLiteral(name))}`);
	}

	async close(id: string, panes?: readonly string[]): Promise<void> {
		const target = targetOf(id);
		const own = panes?.map(pane => {
			const of = targetOf(pane);
			if (
				of.server.socket !== target.server.socket ||
				of.pid !== target.pid ||
				of.window !== target.window ||
				!of.pane
			)
				throw new Error(`${pane} is no pane of ${id}`);
			return of.pane;
		});
		await onlyIfSame(target, `kill-window -t ${target.window}`, own);
	}
}

/**
 * The windows of the default tmux server, of the one this process runs in, and of the old server of the phone's
 * sessions; or of `servers`, by label as with `tmux -L` or by socket path. New windows go to the first.
 */
export function tmuxWorkspace(options: { servers?: readonly string[] } = {}): Workspace {
	return new TmuxWorkspace(options.servers ?? ["default", OLD_SERVER]);
}

/** The name a person gave the tmux window this process runs in. */
export async function ownWindowName(): Promise<string | undefined> {
	const server = ownServer();
	const pane = Bun.env.TMUX_PANE;
	if (!server || !pane || !$which("tmux")) return undefined;
	const format = ["#{automatic-rename}", "#{window_name}", "#{pane_current_command}"].join(FIELD);
	const shown = await tmux(server, ["display-message", "-p", "-t", pane, format]).catch(error => {
		logger.debug("Could not read the name of this tmux window", { error: String(error) });
		return "";
	});
	const [automaticRename = "", name = "", command = ""] = shown.trimEnd().split(FIELD);
	return personalName(automaticRename, name, command);
}
