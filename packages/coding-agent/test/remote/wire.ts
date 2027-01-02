/**
 * What the tests of the remote hub share: a client of `omp remote stdio` that reads its frames as they come, and a
 * throwaway sshd on this computer's loopback, of its own keys, that logs in as this user only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionWatch } from "../../src/remote/hub";
import { quotePosixArgument } from "../../src/utils/shell-quote";
import { labEnv, socketOf } from "../home/lab-env";
import { sizedSession } from "../home/sized-session";
import { ServerWatch } from "../home/server-watch";
import { sessionEndpoint } from "../../src/remote/session-endpoint";

export const CLI = path.join(import.meta.dir, "..", "..", "src", "cli.ts");

/** The hub's link to the session of `pid`, as the hub keeps one for each session: tried again until it serves its socket. */
export function linkTo(pid: number): SessionWatch {
	const link: SessionWatch = new SessionWatch(
		pid,
		sessionEndpoint(pid),
		() => {},
		() => void setTimeout(() => link.retry(), 20).unref(),
		async () => 0,
	);
	return link;
}

export type Frame = Record<string, unknown>;

/** A home of its own for one test: no daemon, session, tmux server or setting of the user's is reached. */
export class Home implements AsyncDisposable {
	readonly #dir = TempDir.createSync("@omoi-remote-");
	readonly #labels = new Set(["default"]);
	readonly env: Record<string, string>;
	readonly #watch: ServerWatch;

	constructor() {
		const home = this.#dir.path();
		this.env = { ...labEnv(home), TMPDIR: home };
		this.#watch = new ServerWatch(label => ["tmux", "-S", this.socket(label)], this.env);
		fs.writeFileSync(this.path(".tmux.conf"), "");
	}

	path(name: string): string {
		return path.join(this.#dir.path(), name);
	}

	/** The socket of the server `label` of this home, by which alone it is reached. */
	socket(label = "default"): string {
		return socketOf(this.#dir.path(), label);
	}

	/** tmux on the server `label` of this home, as the user would run it. */
	async tmux(args: readonly string[], label = "default"): Promise<string> {
		this.#labels.add(label);
		const child = Bun.spawn(["tmux", "-S", this.socket(label), ...sizedSession(args)], {
			env: this.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		await this.#watch.watch(label);
		if (code !== 0) throw new Error(`tmux ${args.join(" ")}: ${stderr.trim()}`);
		return stdout;
	}

	/** A program, a shell by default, in a window of 100 x 30 on this home's server, as a client names its pane. */
	async shell(command: readonly string[] = ["sh", "-i"]) {
		const shown = await this.tmux([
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

	async windowSize(window: string): Promise<string> {
		return (await this.tmux(["display-message", "-p", "-t", window, "#{window_width}x#{window_height}"])).trim();
	}

	/** `omp remote stdio` in this home, as a shell command line. */
	stdioCommand(): string {
		const env = Object.entries(this.env).map(([key, value]) => `${key}=${value}`);
		return ["env", "-i", ...env, process.execPath, CLI, "remote", "stdio"].map(quotePosixArgument).join(" ");
	}

	/** Ends the servers of the test, which must not have crashed meanwhile. */
	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await this.#watch.end(this.#labels);
		} finally {
			// The daemon the hub started ends once nothing holds it.
			await this.#dir.remove();
		}
	}
}

/**
 * What a client hears of a hub, however it is connected: answers go to who asked, steps of a view to who takes them,
 * and the rest stands in line for {@link next}.
 */
export abstract class Frames {
	readonly #frames: Frame[] = [];
	/** Answers someone waits for, by request id: they never stand in the line of frames. */
	readonly #answers = new Map<string, PromiseWithResolvers<Frame>>();
	/** Who takes frames of their own as they come, such as the steps of a view: those never stand in line either. */
	readonly #takers: { take: (frame: Frame) => boolean; handle: (frame: Frame) => void }[] = [];
	#wake = Promise.withResolvers<void>();
	#ended = false;
	/** Every frame each way, in order, and when it went or came (`performance.now()`), when asked to keep them. */
	readonly log: { from: "client" | "hub"; frame: Frame; at: number }[] = [];
	readonly #keep: boolean;

	constructor(keep = false) {
		this.#keep = keep;
	}

	abstract send(frame: Frame): void;

	/** Why the hub ended, for a test that waited in vain. */
	protected abstract why(): Promise<string>;

	protected sent(frame: Frame): void {
		if (this.#keep) this.log.push({ from: "client", frame, at: performance.now() });
	}

	protected heard(frame: Frame): void {
		if (this.#keep) this.log.push({ from: "hub", frame, at: performance.now() });
		const answer = frame.t === "result" ? this.#answers.get(String(frame.id)) : undefined;
		const taker = this.#takers.find(({ take }) => take(frame));
		if (answer) answer.resolve(frame);
		else if (taker) taker.handle(frame);
		else this.#frames.push(frame);
		this.#wake.resolve();
		this.#wake = Promise.withResolvers<void>();
	}

	protected ended(): void {
		this.#ended = true;
		this.#wake.resolve();
	}

	/** Frames that `take` takes go to `handle`, as they come. */
	on(take: (frame: Frame) => boolean, handle: (frame: Frame) => void): void {
		this.#takers.push({ take, handle });
	}

	/** The next frame that `match` takes, dropping those before it. */
	async next(match: (frame: Frame) => boolean = () => true, ms = 15_000): Promise<Frame> {
		const deadline = Date.now() + ms;
		for (;;) {
			const at = this.#frames.findIndex(match);
			if (at >= 0) return this.#frames.splice(0, at + 1).at(-1)!;
			this.#frames.length = 0;
			if (this.#ended) throw new Error(`The hub ended: ${await this.why()}`);
			const left = deadline - Date.now();
			if (left <= 0) throw new Error("Gave up waiting for a frame");
			await Promise.race([this.#wake.promise, Bun.sleep(left)]);
		}
	}

	/** The answer to a request; frames meanwhile stay for {@link next}. */
	async ask(op: string, fields: Frame = {}): Promise<Frame> {
		const id = crypto.randomUUID();
		const answer = Promise.withResolvers<Frame>();
		this.#answers.set(id, answer);
		this.send({ ...fields, id, op });
		try {
			return await answer.promise;
		} finally {
			this.#answers.delete(id);
		}
	}
}

/**
 * A slow line between a client and its hub, as ssh over an airplane's network: each way takes `ms`, and what the hub
 * sends reaches the client at `bytesPerSecond`, however much waits in ssh's buffers. A client on it answers the
 * hub's pings, as the apps do.
 */
export interface Line {
	bytesPerSecond: number;
	ms: number;
}

/** One way of a slow line: what goes in comes out `ms` later, `bytesPerSecond` at the most, and in its order. */
export class Way {
	readonly #under: (() => void)[] = [];
	/** When it has carried all it was given. */
	#freeAt = 0;

	constructor(
		readonly ms: number,
		readonly bytesPerSecond = Number.POSITIVE_INFINITY,
	) {}

	carry(bytes: number, arrive: () => void): void {
		const now = performance.now();
		this.#freeAt = Math.max(now, this.#freeAt) + (bytes * 1000) / this.bytesPerSecond;
		this.#under.push(arrive);
		// Timers take whole milliseconds, so one due a little later may fire first: each brings what is next in line.
		setTimeout(() => this.#under.shift()!(), this.#freeAt + this.ms - now);
	}
}

/** One connection to a hub over a child's stdin and stdout, and the bytes that went each way. */
export class Wire extends Frames implements AsyncDisposable {
	readonly child: Bun.Subprocess<"pipe", "pipe", "pipe">;
	bytesIn = 0;
	bytesOut = 0;
	/** The slow line to the hub and back, if it is on one. */
	readonly #line: { up: Way; down: Way } | undefined;

	constructor(command: readonly string[], env?: Record<string, string>, keep = false, line?: Line) {
		super(keep);
		this.#line = line && { up: new Way(line.ms), down: new Way(line.ms, line.bytesPerSecond) };
		this.child = Bun.spawn([...command], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		if (line) this.send({ op: "pong", n: 0 });
		void this.#read();
	}

	async #read(): Promise<void> {
		const decoder = new TextDecoder();
		let rest = "";
		const take = (chunk: Uint8Array) => {
			this.bytesIn += chunk.length;
			rest += decoder.decode(chunk, { stream: true });
			const lines = rest.split("\n");
			rest = lines.pop() ?? "";
			for (const line of lines) {
				if (!line) continue;
				const frame = JSON.parse(line) as Frame;
				if (this.#line && frame.t === "ping") this.send({ op: "pong", n: frame.n });
				else this.heard(frame);
			}
		};
		const line = this.#line;
		let last = Promise.resolve();
		for await (const chunk of this.child.stdout) {
			if (!line) {
				take(chunk);
				continue;
			}
			const arrived = Promise.withResolvers<void>();
			line.down.carry(chunk.length, () => {
				take(chunk);
				arrived.resolve();
			});
			last = arrived.promise;
		}
		await last;
		this.ended();
	}

	protected why(): Promise<string> {
		return new Response(this.child.stderr).text();
	}

	send(frame: Frame): void {
		this.sent(frame);
		const text = `${JSON.stringify(frame)}\n`;
		this.bytesOut += Buffer.byteLength(text);
		const write = () => {
			this.child.stdin.write(text);
			this.child.stdin.flush();
		};
		if (this.#line) this.#line.up.carry(text.length, write);
		else write();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.child.stdin.end();
		await this.child.exited;
	}
}

/** An sshd of its own on the loopback: it lets in one key, that of the test, and runs commands as this user. */
export class Sshd implements AsyncDisposable {
	readonly #dir = TempDir.createSync("@omoi-sshd-");
	readonly #daemon: Bun.Subprocess;
	readonly port: number;

	private constructor(port: number) {
		this.port = port;
		const dir = this.#dir.path();
		for (const key of ["host", "client"])
			Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, key)]);
		fs.copyFileSync(path.join(dir, "client.pub"), path.join(dir, "authorized_keys"));
		const config = [
			`Port ${port}`,
			"ListenAddress 127.0.0.1",
			`HostKey ${path.join(dir, "host")}`,
			`PidFile ${path.join(dir, "sshd.pid")}`,
			`AuthorizedKeysFile ${path.join(dir, "authorized_keys")}`,
			"StrictModes no",
			"UsePAM no",
			"PasswordAuthentication no",
			"KbdInteractiveAuthentication no",
			"LogLevel ERROR",
		];
		fs.writeFileSync(path.join(dir, "sshd_config"), `${config.join("\n")}\n`);
		this.#daemon = Bun.spawn([Sshd.binary, "-D", "-e", "-f", path.join(dir, "sshd_config")], {
			stdout: "ignore",
			stderr: "inherit",
		});
	}

	/** sshd wants to be started by its full path. */
	static readonly binary = "/usr/sbin/sshd";

	static get available(): boolean {
		return fs.existsSync(Sshd.binary) && Bun.which("ssh") !== null && Bun.which("ssh-keygen") !== null;
	}

	static async start(): Promise<Sshd> {
		const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const port = probe.port;
		probe.stop(true);
		const sshd = new Sshd(port);
		const deadline = Date.now() + 5_000;
		for (;;) {
			const reached = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }).then(
				socket => (socket.end(), true),
				() => false,
			);
			if (reached) return sshd;
			if (Date.now() > deadline) throw new Error("sshd did not start");
			await Bun.sleep(25);
		}
	}

	/** `ssh -T` to this sshd running `command`, with none of the user's own configuration, keys or agent. */
	ssh(command: string, options: readonly string[] = []): string[] {
		const dir = this.#dir.path();
		return [
			"ssh",
			"-F",
			"/dev/null",
			"-T",
			"-p",
			String(this.port),
			"-i",
			path.join(dir, "client"),
			"-o",
			"IdentitiesOnly=yes",
			"-o",
			"IdentityAgent=none",
			"-o",
			`UserKnownHostsFile=${path.join(dir, "known_hosts")}`,
			"-o",
			"StrictHostKeyChecking=accept-new",
			"-o",
			"BatchMode=yes",
			"-o",
			"LogLevel=ERROR",
			...options,
			"127.0.0.1",
			command,
		];
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.#daemon.kill();
		await this.#daemon.exited;
		await this.#dir.remove();
	}
}
