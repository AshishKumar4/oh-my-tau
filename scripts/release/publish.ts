#!/usr/bin/env bun
/**
 * Publish a drafted Omoi release from the owner's computer, the one place its signing keys are.
 *
 *   bun scripts/release/publish.ts v0.1.0 [--keys <dir>] [--dry-run]
 *   bun scripts/release/publish.ts --new-keys [--keys <dir>]
 *
 * The keys are two files in <dir> (default ~/.config/omoi-release), each readable by the owner alone:
 *   release-key   the Ed25519 key manifests are signed with (OpenSSH format; `ssh-keygen` asks for its passphrase)
 *   sparkle-key   the Ed25519 key the Mac app's updates are signed with, as Sparkle keeps one (base64 of its seed)
 * `--new-keys` makes both and prints their public halves: the release key's goes into scripts/install.sh
 * (RELEASE_KEY), the Sparkle key's into the Mac app's Info.plist (SUPublicEDKey).
 *
 * Publishing a draft, which the release workflow made on GitHub's runners:
 *   1. downloads its files, checks that each one was built by this repository's release workflow at the tag (build
 *      attestation, on GitHub's own runners) and matches SHA256SUMS;
 *   2. writes manifest.txt, every file with its size, checksum and address, signs it with the release key, and checks
 *      the signature against the key scripts/install.sh carries;
 *   3. signs the Mac app's zip with the Sparkle key and writes appcast.xml;
 *   4. uploads those three to the draft and publishes it. From then on omoi.sh/install installs it, and every
 *      installed release updates to it within a day.
 * `--dry-run` does all but the upload and the publishing, and leaves the files in the folder it names.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const REPO = "AshishKumar4/omoi";
const repoRoot = path.join(import.meta.dir, "..", "..");
const MAC_APP = "omoi-app-darwin.zip";

function fail(message: string): never {
	process.stderr.write(`error: ${message}\n`);
	process.exit(1);
}

function option(name: string): string | undefined {
	const at = process.argv.indexOf(name);
	return at < 0 ? undefined : process.argv[at + 1];
}

const keysDir = option("--keys") ?? path.join(os.homedir(), ".config", "omoi-release");
const releaseKeyFile = path.join(keysDir, "release-key");
const sparkleKeyFile = path.join(keysDir, "sparkle-key");

/** The Ed25519 private key whose 32-byte seed `seed` is. */
function ed25519FromSeed(seed: Buffer): crypto.KeyObject {
	if (seed.length !== 32) fail(`${sparkleKeyFile} does not hold a 32-byte Ed25519 seed`);
	// PKCS#8 for Ed25519 is a fixed prefix and the seed (RFC 8410).
	const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
	return crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

function sparklePublicKey(privateKey: crypto.KeyObject): string {
	const jwk = crypto.createPublicKey(privateKey).export({ format: "jwk" });
	return Buffer.from(jwk.x as string, "base64url").toString("base64");
}

async function newKeys(): Promise<void> {
	fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
	if (fs.existsSync(releaseKeyFile) || fs.existsSync(sparkleKeyFile)) {
		fail(`${keysDir} has keys already; this never writes over one`);
	}
	await $`ssh-keygen -t ed25519 -C omoi-release -f ${releaseKeyFile}`;
	const seed = crypto.randomBytes(32);
	fs.writeFileSync(sparkleKeyFile, `${seed.toString("base64")}\n`, { mode: 0o600 });
	const releasePublic = fs.readFileSync(`${releaseKeyFile}.pub`, "utf8").split(" ").slice(0, 2).join(" ");
	process.stdout.write(`
The keys are in ${keysDir}. Keep a copy of that folder somewhere safe and offline: without these keys, no update
can be published to the computers that have Omoi installed.

scripts/install.sh:
  RELEASE_KEY='${releasePublic}'

The Mac app's Info.plist:
  SUPublicEDKey = ${sparklePublicKey(ed25519FromSeed(seed))}
`);
}

function sha256(file: string): string {
	return new Bun.CryptoHasher("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** The release key line scripts/install.sh carries, which the builds carry too. */
function installerKey(): string {
	const line = /^RELEASE_KEY='([^']*)'$/m.exec(fs.readFileSync(path.join(repoRoot, "scripts", "install.sh"), "utf8"));
	if (!line?.[1]) fail("scripts/install.sh carries no RELEASE_KEY; put the release key's public half there first");
	return line[1];
}

function appcast(version: string, url: string, size: number, signature: string): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Omoi</title>
    <link>https://omoi.sh/appcast.xml</link>
    <item>
      <title>Omoi ${version}</title>
      <pubDate>${new Date().toUTCString()}</pubDate>
      <sparkle:version>${version}</sparkle:version>
      <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
      <enclosure url="${url}" length="${size}" type="application/octet-stream" sparkle:edSignature="${signature}"/>
    </item>
  </channel>
</rss>
`;
}

async function publish(tag: string, dryRun: boolean): Promise<void> {
	if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) fail(`${tag} is not a tag like v0.1.0`);
	const version = tag.slice(1);
	const draft = (await $`gh release view ${tag} --repo ${REPO} --json isDraft,assets`.json()) as {
		isDraft: boolean;
		assets: { name: string }[];
	};
	if (!draft.isDraft) fail(`${tag} is published already`);
	const work = fs.mkdtempSync(path.join(os.tmpdir(), `omoi-publish-${version}-`));
	process.stdout.write(`Downloading ${tag} into ${work}\n`);
	await $`gh release download ${tag} --repo ${REPO} --dir ${work}`.quiet();

	const sums = new Map(
		fs
			.readFileSync(path.join(work, "SHA256SUMS"), "utf8")
			.trim()
			.split("\n")
			.map(line => {
				const [sum, name] = line.split(/\s+\*?/);
				return [name, sum] as const;
			}),
	);
	const files = draft.assets.map(asset => asset.name).filter(name => name !== "SHA256SUMS");
	if (files.some(name => /^(manifest\.txt|appcast\.xml)/.test(name))) fail(`${tag} has a manifest already`);
	for (const name of files) {
		if (sums.get(name) !== sha256(path.join(work, name))) fail(`${name} does not match SHA256SUMS`);
		// The signing certificate names the workflow and the ref it ran at: this repository's release workflow, at the tag.
		const identity = `https://github.com/${REPO}/.github/workflows/release.yml@refs/tags/${tag}`;
		await $`gh attestation verify ${path.join(work, name)} --repo ${REPO} --cert-identity ${identity} --deny-self-hosted-runners`.quiet();
		process.stdout.write(`  ${name}: built by ${REPO} at ${tag} on GitHub's runners, checksum matches\n`);
	}

	const base = `https://github.com/${REPO}/releases/download/${tag}`;
	const manifest = path.join(work, "manifest.txt");
	fs.writeFileSync(
		manifest,
		[
			"omoi-release 1",
			`version ${version}`,
			...files.map(name => `file ${name} ${fs.statSync(path.join(work, name)).size} ${sha256(path.join(work, name))} ${base}/${name}`),
			"",
		].join("\n"),
	);
	process.stdout.write(`Signing the manifest with ${releaseKeyFile}\n`);
	await $`ssh-keygen -q -Y sign -n omoi-release -f ${releaseKeyFile} ${manifest}`;
	const allowed = path.join(work, "allowed_signers");
	fs.writeFileSync(allowed, `omoi-release ${installerKey()}\n`);
	const verified = await $`ssh-keygen -Y verify -f ${allowed} -I omoi-release -n omoi-release -s ${manifest}.sig < ${manifest}`
		.quiet()
		.nothrow();
	if (verified.exitCode !== 0) fail("the release key is not the one scripts/install.sh carries");
	const uploads = [manifest, `${manifest}.sig`];

	if (files.includes(MAC_APP)) {
		const key = ed25519FromSeed(Buffer.from(fs.readFileSync(sparkleKeyFile, "utf8").trim(), "base64"));
		const zip = path.join(work, MAC_APP);
		const signature = crypto.sign(null, fs.readFileSync(zip), key).toString("base64");
		fs.writeFileSync(path.join(work, "appcast.xml"), appcast(version, `${base}/${MAC_APP}`, fs.statSync(zip).size, signature));
		uploads.push(path.join(work, "appcast.xml"));
		process.stdout.write(`Signed ${MAC_APP} for Sparkle (public key ${sparklePublicKey(key)})\n`);
	}

	if (dryRun) {
		process.stdout.write(`Dry run: nothing uploaded or published. The files are in ${work}\n`);
		return;
	}
	await $`gh release upload ${tag} --repo ${REPO} ${uploads}`;
	const prerelease = version.includes("-");
	await $`gh release edit ${tag} --repo ${REPO} --draft=false ${prerelease ? "--prerelease" : "--latest"}`;
	fs.rmSync(work, { recursive: true, force: true });
	process.stdout.write(
		`Published ${tag}${prerelease ? " as a prerelease, which nothing installs by itself" : ": omoi.sh/install installs it, and installed releases update to it"}.\n`,
	);
}

if (process.argv.includes("--new-keys")) {
	await newKeys();
} else {
	const tag = process.argv[2];
	if (!tag || tag.startsWith("--")) fail("usage: bun scripts/release/publish.ts v<version> [--keys <dir>] [--dry-run]");
	await publish(tag, process.argv.includes("--dry-run"));
}
