/**
 * SQLite read worker thread: opens a database read-only and renders what a `read` of it selects, off its host's event
 * loop. A query can scan a large file for many seconds, which froze the UI; here an abort ends the thread instead.
 * Spawned by `readSqliteOffThread` through the CLI host's `__omp_worker_sqlite_read` selector, or loaded directly
 * outside a CLI host.
 */
import { parentPort } from "node:worker_threads";
import { errorMessage, isRecord } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { renderSqliteRead, type SqliteReadText } from "./read-sqlite";

export interface SqliteReadRequest {
	absolutePath: string;
	subPath: string;
	queryString: string;
}

export type SqliteReadWorkerInbound = { type: "ping" } | ({ type: "read" } & SqliteReadRequest);

export type SqliteReadWorkerOutbound =
	| { type: "pong" }
	| { type: "read"; read: SqliteReadText }
	| { type: "error"; error: string };

if (!parentPort) throw new Error("sqlite read worker: missing parentPort");

const port = parentPort;

function send(message: SqliteReadWorkerOutbound): void {
	port.postMessage(message);
}

function handle(data: unknown): void {
	if (!isRecord(data)) return;
	if (data.type === "ping") {
		send({ type: "pong" });
		return;
	}
	const { absolutePath, subPath, queryString } = data;
	if (data.type !== "read" || typeof absolutePath !== "string" || typeof subPath !== "string") return;
	if (typeof queryString !== "string") return;
	renderSqliteRead(absolutePath, subPath, queryString).then(
		read => send({ type: "read", read }),
		error => send({ type: "error", error: errorMessage(error) }),
	);
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
