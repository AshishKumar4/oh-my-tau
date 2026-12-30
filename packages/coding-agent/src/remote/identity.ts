/**
 * Who this PC and its paired phones are to each other. The PC is a self-signed certificate the phone pins when it
 * pairs; a phone is a P-256 public key whose private half never leaves its Secure Enclave.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { X509Certificate } from "node:crypto";
import { getBaseConfigRoot, isEnoent, toError } from "@oh-my-pi/pi-utils";

const CERTIFICATE_DAYS = 3650;

export function remoteDir(): string {
	return path.join(getBaseConfigRoot(), "remote");
}

export interface RemoteIdentity {
	cert: string;
	key: string;
	/** SHA-256 of the certificate, base64url: what a phone pins and signs. */
	fingerprint: string;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Buffer> {
	return Buffer.from(await crypto.subtle.digest("SHA-256", bytes));
}

/** This PC's certificate, made on first use. A new one unpairs every phone. */
export async function loadIdentity(): Promise<RemoteIdentity> {
	const dir = remoteDir();
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	await fs.chmod(dir, 0o700);
	const [certFile, keyFile] = [path.join(dir, "cert.pem"), path.join(dir, "key.pem")];
	if (!(await fs.exists(certFile))) await createCertificate(certFile, keyFile);
	const [cert, key] = await Promise.all([fs.readFile(certFile, "utf8"), fs.readFile(keyFile, "utf8")]);
	const der = new Uint8Array(new X509Certificate(cert).raw);
	return { cert, key, fingerprint: (await sha256(der)).toString("base64url") };
}

/** The certificate lands last, so its presence means the pair is complete. */
async function createCertificate(certFile: string, keyFile: string): Promise<void> {
	const fresh = `${certFile}.new`;
	// Also for the LibreSSL of macOS: it knows only `-nodes`, and unless told to name the curve it writes out its
	// parameters, which TLS here refuses to load.
	const curve = ["-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve"];
	const args = ["req", "-x509", "-newkey", "ec", ...curve, "-nodes", "-sha256"];
	const subject = ["-days", String(CERTIFICATE_DAYS), "-subj", "/CN=omp-remote", "-keyout", keyFile, "-out", fresh];
	await fs.writeFile(keyFile, "", { mode: 0o600 });
	const child = Bun.spawn(["openssl", ...args, ...subject], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (exitCode !== 0) throw new Error(`openssl could not create the certificate: ${stderr.trim()}`);
	await fs.rename(fresh, certFile);
}

export interface RemoteDevice {
	id: string;
	name: string;
	/** Uncompressed P-256 point, base64url. */
	key: string;
	addedAt: number;
	lastSeenAt?: number;
}

/** The phones allowed in. The file is the only list: removing a row removes the phone. */
export class DeviceStore {
	readonly #file = path.join(remoteDir(), "devices.json");
	/** Updates run one at a time: a stale copy written back would let a removed phone in again. */
	#updates: Promise<unknown> = Promise.resolve();

	async list(): Promise<RemoteDevice[]> {
		try {
			return JSON.parse(await fs.readFile(this.#file, "utf8"));
		} catch (error) {
			if (isEnoent(error)) return [];
			throw new Error(`Cannot read the paired devices: ${toError(error).message}`);
		}
	}

	#update(change: (devices: RemoteDevice[]) => RemoteDevice[]): Promise<void> {
		const update = this.#updates.then(async () => {
			const fresh = `${this.#file}.new`;
			await fs.writeFile(fresh, `${JSON.stringify(change(await this.list()), null, "\t")}\n`, { mode: 0o600 });
			await fs.rename(fresh, this.#file);
		});
		this.#updates = update.catch(() => {});
		return update;
	}

	async add(name: string, key: string): Promise<RemoteDevice> {
		const device: RemoteDevice = { id: crypto.randomUUID(), name, key, addedAt: Date.now() };
		// Pairing a phone again replaces it.
		await this.#update(devices => [...devices.filter(known => known.key !== key), device]);
		return device;
	}

	async remove(id: string): Promise<boolean> {
		let removed = false;
		await this.#update(devices => {
			const rest = devices.filter(device => device.id !== id);
			removed = rest.length < devices.length;
			return rest;
		});
		return removed;
	}

	/** Note a connection; false when the phone has been removed. */
	async seen(id: string): Promise<boolean> {
		let known = false;
		await this.#update(devices =>
			devices.map(device => {
				if (device.id !== id) return device;
				known = true;
				return { ...device, lastSeenAt: Date.now() };
			}),
		);
		return known;
	}
}

const utf8 = new TextEncoder();

async function importDeviceKey(key: string): Promise<CryptoKey> {
	const point = Buffer.from(key, "base64url");
	return crypto.subtle.importKey("raw", point, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

/** Whether `key` is a P-256 public key this PC could verify. */
export async function isDeviceKey(key: string): Promise<boolean> {
	return importDeviceKey(key).then(
		() => true,
		() => false,
	);
}

/** What a phone signs to connect: this connection's nonce, for this PC only. */
export function connectPayload(fingerprint: string, nonce: string): Uint8Array<ArrayBuffer> {
	return utf8.encode(`omp-remote-connect-v1\n${fingerprint}\n${nonce}`);
}

export async function verifyConnect(
	device: RemoteDevice,
	signature: string,
	fingerprint: string,
	nonce: string,
): Promise<boolean> {
	return crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		await importDeviceKey(device.key),
		Buffer.from(signature, "base64url"),
		connectPayload(fingerprint, nonce),
	);
}

function pairPayload(fingerprint: string, nonce: string, key: string): Uint8Array<ArrayBuffer> {
	return utf8.encode(`omp-remote-pair-v1\n${fingerprint}\n${nonce}\n${key}`);
}

/** Proves that a phone read the QR code: an HMAC of its key under the code's secret. */
export async function pairProof(secret: Uint8Array<ArrayBuffer>, fingerprint: string, nonce: string, key: string) {
	const hmac = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return Buffer.from(await crypto.subtle.sign("HMAC", hmac, pairPayload(fingerprint, nonce, key)));
}

/** Six digits both screens show, so the person sees that the PC is about to add this phone and no other. */
export async function pairCode(fingerprint: string, nonce: string, key: string): Promise<string> {
	const digest = await sha256(pairPayload(fingerprint, nonce, key));
	return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

export function pcName(): string {
	return os.hostname().replace(/\.local$/, "");
}
