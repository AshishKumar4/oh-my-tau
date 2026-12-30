/** What a supervisor keeps of the small model's flags: only those the answers bear out, word for word. */
import { describe, expect, it } from "bun:test";
import type { ConversationRecord } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { keptFlags, parseFlags } from "@oh-my-pi/pi-coding-agent/supervisor/claim-reader";
import type { LedgerItem } from "@oh-my-pi/pi-coding-agent/supervisor/ledger";

const ledger: LedgerItem[] = [{ name: "tabs", request: { text: "Indent with tabs", at: 1 }, moved: 1 }];
const answers: ConversationRecord[] = [
	{
		kind: "answer",
		entry: "a",
		at: 10,
		text: "Tabs are  finished.\nCoverage is 85% now.",
		ending: "turn",
		to: "user",
	},
];

describe("the flags of the small model", () => {
	it("reads one JSON object, fenced or not, and leaves out flags of no known kind or without their value", () => {
		const text =
			'```json\n{"flags": [{"item": "tabs", "kind": "done", "quote": "Tabs are finished."}, {"item": "tabs", "kind": "figure", "quote": "85%"}, {"item": "tabs", "kind": "guess", "quote": "x"}]}\n```';
		expect(parseFlags(text)).toEqual([{ item: "tabs", kind: "done", quote: "Tabs are finished." }]);
		// No answer of flags is no read: it is not taken for an empty one.
		expect(() => parseFlags("No JSON here")).toThrow();
		expect(() => parseFlags('{"verdict": "fine"}')).toThrow("no list of flags");
		expect(parseFlags('{"flags": []}')).toEqual([]);
	});

	it("keeps a flag only where an answer holds its words, of a ledger item, with a figure its quote holds", () => {
		const flags = parseFlags(
			JSON.stringify({
				flags: [
					{ item: "tabs", kind: "done", quote: "Tabs are finished." },
					{ item: "tabs", kind: "done", quote: "Tabs are all finished." },
					{ item: "spaces", kind: "done", quote: "Tabs are finished." },
					{ item: "tabs", kind: "figure", quote: "Coverage is 85% now.", value: "85%" },
					{ item: "tabs", kind: "figure", quote: "Coverage is 85% now.", value: "90%" },
					{ item: "tabs", kind: "announce", quote: "Coverage is 85% now.", value: "tonight" },
				],
			}),
		);
		expect(keptFlags(flags, ledger, answers)).toEqual([
			{ item: "tabs", kind: "done", quote: "Tabs are finished." },
			{ item: "tabs", kind: "figure", quote: "Coverage is 85% now.", value: "85%", same: false },
		]);
	});

	it("keeps a request only in the owner's own words: new by its name, or again of a ledger item", () => {
		const said: ConversationRecord[] = [
			...answers,
			{
				kind: "user",
				entry: "u",
				at: 20,
				text: "Which port?: 5433\nMake trains cheaper",
				question: "Which port?",
				own: ["5433", "Make trains cheaper"],
			},
		];
		const flags = parseFlags(
			JSON.stringify({
				flags: [
					{ kind: "request", quote: "Make trains cheaper", name: "train-cost" },
					{ kind: "request", quote: "Make trains cheaper", item: "tabs" },
					{ kind: "request", quote: "Make trains cheaper", item: "spaces" },
					{ kind: "request", quote: "Which port?", name: "port" },
					{ kind: "request", quote: "Tabs are finished.", name: "finish" },
					{ kind: "request", quote: "Make trains cheaper" },
				],
			}),
		);
		expect(keptFlags(flags, ledger, said)).toEqual([
			{ kind: "request", quote: "Make trains cheaper", name: "train-cost" },
			{ kind: "request", quote: "Make trains cheaper", item: "tabs" },
		]);
		// A claim of an item a request among them brings is kept with it.
		const claim = parseFlags(
			JSON.stringify({ flags: [{ kind: "done", item: "train-cost", quote: "Tabs are finished." }] }),
		);
		expect(keptFlags([...flags, ...claim], ledger, said)).toContainEqual(claim[0]);
	});
});
