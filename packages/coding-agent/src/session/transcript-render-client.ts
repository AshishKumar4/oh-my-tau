/**
 * Renders transcript files for `history://`, `session://` and `archive.transcript` on a worker thread (see
 * `transcript-render-worker.ts`). One worker serves the process: it starts with the first render and exits once none
 * has been pending for a minute; a render fails when the worker dies. Renders run one after another, so the worker
 * holds one transcript at a time.
 */
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { TRANSCRIPT_RENDER_WORKER_ARG } from "../cli/worker-selectors";
import type { TranscriptRenderWorkerInbound, TranscriptRenderWorkerOutbound } from "./transcript-render-worker";
import type { TranscriptView, TranscriptViewOptions } from "./transcript-view";

const IDLE_MS = 60_000;
const SMOKE_TEST_TIMEOUT_MS = 30_000;

let worker: Worker | undefined;
let idleTimer: Timer | undefined;
let nextId = 0;
const pending = new Map<number, PromiseWithResolvers<TranscriptView>>();
/** The render the next one waits for. */
let previous: Promise<unknown> = Promise.resolve();

/** `file` rendered under `options`, after every render asked for before it. */
export function renderTranscriptFile(file: string, options: TranscriptViewOptions): Promise<TranscriptView> {
	const view = previous.then(() => post(file, options));
	// The next render waits for this one to end, failed or not; this one's caller gets its failure.
	previous = view.then(
		() => undefined,
		() => undefined,
	);
	return view;
}

function post(file: string, options: TranscriptViewOptions): Promise<TranscriptView> {
	clearTimeout(idleTimer);
	idleTimer = undefined;
	const id = nextId++;
	const request = Promise.withResolvers<TranscriptView>();
	pending.set(id, request);
	ensureWorker().postMessage({ type: "render", id, file, options } satisfies TranscriptRenderWorkerInbound);
	return request.promise;
}

function ensureWorker(): Worker {
	if (worker) return worker;
	const spawned = spawnWorker();
	spawned.addEventListener("message", (event: MessageEvent<TranscriptRenderWorkerOutbound>) => {
		const message = event.data;
		if (message.type === "pong") return;
		const request = pending.get(message.id);
		if (!request) return;
		pending.delete(message.id);
		if (message.type === "rendered") request.resolve(message.view);
		else request.reject(new Error(message.error));
		if (pending.size === 0) scheduleIdle();
	});
	const died = (error: Error) => {
		if (worker !== spawned) return;
		worker = undefined;
		for (const request of pending.values()) request.reject(error);
		pending.clear();
	};
	spawned.addEventListener("error", (event: ErrorEvent) =>
		died(event.error instanceof Error ? event.error : new Error(event.message)),
	);
	spawned.addEventListener("close", () => died(new Error("transcript render worker exited unexpectedly")));
	// An idle worker must not keep the process alive.
	spawned.unref();
	worker = spawned;
	return spawned;
}

function scheduleIdle(): void {
	clearTimeout(idleTimer);
	idleTimer = setTimeout(() => {
		idleTimer = undefined;
		if (pending.size > 0) return;
		const idle = worker;
		worker = undefined;
		idle?.terminate();
	}, IDLE_MS);
	idleTimer.unref();
}

function spawnWorker(): Worker {
	const hostEntry = workerHostEntry();
	return hostEntry
		? new Worker(hostEntry, { type: "module", argv: [TRANSCRIPT_RENDER_WORKER_ARG] })
		: new Worker(new URL("./transcript-render-worker.ts", import.meta.url).href, { type: "module" });
}

/** `omp --smoke-test` probe: spawn the thread through the CLI host, ping, expect `pong`. */
export async function smokeTestTranscriptRenderWorker({
	timeoutMs = SMOKE_TEST_TIMEOUT_MS,
}: {
	timeoutMs?: number;
} = {}): Promise<void> {
	const label = "transcript render worker";
	const probe = spawnWorker();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(() => reject(new Error(`${label} did not pong within ${timeoutMs}ms`)), timeoutMs);
	probe.addEventListener("message", (event: MessageEvent<TranscriptRenderWorkerOutbound>) => {
		if (event.data.type === "pong") resolve();
		else reject(new Error(`${label}: expected pong, got ${JSON.stringify(event.data)}`));
	});
	probe.addEventListener("error", (event: ErrorEvent) => reject(new Error(`${label}: ${event.message}`)));
	try {
		probe.postMessage({ type: "ping" } satisfies TranscriptRenderWorkerInbound);
		await promise;
	} finally {
		clearTimeout(timer);
		probe.terminate();
	}
}
