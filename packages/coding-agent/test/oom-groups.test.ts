/**
 * A command that runs away ends alone: a real session runs its commands in groups of their own, in a scope with a
 * memory limit for all of them (`MemoryMax=3G`, no swap), so what the memory killers end is the command's group, and
 * the session answers its next prompt. The kernel's way: the command takes more than its group may hold. systemd-oomd's
 * way: what oomd does to the group it chose, its count of kills on the group and every process of it killed.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { until } from "./home/lab";

const SESSION = path.join(import.meta.dir, "fixtures", "oom-session.ts");
const userManager =
	process.platform === "linux" && Bun.spawnSync(["systemctl", "--user", "show", "--property=Version"]).exitCode === 0;
const python = Bun.spawnSync(["python3", "--version"]).exitCode === 0;
/** Scopes have an OOM policy from systemd 253 on; before, a scope keeps running after an OOM kill. */
const scopesHavePolicy =
	userManager &&
	Bun.spawnSync(["systemctl", "--user", "show", "init.scope", "--property=OOMPolicy", "--value"])
		.stdout.toString()
		.trim() !== "";
/** An external that prints its cgroup: `cat` is a builtin of the shell, run in the session's process. */
const PRINT_CGROUP = `python3 -c "print(open('/proc/self/cgroup').read())"`;
/** Writes and touches 64 MiB at a time, up to 2 GiB: more than its group may hold, never more than its scope. */
const EAT = `python3 -c "b = [b'x' * (64 << 20) for _ in range(32)]"`;
/** A command's group's limit in the kernel's test. */
const GROUP_MAX = 1 << 30;

interface Told {
	scope?: string;
	cgroup?: string;
	first?: string;
	tool?: string;
	answer?: string;
	warnings?: string[];
}

/** The session, in a scope delegated to it whose memory ends at 3 GiB, the way a test of this must run. */
class Session implements AsyncDisposable {
	readonly #child: Bun.Subprocess<"pipe", "pipe", "inherit">;
	readonly #lines: AsyncIterator<string>;

	/** `first`: a command the session runs at once, before its placement settled. */
	constructor(cwd: string, first?: string) {
		this.#child = Bun.spawn(
			[
				"systemd-run",
				"--user",
				"--scope",
				"--quiet",
				"--property=Delegate=yes",
				"--property=MemoryMax=3G",
				"--property=MemorySwapMax=0",
				// The scope's own choice, kept as made: stopping it on any OOM kill would end the session too.
				...(scopesHavePolicy ? ["--property=OOMPolicy=continue"] : []),
				"--",
				process.execPath,
				SESSION,
				...(first === undefined ? [] : [first]),
			],
			{ cwd, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
		);
		this.#lines = (async function* (stdout: ReadableStream<Uint8Array>) {
			const decoder = new TextDecoder();
			let buffered = "";
			for await (const chunk of stdout) {
				buffered += decoder.decode(chunk, { stream: true });
				const lines = buffered.split("\n");
				buffered = lines.pop()!;
				yield* lines;
			}
		})(this.#child.stdout);
	}

	async next(): Promise<Told> {
		const { value, done } = await this.#lines.next();
		if (done) throw new Error(`The session ended: ${this.#child.exitCode ?? this.#child.signalCode}`);
		return JSON.parse(value);
	}

	send(say: string): void {
		this.#child.stdin.write(`${JSON.stringify({ say })}\n`);
		this.#child.stdin.flush();
	}

	async say(say: string): Promise<Told> {
		this.send(say);
		return this.next();
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#child.exited;
	}
}

/** The groups of the session's commands, by name, in its scope `root`. */
function groups(root: string): string[] {
	return fs.readdirSync(root).filter(name => /^cmd-\d+$/.test(name));
}

/** The group a command running in the scope `root` has, once it started a process. */
function running(root: string): Promise<string> {
	return until(
		() => groups(root).find(name => fs.readFileSync(`${root}/${name}/cgroup.events`, "utf8").includes("populated 1")),
		"the command's group",
	);
}

describe.skipIf(!userManager || !python)("a command the memory killers end", () => {
	it("ends alone when the kernel ends it, and its session says why and answers on", async () => {
		await using home = await TempDir.create("@omp-oom-");
		// The first command, started at once, waits for the placement: it too gets a group of its own.
		await using session = new Session(home.path(), PRINT_CGROUP);
		const { scope, cgroup, first } = await session.next();
		expect(scope).toBe("groups");
		expect(cgroup).toEndWith("/omp");
		expect(first).toMatch(/\/cmd-\d+\n/);
		const root = `/sys/fs/cgroup${path.dirname(cgroup!)}`;

		// Its group gets a limit of its own while its first process waits, before the eater runs: the kernel's OOM kill
		// stays in the group. At a limit the session shares, the kernel, on an allocation of the session's while the
		// memory of the group it ended is still being freed, picks again, and the session: its race, groups or not.
		session.send(`RUN: python3 -c "import time; time.sleep(1)"; ${EAT}`);
		fs.writeFileSync(`${root}/${await running(root)}/memory.max`, String(GROUP_MAX));
		const { tool } = await session.next();
		expect(tool).toContain(
			"[the system ended this command for the memory it used: the kernel's OOM killer ended every process of its group]",
		);
		expect(tool).toContain("[exit code 137]");
		expect(fs.readFileSync(`${root}/memory.events`, "utf8")).toMatch(/^oom_group_kill [1-9]/m);
		const [ended] = groups(root);
		expect(ended).toBeDefined();
		// The session goes on; each command in a group of its own, born there, and the one ended goes.
		expect(await session.say("Hello")).toMatchObject({ answer: "Still here" });
		const { tool: next } = await session.say(`RUN: ${PRINT_CGROUP}`);
		expect(next).toMatch(/\/cmd-\d+\n/);
		expect(next).not.toContain(`/${ended}\n`);
		expect(next).not.toContain("the system ended");
		expect(groups(root)).not.toContain(ended);
	}, 120_000);

	it("ends alone when systemd-oomd ends its group, and its session says why and answers on", async () => {
		await using home = await TempDir.create("@omp-oom-");
		await using session = new Session(home.path());
		const { cgroup } = await session.next();
		const root = `/sys/fs/cgroup${path.dirname(cgroup!)}`;
		session.send(`RUN: python3 -c "import time; time.sleep(60)"`);
		const group = await running(root);
		// What oomd does to the group it chose (oomd-util.c, oomd_cgroup_kill): counts it, kills every process of it.
		const dir = `${root}/${group}`;
		const setxattr = (name: string) =>
			expect(
				Bun.spawnSync(["python3", "-c", `import os; os.setxattr(${JSON.stringify(dir)}, "${name}", b"1")`])
					.exitCode,
			).toBe(0);
		setxattr("user.oomd_ooms");
		fs.writeFileSync(`${dir}/cgroup.kill`, "1");
		setxattr("user.oomd_kill");

		const { tool } = await session.next();
		expect(tool).toContain(
			"[the system ended this command for the memory it used: systemd-oomd killed every process of its group]",
		);
		expect(await session.say("Hello")).toMatchObject({ answer: "Still here" });
		const { tool: next } = await session.say("RUN: echo again");
		expect(next).toContain("again");
		expect(groups(root)).not.toContain(group);
	}, 120_000);

	it("runs a command whose group cannot be made in the session's cgroup, as before, and says so once", async () => {
		await using home = await TempDir.create("@omp-oom-");
		await using session = new Session(home.path());
		const { cgroup } = await session.next();
		const root = `/sys/fs/cgroup${path.dirname(cgroup!)}`;
		const mode = fs.statSync(root).mode & 0o7777;
		// The scope no longer this user's to add to: no group can be made in it.
		fs.chmodSync(root, 0o555);
		try {
			const first = await session.say(`RUN: ${PRINT_CGROUP}`);
			expect(first.tool).toContain(`${cgroup}\n`);
			const second = await session.say(`RUN: ${PRINT_CGROUP}`);
			expect(second.tool).toContain(`${cgroup}\n`);
			const told = second.warnings!.filter(warning => warning.includes("could not be made"));
			expect(told).toHaveLength(1);
			expect(told[0]).toContain("Permission denied");
		} finally {
			fs.chmodSync(root, mode);
		}
	}, 120_000);
});
