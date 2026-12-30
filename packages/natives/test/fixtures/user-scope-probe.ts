import { enterUserScope } from "../../native/index.js";

const [name] = process.argv.slice(2);
if (!name) throw new Error("usage: user-scope-probe <name>");

async function scopeOf(pid: number): Promise<string | undefined> {
	return (await Bun.file(`/proc/${pid}/cgroup`).text()).trim().split("/").at(-1);
}

// Started before the move, so it has to go along.
const child = Bun.spawn(["sleep", "60"]);
try {
	const before = await scopeOf(process.pid);
	const entered = await enterUserScope(name, "omp user scope test");
	// Read at once: the move is done when the call resolves.
	console.log(JSON.stringify({ entered, before, own: await scopeOf(process.pid), child: await scopeOf(child.pid) }));
} finally {
	child.kill();
}
