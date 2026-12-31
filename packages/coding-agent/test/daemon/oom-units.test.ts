/**
 * A service that runs away ends alone: the daemon runs in a scope delegated to it, and each process it runs for a
 * unit in a group of its own there, so what the memory killers end is that service, never the daemon and every other
 * one. Its unit says why it ended. The kernel's way: the service takes more than its group may hold. systemd-oomd's
 * way: what oomd does to the group it chose, its count on the group and every process of it killed.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type DaemonConn, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

const userManager =
	process.platform === "linux" && Bun.spawnSync(["systemctl", "--user", "show", "--property=Version"]).exitCode === 0;
const python = Bun.spawnSync(["python3", "--version"]).exitCode === 0;
/** Waits a second, then writes and touches 64 MiB at a time, up to 2 GiB: more than its group may hold. */
const EAT = `python3 -c "import time; time.sleep(1)"; python3 -c "b = [b'x' * (64 << 20) for _ in range(32)]"`;
/** The group's memory limit, set while the service waits. */
const GROUP_MAX = 1 << 30;

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
});

/** The cgroup directory of the group the unit `key`'s process runs in, once it runs in one. */
async function groupOf(conn: DaemonConn, key: string): Promise<string> {
	const pid = await until(async () => (await conn.describe(key)).pids[0], `${key}'s pid`);
	return until(() => {
		const membership = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().replace(/^0::/, "");
		return /\/omp-daemon-\d+\.scope\/(unit|pty)-\d+$/.test(membership) ? `/sys/fs/cgroup${membership}` : undefined;
	}, `${key}'s group`);
}

/** The unit `key` once it ended. */
function ended(conn: DaemonConn, key: string) {
	return until(async () => {
		const unit = await conn.describe(key);
		return unit.state === "failed" || unit.state === "exited" ? unit : undefined;
	}, `${key} to end`);
}

function setxattr(dir: string, name: string): void {
	const code = `import os; os.setxattr(${JSON.stringify(dir)}, "${name}", b"1")`;
	expect(Bun.spawnSync(["python3", "-c", code]).exitCode).toBe(0);
}

describe.skipIf(!userManager || !python)("a service the memory killers end", () => {
	it.each([false, true])(
		"ends alone when the kernel ends it (pty: %p), and its unit says why",
		async pty => {
			const started = await TestDaemon.start();
			daemon = started.daemon;
			const { conn, daemon: d } = started;
			await conn.openProc("bystander", shProc("exec sleep 60", d.root));
			await conn.openProc("eater", shProc(EAT, d.root, { pty }));
			const group = await groupOf(conn, "eater");
			expect(path.basename(group)).toMatch(pty ? /^pty-\d+$/ : /^unit-\d+$/);
			// Nor swap: the daemon's scope bounds neither.
			fs.writeFileSync(`${group}/memory.max`, String(GROUP_MAX));
			fs.writeFileSync(`${group}/memory.swap.max`, "0");

			const unit = await ended(conn, "eater");
			expect(unit.exitReason).toBe(
				"the system ended this service for the memory it used: the kernel's OOM killer ended every process of its group",
			);
			expect(unit.state).toBe("failed");
			// The daemon and the other service go on, each in its own group.
			expect(d.running).toBe(true);
			expect((await conn.describe("bystander")).state).toBe("running");
			expect(path.basename(await groupOf(conn, "bystander"))).toMatch(/^unit-\d+$/);
		},
		60_000,
	);

	it("serves once its placement gave up on a bus that never answers, its units where it runs", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-silent-bus-"));
		const socket = path.join(dir, "bus");
		const silent = Bun.listen({ unix: socket, socket: { data() {} } });
		try {
			const started = await TestDaemon.start({ env: { DBUS_SESSION_BUS_ADDRESS: `unix:path=${socket}` } });
			daemon = started.daemon;
			const { conn, daemon: d } = started;
			await conn.openProc("plain", shProc("exec sleep 60", d.root));
			const pid = await until(async () => (await conn.describe("plain")).pids[0], "plain's pid");
			const cgroupOf = (of: number) => fs.readFileSync(`/proc/${of}/cgroup`, "utf8").trim();
			expect(cgroupOf(pid)).toBe(cgroupOf(d.pid));
		} finally {
			silent.stop(true);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);

	it("ends alone when systemd-oomd ends its group, and its unit says why", async () => {
		const started = await TestDaemon.start();
		daemon = started.daemon;
		const { conn, daemon: d } = started;
		await conn.openProc("bystander", shProc("exec sleep 60", d.root));
		await conn.openProc("chosen", shProc("exec sleep 60", d.root));
		// What oomd does to the group it chose (oomd-util.c, oomd_cgroup_kill): counts it, kills every process of it.
		// Its count of what it killed comes after, and may find the group gone: the daemon lets go of it at the exit.
		const group = await groupOf(conn, "chosen");
		setxattr(group, "user.oomd_ooms");
		fs.writeFileSync(`${group}/cgroup.kill`, "1");

		const unit = await ended(conn, "chosen");
		expect(unit.exitReason).toBe(
			"the system ended this service for the memory it used: systemd-oomd killed every process of its group",
		);
		expect(d.running).toBe(true);
		expect((await conn.describe("bystander")).state).toBe("running");
	}, 60_000);
});
