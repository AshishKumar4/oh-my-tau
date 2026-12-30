/** The `archive.transcript` view: one session file rendered within a character budget by the shared transcript view. */
import type { TimeWindow } from "../session/time-window";
import { renderTranscriptFile } from "../session/transcript-render-client";
import type { TranscriptDetailRequest, TranscriptView } from "../session/transcript-view";
import { readableSessionFile } from "./activity";
import type { ArchiveView } from "./archive";

/** One rendered transcript and the file it came from. */
export interface ArchiveTranscript extends TranscriptView {
	file: string;
}

/**
 * One transcript, a session by id prefix or any transcript file, rendered within `options.budget` characters: the
 * branch the file selects, compacted turns included, rendered on the transcript worker. `turns` is one turn or an
 * inclusive range, negative counting back from the last; every turn when omitted.
 *
 * @throws {ToolError} when no session or several match, or the file is not readable.
 */
export async function archiveTranscript(
	idOrFile: string,
	options: {
		budget: number;
		detail: TranscriptDetailRequest;
		turns: number | readonly [number, number] | undefined;
		window: TimeWindow | undefined;
		signal?: AbortSignal;
	},
): Promise<ArchiveView<ArchiveTranscript>> {
	const file = await readableSessionFile(idOrFile);
	// Off the caller's thread, one transcript at a time.
	const view = await renderTranscriptFile(file, {
		budget: options.budget,
		detail: options.detail,
		turns: options.turns,
		window: options.window,
		title: "Transcript",
	});
	return { text: view.text, records: { file, ...view } };
}
