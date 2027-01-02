/**
 * The environment the agents' programs are found and started in: the user's shell's, as their terminal has it, not the
 * bare one a service starts with (systemd's, or an app's started from the Finder). The shell (`$SHELL`, else the
 * user's login shell) runs once as a login and interactive one and tells its environment; the variables that are the
 * process's own (its terminal, its sockets, its colours) stay the process's. It is read again once the shell's files
 * changed. A shell that is slow, asks or fails leaves the process's own environment, with one line in the log; none of
 * its output is read, and no value of it is ever logged.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

export type Environment = Record<string, string | undefined>;

/** How long a shell has to tell its environment. */
const SHELL_TIME_MS = 5_000;

/** The process's own, which no shell's value replaces: its terminal, its sockets and session, its colours, its place. */
const OWN = new Set([
	"TERM",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"TERM_SESSION_ID",
	"COLORTERM",
	"COLUMNS",
	"LINES",
	"TMUX",
	"TMUX_PANE",
	"TMUX_TMPDIR",
	"STY",
	"WINDOW",
	"WT_SESSION",
	"ITERM_SESSION_ID",
	"VTE_VERSION",
	"CMUX_SURFACE_ID",
	"NO_COLOR",
	"FORCE_COLOR",
	"CLICOLOR",
	"CLICOLOR_FORCE",
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GPG_AGENT_INFO",
	"SSH_CONNECTION",
	"SSH_CLIENT",
	"SSH_TTY",
	"DBUS_SESSION_BUS_ADDRESS",
	"XDG_RUNTIME_DIR",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"XAUTHORITY",
	"INVOCATION_ID",
	"JOURNAL_STREAM",
	"NOTIFY_SOCKET",
	"LISTEN_FDS",
	"LISTEN_PID",
	"MANAGERPID",
	"SYSTEMD_EXEC_PID",
	"PWD",
	"OLDPWD",
	"SHLVL",
	"_",
]);
const OWN_PREFIXES = ["ZELLIJ", "KITTY_", "WEZTERM_", "ALACRITTY_", "XDG_SESSION_"];

function isOwn(name: string): boolean {
	return OWN.has(name) || OWN_PREFIXES.some(prefix => name.startsWith(prefix));
}

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The variable that names, for the shell, the file it tells its environment into. */
const OUT = "OMOI_SHELL_ENV_FILE";

type ShellKind = "bash" | "zsh" | "fish" | "sh";

function shellKind(shell: string): ShellKind | undefined {
	const name = path.basename(shell);
	if (name === "bash" || name === "zsh" || name === "fish") return name;
	if (name === "sh" || name === "dash" || name === "ksh" || name === "mksh") return "sh";
	return undefined;
}

/** The files the shell reads as a login and interactive one: a change to any of them can change what it tells. */
function shellFiles(kind: ShellKind, home: string, base: Environment): string[] {
	switch (kind) {
		case "bash":
			return [
				"/etc/profile",
				"/etc/bash.bashrc",
				"/etc/bashrc",
				...[".bash_profile", ".bash_login", ".profile", ".bashrc"].map(name => path.join(home, name)),
			];
		case "zsh": {
			const dot = base.ZDOTDIR ?? home;
			return [
				"/etc/zshenv",
				"/etc/zprofile",
				"/etc/zshrc",
				"/etc/zlogin",
				"/etc/zsh/zshenv",
				"/etc/zsh/zprofile",
				"/etc/zsh/zshrc",
				"/etc/zsh/zlogin",
				...[".zshenv", ".zprofile", ".zshrc", ".zlogin"].map(name => path.join(dot, name)),
			];
		}
		case "fish": {
			const config = path.join(base.XDG_CONFIG_HOME ?? path.join(home, ".config"), "fish");
			const confd = path.join(config, "conf.d");
			return ["/etc/fish/config.fish", path.join(config, "config.fish"), confd, ...filesIn(confd)];
		}
		case "sh":
			return ["/etc/profile", path.join(home, ".profile"), ...(base.ENV ? [base.ENV] : [])];
	}
}

/** The files in `dir`; none where there is no such folder. */
function filesIn(dir: string): string[] {
	const entries = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
	return entries.flatMap(entry => (entry.isFile() ? [path.join(dir, entry.name)] : []));
}

/** What the shell's files are now: a change in any tells that the shell may tell another environment. */
function stampOf(files: readonly string[]): string {
	return files
		.map(file => {
			const stat = fs.statSync(file, { throwIfNoEntry: false });
			return stat ? `${file}:${stat.mtimeMs}:${stat.size}` : `${file}:-`;
		})
		.join("\n");
}

/**
 * The user's shell: `$SHELL` of `base`, else the login shell their account names (the system's account entry: `getent`
 * on Linux, the directory service on macOS), else `/bin/sh`. A process started bare has no `$SHELL`, and the runtime
 * reads no account entry.
 */
export function userShell(base: Environment): string {
	if (base.SHELL) return base.SHELL;
	return accountShell() ?? "/bin/sh";
}

function accountShell(): string | undefined {
	const uid = process.getuid?.();
	if (uid === undefined) return undefined;
	if (process.platform === "darwin") {
		const said = commandOutput(["dscl", ".", "-read", `/Users/${os.userInfo().username}`, "UserShell"]);
		return said?.match(/^UserShell:\s*(\S+)/m)?.[1];
	}
	const entry = commandOutput(["getent", "passwd", String(uid)]) ?? passwdEntry(uid);
	const shell = entry?.trim().split(":")[6];
	return shell || undefined;
}

/** The account entry of `uid` in `/etc/passwd`, where no `getent` tells it. */
function passwdEntry(uid: number): string | undefined {
	const text = fs.existsSync("/etc/passwd") ? fs.readFileSync("/etc/passwd", "utf8") : "";
	return text.split("\n").find(line => line.split(":")[2] === String(uid));
}

/** What `command` prints where it succeeds; undefined where it is missing or fails. */
function commandOutput(command: string[]): string | undefined {
	try {
		const ran = Bun.spawnSync(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
		return ran.success ? ran.stdout.toString() : undefined;
	} catch {
		return undefined;
	}
}

export interface ShellOptions {
	/** The shell: see {@link userShell}. */
	readonly shell?: string;
	/** The home the shell runs in; `base.HOME`, else the user's. */
	readonly home?: string;
	/** The process's own environment, which the shell starts from. */
	readonly base: Environment;
	/** How long the shell has to tell its environment. */
	readonly timeoutMs?: number;
}

/** Why a shell told no environment. */
type Failure = "is not one Omoi reads" | "could not start" | `ended with ${string}` | "took too long";

/**
 * The environment the user's shell tells as a login and interactive one, started from `base`, with what is the
 * process's own kept as `base` has it; else why it told none.
 */
export async function readShellEnvironment(
	options: ShellOptions,
): Promise<{ env: Environment } | { failed: Failure; shell: string }> {
	const { base } = options;
	const shell = options.shell ?? userShell(base);
	const kind = shellKind(shell);
	if (!kind) return { failed: "is not one Omoi reads", shell };
	const home = options.home ?? base.HOME ?? os.homedir();
	const uid = process.getuid?.();
	const dir = path.join(os.tmpdir(), uid === undefined ? "omoi-shell-env" : `omoi-shell-env-${uid}`);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	fs.chmodSync(dir, 0o700);
	const out = path.join(dir, `${crypto.randomUUID()}.env`);
	// Made private before the shell writes it: the shell's values are the user's, secrets among them.
	fs.writeFileSync(out, "", { mode: 0o600 });
	try {
		const spawnEnv: Record<string, string> = {};
		for (const [name, value] of Object.entries(base)) if (value !== undefined) spawnEnv[name] = value;
		spawnEnv.HOME = home;
		spawnEnv[OUT] = out;
		let child: Bun.Subprocess;
		try {
			// Whatever the shell prints, or asks, goes nowhere; it tells its environment into the file alone.
			child = Bun.spawn([shell, "-l", "-i", "-c", `command env -0 > "$${OUT}"`], {
				cwd: home,
				env: spawnEnv,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				detached: true,
			});
		} catch {
			return { failed: "could not start", shell };
		}
		const timeoutMs = options.timeoutMs ?? SHELL_TIME_MS;
		let late = false;
		const timer = setTimeout(() => {
			late = true;
			// The shell and whatever its files started and still waits for.
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		}, timeoutMs);
		const code = await child.exited;
		clearTimeout(timer);
		if (late) return { failed: "took too long", shell };
		if (code !== 0) return { failed: `ended with ${code}`, shell };
		const told = fs.readFileSync(out, "utf8");
		const env: Environment = {};
		for (const pair of told.split("\0")) {
			const at = pair.indexOf("=");
			const name = at > 0 ? pair.slice(0, at) : "";
			// What is no variable (a function bash exports) is left.
			if (VARIABLE_NAME.test(name) && name !== OUT && !isOwn(name)) env[name] = pair.slice(at + 1);
		}
		for (const [name, value] of Object.entries(base)) if (isOwn(name) && value !== undefined) env[name] = value;
		return { env };
	} finally {
		fs.rmSync(out, { force: true });
	}
}

/**
 * The user's shell's environment for one process: read once, and again once the shell's files changed; what reads
 * meanwhile waits for the one reading. Where the shell told none, the process's own, and one line in the log for each
 * state of the shell's files.
 */
export class ShellEnvironment {
	readonly #options: ShellOptions;
	#read: { stamp: string; env: Promise<Environment> } | undefined;
	#last: Environment | undefined;
	#shell: string | undefined;

	constructor(options: ShellOptions) {
		this.#options = options;
	}

	/** The environment as the shell's files are now. */
	get(): Promise<Environment> {
		const { base } = this.#options;
		this.#shell ??= this.#options.shell ?? userShell(base);
		const shell = this.#shell;
		const kind = shellKind(shell);
		const home = this.#options.home ?? base.HOME ?? os.homedir();
		const stamp = kind ? stampOf(shellFiles(kind, home, base)) : "";
		if (this.#read?.stamp === stamp) return this.#read.env;
		const env = readShellEnvironment({ ...this.#options, shell, home }).then(read => {
			if ("env" in read) return read.env;
			logger.warn("The user's shell told no environment: programs are found and started in Omoi's own", {
				shell: path.basename(read.shell),
				reason: read.failed,
			});
			return { ...base };
		});
		this.#read = { stamp, env };
		void env.then(told => {
			// A reading the files outran tells nothing anymore.
			if (this.#read?.env === env) this.#last = told;
		});
		return env;
	}

	/** The environment as last read; undefined before the first reading ended. */
	get last(): Environment | undefined {
		return this.#last;
	}
}

/** The user's shell's environment, where this process finds and starts programs in it (see {@link useUserEnvironment}). */
let user: ShellEnvironment | undefined;

/**
 * This process finds and starts the agents' programs in the user's shell's environment from now on; the shell is read
 * now, and no one waits for it here.
 */
export function useUserEnvironment(base: Environment = { ...process.env }): void {
	user ??= new ShellEnvironment({ base });
	void user.get();
}

/** The environment programs are found and started in, as the user's shell's files are now. */
export function programsEnvironment(): Promise<Environment> {
	return user ? user.get() : Promise.resolve(Bun.env);
}

/**
 * The environment programs are started in, as last read: for what cannot wait. A process that finds and starts
 * programs in the user's shell's environment reads it first (see {@link programsEnvironment}).
 */
export function programsEnvironmentNow(): Environment {
	return user?.last ?? Bun.env;
}
