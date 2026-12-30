/**
 * Updates an Omoi release from the signed manifest: fetched beside the running version, checked, started once in
 * a home of its own, then made current. Nothing that runs is stopped or changed; the next start is the new one.
 * The request carries no identifier: a plain GET of two public files, and of the build for this computer.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	appDir,
	appInstalled,
	currentVersion,
	prune,
	type ReleaseInstall,
	skippedVersion,
	switchTo,
	versionOlder,
} from "./install";
import {
	appFileName,
	omoiFileName,
	parseManifest,
	type ReleaseFile,
	type ReleaseManifest,
	SIGNATURE_NAMESPACE,
} from "./manifest";
import { assertSshSignature } from "./sshsig";

/** Where the newest release's manifest is read: `OMOI_RELEASES` (a test's folder) or omoi.sh. */
export function releasesUrl(): string {
	return (process.env.OMOI_RELEASES ?? "").trim().replace(/\/+$/, "") || "https://omoi.sh";
}

const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const START_TIMEOUT_MS = 5 * 60_000;

export interface UpdaterOptions {
	install: ReleaseInstall;
	/** The public key the manifest must be signed with (`ssh-ed25519 AAAA…`). */
	key: string;
	/** Where `manifest.txt` and `manifest.txt.sig` are. */
	releases: string;
	platform: NodeJS.Platform;
	arch: string;
	/** One line of what happens, for `omoi update` to show; the background run passes none. */
	say?: (line: string) => void;
}

/** A failure to reach the releases: the background update says nothing of it and tries again later. */
export class OfflineError extends Error {}

/** A release that cannot be trusted or does not work here: the next session says so once. */
export class RefusedUpdateError extends Error {}

function unreachable(url: string, error: unknown): OfflineError {
	return new OfflineError(`could not fetch ${url}: ${error instanceof Error ? error.message : String(error)}`);
}

/** The response's body, read as it arrives; a failure to reach or to read it is an {@link OfflineError}. */
async function* get(url: string, timeoutMs: number): AsyncGenerator<Uint8Array> {
	const reader = await fetch(url, {
		headers: { "User-Agent": "omoi", Accept: "*/*" },
		redirect: "follow",
		signal: AbortSignal.timeout(timeoutMs),
	})
		.then(response => {
			if (!response.ok) throw new Error(`it answered ${response.status}`);
			if (!response.body) throw new Error("it sent nothing");
			return response.body.getReader();
		})
		.catch(error => {
			throw unreachable(url, error);
		});
	try {
		while (true) {
			const chunk = await reader.read().catch(error => {
				throw unreachable(url, error);
			});
			if (chunk.done) return;
			yield chunk.value;
		}
	} finally {
		reader.releaseLock();
	}
}

async function getText(url: string): Promise<string> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of get(url, MANIFEST_TIMEOUT_MS)) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

/** The newest release's manifest, after its signature is checked. */
export async function fetchManifest(options: Pick<UpdaterOptions, "key" | "releases">): Promise<ReleaseManifest> {
	if (!options.key) throw new RefusedUpdateError("this build carries no release key, so it cannot check a release");
	const [text, signature] = await Promise.all([
		getText(`${options.releases}/manifest.txt`),
		getText(`${options.releases}/manifest.txt.sig`),
	]);
	try {
		assertSshSignature(Buffer.from(text), signature, options.key, SIGNATURE_NAMESPACE);
		return parseManifest(text);
	} catch (error) {
		throw new RefusedUpdateError(`the release manifest was refused: ${(error as Error).message}`);
	}
}

/**
 * The version to install from `manifest`, if any: newer than the one that starts now, and newer than one a
 * rollback held back.
 */
export function wantedVersion(install: ReleaseInstall, manifest: ReleaseManifest): string | undefined {
	const floor = [currentVersion(install.home) ?? install.version, skippedVersion(install.home)]
		.filter((version): version is string => version !== undefined)
		.reduce((a, b) => (versionOlder(a, b) ? b : a));
	return versionOlder(floor, manifest.version) ? manifest.version : undefined;
}

/** Download `file` to `destination`, refusing anything but its signed size and checksum. */
async function download(file: ReleaseFile, destination: string, releases: string): Promise<void> {
	if (!file.url.startsWith("https://") && !(releases.startsWith("file://") && file.url.startsWith("file://"))) {
		throw new RefusedUpdateError(`${file.name} is not on https`);
	}
	const hash = new Bun.CryptoHasher("sha256");
	let size = 0;
	const fd = fs.openSync(destination, "w");
	try {
		for await (const chunk of get(file.url, DOWNLOAD_TIMEOUT_MS)) {
			size += chunk.length;
			if (size > file.size) throw new RefusedUpdateError(`${file.name} is larger than its signed size`);
			hash.update(chunk);
			fs.writeSync(fd, chunk);
		}
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	if (size !== file.size) throw new OfflineError(`${file.name} arrived with ${size} of ${file.size} bytes`);
	if (hash.digest("hex") !== file.sha256) {
		throw new RefusedUpdateError(`${file.name} does not match the checksum its signed manifest names`);
	}
}

async function run(command: string[], options: { env?: Record<string, string>; timeoutMs: number }): Promise<string> {
	const child = Bun.spawn(command, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: options.env,
		timeout: options.timeoutMs,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) {
		const said = `${stdout}${stderr}`.trim().split("\n").slice(-5).join("\n");
		throw new Error(`${command.slice(0, 2).join(" ")} ended with ${exitCode}${said ? `: ${said}` : ""}`);
	}
	return stdout;
}

/**
 * Start a new version once, as on a new machine: an empty home and a tmux of its own, none of this process's
 * settings, so nothing the user runs is reached.
 */
async function startCheck(binary: string, version: string, scratch: string): Promise<void> {
	const home = path.join(scratch, "home");
	fs.mkdirSync(home, { recursive: true });
	const env = {
		PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		HOME: home,
		TMPDIR: scratch,
		TMUX_TMPDIR: scratch,
		TERM: "dumb",
	};
	try {
		const line = (await run([binary, "--version"], { env, timeoutMs: START_TIMEOUT_MS })).trim();
		if (!line.startsWith(`omoi ${version} `)) throw new Error(`it says it is "${line}"`);
		await run([binary, "--smoke-test"], { env, timeoutMs: START_TIMEOUT_MS });
	} catch (error) {
		throw new RefusedUpdateError(`Omoi ${version} did not start on this computer: ${(error as Error).message}`);
	}
}

/** Unpack `archive` into `folder`: a Mac app's zip with ditto, as macOS packs it; the rest are gzip tars. */
async function unpack(archive: string, folder: string): Promise<void> {
	const command = archive.endsWith(".zip")
		? ["ditto", "-x", "-k", archive, folder]
		: ["tar", "-xzf", archive, "-C", folder];
	await run(command, { timeoutMs: START_TIMEOUT_MS });
}

/**
 * Install `manifest`'s version beside the running one and make it current. The app comes along, into the same
 * folder, when the installer installed it; a release without it keeps the app of the version before.
 */
export async function installVersion(options: UpdaterOptions, manifest: ReleaseManifest): Promise<void> {
	const { home } = options.install;
	const { version } = manifest;
	const target = path.join(home, "versions", version);
	const appFolder = appDir(options.platform);
	const say = options.say ?? (() => {});
	const withOmoi = !fs.existsSync(path.join(target, "omoi"));
	const withApp = appInstalled(home, options.platform) && !fs.existsSync(path.join(target, appFolder));
	if (withOmoi || withApp) {
		const files: ReleaseFile[] = [];
		if (withOmoi) {
			const omoi = manifest.files.get(omoiFileName(options.platform, options.arch));
			if (!omoi)
				throw new RefusedUpdateError(`Omoi ${version} has no build for ${options.platform}-${options.arch}`);
			files.push(omoi);
		}
		const app = withApp ? manifest.files.get(appFileName(options.platform, options.arch)) : undefined;
		if (app) files.push(app);
		const stage = path.join(home, "versions", `.new-${version}-${process.pid}`);
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omoi-update-"));
		fs.rmSync(stage, { recursive: true, force: true });
		fs.mkdirSync(stage, { recursive: true });
		try {
			for (const file of files) {
				say(`Downloading ${file.name}`);
				const archive = path.join(scratch, file.name);
				await download(file, archive, options.releases);
				await unpack(archive, stage);
				fs.rmSync(archive);
			}
			const before = currentVersion(home);
			const previousApp = before && path.join(home, "versions", before, appFolder);
			if (withApp && !app && previousApp && fs.existsSync(previousApp)) {
				fs.cpSync(previousApp, path.join(stage, appFolder), { recursive: true, verbatimSymlinks: true });
			}
			if (withOmoi) {
				say(`Starting Omoi ${version} once to see that it works here`);
				await startCheck(path.join(stage, "omoi"), version, scratch);
				fs.renameSync(stage, target);
			} else if (fs.existsSync(path.join(stage, appFolder))) {
				fs.renameSync(path.join(stage, appFolder), path.join(target, appFolder));
			}
		} finally {
			fs.rmSync(stage, { recursive: true, force: true });
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	}
	switchTo(home, version);
}

/** Install the newest release if it is newer than what starts now. Returns the version installed, if any. */
export async function update(options: UpdaterOptions): Promise<{ from: string; to: string } | undefined> {
	const manifest = await fetchManifest(options);
	const to = wantedVersion(options.install, manifest);
	if (!to) return undefined;
	const from = currentVersion(options.install.home) ?? options.install.version;
	await installVersion(options, manifest);
	await prune(options.install.home);
	return { from, to };
}
