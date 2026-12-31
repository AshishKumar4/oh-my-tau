/**
 * What a command holds in the session's own process ends that command alone: a `$(…)` and a builtin that keeps its whole
 * input ask before they grow past what is left, and stop with an error of their own. A real session runs each, from a
 * source of 5 GB, in a scope whose memory ends at 6 GiB, while a long command runs beside it: the agent reads why it
 * ended, the long command and the session go on. Ordinary work of the same kinds goes through untouched.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { OomSession, userManager } from "./helpers/oom-session";
import { until } from "./home/lab";

/** More than the scope may hold. */
const ZEROS = "/usr/bin/head -c 5000M /dev/zero";
const WHY = /not enough memory: \d+\.\d GB held, \d+\.\d GB left/;

const RUNAWAYS = {
	"a captured value": `x=$(${ZEROS}); echo "went on with ${"${#x}"}"`,
	"a captured builtin's output": `x=$(cat /dev/zero); echo "went on with ${"${#x}"}"`,
	"a capture whose script ignores that writes fail": `x=$(while :; do printf '%0100000000d' 0; done 2>&1); echo "went on with ${"${#x}"}"`,
	"a builtin holding its whole input": `${ZEROS} | tac | wc -c`,
	"a builtin holding a line": `${ZEROS} | tail | wc -c`,
};

describe.skipIf(!userManager)("a command holding too much in the session's own process", () => {
	it("ends alone, each kind, with the line for the agent, while a long command beside it goes on", async () => {
		await using home = await TempDir.create("@omp-oom-shell-");
		await using session = new OomSession(home.path(), { memoryMax: "6G" });
		await session.next();
		const log = path.join(home.path(), "ticks.log");
		// It has a builtin of its own (`tee`).
		expect(await session.long(`while :; do echo tick; sleep 0.2; done | tee ${log}`)).toMatchObject({
			started: true,
		});
		await until(() => fs.existsSync(log) && fs.statSync(log).size > 0, "the long command's first tick");

		for (const [kind, command] of Object.entries(RUNAWAYS)) {
			const { tool } = await session.say(`RUN: ${command}`);
			expect(tool, kind).toMatch(WHY);
			// A script never goes on with a part of a value, or without it.
			expect(tool, kind).not.toContain("went on with");
			const ticks = fs.statSync(log).size;
			await until(() => fs.statSync(log).size > ticks, `the long command to go on after ${kind}`);
			// The shell is as good as before, and holds none of it any more.
			expect((await session.say("RUN: echo $((6 * 7))")).tool, kind).toContain("42");
		}
		expect(await session.say("Hello")).toMatchObject({ answer: "Still here" });
	}, 300_000);

	it("lets ordinary work of the same kinds through untouched", async () => {
		await using home = await TempDir.create("@omp-oom-shell-");
		const dir = home.path();
		// A file of ten million lines to sort (76 MB), a log of 20 million lines (960 MB).
		Bun.spawnSync(["sh", "-c", `seq 1 10000000 | shuf --random-source=/dev/zero > ${dir}/lines`]);
		Bun.spawnSync([
			"sh",
			"-c",
			`yes 'a line of a normal log, with some words in it' | head -n 20000000 > ${dir}/big.log`,
		]);
		await using session = new OomSession(dir, { memoryMax: "6G" });
		await session.next();
		const ordinary = {
			sort: [`sort -n ${dir}/lines | tail -1`, "10000000"],
			"a 500 MB capture": [`x=$(/usr/bin/head -c 500M /dev/zero | /usr/bin/tr '\\0' a); echo \${#x}`, "524288000"],
			"cat big | tail": [`cat ${dir}/big.log | tail -1`, "a line of a normal log"],
		};
		for (const [kind, [command, expected]] of Object.entries(ordinary)) {
			const { tool } = await session.say(`RUN: ${command}`);
			expect(tool, kind).toContain(expected);
			expect(tool, kind).not.toMatch(WHY);
		}
	}, 300_000);
});
