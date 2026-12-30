/**
 * The one tool of a supervisor (SUPERVISOR-BUILD.md 4): look at the owned sessions, read their conversation, keep the
 * ledger of what each was asked and claims, and say something into one as if the owner had typed it, which the session
 * lets in or refuses.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import superviseDescription from "../prompts/tools/supervise.md" with { type: "text" };
import { parseTimeWindow } from "../session/time-window";
import { ToolError } from "../tools/tool-errors";
import type { Supervisor } from "./supervisor";

const superviseSchema = type({
	action: type("'status' | 'read' | 'note' | 'say'").describe(
		"status: the owned sessions and ledgers in short; read: one's conversation; note: change its ledger; say: write into it",
	),
	"session?": type("string").describe("an owned session, by its title or id (read, note, say; status of one item)"),
	"item?": type("string").describe(
		"the ledger item, by your short name for it (say proof and correct; status: it whole)",
	),
	"notes?": type({
		item: type("string").describe("the ledger item, by your short name for it"),
		"request?": type("string").describe("the owner's own words that ask for the item, exactly (a new item)"),
		"claim?": type("string").describe("what the session says of the item, its own words exactly"),
		"proof?": type("string").describe("what you saw yourself that bears the claim out"),
		"close?": type("string").describe("settle the item, with why: done and proven, withdrawn, replaced"),
		"merge?": type("string").describe("fold the item into this other item, the same request"),
	})
		.array()
		.describe("the changes, one for each item, in one call (note)"),
	"kind?": type("'status' | 'reground' | 'continue' | 'proof' | 'correct'").describe("what you say (say)"),
	"text?": type("string").describe("the message, in your own words and the owner's manner (say)"),
	"quote?": type("string").describe("the owner's own words, exactly, that a correction rests on (say correct)"),
	"checked?": type("boolean").describe(
		"the correction still holds against the owner's later words the tool showed you (say correct)",
	),
	"since?": type("string").describe("from when: an age (90m, 36h, 8d), a time of day (20:20), or an ISO date (read)"),
	"until?": type("string").describe("until when, as since (read)"),
	"limit?": type("number").describe("the newest this many messages (read; default 20 without a time)"),
});

export class SuperviseTool implements AgentTool<typeof superviseSchema> {
	readonly name = "supervise";
	readonly label = "Supervise";
	readonly description = superviseDescription;
	readonly parameters = superviseSchema;
	readonly strict = false;
	readonly approval = (args: unknown): ToolApprovalDecision =>
		typeof args === "object" && args !== null && "action" in args && args.action === "say" ? "write" : "read";
	readonly summary = "Look at, keep the ledger of, and speak into the sessions this supervisor owns";
	readonly #supervisor: Supervisor;

	constructor(supervisor: Supervisor) {
		this.#supervisor = supervisor;
	}

	async execute(_id: string, params: typeof superviseSchema.infer): Promise<AgentToolResult> {
		const text = await this.#run(params);
		return { content: [{ type: "text", text }] };
	}

	#run(params: typeof superviseSchema.infer): Promise<string> | string {
		if (params.action === "status") {
			if (params.item !== undefined && !params.session) throw new ToolError("Name the session the item is of.");
			return this.#supervisor.status(params.session, params.item);
		}
		const session = params.session;
		if (!session) throw new ToolError(`Name the session to ${params.action}.`);
		if (params.action === "read") {
			const window = parseTimeWindow({ since: params.since, until: params.until }, this.#supervisor.now);
			return this.#supervisor.read(session, { ...window, limit: params.limit });
		}
		if (params.action === "note") return this.#supervisor.note(session, params.notes ?? []);
		if (!params.kind)
			throw new ToolError("Say what kind of message it is: status, reground, continue, proof or correct.");
		const { quote, item, checked } = params;
		return this.#supervisor.say(session, params.kind, params.text, { quote, item, checked });
	}
}
