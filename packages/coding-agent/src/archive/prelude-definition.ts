import { type } from "@oh-my-pi/omptype";
import { shortenPath } from "../utils/render-utils";
import { ToolError } from "../tools/tool-errors";
import type { HostEvalPreludeDefinition } from "../eval/preludes";
import archiveDocumentation from "../prompts/tools/archive.md" with { type: "text" };
import { parseTimeWindow } from "../session/time-window";
import type { ToolSession } from "../tools";
import { resolveToCwd } from "../tools/path-utils";
import { cfgArchiveEnabled } from "../tools/settings";
import type { TranscriptRegexFlags } from "@oh-my-pi/pi-natives";
import {
	type ActivityScope,
	archiveCalls,
	archiveConversation,
	archiveGrep,
	archiveMessages,
	archiveStats,
	isConversationRead,
} from "./activity";
import {
	type ArchiveView,
	archiveProjects,
	archivePrompts,
	archiveRecaps,
	archiveSearch,
	archiveSession,
	archiveSessions,
} from "./archive";
import { archiveTranscript } from "./transcript";
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import archiveJavascript from "./prelude.js" with { type: "text" };
import archivePython from "./prelude.py" with { type: "text" };
import archiveDeclarations from "./code-mode-declarations.txt" with { type: "text" };

/** Listing size when a call omits `limit`. */
const DEFAULT_LIMIT = 20;
/** Characters of a transcript rendering when a call omits `budget`: about a thousand tokens. */
const DEFAULT_TRANSCRIPT_BUDGET = 4000;

const limit = "1 <= number.integer <= 500";
/** Records an activity view may return: they are built for analysis, so far more than a listing shows. */
const recordLimit = "1 <= number.integer <= 10000";
const project = "string > 0";
const pattern = "string > 0";
const tools = "string > 0 | (string > 0)[]";
const windowed = { "since?": "string > 0", "until?": "string > 0", "+": "reject" } as const;
const scoped = { "project?": project, "limit?": limit, ...windowed } as const;
const detailLevel = type("'auto' | 'omit' | 'brief' | 'normal' | 'full'");
const callFilter = {
	"tool?": tools,
	"match?": pattern,
	"result?": pattern,
	"error?": "boolean",
	"flags?": "string",
	"project?": project,
	"subagents?": "boolean",
} as const;

const paramsSchema = type({ action: "'projects'", "limit?": limit, ...windowed })
	.or({ action: "'sessions' | 'recaps'", ...scoped })
	.or({ action: "'session'", id: "string > 0", "limit?": limit, "+": "reject" })
	.or({ action: "'prompts'", "query?": "string > 0", ...scoped })
	.or({ action: "'search'", query: "string > 0", ...scoped })
	.or({ action: "'calls'", ...callFilter, "limit?": recordLimit, ...windowed })
	.or({
		action: "'grep'",
		pattern,
		"sources?": type("'user' | 'assistant' | 'thinking' | 'args' | 'result'").array().atLeastLength(1),
		"tool?": tools,
		"flags?": "string",
		"project?": project,
		"subagents?": "boolean",
		"limit?": recordLimit,
		...windowed,
	})
	.or({
		action: "'stats'",
		"by?": "'tool' | 'day' | 'model' | 'version' | 'project' | 'session'",
		...callFilter,
		"limit?": limit,
		...windowed,
	})
	.or({
		action: "'messages'",
		id: "string > 0",
		// The conversation's kinds come from another reader than the transcript's records.
		"kinds?": type("'user' | 'assistant' | 'thinking' | 'call' | 'result'")
			.array()
			.atLeastLength(1)
			.or(type("'user' | 'answer'").array().atLeastLength(1)),
		"limit?": recordLimit,
		...windowed,
	})
	.or({
		action: "'transcript'",
		id: "string > 0",
		"budget?": "500 <= number.integer <= 1000000",
		"detail?": detailLevel.or({
			"user?": detailLevel,
			"assistant?": detailLevel,
			"thinking?": detailLevel,
			"call?": detailLevel,
			"result?": detailLevel,
			"+": "reject",
		}),
		"turns?": type("number.integer").or(type(["number.integer", "number.integer"])),
		...windowed,
	});

type ArchiveParams = typeof paramsSchema.infer;

/**
 * Regex flags of the grep tool's dialect: `i` ignores case, `s` lets `.` and matches cross newlines; `m` is always on.
 *
 * @throws {ToolError} when the flags hold any other letter.
 */
function regexFlags(flags: string | undefined): TranscriptRegexFlags {
	const letters = flags ?? "";
	if (!/^[ims]*$/.test(letters)) throw new ToolError(`archive flags may hold only i, m, and s; got "${letters}"`);
	return { ignoreCase: letters.includes("i"), dotAll: letters.includes("s") };
}

function toolList(tool: string | string[] | undefined): string[] | undefined {
	return typeof tool === "string" ? [tool] : tool;
}

async function archiveView(params: ArchiveParams, cwd: string, signal?: AbortSignal): Promise<ArchiveView<unknown>> {
	// A session id prefix as given, or a `.jsonl` transcript path resolved against the cwd.
	const ref = (id: string) => (id.endsWith(".jsonl") ? resolveToCwd(id, cwd) : id);
	// A transcript is bounded by its character budget, not a record limit.
	if (params.action === "transcript") {
		const budget = params.budget ?? DEFAULT_TRANSCRIPT_BUDGET;
		return archiveTranscript(ref(params.id), {
			budget,
			detail: params.detail ?? "auto",
			turns: params.turns,
			window: parseTimeWindow(params),
			signal,
		});
	}
	const count = params.limit ?? DEFAULT_LIMIT;
	if (params.action === "projects") return archiveProjects(count, parseTimeWindow(params));
	if (params.action === "session") return archiveSession(ref(params.id), count);
	if (params.action === "messages") {
		const read = { window: parseTimeWindow(params), limit: count, signal };
		return isConversationRead(params.kinds)
			? archiveConversation(ref(params.id), { kinds: params.kinds, ...read })
			: archiveMessages(ref(params.id), { kinds: params.kinds, ...read });
	}
	// Omitted `project` means the session's own working directory, `"*"` every project, anything else a path.
	const scope = (): ActivityScope => ({
		cwd: params.project === "*" ? undefined : params.project === undefined ? cwd : resolveToCwd(params.project, cwd),
		window: parseTimeWindow(params),
		limit: count,
		subagents: "subagents" in params && params.subagents === true,
	});
	switch (params.action) {
		case "sessions":
			return archiveSessions(scope());
		case "prompts":
			return archivePrompts(params.query, scope());
		case "search":
			return archiveSearch(params.query, scope());
		case "recaps":
			return archiveRecaps(scope());
		case "grep": {
			const sources = params.sources ?? ["user", "assistant", "thinking", "args", "result"];
			const options = { sources, tools: toolList(params.tool) };
			return archiveGrep(params.pattern, regexFlags(params.flags), options, scope(), signal);
		}
	}
	const filter = { tools: toolList(params.tool), args: params.match, result: params.result, error: params.error };
	if (params.action === "calls") return archiveCalls(filter, regexFlags(params.flags), scope(), signal);
	return archiveStats(params.by ?? "tool", filter, regexFlags(params.flags), scope(), signal);
}

/** Status-tree line for a completed archive call: `archive.search("retry")`, `archive.sessions(*)`. */
function describeArchiveCall(parameters: unknown): string | undefined {
	const parsed = paramsSchema(parameters);
	if (parsed instanceof type.errors) return undefined;
	let arg = "";
	if ("id" in parsed) arg = parsed.id;
	else if (parsed.action === "grep") arg = JSON.stringify(parsed.pattern);
	else if (parsed.action === "stats") arg = parsed.by ?? "tool";
	else if ((parsed.action === "search" || parsed.action === "prompts") && parsed.query) {
		arg = JSON.stringify(parsed.query);
	} else if ("project" in parsed && parsed.project) arg = shortenPath(parsed.project);
	return `archive.${parsed.action}(${arg})`;
}

/**
 * Create the read-only archive prelude: prompt history, recent projects, past
 * sessions, recaps, session search, and tool-call activity.
 */
export function createArchivePrelude(session: ToolSession): HostEvalPreludeDefinition {
	return {
		name: "archive",
		documentation: archiveDocumentation,
		javascript: archiveJavascript,
		python: archivePython,
		exports: ["archive"],
		codeModeDeclarations: archiveDeclarations,
		approval: "read",
		enabled: () => cfgArchiveEnabled.get(session.settings) === true,
		invoke: async (parameters, context) => {
			const parsed = paramsSchema(parameters);
			if (parsed instanceof type.errors)
				throw new ToolError(`archive received invalid arguments: ${parsed.summary}`);
			const view = await archiveView(parsed, session.cwd, context.signal);
			return { content: [{ type: "text", text: view.text }], details: view.records };
		},
		status: describeArchiveCall,
	};
}
