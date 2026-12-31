/**
 * The terminals of this user in tmux. Home lists the windows of every server it knows, and starts each new terminal
 * in a session of its own on the default server.
 *
 * Opening a window shows it within Home (`tmux-window.ts`): a client of tmux in control mode brings what its panes
 * write, and what the user types goes each to the pane it was meant for. Nothing of Home's stays on the server, but the
 * size it gives a window while it is open, marked so that a Home which ended without putting it back has it put back by
 * the next.
 *
 * Listing, pictures and starting need tmux 3.1; opening needs 3.2, and says so.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { SgrState, sgrParams, tokens } from "@oh-my-pi/pi-tui/text/ansi";
import { $which, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { bufferOwner, inputFolder } from "./tmux-input";
import { SIZED_BY, SIZED_LAYOUT, SIZER, unlayout, unsizing } from "./tmux-size";
import { type TmuxWindow, TmuxWindows, type WindowView } from "./tmux-window";
import {
	ChangedError,
	commandLine,
	FolderError,
	idOf,
	ownServer,
	quote,
	recordFormat,
	recordsOf,
	type Server,
	sameFormat,
	serverOf,
	socketFolder,
	type Target,
	targetOf,
	tmux,
	tmuxArgument,
	tmuxLiteral,
	tmuxTarget,
} from "./tmux-server";
import type { OpenWindow, PaneRef, PassCopy, TerminalPane, TerminalWindow, WindowPort, Workspace } from "./workspace";

/** Begins the name of each session Home and the phone start. */
const START_SESSION = "omoi";
/** Where phones started sessions before; listed while it runs. */
const OLD_SERVER = "omp-remote";
/** For a session nobody looks at yet: what runs in it lays out for a screen, not for 80x24. */
const START_SIZE = "-x 140 -y 45";

/**
 * Runs `act` if `target` still is what Home listed, with exactly `panes` when they are given, each with its process.
 * tmux checks and acts as one, and says `done` when it did.
 */
async function onlyIfSame(
	target: Target,
	act: string,
	panes?: readonly { pane: string; pid: number }[],
): Promise<void> {
	// As many panes, each of them there; tmux lists panes in an order of its own, not in that of the window.
	const named = new Set(panes?.map(({ pane, pid }) => `${pane}=${pid}`));
	const each = [...named].map(pane => `#{m:* ${pane} *, #{P:#{pane_id}=#{pane_pid} }}`);
	const count = panes ? [`#{==:#{window_panes},${named.size}}`] : [];
	const condition = [sameFormat(target), ...count, ...each].reduce((all, one) => `#{&&:${all},${one}}`);
	const said = await tmux(target.server, [
		"if-shell",
		"-F",
		"-t",
		tmuxTarget(target),
		condition,
		`${act} ; display-message -p done`,
	]);
	if (said.trim() !== "done") throw new ChangedError();
}

/** The name a person gave a window. One that tmux names after whatever runs in it has none. */
function personalName(automaticRename: string, name: string, command: string): string | undefined {
	return automaticRename === "0" && name && name !== command ? name : undefined;
}

interface Pane {
	sessionId: string;
	session: string;
	group: string;
	pid: string;
	window: string;
	index: string;
	automaticRename: string;
	name: string;
	layout: string;
	activity: string;
	active: string;
	command: string;
	shell: string;
	cwd: string;
	tty: string;
	id: string;
	process: string;
}

/** What {@link paneOf} reads, in its order. */
const PANE_FORMAT = recordFormat([
	"session_id",
	"session_name",
	"session_group",
	"pid",
	"window_id",
	"window_index",
	"automatic-rename",
	"window_name",
	"window_layout",
	"window_activity",
	"pane_active",
	"pane_current_command",
	"default-shell",
	"pane_current_path",
	"pane_tty",
	"pane_id",
	"pane_pid",
]);

function paneOf(record: readonly string[]): Pane {
	const [
		sessionId = "",
		session = "",
		group = "",
		pid = "",
		window = "",
		index = "",
		automaticRename = "",
		name = "",
		layout = "",
		activity = "",
		active = "",
		command = "",
		shell = "",
		cwd = "",
		tty = "",
		id = "",
		process = "",
	] = record;
	return {
		sessionId,
		session,
		group,
		pid,
		window,
		index,
		automaticRename,
		name,
		layout,
		activity,
		active,
		command,
		shell: path.basename(shell),
		cwd,
		tty,
		id,
		process,
	};
}

/** Each window once, from the first session that holds it: a group lists it again for each of its sessions. */
function windowsOf(server: Server, panes: readonly Pane[]): TerminalWindow[] {
	const leads = new Map<string, Pane>();
	for (const pane of panes) if (!leads.has(pane.window)) leads.set(pane.window, pane);
	return [...leads.values()].map(lead => {
		const serverName = `${server.name}.${lead.pid}`;
		const id = idOf({ server, pid: lead.pid, window: lead.window });
		const mine = panes.filter(pane => pane.window === lead.window && pane.session === lead.session);
		const active = mine.find(pane => pane.active === "1") ?? lead;
		return {
			id,
			server: serverName,
			session: lead.sessionId,
			group: lead.group || lead.session,
			index: Number(lead.index),
			name: personalName(lead.automaticRename, lead.name, active.command),
			// The shell the window started with waits for a command.
			command: active.command && active.command !== active.shell ? active.command : undefined,
			cwd: active.cwd,
			panes: mine.map(pane => ({
				id: idOf({ server, pid: lead.pid, window: lead.window, pane: pane.id }),
				tty: pane.tty,
				pid: Number(pane.process),
				active: pane === active,
			})),
			layout: lead.layout,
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

/**
 * Whether a process of the control groups `cgroup`, as /proc/self/cgroup lists them, runs in a service of the user's
 * own systemd, `uid`'s: its stop would end a tmux server the process starts, which a scope of that systemd keeps.
 * A service of the system's, such as a CI runner, has no systemd of the user's to start a scope in.
 */
export function inUserService(cgroup: string, uid: number): boolean {
	const unit = new RegExp(`/user@${uid}\\.service/(.+/)?[^/]+\\.service$`);
	return cgroup.split("\n").some(line => unit.test(line));
}

/** The control groups of this process; none where there are none to read, as on macOS. */
function ownCgroup(): string {
	try {
		return fs.readFileSync("/proc/self/cgroup", "utf8").trimEnd();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

/** What stands at `socket`, told apart from what a server makes there next; nothing where nothing is. */
async function socketMade(socket: string): Promise<string | undefined> {
	const made = await fs.promises.stat(socket).catch(() => undefined);
	return made && `${made.ino} ${made.ctimeMs}`;
}

/**
 * Whether a call at `socket` is refused, as at one that a server which crashed or was killed left: no server is
 * there. A call that fails otherwise, as on a full backlog, tells nothing of the server.
 */
function isRefused(socket: string): Promise<boolean> {
	return Bun.connect({ unix: socket, socket: { data() {} } }).then(
		client => {
			client.end();
			return false;
		},
		(error: unknown) => error instanceof Error && "code" in error && error.code === "ECONNREFUSED",
	);
}

/** `command` through the user's login shell, so that it finds the PATH of their terminal. */
function loginShell(command: readonly string[]): string[] {
	const shell = /\/(ba|z)?sh$/.test(Bun.env.SHELL ?? "") ? Bun.env.SHELL! : "/bin/sh";
	return [shell, "-lic", 'exec "$@"', path.basename(command[0]!), ...command];
}

/**
 * The session of a terminal Home or the phone starts: its own, named after its folder and unique, so that no other
 * start and nothing tmux-resurrect restores takes it for theirs.
 */
function sessionName(cwd: string): string {
	// Letters, digits, `-` and `_` only: tmux reads `#` in a name as a format, and `:` and `.` in targets.
	const folder = path
		.basename(cwd)
		.replace(/[^\p{L}\p{N}_-]+/gu, "-")
		.replace(/^-+|-+$/g, "");
	return [START_SESSION, folder, crypto.randomUUID().slice(0, 6)].filter(Boolean).join("-");
}

/** Whether a process of this pid runs. */
function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// One of another user runs too.
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

export class TmuxWorkspace implements Workspace {
	readonly #servers: readonly Server[];
	/** What each server listed last, by its socket, and the pid it runs as. */
	readonly #listed = new Map<string, { pid: number; windows: TerminalWindow[] }>();
	readonly #windows = new TmuxWindows();
	/** Sockets that no server served, by path, as {@link socketMade} told them then. */
	readonly #unserved = new Map<string, string>();

	constructor(servers: readonly string[]) {
		const own = ownServer();
		const all = [...servers.map(serverOf), ...(own ? [own] : [])];
		this.#servers = all.filter((server, at) => all.findIndex(other => other.socket === server.socket) === at);
	}

	async windows(options: { readonly fresh?: boolean } = {}): Promise<TerminalWindow[]> {
		if (!$which("tmux")) return [];
		return (await Promise.all(this.#servers.map(server => this.#windowsOf(server, options.fresh ?? false)))).flat();
	}

	/**
	 * The windows of `server`. One that did not answer, as one that is busy or stopped, still has those it listed
	 * last, as long as it runs, unless they must be `fresh`: then the read fails. Only a server that ended, or never
	 * ran, has none.
	 */
	async #windowsOf(server: Server, fresh: boolean): Promise<TerminalWindow[]> {
		const known = this.#listed.get(server.socket);
		// A server that never ran has no socket. One that crashed or was killed leaves one that no server serves, asked
		// no more until a server makes it anew: no server there is as ordinary as one.
		const made = await socketMade(server.socket);
		if (made === undefined || this.#unserved.get(server.socket) === made) {
			this.#listed.delete(server.socket);
			return [];
		}
		this.#unserved.delete(server.socket);
		let listed: string;
		try {
			listed = await tmux(server, ["list-panes", "-a", "-F", PANE_FORMAT]);
		} catch (error) {
			const isOurs = !(error instanceof FolderError);
			if (!isOurs || (await isRefused(server.socket))) {
				if (isOurs) this.#unserved.set(server.socket, made);
				this.#listed.delete(server.socket);
				return [];
			}
			logger.debug("A tmux server did not list its windows", { server: server.name, error: String(error) });
			if (fresh) throw error;
			if (known && running(known.pid)) return known.windows;
			this.#listed.delete(server.socket);
			return [];
		}
		const panes = recordsOf(listed).map(paneOf);
		// Not the window Home runs in: opened, it would show Home inside Home.
		const own = ownServer()?.socket === server.socket ? Bun.env.TMUX_PANE : undefined;
		const homes = new Set(panes.filter(pane => pane.id === own).map(pane => pane.window));
		const windows = windowsOf(
			server,
			panes.filter(pane => !homes.has(pane.window)),
		);
		const [first] = panes;
		for (const window of windows) this.#windows.note(window.id, window.session);
		if (first) this.#listed.set(server.socket, { pid: Number(first.pid), windows });
		else this.#listed.delete(server.socket);
		return windows;
	}

	/** What `id` names on one of its servers; it names nothing elsewhere. */
	target(id: string): Target {
		return targetOf(id, this.#servers);
	}

	async picture(id: string): Promise<string[]> {
		const target = this.target(id);
		const capture = `capture-pane -p -e -N -t ${tmuxTarget(target)}`;
		const captured = await tmux(target.server, [
			"if-shell",
			"-F",
			"-t",
			tmuxTarget(target),
			sameFormat(target),
			capture,
		]);
		if (!captured) throw new ChangedError();
		return rowsOf(captured);
	}

	openWindow(window: TerminalWindow, room: { columns: number; rows: number }, copy: PassCopy): OpenWindow {
		return this.#windows.of(this.target(window.id), window.session).view(undefined, room, copy);
	}

	/** A view of `pane` alone, which goes on in its window: {@link WindowView.show} moves it to another pane of it. */
	view(pane: PaneRef, room: { columns: number; rows: number }, copy: PassCopy): WindowView {
		return this.#windowOf(pane).view(pane, room, copy);
	}

	/** The window of `pane`, in the session Home listed it in; one not listed is in the one tmux finds for it. */
	#windowOf(pane: Pick<PaneRef, "id">): TmuxWindow {
		const target = this.target(pane.id);
		const window = this.#listed
			.get(target.server.socket)
			?.windows.find(each => each.id === idOf({ ...target, pane: undefined }));
		return this.#windows.of(target, window?.session);
	}

	port(pane: PaneRef): WindowPort {
		return this.#windows.port(this.target(pane.id));
	}

	async tidy(): Promise<void> {
		// What a Home that ended was passing on to a pane.
		const folder = inputFolder();
		const left = await fs.promises.readdir(folder).catch(error => {
			if (isEnoent(error)) return [];
			throw error;
		});
		for (const name of left)
			if (!running(Number(name.split("-")[0]))) await fs.promises.rm(path.join(folder, name), { force: true });
		if (!$which("tmux")) return;
		for (const server of this.#servers) {
			if (!fs.existsSync(server.socket)) continue;
			const read = (args: readonly string[]) =>
				tmux(server, args).catch(error => {
					logger.debug("A tmux server did not answer as Home tidied up", {
						server: server.name,
						error: String(error),
					});
					return "";
				});
			// What a Home that ended loaded to pass on and could not, when it ended in between.
			for (const buffer of (await read(["list-buffers", "-F", "#{buffer_name}"])).split("\n")) {
				const owner = bufferOwner(buffer);
				if (owner !== undefined && !running(owner)) await read(["delete-buffer", "-b", buffer]);
			}
			const listed = await read([
				"list-windows",
				"-a",
				"-F",
				recordFormat(["pid", "window_id", SIZED_BY, SIZER, SIZED_LAYOUT, "window_layout"]),
			]);
			for (const [serverPid = "", window = "", mark = "", sizer = "", layouts = "", layout = ""] of recordsOf(
				listed,
			)) {
				// Layouts beside no mark, as an older Home leaves them: the panes as they were, if tmux did no more since.
				if (!mark && layouts && !running(Number(layouts.split(/[ .]/)[0]))) await read(unlayout(window, layouts));
				const pid = Number((mark || sizer).split(/[ .]/)[0]);
				if ((!mark && !sizer) || running(pid)) continue;
				// A Home that ended without giving the size back: the same checks as it would have made on leaving.
				await tmux(server, unsizing(window, serverPid, mark, sizer, layouts, layout)).catch(error =>
					logger.debug("Could not put back the size of a tmux window", { window, error: String(error) }),
				);
			}
		}
	}

	async start(cwd: string, command?: readonly string[]): Promise<{ id: string; pid: number }> {
		// tmux would start in the home directory instead.
		if (!path.isAbsolute(cwd) || !(await fs.promises.stat(cwd).catch(() => undefined))?.isDirectory())
			throw new Error(`${cwd} is not a folder on this PC`);
		const server = this.#servers[0]!;
		await socketFolder(server);
		const scope = inUserService(ownCgroup(), process.getuid?.() ?? -1) ? $which("systemd-run") : null;
		// Outside the service's control group, or stopping the service would end a server this starts.
		const wrap = scope ? [scope, "--user", "--scope", "--quiet", "--collect", "--"] : [];
		const session = sessionName(cwd);
		const argv = command?.length ? ["--", ...loginShell(command)] : [];
		const make = [
			"new-session",
			"-d",
			"-s",
			session,
			...START_SIZE.split(" "),
			"-c",
			tmuxLiteral(cwd),
			"-P",
			"-F",
			"#{pid} #{window_id} #{pane_pid}",
			...argv,
		];
		const started = await tmux(
			server,
			commandLine(
				make.map(tmuxArgument),
				// The user's `destroy-unattached on` would end it as soon as a client comes or goes.
				["set-option", "-t", `=${session}:`, "destroy-unattached", "off"],
				// tmux 3.2 gives a window started without a client 80x24, whatever -x and -y say: it takes their size as its
				// own, its policy as ever.
				["resize-window", "-t", `=${session}:`, ...START_SIZE.split(" ")],
				["set-option", "-wu", "-t", `=${session}:`, "window-size"],
			),
			wrap,
		);
		const [pid = "", window = "", panePid] = started.trim().split(" ");
		if (!window.startsWith("@") || !(Number(panePid) > 0)) throw new Error("tmux did not start the terminal");
		return { id: idOf({ server, pid, window }), pid: Number(panePid) };
	}

	/** A name given by hand; an empty one gives the window back to tmux, which names it after what runs in it. */
	async rename(id: string, name: string): Promise<void> {
		const target = this.target(id);
		await onlyIfSame(
			target,
			name
				? `rename-window -t ${target.window} -- ${quote(tmuxLiteral(name))}`
				: `set-option -w -t ${target.window} automatic-rename on`,
		);
	}

	async close(id: string, panes?: readonly Pick<TerminalPane, "id" | "pid">[], keep?: string): Promise<void> {
		const target = this.target(id);
		const own = panes?.map(pane => {
			const of = this.target(pane.id);
			if (
				of.server.socket !== target.server.socket ||
				of.pid !== target.pid ||
				of.window !== target.window ||
				!of.pane
			)
				throw new Error(`${pane.id} is no pane of ${id}`);
			return { pane: of.pane, pid: pane.pid };
		});
		const kept = keep === undefined ? undefined : this.target(keep).pane;
		if (keep !== undefined && !own?.some(({ pane }) => pane === kept)) throw new Error(`${keep} is no pane of ${id}`);
		const act = kept ? `kill-pane -a -t ${kept}` : `kill-window -t ${target.window}`;
		await onlyIfSame({ ...target, pane: undefined }, act, own);
	}
}

/**
 * The windows of the default tmux server, of the one this process runs in, and of the old server of the phone's
 * sessions; or of `servers`, by label as with `tmux -L` or by socket path, each reached by its socket. New windows go
 * to the first.
 */
export function tmuxWorkspace(options: { servers?: readonly string[] } = {}): TmuxWorkspace {
	return new TmuxWorkspace(options.servers ?? ["default", OLD_SERVER]);
}

/** The name a person gave the tmux window this process runs in. */
export async function ownWindowName(): Promise<string | undefined> {
	const server = ownServer();
	const pane = Bun.env.TMUX_PANE;
	if (!server || !pane || !$which("tmux")) return undefined;
	const format = recordFormat(["automatic-rename", "window_name", "pane_current_command"]);
	const shown = await tmux(server, ["display-message", "-p", "-t", pane, format]).catch(error => {
		logger.debug("Could not read the name of this tmux window", { error: String(error) });
		return "";
	});
	const [automaticRename = "", name = "", command = ""] = recordsOf(shown)[0] ?? [];
	return personalName(automaticRename, name, command);
}
