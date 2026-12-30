/**
 * The one tool of a supervisor (SUPERVISOR-BUILD.md 4): look at the owned sessions, read their conversation, and say
 * something into one as if the owner had typed it.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import superviseDescription from "../prompts/tools/supervise.md" with { type: "text" };
import { parseTimeWindow } from "../session/time-window";
import { ToolError } from "../tools/tool-errors";
import type { Supervisor } from "./supervisor";

const superviseSchema = type({
	action: type("'status' | 'read' | 'say'").describe(
		"status: the owned sessions; read: one's conversation; say: write into one",
	),
	"session?": type("string").describe("an owned session, by its title or id (read, say)"),
	"kind?": type("'status' | 'reground' | 'continue' | 'correct'").describe("what you say (say)"),
	"text?": type("string").describe("the message, in the owner's manner (say; not for reground)"),
	"quote?": type("string").describe("the owner's own words, exactly, that a correction rests on (say correct)"),
	"since?": type("string").describe("from when: an age (90m, 36h, 8d) or an ISO date (read)"),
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
	readonly summary = "Look at, read and speak into the sessions this supervisor owns";
	readonly #supervisor: Supervisor;

	constructor(supervisor: Supervisor) {
		this.#supervisor = supervisor;
	}

	async execute(_id: string, params: typeof superviseSchema.infer): Promise<AgentToolResult> {
		const text = await this.#run(params);
		return { content: [{ type: "text", text }] };
	}

	#run(params: typeof superviseSchema.infer): Promise<string> | string {
		if (params.action === "status") return this.#supervisor.status();
		const session = params.session;
		if (!session) throw new ToolError(`Name the session to ${params.action}.`);
		if (params.action === "read") {
			const window = parseTimeWindow({ since: params.since, until: params.until });
			return this.#supervisor.read(session, { ...window, limit: params.limit });
		}
		if (!params.kind) throw new ToolError("Say what kind of message it is: status, reground, continue or correct.");
		return this.#supervisor.say(session, params.kind, params.text, params.quote);
	}
}
