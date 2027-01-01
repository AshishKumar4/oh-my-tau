/**
 * A phone as the gateway meets it, for tests of the paired transport: `omp remote serve` in a home of its own
 * ({@link Service}), a phone with its own key that pairs with it as `omp remote pair` lets it ({@link Phone}), the
 * hub's frames over TLS ({@link PhoneLink}), and a network between them that can fall asleep as a phone does, wake up
 * again, or end every connection ({@link Network}).
 *
 *   await using home = new Home();
 *   await using service = new Service(home);
 *   const phone = await Phone.create();
 *   const device = await service.pair(phone);
 *   const link = await service.connect(phone, device);   // after `ready`
 *   const view = new ScreenClient(link, "a");             // as over stdio
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getConfigDirName, isRecord } from "@oh-my-pi/pi-utils";
import { connectPayload, pairProof } from "../../src/remote/identity";
import { connectService } from "../../src/remote/service";
import { until } from "../home/lab";
import { type Frame, Frames, type Home } from "./wire";

const SERVE = path.join(import.meta.dir, "fixtures", "serve.ts");

export class Phone {
	readonly key: string;
	readonly #privateKey: CryptoKey;

	private constructor(key: string, privateKey: CryptoKey) {
		this.key = key;
		this.#privateKey = privateKey;
	}

	static async create(): Promise<Phone> {
		const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
		const point = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
		return new Phone(point.toString("base64url"), pair.privateKey);
	}

	async sign(fingerprint: string, nonce: string): Promise<string> {
		const algorithm = { name: "ECDSA", hash: "SHA-256" };
		const payload = connectPayload(fingerprint, nonce);
		return Buffer.from(await crypto.subtle.sign(algorithm, this.#privateKey, payload)).toString("base64url");
	}
}

/** The private socket of a {@link Service}: one frame each way at a time, as JSON. */
export interface Control {
	send(frame: Frame): void;
	next(match: (frame: Frame) => boolean): Promise<Frame>;
	close(): void;
}

/** `omp remote serve` in a home of its own, on `port` or one of its own, which it tells as it offers pairing. */
export class Service implements AsyncDisposable {
	readonly #home: Home;
	readonly child: Bun.Subprocess<"ignore", "ignore", "pipe">;
	port = 0;
	fingerprint = "";

	constructor(home: Home, port = 0) {
		this.#home = home;
		this.child = Bun.spawn([process.execPath, SERVE], {
			env: { ...home.env, PORT: String(port) },
			stdout: "ignore",
			stderr: "pipe",
		});
	}

	/** Pairs `phone` as `omp remote pair` does, confirmed at the PC; answers its device id. */
	async pair(phone: Phone): Promise<string> {
		const control = await this.control();
		try {
			control.send({ op: "pair" });
			const { offer } = (await control.next(frame => isRecord(frame.offer))) as {
				offer: { secret: string; fingerprint: string; port: number };
			};
			this.port = offer.port;
			this.fingerprint = offer.fingerprint;
			const link = new PhoneLink(offer.port);
			const hello = await link.next(frame => frame.t === "hello");
			const secret = Uint8Array.from(Buffer.from(offer.secret, "base64url"));
			const proof = await pairProof(secret, offer.fingerprint, String(hello.nonce), phone.key);
			link.send({ t: "pair", name: "iPhone", key: phone.key, proof: proof.toString("base64url") });
			await control.next(frame => isRecord(frame.phone));
			control.send({ confirm: true });
			return String((await link.next(frame => frame.t === "paired")).device);
		} finally {
			control.close();
		}
	}

	/** Removes a phone, as `omp remote remove` does; answers whether it was paired. */
	async remove(device: string): Promise<boolean> {
		const control = await this.control();
		try {
			control.send({ op: "remove", id: device });
			return (await control.next(frame => "removed" in frame)).removed === true;
		} finally {
			control.close();
		}
	}

	/** A connection of `phone` through `port`, the service's own unless a {@link Network}'s: the hub's frames follow. */
	async connect(phone: Phone, device: string, port = this.port): Promise<PhoneLink> {
		const link = await PhoneLink.connect(port, phone, device, this.fingerprint);
		await link.next(frame => frame.t === "ready");
		return link;
	}

	/** The service's private socket, once it listens, as the other `omp remote` commands reach it. */
	async control(): Promise<Control> {
		const frames: Frame[] = [];
		let heard = Promise.withResolvers<void>();
		const root = path.join(this.#home.env.HOME!, getConfigDirName());
		await until(() => fs.existsSync(ipcEndpoint(path.join(root, "run"), "remote")), "the service", 30_000);
		const connection = await connectService(
			frame => {
				frames.push(frame);
				heard.resolve();
				heard = Promise.withResolvers<void>();
			},
			() => {},
			root,
		);
		return {
			send: frame => connection.send(JSON.stringify(frame)),
			next: async match => {
				for (;;) {
					const at = frames.findIndex(match);
					if (at >= 0) return frames.splice(at, 1)[0]!;
					await heard.promise;
				}
			},
			close: () => connection.destroy(),
		};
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

/** One WebSocket to the gateway, read as a client of the hub reads it. */
export class PhoneLink extends Frames {
	readonly #socket: WebSocket;
	readonly opened: Promise<void>;
	readonly closed = Promise.withResolvers<void>();

	constructor(port: number) {
		super();
		this.#socket = new WebSocket(`wss://127.0.0.1:${port}`, { tls: { rejectUnauthorized: false } });
		const opened = Promise.withResolvers<void>();
		this.opened = opened.promise;
		this.#socket.onopen = () => opened.resolve();
		this.#socket.onmessage = event => this.heard(JSON.parse(String(event.data)));
		this.#socket.onclose = () => {
			this.ended();
			this.closed.resolve();
		};
	}

	/** Its handshake as a paired phone: the hub's frames follow. */
	static async connect(port: number, phone: Phone, device: string, fingerprint: string): Promise<PhoneLink> {
		const link = new PhoneLink(port);
		const hello = await link.next(frame => frame.t === "hello");
		link.send({ t: "auth", device, sig: await phone.sign(fingerprint, String(hello.nonce)) });
		return link;
	}

	send(frame: Frame): void {
		this.sent(frame);
		this.#socket.send(JSON.stringify(frame));
	}

	close(): void {
		this.#socket.close();
	}

	/** Reads nothing more for now, as a phone too busy to: the PC meets TCP's back pressure. */
	pause(): void {
		this.#socket.pause();
	}

	resume(): void {
		this.#socket.resume();
	}

	protected async why(): Promise<string> {
		return "the connection closed";
	}
}

/** One end of a connection through the {@link Network}: the other end, and what waits to be written to this one. */
interface End {
	peer?: Bun.Socket<End>;
	/** The phone's end: what is written to it crosses a slow line at its rate. */
	isPhone?: boolean;
	/** Bytes for this end, in order, that it could not take yet. */
	out: Buffer[];
	/** Bytes from this end that came before the other end was there. */
	early: Buffer[];
}

/**
 * The network between a phone and the PC, on the loopback: it passes bytes as they come, until the phone falls
 * asleep. Then nothing passes either way, and neither end learns of it, as with a phone whose app iOS suspended; once
 * it wakes, what waited goes on. `cut` ends every connection at once, as iOS does when it takes the sockets back.
 * `slow` makes it a slow line, as an airplane's: each way takes its time, and the PC's bytes reach the phone at a rate.
 */
export class Network {
	readonly port: number;
	readonly #server: Bun.TCPSocketListener<End>;
	readonly #ends = new Set<Bun.Socket<End>>();
	#asleep = false;
	readonly #waiting: (() => void)[] = [];
	#slow: { bytesPerMs: number; ms: number } | undefined;
	/** When the slow line to the phone has sent all it was given. */
	#freeAt = 0;

	constructor(target: number) {
		const handlers = {
			data: (socket: Bun.Socket<End>, chunk: Uint8Array) => {
				const bytes = Buffer.from(chunk);
				const peer = socket.data.peer;
				if (peer) this.#pass(bytes, peer);
				else socket.data.early.push(bytes);
			},
			drain: (socket: Bun.Socket<End>) => this.#flush(socket),
			close: (socket: Bun.Socket<End>) => {
				this.#ends.delete(socket);
				this.#end(socket.data.peer);
			},
			error: (socket: Bun.Socket<End>) => this.#end(socket.data.peer),
		};
		this.#server = Bun.listen<End>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				...handlers,
				open: phone => {
					phone.data = { out: [], early: [], isPhone: true };
					this.#ends.add(phone);
					void Bun.connect<End>({
						hostname: "127.0.0.1",
						port: target,
						socket: {
							...handlers,
							open: pc => {
								pc.data = { peer: phone, out: [], early: [] };
								this.#ends.add(pc);
								phone.data.peer = pc;
								for (const bytes of phone.data.early.splice(0)) this.#pass(bytes, pc);
							},
						},
					});
				},
			},
		});
		this.port = this.#server.port;
	}

	/** An end goes on after the bytes before it: while asleep, neither side learns of it. */
	#end(to: Bun.Socket<End> | undefined): void {
		if (!to) return;
		if (this.#asleep) this.#waiting.push(() => to.end());
		else to.end();
	}

	/** Bytes go on in order: while asleep, they wait for the phone to wake; on a slow line, they take its time. */
	#pass(bytes: Buffer, to: Bun.Socket<End>): void {
		if (this.#asleep) return void this.#waiting.push(() => this.#write(bytes, to));
		const slow = this.#slow;
		if (!slow) return this.#write(bytes, to);
		const now = performance.now();
		let at = now + slow.ms;
		if (to.data.isPhone) {
			this.#freeAt = Math.max(now, this.#freeAt) + bytes.length / slow.bytesPerMs;
			at = this.#freeAt + slow.ms;
		}
		// Each way, later bytes are due no earlier than those before them: timers keep their order.
		setTimeout(() => this.#write(bytes, to), at - now);
	}

	/** A line of `bytesPerSecond` to the phone, which takes `ms` each way. */
	slow(bytesPerSecond: number, ms: number): void {
		this.#slow = { bytesPerMs: bytesPerSecond / 1000, ms };
	}

	#write(bytes: Buffer, to: Bun.Socket<End>): void {
		to.data.out.push(bytes);
		if (to.data.out.length === 1) this.#flush(to);
	}

	#flush(socket: Bun.Socket<End>): void {
		const { out } = socket.data;
		while (out.length > 0) {
			const bytes = out[0]!;
			const written = socket.write(bytes);
			if (written < bytes.length) {
				out[0] = bytes.subarray(Math.max(0, written));
				return;
			}
			out.shift();
		}
	}

	sleep(): void {
		this.#asleep = true;
	}

	wake(): void {
		this.#asleep = false;
		for (const pass of this.#waiting.splice(0)) pass();
	}

	/** Every connection ends at once, as when iOS takes the phone's sockets back. */
	cut(): void {
		this.#waiting.length = 0;
		for (const end of this.#ends) end.terminate();
		this.#ends.clear();
	}

	stop(): void {
		this.cut();
		this.#server.stop(true);
	}
}
