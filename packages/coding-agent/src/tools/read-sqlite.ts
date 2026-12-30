import type { Database } from "bun:sqlite";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ToolSession } from "../sdk";
import type { ReadToolDetails } from "./details/read";
import { applyListLimit } from "./list-limit";
import type { LimitsInput } from "./output-meta";
import { resolveReadPath } from "./path-utils";
import { prependSuffixResolutionNotice, toReadTruncationStats } from "./read-format";
import {
	findSuffixMatchCached,
	isNotFoundError,
	isRemoteMountPath,
	type SuffixMatchCache,
} from "./read-path-resolution";
import { readSqliteOffThread } from "./sqlite-read-client";
import * as sqlite from "./sqlite-reader";
import { DEFAULT_MAX_LINES, truncateHead } from "./streaming-output";
import { throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

interface ResolvedSqliteReadPath {
	absolutePath: string;
	sqliteSubPath: string;
	queryString: string;
	suffixResolution?: { from: string; to: string };
}

/** Throws when the path cannot be stat'ed; a FIFO or device is never sniffed, since that can block. */
async function isSqliteRegularFile(absolutePath: string): Promise<boolean> {
	const stat = await Bun.file(absolutePath).stat();
	return stat.isFile() && (await sqlite.isSqliteFile(absolutePath));
}

export async function resolveSqliteReadPath(
	session: ToolSession,
	readPath: string,
	suffixCache: SuffixMatchCache,
	signal?: AbortSignal,
): Promise<ResolvedSqliteReadPath | null> {
	for (const { sqlitePath, subPath, queryString } of sqlite.parseSqlitePathCandidates(readPath)) {
		const absolutePath = await resolveReadPath(sqlitePath, session.cwd);
		try {
			if (await isSqliteRegularFile(absolutePath)) return { absolutePath, sqliteSubPath: subPath, queryString };
			continue;
		} catch (error) {
			if (!isNotFoundError(error) || isRemoteMountPath(absolutePath)) continue;
		}
		const suffixMatch = await findSuffixMatchCached(session, suffixCache, sqlitePath, signal);
		if (!suffixMatch) continue;
		try {
			if (await isSqliteRegularFile(suffixMatch.absolutePath)) {
				return {
					absolutePath: suffixMatch.absolutePath,
					sqliteSubPath: subPath,
					queryString,
					suffixResolution: { from: sqlitePath, to: suffixMatch.displayPath },
				};
			}
		} catch (retryError) {
			if (!isNotFoundError(retryError)) throw retryError;
		}
	}

	// A SQLite file without a database extension is recognized by its header alone.
	for (const candidate of sqlite.parseSqliteSelectorBoundaryCandidates(readPath)) {
		const absolutePath = await resolveReadPath(candidate.sqlitePath, session.cwd);
		if (!(await isSqliteRegularFile(absolutePath).catch(() => false))) continue;
		return { absolutePath, sqliteSubPath: candidate.subPath, queryString: candidate.queryString };
	}
	return null;
}

/** Renders every selector but the table listing, which is truncated and limit-flagged separately. */
function renderSelection(
	db: Database,
	selector: Exclude<sqlite.SqliteSelector, { kind: "list" }>,
	dbPath: string,
): string {
	switch (selector.kind) {
		case "schema": {
			const { table, sampleLimit } = selector;
			const sample = sqlite.queryRows(db, table, { limit: sampleLimit, offset: 0 });
			const schema = sqlite.getTableSchema(db, table);
			const output = sqlite.renderSchema(schema, { columns: sample.columns, rows: sample.rows });
			const remaining = sqlite.formatRemainingRows(sample.totalCount, sample.rows.length);
			if (remaining === null) return output;
			return `${output}\n[${remaining}; append :${table}?limit=20&offset=${sample.rows.length} to the database path to continue]`;
		}
		case "row": {
			const { table, key } = selector;
			const lookup = sqlite.resolveTableRowLookup(db, table);
			const row =
				lookup.kind === "pk" ? sqlite.getRowByKey(db, table, lookup, key) : sqlite.getRowByRowId(db, table, key);
			return row ? sqlite.renderRow(row) : `No row found in table '${table}' for key '${key}'.`;
		}
		case "query": {
			const { table, offset, limit, where, order } = selector;
			const { columns, rows, totalCount } = sqlite.queryRows(db, table, selector);
			return sqlite.renderTable(columns, rows, { totalCount, offset, limit, table, dbPath, where, order });
		}
		case "raw": {
			const { sql, page } = selector;
			const result = sqlite.executeReadQuery(db, sql, page);
			const output = sqlite.renderTable(result.columns, result.rows, {
				totalCount: { kind: "exact", rows: result.rows.length },
				offset: 0,
				limit: result.rows.length || DEFAULT_MAX_LINES,
				table: "query",
				dbPath,
			});
			if (!result.truncated) return output;
			if (!page) {
				return `${output}\n[Output capped at ${sqlite.MAX_RAW_QUERY_ROWS} rows; add a LIMIT/OFFSET clause to the query to page through more]`;
			}
			const offset = String(page.offset + result.rows.length);
			const next = new URLSearchParams({ q: sql, limit: String(page.limit), offset });
			return `${output}\n[More rows; append ?${next} to the database path to continue]`;
		}
	}
}

/** Head-truncates a listing to the output budget, recording the truncation on `details`. */
export function headTruncatedResult(
	details: ReadToolDetails,
	text: string,
	sourcePath: string,
	limits?: LimitsInput,
): AgentToolResult<ReadToolDetails> {
	const truncation = truncateHead(text, { maxLines: Number.MAX_SAFE_INTEGER });
	const resultBuilder = toolResult<ReadToolDetails>(details).text(truncation.content).sourcePath(sourcePath);
	if (limits) resultBuilder.limits(limits);
	if (truncation.truncated) {
		details.truncation = toReadTruncationStats(truncation);
		resultBuilder.truncation(truncation, { direction: "head" });
	}
	return resultBuilder.done();
}

/** What a SQLite read renders, off the host's event loop: a selection, or the table listing and whether it hit its limit. */
export type SqliteReadText =
	| { kind: "selection"; output: string }
	| { kind: "list"; output: string; limitReached: number | undefined };

/** The selection `subPath` and `queryString` name in the database at `absolutePath`, rendered as a read shows it. */
export async function renderSqliteRead(
	absolutePath: string,
	subPath: string,
	queryString: string,
): Promise<SqliteReadText> {
	const selector = sqlite.parseSqliteSelector(subPath, queryString);
	const db = await sqlite.openSqliteReadConnection(absolutePath);
	try {
		if (selector.kind !== "list") return { kind: "selection", output: renderSelection(db, selector, absolutePath) };
		const listLimit = applyListLimit(sqlite.listTables(db), { limit: 500 });
		return {
			kind: "list",
			output: sqlite.renderTableList(listLimit.items),
			limitReached: listLimit.meta.resultLimit?.reached,
		};
	} finally {
		db.close();
	}
}

export async function readSqlite(
	resolvedSqlitePath: ResolvedSqliteReadPath,
	signal?: AbortSignal,
): Promise<AgentToolResult<ReadToolDetails>> {
	throwIfAborted(signal);
	const { absolutePath, suffixResolution } = resolvedSqlitePath;
	const details: ReadToolDetails = { resolvedPath: absolutePath, suffixResolution };
	// A query can scan for seconds: it runs on a thread of its own, which an abort stops.
	const read = await readSqliteOffThread(
		{ absolutePath, subPath: resolvedSqlitePath.sqliteSubPath, queryString: resolvedSqlitePath.queryString },
		signal,
	);
	const output = prependSuffixResolutionNotice(read.output, suffixResolution);
	if (read.kind === "selection") {
		return toolResult<ReadToolDetails>(details).text(output).sourcePath(absolutePath).done();
	}
	return headTruncatedResult(details, output, absolutePath, { resultLimit: read.limitReached });
}
