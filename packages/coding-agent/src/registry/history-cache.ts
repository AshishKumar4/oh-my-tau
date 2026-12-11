/**
 * What a scan reads from each subagent transcript, kept across processes in one SQLite store
 * (`~/.omp/agent/cache/subagent-history.db`): its usage history (`readPersistedAgentHistory`) and its opening
 * records (`readTranscriptPrefix`). Without it every start re-reads every transcript of a resumed tree: tens of
 * gigabytes for a root with thousands of subagents. A row is keyed by the transcript's path and serves only while
 * the file keeps the size and mtime it was read at, so the store holds nothing a scan cannot rebuild.
 *
 * ```text
 * history (file TEXT PRIMARY KEY, stamp TEXT, value TEXT JSON)
 * prefix (file TEXT PRIMARY KEY, stamp TEXT, value TEXT JSON)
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
import type { TranscriptPrefix } from "./persisted-scan";

const FORMAT_VERSION = 1;

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS history (
	file TEXT NOT NULL PRIMARY KEY,
	stamp TEXT NOT NULL,
	value TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS prefix (
	file TEXT NOT NULL PRIMARY KEY,
	stamp TEXT NOT NULL,
	value TEXT NOT NULL
) WITHOUT ROWID;
`;

type Table = "history" | "prefix";

export class SubagentHistoryCache {
	readonly #select: Record<Table, Statement<{ value: string }, [string, string]>>;
	readonly #upsert: Record<Table, Statement<unknown, [string, string, string]>>;

	private constructor(db: Database) {
		if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version !== FORMAT_VERSION) {
			db.run("DROP TABLE IF EXISTS history");
			db.run("DROP TABLE IF EXISTS prefix");
		}
		db.run(SCHEMA);
		db.run(`PRAGMA user_version = ${FORMAT_VERSION}`);
		const select = (table: Table) =>
			db.prepare<{ value: string }, [string, string]>(`SELECT value FROM ${table} WHERE file = ? AND stamp = ?`);
		const upsert = (table: Table) =>
			db.prepare<unknown, [string, string, string]>(
				`INSERT INTO ${table} (file, stamp, value) VALUES (?, ?, ?) ON CONFLICT (file) DO UPDATE SET stamp = excluded.stamp, value = excluded.value`,
			);
		this.#select = { history: select("history"), prefix: select("prefix") };
		this.#upsert = { history: upsert("history"), prefix: upsert("prefix") };
	}

	/** Open (creating if needed) the store at `dbPath`, quarantining a corrupt one once. */
	static open(dbPath: string): SubagentHistoryCache {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		return openSqliteDatabaseSync(dbPath, db => new SubagentHistoryCache(db), { recoverCorruption: true });
	}

	/** The history read from `file` at `stamp`, if this store holds it. Never throws. */
	get(file: string, stamp: string): AgentHistorySummary | undefined {
		return parseHistory(this.#read("history", file, stamp));
	}

	/** Remember the history read from `file` at `stamp`; a failed write only costs the next start a re-read. */
	put(file: string, stamp: string, history: AgentHistorySummary): void {
		this.#write("history", file, stamp, history);
	}

	/** The opening records read from `file` at `stamp`, if this store holds them. Never throws. */
	getPrefix(file: string, stamp: string): TranscriptPrefix | undefined {
		return parsePrefix(this.#read("prefix", file, stamp));
	}

	/** Remember the opening records read from `file` at `stamp`. */
	putPrefix(file: string, stamp: string, prefix: TranscriptPrefix): void {
		this.#write("prefix", file, stamp, prefix);
	}

	#read(table: Table, file: string, stamp: string): unknown {
		try {
			const row = this.#select[table].get(file, stamp);
			return row ? JSON.parse(row.value) : undefined;
		} catch (error) {
			logger.debug("subagent history cache read failed", { table, error: String(error) });
			return undefined;
		}
	}

	#write(table: Table, file: string, stamp: string, value: object): void {
		try {
			this.#upsert[table].run(file, stamp, JSON.stringify(value));
		} catch (error) {
			logger.debug("subagent history cache write failed", { table, error: String(error) });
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

function parsePrefix(value: unknown): TranscriptPrefix | undefined {
	if (!isRecord(value) || typeof value.incomplete !== "boolean" || !isRecord(value.history)) return undefined;
	const { agent, modelRole, resolvedModel, resolvedModelIsFallback, readOnly } = value.history;
	const history: TranscriptPrefix["history"] = {};
	if (typeof agent === "string") history.agent = agent;
	if (typeof modelRole === "string") history.modelRole = modelRole;
	if (typeof resolvedModel === "string") history.resolvedModel = resolvedModel;
	if (typeof resolvedModelIsFallback === "boolean") history.resolvedModelIsFallback = resolvedModelIsFallback;
	if (typeof readOnly === "boolean") history.readOnly = readOnly;
	const prefix: TranscriptPrefix = { incomplete: value.incomplete, history };
	if (typeof value.activity === "string") prefix.activity = value.activity;
	if (typeof value.createdAt === "number") prefix.createdAt = value.createdAt;
	return prefix;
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
