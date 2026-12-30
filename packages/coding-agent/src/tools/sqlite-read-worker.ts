/**
 * SQLite read process: opens a database read-only and renders what a `read` of it selects, apart from the host. A
 * query can scan a large file for many seconds, and SQLite cannot be interrupted from another thread, so the host
 * ends a read by killing this process. Started by `readSqliteApart` through the CLI's `__omp_worker_sqlite_read`
 * selector.
 */
import { errorMessage, isRecord } from "@oh-my-pi/pi-utils";
import { renderSqliteRead, type SqliteReadText } from "./read-sqlite";

export interface SqliteReadRequest {
	absolutePath: string;
	subPath: string;
	queryString: string;
}

export type SqliteReadWorkerInbound = { type: "read" } & SqliteReadRequest;

/** `ready` comes first: the host sends its read only once this process listens. */
export type SqliteReadWorkerOutbound =
	| { type: "ready" }
	| { type: "read"; read: SqliteReadText }
	| { type: "error"; error: string };

export interface SqliteReadTransport {
	send(message: SqliteReadWorkerOutbound): void;
	onMessage(handler: (message: unknown) => void): () => void;
}

export function startSqliteReadProcess(transport: SqliteReadTransport): void {
	transport.onMessage(data => {
		if (!isRecord(data) || data.type !== "read") return;
		const { absolutePath, subPath, queryString } = data;
		if (typeof absolutePath !== "string" || typeof subPath !== "string" || typeof queryString !== "string") return;
		renderSqliteRead(absolutePath, subPath, queryString).then(
			read => transport.send({ type: "read", read }),
			error => transport.send({ type: "error", error: errorMessage(error) }),
		);
	});
	transport.send({ type: "ready" });
}
