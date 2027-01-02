/**
 * `omp remote stdio`: a hub of its own on stdin and stdout, one JSON a line, as `hub.ts` speaks it. It serves a client
 * on this computer, or one that starts it through the user's own `ssh -T <host> omp remote stdio`. There is no
 * pairing: whoever can start it is the user. The end of stdin ends it at once: the panes it showed give back what
 * they changed, and nothing is left behind. What goes out shares the line as a paired phone's does (`outbox.ts`), paced
 * by pings in frames once the client says it answers them.
 */
import { useUserEnvironment } from "@oh-my-pi/agents/environment";
import { logger, postmortem, readLines } from "@oh-my-pi/pi-utils";
import { Hub, readyFrame } from "./hub";
import { Outbox } from "./outbox";

/** Serves until stdin ends. */
export async function serveStdio(): Promise<void> {
	// The app or ssh starts this with a bare PATH: the agents' programs are where the user's terminal finds them.
	useUserEnvironment();
	const hub = new Hub();
	hub.start();
	const out = process.stdout;
	out.write(`${JSON.stringify(readyFrame())}\n`);
	const stopped = new AbortController();
	const outbox = new Outbox(
		{
			send: text => (out.write(`${text}\n`) ? text.length : -1),
			ping: mark => out.write(`{"t":"ping","n":${mark}}\n`),
			// A client that reads nothing for long while much waits: it ends as the end of stdin ends it.
			end: () => {
				logger.warn("A client of omp remote stdio took nothing for long while much waited; it ends");
				stopped.abort();
			},
		},
		() => client.drained(),
		undefined,
		true,
	);
	const client = hub.connect((text, stream, how) => outbox.send(text, stream, how), outbox);
	out.on("drain", () => outbox.drained());
	// A stop, a hangup or a stdout that went away ends it as the end of stdin does: what its views changed goes back.
	postmortem.exitCleanlyOnStopSignals();
	const stopCleanup = postmortem.register("remote-stdio", () => client.close());
	const decoder = new TextDecoder();
	try {
		for await (const line of readLines(Bun.stdin.stream(), stopped.signal)) {
			const text = decoder.decode(line);
			if (text.trim()) client.receive(text);
		}
	} finally {
		outbox.close();
		stopCleanup();
		await client.close();
		hub.stop();
	}
}
