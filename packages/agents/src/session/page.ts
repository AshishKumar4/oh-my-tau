/**
 * The quiet page the session's window shows, for an agent whose own screen cannot sit on the same conversation: which
 * agent this is, where it works, what it does now, and where to open it. Written anew as that changes.
 */
import * as path from "node:path";
import type { Session } from "./session";

/** Changes this close together are shown once. */
const SHOW_DELAY_MS = 250;

/** Shows the page of `session` on `out` while it runs; the returned function stops it. */
export function showPage(session: Session, name: string, out: NodeJS.WriteStream = process.stdout): () => void {
	if (!out.isTTY) return () => {};
	let timer: NodeJS.Timeout | undefined;
	const show = (): void => {
		timer = undefined;
		const status = session.status();
		const doing = session.problem ?? (session.isWorking ? "Working" : "Waiting for a message");
		const lines = [
			`${name} · ${path.basename(status.cwd ?? "") || status.cwd || ""}`,
			status.title ?? "A new conversation",
			"",
			doing,
			"",
			"Open it in Omoi: in Home on this computer, or in the Omoi app.",
		];
		// The screen is cleared and the page written from its top.
		out.write(`\x1b[H\x1b[2J${lines.join("\n")}\n`);
	};
	const later = (): void => {
		timer ??= setTimeout(show, SHOW_DELAY_MS);
	};
	const unsubscribe = [session.onStatusChanged(later), session.sessionManager.onSessionNameChanged(later)];
	show();
	return () => {
		clearTimeout(timer);
		for (const stop of unsubscribe) stop();
	};
}

/** The page of a session still starting, before the session itself is there; the returned function ends it. */
export function showStarting(
	name: string,
	cwd: string,
	title: string | undefined,
	out: NodeJS.WriteStream = process.stdout,
): () => void {
	if (!out.isTTY) return () => {};
	const lines = [
		`${name} · ${path.basename(cwd) || cwd}`,
		title ?? "A new conversation",
		"",
		"Starting",
		"",
		"Open it in Omoi: in Home on this computer, or in the Omoi app.",
	];
	out.write(`\x1b[H\x1b[2J${lines.join("\n")}\n`);
	return () => {};
}
