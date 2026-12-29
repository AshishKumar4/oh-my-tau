/** The conversation a phone reads out of a session's file. */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Transcript } from "@oh-my-pi/pi-coding-agent/remote/transcript";
import { TempDir } from "@oh-my-pi/pi-utils";
import { bytesRead, longConversation } from "./conversations";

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

it("reads back from the end, with long messages in parts and each result after its call", async () => {
	using dir = TempDir.createSync("@pi-remote-transcript-");
	const file = dir.join("session.jsonl");
	// An hour of work that its provider wrote as one message, its results after it.
	const start = user(null, "Go");
	const calls = Array.from({ length: 200 }, (_, index) => `c${index}`);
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
	expect(words((await fresh.page()).entries).at(-1)).toBe("Done");
	fresh.close();

	const transcript = new Transcript(file);
	const pages = [await transcript.page()];
	while (pages[0]!.hasMore) pages.unshift((await transcript.older(String(pages[0]!.entries[0]!.id)))!);
	expect(pages.length).toBeGreaterThan(2);
	for (const { entries } of pages) expect(words(entries)[0]).not.toStartWith("=");
	const whole = pages.flatMap(page => page.entries);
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
	const { leaf } = pages.at(-1)!;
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

it.skipIf(process.platform !== "linux")(
	"finds an entry it never met in a bounded part of a long file, and forgets that part when it is not there",
	async () => {
		using dir = TempDir.createSync("@pi-remote-transcript-");
		const file = dir.join("long.jsonl");
		const ids = await longConversation(file, 200);
		const transcript = new Transcript(file);
		const newest = await transcript.page();
		expect(newest.entries.length).toBeGreaterThan(0);

		// What a client was sent, it may ask again for: read, and nothing more.
		let before = bytesRead();
		expect(await transcript.whole(String(newest.entries[0]!.id))).toBeDefined();
		expect(await transcript.goTo(String(newest.entries.at(-1)!.id))).toBe(true);
		expect(bytesRead() - before).toBeLessThan(1 << 20);

		// An entry it never met, as one a client kept from before the service started again: no reading at all for
		// an entry or a step back, and a bounded search for an older page.
		before = bytesRead();
		expect(await transcript.whole("nowhere")).toBeUndefined();
		expect(await transcript.goTo("nowhere")).toBe(false);
		expect(bytesRead() - before).toBeLessThan(1 << 20);
		before = bytesRead();
		expect(await transcript.older("nowhere")).toBeUndefined();
		const searched = bytesRead() - before;
		expect(searched).toBeGreaterThan(32 << 20);
		expect(searched).toBeLessThan(80 << 20);
		// What it read for it is forgotten: asked again, it reads the same again, no more.
		before = bytesRead();
		expect(await transcript.older("nowhere")).toBeUndefined();
		expect(Math.abs(bytesRead() - before - searched)).toBeLessThan(2 << 20);

		// One that is there, within the search, gives its page, and what is before it is read as the user goes on.
		const target = ids[ids.length - 30_000]!;
		const page = await transcript.older(target);
		expect(page?.entries.at(-1)?.id).toBe(ids[ids.length - 30_001]);
		transcript.close();
	},
	60_000,
);
