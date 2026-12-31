/**
 * What a command holds in the session's own process ends that command alone: a value it captures, a builtin stage
 * holding its input, shell code building a value. A real session runs each, from a source without end, in a scope
 * whose memory ends at 6 GiB (its line: half of what it could still take, about 2.8 GiB), while a long command runs
 * beside it: the runaway ends with the line for the agent, the long command goes on, the session answers on. Ordinary
 * work of the same kinds, below the line, goes through untouched.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { OomSession, userManager } from "./helpers/oom-session";
import { until } from "./home/lab";

/** A source without end, as far as the session is concerned: 5 GiB of zeros, more than the scope may hold. */
const ZEROS = "/usr/bin/head -c 5000M /dev/zero";
const ENDED = "[omp ended this command: it took the session's own process";

/** Each kind of in-engine holder, fed from a source without end. */
const RUNAWAYS = {
	"a captured value": `x=$(${ZEROS}); echo \${#x}`,
	"a builtin holding its whole input": `${ZEROS} | tac | wc -c`,
	"a builtin holding a line": `${ZEROS} | tail | wc -c`,
	"shell code building a value": `x=$(printf '%010000000d' 0); y=; while :; do y+=$x; done`,
};

describe.skipIf(!userManager)("a command holding too much in the session's own process", () => {
	it("ends alone, each kind, with the line for the agent, while a long command beside it goes on", async () => {
		await using home = await TempDir.create("@omp-oom-shell-");
		await using session = new OomSession(home.path(), { memoryMax: "6G" });
		await session.next();
		const log = path.join(home.path(), "ticks.log");
		// Older, with an in-engine part of its own (`tee`): never ended for a younger command's memory.
		expect(await session.long(`while :; do echo tick; sleep 0.2; done | tee ${log}`)).toMatchObject({
			started: true,
		});
		await until(() => fs.existsSync(log) && fs.statSync(log).size > 0, "the long command's first tick");

		for (const [kind, command] of Object.entries(RUNAWAYS)) {
			const { tool } = await session.say(`RUN: ${command}`);
			expect(tool, kind).toContain(ENDED);
			expect(tool, kind).toContain("more than its line of");
			const ticks = fs.statSync(log).size;
			await until(() => fs.statSync(log).size > ticks, `the long command to go on after ${kind}`);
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
			expect(tool, kind).not.toContain(ENDED);
		}
	}, 300_000);
});
