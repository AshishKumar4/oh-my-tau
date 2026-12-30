import { describe, expect, it } from "bun:test";
import { matchesWordForm, wordForms } from "../src/util/regex";

/** Words and the forms the matcher pairs or must not pair: endings, silent e, final y, short words, identifiers. */
const BASES = [
	"fact",
	"deploy",
	"cache",
	"create",
	"story",
	"copy",
	"backup",
	"pass",
	"redis",
	"data_store",
	"mode",
	"key",
	"ages",
	"use",
	"type",
	"query",
];
const ENDINGS = [
	"",
	"s",
	"es",
	"d",
	"ed",
	"ing",
	"er",
	"ers",
	"ment",
	"ments",
	"ion",
	"ions",
	"ies",
	"ied",
	"y",
	"e",
	"ly",
	"word",
];

function vocabulary(): string[] {
	const words = new Set<string>();
	for (const base of BASES) {
		for (const cut of [0, 1]) {
			const stem = base.slice(0, base.length - cut);
			for (const ending of ENDINGS) words.add(stem + ending);
		}
	}
	return [...words];
}

describe("word forms", () => {
	it("are exactly the words the word-form match pairs with each word", () => {
		const words = vocabulary();
		for (const left of words) {
			const forms = new Set(wordForms(left));
			for (const right of words)
				expect([left, right, forms.has(right)]).toEqual([left, right, matchesWordForm(left, right)]);
		}
	});
});
