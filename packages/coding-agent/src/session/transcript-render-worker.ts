/**
 * Transcript render worker thread: reads a transcript file and renders it as `history://` shows it, off its host's
 * event loop. A subagent transcript can run to hundreds of megabytes, and parsing one froze the UI for seconds.
 * Spawned by `renderTranscriptFile` through the CLI host's `__omp_worker_transcript_render` selector, or loaded
 * directly outside a CLI host.
 */
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { readBranchMessages } from "./branch-file";
import { renderTranscriptMessages, type TranscriptViewOptions } from "./transcript-view";

export type TranscriptRenderWorkerInbound =
	| { type: "ping" }
	| { type: "render"; id: number; file: string; options: TranscriptViewOptions };

export type TranscriptRenderWorkerOutbound =
	| { type: "pong" }
	| { type: "rendered"; id: number; text: string }
	| { type: "error"; id: number; error: string };

if (!parentPort) throw new Error("transcript render worker: missing parentPort");

const port = parentPort;

function send(message: TranscriptRenderWorkerOutbound): void {
	port.postMessage(message);
}

async function render(file: string, options: TranscriptViewOptions): Promise<string> {
	const messages = await readBranchMessages(file);
	return renderTranscriptMessages(
		messages.map(read => read.message),
		options,
	).text;
}

function handle(data: unknown): void {
	const message = data as TranscriptRenderWorkerInbound;
	switch (message.type) {
		case "ping":
			send({ type: "pong" });
			return;
		case "render":
			render(message.file, message.options).then(
				text => send({ type: "rendered", id: message.id, text }),
				error =>
					send({ type: "error", id: message.id, error: error instanceof Error ? error.message : String(error) }),
			);
			return;
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
