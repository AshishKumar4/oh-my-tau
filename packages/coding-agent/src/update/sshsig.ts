/**
 * Checks an SSH signature, as `ssh-keygen -Y sign` makes it (OpenSSH's PROTOCOL.sshsig), from an Ed25519 key.
 * The installer checks the same file with `ssh-keygen -Y verify`; this is that check without OpenSSH.
 */
import * as crypto from "node:crypto";

const MAGIC = Buffer.from("SSHSIG");
const ARMOR = /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----\n?$/;

/** Reads the length-prefixed fields of SSH's wire format, refusing to read past the end. */
class WireReader {
	#at = 0;
	constructor(readonly bytes: Buffer) {}

	take(length: number): Buffer {
		if (this.#at + length > this.bytes.length) throw new Error("the signature is cut short");
		const out = this.bytes.subarray(this.#at, this.#at + length);
		this.#at += length;
		return out;
	}

	uint32(): number {
		return this.take(4).readUInt32BE(0);
	}

	string(): Buffer {
		return this.take(this.uint32());
	}

	text(): string {
		return this.string().toString("latin1");
	}

	get done(): boolean {
		return this.#at === this.bytes.length;
	}
}

function wireString(bytes: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}

/** The 32 bytes of an Ed25519 public key written as `ssh-ed25519 <base64> [comment]`. */
function ed25519Key(publicKey: string): Buffer {
	const [type, encoded] = publicKey.trim().split(/\s+/);
	if (type !== "ssh-ed25519" || !encoded) throw new Error("the release key is not an ssh-ed25519 key");
	const reader = new WireReader(Buffer.from(encoded, "base64"));
	if (reader.text() !== "ssh-ed25519") throw new Error("the release key is not an ssh-ed25519 key");
	const key = reader.string();
	if (key.length !== 32 || !reader.done) throw new Error("the release key is malformed");
	return key;
}

/**
 * Throws, saying why, unless `armored` is a signature of `message` by `publicKey` (`ssh-ed25519 AAAA…`) in
 * `namespace`.
 */
export function assertSshSignature(message: Uint8Array, armored: string, publicKey: string, namespace: string): void {
	const key = ed25519Key(publicKey);
	const body = ARMOR.exec(armored.replace(/\r\n/g, "\n"));
	if (!body) throw new Error("the signature is not an SSH signature");
	const reader = new WireReader(Buffer.from(body[1].replace(/\n/g, ""), "base64"));
	if (!reader.take(MAGIC.length).equals(MAGIC) || reader.uint32() !== 1) {
		throw new Error("the signature is not an SSH signature of version 1");
	}
	const signer = new WireReader(reader.string());
	if (signer.text() !== "ssh-ed25519" || !signer.string().equals(key) || !signer.done) {
		throw new Error("the signature is by another key");
	}
	if (reader.text() !== namespace) throw new Error(`the signature is not for ${namespace}`);
	const reserved = reader.string();
	const hash = reader.text();
	if (hash !== "sha512" && hash !== "sha256") throw new Error(`the signature hashes with ${hash}`);
	const signature = new WireReader(reader.string());
	if (!reader.done) throw new Error("the signature has bytes after its end");
	if (signature.text() !== "ssh-ed25519") throw new Error("the signature is not an Ed25519 signature");
	const bytes = signature.string();
	if (bytes.length !== 64 || !signature.done) throw new Error("the signature is malformed");

	const signed = Buffer.concat([
		MAGIC,
		wireString(Buffer.from(namespace)),
		wireString(reserved),
		wireString(Buffer.from(hash)),
		wireString(crypto.createHash(hash).update(message).digest()),
	]);
	const publicKeyObject = crypto.createPublicKey({
		key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") },
		format: "jwk",
	});
	if (!crypto.verify(null, signed, publicKeyObject, bytes)) throw new Error("the signature does not match");
}
