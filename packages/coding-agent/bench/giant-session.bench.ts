/**
 * Benchmark: per-event costs that grow with a session's size, on a real session file.
 *
 * Loads the session from a copy (appends go to the copy), then times work OMP repeats for every
 * appended entry, UI tick or subagent spawn on a long branch. Compare runs before and after a change.
 *
 * Run: bun packages/coding-agent/bench/giant-session.bench.ts <copy-of-session.jsonl>
 */
import * as path from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveModelOverride } from "../src/config/model-resolver";
import { SessionManager } from "../src/session/session-manager";
import { sessionMessagePersistenceKey } from "../src/session/turn-persistence";
import { createInMemoryAuthStorage } from "../test/helpers/agent-session-setup";

const file = Bun.argv[2];
if (!file) throw new Error("usage: giant-session.bench.ts <copy-of-session.jsonl>");

/** Mean of `iterations` runs after one warm-up run, which a memo may spend building itself. */
function time<T>(label: string, iterations: number, run: () => T): T {
	const warmStart = Bun.nanoseconds();
	let result = run();
	const warmMs = (Bun.nanoseconds() - warmStart) / 1e6;
	const start = Bun.nanoseconds();
	for (let i = 0; i < iterations; i++) result = run();
	const ms = (Bun.nanoseconds() - start) / 1e6;
	console.log(
		`${label}: first ${warmMs.toFixed(2)} ms, then ${(ms / iterations).toFixed(3)} ms/op (${iterations} ops)`,
	);
	return result;
}

const loadStart = Bun.nanoseconds();
const manager = await SessionManager.open(path.resolve(file));
console.log(`open: ${((Bun.nanoseconds() - loadStart) / 1e6).toFixed(0)} ms`);
console.log(`branch: ${manager.getBranchView().length} entries`);

time("rebuild persisted-key set over the branch", 5, () => {
	const keys = new Set<string>();
	for (const entry of manager.getBranchView()) {
		if (entry.type !== "message") continue;
		const key = sessionMessagePersistenceKey(entry.message);
		if (key !== undefined) keys.add(key);
	}
	return keys.size;
});
time("tree position after an append", 20, () => {
	manager.appendCustomEntry("bench_marker", {});
	return manager.getTreePosition();
});

const registry = new ModelRegistry(createInMemoryAuthStorage());
const catalog = registry.getAll();
const selector = `${catalog.at(-1)!.provider}/${catalog.at(-1)!.id}`;
console.log(`catalog: ${catalog.length} models`);
time("exact model lookup in the catalog", 200, () =>
	resolveModelOverride([selector], { getAvailable: () => catalog }, undefined, { exactOnly: true }),
);
