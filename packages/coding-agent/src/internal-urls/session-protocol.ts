/**
 * Protocol handler for `session://` URLs: read-only access to past conversations
 * (sessions) stored on disk, rendered with the same concise transcript view as
 * `history://`.
 *
 * URL forms:
 * - `session://` — recent sessions for the caller's cwd (id, title, updated, turns).
 * - `session://<id>` — whole transcript of that session, compacted turns included (accepts full id or unique
 *   prefix). Supports `?detail=brief|user:full,call:brief|brief,user:full`, `?budget=<chars>`, and
 *   `?turns=-5|1,3`.
 * - `session://<id>/conversation` — the user's own words and the answers to them, whole, oldest first
 *   (`session/conversation.ts`): `?since=` and `?until=` bound it in time, `?after=<entry>` follows it on from an
 *   entry, `?notices=1` adds the answers to what else started a turn, `?entry=<entry>` reads one message.
 */
import * as fs from "node:fs/promises";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import sessionPromptDoc from "../prompts/internal-urls/session.md" with { type: "text" };
import conversationTemplate from "../prompts/internal-urls/session-conversation.md" with { type: "text" };
import { prompt } from "@oh-my-pi/pi-utils";
import { type ConversationRecord, readConversation, readConversationEntry } from "../session/conversation";
import {
	listAllSessionsForPicker,
	listSessionsForPicker,
	sessionDisplayName,
	type SessionInfo,
} from "../session/session-listing";
import { sessionDirForCwd } from "../session/session-paths";
import { FileSessionStorage } from "../session/session-storage";
import { localMinute, parseTimeWindow } from "../session/time-window";
import { renderTranscriptFile } from "../session/transcript-render-client";
import { transcriptUrlView } from "../session/transcript-view";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
} from "./types";

const LIST_CAP = 30;
/** The query options of `session://<id>/conversation`. */
const CONVERSATION_OPTIONS = ["since", "until", "after", "entry", "notices"];

function formatAge(date: Date): string {
	const sec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
	if (sec < 60) return `${sec}s ago`;
	if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
	if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
	return `${Math.floor(sec / 86400)}d ago`;
}

function matchSession(sessions: readonly SessionInfo[], idQuery: string): SessionInfo | undefined {
	const exact = sessions.find(s => s.id === idQuery);
	if (exact) return exact;
	const lower = idQuery.toLowerCase();
	const prefixed = sessions.filter(s => s.id.toLowerCase().startsWith(lower));
	return prefixed.length === 1 ? prefixed[0] : undefined;
}

async function listProjectSessions(cwd: string): Promise<SessionInfo[]> {
	const storage = new FileSessionStorage();
	const dir = sessionDirForCwd(cwd);
	try {
		await fs.access(dir);
	} catch {
		return [];
	}
	const listing = await listSessionsForPicker(dir, storage, new Set());
	const scanned = await listing.complete;
	return scanned.length > 0 ? scanned : listing.sessions;
}

/** Read-only protocol handler for past conversation transcripts (`session://`). */
export class SessionProtocolHandler implements ProtocolHandler {
	readonly scheme = "session";
	readonly spec: SchemeSpec = {
		backing: "virtual",
		selectors: "lines",
		immutable: false,
	};

	promptDoc(): string {
		return sessionPromptDoc.trim();
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const cwd = context?.cwd ?? process.cwd();
		const targetId = decodeURIComponent(url.rawHost || url.hostname).trim();
		const local = await listProjectSessions(cwd);

		if (!targetId) {
			const lines = ["# Recent Sessions", ""];
			if (local.length === 0) {
				lines.push("No past sessions found for this project.");
			} else {
				lines.push("| id | title | updated |", "|---|---|---|");
				for (const info of local.slice(0, LIST_CAP)) {
					const title = sessionDisplayName(info).replaceAll("|", "\\|");
					lines.push(`| ${info.id} | ${title} | ${formatAge(info.modified)} |`);
				}
				lines.push("", "Read a session transcript with `read session://<id>`.");
			}
			const content = `${lines.join("\n")}\n`;
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
			};
		}

		let found = matchSession(local, targetId);
		if (!found) {
			const allListing = await listAllSessionsForPicker(new FileSessionStorage(), new Set(), getSessionsDir());
			found = matchSession(allListing.sessions, targetId) ?? matchSession(await allListing.complete, targetId);
		}
		if (!found) {
			throw new Error(`Session not found: ${targetId}. List recent project sessions with session://`);
		}

		const title = sessionDisplayName(found);
		const view = url.pathname.replace(/\/+$/, "");
		let content: string;
		if (view === "/conversation") content = await conversationText(url, found, title, context?.signal);
		else if (view === "")
			content = (await renderTranscriptFile(found.path, transcriptUrlView(url, `# ${title} (${found.id})`))).text;
		else throw new Error(`Unknown session:// view "${view}"; use session://<id> or session://<id>/conversation`);
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: found.path,
			notes: [`Session: ${found.id} (${formatAge(found.modified)})`],
		};
	}

	async complete(_query: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const cwd = context?.cwd ?? process.cwd();
		const sessions = await listProjectSessions(cwd);
		return sessions.slice(0, LIST_CAP).map(info => ({
			value: info.id,
			label: sessionDisplayName(info),
			description: formatAge(info.modified),
		}));
	}
}

/**
 * `session://<id>/conversation`: the session's conversation layer, whole, as `?since=`/`?until=`, `?after=` or
 * `?entry=` select it.
 *
 * @throws {Error} on an unknown or malformed option, or `entry` beside another.
 */
async function conversationText(
	url: InternalUrl,
	session: SessionInfo,
	title: string,
	signal: AbortSignal | undefined,
): Promise<string> {
	const options = url.searchParams;
	for (const key of options.keys()) {
		if (!CONVERSATION_OPTIONS.includes(key) || options.getAll(key).length > 1) {
			throw new Error(
				`session://<id>/conversation takes ?since=, ?until=, ?after=, ?notices=1 or ?entry= once each; got "${key}"`,
			);
		}
	}
	const entry = options.get("entry");
	let records: ConversationRecord[];
	if (entry !== null) {
		if ([...options.keys()].length > 1) throw new Error("session://<id>/conversation?entry= reads one message alone");
		const record = await readConversationEntry(session.path, entry, signal);
		records = record ? [record] : [];
	} else {
		const window = parseTimeWindow({
			since: options.get("since") ?? undefined,
			until: options.get("until") ?? undefined,
		});
		const notices = options.get("notices");
		if (notices !== null && notices !== "1") {
			throw new Error(`session://<id>/conversation?notices= takes 1; got "${notices}"`);
		}
		records = await readConversation(session.path, {
			...window,
			after: options.get("after") ?? undefined,
			notices: notices === "1",
			signal,
		});
	}
	return prompt.render(conversationTemplate, {
		title,
		id: session.id,
		entry,
		found: records.length > 0,
		records: records.map(record => ({
			...record,
			kind: record.to === "notice" ? "answer to a notice" : record.kind,
			when: localMinute(record.at),
			asked: record.kind === "answer" ? record.question : undefined,
			answered: record.kind === "user" ? record.question : undefined,
		})),
		users: records.filter(record => record.kind === "user").length,
		answers: records.filter(record => record.kind === "answer").length,
		notices: options.get("notices") === "1",
		last: records.at(-1)?.entry,
	});
}
