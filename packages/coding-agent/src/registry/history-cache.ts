/**
 * The usage history a scan computes from each subagent transcript (`readPersistedAgentHistory`), kept across
 * processes in one SQLite store (`~/.omp/agent/cache/subagent-history.db`). Without it every start re-reads every
 * transcript of a resumed tree: tens of gigabytes for a root with thousands of subagents. A row is keyed by the
 * transcript's path and serves only while the file keeps the size and mtime it was read at, so the store holds
 * nothing a scan cannot rebuild.
 *
 * ```text
 * history (file TEXT PRIMARY KEY, stamp TEXT, value TEXT JSON)
 * ```
 *
 * The payload format is versioned by `PRAGMA user_version`: bump {@link FORMAT_VERSION} whenever the scan's
 * history changes; a mismatch clears the store.
 */
import type { Database, Statement } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { getSubagentHistoryCachePath } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { openSqliteDatabaseSync } from "@oh-my-pi/pi-utils/sqlite";
import type { AiuTotals } from "../session/aiu-billing";
import type { AgentHistorySummary, AgentMetricsSummary } from "./agent-registry";

const FORMAT_VERSION = 1;

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS history (
	file TEXT NOT NULL PRIMARY KEY,
	stamp TEXT NOT NULL,
	value TEXT NOT NULL
) WITHOUT ROWID;
`;

export class SubagentHistoryCache {
	readonly #select: Statement<{ value: string }, [string, string]>;
	readonly #upsert: Statement<unknown, [string, string, string]>;

	private constructor(db: Database) {
		if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== FORMAT_VERSION) {
			db.run("DROP TABLE IF EXISTS history");
		}
		db.run(SCHEMA);
		db.run(`PRAGMA user_version = ${FORMAT_VERSION}`);
		this.#select = db.prepare("SELECT value FROM history WHERE file = ? AND stamp = ?");
		this.#upsert = db.prepare(
			"INSERT INTO history (file, stamp, value) VALUES (?, ?, ?) ON CONFLICT (file) DO UPDATE SET stamp = excluded.stamp, value = excluded.value",
		);
	}

	/** Open (creating if needed) the store at `dbPath`, quarantining a corrupt one once. */
	static open(dbPath: string): SubagentHistoryCache {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		return openSqliteDatabaseSync(dbPath, db => new SubagentHistoryCache(db), { recoverCorruption: true });
	}

	/** The history read from `file` at `stamp`, if this store holds it. Never throws. */
	get(file: string, stamp: string): AgentHistorySummary | undefined {
		try {
			const row = this.#select.get(file, stamp);
			return row ? parseHistory(JSON.parse(row.value)) : undefined;
		} catch (error) {
			logger.debug("subagent history cache read failed", { error: String(error) });
			return undefined;
		}
	}

	/** Remember the history read from `file` at `stamp`; a failed write only costs the next start a re-read. */
	put(file: string, stamp: string, history: AgentHistorySummary): void {
		try {
			this.#upsert.run(file, stamp, JSON.stringify(history));
		} catch (error) {
			logger.debug("subagent history cache write failed", { error: String(error) });
		}
	}
}

let processCache: SubagentHistoryCache | null | undefined;

/** This process's store; none under `bun test` or when it cannot be opened. */
export function subagentHistoryCache(): SubagentHistoryCache | undefined {
	if (processCache === undefined) {
		try {
			processCache = isBunTestRuntime() ? null : SubagentHistoryCache.open(getSubagentHistoryCachePath());
		} catch (error) {
			logger.debug("subagent history cache unavailable", { error: String(error) });
			processCache = null;
		}
	}
	return processCache ?? undefined;
}

/** The fields `readPersistedAgentHistory` writes, read back from a stored row. */
function parseHistory(value: unknown): AgentHistorySummary | undefined {
	if (!isRecord(value)) return undefined;
	const history: AgentHistorySummary = {};
	if (typeof value.directCost === "number") history.directCost = value.directCost;
	const aiu = parseAiu(value.directAiu);
	if (aiu) history.directAiu = aiu;
	const metrics = parseMetrics(value.metrics);
	if (metrics) history.metrics = metrics;
	if (typeof value.resolvedModel === "string") history.resolvedModel = value.resolvedModel;
	if (typeof value.resolvedModelIsFallback === "boolean")
		history.resolvedModelIsFallback = value.resolvedModelIsFallback;
	if (typeof value.modelRole === "string") history.modelRole = value.modelRole;
	return history;
}

function parseAiu(value: unknown): AiuTotals | undefined {
	if (!isRecord(value) || typeof value.nano !== "number" || typeof value.unknownCalls !== "number") return undefined;
	return { nano: value.nano, unknownCalls: value.unknownCalls };
}

function parseMetrics(value: unknown): AgentMetricsSummary | undefined {
	if (!isRecord(value)) return undefined;
	const { tokens, requests, tools, cost, durationMs, durationKind, contextTokens } = value;
	if (
		typeof tokens !== "number" ||
		typeof requests !== "number" ||
		typeof tools !== "number" ||
		typeof cost !== "number" ||
		typeof durationMs !== "number"
	) {
		return undefined;
	}
	const metrics: AgentMetricsSummary = { tokens, requests, tools, cost, durationMs };
	if (durationKind === "active" || durationKind === "span" || durationKind === "unknown") {
		metrics.durationKind = durationKind;
	}
	if (typeof contextTokens === "number") metrics.contextTokens = contextTokens;
	return metrics;
}
