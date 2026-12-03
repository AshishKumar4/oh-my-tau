import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { formatTruncationMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

const SPILL_PAGE_BYTES = 32 * 1024;
/** ~104 KB: past the spill page, well within one default 2,000-line page. */
const LINES = Array.from({ length: 400 }, (_, i) => `line-${String(i + 1).padStart(3, "0")} ${"x".repeat(256)}`);

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(c => (c.type === "text" && c.text !== undefined ? [c.text] : [])).join("\n");
}

// Contract: spills never spill again, so one read of a spill — `local://<N>.log` or a legacy
// `artifact://<id>` — returns at most a 32 KiB page across all its ranges, and says where to continue.
describe("spill read page budget", () => {
	let dir: string;
	let tool: ReadTool;

	beforeEach(async () => {
		dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-spill-page-")));
		await Bun.write(path.join(dir, "session", "local", "0.log"), LINES.join("\n"));
		await Bun.write(path.join(dir, "session", "7.bash.log"), LINES.join("\n"));
		const session: ToolSession = {
			cwd: dir,
			hasUI: false,
			getSessionFile: () => path.join(dir, "session.jsonl"),
			getSessionSpawns: () => "*",
			getArtifactsDir: () => path.join(dir, "session"),
			settings: Settings.isolated(),
		};
		tool = new ReadTool(session);
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it.each(["local://0.log", "artifact://7", "local://0.log:raw:1-300", "artifact://7:raw:1-300"])(
		"pages %s at the spill page budget with a continuation",
		async target => {
			const result = await tool.execute("read", { path: target });
			const output = text(result);
			expect(Buffer.byteLength(output)).toBeLessThanOrEqual(SPILL_PAGE_BYTES + 1024);
			expect(output).toContain("line-001 ");
			expect(output).not.toContain("line-400 ");
			const truncation = result.details?.meta?.truncation;
			if (!truncation) throw new Error(`Expected a continuation for ${target}`);
			expect(formatTruncationMetaNotice(truncation)).toMatch(/32\.0KB limit\)\. Use :\d+- to continue/);
		},
	);

	it("shares one spill page across disjoint ranges and continues with the rest of the selection", async () => {
		const output = text(await tool.execute("read", { path: "local://0.log:1-150,250-400" }));
		expect(Buffer.byteLength(output)).toBeLessThanOrEqual(SPILL_PAGE_BYTES + 1024);
		expect(output).not.toContain("line-250 ");
		expect(output).toMatch(/Use local:\/\/0\.log:\d+-150,250-400 to continue/);
	});
});
