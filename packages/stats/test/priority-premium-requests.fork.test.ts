import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getRecentRequests } from "@oh-my-pi/omp-stats/db";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-priority-");

interface SessionLines {
	lines: Array<Record<string, unknown>>;
}

async function writeSession(folder: string, name: string, { lines }: SessionLines): Promise<string> {
	const dir = path.join(getSessionsDir(), folder);
	await fs.mkdir(dir, { recursive: true });
	const filePath = path.join(dir, name);
	const text = `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;
	await fs.writeFile(filePath, text);
	return filePath;
}

function assistantEntry(opts: {
	id: string;
	parentId?: string | null;
	provider: string;
	api?: string;
	premiumRequests?: number;
	serviceTier?: string;
}): Record<string, unknown> {
	return {
		type: "message",
		id: opts.id,
		parentId: opts.parentId ?? null,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: opts.api ?? "openai-responses",
			provider: opts.provider,
			model: "gpt-5.4",
			stopReason: "stop",
			timestamp: Date.now(),
			...(opts.serviceTier !== undefined ? { serviceTier: opts.serviceTier } : {}),
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				...(opts.premiumRequests !== undefined ? { premiumRequests: opts.premiumRequests } : {}),
			},
		},
	};
}

describe("priority service-tier premium-request backfill", () => {
	it("preserves recorded serving tiers through parsing, SQL persistence and repeated sync", async () => {
		const entries = [
			{ id: "served-standard", tier: "default" },
			{ id: "served-ultrafast", tier: "ultrafast" },
			{ id: "served-ultrafast-zero", tier: "ultrafast" },
			{ id: "served-flex", tier: "flex" },
		].map(({ id, tier }, index) => ({
			type: "message",
			id,
			parentId: null,
			timestamp: new Date(Date.now() + index).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-6-astra",
				serviceTier: tier,
				stopReason: "stop",
				timestamp: Date.now() + index,
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					...(id !== "served-ultrafast" ? { premiumRequests: 0 } : {}),
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		}));
		const file = await writeSession("--tmp--tier-proj", "tier-evidence.jsonl", {
			lines: [
				{ type: "session", version: 1, id: "tiers", timestamp: new Date().toISOString(), cwd: "/tmp/tier-proj" },
				{
					type: "service_tier_change",
					id: "configured",
					timestamp: new Date().toISOString(),
					serviceTier: "priority",
				},
				...entries,
			],
		});
		await syncAllSessions();
		const actual = getRecentRequests(20).filter(request => request.sessionFile === file);
		expect(
			actual.map(request => [request.entryId, request.serviceTier, request.usage.premiumRequests]).sort(),
		).toEqual([
			["served-flex", "flex", 0],
			["served-standard", "default", 0],
			["served-ultrafast", "ultrafast", 1],
			["served-ultrafast-zero", "ultrafast", 0],
		]);
		const prior = new Database(getStatsDbPath());
		prior.run("UPDATE messages SET premium_requests=1 WHERE entry_id IN ('served-standard','served-ultrafast-zero')");
		prior.run("DELETE FROM file_offsets WHERE session_file=?", [file]);
		prior.close();
		await syncAllSessions();
		expect(
			getRecentRequests(20)
				.filter(request => request.sessionFile === file)
				.map(request => [request.entryId, request.serviceTier, request.usage.premiumRequests])
				.sort(),
		).toEqual(actual.map(request => [request.entryId, request.serviceTier, request.usage.premiumRequests]).sort());
	});
});
