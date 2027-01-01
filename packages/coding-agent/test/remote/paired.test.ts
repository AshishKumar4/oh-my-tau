/**
 * A phone paired over TLS with `omp remote serve`, as the iPhone and the Mac app reach it: a view of a terminal and
 * what the phone types there; a phone that falls asleep in the middle of a view, for seconds or for minutes; one that
 * changes networks, whose sockets iOS takes back, or that is removed at the PC; a phone that looks beside a Home that
 * sizes the window; and a service that ends while phones size windows.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readLines } from "@oh-my-pi/pi-utils";
import { pairProof } from "../../src/remote/identity";
import { STALL_MS, WAITING_INPUT } from "../../src/remote/view";
import { FIXTURE, until } from "../home/lab";
import { windowsTest } from "../home/tmux-at";
import { Network, Phone, PhoneLink, Service } from "./phone";
import { ScreenClient } from "./screen-client";
import { type Frame, Home } from "./wire";

const PAIRED_SERVICE = path.join(import.meta.dir, "fixtures", "paired-service.ts");

/** A home with one shell, a service, and a phone paired with it. */
async function setUp(home: Home) {
	const pane = await home.shell();
	const service = new Service(home);
	const phone = await Phone.create();
	const device = await service.pair(phone);
	return { pane, service, phone, device };
}

/** A view of the phone that sizes the window, once it does. */
async function sizing(link: PhoneLink, v: string, pane: { id: string; pid: number }) {
	const view = new ScreenClient(link, v);
	view.open(pane, 60, 20);
	await view.until(() => view.steps.some(step => step.sizes === true));
	return view;
}

const sizeIs = (home: Home, window: string, size: string, what: string, ms?: number) =>
	until(async () => (await home.windowSize(window)) === size, what, ms);

describe.skipIf(!Bun.which("tmux"))("a paired phone's views", () => {
	it("pairs an app with the service a shell starts for it, and leaves nothing behind", async () => {
		const child = Bun.spawn([process.execPath, PAIRED_SERVICE], {
			env: { PATH: Bun.env.PATH ?? "", TMPDIR: Bun.env.TMPDIR ?? "", HOST: "127.0.0.1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		const lines = readLines(child.stdout)[Symbol.asyncIterator]();
		const next = async () => JSON.parse(new TextDecoder().decode((await lines.next()).value)) as Frame;
		const { home } = (await next()) as { home: string };
		const link = new URL(String((await next()).link));
		expect(link.protocol).toBe("omp-remote:");
		const [host, port, fingerprint, secret] = ["host", "port", "fp", "secret"].map(key =>
			link.searchParams.get(key)!,
		);
		expect(host).toBe("127.0.0.1");

		const phone = await Phone.create();
		const pairing = new PhoneLink(Number(port));
		const hello = await pairing.next(frame => frame.t === "hello");
		const proof = await pairProof(
			Uint8Array.from(Buffer.from(secret, "base64url")),
			fingerprint,
			String(hello.nonce),
			phone.key,
		);
		pairing.send({ t: "pair", name: "iPhone", key: phone.key, proof: proof.toString("base64url") });
		const { device } = await pairing.next(frame => frame.t === "paired");
		expect(await next()).toEqual({ paired: device });
		expect((await next()).link).toStartWith("omp-remote://pair?");

		const hub = await PhoneLink.connect(Number(port), phone, String(device), fingerprint);
		await hub.next(frame => frame.t === "ready");
		const terminals = (await hub.ask("terminals")).data as { group: string }[];
		expect(terminals.map(terminal => terminal.group)).toEqual(["work"]);

		child.stdin.end();
		expect(await child.exited).toBe(0);
		expect(fs.existsSync(home)).toBe(false);
	}, 60_000);

	windowsTest(
		"shows a terminal over TLS, sized to the phone, as tmux has it, and passes on what it types",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const link = await service.connect(phone, device);
			const terminals = (await link.ask("terminals")).data as { panes: { id: string; pid: number }[] }[];
			expect(terminals.flatMap(terminal => terminal.panes).map(({ id, pid }) => ({ id, pid }))).toEqual([
				{ id: pane.id, pid: pane.pid },
			]);

			const view = await sizing(link, "a", pane);
			expect(await home.windowSize(pane.window)).toBe("60x20");
			view.send([{ t: "echo over-tls" }, { k: "Enter" }]);
			await view.until(() => view.text().some(row => row === "over-tls"));
			const captured = (await home.tmux(["capture-pane", "-p", "-t", pane.pane])).trimEnd().split("\n");
			expect(view.text().join("\n").trimEnd()).toBe(captured.join("\n"));
			link.close();
			await sizeIs(home, pane.window, "100x30", "the size given back");
		},
		60_000,
	);

	windowsTest(
		"gives the size back when a phone falls asleep in a view, and shows the newest screen once it wakes",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const network = new Network(service.port);
			try {
				const link = await service.connect(phone, device, network.port);
				const view = await sizing(link, "a", pane);

				// Asleep: the PC goes on, and hears nothing from the phone; its window is its own again in time.
				network.sleep();
				const asleep = performance.now();
				await home.tmux(["send-keys", "-t", pane.pane, "seq 1 3000", "Enter"]);
				await sizeIs(home, pane.window, "100x30", "the size given back", STALL_MS + 10_000);
				expect(performance.now() - asleep).toBeGreaterThanOrEqual(STALL_MS - 1_000);

				// Awake: the view ended, saying why; a new one shows the newest screen and sizes the window again.
				network.wake();
				await view.until(() => view.ended !== undefined);
				expect(view.ended).toBe("stalled");
				const again = new ScreenClient(link, "b");
				again.open(pane, 60, 20);
				await again.until(() => again.text().some(row => row === "3000"));
				await sizeIs(home, pane.window, "60x20", "the size taken again");
			} finally {
				network.stop();
			}
		},
		STALL_MS + 60_000,
	);

	windowsTest(
		"serves a phone that slept for minutes as it connects again, and the connection it had ends",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const network = new Network(service.port);
			try {
				const link = await service.connect(phone, device, network.port);
				await sizing(link, "a", pane);
				network.sleep();
				await Bun.sleep(150_000);
				expect(await home.windowSize(pane.window)).toBe("100x30");
				// Awake, the app connects anew; whatever became of the connection it had, it ends.
				network.wake();
				const back = await service.connect(phone, device, network.port);
				await link.closed.promise;
				const view = await sizing(back, "a", pane);
				view.send([{ t: "echo awake" }, { k: "Enter" }]);
				await view.until(() => view.text().some(row => row === "awake"));
			} finally {
				network.stop();
			}
		},
		240_000,
	);

	windowsTest(
		"serves a phone that changed networks at once, and the connection it left ends",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const [wifi, cellular] = [new Network(service.port), new Network(service.port)];
			try {
				const link = await service.connect(phone, device, wifi.port);
				await sizing(link, "a", pane);
				// The old network is gone without a word; the phone comes back through another one.
				wifi.sleep();
				const back = await service.connect(phone, device, cellular.port);
				await sizeIs(home, pane.window, "100x30", "the size of the connection left", 5_000);
				await sizing(back, "a", pane);
				expect(await home.windowSize(pane.window)).toBe("60x20");
				back.close();
				await sizeIs(home, pane.window, "100x30", "the size given back");
			} finally {
				wifi.stop();
				cellular.stop();
			}
		},
		60_000,
	);

	windowsTest(
		"gives the size back at once when iOS takes the phone's sockets back, and serves it as it comes back",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const network = new Network(service.port);
			try {
				await sizing(await service.connect(phone, device, network.port), "a", pane);
				network.cut();
				await sizeIs(home, pane.window, "100x30", "the size given back", 5_000);
				await sizing(await service.connect(phone, device, network.port), "a", pane);
				expect(await home.windowSize(pane.window)).toBe("60x20");
			} finally {
				network.stop();
			}
		},
		60_000,
	);

	windowsTest(
		"ends the views of a phone removed at the PC, and lets it in no more",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const link = await service.connect(phone, device);
			await sizing(link, "a", pane);
			expect(await service.remove(device)).toBe(true);
			await link.closed.promise;
			await sizeIs(home, pane.window, "100x30", "the size given back", 5_000);
			await expect(service.connect(phone, device)).rejects.toThrow("The hub ended");
		},
		60_000,
	);

	windowsTest(
		"shows a phone that only looks the window a Home sizes, and leaves it to Home",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const events = home.path("home-events");
			fs.writeFileSync(events, "");
			const homeView = Bun.spawn(
				[process.execPath, FIXTURE, "view", JSON.stringify({ id: pane.id, pid: pane.pid }), events, "80", "24"],
				{ env: home.env, stdout: "ignore", stderr: "inherit" },
			);
			try {
				await until(() => fs.readFileSync(events, "utf8").includes("open"), "Home's pane");
				await sizeIs(home, pane.window, "80x24", "Home's size");

				const link = await service.connect(phone, device);
				const view = new ScreenClient(link, "looks");
				view.open(pane, 60, 20, false);
				await view.until(() => view.columns === 80 && view.rows === 24);
				expect(view.steps.some(step => step.sizes !== undefined)).toBe(false);
				view.send([{ t: "echo from-the-phone" }, { k: "Enter" }]);
				await view.until(() => view.text().some(row => row === "from-the-phone"));
				link.close();
				await link.closed.promise;
				await Bun.sleep(300);
				expect(await home.windowSize(pane.window)).toBe("80x24");
			} finally {
				homeView.kill("SIGUSR2");
				await homeView.exited;
			}
			await sizeIs(home, pane.window, "100x30", "the size Home gives back");
		},
		60_000,
	);

	windowsTest(
		"delivers what a phone typed before it changed networks before what it types after, and sizes for it then",
		async () => {
			await using home = new Home();
			const typed = home.path("typed");
			const pane = await home.shell(["sh", "-c", `stty -echo; exec cat > ${typed}`]);
			const service = new Service(home);
			await using _service = service;
			const phone = await Phone.create();
			const device = await service.pair(phone);
			const [wifi, cellular] = [new Network(service.port), new Network(service.port)];
			try {
				const link = await service.connect(phone, device, wifi.port);
				const view = await sizing(link, "a", pane);
				// What it pasted waits behind a command that takes a second, as a paste behind a slow pane does.
				const paste = `${Array.from({ length: 2000 }, (_, at) => `line ${at}`).join("\n")}\n`;
				const named = { id: pane.id, pid: pane.pid };
				link.send({ id: "slow", op: "terminal", do: "command", pane: named, command: 'run-shell "sleep 1"' });
				view.send([{ p: paste }]);
				// All of it is with the service.
				await link.ask("terminals");

				// Another network, at once: the phone types on, in a room of another size.
				wifi.sleep();
				const back = await service.connect(phone, device, cellular.port);
				const again = new ScreenClient(back, "b");
				again.open(pane, 70, 25);
				again.send([{ t: "AFTER" }, { k: "Enter" }]);
				await until(() => fs.readFileSync(typed, "utf8").includes("AFTER"), "what it typed after", 15_000);
				const lines = fs.readFileSync(typed, "utf8").trimEnd().split("\n");
				expect(lines.length).toBe(2001);
				expect(lines.at(-1)).toBe("AFTER");
				expect(lines.at(-2)).toBe("line 1999");
				await again.until(() => again.steps.some(step => step.sizes === true));
				await sizeIs(home, pane.window, "70x25", "the new room's size");
			} finally {
				wifi.stop();
				cellular.stop();
			}
		},
		60_000,
	);

	windowsTest(
		"delivers, in order, what a phone asked through a connection that a third one replaced while the first drained",
		async () => {
			await using home = new Home();
			const typed = home.path("typed");
			const pane = await home.shell(["sh", "-c", `stty -echo; exec cat > ${typed}`]);
			const service = new Service(home);
			await using _service = service;
			const phone = await Phone.create();
			const device = await service.pair(phone);
			const networks = [new Network(service.port), new Network(service.port), new Network(service.port)];
			try {
				const first = await service.connect(phone, device, networks[0]!.port);
				const view = await sizing(first, "a", pane);
				const named = { id: pane.id, pid: pane.pid };
				first.send({ id: "slow", op: "terminal", do: "command", pane: named, command: 'run-shell "sleep 1"' });
				view.send([{ t: "first" }, { k: "Enter" }]);
				await first.ask("terminals");
				networks[0]!.sleep();
				// The second is let in while the first drains, and what it asks waits; then the phone moves on again.
				const second = await service.connect(phone, device, networks[1]!.port);
				const looks = new ScreenClient(second, "b");
				looks.open(pane, 100, 30, false);
				looks.send([{ t: "second" }, { k: "Enter" }]);
				// Nothing answers it while the first drains: time enough for it to reach the service, on the loopback.
				await Bun.sleep(200);
				networks[1]!.sleep();
				const third = await service.connect(phone, device, networks[2]!.port);
				const last = new ScreenClient(third, "c");
				last.open(pane, 100, 30, false);
				last.send([{ t: "third" }, { k: "Enter" }]);
				await until(() => fs.readFileSync(typed, "utf8").includes("third"), "what the third typed", 15_000);
				expect(fs.readFileSync(typed, "utf8")).toBe("first\nsecond\nthird\n");
			} finally {
				for (const network of networks) network.stop();
			}
		},
		60_000,
	);

	windowsTest(
		"waits, as it stops, for a phone that was gone a moment before to give back all it held",
		async () => {
			await using home = new Home();
			const typed = home.path("typed");
			const pane = await home.shell(["sh", "-c", `stty -echo; exec cat > ${typed}`]);
			const service = new Service(home);
			await using _service = service;
			const phone = await Phone.create();
			const device = await service.pair(phone);
			const network = new Network(service.port);
			try {
				const link = await service.connect(phone, device, network.port);
				const view = await sizing(link, "a", pane);
				const named = { id: pane.id, pid: pane.pid };
				link.send({ id: "slow", op: "terminal", do: "command", pane: named, command: 'run-shell "sleep 1"' });
				view.send([{ t: "held" }, { k: "Enter" }]);
				await link.ask("terminals");
				network.cut();
				await Bun.sleep(100);
				expect(await service.stop()).toBe(0);
				expect(fs.readFileSync(typed, "utf8")).toBe("held\n");
				expect(await home.windowSize(pane.window)).toBe("100x30");
				expect((await home.tmux(["show-options", "-wqv", "-t", pane.window, "@omoi-home"])).trim()).toBe("");
			} finally {
				network.stop();
			}
		},
		60_000,
	);

	windowsTest(
		"carries a paste as large as the docs promise to its pane",
		async () => {
			await using home = new Home();
			const typed = home.path("typed");
			const pane = await home.shell(["sh", "-c", `stty -echo; exec cat > ${typed}`]);
			const service = new Service(home);
			await using _service = service;
			const phone = await Phone.create();
			const device = await service.pair(phone);
			const link = await service.connect(phone, device);
			const view = new ScreenClient(link, "a");
			view.open(pane, 100, 30, false);
			await view.until(() => view.rows > 0);
			// Each character of it takes two bytes in JSON: a frame holds it whole only with room for the envelope.
			const line = `${'"'.repeat(99)}\n`;
			const rest = WAITING_INPUT % line.length;
			const paste = line.repeat(Math.floor(WAITING_INPUT / line.length)) + (rest ? `${'"'.repeat(rest - 1)}\n` : "");
			expect(paste.length).toBe(WAITING_INPUT);
			view.send([{ p: paste }]);
			await until(() => fs.statSync(typed).size === paste.length || undefined, "the whole paste", 30_000);
			expect(fs.readFileSync(typed, "utf8")).toBe(paste);
			expect(view.ended).toBeUndefined();
		},
		60_000,
	);

	windowsTest(
		"keeps the answers of lines that wait for a phone that reads nothing to a bound",
		async () => {
			await using home = new Home();
			// Lines that do not compress: the connection's own compression would take them all in.
			const pane = await home.shell(["sh", "-c", "head -c 400000 /dev/urandom | base64 -w 90; exec cat"]);
			const service = new Service(home);
			await using _service = service;
			const phone = await Phone.create();
			const device = await service.pair(phone);
			const link = await service.connect(phone, device);
			const view = new ScreenClient(link, "a");
			view.open(pane, 100, 30, false);
			await view.until(() => view.lines[1] - view.lines[0] > 1000);
			link.pause();
			const answers = Array.from({ length: 600 }, () =>
				link.ask("lines", { v: "a", from: view.lines[0], to: view.lines[0] + 500 }),
			);
			await Bun.sleep(1_000);
			link.resume();
			const errors = (await Promise.all(answers)).flatMap(answer => (answer.error ? [answer.error] : []));
			expect(errors.length).toBeGreaterThan(0);
			expect(new Set(errors)).toEqual(new Set(["At most 64 answers of lines wait at once"]));
		},
		60_000,
	);

	windowsTest(
		"shows what is typed at once while megabytes of other answers cross a slow line",
		async () => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const network = new Network(service.port);
			network.slow(300_000, 150);
			try {
				const link = await service.connect(phone, device, network.port);
				const view = await sizing(link, "a", pane);
				let arrived = 0;
				// A request it does not know comes back in its answer: what comes back here compresses little.
				const answers = Array.from({ length: 100 }, () =>
					link.ask(crypto.getRandomValues(Buffer.alloc(20_000)).toString("base64")).then(() => arrived++),
				);
				await until(() => arrived > 0, "the first answers", 30_000);
				view.send([{ t: "echo typed-meanwhile" }, { k: "Enter" }]);
				await view.until(() => view.text().some(row => row === "typed-meanwhile"));
				// What was typed shows while most of the rest still waits for the line.
				expect(arrived).toBeLessThan(50);
				await Promise.all(answers);
			} finally {
				network.stop();
			}
		},
		60_000,
	);

	it("ends the connection of a phone that took nothing for long rather than drop what it was told", async () => {
		await using home = new Home();
		const { service, phone, device } = await setUp(home);
		await using _service = service;
		const link = await service.connect(phone, device);
		link.pause();
		// More than Bun keeps for a connection (16 MB), after the connection's compression: settings, many times.
		for (let at = 0; at < 1500; at++) link.send({ id: at, op: "settings" });
		await Bun.sleep(20_000);
		link.resume();
		await link.closed.promise;
		const back = await service.connect(phone, device);
		expect((await back.ask("terminals")).data).toHaveLength(1);
	}, 60_000);

	windowsTest.each([
		["SIGTERM", 0],
		["SIGHUP", 129],
	] as const)(
		"gives every window its size back when the service ends by %s",
		async (signal, code) => {
			await using home = new Home();
			const { pane, service, phone, device } = await setUp(home);
			await using _service = service;
			const panes = [pane, ...(await Promise.all(Array.from({ length: 7 }, () => home.shell())))];
			const link = await service.connect(phone, device);
			for (const [at, each] of panes.entries()) await sizing(link, String(at), each);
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
