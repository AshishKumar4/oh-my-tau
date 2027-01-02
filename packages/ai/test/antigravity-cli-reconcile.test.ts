import { describe, expect, it } from "bun:test";
import {
	handoffPrompt,
	ledgerDrift,
	ledgerEntries,
	PROMPT_BUDGET_BYTES,
	planTurn,
	type TurnPlan,
	updatePrompt,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { AssistantMessage, Message, UserMessage } from "@oh-my-pi/pi-ai/types";
import { bumpMessageVersion } from "@oh-my-pi/pi-ai/utils/message-version";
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
	it("sees a message its owner rewrote in place once the owner bumps its version", () => {
		const earlier = user("check foo");
		const messages = [earlier, ...turn().slice(1)];
		const ledger = { entries: ledgerEntries(messages) };
		const next = [...messages, user("next")];
		expect(ledgerDrift(next, ledger)).toBeUndefined();
		// Pruning, shaking and stripping images rewrite a message under its identity and bump its version.
		earlier.content = "check bar";
		bumpMessageVersion(earlier);
		expect(ledgerDrift(next, ledger)).toEqual({ rewritten: 1, moved: 0, lastMessage: [] });
	});

	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			foreign: [],
			input: [next],
		});
	});

	it("continues past whatever OMP rewrote of what agy holds, but not past a rollback, a branch switch or another model", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		const resumed: TurnPlan = { kind: "resume", toolResult: undefined, foreign: [], input: [user("next")] };
		// agy keeps its own copy of what it received: an earlier result OMP rewrote in place does not matter.
		const rewritten = turn();
		const sameTurn = { entries: ledgerEntries(rewritten) };
		const result = rewritten[2]!;
		if (result.role === "toolResult") result.content = [{ type: "text", text: "different output" }];
		bumpMessageVersion(result);
		expect(planTurn([...rewritten, user("next")], sameTurn)).toEqual(resumed);
		expect(ledgerDrift([...rewritten, user("next")], sameTurn)).toEqual({ rewritten: 1, moved: 0, lastMessage: [] });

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
	});

	it("starts over after a branch change, which its branch summary tells from a compaction", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		const branchSummary: Message = {
			role: "user",
			content: "The branch left behind read foo.",
			attribution: "agent",
			historyRewriteAt: 10,
			branchSummary: true,
			timestamp: 10,
		};
		// `/tree` onto a branch without agy's last reply: agy holds the turns of the branch the transcript left.
		expect(planTurn([user("check foo"), branchSummary, user("next")], ledger)).toMatchObject({
			kind: "fresh",
			diverged: true,
		});
		const compaction: Message = { ...branchSummary, branchSummary: undefined };
		expect(planTurn([user("check foo"), compaction, user("next")], ledger)).toMatchObject({ kind: "resume" });
	});

	it("syncs what other models and compactions added instead of starting over", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		// Another model answered in between: agy gets those turns as an update, then the new input.
		const other = assistantMessage([{ type: "text", text: "from another model" }], { timestamp: 5 });
		expect(planTurn([...turn(), user("next"), other, user("again")], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			foreign: [user("next"), other],
			input: [user("again")],
		});

		// A compaction after agy's turn replaced it: agy keeps what was compacted, and gets the summary and what
		// followed its turn.
		const summary: UserMessage = { role: "user", content: "SUMMARY", timestamp: 9, historyRewriteAt: 9 };
		const kept = assistantMessage([{ type: "text", text: "kept from before agy's turn" }], { timestamp: 2 });
		const later = assistantMessage([{ type: "text", text: "another model, later" }], { timestamp: 7 });
		const goOn: UserMessage = { ...user("go on"), timestamp: 10 };
		expect(planTurn([summary, kept, later, goOn], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			foreign: [summary, later],
			input: [goOn],
		});
		// A summary older than agy's turn does not explain its loss: the transcript was rolled back.
		const older: UserMessage = { ...summary, historyRewriteAt: 2 };
		expect(planTurn([older, goOn], ledger)).toMatchObject({ kind: "fresh" });
	});

	it("ends a parked call the transcript never answered with an interrupted result", () => {
		const call = assistantMessage([{ type: "toolCall", id: "omp_1", name: "task", arguments: {} }], {
			stopReason: "toolUse",
			timestamp: 4,
		});
		const messages = [...turn(), user("delegate it"), call];
		const ledger = { entries: ledgerEntries(messages), pendingToolCallId: "omp_1" };
		const plan = planTurn([...messages, user("never mind")], ledger);
		expect(plan).toMatchObject({
			kind: "resume",
			toolResult: { toolCallId: "omp_1", toolName: "task", isError: true },
			foreign: [],
			input: [user("never mind")],
		});
	});

	it("updates agy within one prompt, keeping the summary and the newest messages", () => {
		const summary: UserMessage = { role: "user", content: "SUMMARY", timestamp: 9, historyRewriteAt: 9 };
		const replies = Array.from({ length: 40 }, (_, i) =>
			assistantMessage([{ type: "text", text: `reply ${i} ${"x".repeat(6000)}` }], { timestamp: 10 + i }),
		);
		const { blocks, omitted } = updatePrompt([summary, ...replies], [{ type: "text", text: "go on" }]);
		const text = blocks.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(omitted).toBeGreaterThan(0);
		expect(text).toContain("SUMMARY");
		expect(text).toContain("reply 39 ");
		expect(text).not.toContain("reply 0 ");
		expect(Buffer.byteLength(text)).toBeLessThan(PROMPT_BUDGET_BYTES);
		expect(updatePrompt([], [])).toEqual({ blocks: [], omitted: 0, lost: false });
	});

	it("briefs a fresh conversation on restated words instead of counting them as the new input", () => {
		const paste = "p".repeat(PROMPT_BUDGET_BYTES - 20_000);
		const restated: UserMessage = {
			role: "user",
			content: `<user-words>${"w".repeat(60_000)}</user-words>`,
			attribution: "agent",
			restated: true,
			timestamp: 0,
		};
		const brief = handoffPrompt([...turn(), restated, user("and now?")]);
		const texts = brief.blocks.flatMap(block => (block.type === "text" ? [block.text] : []));
		expect(texts.at(-1)).toBe("and now?");
		// Whole, however long: a cut pin or a cut word of the user's would pass for the real one.
		expect(texts.join("")).toContain(String(restated.content));
		expect(brief.omitted).toBe(0);
		// So do those that came while a tool of the reply ran.
		const [asked, reply, toolResult] = turn();
		if (!asked || !toolResult || reply?.role !== "assistant") throw new Error("a turn is a question and its reply");
		const cut = [asked, { ...reply, stopReason: "toolUse" as const }, toolResult, restated, user("and now?")];
		expect(JSON.stringify(handoffPrompt(cut).blocks)).toContain(String(restated.content));
		// Beside an input that leaves no room for them they are left out, and the brief says it does not hold all.
		const crowded = handoffPrompt([...turn(), restated, user(paste)]);
		expect(JSON.stringify(crowded.blocks)).not.toContain("<user-words>");
		expect(crowded.omitted).toBe(1);
	});
});
