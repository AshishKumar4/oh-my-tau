/** Who gets through the gateway: a phone paired at the PC, until it is removed, and nobody else. */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import { Gateway } from "@oh-my-pi/pi-coding-agent/remote/gateway";
import { Hub } from "@oh-my-pi/pi-coding-agent/remote/hub";
import {
	connectPayload,
	DeviceStore,
	loadIdentity,
	pairCode,
	pairProof,
	type RemoteIdentity,
} from "@oh-my-pi/pi-coding-agent/remote/identity";
import { TempDir } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;

class Connection {
	readonly #socket: WebSocket;
	readonly #frames: Frame[] = [];
	readonly closed = Promise.withResolvers<void>();
	#wake = Promise.withResolvers<void>();

	constructor(port: number) {
		this.#socket = new WebSocket(`wss://127.0.0.1:${port}`, { tls: { rejectUnauthorized: false } });
		this.#socket.onmessage = event => {
			this.#frames.push(JSON.parse(String(event.data)));
			this.#wake.resolve();
			this.#wake = Promise.withResolvers<void>();
		};
		this.#socket.onclose = () => this.closed.resolve();
	}

	async next(): Promise<Frame> {
		while (this.#frames.length === 0) await this.#wake.promise;
		return this.#frames.shift()!;
	}

	async nonce(): Promise<string> {
		const hello = await this.next();
		expect(hello.t).toBe("hello");
		return String(hello.nonce);
	}

	send(frame: Frame): void {
		this.#socket.send(JSON.stringify(frame));
	}
}

class Phone {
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

describe.skipIf(process.platform === "win32")("remote gateway", () => {
	let home: TempDir;
	let homedir: ReturnType<typeof spyOn>;
	let identity: RemoteIdentity;
	let gateway: Gateway;
	let port: number;

	beforeEach(async () => {
		home = TempDir.createSync("@pi-gateway-");
		homedir = spyOn(os, "homedir").mockReturnValue(home.path());
		identity = await loadIdentity();
		gateway = new Gateway(identity, new DeviceStore(), new Hub());
		gateway.start(0);
		port = gateway.port!;
	});

	afterEach(() => {
		gateway.stop();
		homedir.mockRestore();
		home.removeSync();
	});

	async function askToPair(phone: Phone, secret: string): Promise<{ connection: Connection; nonce: string }> {
		const connection = new Connection(port);
		const nonce = await connection.nonce();
		const proof = await pairProof(
			Uint8Array.from(Buffer.from(secret, "base64url")),
			identity.fingerprint,
			nonce,
			phone.key,
		);
		connection.send({ t: "pair", name: "iPhone", key: phone.key, proof: proof.toString("base64url") });
		return { connection, nonce };
	}

	async function connect(phone: Phone, device: string, signedNonce?: string): Promise<Connection> {
		const connection = new Connection(port);
		const nonce = await connection.nonce();
		const sig = await phone.sign(identity.fingerprint, signedNonce ?? nonce);
		connection.send({ t: "auth", device, sig });
		return connection;
	}

	async function expectRefused(connection: Connection): Promise<void> {
		expect((await connection.next()).t).toBe("error");
		await connection.closed.promise;
	}

	it("lets in the phone confirmed at the PC, and only until it is removed", async () => {
		const [phone, stranger] = [await Phone.create(), await Phone.create()];

		// Refused at the PC: the code is spent all the same.
		const refusedOffer = gateway.pair(async () => false);
		const { connection: refused } = await askToPair(stranger, refusedOffer.offer.secret);
		expect((await refused.next()).t).toBe("code");
		await expectRefused(refused);
		expect(await refusedOffer.paired).toBeUndefined();
		await expectRefused((await askToPair(stranger, refusedOffer.offer.secret)).connection);

		// Confirmed at the PC, with the digits the phone shows.
		let shown = "";
		const { offer, paired } = gateway.pair(async (_name, code) => {
			shown = code;
			return true;
		});
		await expectRefused((await askToPair(stranger, Buffer.alloc(32).toString("base64url"))).connection);
		const { connection: pairing, nonce } = await askToPair(phone, offer.secret);
		expect(await pairing.next()).toEqual({ t: "code", code: await pairCode(identity.fingerprint, nonce, phone.key) });
		const { device } = await pairing.next();
		expect((await paired)?.id).toBe(String(device));
		expect(shown).toMatch(/^\d{6}$/);

		// The phone's own signature of this connection opens the hub; nothing else does.
		const id = String(device);
		const hub = await connect(phone, id);
		// Sent ahead of the answer to its proof, as a phone does to save a round trip.
		hub.send({ id: 1, op: "nothing" });
		expect((await hub.next()).t).toBe("ready");
		expect(await hub.next()).toEqual({ t: "sessions", sessions: [] });
		expect(await hub.next()).toMatchObject({ t: "result", id: 1, error: expect.any(String) });
		await expectRefused(await connect(stranger, id));
		await expectRefused(await connect(phone, id, nonce));

		// The connection the phone opened last is its only one, in whatever order the network lets them through.
		const late = new Connection(port);
		const lateNonce = await late.nonce();
		const newest = await connect(phone, id);
		expect((await newest.next()).t).toBe("ready");
		await hub.closed.promise;
		late.send({ t: "auth", device: id, sig: await phone.sign(identity.fingerprint, lateNonce) });
		await late.closed.promise;
		newest.send({ id: 2, op: "nothing" });
		let answer = await newest.next();
		while (answer.t !== "result") answer = await newest.next();
		expect(answer).toMatchObject({ id: 2, error: expect.any(String) });

		// Removal reaches the open connection and the next one.
		expect(await gateway.removeDevice(id)).toBe(true);
		await newest.closed.promise;
		await expectRefused(await connect(phone, id));
	}, 20_000);
});
