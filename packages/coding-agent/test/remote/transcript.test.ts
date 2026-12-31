/** The conversation a phone reads out of a session's file. */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Transcript } from "@oh-my-pi/pi-coding-agent/remote/transcript";
import { TempDir } from "@oh-my-pi/pi-utils";
import { heldBytes, longConversation, readsOf } from "./conversations";

type Entry = Record<string, any>;

let count = 0;
const line = (parentId: string | null, rest: object, type = "message") => {
	const id = `e${count++}`;
	return { id, json: `${JSON.stringify({ type, id, parentId, timestamp: "2026-12-28T00:00:00.000Z", ...rest })}\n` };
};
const user = (parent: string | null, text: string) => line(parent, { message: { role: "user", content: text } });
const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: { command: `echo ${id}` } });
const reply = (parent: string, ...content: object[]) => line(parent, { message: { role: "assistant", content } });
const result = (parent: string, toolCallId: string, text = "ok") =>
	line(parent, { message: { role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }] } });

/** What each entry is, in one word: its call ids, its text, or the call it answers. */
const words = (entries: Entry[]) =>
	entries.map(({ message }) =>
		message.role === "toolResult"
			? `=${message.toolCallId}`
			: message.content.map((block: Entry) => block.id ?? block.text ?? block.thinking).join("+"),
	);

/** Entries with each stretch opened, again and again: all there is. */
async function opened(transcript: Transcript, entries: Entry[]): Promise<Entry[]> {
	const all = [...entries];
	for (let at: number; (at = all.findLastIndex(entry => entry.type === "steps")) >= 0;) {
		const steps = (await transcript.steps(all[at]!.id, all[at]!.to))!.entries as Entry[];
		expect(steps.filter(entry => entry.type !== "steps").length).toBeGreaterThan(7);
		all.splice(at, 1, ...steps);
	}
	return all;
}

it("reads back from the end, with long messages in parts and each result after its call", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("session.jsonl");
	// An hour of work that its provider wrote as one message, its results after it.
	const start = user(null, "Go");
	const calls = Array.from({ length: 1_500 }, (_, index) => `c${index}`);
	const blocks = calls.flatMap(id => [{ type: "thinking", thinking: `about ${id}` }, call(id)]);
	const long = reply(start.id, ...blocks);
	const lines = [{ json: `${JSON.stringify({ type: "title", title: "x" })}\n` }, start, long];
	let last = long.id;
	for (const id of calls) {
		// Larger than what is read at a time.
		const next = result(last, id, id === "c30" ? "z".repeat(3_000_000) : "ok");
		const own = line(next.id, { customType: "bookkeeping" }, "custom");
		lines.push(next, own);
		last = own.id;
	}
	const done = reply(last, { type: "text", text: "Done" });

	// A new session writes nothing before its first reply.
	const fresh = new Transcript(file);
	expect(await fresh.page()).toEqual({ entries: [], hasMore: false, metAfter: false, leaf: null });
	const grew = Promise.withResolvers<void>();
	fresh.watch(grew.resolve);
	await fs.writeFile(file, [...lines, done].map(({ json }) => json).join(""));

	await grew.promise;
	expect(words((await fresh.page()).entries.slice(-1))).toEqual(["Done"]);
	fresh.close();

	const transcript = new Transcript(file);
	const page = await transcript.page({ tallies: true });
	expect(page.hasMore).toBe(false);
	const whole = await opened(transcript, page.entries);
	expect(new Set(whole.map(entry => entry.id)).size).toBe(whole.length);
	const order = words(whole).flatMap(word => (word.startsWith("=") ? [word] : word.split("+")));
	expect(order.filter(word => word.startsWith("="))).toEqual(calls.map(id => `=${id}`));
	expect(order.filter(word => !word.startsWith("="))).toEqual([
		"Go",
		...calls.flatMap(id => [`about ${id}`, id]),
		"Done",
	]);
	// A part never comes after the result of a call in it.
	for (const id of calls) expect(order.indexOf(`=${id}`)).toBeGreaterThan(order.indexOf(id));
	const big = whole.find(entry => (entry as Entry).message.toolCallId === "c30") as Entry;
	expect(JSON.stringify(big).length).toBeLessThan(1_000);
	expect(((await transcript.whole(big.id)) as Entry).message.content[0].text.length).toBe(200_000);

	// More is written, half a line first.
	const { leaf } = page;
	const more = user(done.id, "Again");
	await fs.appendFile(file, more.json.slice(0, 20));
	expect(await transcript.since(leaf)).toEqual([]);
	await fs.appendFile(file, more.json.slice(20));
	const answer = reply(more.id, { type: "text", text: "Yes" }, call("late"));
	await fs.appendFile(file, answer.json + result(answer.id, "late").json);
	expect(words((await transcript.since(leaf, answer.id))!)).toEqual(["Again", "Yes+late"]);
	expect(words((await transcript.page({ after: answer.id })).entries)).toEqual(["=late"]);

	// The conversation steps back and goes on from an earlier line.
	const other = user(done.id, "Another way");
	await fs.appendFile(file, other.json);
	expect(await transcript.since(answer.id)).toBeUndefined();
	expect(words((await transcript.page()).entries).slice(-2)).toEqual(["Done", "Another way"]);
	transcript.close();
});

const text = (words: string) => ({ type: "text", text: words });

it("fills a screen in one page however long the agent worked between two texts, far steps with their line alone", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("session.jsonl");
	const said = Array.from({ length: 6 }, (_, index) => `Text ${index}`);
	const command = `echo ${"x".repeat(300)}\necho done`;
	const lines = [user(null, "Go")];
	const steps: string[] = [];
	for (const words of said) {
		for (let step = 0; step < 40; step++) {
			const id = `s${steps.length}`;
			const called = reply(lines.at(-1)!.id, { ...call(id), name: "bash", arguments: { command } });
			const ended = result(called.id, id, `${id} ${"output ".repeat(400)}`);
			lines.push(called, ended);
			steps.push(ended.id);
		}
		lines.push(reply(lines.at(-1)!.id, text(words)));
	}
	await write(file, lines);
	const transcript = new Transcript(file);
	const page = (await transcript.page({ tallies: true })).entries;
	const shown = words(page.filter(entry => entry.type !== "steps"));
	expect(said.every(text => shown.includes(text))).toBe(true);
	// The newest steps come as they are shown, those of a stretch with their line, once it is opened.
	const first = page.find(entry => entry.type === "steps") as { id: string; to: string };
	const entries = [...(await transcript.steps(first.id, first.to))!.entries, ...page];
	const step = (id: string) => entries.find(entry => entry.id === id) as Entry | undefined;
	expect(step(steps.at(-1)!)!.message.content[0]).toMatchObject({ tail: expect.stringContaining("output") });
	const far = steps.find(id => step(id))!;
	expect(step(far)!.message.content[0]).toMatchObject({ text: "", elided: expect.any(Number) });
	const called = entries.find(entry => entry.id === step(far)!.parentId) as Entry | undefined;
	expect(called?.message.content[0]).toMatchObject({ lines: 2, arguments: { command: command.slice(0, 240) } });
	// Opened, it comes whole.
	expect(((await transcript.whole(far)) as Entry).message.content[0].text).toContain("output output");
	transcript.close();
});
const write = (file: string, lines: { json: string }[]) => fs.writeFile(file, lines.map(({ json }) => json).join(""));
/** What a cold reader keeps of a long file is where each line is: some 40 bytes a line, a few MB here. */
const INDEX_BYTES = 24 << 20;

it("is on the branch the file selects, or the one the session names, wherever that is", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("branched.jsonl");
	const start = user(null, "Start");
	const asked = reply(start.id, text("Which way?"));
	const left = user(asked.id, "Left");
	const wentLeft = reply(left.id, text("Gone left"));
	const right = user(asked.id, "Right");
	const wentRight = reply(right.id, text("Gone right"));
	// What a late reply on the left cost, written once the session had gone right: it keeps the leaf there.
	const late = line(wentLeft.id, { activeLeafId: wentRight.id, purpose: "late" }, "model_usage");
	await write(file, [start, asked, left, wentLeft, right, wentRight, late]);
	const transcript = new Transcript(file);
	expect(words((await transcript.page()).entries)).toEqual(["Start", "Which way?", "Right", "Gone right"]);
	expect(transcript.leaf).toBe(wentRight.id);
	transcript.close();

	// The session stepped back to the left, which no line of the file tells: a reader opened anew goes there.
	const cold = new Transcript(file);
	expect(words((await cold.pageOn(wentLeft.id))!.entries)).toEqual(["Start", "Which way?", "Left", "Gone left"]);
	// A line after the entry that shows nothing keeps its place: it is the leaf a phone names.
	const cost = line(wentLeft.id, { purpose: "reply" }, "model_usage");
	await fs.appendFile(file, cost.json);
	expect(await cold.pageOn(wentLeft.id)).toMatchObject({ leaf: cost.id });
	expect(cold.leaf).toBe(cost.id);
	expect(await cold.pageOn("nowhere")).toBeUndefined();
	cold.close();
});

it("shows each call with the result of the branch walked, also when a page starts inside its message", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("answered.jsonl");
	const start = user(null, "Ask me");
	const asked = reply(start.id, call("q"));
	const first = result(asked.id, "q", "Postgres");
	const usedFirst = reply(first.id, text("Using it"));
	await write(file, [start, asked, first, usedFirst]);
	const transcript = new Transcript(file);
	expect(JSON.stringify((await transcript.page()).entries)).toContain("Postgres");
	// Answered again from the tree: a result beside the first, and the conversation goes on from it.
	const second = result(asked.id, "q", "SQLite");
	const usedSecond = reply(second.id, text("Using it"));
	await fs.appendFile(file, second.json + usedSecond.json);
	const again = JSON.stringify((await transcript.page()).entries);
	expect(again).toContain("SQLite");
	expect(again).not.toContain("Postgres");
	transcript.close();

	// A message in parts, its results after it: a reader opened anew, asked for what is before its third part, as
	// a phone that kept that page asks after the service started again.
	const go = user(null, "Go");
	const calls = Array.from({ length: 20 }, (_, index) => `p${index}`);
	const long = reply(go.id, ...calls.flatMap(id => [{ type: "thinking", thinking: `about ${id}` }, call(id)]));
	const lines = [go, long];
	for (const id of calls) lines.push(result(lines.at(-1)!.id, id));
	await write(file, [...lines, reply(lines.at(-1)!.id, text("Done"))]);
	const cold = new Transcript(file);
	const before = await cold.older(`${long.id}#2`, { tallies: true });
	expect(words(await opened(cold, before!.entries))).toEqual([
		"Go",
		"about p0+p0+about p1+p1+about p2+p2+about p3+p3",
		"=p0",
		"=p1",
		"=p2",
		"=p3",
		"about p4+p4+about p5+p5+about p6+p6+about p7+p7",
		"=p4",
		"=p5",
		"=p6",
		"=p7",
	]);
	cold.close();
});

it("sends hours of steps between two words as what they add up to, and the steps when asked", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("session.jsonl");
	const lines = [user(null, "Go")];
	const add = (entry: { id: string; json: string }) => lines.push(entry);
	const last = () => lines.at(-1)!.id;
	let calls = 0;
	/** Messages of two calls each, whose results come in the other order. */
	const work = (messages: number) => {
		for (let n = 0; n < messages; n++) {
			const [one, two] = [`w${calls++}`, `w${calls++}`];
			add(reply(last(), { type: "thinking", thinking: `about ${one}` }, call(one), call(two)));
			add(result(last(), two));
			add(result(last(), one));
		}
	};
	work(700);
	add(reply(last(), text("Found it")));
	work(2);
	add(reply(last(), text("Fixing it")));
	// One message of hundreds of blocks, as some providers write an hour of work.
	const long = Array.from({ length: 300 }, (_, index) => `l${index}`);
	add(reply(last(), ...long.flatMap(id => [{ type: "thinking", thinking: `about ${id}` }, call(id)])));
	for (const id of long) add(result(last(), id));
	work(300);
	await write(file, lines);

	const transcript = new Transcript(file);
	const all = async (options: { tallies?: boolean }) => {
		const pages = [await transcript.page(options)];
		while (pages[0]!.hasMore)
			pages.unshift((await transcript.older(String(pages[0]!.entries[0]!.id), options))!);
		return { pages: pages.length, entries: pages.flatMap(page => page.entries) };
	};
	const { pages, entries } = await all({ tallies: true });
	expect(pages).toBe(1);
	expect(JSON.stringify(entries).length).toBeLessThan(20_000);
	// The words, the steps between the first two, and the newest come as they are.
	const stretches = entries.filter(entry => entry.type === "steps");
	expect(stretches).toHaveLength(2);
	expect(words(entries.filter(entry => entry.type !== "steps")).slice(0, 8)).toEqual([
		"Go",
		"Found it",
		"about w1400+w1400+w1401",
		"=w1400",
		"=w1401",
		"about w1402+w1402+w1403",
		"=w1402",
		"=w1403",
	]);
	expect(words(entries.slice(-1))).toEqual([`=w${calls - 1}`]);
	// An app that does not know stretches gets each as a line, in as few bytes.
	const older = await all({});
	expect([older.pages, older.entries.length]).toEqual([1, entries.length]);
	expect(older.entries.map(entry => entry.id)).toEqual(entries.map(entry => entry.id));
	expect(older.entries.filter(entry => entry.customType === "steps").map(entry => entry.content)).toEqual([
		[{ type: "text", text: "Ran 1400 commands" }],
		[{ type: "text", text: `Ran ${long.length + 2 * (300 - 12)} commands` }],
	]);

	// Opened, each stretch brings its steps: every entry, in its order, once.
	const every = await opened(transcript, entries);
	const called = Array.from({ length: calls }, (_, index) => `w${index}`);
	const expected = [...called.slice(0, 1404), ...long, ...called.slice(1404)];
	const calling = every.flatMap(({ message }: Entry) =>
		message.role === "assistant" ? message.content.flatMap((block: Entry) => block.id ?? []) : [],
	);
	const ended = every.flatMap(({ message }: Entry) => (message.role === "toolResult" ? [message.toolCallId] : []));
	expect([calling, ended]).toEqual([expected, expected]);
	expect(await transcript.steps("nowhere", "nowhere")).toBeUndefined();
	expect(await transcript.steps("nowhere", last())).toBeUndefined();
	transcript.close();
});

it.skipIf(process.platform !== "linux")(
	"finds any entry of a long file by its id after a restart, and keeps only where each line is",
	async () => {
		using dir = TempDir.createSync("@pi-remote-transcript-");
		const file = dir.join("long.jsonl");
		const ids = await longConversation(file, 200);
		const held = heldBytes();
		// A phone kept these from before the service started again: the first entry, a page far back.
		const transcript = new Transcript(file);
		expect(await transcript.whole(ids[0]!)).toMatchObject({ id: ids[0] });
		const page = await transcript.older(ids[1_000]!);
		const read = page?.entries.map(entry => entry.id) ?? [];
		expect(read.length).toBeGreaterThan(20);
		expect(read).toEqual(ids.slice(1_000 - read.length, 1_000));
		expect(page?.hasMore).toBe(true);
		expect(heldBytes() - held).toBeLessThan(INDEX_BYTES);

		// One that is nowhere is told, and costs nothing more once the file was read.
		using reads = await readsOf(file);
		expect(await transcript.whole("nowhere")).toBeUndefined();
		expect(await transcript.older("nowhere")).toBeUndefined();
		expect(await transcript.pageOn("nowhere")).toBeUndefined();
		expect(reads.bytes).toBeLessThan(1 << 20);
		transcript.close();
	},
	60_000,
);

it.skipIf(process.platform !== "linux")(
	"goes on from a parent a long way back in one jump, keeping only where each line is",
	async () => {
		using dir = TempDir.createSync("@pi-remote-transcript-");
		const file = dir.join("far.jsonl");
		const start = user(null, "Start");
		const answered = reply(start.id, text("First answer"));
		await write(file, [start, answered]);
		// A long way down one branch, then back to the first answer and on from there.
		await longConversation(file, 200, { parent: answered.id, append: true });
		const again = user(answered.id, "Again");
		await fs.appendFile(file, again.json + reply(again.id, text("Done again")).json);
		const held = heldBytes();
		const transcript = new Transcript(file);
		const page = await transcript.page();
		expect(words(page.entries)).toEqual(["Start", "First answer", "Again", "Done again"]);
		expect(page.hasMore).toBe(false);
		expect(heldBytes() - held).toBeLessThan(INDEX_BYTES);
		transcript.close();
	},
	60_000,
);

it("counts the last line of an id, read backward or forward, and ends a walk where its parents go round", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("odd.jsonl");
	const named = (id: string, parentId: string | null, text: string) =>
		`${JSON.stringify({ type: "message", id, parentId, timestamp: "x", message: { role: "user", content: text } })}\n`;
	const start = user(null, "Start");
	// One id written twice, a long way apart: the second is the one the session loads.
	await fs.writeFile(file, start.json + named("twice", start.id, "Written first"));
	await longConversation(file, 2, { parent: start.id, append: true });
	await fs.appendFile(file, named("twice", start.id, "Written last") + reply("twice", text("After")).json);
	const transcript = new Transcript(file);
	expect(await transcript.whole("twice")).toMatchObject({ message: { content: [{ text: "Written last" }] } });
	expect(words((await transcript.page()).entries)).toEqual(["Start", "Written last", "After"]);
	transcript.close();

	// Parents that go round: each line once, and the walk ends at the first met again.
	await fs.writeFile(file, named("x", "y", "Ex") + named("y", "x", "Why") + named("z", "x", "Zed"));
	const round = new Transcript(file);
	const page = await round.page();
	expect(words(page.entries)).toEqual(["Why", "Ex", "Zed"]);
	expect(page.hasMore).toBe(false);
	expect(words((await round.since(null))!)).toEqual(["Why", "Ex", "Zed"]);
	expect(words((await round.pageOn("x"))!.entries)).toEqual(["Why", "Ex"]);
	round.close();
});

it("tells nothing added up to an entry its file does not have yet", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("ahead.jsonl");
	const start = user(null, "Start");
	await write(file, [start]);
	const transcript = new Transcript(file);
	expect(await transcript.since(null, "not-yet")).toBeUndefined();
	expect(await transcript.since(start.id, "not-yet")).toBeUndefined();
	expect(words((await transcript.since(null, start.id))!)).toEqual(["Start"]);
	transcript.close();
});

it("skips a line that does not parse, as the session does, so that a torn line keeps nothing from opening", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("torn.jsonl");
	const start = user(null, "Start");
	const answered = reply(start.id, text("Answer"));
	// A crash tore a line; the next one was written right after what it had.
	const torn = user(answered.id, "Torn").json.slice(0, 80);
	const lost = user(answered.id, "Lost with it");
	await write(file, [start, answered, { json: torn + lost.json }]);
	const transcript = new Transcript(file);
	expect(words((await transcript.page()).entries)).toEqual(["Start", "Answer"]);
	expect(transcript.leaf).toBe(answered.id);
	const again = user(answered.id, "Again");
	await fs.appendFile(file, again.json);
	expect(words((await transcript.page()).entries)).toEqual(["Start", "Answer", "Again"]);
	expect(await new Transcript(file).whole(lost.id)).toBeUndefined();
	transcript.close();
});

it.skipIf(process.platform !== "linux")(
	"goes on when its file is cut short while it reads what the file gained",
	async () => {
		using dir = TempDir.createSync("@pi-remote-transcript-");
		const file = dir.join("cut.jsonl");
		const start = user(null, "Start");
		const answered = reply(start.id, text("First answer"));
		await write(file, [start, answered]);
		const transcript = new Transcript(file);
		await transcript.page();
		await longConversation(file, 200, { parent: answered.id, append: true });
		using reads = await readsOf(file);
		const reading = transcript.page();
		while (reads.bytes < 40 << 20) await Bun.sleep(1);
		// Written anew where it stands, shorter.
		await fs.truncate(file, start.json.length + answered.json.length);
		const page = await Promise.race([reading, Bun.sleep(10_000).then(() => undefined)]);
		expect(page && words(page.entries)).toEqual(["Start", "First answer"]);
		transcript.close();
	},
	60_000,
);

it.skipIf(process.platform !== "linux")(
	"keeps to the file it opened for one question while another replaces it, and reads that one next",
	async () => {
		using dir = TempDir.createSync("@pi-remote-transcript-");
		const file = dir.join("replaced.jsonl");
		const ids = await longConversation(file, 200);
		const other = dir.join("other.jsonl");
		await write(other, [user(null, "Another conversation")]);
		const transcript = new Transcript(file);
		using reads = await readsOf(file);
		const finding = transcript.whole(ids[0]!);
		while (reads.bytes < 40 << 20) await Bun.sleep(1);
		// The session writer replaces a file whole under its name.
		await fs.rename(other, file);
		expect(await finding).toMatchObject({ id: ids[0] });
		expect(words((await transcript.page()).entries)).toEqual(["Another conversation"]);
		transcript.close();
	},
	60_000,
);
