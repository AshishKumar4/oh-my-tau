import { enterUserScope, leaveOomStoppingScope } from "../../native/index.js";

const [call, name] = process.argv.slice(2);
if (!name || (call !== "enter" && call !== "leave")) throw new Error("usage: user-scope-probe <enter|leave> <name>");

async function scopeOf(pid: number): Promise<string | undefined> {
	return (await Bun.file(`/proc/${pid}/cgroup`).text()).trim().split("/").at(-1);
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
// Starts children all the time, the move's included: they have to follow.
const spawner = Bun.spawn(["sh", "-c", "while :; do sleep 5 & sleep 0.02; done"]);
try {
	const before = await scopeOf(process.pid);
	const move = call === "enter" ? enterUserScope : leaveOomStoppingScope;
	const entry = await move(name, "omp user scope test");
	// Read at once: the move is done when the call resolves.
	const own = await scopeOf(process.pid);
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
		await Promise.all(living.flatMap(pid => (pid === undefined ? [] : [scopeOf(pid).catch(() => undefined)])))
	).filter(scope => scope !== undefined && scope !== own);
	const show = Bun.spawnSync(["systemctl", "--user", "show", own ?? "", "--property=OOMPolicy", "--value"]);
	console.log(
		JSON.stringify({
			entry,
			before,
			own,
			child: await scopeOf(child.pid),
			strays: strays.length,
			oomPolicy: show.exitCode === 0 ? show.stdout.toString().trim() : undefined,
		}),
	);
} finally {
	child.kill();
	for (const pid of await descendantsOf(spawner.pid)) process.kill(pid, "SIGKILL");
	spawner.kill("SIGKILL");
}
