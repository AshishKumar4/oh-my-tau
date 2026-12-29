/**
 * The door for paired phones: a TLS WebSocket on this PC's loopback, which the user's private network forwards to.
 * A connection gets nothing before it proves which device it is, and a removed device is cut off at once.
 *
 *   server  {t:"hello", v, nonce}
 *   phone   {t:"auth", device, sig}                 signature of `connectPayload`
 *       or  {t:"pair", name, key, proof}            after scanning the code of `omp remote pair`
 *   server  {t:"ready"} | {t:"code", code} then {t:"paired", device, name} | {t:"error", message} and close
 *
 * After `ready` the connection speaks `hub.ts`. A phone need not wait for it: what it sends right after `auth` is
 * handled once the device is proved, so opening a session costs one round trip. Frames are compressed as one stream
 * (permessage-deflate with context), which makes a repeated shape almost free.
 */
import { timingSafeEqual } from "node:crypto";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { Server, ServerWebSocket } from "bun";
import { type Hub, type HubClient, readyFrame } from "./hub";
import {
	type DeviceStore,
	isDeviceKey,
	pairCode,
	pairProof,
	pcName,
	type RemoteDevice,
	type RemoteIdentity,
	verifyConnect,
} from "./identity";

const PROTOCOL_VERSION = 1;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Connections that have not proved a device yet; more are refused, so strangers cannot pile up. */
const MAX_UNPROVEN = 16;
const MAX_HANDSHAKE_CHARS = 4 * 1024;
/** What a phone may send ahead of its proof. */
const MAX_EARLY_CHARS = 64 * 1024;
const MAX_EARLY_MESSAGES = 32;
/** A prompt with a few photos. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const PAIRING_MS = 2 * 60_000;
const MAX_DEVICE_NAME = 64;

interface Connection {
	readonly nonce: string;
	timer?: NodeJS.Timeout;
	device?: RemoteDevice;
	/** Messages sent right after the first one, which is the only attempt a connection gets. */
	early?: string[];
	hub?: HubClient;
}

type Phone = ServerWebSocket<Connection>;

export interface PairingOffer {
	/** base64url; goes into the QR code and nowhere else. */
	secret: string;
	expiresAt: number;
}

interface Pairing {
	secret: Uint8Array<ArrayBuffer>;
	/** Asks the person at the PC whether `name` shows `code`. */
	confirm(name: string, code: string): Promise<boolean>;
	done(device: RemoteDevice | undefined): void;
}

export class Gateway {
	readonly #identity: RemoteIdentity;
	readonly #devices: DeviceStore;
	readonly #hub: Hub;
	readonly #phones = new Set<Phone>();
	#server: Server<Connection> | undefined;
	#pairing: Pairing | undefined;

	constructor(identity: RemoteIdentity, devices: DeviceStore, hub: Hub) {
		this.#identity = identity;
		this.#devices = devices;
		this.#hub = hub;
	}

	get port(): number | undefined {
		return this.#server?.port;
	}

	/** Device ids with an open connection. */
	connected(): Set<string> {
		return new Set([...this.#phones].flatMap(phone => phone.data.device?.id ?? []));
	}

	start(port: number): void {
		const { cert, key } = this.#identity;
		this.#server = Bun.serve<Connection>({
			hostname: "127.0.0.1",
			port,
			tls: { cert, key },
			fetch: (request, server) => {
				const unproven = [...this.#phones].filter(phone => !phone.data.device).length;
				if (unproven >= MAX_UNPROVEN) return new Response(null, { status: 503 });
				const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
				return server.upgrade(request, { data: { nonce } }) ? undefined : new Response(null, { status: 404 });
			},
			websocket: {
				maxPayloadLength: MAX_FRAME_BYTES,
				perMessageDeflate: { compress: "dedicated", decompress: "dedicated" },
				open: phone => {
					this.#phones.add(phone);
					phone.data.timer = setTimeout(() => phone.close(), HANDSHAKE_TIMEOUT_MS);
					send(phone, { t: "hello", v: PROTOCOL_VERSION, nonce: phone.data.nonce });
				},
				message: (phone, message) => this.#onMessage(phone, message.toString()),
				drain: phone => phone.data.hub?.drained(),
				close: phone => {
					this.#phones.delete(phone);
					clearTimeout(phone.data.timer);
					void phone.data.hub?.close();
				},
			},
		});
	}

	/** Settles once every phone's connection closed and the panes they looked at gave back what they changed. */
	async stop(): Promise<void> {
		const closing = [...this.#phones].map(phone => phone.data.hub?.close());
		await this.#server?.stop(true);
		await Promise.all(closing);
	}

	/** Offer pairing to one phone; resolves with it, or undefined when nobody paired in time. */
	pair(confirm: Pairing["confirm"]): {
		offer: PairingOffer;
		paired: Promise<RemoteDevice | undefined>;
		cancel(): void;
	} {
		this.#pairing?.done(undefined);
		const secret = crypto.getRandomValues(new Uint8Array(32));
		const { promise, resolve } = Promise.withResolvers<RemoteDevice | undefined>();
		const pairing: Pairing = {
			secret,
			confirm,
			done: device => {
				clearTimeout(timer);
				if (this.#pairing === pairing) this.#pairing = undefined;
				resolve(device);
			},
		};
		const timer = setTimeout(() => pairing.done(undefined), PAIRING_MS);
		this.#pairing = pairing;
		return {
			offer: { secret: Buffer.from(secret).toString("base64url"), expiresAt: Date.now() + PAIRING_MS },
			paired: promise,
			cancel: () => pairing.done(undefined),
		};
	}

	async removeDevice(id: string): Promise<boolean> {
		const removed = await this.#devices.remove(id);
		for (const phone of this.#phones) if (phone.data.device?.id === id) phone.close();
		return removed;
	}

	#onMessage(phone: Phone, text: string): void {
		const { hub, early } = phone.data;
		if (hub) return hub.receive(text);
		if (early) {
			const held = early.reduce((chars, message) => chars + message.length, text.length);
			if (held > MAX_EARLY_CHARS || early.length === MAX_EARLY_MESSAGES)
				return refuse(phone, "Too much before the handshake");
			early.push(text);
			return;
		}
		phone.data.early = [];
		this.#handshake(phone, text).catch(error => {
			logger.warn("Remote handshake failed", { error: String(error) });
			refuse(phone, "Handshake failed");
		});
	}

	async #handshake(phone: Phone, text: string): Promise<void> {
		const message: unknown = text.length <= MAX_HANDSHAKE_CHARS ? JSON.parse(text) : undefined;
		if (!isRecord(message)) return refuse(phone, "Bad handshake");
		if (message.t === "pair") return this.#acceptPairing(phone, message);
		if (message.t !== "auth" || typeof message.device !== "string" || typeof message.sig !== "string")
			return refuse(phone, "Bad handshake");
		const device = (await this.#devices.list()).find(known => known.id === message.device);
		const { fingerprint } = this.#identity;
		if (!device || !(await verifyConnect(device, message.sig, fingerprint, phone.data.nonce)))
			return refuse(phone, "This phone is not paired");
		if (phone.readyState !== WebSocket.OPEN) return;
		clearTimeout(phone.data.timer);
		phone.data.device = device;
		// Removed while it was connecting.
		if (!(await this.#devices.seen(device.id))) return phone.close();
		// A phone has one connection, the one it opened last. What still arrives over the others was held up by the
		// network, and the phone has sent it again.
		const own = [...this.#phones].filter(other => other.data.device?.id === device.id);
		for (const older of own.slice(0, own.indexOf(phone))) older.terminate();
		if (own.at(-1) !== phone) return phone.close();
		send(phone, readyFrame());
		phone.data.hub = this.#hub.connect(text => phone.send(text, true) !== -1);
		for (const text of phone.data.early ?? []) phone.data.hub.receive(text);
		phone.data.early = undefined;
	}

	async #acceptPairing(phone: Phone, message: Record<string, unknown>): Promise<void> {
		const pairing = this.#pairing;
		const { name, key, proof } = message;
		if (!pairing || typeof name !== "string" || typeof key !== "string" || typeof proof !== "string")
			return refuse(phone, "Run omp remote pair on the PC first");
		const { fingerprint } = this.#identity;
		const expected = await pairProof(pairing.secret, fingerprint, phone.data.nonce, key);
		const given = Buffer.from(proof, "base64url");
		if (given.length !== expected.length || !timingSafeEqual(given, expected) || !(await isDeviceKey(key)))
			return refuse(phone, "This code is not valid any more");
		// The code works once, whatever the person at the PC answers.
		if (this.#pairing !== pairing) return refuse(phone, "This code is not valid any more");
		this.#pairing = undefined;
		clearTimeout(phone.data.timer);
		const code = await pairCode(fingerprint, phone.data.nonce, key);
		send(phone, { t: "code", code });
		// Control characters in a name must not reach the PC's terminal.
		const label = name.replace(/\p{C}/gu, "").trim().slice(0, MAX_DEVICE_NAME) || "iPhone";
		if (!(await pairing.confirm(label, code))) {
			pairing.done(undefined);
			return refuse(phone, "Pairing was refused on the PC");
		}
		const device = await this.#devices.add(label, key);
		pairing.done(device);
		send(phone, { t: "paired", device: device.id, name: pcName() });
		phone.close();
	}
}

function send(phone: Phone, frame: object): void {
	phone.send(JSON.stringify(frame));
}

function refuse(phone: Phone, message: string): void {
	send(phone, { t: "error", message });
	phone.close();
}
