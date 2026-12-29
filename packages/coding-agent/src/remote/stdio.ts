/**
 * `omp remote stdio`: a hub of its own on stdin and stdout, one JSON a line, as `hub.ts` speaks it. It serves a client
 * on this computer, or one that starts it through the user's own `ssh -T <host> omp remote stdio`. There is no
 * pairing: whoever can start it is the user. The end of stdin ends it at once: the panes it showed give back what
 * they changed, and nothing is left behind.
 */
import { readLines } from "@oh-my-pi/pi-utils";
import { Hub, readyFrame } from "./hub";

/** Serves until stdin ends, or stdout can no longer be written. */
export async function serveStdio(): Promise<void> {
	const hub = new Hub();
	hub.start();
	const out = process.stdout;
	const gone = new AbortController();
	// The other end went away: what is still to be written goes nowhere.
	out.on("error", () => gone.abort());
	const write = (text: string): boolean => !gone.signal.aborted && out.write(`${text}\n`);
	write(JSON.stringify(readyFrame()));
	const client = hub.connect(write);
	out.on("drain", () => client.drained());
	const decoder = new TextDecoder();
	try {
		for await (const line of readLines(Bun.stdin.stream(), gone.signal)) {
			const text = decoder.decode(line);
			if (text.trim()) client.receive(text);
		}
	} finally {
		// What its views changed, the size of a window, goes back first.
		await client.close();
		hub.stop();
	}
}
