import { describe, expect, it } from "bun:test";
import { ledgerEntries, planTurn } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { Message, UserMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

/** A finished agy turn: read a file, then answer. */
function turn(): Message[] {
	return [
		user("check foo"),
		assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }]),
		toolResultMessage("agy_1", "x".repeat(200)),
		assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
	];
}

describe("antigravity-cli planTurn", () => {
	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("continues past earlier messages OMP rewrote, but not past a changed last reply, a rollback or another model", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		// agy keeps its own copy of what it received: a rewritten earlier result does not matter.
		const rewritten = turn();
		rewritten[2] = toolResultMessage("agy_1", "different output");
		expect(planTurn([...rewritten, user("next")], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [user("next")],
		});

		const edited = turn();
		edited[3] = assistantMessage([{ type: "text", text: "edited" }], { stopReason: "stop" });
		expect(planTurn([...edited, user("next")], ledger)).toMatchObject({
			kind: "fresh",
			reason: "the last message agy holds changed (message 3, assistant)",
		});

		const rolledBack = turn().slice(0, 2);
		expect(planTurn([...rolledBack, user("next")], ledger)).toMatchObject({ kind: "fresh" });

		const otherModel = [...turn(), user("next"), assistantMessage([{ type: "text", text: "from another model" }])];
		expect(planTurn([...otherModel, user("again")], ledger)).toMatchObject({
			kind: "fresh",
			reason: "assistant message after what agy holds",
		});
	});
});
