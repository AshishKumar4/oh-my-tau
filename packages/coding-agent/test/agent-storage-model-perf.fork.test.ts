import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const MODEL_PERF_FLUSH_DELAY_MS = 60_000;
const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const AGENT_STORAGE_MODULE = path.resolve(import.meta.dir, "../src/session/agent-storage.ts");

async function runProbe(script: string, env: NodeJS.ProcessEnv): Promise<{ exitCode: number; stderr: string }> {
	const child = Bun.spawn([process.execPath, "--eval", script], {
		cwd: REPO_ROOT,
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	return { exitCode, stderr };
}

async function flushPerf(...writes: Promise<void>[]): Promise<void> {
	vi.advanceTimersByTime(MODEL_PERF_FLUSH_DELAY_MS);
	await Promise.all(writes);
}
describe("AgentStorage model perf aggregates", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(async () => {
		vi.useRealTimers();
		AgentStorage.close();
		if (tempDir) {
			await tempDir.remove();
			tempDir = undefined as unknown as TempDir;
		}
	});

	async function openStorage(): Promise<AgentStorage> {
		tempDir = TempDir.createSync("@omp-agent-storage-perf-");
		return AgentStorage.open(path.join(tempDir.path(), "agent.db"));
	}

	it("keeps standard, Fast and Ultrafast samples separate across close and reopen", async () => {
		const storage = await openStorage();
		const dbPath = path.join(tempDir.path(), "agent.db");
		void storage.recordModelPerf("openai-codex/gpt-6-astra", { outputTokens: 100, durationMs: 4000, ttftMs: 500 });
		void storage.recordModelPerf(
			"openai-codex/gpt-6-astra",
			{ outputTokens: 100, durationMs: 1000, ttftMs: 100 },
			"priority",
		);
		void storage.recordModelPerf(
			"openai-codex/gpt-6-astra",
			{ outputTokens: 100, durationMs: 250, ttftMs: 50 },
			"ultrafast",
		);
		AgentStorage.close();
		const reopened = await AgentStorage.open(dbPath);
		const stats = reopened.getModelPerf();
		expect(stats.get("openai-codex/gpt-6-astra")?.tps).toBe(25);
		expect(stats.get("openai-codex/gpt-6-astra@priority")?.tps).toBe(100);
		expect(stats.get("openai-codex/gpt-6-astra@ultrafast")?.tps).toBe(400);
		const pending = reopened.recordModelPerf(
			"openai-codex/gpt-6-astra",
			{ outputTokens: 50, durationMs: 125 },
			"ultrafast",
		);
		await flushPerf(pending);
		expect(reopened.getModelPerf().get("openai-codex/gpt-6-astra@ultrafast")?.samples).toBe(2);
		expect(reopened.getModelPerf().get("openai-codex/gpt-6-astra")?.samples).toBe(1);
	});

	it.each([5, 6])(
		"preserves the correct backfill behavior when reopening schema v%s with a v1 marker",
		async version => {
			vi.useRealTimers();
			tempDir = TempDir.createSync("@omp-perf-v1-preserve-");
			const agentDir = tempDir.join("agent");
			const env = {
				...process.env,
				PI_CODING_AGENT_DIR: agentDir,
				PI_CONFIG_DIR: path.relative(os.homedir(), tempDir.path()),
				XDG_CONFIG_HOME: tempDir.join("xdg"),
				XDG_DATA_HOME: tempDir.join("data"),
				XDG_STATE_HOME: tempDir.join("state"),
			};
			const initial = await runProbe(
				[
					'import { Database } from "bun:sqlite";',
					'import * as fs from "node:fs";',
					'import * as path from "node:path";',
					'import { getStatsDbPath } from "@oh-my-pi/pi-utils";',
					`import { AgentStorage } from ${JSON.stringify(AGENT_STORAGE_MODULE)};`,
					"const storage = await AgentStorage.open();",
					'void storage.recordModelPerf("openai/repro", { outputTokens: 30, durationMs: 3000 });',
					"AgentStorage.close();",
					`const db = new Database(${JSON.stringify(path.join(agentDir, "agent.db"))});`,
					'db.run("INSERT OR REPLACE INTO meta VALUES (?, ?)", ["model_perf_backfill", "complete"]);',
					// A v5 or v6 database predates the v7 frecency columns; drop them so the fixture has that shape.
					`for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%_usage'").all()) {`,
					'\tconst columns = new Set(db.query("PRAGMA table_info(" + name + ")").all().map(column => column.name));',
					'\tfor (const column of ["frecency", "frecency_at", "frecency_count"]) if (columns.has(column)) db.run("ALTER TABLE " + name + " DROP COLUMN " + column);',
					"}",
					'db.run("DELETE FROM schema_version");',
					`db.run("INSERT INTO schema_version VALUES (?)", [${version}]);`,
					"db.close();",
					"const statsPath = getStatsDbPath(); fs.mkdirSync(path.dirname(statsPath), { recursive: true });",
					"const stats = new Database(statsPath);",
					'stats.run("CREATE TABLE messages (provider TEXT, model TEXT, output_tokens INTEGER, duration INTEGER, ttft INTEGER, stop_reason TEXT, timestamp INTEGER, service_tier TEXT)");',
					'stats.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["openai", "repro", 40, 1000, null, "stop", Date.now(), "ultrafast"]);',
					"stats.close();",
				].join("\n"),
				env,
			);
			expect(initial.exitCode, initial.stderr).toBe(0);
			const reopened = await runProbe(
				[
					`import { AgentStorage } from ${JSON.stringify(AGENT_STORAGE_MODULE)};`,
					"const storage = await AgentStorage.open();",
					"storage.getModelPerf();",
					"await Promise.resolve();",
					'void storage.recordModelPerf("openai/repro", { outputTokens: 20, durationMs: 1000 }, "priority");',
					"AgentStorage.close();",
				].join("\n"),
				env,
			);
			expect(reopened.exitCode, reopened.stderr).toBe(0);
			const db = new Database(path.join(agentDir, "agent.db"), { readonly: true });
			try {
				const rows = db
					.query<{ model_key: string; samples: number; output_tokens: number }, []>(
						"SELECT model_key, samples, output_tokens FROM model_perf ORDER BY model_key",
					)
					.all();
				expect(rows).toEqual(
					version === 6
						? [
								{ model_key: "openai/repro", samples: 1, output_tokens: 30 },
								{ model_key: "openai/repro@priority", samples: 1, output_tokens: 20 },
							]
						: [
								{ model_key: "openai/repro@priority", samples: 1, output_tokens: 20 },
								{ model_key: "openai/repro@ultrafast", samples: 1, output_tokens: 40 },
							],
				);
				expect(
					db.query<{ value: string }, []>("SELECT value FROM meta WHERE key='model_perf_backfill_v2'").get()
						?.value,
				).toBe("complete");
			} finally {
				db.close();
			}
		},
	);
});
