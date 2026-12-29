/**
 * A phone as the gateway meets it: its own key, the handshake of a paired phone, and the hub's frames over TLS. A
 * link can go through a {@link Network} of the test, which can fall asleep as a phone does and wake up again.
 */
import { connectPayload } from "../../src/remote/identity";
import { type Frame, Frames } from "./wire";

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

	protected async why(): Promise<string> {
		return "the connection closed";
	}
}

/** One end of a connection through the {@link Network}: the other end, and what waits to be written to this one. */
interface End {
	peer?: Bun.Socket<End>;
	/** Bytes for this end, in order, that it could not take yet. */
	out: Buffer[];
	/** Bytes from this end that came before the other end was there. */
	early: Buffer[];
}

/**
 * The network between a phone and the PC, on the loopback: it passes bytes as they come, until the phone falls
 * asleep. Then nothing passes either way, and neither end learns of it, as with a phone whose app iOS suspended; once
 * it wakes, what waited goes on. `cut` ends every connection at once, as iOS does when it takes the sockets back.
 */
export class Network {
	readonly port: number;
	readonly #server: Bun.TCPSocketListener<End>;
	readonly #ends = new Set<Bun.Socket<End>>();
	#asleep = false;
	readonly #waiting: (() => void)[] = [];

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
				socket.data.peer?.end();
			},
			error: (socket: Bun.Socket<End>) => {
				socket.data.peer?.end();
			},
		};
		this.#server = Bun.listen<End>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				...handlers,
				open: phone => {
					phone.data = { out: [], early: [] };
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

	/** Bytes go on in order: while asleep, they wait for the phone to wake. */
	#pass(bytes: Buffer, to: Bun.Socket<End>): void {
		if (this.#asleep) this.#waiting.push(() => this.#write(bytes, to));
		else this.#write(bytes, to);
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
