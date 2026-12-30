import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	currentVersion,
	macAppPending,
	placeMacApp,
	prune,
	releaseInstall,
	rollback,
	switchTo,
} from "@oh-my-pi/pi-coding-agent/update/install";
import { appFileName, omoiFileName, parseManifest } from "@oh-my-pi/pi-coding-agent/update/manifest";
import { OMOI_RELEASE, RELEASE_KEY } from "@oh-my-pi/pi-coding-agent/update/release";
import { assertSshSignature } from "@oh-my-pi/pi-coding-agent/update/sshsig";
import {
	fetchManifest,
	OfflineError,
	RefusedUpdateError,
	type UpdaterOptions,
	update,
	wantedVersion,
} from "@oh-my-pi/pi-coding-agent/update/updater";
import { TempDir } from "@oh-my-pi/pi-utils";

const FILE = omoiFileName(process.platform, process.arch);
const APP = appFileName(process.platform, process.arch);

let temp: TempDir;
let root: string;
let home: string;
let key: string;

function sh(command: string[]): void {
	const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`);
}

function sha256(file: string): string {
	return new Bun.CryptoHasher("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** A packed stand-in for omoi `version`: it names its version and passes its smoke test, unless `broken`. */
function pack(version: string, broken = false): string {
	const dir = fs.mkdtempSync(path.join(root, "pack-"));
	const script = broken
		? "#!/bin/sh\necho 'cannot start' >&2\nexit 3\n"
		: `#!/bin/sh\ncase "$1" in --version) echo "omoi ${version} (omp/19.4.5)" ;; *) echo "smoke-test: ok" ;; esac\n`;
	fs.writeFileSync(path.join(dir, "omoi"), script, { mode: 0o755 });
	const archive = path.join(dir, FILE);
	sh(["tar", "-C", dir, "-czf", archive, "omoi"]);
	return archive;
}

/** A release of `version` in `root/releases`, with this platform's app when `app` is given, signed by `signer`. */
function publish(version: string, archive: string, signer = path.join(root, "key"), app?: string): void {
	const dir = path.join(root, "releases");
	fs.mkdirSync(dir, { recursive: true });
	const lines = ["omoi-release 1", `version ${version}`];
	for (const [name, source] of [[FILE, archive], ...(app ? [[APP, app]] : [])]) {
		const file = path.join(dir, name);
		fs.copyFileSync(source, file);
		lines.push(`file ${name} ${fs.statSync(file).size} ${sha256(file)} file://${file}`);
	}
	const manifest = path.join(dir, "manifest.txt");
	fs.writeFileSync(manifest, `${lines.join("\n")}\n`);
	fs.rmSync(`${manifest}.sig`, { force: true });
	sh(["ssh-keygen", "-q", "-Y", "sign", "-n", "omoi-release", "-f", signer, manifest]);
}

/** Install `version` as the installer would: its folder, `current`, the receipt. */
function installAs(version: string): void {
	const dir = path.join(home, "versions", version);
	fs.mkdirSync(dir, { recursive: true });
	sh(["tar", "-xzf", pack(version), "-C", dir]);
	switchTo(home, version);
	fs.writeFileSync(path.join(home, "installed"), "link /somewhere/bin/omoi\n");
}

function options(version: string): UpdaterOptions {
	return {
		install: { home, version },
		key,
		releases: `file://${path.join(root, "releases")}`,
		platform: process.platform,
		arch: process.arch,
	};
}

beforeEach(async () => {
	temp = await TempDir.create("@omoi-update-");
	root = temp.path();
	home = path.join(root, "omoi");
	sh(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "omoi-release", "-f", path.join(root, "key")]);
	key = fs.readFileSync(path.join(root, "key.pub"), "utf8").trim();
});

afterEach(async () => {
	await temp.remove();
});

describe("SSH signatures", () => {
	it("takes what ssh-keygen -Y sign signed, and nothing else", () => {
		const message = path.join(root, "message");
		fs.writeFileSync(message, "omoi-release 1\nversion 0.1.0\n");
		sh(["ssh-keygen", "-q", "-Y", "sign", "-n", "omoi-release", "-f", path.join(root, "key"), message]);
		const signature = fs.readFileSync(`${message}.sig`, "utf8");
		assertSshSignature(fs.readFileSync(message), signature, key, "omoi-release");
		expect(() =>
			assertSshSignature(Buffer.from("omoi-release 1\nversion 9.9.9\n"), signature, key, "omoi-release"),
		).toThrow("does not match");
		expect(() => assertSshSignature(fs.readFileSync(message), signature, key, "file")).toThrow("not for file");
		sh(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", path.join(root, "other")]);
		const other = fs.readFileSync(path.join(root, "other.pub"), "utf8");
		expect(() => assertSshSignature(fs.readFileSync(message), signature, other, "omoi-release")).toThrow(
			"another key",
		);
	});
});

describe("manifest", () => {
	it("reads the version and files, and refuses another format", () => {
		const manifest = parseManifest(
			`omoi-release 1\nversion 0.2.0\nfile a.tar.gz 12 ${"0".repeat(64)} https://example.com/a.tar.gz\nlater kinds are ignored\n`,
		);
		expect(manifest.version).toBe("0.2.0");
		expect(manifest.files.get("a.tar.gz")?.size).toBe(12);
		expect(() => parseManifest("omoi-release 2\nversion 0.2.0\n")).toThrow("format");
		expect(() => parseManifest("omoi-release 1\nversion 2\n")).toThrow("no version");
		expect(() => parseManifest("omoi-release 1\nversion 0.2.0\nfile a 1 xyz https://e/a\n")).toThrow("not a file");
	});
});

describe("which program is an installed release", () => {
	it("is none for a build from source: no release version, whatever its path", () => {
		// Tests run from source, as the owner's own build does.
		expect(OMOI_RELEASE).toBeUndefined();
		expect(RELEASE_KEY).toBe("");
		installAs("0.1.0");
		expect(releaseInstall(path.join(home, "versions", "0.1.0", "omoi"))).toBeUndefined();
	});

	it("is a release only at its own version's place, with the installer's receipt", () => {
		installAs("0.1.0");
		const binary = path.join(home, "versions", "0.1.0", "omoi");
		expect(releaseInstall(binary, "0.1.0")).toEqual({ home: fs.realpathSync(home), version: "0.1.0" });
		expect(releaseInstall(path.join(home, "current", "omoi"), "0.1.0")?.version).toBe("0.1.0");
		expect(releaseInstall(binary, "0.2.0")).toBeUndefined();
		fs.rmSync(path.join(home, "installed"));
		expect(releaseInstall(binary, "0.1.0")).toBeUndefined();
	});
});

describe("update", () => {
	it("installs a newer release beside the running one and makes it current", async () => {
		installAs("0.1.0");
		publish("0.2.0", pack("0.2.0"));
		expect(await update(options("0.1.0"))).toEqual({ from: "0.1.0", to: "0.2.0" });
		expect(currentVersion(home)).toBe("0.2.0");
		expect(fs.existsSync(path.join(home, "versions", "0.1.0", "omoi"))).toBe(true);
		expect(fs.readdirSync(path.join(home, "versions")).sort()).toEqual(["0.1.0", "0.2.0"]);
		expect(await update(options("0.1.0"))).toBeUndefined();
	});

	it("refuses a manifest signed by another key, and changes nothing", async () => {
		installAs("0.1.0");
		sh(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", path.join(root, "other")]);
		publish("0.2.0", pack("0.2.0"), path.join(root, "other"));
		await expect(update(options("0.1.0"))).rejects.toBeInstanceOf(RefusedUpdateError);
		expect(currentVersion(home)).toBe("0.1.0");
		expect(fs.readdirSync(path.join(home, "versions"))).toEqual(["0.1.0"]);
	});

	it("refuses a download that is not the signed one, and leaves nothing", async () => {
		installAs("0.1.0");
		publish("0.2.0", pack("0.2.0"));
		const file = path.join(root, "releases", FILE);
		const bytes = fs.readFileSync(file);
		bytes[bytes.length - 1] ^= 1;
		fs.writeFileSync(file, bytes);
		await expect(update(options("0.1.0"))).rejects.toThrow("checksum");
		expect(currentVersion(home)).toBe("0.1.0");
		expect(fs.readdirSync(path.join(home, "versions"))).toEqual(["0.1.0"]);
	});

	it("refuses a version that does not start, and leaves nothing", async () => {
		installAs("0.1.0");
		publish("0.2.0", pack("0.2.0", true));
		await expect(update(options("0.1.0"))).rejects.toThrow("did not start on this computer");
		expect(currentVersion(home)).toBe("0.1.0");
		expect(fs.readdirSync(path.join(home, "versions"))).toEqual(["0.1.0"]);
	});

	it("says it is offline when the releases cannot be reached", async () => {
		installAs("0.1.0");
		await expect(fetchManifest({ key, releases: `file://${path.join(root, "nowhere")}` })).rejects.toBeInstanceOf(
			OfflineError,
		);
	});

	it("goes back without the network, and does not take the version it left again", async () => {
		installAs("0.1.0");
		publish("0.2.0", pack("0.2.0"));
		await update(options("0.1.0"));
		expect(rollback(home)).toEqual({ from: "0.2.0", to: "0.1.0" });
		expect(currentVersion(home)).toBe("0.1.0");
		const manifest = await fetchManifest(options("0.1.0"));
		expect(wantedVersion({ home, version: "0.1.0" }, manifest)).toBeUndefined();
		publish("0.2.1", pack("0.2.1"));
		expect(await update(options("0.1.0"))).toEqual({ from: "0.1.0", to: "0.2.1" });
		expect(() => rollback(path.join(root, "empty"))).toThrow("no Omoi release");
	});
});

describe.skipIf(process.platform !== "linux")("the Linux app", () => {
	/** A packed app whose program says `version`. */
	function packApp(version: string): string {
		const dir = fs.mkdtempSync(path.join(root, "app-"));
		fs.mkdirSync(path.join(dir, "app"));
		fs.writeFileSync(path.join(dir, "app", "omoi-desktop"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
		const archive = path.join(dir, APP);
		sh(["tar", "-C", dir, "-czf", archive, "app"]);
		return archive;
	}
	const appOf = (version: string) =>
		fs
			.readFileSync(path.join(home, "versions", version, "app", "omoi-desktop"), "utf8")
			.trim()
			.split("\n")[1];

	it("comes along into the new version when the installer installed it, or stays the one before", async () => {
		installAs("0.1.0");
		fs.appendFileSync(path.join(home, "installed"), "linux-app\n");
		publish("0.2.0", pack("0.2.0"), undefined, packApp("0.2.0"));
		const linux = { ...options("0.1.0"), platform: "linux" as const };
		await update(linux);
		expect(currentVersion(home)).toBe("0.2.0");
		expect(appOf("0.2.0")).toBe("echo 0.2.0");
		publish("0.3.0", pack("0.3.0"));
		await update(linux);
		expect(appOf("0.3.0")).toBe("echo 0.2.0");
	});

	it("stays out of an update when the installer did not install it", async () => {
		installAs("0.1.0");
		publish("0.2.0", pack("0.2.0"), undefined, packApp("0.2.0"));
		await update({ ...options("0.1.0"), platform: "linux" });
		expect(fs.existsSync(path.join(home, "versions", "0.2.0", "app"))).toBe(false);
	});
});

describe.skipIf(process.platform !== "darwin")("the Mac app", () => {
	/** A packed Omoi.app whose program is a copy of sleep, and which names `version`. */
	function packApp(version: string): string {
		const dir = fs.mkdtempSync(path.join(root, "app-"));
		fs.mkdirSync(path.join(dir, "Omoi.app", "Contents", "MacOS"), { recursive: true });
		fs.copyFileSync("/bin/sleep", path.join(dir, "Omoi.app", "Contents", "MacOS", "Omoi"));
		fs.writeFileSync(path.join(dir, "Omoi.app", "Contents", "version"), version);
		const archive = path.join(dir, APP);
		sh(["ditto", "-c", "-k", "--keepParent", path.join(dir, "Omoi.app"), archive]);
		return archive;
	}
	const applications = () => path.join(root, "Applications", "Omoi.app");
	const placed = () => fs.readFileSync(path.join(applications(), "Contents", "version"), "utf8");

	/** 0.1.0 installed with its app in place, as the installer leaves it. */
	function installWithApp(): void {
		installAs("0.1.0");
		sh(["ditto", "-x", "-k", packApp("0.1.0"), path.join(home, "versions", "0.1.0")]);
		sh(["ditto", path.join(home, "versions", "0.1.0", "Omoi.app"), applications()]);
		fs.writeFileSync(path.join(home, "mac-app"), "0.1.0\n");
		fs.appendFileSync(path.join(home, "installed"), `mac-app ${applications()}\n`);
	}

	it("comes with an update into the version's folder, and is put in place while it is closed", async () => {
		installWithApp();
		expect(macAppPending(home)).toBe(false);
		publish("0.2.0", pack("0.2.0"), undefined, packApp("0.2.0"));
		await update(options("0.1.0"));
		expect(fs.readFileSync(path.join(home, "versions", "0.2.0", "Omoi.app", "Contents", "version"), "utf8")).toBe(
			"0.2.0",
		);
		expect(macAppPending(home)).toBe(true);
		expect(await placeMacApp(home)).toBeUndefined();
		expect(placed()).toBe("0.2.0");
		expect(macAppPending(home)).toBe(false);
		expect(fs.readdirSync(path.dirname(applications()))).toEqual(["Omoi.app"]);
	});

	it("stays as it is while it runs, and is put in place once it has quit", async () => {
		installWithApp();
		publish("0.2.0", pack("0.2.0"), undefined, packApp("0.2.0"));
		await update(options("0.1.0"));
		const program = path.join(applications(), "Contents", "MacOS", "Omoi");
		const running = Bun.spawn([program, "30"]);
		// Until it runs the app's program, not the one that started it.
		while (
			!Bun.spawnSync(["ps", "-o", "comm=", "-p", String(running.pid)])
				.stdout.toString()
				.includes("Omoi")
		) {
			await Bun.sleep(20);
		}
		try {
			expect(await placeMacApp(home)).toBe("open");
			expect(placed()).toBe("0.1.0");
		} finally {
			running.kill();
		}
		await running.exited;
		expect(await placeMacApp(home)).toBeUndefined();
		expect(placed()).toBe("0.2.0");
	});

	it("goes back with a rollback, and is not put back when the user took it away", async () => {
		installWithApp();
		publish("0.2.0", pack("0.2.0"), undefined, packApp("0.2.0"));
		await update(options("0.1.0"));
		await placeMacApp(home);
		rollback(home);
		await placeMacApp(home);
		expect(placed()).toBe("0.1.0");
		fs.rmSync(applications(), { recursive: true });
		switchTo(home, "0.2.0");
		expect(macAppPending(home)).toBe(false);
		expect(await placeMacApp(home)).toBeUndefined();
		expect(fs.existsSync(applications())).toBe(false);
	});

	it("is none of the updater's when the installer did not put it there", async () => {
		installAs("0.1.0");
		fs.mkdirSync(path.join(applications(), "Contents"), { recursive: true });
		fs.writeFileSync(path.join(applications(), "Contents", "version"), "the user's own");
		publish("0.2.0", pack("0.2.0"), undefined, packApp("0.2.0"));
		await update(options("0.1.0"));
		expect(fs.existsSync(path.join(home, "versions", "0.2.0", "Omoi.app"))).toBe(false);
		expect(await placeMacApp(home)).toBeUndefined();
		expect(placed()).toBe("the user's own");
	});
});

describe("prune", () => {
	it("keeps the current version, the two before it, and any that runs", async () => {
		for (const version of ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0"]) installAs(version);
		switchTo(home, "0.5.0");
		// A program of 0.1.0 that runs (a copy of bash, waiting): 0.1.0 stays while it does.
		const running = path.join(home, "versions", "0.1.0", "omoi");
		fs.copyFileSync("/bin/bash", running);
		const child = Bun.spawn([running, "-c", "sleep 30; :"]);
		try {
			expect(await prune(home)).toEqual(["0.2.0"]);
		} finally {
			child.kill();
		}
		expect(fs.readdirSync(path.join(home, "versions")).sort()).toEqual(["0.1.0", "0.3.0", "0.4.0", "0.5.0"]);
		await child.exited;
		expect(await prune(home)).toEqual(["0.1.0"]);
	});
});
