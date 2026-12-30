import { enterUserScope, leaveOomStoppingScope } from "../../native/index.js";

const [call, name] = process.argv.slice(2);
if (!name || (call !== "enter" && call !== "leave")) throw new Error("usage: user-scope-probe <enter|leave> <name>");

async function scopeOf(pid: number): Promise<string | undefined> {
	return (await Bun.file(`/proc/${pid}/cgroup`).text()).trim().split("/").at(-1);
}

// Started before the move, so it has to go along.
const child = Bun.spawn(["sleep", "60"]);
try {
	const before = await scopeOf(process.pid);
	const move = call === "enter" ? enterUserScope : leaveOomStoppingScope;
	const entry = await move(name, "omp user scope test");
	// Read at once: the move is done when the call resolves.
	const own = await scopeOf(process.pid);
	const show = Bun.spawnSync(["systemctl", "--user", "show", own ?? "", "--property=OOMPolicy", "--value"]);
	console.log(
		JSON.stringify({
			entry,
			before,
			own,
			child: await scopeOf(child.pid),
			oomPolicy: show.exitCode === 0 ? show.stdout.toString().trim() : undefined,
		}),
	);
} finally {
	child.kill();
}
