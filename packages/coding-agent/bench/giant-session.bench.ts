/**
 * Benchmark: per-event costs that grow with a session's size, on a real session file.
 *
 * Loads the session read-only from a copy, then times the work OMP repeats for every
 * appended entry or UI tick on a long branch. Compare runs before and after a change.
 *
 * Run: bun packages/coding-agent/bench/giant-session.bench.ts <copy-of-session.jsonl>
 */
import * as path from "node:path";
import { sessionMessagePersistenceKey } from "../src/session/turn-persistence";
import { SessionManager } from "../src/session/session-manager";

const file = Bun.argv[2];
if (!file) throw new Error("usage: giant-session.bench.ts <copy-of-session.jsonl>");

function time<T>(label: string, iterations: number, run: () => T): T {
	let result: T | undefined;
	const start = Bun.nanoseconds();
	for (let i = 0; i < iterations; i++) result = run();
	const ms = (Bun.nanoseconds() - start) / 1e6;
	console.log(`${label}: ${(ms / iterations).toFixed(2)} ms/op (${iterations} ops)`);
	return result as T;
}

const loadStart = Bun.nanoseconds();
const manager = await SessionManager.open(path.resolve(file));
console.log(`open: ${((Bun.nanoseconds() - loadStart) / 1e6).toFixed(0)} ms`);
const branch = manager.getBranchView();
console.log(`branch: ${branch.length} entries`);

time("rebuild persisted-key set over the branch", 5, () => {
	const keys = new Set<string>();
	for (const entry of manager.getBranchView()) {
		if (entry.type !== "message") continue;
		const key = sessionMessagePersistenceKey(entry.message);
		if (key !== undefined) keys.add(key);
	}
	return keys.size;
});
time("tree position after an append", 5, () => {
	manager.appendCustomEntry("bench_marker", {});
	return manager.getTreePosition();
});
