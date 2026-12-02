import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearArtifactCache, getArtifactCacheStats } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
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

/** `<root>/<project>/<session>.jsonl` plus its artifact dir holding one 5-byte file; every entry backdated by `days`. */
async function session(root: string, project: string, name: string, days: number): Promise<string> {
	const artifacts = path.join(root, project, name);
	await fs.mkdir(artifacts, { recursive: true });
	await Bun.write(`${artifacts}.jsonl`, "{}\n");
	await Bun.write(path.join(artifacts, "bash-1.log"), "hello");
	await age(path.join(artifacts, "bash-1.log"), days);
	await age(`${artifacts}.jsonl`, days);
	await age(artifacts, days);
	return artifacts;
}

const exists = (target: string) =>
	fs.stat(target).then(
		() => true,
		() => false,
	);

// Contract: `/debug` → Clear artifact cache removes only session artifact directories. Treating a
// project folder as one deleted every transcript in it.
describe("artifact cache", () => {
	it("removes stale artifact dirs but keeps transcripts and project folders", async () => {
		const root = sessionsRoot();
		const stale = await session(root, "-old-project", "stale", 60);
		const fresh = await session(root, "-old-project", "fresh", 1);
		await age(path.join(root, "-old-project"), 60);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 1 });
		expect(await exists(stale)).toBe(false);
		expect(await exists(`${stale}.jsonl`)).toBe(true);
		expect(await exists(fresh)).toBe(true);
		expect(await exists(`${fresh}.jsonl`)).toBe(true);
	});

	it("keeps artifacts of a session whose transcript was written recently", async () => {
		const root = sessionsRoot();
		const resumed = await session(root, "-project", "resumed", 60);
		await age(`${resumed}.jsonl`, 0);

		expect(await clearArtifactCache(root, 30)).toEqual({ removed: 0 });
		expect(await exists(path.join(resumed, "bash-1.log"))).toBe(true);
	});

	it("reports artifact dirs, not transcripts, in the stats", async () => {
		const root = sessionsRoot();
		await session(root, "-a", "one", 40);
		await session(root, "-b", "two", 2);
		await Bun.write(path.join(root, "-b", "no-artifacts.jsonl"), "{}\n".repeat(100));

		const stats = await getArtifactCacheStats(root);
		expect(stats.count).toBe(2);
		expect(stats.totalSize).toBe(10);
		expect(Date.now() - (stats.oldestDate?.getTime() ?? 0)).toBeGreaterThan(39 * DAY_MS);
	});
});
