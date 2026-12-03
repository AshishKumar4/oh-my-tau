import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { arkToWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import {
	estimateToolSchemaTokens,
	getToolSchemaMetadataRevision,
	invalidateToolSchemaMetadata,
} from "@oh-my-pi/pi-coding-agent/session/context-usage";

const tokenizer = new Tokenizer();

describe("estimateToolSchemaTokens", () => {
	it("counts arktype tool schemas by their wire JSON Schema, not arktype internals", () => {
		const parameters = type({
			"query /** search query */": "string",
			"limit?": "number",
		});
		const arktypeEstimate = estimateToolSchemaTokens(
			[{ name: "web_search", description: "Searches the web.", parameters } as never],
			tokenizer,
		);
		const wireEstimate = estimateToolSchemaTokens(
			[{ name: "web_search", description: "Searches the web.", parameters: arkToWireSchema(parameters) } as never],
			tokenizer,
		);
		expect(arktypeEstimate).toBe(wireEstimate);
	});

	it("skips a parameters value that stringifies to undefined, counting exactly name + description", () => {
		// A plain function is neither an arktype schema nor JSON-serializable:
		// the independent unserializable-schema fallback must skip it while the
		// tool's own strings still contribute their exact token share.
		const estimate = estimateToolSchemaTokens(
			[{ name: "odd", description: "odd tool", parameters: function bareSchema() {} } as never],
			tokenizer,
		);
		expect(estimate).toBe(estimateToolSchemaTokens([{ name: "odd", description: "odd tool" } as never], tokenizer));
	});

	it("skips non-string name/description fragments", () => {
		const estimate = estimateToolSchemaTokens(
			[{ name: "odd", description: undefined, parameters: { type: "object" } } as never],
			tokenizer,
		);
		expect(estimate).toBeGreaterThan(0);
	});

	it("does not reread dynamic metadata until its explicit revision changes", () => {
		let description = "short";
		let reads = 0;
		const tool = {
			name: "dynamic",
			get description() {
				reads++;
				return description;
			},
			parameters: {},
		};
		const tools = [tool];
		const first = estimateToolSchemaTokens(tools, tokenizer);
		expect(reads).toBe(1);
		expect(estimateToolSchemaTokens(tools, tokenizer)).toBe(first);
		expect(reads).toBe(1);

		description = "a substantially longer dynamic description after a live policy update";
		invalidateToolSchemaMetadata(tools);
		expect(getToolSchemaMetadataRevision(tools)).toBe(1);
		expect(estimateToolSchemaTokens(tools, tokenizer)).toBeGreaterThan(first);
		expect(reads).toBe(2);
	});

	it("separates array, tokenizer, and source-revision cache keys", () => {
		let reads = 0;
		const tool = {
			name: "dynamic",
			get description() {
				reads++;
				return "metadata";
			},
			parameters: {},
		};
		const tools = [tool];
		estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 1 });
		estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 1 });
		expect(reads).toBe(1);

		estimateToolSchemaTokens(tools, tokenizer, { sourceRevision: 2 });
		expect(reads).toBe(2);
		estimateToolSchemaTokens([...tools], tokenizer, { sourceRevision: 2 });
		expect(reads).toBe(3);
		estimateToolSchemaTokens(tools, new Tokenizer(), { sourceRevision: 2 });
		expect(reads).toBe(4);
	});
});
