/**
 * The terminals of this user in tmux. New windows go to the default server, as windows of the session `omoi`; Home
 * lists those of every server it knows.
 *
 * Opening a window makes a view: a session of its own, grouped with the window's session (`new-session -t`), that
 * shows the window under a line of Home's own. Killing a grouped session ends no window while another session of the
 * group holds it, so tmux destroys a view once no client looks at it unless it is the last of its group, and Home kills
 * those that tmux-resurrect brought back on the same terms.
 *
 * Listing, pictures and starting need tmux 3.1; opening needs 3.4, for `destroy-unattached keep-last`, and says so.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SgrState, sgrParams, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { $which, isEnoent, logger } from "@oh-my-pi/pi-utils";
// tmux reads single-quoted words as a POSIX shell does.
import { quotePosixArgument as quote } from "../utils/shell-quote";
import { BACK_KEY, type OpenWindow, type TerminalWindow, type WindowHeader, type Workspace } from "./workspace";

const TIMEOUT_MS = 5_000;
const MISSING =
	"Terminals here need tmux, which is not installed: install the tmux package, such as with `apt install tmux` or `brew install tmux`";
const OPENS_FROM = [3, 4] as const;
/** The session that holds the windows Home and the phone start. */
const START_SESSION = "omoi";
/** Where phones started sessions before they went to {@link START_SESSION}; listed while it runs. */
const OLD_SERVER = "omp-remote";
/** For a session nobody looks at yet: what runs in it lays out for a screen, not for 80x24. */
const START_SIZE = "-x 140 -y 45";
const VIEW_PREFIX = "omoi-view-";
/** The root table of the user with the way back added; the session option `key-table` of a view names it. */
const KEY_TABLE = "omoi";
const BACK = BACK_KEY.replace("ctrl+", "C-");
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

/** `value` as one argument on tmux's command line, which reads a trailing `;` as the end of a command. */
export function tmuxArgument(value: string): string {
	const trailingSemicolon = /(\\*);$/u.exec(value);
	if (!trailingSemicolon) return value;
	const backslashes = trailingSemicolon[1]!.length;
	return `${value.slice(0, -backslashes - 1)}${"\\".repeat(backslashes + 1)};`;
}

/** `text` shown as it is where tmux expands formats: names, start directories and the status line. */
export function tmuxLiteral(text: string): string {
	return text.replaceAll("#", "##");
}

interface Run {
	stdin?: string;
	/** Runs before tmux, such as `systemd-run`. */
	wrap?: readonly string[];
}

/** Several tmux commands as one command line, which tmux runs as one. */
function commandLine(...commands: readonly (readonly string[])[]): string[] {
	return commands.flatMap((command, at) => (at === 0 ? command : [";", ...command]));
}

/** Run one tmux command line on `server` and return what it prints. */
async function tmux(server: Server, args: readonly string[], { stdin, wrap = [] }: Run = {}): Promise<string> {
	const binary = $which("tmux");
	if (!binary) throw new Error(MISSING);
	// -u: names and pictures come through as UTF-8 whatever the locale of this process.
	const child = Bun.spawn([...wrap, binary, "-u", ...server.flags, ...args], {
		stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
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

/** The name a person gave a window. One that tmux names after whatever runs in it has none. */
function personalName(automaticRename: string, name: string, command: string): string | undefined {
	return automaticRename === "0" && name && name !== command ? name : undefined;
}

interface Pane {
	session: string;
	group: string;
	attached: string;
	groupSize: string;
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
	"#{session_attached}",
	"#{session_group_size}",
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
		attached,
		groupSize,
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
		attached,
		groupSize,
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

const isView = (pane: Pane) => pane.session.startsWith(VIEW_PREFIX);

/** Each window once, from a session of the user's where it has one: every session of a group lists it. */
function windowsOf(server: Server, panes: readonly Pane[]): TerminalWindow[] {
	const leads = new Map<string, Pane>();
	for (const pane of panes) {
		const lead = leads.get(pane.window);
		if (!lead || (isView(lead) && !isView(pane))) leads.set(pane.window, pane);
	}
	return [...leads.values()].map(lead => {
		const mine = panes.filter(pane => pane.window === lead.window && pane.session === lead.session);
		const active = mine.find(pane => pane.active === "1") ?? lead;
		return {
			id: `${server.name}${lead.window}`,
			group: lead.group || lead.session,
			index: Number(lead.index),
			name: personalName(lead.automaticRename, lead.name, active.command),
			// The shell the window started with waits for a command.
			command: active.command && active.command !== active.shell ? active.command : undefined,
			cwd: active.cwd,
			panes: mine.map(pane => ({ id: `${server.name}${pane.id}`, tty: pane.tty })),
			activeAt: Number(lead.activity) * 1000,
		};
	});
}

/**
 * Kills the views that no client looks at and whose group holds their windows elsewhere: a crash or tmux-resurrect
 * left them. tmux checks both again as it kills, so this ends nothing.
 */
function killLeftovers(server: Server, panes: readonly Pane[]): void {
	const idle = panes.filter(pane => isView(pane) && pane.attached === "0" && Number(pane.groupSize) > 1);
	const kills = [...new Set(idle.map(pane => pane.session))].map(view => [
		"if-shell",
		"-F",
		"-t",
		`=${view}:`,
		"#{&&:#{==:#{session_attached},0},#{>:#{session_group_size},1}}",
		`kill-session -t ${quote(`=${view}`)}`,
	]);
	if (kills.length === 0) return;
	tmux(server, commandLine(...kills)).catch(error =>
		logger.warn("Could not remove a leftover tmux view", { error: String(error) }),
	);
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

/** The server of a window or pane id, and the id tmux has for it, such as `@3` or `%7`. */
function splitId(id: string): { server: Server; target: string } {
	const match = /^(.+)([@%]\d+)$/.exec(id);
	if (!match) throw new Error(`${id} names no tmux window or pane`);
	return { server: serverOf(match[1]!), target: match[2]! };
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

/** The commands that draw the line above a view, as the user's own status line would be drawn. */
function headerCommands(target: string, { title, detail, news, colors }: WindowHeader): string[][] {
	const text = (value: string) => tmuxLiteral(value.replace(/[\x00-\x1f\x7f]+/g, " "));
	const format = [
		// Runs what the user's own status line runs, such as the saves of tmux-continuum, and shows none of it.
		"#{?#{E:@omoi-status},,}",
		`#[range=left]#[fg=${colors.accent},bold] ← omoi #[norange]`,
		// The title and the detail give way first when the line is short.
		`#[fg=${colors.soft},nobold]#[list=on align=left]#[list=left-marker]#[list=right-marker]…#[list=on]`,
		`#[fg=${colors.ink},bold] ${text(title)}#[nobold]`,
		detail ? `#[fg=${colors.soft}]  ${text(detail)}` : "",
		"#[nolist align=right]  ",
		news ? `#[fg=${colors.accent}]${text(news)}  ` : "",
		`#[fg=${colors.soft}]${BACK_KEY} `,
	].join("");
	return [
		["set-option", "-t", target, "status-style", `bg=${colors.ground},fg=${colors.ink}`],
		["set-option", "-t", target, "status-format[0]", tmuxArgument(format)],
	];
}

function versionAtLeast(version: string, [major, minor]: readonly [number, number]): boolean {
	const [, a, b] = /(\d+)\.(\d+)/.exec(version) ?? [];
	return Number(a) > major || (Number(a) === major && Number(b) >= minor);
}

/** The window a view shows, and the pane of it the user asked for. */
interface Opening {
	window: string;
	pane?: string;
}

/** How a view gets its client, and how that client comes back. */
interface Seat {
	/** Flags of the client that makes the view. */
	flags: readonly string[];
	/** Commands that take the client back once the window has ended. */
	back: string;
	/** Commands that end making the view. */
	last: readonly string[][];
}

class View implements OpenWindow {
	readonly closed: Promise<void>;
	readonly #server: Server;
	readonly #name = `${VIEW_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
	readonly #target = `=${this.#name}:`;
	#header: WindowHeader;
	#done = false;

	/** Opens the window `target` names, or the window of the pane it names. */
	constructor(server: Server, target: string, header: WindowHeader) {
		this.#server = server;
		this.#header = header;
		this.closed = this.#run(target).finally(() => {
			this.#done = true;
		});
	}

	show(header: WindowHeader): void {
		this.#header = header;
		if (this.#done) return;
		tmux(this.#server, commandLine(...headerCommands(this.#target, header))).catch(error =>
			logger.debug("Could not change the line above a tmux window", { error: String(error) }),
		);
	}

	async #run(target: string): Promise<void> {
		const pane = Bun.env.TMUX_PANE;
		const here = pane !== undefined && ownServer()?.socket === this.#server.socket;
		const clients = ["list-clients", "-F", ["#{client_name}", "#{pane_id}", "#{client_activity}"].join(FIELD)];
		const facts = ["display-message", "-p", "-t", target, ["#{version}", "#{window_id}"].join(FIELD)];
		const shown = await tmux(this.#server, here ? commandLine(facts, clients) : facts);
		const [first = "", ...listed] = shown.trimEnd().split("\n");
		const [running = "", window = ""] = first.split(FIELD);
		if (!versionAtLeast(running, OPENS_FROM))
			throw new Error(`Opening a window needs tmux ${OPENS_FROM.join(".")} or newer; this PC has tmux ${running}`);
		await this.#bindKeys();
		const opening = { window, pane: target.startsWith("%") ? target : undefined };
		if (!here) return this.#attach(opening);
		// The client that shows Home, which the user has just used.
		const [client] = listed
			.map(line => line.split(FIELD))
			.filter(([, shows]) => shows === pane)
			.sort((a, b) => Number(b[2]) - Number(a[2]))
			.map(([name]) => name);
		if (!client) throw new Error("No tmux client shows Home");
		return this.#switch(opening, client);
	}

	/** Copies the user's root table, so a view keeps their mouse and keys, and adds the way back. */
	async #bindKeys(): Promise<void> {
		const root = await tmux(this.#server, ["list-keys", "-T", "root"]);
		const copy = root.replace(/^bind-key( +-r)? +-T +root /gm, `bind-key$1 -T ${KEY_TABLE} `);
		// From a view Home switched to, back is where the client came from; from an attached view, out of tmux.
		const back = ["if-shell", "-F", "#{@omoi-switch}", "switch-client -l", "detach-client"];
		const keys = commandLine(
			// The table must exist to be emptied.
			["bind-key", "-T", KEY_TABLE, BACK, "detach-client"],
			["unbind-key", "-a", "-T", KEY_TABLE],
			["source-file", "-"],
			["bind-key", "-T", KEY_TABLE, BACK, ...back],
			["bind-key", "-T", KEY_TABLE, "MouseDown1StatusLeft", ...back],
		);
		await tmux(this.#server, keys, { stdin: copy });
	}

	/** Makes the view and puts a client in it, as one command line. */
	#commands({ window, pane }: Opening, { flags, back, last }: Seat): string[] {
		const target = this.#target;
		const set = (option: string, value: string) => ["set-option", "-t", target, option, value];
		// The view follows the user's own window switching; when its window ends, the user comes back instead.
		const followed = quote("#{W:#{?#{==:#{window_id},#{@omoi-window}},1,}}");
		const hook = `if-shell -F ${followed} { set-option -F @omoi-window ${quote("#{window_id}")} } { ${back} }`;
		return commandLine(
			// Before new-session, which makes a new group of that name when no session has the window.
			["has-session", "-t", window],
			...(pane ? [["select-pane", "-t", pane]] : []),
			["new-session", ...flags, "-t", window, "-s", this.#name],
			set("destroy-unattached", "keep-last"),
			["select-window", "-t", `${target}${window}`],
			["set-option", "-F", "-t", target, "@omoi-status", "#{?#{==:#{status},off},,#{status-format}}"],
			set("status", "on"),
			set("status-position", "top"),
			set("key-table", KEY_TABLE),
			set("@omoi-window", window),
			["set-hook", "-t", target, "session-window-changed", hook],
			...headerCommands(target, this.#header),
			...last,
		);
	}

	/** Home has the terminal: tmux attaches in it, nested when Home runs in another server, until the user is back. */
	async #attach(opening: Opening): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		const commands = this.#commands(opening, {
			flags: [],
			// Killing the view leaves its window drawn as it was; detaching would draw the neighbour first.
			back: `if-shell -F ${quote("#{>:#{session_group_size},1}")} { kill-session -t ${quote(`=${this.#name}`)} } { detach-client -s ${quote(this.#target)} }`,
			last: [["set-option", "-t", this.#target, "detach-on-destroy", "on"]],
		});
		// -u: an SSH connection often names no locale, and Home itself draws Unicode as well.
		const child = Bun.spawn([binary, "-u", ...this.#server.flags, ...commands], {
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

	/** Home runs in this server: its client switches to the view, and a control client tells when it leaves. */
	async #switch(opening: Opening, client: string): Promise<void> {
		const binary = $which("tmux");
		if (!binary) throw new Error(MISSING);
		const commands = this.#commands(opening, {
			flags: ["-f", "ignore-size,no-output"],
			// tmux tells no client what commands of a hook do, so the control client is told by being let go.
			back: `switch-client -c ${quote(client)} -l ; detach-client -s ${quote(this.#target)}`,
			last: [
				["set-option", "-t", this.#target, "@omoi-switch", "1"],
				["set-option", "-t", this.#target, "detach-on-destroy", "off"],
				["switch-client", "-c", client, "-t", this.#target],
			],
		});
		const child = Bun.spawn([binary, "-u", ...this.#server.flags, "-C", ...commands], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			await untilLeft(child.stdout, client, this.#name);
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
	let block: string[] = [];
	let buffered = "";
	const decoder = new TextDecoder();
	for await (const chunk of stdout) {
		buffered += decoder.decode(chunk, { stream: true });
		const lines = buffered.split("\n");
		buffered = lines.pop()!;
		for (const line of lines) {
			if (line.startsWith("%begin")) block = [];
			else if (line.startsWith("%error")) throw new Error(block.join("\n") || "tmux could not open the window");
			else if (!line.startsWith("%")) block.push(line);
			else if (left(line, client, view)) return;
		}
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
		killLeftovers(server, panes);
		// Not the window Home runs in: opened, it would show Home inside Home.
		const own = ownServer()?.socket === server.socket ? Bun.env.TMUX_PANE : undefined;
		const homes = new Set(panes.filter(pane => pane.id === own).map(pane => pane.window));
		return windowsOf(
			server,
			panes.filter(pane => !homes.has(pane.window)),
		);
	}

	async picture(id: string): Promise<string[]> {
		const { server, target } = splitId(id);
		// -N keeps the colored spaces at the end of a row, such as of a full-width bar.
		return rowsOf(await tmux(server, ["capture-pane", "-p", "-e", "-N", "-t", target]));
	}

	open(id: string, header: WindowHeader): OpenWindow {
		const { server, target } = splitId(id);
		return new View(server, target, header);
	}

	async start(cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }> {
		const server = this.#servers[0]!;
		const argv = command?.length ? ["--", ...loginShell(command)] : [];
		const options = ["-d", "-c", tmuxLiteral(cwd), "-P", "-F", "#{window_id} #{pane_pid}", ...argv]
			.map(quote)
			.join(" ");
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
			{ wrap: scope ? [scope, "--user", "--scope", "--quiet", "--collect", "--"] : [] },
		);
		const [window = "", pid] = started.trim().split(" ");
		if (!window.startsWith("@") || !(Number(pid) > 0)) throw new Error("tmux did not start the terminal");
		return { id: `${server.name}${window}`, pid: Number(pid) };
	}

	async rename(id: string, name: string): Promise<void> {
		const { server, target } = splitId(id);
		await tmux(server, ["rename-window", "-t", target, "--", tmuxArgument(tmuxLiteral(name))]);
	}

	async close(id: string): Promise<void> {
		const { server, target } = splitId(id);
		await tmux(server, ["kill-window", "-t", target]);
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
