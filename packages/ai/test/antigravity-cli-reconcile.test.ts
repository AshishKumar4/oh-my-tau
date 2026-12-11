import { describe, expect, it } from "bun:test";
import { ledgerDrift, ledgerEntries, planTurn, type TurnPlan } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { AssistantMessage, Message, UserMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

/** A finished agy turn: read a file, then answer. */
function turn(): Message[] {
	return [
		user("check foo"),
		assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }], { timestamp: 1 }),
		toolResultMessage("agy_1", "x".repeat(200), { timestamp: 2 }),
		answer([{ type: "text", text: "done" }]),
	];
}

function answer(content: AssistantMessage["content"]): AssistantMessage {
	return assistantMessage(content, { stopReason: "stop", timestamp: 3 });
}

describe("antigravity-cli planTurn", () => {
	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("continues past whatever OMP rewrote of what agy holds, but not past a rollback, a branch switch or another model", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		const resumed: TurnPlan = { kind: "resume", toolResult: undefined, input: [user("next")] };
		// agy keeps its own copy of what it received: a rewritten earlier result does not matter.
		const rewritten = turn();
		rewritten[2] = toolResultMessage("agy_1", "different output", { timestamp: 2 });
		expect(planTurn([...rewritten, user("next")], ledger)).toEqual(resumed);
		expect(ledgerDrift([...rewritten, user("next")], ledger)).toEqual({ rewritten: 1, moved: 0, lastMessage: [] });

		// Nor does a rewrite of its last reply, which the drift names block by block.
		const edited = turn();
		edited[3] = answer([
			{ type: "text", text: "edited" },
			{ type: "text", text: "added" },
		]);
		expect(planTurn([...edited, user("next")], ledger)).toEqual(resumed);
		expect(ledgerDrift([...edited, user("next")], ledger)).toEqual({
			rewritten: 0,
			moved: 0,
			lastMessage: ["changed text #0", "added text #1"],
		});

		// Nor a message OMP adds before it.
		const inserted = [...turn().slice(0, 3), user("a note"), ...turn().slice(3)];
		expect(planTurn([...inserted, user("next")], ledger)).toEqual(resumed);
		expect(ledgerDrift([...inserted, user("next")], ledger)).toEqual({ rewritten: 0, moved: 1, lastMessage: [] });

		const rolledBack = turn().slice(0, 2);
		expect(planTurn([...rolledBack, user("next")], ledger)).toMatchObject({
			kind: "fresh",
			reason: "the transcript no longer holds the last message agy holds",
		});

		// A branch switch puts another reply where agy's was.
		const otherBranch = turn();
		otherBranch[3] = assistantMessage([{ type: "text", text: "the other branch" }], {
			stopReason: "stop",
			timestamp: 4,
		});
		expect(planTurn([...otherBranch, user("next")], ledger)).toMatchObject({ kind: "fresh" });

		const otherModel = [...turn(), user("next"), assistantMessage([{ type: "text", text: "from another model" }])];
		expect(planTurn([...otherModel, user("again")], ledger)).toMatchObject({
			kind: "fresh",
			reason: "assistant message after what agy holds",
		});
	});
});
