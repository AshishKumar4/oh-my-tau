/**
 * Reads SQLite databases for `read` on a thread of its own (see `sqlite-read-worker.ts`), one per read: a query can
 * scan a large file for many seconds, and SQLite cannot be interrupted from outside its thread, so an abort ends the
 * thread.
 */
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SQLITE_READ_WORKER_ARG } from "../cli/worker-selectors";
import type { SqliteReadText } from "./read-sqlite";
import type { SqliteReadRequest, SqliteReadWorkerInbound, SqliteReadWorkerOutbound } from "./sqlite-read-worker";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";

const SMOKE_TEST_TIMEOUT_MS = 30_000;

/** What `request` selects in its database, rendered as `read` shows it; rejects once `signal` aborts. */
export function readSqliteOffThread(request: SqliteReadRequest, signal?: AbortSignal): Promise<SqliteReadText> {
	throwIfAborted(signal);
	const worker = spawnWorker();
	const { promise, resolve, reject } = Promise.withResolvers<SqliteReadText>();
	const onAbort = () => reject(new ToolAbortError(undefined, { cause: signal?.reason }));
	signal?.addEventListener("abort", onAbort, { once: true });
	worker.addEventListener("message", (event: MessageEvent<SqliteReadWorkerOutbound>) => {
		const message = event.data;
		if (message.type === "read") resolve(message.read);
		else if (message.type === "error") reject(new ToolError(message.error));
	});
	worker.addEventListener("error", (event: ErrorEvent) => reject(new ToolError(event.message)));
	worker.addEventListener("close", () => reject(new ToolError("The SQLite read thread exited before it answered")));
	worker.postMessage({ type: "read", ...request } satisfies SqliteReadWorkerInbound);
	return promise.finally(() => {
		signal?.removeEventListener("abort", onAbort);
		worker.terminate();
	});
}

function spawnWorker(): Worker {
	const hostEntry = workerHostEntry();
	return hostEntry
		? new Worker(hostEntry, { type: "module", argv: [SQLITE_READ_WORKER_ARG] })
		: new Worker(new URL("./sqlite-read-worker.ts", import.meta.url).href, { type: "module" });
}

/** `omp --smoke-test` probe: spawn the thread through the CLI host, ping, expect `pong`. */
export async function smokeTestSqliteReadWorker({ timeoutMs = SMOKE_TEST_TIMEOUT_MS } = {}): Promise<void> {
	const label = "sqlite read worker";
	const probe = spawnWorker();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(() => reject(new Error(`${label} did not pong within ${timeoutMs}ms`)), timeoutMs);
	probe.addEventListener("message", (event: MessageEvent<SqliteReadWorkerOutbound>) => {
		if (event.data.type === "pong") resolve();
		else reject(new Error(`${label}: expected pong, got ${JSON.stringify(event.data)}`));
	});
	probe.addEventListener("error", (event: ErrorEvent) => reject(new Error(`${label}: ${event.message}`)));
	try {
		probe.postMessage({ type: "ping" } satisfies SqliteReadWorkerInbound);
		await promise;
	} finally {
		clearTimeout(timer);
		probe.terminate();
	}
}
