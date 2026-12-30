/**
 * A transcript read from its session file: the branch the file selects, compacted turns included, read from its end
 * one line at a time, each message held only as what its view can show of it ({@link transcriptPiecesOf}).
 */
import { branchLines, transcriptMessageOf } from "./branch-file";
import {
	keptChars,
	renderTranscriptPieces,
	type TranscriptPiece,
	type TranscriptView,
	type TranscriptViewOptions,
	transcriptPiecesOf,
} from "./transcript-view";

/** The transcript of `file` rendered per `options`. */
export async function readTranscriptView(
	file: string,
	options: TranscriptViewOptions,
	signal?: AbortSignal,
): Promise<TranscriptView> {
	const keep = keptChars(options);
	const pieces: TranscriptPiece[][] = [];
	for await (const line of branchLines(file, signal)) {
		const entry = line.entry();
		const message = entry && transcriptMessageOf(entry);
		if (message) pieces.push(transcriptPiecesOf(message, keep));
	}
	return renderTranscriptPieces(pieces.reverse().flat(), options);
}
