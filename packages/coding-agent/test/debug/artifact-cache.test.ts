import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearArtifactCache, getArtifactCacheStats } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { TempDir } from "@oh-my-pi/pi-utils";

const DAY_MS = 86_400_000;
const roots: TempDir[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => root.remove()));
});

function sessionsRoot(): string {
	const root = TempDir.createSync("@omp-artifact-cache-");
	roots.push(root);
	return root.path();
}

async function age(target: string, days: number): Promise<void> {
	const when = new Date(Date.now() - days * DAY_MS);
	await fs.utimes(target, when, when);
}

/**
 * A session `<dir>.jsonl` with its artifact dir `<dir>/` holding one 5-byte tool-output artifact,
 * every entry backdated by `days`. `dir` may sit inside another session's artifact dir (a subagent).
 */
async function session(dir: string, days: number): Promise<string> {
	await fs.mkdir(dir, { recursive: true });
	await Bun.write(`${dir}.jsonl`, "{}\n");
	await Bun.write(path.join(dir, "0.bash.log"), "hello");
	await age(path.join(dir, "0.bash.log"), days);
	await age(`${dir}.jsonl`, days);
	await age(dir, days);
	return dir;
}

const exists = (target: string) =>
	fs.stat(target).then(
		() => true,
		() => false,
	);

// Contract: `/debug` → Clear artifact cache removes only disposable tool output. Removing whole
// directories deleted every transcript under them, persisted subagents' included, so they could
// no longer be revived.
describe("artifact cache", () => {
	it("removes a stale session's tool output but keeps transcripts and project folders", async () => {
		const root = sessionsRoot();
		const stale = await session(path.join(root, "-old-project", "stale"), 60);
		const fresh = await session(path.join(root, "-old-project", "fresh"), 1);
		await age(path.join(root, "-old-project"), 60);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 1 });
		expect(await exists(path.join(stale, "0.bash.log"))).toBe(false);
		expect(await exists(`${stale}.jsonl`)).toBe(true);
		expect(await exists(path.join(fresh, "0.bash.log"))).toBe(true);
	});

	it("keeps a stale parent's persisted subagents and the state their revival reads", async () => {
		const root = sessionsRoot();
		const parent = path.join(root, "-project", "parent");
		// A persisted child as the task tool leaves it: transcript, output, sidecar, its own artifacts
		// and a nested subagent. Inner sessions first, so ageing an outer one is not undone.
		const grandchild = await session(path.join(parent, "AstraGEMM", "AttentionAstraHigh"), 60);
		const child = await session(path.join(parent, "AstraGEMM"), 60);
		await Bun.write(`${child}.md`, "child output");
		await Bun.write(`${child}.json`, "{}");
		const revived = await session(path.join(parent, "Revived"), 0);
		await Bun.write(path.join(parent, "better-compact", "state.json"), "{}");
		await session(parent, 60);

		await clearArtifactCache(root, 30);

		for (const kept of [
			`${parent}.jsonl`,
			`${child}.jsonl`,
			`${child}.md`,
			`${child}.json`,
			`${grandchild}.jsonl`,
			`${revived}.jsonl`,
			path.join(revived, "0.bash.log"),
			path.join(parent, "better-compact", "state.json"),
		]) {
			expect({ kept, exists: await exists(kept) }).toEqual({ kept, exists: true });
		}
		for (const removed of [parent, child, grandchild].map(dir => path.join(dir, "0.bash.log"))) {
			expect({ removed, exists: await exists(removed) }).toEqual({ removed, exists: false });
		}
	});

	it("removes a stale session's recorded local:// spills, never a `<N>.log` the agent wrote", async () => {
		const root = sessionsRoot();
		const stale = await session(path.join(root, "-project", "stale"), 60);
		const localRoot = path.join(stale, "local");
		// The agent writes `local://7.log` itself before any spill: the allocator skips that id.
		await Bun.write(path.join(localRoot, "7.log"), "the model's notes");
		await Bun.write(path.join(localRoot, "notes.md"), "kept");
		const spills = new ArtifactManager(localRoot, stale);
		const first = await spills.save("spill one");
		const second = await spills.save("spill two");
		expect([first, second]).toEqual(["8", "9"]);
		await age(stale, 60);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 3 });
		expect(await exists(path.join(localRoot, "8.log"))).toBe(false);
		expect(await exists(path.join(localRoot, "9.log"))).toBe(false);
		expect(await exists(path.join(localRoot, "7.log"))).toBe(true);
		expect(await exists(path.join(localRoot, "notes.md"))).toBe(true);
		// The ledger goes with the spills it recorded.
		expect(await exists(path.join(stale, "local-spills"))).toBe(false);
	});

	it("keeps an unrecorded `<N>.log` at a stale session's local:// root", async () => {
		const root = sessionsRoot();
		const stale = await session(path.join(root, "-project", "stale"), 60);
		await Bun.write(path.join(stale, "local", "3.log"), "written by the agent");
		await age(stale, 60);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 1 });
		expect(await exists(path.join(stale, "local", "3.log"))).toBe(true);
	});

	it("keeps tool output of a session whose transcript was written recently", async () => {
		const root = sessionsRoot();
		const resumed = await session(path.join(root, "-project", "resumed"), 60);
		await age(`${resumed}.jsonl`, 0);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 0 });
		expect(await exists(path.join(resumed, "0.bash.log"))).toBe(true);
	});

	it("reports tool-output artifacts, not transcripts, in the stats", async () => {
		const root = sessionsRoot();
		await session(path.join(root, "-a", "one"), 40);
		const two = await session(path.join(root, "-b", "two"), 2);
		await session(path.join(two, "Worker"), 2);
		await Bun.write(path.join(root, "-b", "no-artifacts.jsonl"), "{}\n".repeat(100));

		const stats = await getArtifactCacheStats(root);
		expect(stats.count).toBe(3);
		expect(stats.totalSize).toBe(15);
		expect(Date.now() - (stats.oldestDate?.getTime() ?? 0)).toBeGreaterThan(39 * DAY_MS);
	});
});
