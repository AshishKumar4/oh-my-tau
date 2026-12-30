/**
 * An Omoi release where the installer (scripts/install.sh) put it:
 *
 *   <home>/versions/<version>/omoi   each release, with its app beside it when the installer installed one:
 *                                    versions/<version>/app (Linux) or versions/<version>/Omoi.app (Mac)
 *   <home>/current -> versions/<v>   the one that starts; the commands on PATH point through it
 *   <home>/installed                 what the installer put on this computer, one `<kind> <path>` per line
 *   <home>/skip                      a version rolled back from, never installed again by itself
 *   <home>/mac-app                   the version whose Omoi.app was last copied into ~/Applications
 *   <home>/update/                   the updater's own state
 *
 * A version changes over by renaming a new `current` link over the old one, so nothing that runs is touched; the
 * versions before stay until nothing runs them. The Linux app's entry starts current/app, so it changes over with
 * omoi. A Mac app has to be in ~/Applications itself: the current version's is copied there while it is closed. The
 * installer does the same in shell, for when omoi cannot start.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { isReleaseVersion } from "./manifest";
import { OMOI_RELEASE } from "./release";

/** A release the installer installed, and the version this process is. */
export interface ReleaseInstall {
	home: string;
	version: string;
}

/**
 * The install this program is part of: a release build, at `<home>/versions/<its version>/omoi`, with the
 * installer's receipt beside it. Undefined for anything else, a build from source above all, which nothing here
 * ever changes.
 */
export function releaseInstall(execPath = process.execPath, release = OMOI_RELEASE): ReleaseInstall | undefined {
	if (!release) return undefined;
	let real: string;
	try {
		real = fs.realpathSync(execPath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const versionDir = path.dirname(real);
	const versions = path.dirname(versionDir);
	const home = path.dirname(versions);
	if (
		path.basename(real) !== "omoi" ||
		path.basename(versionDir) !== release ||
		path.basename(versions) !== "versions"
	) {
		return undefined;
	}
	if (!fs.existsSync(path.join(home, "installed"))) return undefined;
	return { home, version: release };
}

/** Whether `a` is an older version than `b`. */
export function versionOlder(a: string, b: string): boolean {
	return Bun.semver.order(a, b) < 0;
}

/** The version `current` points at: the one the next start runs. */
export function currentVersion(home: string): string | undefined {
	try {
		return path.basename(fs.readlinkSync(path.join(home, "current")));
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Every complete version in `home`, oldest first. */
export function installedVersions(home: string): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(path.join(home, "versions"));
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	return names
		.filter(name => isReleaseVersion(name) && fs.existsSync(path.join(home, "versions", name, "omoi")))
		.sort((a, b) => Bun.semver.order(a, b));
}

/** Point `current` at `version` in one rename: a program starting meanwhile finds one version or the other. */
export function switchTo(home: string, version: string): void {
	const next = path.join(home, `.current-${process.pid}`);
	fs.rmSync(next, { force: true });
	fs.symlinkSync(path.join("versions", version), next);
	fs.renameSync(next, path.join(home, "current"));
}

/** The version a rollback went back from: updates take only a newer one. */
export function skippedVersion(home: string): string | undefined {
	try {
		const version = fs.readFileSync(path.join(home, "skip"), "utf8").trim();
		return isReleaseVersion(version) ? version : undefined;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

function receipt(home: string): string[] {
	return fs.readFileSync(path.join(home, "installed"), "utf8").split("\n");
}

/** Whether the installer recorded `kind` (and `target`, when given) in its receipt. */
export function installed(home: string, kind: string, target?: string): boolean {
	return receipt(home).includes(target === undefined ? kind : `${kind} ${target}`);
}

/** The app's folder in a version's folder: the Mac app, or the Linux app's `app`. */
export function appDir(platform: NodeJS.Platform): string {
	return platform === "darwin" ? "Omoi.app" : "app";
}

/** Where the installer put the Mac app (`mac-app <path>` in its receipt): an app it did not install is not ours. */
export function installedMacApp(home: string): string | undefined {
	return receipt(home)
		.find(line => line.startsWith("mac-app /"))
		?.slice("mac-app ".length);
}

/** Whether the installer installed the app of `platform`, which updates come with. */
export function appInstalled(home: string, platform: NodeJS.Platform): boolean {
	if (platform === "darwin") return installedMacApp(home) !== undefined;
	return platform === "linux" && installed(home, "linux-app");
}

/**
 * Whether the Mac app in ~/Applications is not yet the current version's. Only while it is there: an app the user
 * took away is not put back.
 */
export function macAppPending(home: string): boolean {
	const target = installedMacApp(home);
	const version = currentVersion(home);
	if (!target || !version || !fs.existsSync(target)) return false;
	if (!fs.existsSync(path.join(home, "versions", version, appDir("darwin")))) return false;
	try {
		return fs.readFileSync(path.join(home, "mac-app"), "utf8").trim() !== version;
	} catch (error) {
		if (isEnoent(error)) return true;
		throw error;
	}
}

/**
 * Copy the current version's Omoi.app into the place the installer put the app, unless that app runs: it is never
 * changed under itself, and is placed at a later look instead. The copy is made beside it and renamed over it.
 * Returns "open" when the app runs and stays as it is.
 */
export async function placeMacApp(home: string): Promise<"open" | undefined> {
	if (!macAppPending(home)) return undefined;
	const target = installedMacApp(home) as string;
	const version = currentVersion(home) as string;
	const inside = `${fs.realpathSync(target)}${path.sep}`;
	if ([...(await runningPrograms())].some(program => program.startsWith(inside))) return "open";
	const copy = path.join(path.dirname(target), `.Omoi-${process.pid}.app`);
	const old = path.join(path.dirname(target), `.Omoi-old-${process.pid}.app`);
	fs.rmSync(copy, { recursive: true, force: true });
	fs.rmSync(old, { recursive: true, force: true });
	// ditto keeps what a bundle is made of (links, modes, the signature's resources), as the installer's copy does.
	const ditto = Bun.spawn(["ditto", path.join(home, "versions", version, appDir("darwin")), copy], {
		stdout: "ignore",
		stderr: "pipe",
	});
	const [said, code] = await Promise.all([new Response(ditto.stderr).text(), ditto.exited]);
	if (code !== 0) {
		fs.rmSync(copy, { recursive: true, force: true });
		throw new Error(`could not copy Omoi.app ${version} into ${path.dirname(target)}: ${said.trim()}`);
	}
	fs.renameSync(target, old);
	fs.renameSync(copy, target);
	fs.rmSync(old, { recursive: true, force: true });
	fs.writeFileSync(path.join(home, "mac-app"), `${version}\n`);
	return undefined;
}

/** Go back to the newest version before the current one, and hold the current one back. Needs no network. */
export function rollback(home: string): { from: string; to: string } {
	const from = currentVersion(home);
	if (!from) throw new Error(`no Omoi release is installed in ${home}`);
	const to = installedVersions(home)
		.filter(version => versionOlder(version, from))
		.at(-1);
	if (!to) throw new Error(`no version before ${from} is kept in ${home} to go back to`);
	switchTo(home, to);
	fs.writeFileSync(path.join(home, "skip"), `${from}\n`);
	return { from, to };
}

/**
 * Real paths of the programs that run now, from every process this user can see: on Linux from /proc, on macOS
 * from the text segments `lsof` lists.
 */
async function runningPrograms(): Promise<Set<string>> {
	const programs = new Set<string>();
	if (process.platform === "linux") {
		for (const pid of fs.readdirSync("/proc")) {
			if (!/^\d+$/.test(pid)) continue;
			try {
				programs.add(fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""));
			} catch (error) {
				// Another user's process, or one that ended meanwhile: neither runs one of this user's versions.
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EACCES" && code !== "ENOENT" && code !== "ESRCH") throw error;
			}
		}
		return programs;
	}
	const lsof = Bun.spawn(["lsof", "-n", "-w", "-F", "n", "-a", "-d", "txt", "-u", String(process.getuid?.())], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const listing = await new Response(lsof.stdout).text();
	await lsof.exited;
	for (const line of listing.split("\n")) if (line.startsWith("n/")) programs.add(line.slice(1));
	return programs;
}

/** Folders an installer or updater was filling when it was stopped: `versions/.new-<version>-<pid>`, its process gone. */
function removeAbandonedStages(home: string): void {
	const versions = path.join(home, "versions");
	for (const name of fs.existsSync(versions) ? fs.readdirSync(versions) : []) {
		const pid = /^\.new-.+-(\d+)$/.exec(name)?.[1];
		if (pid && !processAlive(Number(pid))) fs.rmSync(path.join(versions, name), { recursive: true, force: true });
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Remove the versions that are neither current, nor among the `keep` newest before it, nor run by any process.
 * Returns the removed versions.
 */
export async function prune(home: string, keep = 2): Promise<string[]> {
	removeAbandonedStages(home);
	const current = currentVersion(home);
	if (!current) return [];
	const before = installedVersions(home).filter(version => versionOlder(version, current));
	const kept = new Set([current, ...before.slice(-keep)]);
	const candidates = installedVersions(home).filter(version => !kept.has(version));
	if (candidates.length === 0) return [];
	const running = await runningPrograms();
	const versionsDir = fs.realpathSync(path.join(home, "versions"));
	const removed: string[] = [];
	for (const version of candidates) {
		const dir = path.join(versionsDir, version);
		if ([...running].some(program => program.startsWith(`${dir}${path.sep}`))) continue;
		fs.rmSync(dir, { recursive: true, force: true });
		removed.push(version);
	}
	return removed;
}
