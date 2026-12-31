import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	commandGroup,
	commandGroupOf,
	enterDaemonScope,
	enterSessionScope,
	PtySession,
	Shell,
} from "../../native/index.js";

const [call, name] = process.argv.slice(2);
if (!name || (call !== "enter" && call !== "session" && call !== "relaunch"))
	throw new Error("usage: user-scope-probe <enter|session|relaunch> <name>");

async function cgroupOf(pid: number): Promise<string> {
	return (await Bun.file(`/proc/${pid}/cgroup`).text()).trim().replace(/^0::/, "");
}

/** The last part of the cgroup of `pid`. */
async function lastOf(pid: number): Promise<string | undefined> {
	return (await cgroupOf(pid)).split("/").at(-1);
}

/** Every live process below `pid`. */
async function descendantsOf(pid: number): Promise<number[]> {
	const out: number[] = [];
	const tasks = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: `/proc/${pid}/task`, onlyFiles: false }));
	for (const task of tasks) {
		const children = await Bun.file(`/proc/${pid}/task/${task}/children`)
			.text()
			.catch(() => "");
		for (const id of children.split(" ").filter(Boolean).map(Number)) out.push(id, ...(await descendantsOf(id)));
	}
	return out;
}

// Started before the move, so it has to go along.
const child = Bun.spawn(["sleep", "60"]);
// A unit with a worker of its own and an exited child it never reaps (it execs), and one that will run elsewhere.
const tree = Bun.spawn(["sh", "-c", "sleep 60 & true & exec sleep 600"]);
const away = Bun.spawn(["sleep", "60"]);
// Starts children all the time, the move's included: they have to follow.
const spawner = Bun.spawn(["sh", "-c", "while :; do sleep 5 & sleep 0.02; done"]);
try {
	const before = await lastOf(process.pid);
	const entry =
		call === "enter" ? await enterDaemonScope("omp daemon test") : await enterSessionScope(name, "omp session test");
	/** Whether what it runs gets groups: a session's commands, the daemon's units. */
	const groups = entry === "groups" || entry === "entered";
	// Read at once: the move is done when the call resolves.
	const cgroup = await cgroupOf(process.pid);
	const own = cgroup.split("/").at(-1);
	spawner.kill("SIGSTOP");
	const descendants = await descendantsOf(process.pid);
	// An exited child its parent has not reaped yet (a zombie) still names the scope it exited in.
	const living = await Promise.all(
		descendants.map(async pid => {
			const stat = await Bun.file(`/proc/${pid}/stat`)
				.text()
				.catch(() => "");
			return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z") ? undefined : pid;
		}),
	);
	const strays = (
		await Promise.all(living.flatMap(pid => (pid === undefined ? [] : [lastOf(pid).catch(() => undefined)])))
	).filter(part => part !== undefined && part !== own);
	// The scope this runs in: its cgroup, or the one its leaf is in.
	const unit = cgroup.split("/").findLast(part => part.endsWith(".scope"));
	const show = Bun.spawnSync(["systemctl", "--user", "show", unit ?? "", "--property=OOMPolicy,Delegate"]);
	const properties = Object.fromEntries(
		show.stdout
			.toString()
			.trim()
			.split("\n")
			.map(line => line.split("=", 2) as [string, string]),
	);
	const scopeDir = `/sys/fs/cgroup${cgroup.slice(0, cgroup.lastIndexOf(unit ?? "") + (unit?.length ?? 0))}`;
	const memory = fs.existsSync(`${scopeDir}/cgroup.subtree_control`)
		? fs.readFileSync(`${scopeDir}/cgroup.subtree_control`, "utf8").split(/\s+/).includes("memory")
		: false;
	// A process the session starts outside its shell, as an eval kernel: it moves to a group of its own, which goes
	// once it is let go and empty.
	let adopted: { group?: string; removed?: boolean } | undefined;
	if (groups) {
		const group = commandGroup(call === "enter" ? "unit" : "eval");
		const kernel = Bun.spawn(["sleep", "60"]);
		group?.adopt(kernel.pid);
		const own = await cgroupOf(kernel.pid);
		kernel.kill("SIGKILL");
		await kernel.exited;
		group?.release();
		const dir = `/sys/fs/cgroup${own}`;
		for (let tries = 0; tries < 100 && fs.existsSync(dir); tries++) await Bun.sleep(20);
		adopted = { group: own.split("/").at(-1)?.replace(/\d+$/, "N"), removed: !fs.existsSync(dir) };
	}
	// The shell's commands, each born in a group of its own, whichever way it starts them: `posix_spawn`, a clone for a
	// umask `posix_spawn` cannot set, a bare one for a redirection only the child may open (a FIFO's).
	let commands: string[] | undefined;
	/** A PTY command's group, and what it prints. */
	const ptyCgroup = async () => {
		let output = "";
		const result = await new PtySession().startArgv(
			{
				application: "python3",
				args: ["-c", "print(open('/proc/self/cgroup').read().strip().split('/')[-1])"],
				cwd: os.tmpdir(),
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				timeoutMs: 10_000,
				cols: 80,
				rows: 24,
			},
			(_error, chunk) => {
				output += chunk;
			},
		);
		return { output: output.trim().replace(/\d+$/, "N"), failure: result.groupFailure };
	};
	if (groups) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-groups-"));
		const print = `python3 -c "print(open('/proc/self/cgroup').read().strip().split('/')[-1])"`;
		commands = [];
		try {
			for (const command of [print, `umask 077; ${print}`, `mkfifo ${dir}/p; ${print} > ${dir}/p & cat ${dir}/p`]) {
				let out = "";
				await new Shell().run({ command }, (_error, chunk) => {
					out += chunk;
				});
				commands.push(out.trim().replace(/\d+$/, "N"));
			}
			commands.push((await ptyCgroup()).output);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
	// A group that cannot be made (here: the scope no longer this user's to add to) fails no command: it runs in the
	// session's cgroup, as before commands had their own, and its result says why.
	let unmade: { output: string; failure?: string; pty?: { output: string; failure?: string } } | undefined;
	if (groups || entry === "groups-for-oomd") {
		const root = `/sys/fs/cgroup${cgroup.slice(0, cgroup.lastIndexOf("/"))}`;
		const mode = fs.statSync(root).mode & 0o7777;
		fs.chmodSync(root, 0o555);
		try {
			let output = "";
			const result = await new Shell().run(
				{ command: `python3 -c "print(open('/proc/self/cgroup').read().strip().split('/')[-1])"` },
				(_error, chunk) => {
					output += chunk;
				},
			);
			const pty = await ptyCgroup();
			unmade = {
				output: output.trim(),
				failure: result.groupFailure?.replace(/^.*: /, ""),
				pty: { output: pty.output, failure: pty.failure?.replace(/^.*: /, "") },
			};
		} finally {
			fs.chmodSync(root, mode);
		}
	}
	// The daemon re-executed: the same process enters again, and finds its scope, delegated, in place. A unit it kept
	// that followed it into its leaf moves into a group of its own with its tree (the worker it started); one that runs
	// anywhere else (a session that moved into a scope of its own) is left there.
	let again: object | undefined;
	if (entry === "entered") {
		const scopeDir = `/sys/fs/cgroup${cgroup.slice(0, cgroup.lastIndexOf("/"))}`;
		fs.mkdirSync(`${scopeDir}/elsewhere`);
		fs.writeFileSync(`${scopeDir}/elsewhere/cgroup.procs`, String(away.pid));
		try {
			const entered = await enterDaemonScope("omp daemon test");
			const unitOf = async (pid: number) => (await lastOf(pid))?.replace(/\d+$/, "N");
			const isZombie = async (pid: number) => {
				const stat = await Bun.file(`/proc/${pid}/stat`)
					.text()
					.catch(() => "");
				return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
			};
			const children = await descendantsOf(tree.pid);
			const zombie = await Promise.all(children.map(isZombie));
			const worker = children.find((_, at) => !zombie[at]);
			const kept = commandGroupOf(tree.pid);
			again = {
				entry: entered,
				unit: (await cgroupOf(process.pid)).split("/").findLast(part => part.endsWith(".scope")),
				kept: {
					group: kept === null ? null : "one",
					leader: await unitOf(tree.pid),
					worker: await unitOf(worker!),
					zombies: zombie.filter(Boolean).length,
				},
				away: { group: commandGroupOf(away.pid), runs: await lastOf(away.pid) },
			};
		} finally {
			away.kill("SIGKILL");
			await away.exited;
			fs.rmdirSync(`${scopeDir}/elsewhere`);
		}
	}
	// A new process of the session, started in its leaf, as `omoi` restarting itself: it finds its scope arranged.
	const relaunched =
		call === "relaunch"
			? JSON.parse(
					Bun.spawnSync([
						process.execPath,
						import.meta.path,
						"session",
						`omp-test-relaunched-${process.pid}.scope`,
					])
						.stdout.toString()
						.trim(),
				)
			: undefined;
	console.log(
		JSON.stringify({
			pid: process.pid,
			entry,
			before,
			unit,
			own,
			child: await lastOf(child.pid),
			strays: strays.length,
			oomPolicy: show.exitCode === 0 ? properties.OOMPolicy : undefined,
			delegate: properties.Delegate,
			memory,
			...(adopted ? { adopted } : {}),
			...(commands ? { commands } : {}),
			...(unmade ? { unmade } : {}),
			...(relaunched ? { relaunched } : {}),
			...(again ? { again } : {}),
		}),
	);
} finally {
	child.kill();
	for (const pid of await descendantsOf(tree.pid)) process.kill(pid, "SIGKILL");
	tree.kill("SIGKILL");
	away.kill("SIGKILL");
	for (const pid of await descendantsOf(spawner.pid)) process.kill(pid, "SIGKILL");
	spawner.kill("SIGKILL");
}
