/**
 * The terminals of this user in tmux. New windows go to the default server, as windows of the session `omoi`; Home
 * lists those of every server it knows.
 *
 * Opening a window makes a view: a session of its own, marked by the option `@omoi-view`, into which only that window
 * is linked, with a line of Home's own at the top. Home attaches to it on a PTY of its own and keeps the way back to
 * itself (see `pty-client.ts`), so nothing of the user's sessions, keys or hooks changes. A window the user makes in a
 * view is linked into the session the opened window came from before the view goes; a view is killed only when every
 * window in it lives on elsewhere.
 *
 * Listing, pictures and starting need tmux 3.1; opening needs 3.2, for the client flag `active-pane`, and says so.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SgrState, sgrParams, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { $which, isEnoent, logger } from "@oh-my-pi/pi-utils";
// tmux reads single-quoted words as a POSIX shell does.
import { quotePosixArgument as quote } from "../utils/shell-quote";
import { PtyClient } from "./pty-client";
import { BACK_KEY, type OpenWindow, type TerminalWindow, type WindowHeader, type Workspace } from "./workspace";

const TIMEOUT_MS = 5_000;
const MISSING =
	"Terminals here need tmux, which is not installed: install the tmux package, such as with `apt install tmux` or `brew install tmux`";
const CHANGED = "This window has closed or changed since Home showed it";
const OPENS_FROM = [3, 2] as const;
/** The session that holds the windows Home and the phone start, and those views alone held. */
const START_SESSION = "omoi";
/** Where phones started sessions before they went to {@link START_SESSION}; listed while it runs. */
const OLD_SERVER = "omp-remote";
/** For a session nobody looks at yet: what runs in it lays out for a screen, not for 80x24. */
const START_SIZE = "-x 140 -y 45";
/** How long the panes of a server tmux-continuum restores must stay as they are before a new window goes in. */
const STILL_MS = 2_000;
const RESTORE_CAP_MS = 20_000;
/** Marks a view; its options hold the sessions its window came from, and the pane its window had zoomed. */
const VIEW_MARK = "@omoi-view";
const ORIGIN = "@omoi-origin";
const ZOOMED = "@omoi-zoomed";
const VIEW_PREFIX = "omoi-view-";
/** What tmux prints, in place of making a view, when the window is not the one Home listed. */
const REFUSED = "omoi-refused";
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

/** Whether tmux, given `target`, finds the very window or pane of `target` on the server it was listed on. */
function sameFormat(target: Target): string {
	const same = [`#{==:#{pid},${target.pid}}`, `#{==:#{window_id},${target.window}}`];
	if (target.pane) same.push(`#{==:#{pane_id},${target.pane}}`);
	return same.reduce((all, one) => `#{&&:${all},${one}}`);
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

/** Commands as one string, as `if-shell` takes them. */
function commandText(...commands: readonly (readonly string[])[]): string {
	return commands.map(command => command.map(quote).join(" ")).join(" ; ");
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
 * Runs `act` if `target` still is what Home listed, with exactly `panes` when they are given. tmux checks and acts
 * as one, and says `done` when it did.
 */
async function onlyIfSame(target: Target, act: string, panes?: readonly string[]): Promise<void> {
	const same = sameFormat(target);
	const condition = panes ? `#{&&:${same},#{==:#{P:#{pane_id} },${panes.map(pane => `${pane} `).join("")}}}` : same;
	const said = await tmux(target.server, [
		"if-shell",
		"-F",
		"-t",
		tmuxTarget(target),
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

/** A window linked into a session, and whether that session is a view. */
interface Link {
	window: string;
	session: string;
	view: boolean;
}

/** The windows of the view `view` that no session but views holds. */
function orphansOf(links: readonly Link[], view: string): string[] {
	const shown = new Set(links.filter(link => link.session === view).map(link => link.window));
	return [...shown].filter(window => !links.some(link => link.window === window && !link.view));
}

/** Every link of every window of `server`, read as one with `more`. */
async function linksOf(server: Server, ...more: string[][]): Promise<{ links: Link[]; more: string[] }> {
	const listed = await tmux(
		server,
		commandLine(
			["list-windows", "-a", "-F", ["link", "#{window_id}", "#{session_name}", `#{${VIEW_MARK}}`].join(FIELD)],
			...more,
		),
	);
	const lines = listed.split("\n").filter(Boolean);
	const links = lines
		.filter(line => line.startsWith(`link${FIELD}`))
		.map(line => {
			const [, window = "", session = "", view = ""] = line.split(FIELD);
			return { window, session, view: view !== "" };
		});
	return { links, more: lines.filter(line => !line.startsWith(`link${FIELD}`)) };
}

/**
 * Links every window that only views hold, of the view `view`, into the first session of the user's its window came
 * from, or into {@link START_SESSION} once none is left; and says whether every window in the view now lives on
 * elsewhere.
 */
async function preserve(server: Server, view: string): Promise<boolean> {
	return keep(server, view).catch(error => {
		logger.debug("Could not keep the windows of a view", { view, error: String(error) });
		return false;
	});
}

async function keep(server: Server, view: string): Promise<boolean> {
	const sessions = [
		"list-sessions",
		"-F",
		["session", "#{session_id}", "#{session_name}", `#{${VIEW_MARK}}`].join(FIELD),
	];
	const origins = ["display-message", "-p", "-t", `=${view}:`, `#{?#{==:#{session_name},${view}},#{${ORIGIN}},}`];
	const { links, more } = await linksOf(server, sessions, origins);
	const orphans = orphansOf(links, view);
	if (orphans.length === 0) return true;
	const users = new Map(
		more
			.filter(line => line.startsWith(`session${FIELD}`))
			.map(line => line.split(FIELD))
			.filter(([, , , view]) => !view)
			.map(([, id = "", name = ""]) => [id, name]),
	);
	const came = more.find(line => !line.startsWith(`session${FIELD}`)) ?? "";
	const into = came.split(" ").find(id => users.has(id)) ?? [...users].find(([, name]) => name === START_SESSION)?.[0];
	const link = (window: string, session: string) => ["link-window", "-d", "-s", window, "-t", `${session}:`];
	const linking = into
		? commandLine(...orphans.map(window => link(window, into)))
		: // No session of the user's is left: one is made for them, in place of the window new-session must make.
			commandLine(
				["new-session", "-d", "-s", START_SESSION, ...START_SIZE.split(" "), "--", "cat", "-"],
				["link-window", "-k", "-s", orphans[0]!, "-t", `=${START_SESSION}:{start}`],
				...orphans.slice(1).map(window => link(window, `=${START_SESSION}`)),
			);
	await tmux(server, linking);
	return orphansOf((await linksOf(server)).links, view).length === 0;
}

/** Kills the view if no client is in it, and zooms its window's pane again if the view had to unzoom it. */
async function endView(server: Server, view: string, zoomed: string): Promise<void> {
	const kill = [
		"if-shell",
		"-F",
		"-t",
		`=${view}:`,
		"#{==:#{session_attached},0}",
		`kill-session -t ${quote(`=${view}`)}`,
	];
	const rezoom = ["if-shell", "-F", "-t", zoomed, "#{==:#{window_zoomed_flag},0}", `resize-pane -Z -t ${zoomed}`];
	await tmux(server, zoomed ? commandLine(kill, rezoom) : kill).catch(error =>
		logger.debug("Could not end a view", { error: String(error) }),
	);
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
	const set = (option: string, value: string) => ["set-option", "-t", session, "--", option, value];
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

let version: Promise<string> | undefined;

/** Opening needs flags of tmux 3.2: older ones would fail with messages of their own. */
async function checkVersion(binary: string): Promise<void> {
	version ??= new Response(Bun.spawn([binary, "-V"], { stdout: "pipe", stderr: "ignore" }).stdout).text();
	const running = (await version).trim();
	const [, major = "", minor = ""] = /(\d+)\.(\d+)/.exec(running) ?? [];
	const [wantMajor, wantMinor] = OPENS_FROM;
	if (Number(major) > wantMajor || (Number(major) === wantMajor && Number(minor) >= wantMinor)) return;
	throw new Error(
		`Opening a window needs tmux ${OPENS_FROM.join(".")} or newer; this PC has ${running || "an unknown tmux"}`,
	);
}

class View implements OpenWindow {
	readonly closed: Promise<void>;
	readonly #target: Target;
	readonly name = `${VIEW_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
	/** The view, as tmux commands name it. */
	readonly #session = `=${this.name}:`;
	#header: WindowHeader;
	#done = false;

	constructor(target: Target, header: WindowHeader) {
		this.#target = target;
		this.#header = header;
		this.closed = this.#run().finally(() => {
			this.#done = true;
		});
	}

	get server(): Server {
		return this.#target.server;
	}

	show(header: WindowHeader): void {
		this.#header = header;
		if (this.#done) return;
		const commands = headerCommands(this.#session, header).map(command => command.map(tmuxArgument));
		tmux(this.server, commandLine(...commands)).catch(error =>
			logger.debug("Could not change the line above a tmux window", { error: String(error) }),
		);
	}

	async #run(): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		await checkVersion(binary);
		const client = new PtyClient([binary, "-u", ...this.server.flags, ...this.#making()], Bun.env, () =>
			this.#shows(client.pid),
		);
		const left = await Promise.race([client.back.then(() => true), client.exited.then(() => false)]).catch(error => {
			throw error instanceof Error && error.message === REFUSED ? new Error(CHANGED) : error;
		});
		const [kept, leaving] = await Promise.all([preserve(this.server, this.name), this.#leaving(client.pid)]);
		if (left && leaving.client) {
			// Not `[detached]` or `[exited]` on the terminal: the client gives way to `true`.
			await tmux(this.server, ["detach-client", "-E", "true", "-t", leaving.client]);
			await client.exited;
		}
		// Nothing that lives only here ends: what could not be kept stays for tidy().
		if (kept) await endView(this.server, this.name, leaving.zoomed);
	}

	/** What tmux runs on Home's PTY: the view is made, if the window is still the one Home listed, and the client attaches to it at once. */
	#making(): string[] {
		const { window, pane } = this.#target;
		const view = this.#session;
		const set = (option: string, value: string) => ["set-option", "-t", view, option, value];
		const setFrom = (option: string, format: string) => ["set-option", "-F", "-t", view, option, format];
		// The sessions of the user's that hold the window, before the view does.
		const origins = `#{S:#{?#{${VIEW_MARK}},,#{?#{W:#{?#{==:#{window_id},${window}},1,}},#{session_id} ,}}}`;
		const making = commandText(
			// Its client's active pane is its own: what it shows of the window, the user's other terminals do not.
			["new-session", "-f", "active-pane", "-s", this.name, "--", "cat", "-"],
			setFrom(ORIGIN, origins),
			set(VIEW_MARK, "1"),
			set("detach-on-destroy", "on"),
			// In place of the window new-session had to make.
			["link-window", "-k", "-s", window, "-t", `${view}{start}`],
			// A window the user makes in the view starts in the folder of this one.
			["attach-session", "-t", `=${this.name}`, "-c", "#{pane_current_path}"],
			setFrom(ZOOMED, "#{?window_zoomed_flag,#{pane_id},}"),
			...(pane ? [["select-pane", "-t", `${view}${window}.${pane}`]] : []),
			setFrom("@omoi-status", "#{?#{==:#{status},off},,#{status-format}}"),
			set("status", "on"),
			set("status-position", "top"),
			set("status-format[0]", headerFormat(window)),
			...headerCommands(view, this.#header),
		);
		return [
			"if-shell",
			"-F",
			"-t",
			tmuxTarget(this.#target),
			sameFormat(this.#target),
			making,
			`display-message -p ${REFUSED}`,
		];
	}

	/** The name tmux has for Home's client, and the pane the view had to unzoom. */
	async #leaving(pid: number): Promise<{ client?: string; zoomed: string }> {
		const own = (format: string) => `#{?#{==:#{session_name},${this.name}},${format},}`;
		const shown = await tmux(
			this.server,
			commandLine(
				["list-clients", "-F", ["#{client_pid}", "#{client_name}"].join(FIELD)],
				["display-message", "-p", "-t", this.#session, own(`#{${ZOOMED}}`)],
			),
		).catch(() => "");
		const lines = shown.trimEnd().split("\n");
		const zoomed = lines.at(-1) ?? "";
		const client = lines.map(line => line.split(FIELD)).find(([owner]) => Number(owner) === pid)?.[1];
		return { client, zoomed: zoomed.includes(FIELD) ? "" : zoomed };
	}

	/** Whether Home's client still shows the view. */
	async #shows(pid: number): Promise<boolean> {
		const clients = await tmux(this.server, ["list-clients", "-F", ["#{client_pid}", "#{session_name}"].join(FIELD)]);
		return clients.split("\n").some(line => line === `${pid}${FIELD}${this.name}`);
	}
}

/** Until tmux-continuum is done restoring: the panes of the server stay as they are for {@link STILL_MS}. */
async function restored(server: Server): Promise<void> {
	const until = Date.now() + RESTORE_CAP_MS;
	let panes = "";
	let since = Date.now();
	while (Date.now() < until && Date.now() - since < STILL_MS) {
		await Bun.sleep(250);
		const now = await tmux(server, ["list-panes", "-a", "-F", "#{pane_id}"]);
		if (now === panes) continue;
		panes = now;
		since = Date.now();
	}
}

class TmuxWorkspace implements Workspace {
	readonly #servers: readonly Server[];
	/** The views this Home has open: while one is, each listing links what the user made in it into its session. */
	readonly #views = new Set<View>();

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
		const links = panes.map(pane => ({ window: pane.window, session: pane.session, view: pane.view !== "" }));
		for (const view of this.#views)
			if (view.server.socket === server.socket && orphansOf(links, view.name).length > 0)
				await preserve(server, view.name);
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
		const capture = `capture-pane -p -e -N -t ${tmuxTarget(target)}`;
		const captured = await tmux(target.server, [
			"if-shell",
			"-F",
			"-t",
			tmuxTarget(target),
			sameFormat(target),
			capture,
		]);
		if (!captured) throw new Error(CHANGED);
		return rowsOf(captured);
	}

	open(id: string, header: WindowHeader): OpenWindow {
		const view = new View(targetOf(id), header);
		this.#views.add(view);
		view.closed.finally(() => this.#views.delete(view)).catch(() => undefined);
		return view;
	}

	/** Keeps what views left behind by a Home that ended without coming back, and ends those views. */
	async tidy(): Promise<void> {
		if (!$which("tmux")) return;
		for (const server of this.#servers) {
			if (!fs.existsSync(server.socket)) continue;
			const listed = await tmux(server, [
				"list-sessions",
				"-F",
				["#{session_name}", `#{${VIEW_MARK}}`, "#{session_attached}"].join(FIELD),
			]).catch(() => "");
			const idle = listed
				.split("\n")
				.map(line => line.split(FIELD))
				.filter(([, view, attached]) => view && attached === "0")
				.map(([name]) => name!);
			for (const view of idle) if (await preserve(server, view)) await endView(server, view, "");
		}
	}

	async start(cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }> {
		// tmux would start in the home directory instead.
		if (!path.isAbsolute(cwd) || !(await fs.promises.stat(cwd).catch(() => undefined))?.isDirectory())
			throw new Error(`${cwd} is not a folder on this PC`);
		const server = this.#servers[0]!;
		const scope = inService() ? $which("systemd-run") : null;
		// Outside the service's control group, or stopping the service would end the server it started.
		const wrap = scope ? [scope, "--user", "--scope", "--quiet", "--collect", "--"] : [];
		const running = await tmux(server, ["display-message", "-p", "#{pid}"]).then(
			() => true,
			() => false,
		);
		// A server that starts now loads the user's configuration; tmux-continuum restores a second later, and would
		// take a window of the same session name and index for its own.
		const placeholder = `${START_SESSION}-start-${crypto.randomUUID().slice(0, 8)}`;
		if (!running) {
			const make = ["new-session", "-d", "-s", placeholder, "--", "cat", "-"];
			const restores = await tmux(server, commandLine(make, ["show-options", "-gqv", "@continuum-restore"]), wrap);
			if (restores.trim() === "on") await restored(server);
		}
		try {
			return await this.#startWindow(server, cwd, command);
		} finally {
			if (!running)
				await tmux(server, ["kill-session", "-t", `=${placeholder}`]).catch(error =>
					logger.debug("Could not remove the session that started tmux", { error: String(error) }),
				);
		}
	}

	async #startWindow(server: Server, cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }> {
		const argv = command?.length ? ["--", ...loginShell(command)] : [];
		const options = ["-d", "-c", tmuxLiteral(cwd), "-P", "-F", "#{pid} #{window_id} #{pane_pid}", ...argv];
		const exists = `#{S:#{?#{==:#{session_name},${START_SESSION}},1,}}`;
		const started = await tmux(server, [
			"if-shell",
			"-F",
			exists,
			commandText(["new-window", "-t", `=${START_SESSION}:`, ...options]),
			commandText(["new-session", "-s", START_SESSION, ...START_SIZE.split(" "), ...options]),
		]);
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
		await onlyIfSame({ ...target, pane: undefined }, `kill-window -t ${target.window}`, own);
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
