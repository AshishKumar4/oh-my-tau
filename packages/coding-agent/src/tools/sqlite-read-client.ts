/**
 * Reads SQLite databases for `read` in a process of its own (see `sqlite-read-worker.ts`), one per read: a query can
 * scan a large file for many seconds, and SQLite cannot be interrupted from outside its thread, nor does ending a
 * thread stop a query inside SQLite, so an abort kills the process.
 */
import { SQLITE_READ_WORKER_ARG } from "../cli/worker-selectors";
import {
	createWorkerHandle,
	createWorkerSubprocess,
	resolveWorkerSpawnCmd,
	SMOKE_TEST_TIMEOUT_MS,
	type WorkerHandle,
	workerEnvFromParent,
} from "../subprocess/worker-client";
import { safeSend } from "../utils/ipc";
import type { SqliteReadText } from "./read-sqlite";
import type { SqliteReadRequest, SqliteReadWorkerInbound, SqliteReadWorkerOutbound } from "./sqlite-read-worker";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";

type SqliteReadProcess = WorkerHandle<SqliteReadWorkerInbound, SqliteReadWorkerOutbound>;

/** What `request` selects in its database, rendered as `read` shows it; rejects once `signal` aborts. */
export function readSqliteApart(request: SqliteReadRequest, signal?: AbortSignal): Promise<SqliteReadText> {
	throwIfAborted(signal);
	const reader = spawnReader();
	const { promise, resolve, reject } = Promise.withResolvers<SqliteReadText>();
	const onAbort = () => reject(new ToolAbortError(undefined, { cause: signal?.reason }));
	signal?.addEventListener("abort", onAbort, { once: true });
	reader.onMessage(message => {
		if (message.type === "ready") reader.send({ type: "read", ...request });
		else if (message.type === "read") resolve(message.read);
		else reject(new ToolError(message.error));
	});
	reader.onError(error => reject(new ToolError(error.message)));
	return promise.finally(() => {
		signal?.removeEventListener("abort", onAbort);
		void reader.terminate();
	});
}

function spawnReader(): SqliteReadProcess {
	const spawned = createWorkerSubprocess<SqliteReadWorkerOutbound>({
		spawnCommand: resolveWorkerSpawnCmd(SQLITE_READ_WORKER_ARG),
		env: workerEnvFromParent(),
		exitLabel: "SQLite read process",
		// It exits only when killed: any exit before its answer is a failure.
		reportCleanExit: true,
		// A read keeps its host alive, as a one-shot `omp read` or an SDK read has nothing else that would.
		unref: false,
	});
	return createWorkerHandle<SqliteReadWorkerInbound, SqliteReadWorkerOutbound>(spawned, message =>
		safeSend(spawned.proc, message, "sqlite-read"),
	);
}

/** `omp --smoke-test` probe: start the process through the CLI, expect `ready`. */
export async function smokeTestSqliteReadWorker({ timeoutMs = SMOKE_TEST_TIMEOUT_MS } = {}): Promise<void> {
	const label = "sqlite read process";
	const probe = spawnReader();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(() => reject(new Error(`${label} was not ready within ${timeoutMs}ms`)), timeoutMs);
	probe.onMessage(message => {
		if (message.type === "ready") resolve();
		else reject(new Error(`${label}: expected ready, got ${JSON.stringify(message)}`));
	});
	probe.onError(error => reject(new Error(`${label}: ${error.message}`)));
	try {
		await promise;
	} finally {
		clearTimeout(timer);
		await probe.terminate();
	}
}
