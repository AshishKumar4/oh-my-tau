import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createReportBundle } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { getConfigRootDir, getLogsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

const MiB = 1024 * 1024;
const ENV_NAMES = ["PI_CODING_AGENT_DIR", "XDG_STATE_HOME", "HOME", "USERPROFILE"] as const;
const originalEnv = ENV_NAMES.map(name => process.env[name]);

afterEach(async () => {
	ENV_NAMES.forEach((name, index) => {
		const value = originalEnv[index];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	});
	setAgentDir(originalEnv[0] ?? path.join(getConfigRootDir(), "agent"));
	await cleanupTempDirs();
});

/** A sparse file of `size` zero bytes, last modified `ageSeconds` ago: large on paper, instant to write. */
async function sparse(filePath: string, size: number, ageSeconds: number): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, "");
	await fs.truncate(filePath, size);
	const modified = new Date(Date.now() - ageSeconds * 1000);
	await fs.utimes(filePath, modified, modified);
}

it("bundles a bounded slice of a session folder far larger than the bounds", async () => {
	const root = await tempDir("omp-report-bounds-");
	if (process.platform === "linux" || process.platform === "darwin") {
		await fs.mkdir(path.join(root, "state", "omp"), { recursive: true });
		process.env.XDG_STATE_HOME = path.join(root, "state");
	} else {
		process.env.HOME = root;
		process.env.USERPROFILE = root;
	}
	setAgentDir(path.join(getConfigRootDir(), "agent"));
	await fs.mkdir(getLogsDir(), { recursive: true });

	const sessionFile = path.join(root, "sessions", "main.jsonl");
	const artifacts = sessionFile.slice(0, -6);
	await sparse(sessionFile, 80 * MiB, 0);
	await sparse(path.join(artifacts, "big-lane.jsonl"), 40 * MiB, 1);
	await sparse(path.join(artifacts, "image.bin"), 20 * MiB, 2);
	for (let index = 0; index < 12; index++) {
		await sparse(path.join(artifacts, "nested", `out-${index}.txt`), 15 * MiB, 10 + index);
	}

	const result = await createReportBundle({ sessionFile });
	const members = await new Bun.Archive(await Bun.file(result.path).bytes()).files();
	const size = async (name: string) => (await members.get(name)?.bytes())?.length ?? 0;

	expect(await size("session.jsonl")).toBe(64 * MiB);
	expect(await size("artifacts/big-lane.jsonl")).toBe(16 * MiB);
	expect(members.has("artifacts/image.bin")).toBe(false);
	let artifactBytes = 0;
	for (const name of members.keys()) if (name.startsWith("artifacts/")) artifactBytes += await size(name);
	expect(artifactBytes).toBeLessThanOrEqual(128 * MiB);
	expect(artifactBytes).toBeGreaterThan(100 * MiB);
	const omitted = (await members.get("omitted.txt")?.text()) ?? "";
	expect(omitted).toContain(`session.jsonl: kept the last ${64 * MiB} of ${80 * MiB} bytes`);
	expect(omitted).toContain("artifacts: left out");
});
