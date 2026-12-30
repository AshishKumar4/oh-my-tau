/**
 * Updates in the background: at the start of a session, and in the phone service once a day, a detached
 * `omoi update --background` looks at the signed manifest when the last look is a day old. What it did, the next
 * session says in one line. It also copies a Mac app that was open during an update into place once it is closed.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, logger, postmortem } from "@oh-my-pi/pi-utils";
import { Settings } from "../config/settings";
import { currentVersion, macAppPending, placeMacApp, type ReleaseInstall, releaseInstall } from "./install";
import { RELEASE_KEY } from "./release";
import { cfgUpdateAuto } from "./settings";
import { OfflineError, releasesUrl, update } from "./updater";

const DAY_MS = 24 * 60 * 60 * 1000;

function stateDir(home: string): string {
	return path.join(home, "update");
}

/** Whether the last look at the releases is a day old, or there was none. */
export function checkDue(home: string, now = Date.now()): boolean {
	try {
		return now - fs.statSync(path.join(stateDir(home), "checked")).mtimeMs >= DAY_MS;
	} catch (error) {
		if (isEnoent(error)) return true;
		throw error;
	}
}

/** The line the next session shows, once. */
function leaveNotice(home: string, line: string): void {
	fs.mkdirSync(stateDir(home), { recursive: true });
	fs.writeFileSync(path.join(stateDir(home), "notice"), `${line}\n`);
}

/** The line an update left for this session, taken so that no other session shows it again. */
export function takeNotice(home: string): string | undefined {
	const file = path.join(stateDir(home), "notice");
	const taken = `${file}.${process.pid}`;
	try {
		fs.renameSync(file, taken);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const line = fs.readFileSync(taken, "utf8").trim();
	fs.rmSync(taken, { force: true });
	return line || undefined;
}

/** Hold the update lock of `home`; undefined while another live process holds it. */
function lock(home: string): (() => void) | undefined {
	fs.mkdirSync(stateDir(home), { recursive: true });
	const file = path.join(stateDir(home), "lock");
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			fs.writeFileSync(file, String(process.pid), { flag: "wx" });
			return () => fs.rmSync(file, { force: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const holder = Number(fs.readFileSync(file, "utf8"));
		try {
			process.kill(holder, 0);
			return undefined;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") return undefined;
			fs.rmSync(file, { force: true });
		}
	}
	return undefined;
}

/**
 * Start `omoi update --background` on its own when it has something to do: a look that `auto` allows and is due, or
 * a Mac app to copy into place. Never waits for it.
 */
export function startBackgroundUpdate(install: ReleaseInstall, auto: boolean): void {
	if (!(auto && checkDue(install.home)) && !macAppPending(install.home)) return;
	const child = spawn(process.execPath, ["update", "--background"], { detached: true, stdio: "ignore" });
	child.unref();
}

/**
 * At the start of an interactive session: the line an update left, and a background look when one is due and
 * `auto` allows it. Nothing for a build from source or one the installer did not install.
 */
export function startupUpdate(auto: boolean): string | undefined {
	const install = releaseInstall();
	if (!install) return undefined;
	startBackgroundUpdate(install, auto);
	return takeNotice(install.home);
}

/**
 * The body of `omoi update --background`: a Mac app put in place if it is closed now, then, when `update.auto` allows
 * it and a day has passed, one look and one install at most, and one line left for the next session.
 */
export async function runBackgroundUpdate(install: ReleaseInstall): Promise<void> {
	const unlock = lock(install.home);
	if (!unlock) return;
	try {
		await placeMacApp(install.home);
		if (!cfgUpdateAuto.get(await Settings.loadReadOnly()) || !checkDue(install.home)) return;
		const updated = await update({
			install,
			key: RELEASE_KEY,
			releases: releasesUrl(),
			platform: process.platform,
			arch: process.arch,
		});
		// A day until the next look; without the network, the next start looks again.
		fs.writeFileSync(path.join(stateDir(install.home), "checked"), `${new Date().toISOString()}\n`);
		if (updated) {
			await placeMacApp(install.home);
			leaveNotice(
				install.home,
				`Omoi ${updated.to} now (it was ${updated.from}). \`omoi update --rollback\` goes back.`,
			);
		}
	} catch (error) {
		// No network is no news.
		if (error instanceof OfflineError) return;
		fs.writeFileSync(path.join(stateDir(install.home), "checked"), `${new Date().toISOString()}\n`);
		const stays = currentVersion(install.home) ?? install.version;
		leaveNotice(install.home, `Omoi was not updated, ${stays} stays: ${(error as Error).message}`);
	} finally {
		unlock();
	}
}

const SERVICE_TICK_MS = 10 * 60_000;
/** A failure to systemd (`Restart=on-failure`), which starts the service again through the link an update moved. */
const CHANGEOVER_EXIT = 75;

/** Whether systemd started this process from `unitFile`, and starts it again as the current version. */
async function restartStartsCurrent(unitFile: string, home: string): Promise<boolean> {
	let unit: string;
	try {
		unit = fs.readFileSync(unitFile, "utf8");
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
	const program = /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(unit)?.[1]?.replace(/\\(.)/g, "$1");
	if (!program || !fs.existsSync(program)) return false;
	if (fs.realpathSync(program) !== fs.realpathSync(path.join(home, "current", "omoi"))) return false;
	const show = Bun.spawn(["systemctl", "--user", "show", "--property=MainPID", "--value", path.basename(unitFile)], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const mainPid = (await new Response(show.stdout).text()).trim();
	await show.exited;
	return mainPid === String(process.pid);
}

/**
 * For the phone service, a long-running process: every ten minutes, the day's look at a newer release, and the
 * changeover to one installed meanwhile when `idle` says no phone is connected and systemd starts the service
 * again as the new version. Returns what stops it.
 */
export function serviceUpdates(idle: () => boolean, unitFile: string): () => void {
	const install = releaseInstall();
	if (!install) return () => {};
	const tick = async (): Promise<void> => {
		startBackgroundUpdate(install, cfgUpdateAuto.get(await Settings.loadReadOnly()));
		if (currentVersion(install.home) === install.version || !idle()) return;
		if (!(await restartStartsCurrent(unitFile, install.home))) return;
		logger.info("omp remote: changing over to the installed update", { from: install.version });
		await postmortem.cleanup();
		postmortem.exitProcess(CHANGEOVER_EXIT);
	};
	const timer = setInterval(() => {
		tick().catch(error => logger.warn("omp remote: update", { error: String(error) }));
	}, SERVICE_TICK_MS);
	timer.unref();
	return () => clearInterval(timer);
}
