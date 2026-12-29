/**
 * `omp remote serve` for an app under test, started from a shell: a home of its own, with a tmux server of its own
 * that runs a shell in a session `work`, and the service on `PORT` (one of its own when 0). Each line it prints is one
 * JSON object:
 *
 *   {"link": "omp-remote://pair?…"}   an offer, as `omp remote pair` shows it: what the app takes as OMP_LINK
 *   {"paired": "<device id>"}          a phone paired; it is confirmed at once, and a new offer follows
 *   {"home": "<path>"}                 first: the home, whose tmux a test may drive (`TMUX_TMPDIR=<path> tmux …`)
 *
 * An offer works once, for 2 minutes; one that expires is followed by a new one. The link names `HOST` (127.0.0.1)
 * and `LINK_PORT` (the service's port), as a phone reaches it, such as through a tunnel. The end of stdin, a stop or a
 * hangup end it, and nothing of it is left: not the service, the tmux server, nor the home.
 *
 *   HOST=127.0.0.1 PORT=47831 LINK_PORT=47822 bun test/remote/fixtures/paired-service.ts
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { type PairOffer, pairLink } from "../../../src/remote/service";
import { type Control, Service } from "../phone";
import { Home } from "../wire";

const print = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);

const ended = Promise.withResolvers<void>();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => ended.resolve());
void (async () => {
	for await (const _ of Bun.stdin.stream());
	ended.resolve();
})();

{
	await using home = new Home();
	await home.tmux(["new-session", "-d", "-s", "work", "-x", "100", "-y", "30", "-c", home.path(".")]);
	print({ home: home.env.HOME });
	await using service = new Service(home, Number(Bun.env.PORT ?? 0));
	const offering = (async () => {
		for (;;) {
			const control = await service.control();
			try {
				await offer(control);
			} finally {
				control.close();
			}
		}
	})();
	await Promise.race([ended.promise, offering]);
	await service.stop();
}
// The offers and stdin would hold the process open.
process.exit(0);

/** Offers pairing until a phone takes the offer or it expires; confirms the phone. */
async function offer(control: Control): Promise<void> {
	control.send({ op: "pair" });
	const { offer } = (await control.next(frame => isRecord(frame.offer))) as { offer: PairOffer };
	const port = Number(Bun.env.LINK_PORT ?? offer.port);
	print({ link: pairLink(Bun.env.HOST ?? "127.0.0.1", { ...offer, port }) });
	const next = await control.next(frame => isRecord(frame.phone) || "paired" in frame);
	if (!isRecord(next.phone)) return;
	control.send({ confirm: true });
	const { paired } = await control.next(frame => "paired" in frame);
	if (isRecord(paired)) print({ paired: paired.id });
}
