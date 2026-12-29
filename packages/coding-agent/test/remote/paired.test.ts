/**
 * A phone paired over TLS with `omp remote serve`, as the iPhone and the Mac app reach it: a view of a terminal, a
 * phone that falls asleep in the middle of one and comes back, one whose sockets iOS takes back, and a service that
 * is stopped while a phone's view sizes a window.
 */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getBaseConfigRoot, isRecord } from "@oh-my-pi/pi-utils";
import { pairProof } from "../../src/remote/identity";
import { connectService } from "../../src/remote/service";
import { STALL_MS } from "../../src/remote/view";
import { until } from "../home/lab";
import { Network, Phone, PhoneLink } from "./phone";
import { ScreenClient } from "./screen-client";
import { type Frame, Home } from "./wire";

const SERVE = path.join(import.meta.dir, "fixtures", "serve.ts");

/** `omp remote serve` in a home of its own, on a port of its own. */
class Service implements AsyncDisposable {
	readonly #home: Home;
	readonly child: Bun.Subprocess<"ignore", "ignore", "pipe">;
	port = 0;
	fingerprint = "";

	constructor(home: Home) {
		this.#home = home;
		this.child = Bun.spawn([process.execPath, SERVE], { env: home.env, stdout: "ignore", stderr: "pipe" });
	}

	/** Pairs `phone` as `omp remote pair` does, confirmed at the PC; answers its device id. */
	async pair(phone: Phone): Promise<string> {
		const frames: Frame[] = [];
		let heard = Promise.withResolvers<void>();
		const control = await this.#control(frame => {
			frames.push(frame);
			heard.resolve();
			heard = Promise.withResolvers<void>();
		});
		const next = async (match: (frame: Frame) => boolean): Promise<Frame> => {
			for (;;) {
				const at = frames.findIndex(match);
				if (at >= 0) return frames.splice(at, 1)[0]!;
				await heard.promise;
			}
		};
		try {
			control.send(JSON.stringify({ op: "pair" }));
			const { offer } = (await next(frame => isRecord(frame.offer))) as {
				offer: { secret: string; fingerprint: string; port: number };
			};
			this.port = offer.port;
			this.fingerprint = offer.fingerprint;
			const link = new PhoneLink(offer.port);
			const hello = await link.next(frame => frame.t === "hello");
			const secret = Uint8Array.from(Buffer.from(offer.secret, "base64url"));
			const proof = await pairProof(secret, offer.fingerprint, String(hello.nonce), phone.key);
			link.send({ t: "pair", name: "iPhone", key: phone.key, proof: proof.toString("base64url") });
			await next(frame => isRecord(frame.phone));
			control.send(JSON.stringify({ confirm: true }));
			return String((await link.next(frame => frame.t === "paired")).device);
		} finally {
			control.destroy();
		}
	}

	/** The service's private socket, once it listens. */
	async #control(onFrame: (frame: Frame) => void) {
		const homedir = spyOn(os, "homedir").mockReturnValue(this.#home.env.HOME!);
		try {
			const endpoint = ipcEndpoint(path.join(getBaseConfigRoot(), "run"), "remote");
			await until(() => fs.existsSync(endpoint), "the service");
			return await connectService(onFrame, () => {});
		} finally {
			homedir.mockRestore();
		}
	}

	async stop(signal: NodeJS.Signals = "SIGTERM"): Promise<number> {
		this.child.kill(signal);
		return this.child.exited;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.child.kill("SIGKILL");
		await this.child.exited;
	}
}

/** A home with one shell, a service, and a phone paired with it. */
async function setUp(home: Home) {
	const pane = await home.shell();
	const service = new Service(home);
	const phone = await Phone.create();
	const device = await service.pair(phone);
	const connect = async (port = service.port) => {
		const link = await PhoneLink.connect(port, phone, device, service.fingerprint);
		await link.next(frame => frame.t === "ready");
		return link;
	};
	return { pane, service, connect };
}

describe.skipIf(!Bun.which("tmux"))("a paired phone's views", () => {
	it("shows a terminal over TLS, sized to the phone, as tmux has it", async () => {
		await using home = new Home();
		const { pane, service, connect } = await setUp(home);
		await using _service = service;
		const link = await connect();
		const terminals = (await link.ask("terminals")).data as { panes: { id: string; pid: number }[] }[];
		expect(terminals.flatMap(terminal => terminal.panes).map(({ id, pid }) => ({ id, pid }))).toEqual([
			{ id: pane.id, pid: pane.pid },
		]);

		const view = new ScreenClient(link, "a");
		view.open(pane, 60, 20);
		await view.until(() => view.steps.some(step => step.sizes === true));
		expect(await home.windowSize(pane.window)).toBe("60x20");
		view.send([{ t: "echo over-tls" }, { k: "Enter" }]);
		await view.until(() => view.text().some(row => row === "over-tls"));
		const captured = (await home.tmux(["capture-pane", "-p", "-t", pane.pane])).trimEnd().split("\n");
		expect(view.text().join("\n").trimEnd()).toBe(captured.join("\n"));
		link.close();
		await until(async () => (await home.windowSize(pane.window)) === "100x30", "the size given back");
	}, 60_000);

	it(
		"gives the size back when a phone falls asleep in a view, and shows the newest screen once it wakes",
		async () => {
			await using home = new Home();
			const { pane, service, connect } = await setUp(home);
			await using _service = service;
			const network = new Network(service.port);
			try {
				const link = await connect(network.port);
				const view = new ScreenClient(link, "a");
				view.open(pane, 60, 20);
				await view.until(() => view.steps.some(step => step.sizes === true));

				// Asleep: the PC goes on, and hears nothing from the phone; its window is its own again in time.
				network.sleep();
				const asleep = performance.now();
				await home.tmux(["send-keys", "-t", pane.pane, "seq 1 3000", "Enter"]);
				await until(
					async () => (await home.windowSize(pane.window)) === "100x30",
					"the size given back",
					STALL_MS + 10_000,
				);
				expect(performance.now() - asleep).toBeGreaterThanOrEqual(STALL_MS - 1_000);

				// Awake: the view ended, saying why; a new one shows the newest screen and sizes the window again.
				network.wake();
				await view.until(() => view.ended !== undefined);
				expect(view.ended).toBe("stalled");
				const again = new ScreenClient(link, "b");
				again.open(pane, 60, 20);
				await again.until(() => again.text().some(row => row === "3000"));
				await until(async () => (await home.windowSize(pane.window)) === "60x20", "the size taken again");
			} finally {
				network.stop();
			}
		},
		STALL_MS + 60_000,
	);

	it("gives the size back at once when iOS takes the phone's sockets back, and serves it as it comes back", async () => {
		await using home = new Home();
		const { pane, service, connect } = await setUp(home);
		await using _service = service;
		const network = new Network(service.port);
		try {
			const link = await connect(network.port);
			const view = new ScreenClient(link, "a");
			view.open(pane, 60, 20);
			await view.until(() => view.steps.some(step => step.sizes === true));
			network.cut();
			await until(async () => (await home.windowSize(pane.window)) === "100x30", "the size given back", 5_000);

			const back = await connect(network.port);
			const again = new ScreenClient(back, "a");
			again.open(pane, 60, 20);
			await again.until(() => again.steps.some(step => step.sizes === true));
			expect(await home.windowSize(pane.window)).toBe("60x20");
		} finally {
			network.stop();
		}
	}, 60_000);

	it.each([
		["SIGTERM", 0],
		["SIGHUP", 129],
	] as const)(
		"gives every window its size back when the service ends by %s",
		async (signal, code) => {
			await using home = new Home();
			const { pane, service, connect } = await setUp(home);
			await using _service = service;
			const panes = [pane, ...(await Promise.all(Array.from({ length: 7 }, () => home.shell())))];
			const link = await connect();
			for (const [at, each] of panes.entries()) {
				const view = new ScreenClient(link, at);
				view.open(each, 60, 20);
				await view.until(() => view.steps.some(step => step.sizes === true));
			}
			for (const each of panes) expect(await home.windowSize(each.window)).toBe("60x20");

			expect(await service.stop(signal)).toBe(code);
			for (const each of panes) {
				expect(await home.windowSize(each.window)).toBe("100x30");
				expect((await home.tmux(["show-options", "-wqv", "-t", each.window, "@omoi-home"])).trim()).toBe("");
			}
		},
		60_000,
	);
});
