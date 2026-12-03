import { describe, expect, it } from "bun:test";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";

describe("bundled agent parsing", () => {
	it("accepts reviewer findings with or without a design kind", () => {
		const findingValidator = buildOutputValidator(getBundledAgent("reviewer")?.output).validator?.validateSection.get(
			"findings",
		);
		const finding = {
			title: "Reuse parseRef instead of a second parser",
			body: "parseTarget duplicates parseRef; call parseRef and delete the copy.",
			priority: 2,
			confidence: 0.8,
			file_path: "src/ref.ts",
			line_start: 10,
			line_end: 60,
		};

		expect(findingValidator).toBeDefined();
		expect(findingValidator?.(finding).success).toBe(true);
		expect(findingValidator?.({ ...finding, kind: "design" }).success).toBe(true);
		expect(findingValidator?.({ ...finding, kind: "style" }).success).toBe(false);
	});
});
