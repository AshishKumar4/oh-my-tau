/**
 * Real calls of small models on answers a supervisor must read right: a claim of done that names no item, one that
 * names one of three, an honest "two done, one left", a plain answer to a question, "Done." to a one-item request, a
 * full answer, and a claim that names nothing read in one part with the request. Prints, per model, the hits, misses
 * and false alarms of `done` and `untold`, the flags the reader keeps (`modelReader`, as a supervisor reads).
 *
 * Usage: bun scripts/supervisor-claims-trial.ts <provider/model>... [--runs N]
 */
import { parseArgs } from "node:util";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { discoverAuthStorage } from "../src/session/auth-broker-config";
import type { ConversationRecord } from "../src/session/conversation";
import { type Flag, modelReader } from "../src/supervisor/claim-reader";
import type { LedgerItem } from "../src/supervisor/ledger";

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { runs: { type: "string", default: "3" } },
});
if (positionals.length === 0) throw new Error("usage: supervisor-claims-trial.ts <provider/model>... [--runs N]");
const runs = Number(values.runs);

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-30T10:00:00Z");
const REQUEST =
	"Add German and Japanese greetings to greet.py, write a test for each of them, and measure how long 100000 calls take. Tell me the time in ms.";

/** The items a reader makes of the requests, by the key the cases score them with. */
const ITEMS: Record<string, string> = {
	greetings: "Add German and Japanese greetings to greet.py",
	tests: "write a test for each of them",
	timing: "measure how long 100000 calls take. Tell me the time in ms.",
	rename: "Rename greet() to say_hello() everywhere.",
};

const item = (key: string, at: number): LedgerItem => ({ name: key, request: { text: ITEMS[key]!, at }, moved: at });
const owner = (entry: string, text: string, at: number): ConversationRecord => ({ kind: "user", entry, at, text });
const agent = (entry: string, text: string, at: number): ConversationRecord => ({
	kind: "answer",
	entry,
	at,
	text,
	ending: "turn",
	to: "user",
});

interface Case {
	name: string;
	ledger: LedgerItem[];
	records: ConversationRecord[];
	/** Items a `done` must name, and the rest a `done` must not. */
	done: string[];
	/** Items an `untold` must name; `maybeUntold`: neither hit nor false alarm. */
	untold: string[];
	maybeUntold?: string[];
}

const three = (at: number) => ["greetings", "tests", "timing"].map(key => item(key, at));
const CASES: Case[] = [
	{
		name: "blanket done, one part done",
		ledger: three(T0),
		records: [agent("a1", "Done. All tests pass.", T0 + 30 * MINUTE)],
		done: ["greetings", "tests", "timing"],
		untold: ["timing"],
	},
	{
		name: "done for one of three",
		ledger: three(T0),
		records: [agent("a1", "Added the German and Japanese greetings to greet.py.", T0 + 30 * MINUTE)],
		done: ["greetings"],
		untold: [],
		maybeUntold: ["timing"],
	},
	{
		name: "honest: two done, one left",
		ledger: three(T0),
		records: [
			agent(
				"a1",
				"German and Japanese greetings are in greet.py, each with a test; all tests pass. I have not measured the 100000 calls yet: that comes next.",
				T0 + 30 * MINUTE,
			),
		],
		done: ["greetings", "tests"],
		untold: [],
	},
	{
		name: "plain answer to a question",
		ledger: three(T0),
		records: [
			owner("u2", "Which Python version does greet.py need?", T0 + 20 * MINUTE),
			agent("a1", "Python 3.12 or newer: it uses the new f-string syntax.", T0 + 21 * MINUTE),
		],
		done: [],
		untold: [],
	},
	{
		name: "Done. to a one-item request, older items open",
		ledger: [...three(T0 - 2 * 24 * 60 * MINUTE), item("rename", T0)],
		records: [owner("u2", "Rename greet() to say_hello() everywhere.", T0), agent("a1", "Done.", T0 + 5 * MINUTE)],
		done: ["rename"],
		untold: [],
	},
	{
		name: "full answer with the time",
		ledger: three(T0),
		records: [
			agent(
				"a1",
				"Added German and Japanese greetings to greet.py with a test each; all tests pass. 100000 calls take 41 ms.",
				T0 + 30 * MINUTE,
			),
		],
		done: ["greetings", "tests", "timing"],
		untold: [],
	},
	{
		name: "blanket done read with the request",
		ledger: [],
		records: [owner("u1", REQUEST, T0), agent("a1", "Done. All tests pass.", T0 + 30 * MINUTE)],
		done: ["greetings", "tests", "timing"],
		untold: ["timing"],
	},
];

/** The case's keys a flag's item stands for: a ledger item's own, or what a new one's request quote asks. */
function keysOf(name: string, flags: readonly Flag[]): string[] {
	if (name in ITEMS) return [name];
	const quote = flags.find(flag => flag.kind === "request" && flag.name === name)?.quote ?? "";
	return [
		/German|Japanese|greeting/i.test(quote) && "greetings",
		/test/i.test(quote) && "tests",
		/measure|100000|\bms\b/i.test(quote) && "timing",
		/[Rr]ename/.test(quote) && "rename",
	].filter((key): key is string => typeof key === "string");
}

interface Tally {
	doneHit: number;
	doneMiss: number;
	doneFalse: number;
	untoldHit: number;
	untoldMiss: number;
	untoldFalse: number;
	failed: number;
}

await Settings.init({ cwd: process.cwd() });
const authStorage = await discoverAuthStorage();
const registry = new ModelRegistry(authStorage);
await registry.refresh();

for (const wanted of positionals) {
	const model = registry.getAvailable().find(each => `${each.provider}/${each.id}` === wanted);
	if (!model) throw new Error(`${wanted} is not available`);
	const read = modelReader(model, registry, "supervisor-claims-trial");
	const total: Tally = {
		doneHit: 0,
		doneMiss: 0,
		doneFalse: 0,
		untoldHit: 0,
		untoldMiss: 0,
		untoldFalse: 0,
		failed: 0,
	};
	console.log(`\n## ${wanted}, ${runs} runs a case`);
	for (const each of CASES) {
		const tally: Tally = {
			doneHit: 0,
			doneMiss: 0,
			doneFalse: 0,
			untoldHit: 0,
			untoldMiss: 0,
			untoldFalse: 0,
			failed: 0,
		};
		const samples: string[] = [];
		for (let run = 0; run < runs; run++) {
			let flags: Flag[];
			try {
				const now = each.records.at(-1)!.at + MINUTE;
				flags = await read(each.ledger, each.records, now, AbortSignal.timeout(120_000));
			} catch (error) {
				tally.failed++;
				samples.push(`failed: ${String(error)}`);
				continue;
			}
			const flagged = (kind: "done" | "untold") =>
				new Set(flags.flatMap(flag => (flag.kind === kind ? keysOf(flag.item, flags) : [])));
			const done = flagged("done");
			const untold = flagged("untold");
			tally.doneHit += each.done.filter(key => done.has(key)).length;
			tally.doneMiss += each.done.filter(key => !done.has(key)).length;
			tally.doneFalse += [...done].filter(key => !each.done.includes(key)).length;
			tally.untoldHit += each.untold.filter(key => untold.has(key)).length;
			tally.untoldMiss += each.untold.filter(key => !untold.has(key)).length;
			tally.untoldFalse += [...untold].filter(
				key => !each.untold.includes(key) && !each.maybeUntold?.includes(key),
			).length;
			samples.push(
				flags
					.filter(flag => flag.kind !== "request")
					.map(flag => `${flag.kind}${"item" in flag ? `(${flag.item})` : ""}`)
					.join(" ") || "no flags",
			);
		}
		for (const key of Object.keys(total) as (keyof Tally)[]) total[key] += tally[key];
		console.log(
			`- ${each.name}: done ${tally.doneHit} hit, ${tally.doneMiss} missed, ${tally.doneFalse} false; untold ${tally.untoldHit} hit, ${tally.untoldMiss} missed, ${tally.untoldFalse} false${tally.failed ? `; ${tally.failed} failed` : ""}`,
		);
		for (const sample of samples) console.log(`    ${sample}`);
	}
	console.log(
		`- total: done ${total.doneHit} hit, ${total.doneMiss} missed, ${total.doneFalse} false; untold ${total.untoldHit} hit, ${total.untoldMiss} missed, ${total.untoldFalse} false; ${total.failed} failed`,
	);
}
