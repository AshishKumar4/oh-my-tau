import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { type ArchiveMessage } from "@oh-my-pi/pi-coding-agent/archive/activity";
import { createArchivePrelude } from "@oh-my-pi/pi-coding-agent/archive/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { readConversation, readConversationEntry } from "@oh-my-pi/pi-coding-agent/session/conversation";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1);

function user(content: string, timestamp: number, extra: Partial<UserMessage> = {}): UserMessage {
	return { role: "user", content, attribution: "user", timestamp, ...extra };
}

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
	timestamp: number,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp,
	};
}

function result(
	toolCallId: string,
	toolName: string,
	text: string,
	timestamp: number,
	details?: unknown,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		details,
		isError: false,
		timestamp,
	};
}

/**
 * A persisted session with every kind of message the conversation layer sorts, written by the session's own writer
 * at the times the messages carry.
 */
async function writeSession(dir: TempDir, inProjectDir = false) {
	setSystemTime(new Date(T0));
	const manager = SessionManager.create(dir.path(), inProjectDir ? undefined : dir.join("sessions"));
	const ids: Record<string, string> = {};
	const at = (time: number) => setSystemTime(new Date(time));
	at(T0);
	ids.rule = manager.appendMessage(user("deploy only on fridays", T0));
	at(T0 + 1);
	manager.appendMessage(
		assistant(
			[
				{ type: "text", text: "Checking the calendar." },
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "calendar.md" } },
			],
			"toolUse",
			T0 + 1,
		),
	);
	at(T0 + 2);
	manager.appendMessage(result("c1", "read", "fridays", T0 + 2));
	at(T0 + 3);
	ids.ended = manager.appendMessage(
		assistant(
			[
				{ type: "thinking", thinking: "the calendar agrees" },
				{ type: "text", text: "Deploys run on fridays now." },
			],
			"stop",
			T0 + 3,
		),
	);
	// Before a compaction is part of the conversation as much as after it.
	manager.appendCompaction("summary of the first day", undefined, ids.ended, 1000);
	at(T0 + DAY);
	manager.appendCustomMessageEntry("async-result", "background job finished", true, undefined, "agent", T0 + DAY);
	at(T0 + DAY + 1);
	manager.appendMessage(user("parent agent steer", T0 + DAY + 1, { attribution: "agent" }));
	at(T0 + DAY + 2);
	manager.appendMessage(user("automatic continue", T0 + DAY + 2, { synthetic: true }));
	at(T0 + DAY + 3);
	manager.appendMessage(user("written by a supervisor", T0 + DAY + 3, { sentBy: "supervisor-session" }));
	at(T0 + DAY + 4);
	ids.interim = manager.appendMessage(
		assistant(
			[
				{ type: "text", text: "Halfway through the migration." },
				{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "make migrate" } },
			],
			"toolUse",
			T0 + DAY + 4,
		),
	);
	at(T0 + DAY + 5);
	manager.appendMessage(result("c2", "bash", "ok", T0 + DAY + 5));
	at(T0 + DAY + 6);
	ids.interjection = manager.appendMessage(user("also keep the logs", T0 + DAY + 6, { steering: true }));
	at(T0 + DAY + 7);
	ids.asking = manager.appendMessage(
		assistant(
			[
				{ type: "text", text: "Two databases would work." },
				{
					type: "toolCall",
					id: "c3",
					name: "ask",
					arguments: { html: '<form><label>Which database?<input name="db"></label></form>' },
				},
			],
			"toolUse",
			T0 + DAY + 7,
		),
	);
	at(T0 + DAY + 8);
	ids.answer = manager.appendMessage(
		result("c3", "ask", "db: postgres", T0 + DAY + 8, {
			answers: [{ name: "db", question: "Which database?", answer: "postgres" }],
		}),
	);
	at(T0 + DAY + 9);
	ids.skill = manager.appendCustomMessageEntry(
		SKILL_PROMPT_MESSAGE_TYPE,
		"EXPANDED SKILL BODY",
		true,
		{ name: "review", path: "/skills/review/SKILL.md", args: "look at auth", lineCount: 1 },
		"user",
		T0 + DAY + 9,
	);
	at(T0 + DAY + 10);
	ids.done = manager.appendMessage(assistant([{ type: "text", text: "Reviewed auth." }], "stop", T0 + DAY + 10));
	// A branch the session left: its words are not on the branch the file selects.
	manager.branch(ids.skill);
	at(T0 + DAY + 11);
	manager.appendMessage(user("abandoned request", T0 + DAY + 11));
	manager.branch(ids.done);
	at(T0 + 2 * DAY);
	ids.last = manager.appendMessage(user("ship it", T0 + 2 * DAY));
	at(T0 + 2 * DAY + 1);
	ids.running = manager.appendMessage(
		assistant(
			[
				{ type: "text", text: "Shipping." },
				{ type: "toolCall", id: "c4", name: "bash", arguments: { command: "ship" } },
			],
			"toolUse",
			T0 + 2 * DAY + 1,
		),
	);
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("expected a session file");
	return { file, ids, id: manager.getSessionId() };
}

describe("conversation layer of a session file", () => {
	afterEach(() => {
		setSystemTime();
	});

	it("holds the user's own words and the answers to them on the selected branch, compacted part included", async () => {
		using dir = TempDir.createSync("@omp-conversation-");
		const { file, ids } = await writeSession(dir);

		const records = await readConversation(file);

		expect(
			records.map(({ kind, entry, text, question, ending }) => ({ kind, entry, text, question, ending })),
		).toEqual([
			{ kind: "user", entry: ids.rule, text: "deploy only on fridays", question: undefined, ending: undefined },
			{ kind: "answer", entry: ids.ended, text: "Deploys run on fridays now.", question: undefined, ending: "turn" },
			// The user wrote while the turn ran: the last text they read before that answered them.
			{
				kind: "answer",
				entry: ids.interim,
				text: "Halfway through the migration.",
				question: undefined,
				ending: "interjected",
			},
			{ kind: "user", entry: ids.interjection, text: "also keep the logs", question: undefined, ending: undefined },
			{
				kind: "answer",
				entry: ids.asking,
				text: "Two databases would work.",
				question: "Which database?",
				ending: "ask",
			},
			{ kind: "user", entry: ids.answer, text: "postgres", question: "Which database?", ending: undefined },
			{ kind: "user", entry: ids.skill, text: "/skill:review look at auth", question: undefined, ending: undefined },
			{ kind: "answer", entry: ids.done, text: "Reviewed auth.", question: undefined, ending: "turn" },
			// The running turn's text answers nothing yet.
			{ kind: "user", entry: ids.last, text: "ship it", question: undefined, ending: undefined },
		]);
	});

	it("follows on from an entry and reads a time window, back only as far as it reaches", async () => {
		using dir = TempDir.createSync("@omp-conversation-");
		const { file, ids } = await writeSession(dir);

		const after = await readConversation(file, { after: ids.answer });
		expect(after.map(record => record.entry)).toEqual([ids.skill, ids.done, ids.last]);

		const window = await readConversation(file, { since: T0 + DAY, until: T0 + DAY + 9 });
		expect(window.map(record => record.entry)).toEqual([ids.interim, ids.interjection, ids.asking, ids.answer]);
	});

	it("reads one message whole by its entry", async () => {
		using dir = TempDir.createSync("@omp-conversation-");
		const { file, ids } = await writeSession(dir);

		expect((await readConversationEntry(file, ids.rule))?.text).toBe("deploy only on fridays");
		expect(await readConversationEntry(file, ids.running)).toBeUndefined();
	});

	it("is what archive.messages and session://<id>/conversation answer, by the same rule", async () => {
		using dir = TempDir.createSync("@omp-conversation-");
		const agentDir = getAgentDir();
		setAgentDir(dir.join("agent"));
		try {
			const { file, id } = await writeSession(dir, true);
			const records = await readConversation(file);
			const tool = { cwd: dir.path(), settings: Settings.isolated() } as unknown as ToolSession;

			const archived = await createArchivePrelude(tool).invoke(
				{ action: "messages", id: file, kinds: ["user", "answer"] },
				{ session: tool, toolCallId: "archive-test" },
			);
			const messages = archived.details as ArchiveMessage[];
			expect(messages.map(({ kind, entry, text, question }) => ({ kind, entry, text, question }))).toEqual(
				records.map(({ kind, entry, text, question }) => ({ kind, entry, text, question: question ?? null })),
			);

			const view = await InternalUrlRouter.instance().resolve(`session://${id}/conversation`, { cwd: dir.path() });
			let at = 0;
			for (const record of records) {
				const found = view.content.indexOf(`· ${record.kind} · ${record.entry}\n`, at);
				expect(found).toBeGreaterThan(at);
				expect(view.content.slice(found)).toContain(record.text);
				at = found;
			}
		} finally {
			setAgentDir(agentDir);
		}
	});
});
