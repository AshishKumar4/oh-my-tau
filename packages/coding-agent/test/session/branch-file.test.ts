import { describe, expect, it } from "bun:test";
import { branchLines } from "@oh-my-pi/pi-coding-agent/session/branch-file";
import { readTranscriptView } from "@oh-my-pi/pi-coding-agent/session/transcript-file";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Longer than the longest piece the reader holds. */
const HUGE = 20_000_000;

function line(entry: Record<string, unknown>): string {
	return `${JSON.stringify(entry)}\n`;
}

/** A session file whose middle entry is a tool result longer than a piece, and a last line still being written. */
async function writeFile(dir: TempDir): Promise<string> {
	const file = dir.join("huge.jsonl");
	const at = "2026-12-01T00:00:00.000Z";
	await Bun.write(
		file,
		[
			line({ type: "session", version: 3, id: "session", timestamp: at, cwd: dir.path() }),
			line({
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: at,
				message: { role: "user", content: "read the log", timestamp: 1 },
			}),
			line({
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: at,
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "log" } }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "m",
					usage: {},
					stopReason: "toolUse",
					timestamp: 2,
				},
			}),
			line({
				type: "message",
				id: "r1",
				parentId: "a1",
				timestamp: at,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [{ type: "text", text: `LOG-START ${"l".repeat(HUGE)} LOG-END` }],
					isError: false,
					timestamp: 3,
				},
			}),
			line({
				type: "message",
				id: "a2",
				parentId: "r1",
				timestamp: at,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "the log is long" }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "m",
					usage: {},
					stopReason: "stop",
					timestamp: 4,
				},
			}),
			// Still being written.
			'{"type":"message","id":"partial',
		].join(""),
	);
	return file;
}

describe("the branch of a session file", () => {
	it("reads a line longer than a piece by its head, and the whole of it only when asked", async () => {
		using dir = TempDir.createSync("@omp-branch-file-");
		const file = await writeFile(dir);

		const seen: { id: string; type?: string; role?: string; toolName?: string }[] = [];
		let result = "";
		for await (const line of branchLines(file)) {
			seen.push({ id: line.id, type: line.type, role: line.role, toolName: line.toolName });
			const entry = line.entry();
			if (line.id === "r1" && entry?.type === "message" && entry.message.role === "toolResult") {
				const [block] = entry.message.content;
				result = block?.type === "text" ? block.text : "";
			}
		}

		expect(seen).toEqual([
			{ id: "a2", type: "message", role: "assistant", toolName: undefined },
			{ id: "r1", type: "message", role: "toolResult", toolName: "read" },
			{ id: "a1", type: "message", role: "assistant", toolName: undefined },
			{ id: "u1", type: "message", role: "user", toolName: undefined },
		]);
		expect(result.length).toBe(HUGE + "LOG-START  LOG-END".length);
	});

	it("renders such a result within the view's budget, sized as the whole of it", async () => {
		using dir = TempDir.createSync("@omp-branch-file-");
		const file = await writeFile(dir);

		const view = await readTranscriptView(file, {
			budget: 4000,
			detail: "auto",
			turns: undefined,
			window: undefined,
			title: "Transcript",
		});

		expect(view.text.length).toBeLessThanOrEqual(4000);
		expect(view.text).toContain("read the log");
		expect(view.text).toContain("✓20M");
	});
});
