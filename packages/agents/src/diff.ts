/** Unified diffs of the file changes agents report, whole texts or hunks. */
import { DiffSide, DiffStream } from "@oh-my-pi/pi-natives";

export interface Hunk {
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	/** `+`, `-` and ` ` lines without their newlines. */
	lines: readonly string[];
}

/** The unified diff of `hunks` in `file`. */
export function unifiedDiff(file: string, hunks: readonly Hunk[]): string {
	const lines = [`--- a/${file}`, `+++ b/${file}`];
	for (const hunk of hunks) {
		lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines);
	}
	return lines.join("\n");
}

/** The unified diff of `file` from `before` (empty for a new file) to `after`. */
export async function diffTexts(file: string, before: string, after: string): Promise<string> {
	const stream = new DiffStream();
	stream.push(DiffSide.Old, before);
	stream.finishSide(DiffSide.Old);
	stream.push(DiffSide.New, after);
	stream.finishSide(DiffSide.New);
	return unifiedDiff(file, (await stream.finish(3)).hunks);
}
