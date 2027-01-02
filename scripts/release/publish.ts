#!/usr/bin/env bun
/**
 * Publish a drafted Omoi release from the owner's computer, the one place its signing keys are.
 *
 *   bun scripts/release/publish.ts v0.1.0 [--keys <dir>] [--dry-run] [--since <rev>] [--accept <sha>]...
 *   bun scripts/release/publish.ts --new-keys [--keys <dir>]
 *   bun scripts/release/publish.ts --check <range> [--keys <dir>] [--accept <sha>]...
 *
 * The key is one file in <dir> (default ~/.config/omoi-release), readable by the owner alone: release-key, the
 * Ed25519 key every release's manifest is signed with (OpenSSH format; `ssh-keygen` asks for its passphrase, if it has
 * one). The manifest names every file of the release with its checksum, the Mac and Linux apps too, so this one key
 * is all that installs and updates trust. `--new-keys` makes it and prints its public half, which goes into
 * scripts/install.sh (RELEASE_KEY).
 *
 * Beside them, `private-words`: what must never be public, one pattern a line (a regular expression, any case): the
 * owner's names, user and host names, private projects. It stays on this computer, since a list of them in the
 * repository would publish them. `--check <range>` searches the messages and the added lines of the range's own
 * commits (not upstream's) for those and for home folders, mail addresses and 100.64/10 addresses; run it before
 * any push. Publishing runs it on everything since the release before, and stops at a hit; `--accept <sha>` takes a
 * commit whose hits the owner has seen and lets stand. Upstream's commits are oh-my-pi's main, fetched, or
 * `--upstream <rev>` when a checkout has it already. The first release has no release before it: `--since <rev>` names
 * where what it publishes begins, the fork's main as it was public before.
 *
 * Publishing a draft, which the release workflow made on GitHub's runners:
 *   0. searches the commits since the release before for personal details, as `--check` does;
 *   1. downloads its files, checks that each one was built by this repository's release workflow at the tag (build
 *      attestation, on GitHub's own runners) and matches SHA256SUMS, and that no text in it, unpacked, names a private
 *      word: a build that does stops the release, before anything is signed;
 *   2. writes manifest.txt, every file with its size, checksum and address, signs it with the release key, and checks
 *      the signature against the key scripts/install.sh carries;
 *   3. uploads the manifest and its signature to the draft and publishes it. From then on omoi.sh/install installs it,
 *      and every installed release updates to it within a day.
 * `--dry-run` does all but the upload and the publishing, and leaves the files in the folder it names.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const REPO = "AshishKumar4/omoi";
const repoRoot = path.join(import.meta.dir, "..", "..");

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

async function newKeys(): Promise<void> {
	fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
	if (fs.existsSync(releaseKeyFile)) fail(`${releaseKeyFile} is there already; this never writes over a key`);
	await $`ssh-keygen -t ed25519 -C omoi-release -f ${releaseKeyFile}`;
	const releasePublic = fs.readFileSync(`${releaseKeyFile}.pub`, "utf8").split(" ").slice(0, 2).join(" ");
	process.stdout.write(`
The key is ${releaseKeyFile}. Keep a copy of it somewhere safe and offline: without it, no update can be published
to the computers that have Omoi installed.

scripts/install.sh:
  RELEASE_KEY='${releasePublic}'
`);
}

// ─── personal details ─────────────────────────────────────────────────────────

const UPSTREAM = "https://github.com/can1357/oh-my-pi.git";

/** Patterns for what is personal anywhere: home folders but the usual stand-ins (one letter names nobody), mail addresses, Tailscale's addresses. */
const GENERIC_PATTERNS = [
	// Absolute only: `../home/x` and `src/home/x` are folders of the repository.
	/(?<![\w.])\/home\/(?!me\b|runner\b|user\d?\b|linuxbrew\b|[a-z]\b)[a-z_][a-z0-9_.-]*/i,
	/(?<![\w.])\/Users\/(?!runner\b|me\b|user\b|Shared\b)[A-Za-z][A-Za-z0-9_.-]*/,
	// Mail addresses, but GitHub's noreply ones and the names RFC 2606 keeps for examples and tests.
	/[A-Za-z0-9._%+-]+@(?!(?:users\.)?noreply\.github\.com\b|example\.(?:com|org|net)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?!(?:test|example|invalid|localhost)\b)[A-Za-z]{2,}\b/,
	/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?!0\.0\/10\b)\d{1,3}\.\d{1,3}\b/,
];

function privateWords(): RegExp[] {
	const file = path.join(keysDir, "private-words");
	if (!fs.existsSync(file)) {
		fail(
			`${file} is missing: write there what must never be public, one pattern a line (names, hosts, private projects)`,
		);
	}
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.map(line => line.trim())
		.filter(line => line && !line.startsWith("#"))
		.map(line => new RegExp(line, "i"));
}

/** What the commits of `range` that upstream does not have say, in their messages and added lines, that is personal. */
async function personalDetails(range: string[], accepted: Set<string>): Promise<string[]> {
	const patterns = [...GENERIC_PATTERNS, ...privateWords()];
	let upstream = option("--upstream");
	if (!upstream) {
		await $`git fetch -q --no-tags ${UPSTREAM} main`.quiet();
		upstream = (await $`git rev-parse FETCH_HEAD`.text()).trim();
	}
	const commits = (await $`git rev-list ${range} ^${upstream}`.text()).split("\n").filter(Boolean);
	const hits: string[] = [];
	for (const commit of commits) {
		if ([...accepted].some(sha => commit.startsWith(sha))) continue;
		const message = await $`git log -1 --format=%B ${commit}`.text();
		const added = (await $`git show --format= --no-color ${commit}`.text())
			.split("\n")
			.filter(line => line.startsWith("+") && !line.startsWith("+++"));
		for (const [where, lines] of [
			["message", message.split("\n")],
			["added", added],
		] as const) {
			for (const line of lines) {
				if (patterns.some(pattern => pattern.test(line)))
					hits.push(`${commit.slice(0, 10)} ${where}: ${line.trim().slice(0, 160)}`);
			}
		}
	}
	return hits;
}

function accepted(): Set<string> {
	return new Set(process.argv.flatMap((arg, at) => (arg === "--accept" ? [process.argv[at + 1]] : [])));
}

async function assertNoPersonalDetails(range: string[]): Promise<void> {
	const hits = await personalDetails(range, accepted());
	if (hits.length > 0) {
		process.stderr.write(`${hits.join("\n")}\n`);
		fail(
			`${hits.length} line(s) of ${range.join(" ")} name what is personal; reword them, or --accept <sha> what the owner lets stand`,
		);
	}
	process.stdout.write(`No personal details in ${range.join(" ")}\n`);
}

/**
 * A run of printable characters this long is text in a build. Shorter ones are as often a chance in its machine code
 * or compressed parts, where a short private word turns up by itself: in the four omoi builds of one run, 65 such
 * chance hits of a three-letter word sat in runs of 3 to 8 characters, and each further printable byte is rarer; the
 * one real hit, a line of the embedded docs, was hundreds long.
 */
const SHORTEST_TEXT = 16;

/** The bytes of what an archive of the release holds, unpacked: the tar inside a .tar.gz, every file of a .zip. */
async function unpacked(file: string): Promise<Buffer> {
	if (file.endsWith(".tar.gz")) return Buffer.from(Bun.gunzipSync(fs.readFileSync(file)));
	if (file.endsWith(".zip")) return Buffer.from(await $`unzip -p ${file}`.quiet().arrayBuffer());
	return fs.readFileSync(file);
}

/** The pieces of text in `file`, unpacked, that name a private word, as the owner sees them. */
async function privateText(file: string): Promise<string[]> {
	const words = new RegExp(
		privateWords()
			.map(word => `(?:${word.source})`)
			.join("|"),
		"gi",
	);
	const text = (await unpacked(file)).toString("latin1");
	const printable = (at: number) => {
		const code = text.charCodeAt(at);
		return (code >= 0x20 && code < 0x7f) || code === 0x09;
	};
	const found: string[] = [];
	for (const hit of text.matchAll(words)) {
		let start = hit.index;
		let end = hit.index + hit[0].length;
		while (start > 0 && printable(start - 1)) start--;
		while (end < text.length && printable(end)) end++;
		if (end - start >= SHORTEST_TEXT)
			found.push(text.slice(Math.max(start, hit.index - 60), Math.min(end, hit.index + 60)));
	}
	return found;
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

async function publish(tag: string, dryRun: boolean): Promise<void> {
	if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) fail(`${tag} is not a tag like v0.1.0`);
	const version = tag.slice(1);
	const draft = (await $`gh release view ${tag} --repo ${REPO} --json isDraft,assets`.json()) as {
		isDraft: boolean;
		assets: { name: string }[];
	};
	if (!draft.isDraft) fail(`${tag} is published already`);
	// Everything since the release before (or the fork's whole history, for the first) is published with this one.
	const previous = (
		await $`gh release list --repo ${REPO} --exclude-drafts --limit 1 --json tagName --jq .[0].tagName`.text()
	).trim();
	await $`git fetch -q origin tag ${tag}`.quiet();
	const since = option("--since") ?? previous;
	await assertNoPersonalDetails(since ? [`${since}..${tag}`] : [tag]);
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
	if (files.some(name => name.startsWith("manifest.txt"))) fail(`${tag} has a manifest already`);
	for (const name of files) {
		if (sums.get(name) !== sha256(path.join(work, name))) fail(`${name} does not match SHA256SUMS`);
		// The signing certificate names the workflow and the ref it ran at: this repository's release workflow, at the tag.
		const identity = `https://github.com/${REPO}/.github/workflows/release.yml@refs/tags/${tag}`;
		await $`gh attestation verify ${path.join(work, name)} --repo ${REPO} --cert-identity ${identity} --deny-self-hosted-runners`.quiet();
		const named = await privateText(path.join(work, name));
		if (named.length > 0) {
			process.stderr.write(
				`${named
					.slice(0, 5)
					.map(text => `  ${text}`)
					.join("\n")}\n`,
			);
			fail(
				`${name} holds ${named.length} piece(s) of text that name what is private; nothing was signed or published`,
			);
		}
		process.stdout.write(
			`  ${name}: built by ${REPO} at ${tag} on GitHub's runners, checksum matches, names nothing private\n`,
		);
	}

	const base = `https://github.com/${REPO}/releases/download/${tag}`;
	const manifest = path.join(work, "manifest.txt");
	fs.writeFileSync(
		manifest,
		[
			"omoi-release 1",
			`version ${version}`,
			...files.map(
				name =>
					`file ${name} ${fs.statSync(path.join(work, name)).size} ${sha256(path.join(work, name))} ${base}/${name}`,
			),
			"",
		].join("\n"),
	);
	process.stdout.write(`Signing the manifest with ${releaseKeyFile}\n`);
	await $`ssh-keygen -q -Y sign -n omoi-release -f ${releaseKeyFile} ${manifest}`;
	const allowed = path.join(work, "allowed_signers");
	fs.writeFileSync(allowed, `omoi-release ${installerKey()}\n`);
	const verified =
		await $`ssh-keygen -Y verify -f ${allowed} -I omoi-release -n omoi-release -s ${manifest}.sig < ${manifest}`
			.quiet()
			.nothrow();
	if (verified.exitCode !== 0) fail("the release key is not the one scripts/install.sh carries");
	const uploads = [manifest, `${manifest}.sig`];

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
} else if (option("--check")) {
	await assertNoPersonalDetails([option("--check") as string]);
} else {
	const tag = process.argv[2];
	if (!tag || tag.startsWith("--"))
		fail("usage: bun scripts/release/publish.ts v<version> [--keys <dir>] [--dry-run]");
	await publish(tag, process.argv.includes("--dry-run"));
}
