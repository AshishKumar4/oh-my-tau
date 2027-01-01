/**
 * `omp remote stdio`: a hub of its own on stdin and stdout, one JSON a line, as `hub.ts` speaks it. It serves a client
 * on this computer, or one that starts it through the user's own `ssh -T <host> omp remote stdio`. There is no
 * pairing: whoever can start it is the user. The end of stdin ends it at once: the panes it showed give back what
 * they changed, and nothing is left behind.
 */
import { useUserEnvironment } from "@oh-my-pi/agents/environment";
import { postmortem, readLines } from "@oh-my-pi/pi-utils";
import { Hub, readyFrame } from "./hub";

/** Serves until stdin ends. */
export async function serveStdio(): Promise<void> {
	// The app or ssh starts this with a bare PATH: the agents' programs are where the user's terminal finds them.
	useUserEnvironment();
	const hub = new Hub();
	hub.start();
	const out = process.stdout;
	out.write(`${JSON.stringify(readyFrame())}\n`);
	const client = hub.connect(text => out.write(`${text}\n`));
	out.on("drain", () => client.drained());
	// A stop, a hangup or a stdout that went away ends it as the end of stdin does: what its views changed goes back.
	postmortem.exitCleanlyOnStopSignals();
	const stopCleanup = postmortem.register("remote-stdio", () => client.close());
	const decoder = new TextDecoder();
	try {
		for await (const line of readLines(Bun.stdin.stream())) {
			const text = decoder.decode(line);
			if (text.trim()) client.receive(text);
		}
	} finally {
		stopCleanup();
		await client.close();
		hub.stop();
	}
}
