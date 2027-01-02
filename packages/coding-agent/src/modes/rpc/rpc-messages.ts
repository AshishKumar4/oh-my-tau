import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../../session/session-entries";
import type { SessionManager } from "../../session/session-manager";

const DEFAULT_RPC_MESSAGE_PAGE_LIMIT = 100;
const MAX_RPC_MESSAGE_PAGE_LIMIT = 256;
const MAX_RPC_MESSAGE_PAGE_BYTES = 768 * 1024;
const MAX_RPC_MESSAGE_CURSOR_CHARS = 2048;

export const RPC_MESSAGES_PAGE_BUSY_ERROR = "Cannot page messages while the session is changing";
export const RPC_MESSAGES_PAGE_STALE_ERROR = "RPC message cursor is stale";

/** Machine-readable reasons a `get_messages_page` or `get_history_page` request can fail; carried as `code` on the error response. */
export type RpcMessagesPageErrorCode = "session_busy" | "stale_cursor" | "entry_not_found";

/** Paging failure that maps to a structured wire `code`, so clients can react without matching message text. */
export class RpcMessagesPageError extends Error {
	constructor(
		message: string,
		readonly code: RpcMessagesPageErrorCode,
	) {
		super(message);
		this.name = "RpcMessagesPageError";
	}
}

export interface RpcMessageSnapshot {
	sessionId: string;
	leafId: string | null;
	messageCount: number;
}

export interface RpcMessagesPage {
	messages: AgentMessage[];
	nextCursor?: string;
	totalMessages: number;
}

interface RpcMessageCursorPayload extends RpcMessageSnapshot {
	version: 1;
	offset: number;
}

export interface RpcMessagesPageOptions {
	cursor?: string;
	limit?: number;
}

function encodeCursor(snapshot: RpcMessageSnapshot, offset: number): string {
	const payload: RpcMessageCursorPayload = { version: 1, ...snapshot, offset };
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): RpcMessageCursorPayload {
	if (cursor.length === 0 || cursor.length > MAX_RPC_MESSAGE_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(cursor))
		throw new Error("Invalid RPC message cursor");
	const bytes = Buffer.from(cursor, "base64url");
	if (bytes.toString("base64url") !== cursor) throw new Error("Invalid RPC message cursor");
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new Error("Invalid RPC message cursor");
	}
	if (!isRecord(value)) throw new Error("Invalid RPC message cursor");
	const { version, sessionId, leafId, messageCount, offset } = value;
	if (
		version !== 1 ||
		typeof sessionId !== "string" ||
		sessionId.length === 0 ||
		sessionId.length > 256 ||
		!((typeof leafId === "string" && leafId.length > 0 && leafId.length <= 256) || leafId === null) ||
		typeof messageCount !== "number" ||
		!Number.isSafeInteger(messageCount) ||
		messageCount < 0 ||
		typeof offset !== "number" ||
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		offset > messageCount
	)
		throw new Error("Invalid RPC message cursor");
	return { version, sessionId, leafId, messageCount, offset };
}

function sameSnapshot(cursor: RpcMessageCursorPayload, snapshot: RpcMessageSnapshot): boolean {
	return (
		cursor.sessionId === snapshot.sessionId &&
		cursor.leafId === snapshot.leafId &&
		cursor.messageCount === snapshot.messageCount
	);
}

/** Page one stable in-memory message snapshot without crossing the v1 frame budget. */
export function pageRpcMessages(
	messages: readonly AgentMessage[],
	snapshot: RpcMessageSnapshot,
	options: RpcMessagesPageOptions = {},
): RpcMessagesPage {
	if (snapshot.messageCount !== messages.length)
		throw new Error("RPC message snapshot does not match current messages");
	const limit = options.limit ?? DEFAULT_RPC_MESSAGE_PAGE_LIMIT;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RPC_MESSAGE_PAGE_LIMIT)
		throw new Error(`RPC message page limit must be between 1 and ${MAX_RPC_MESSAGE_PAGE_LIMIT}`);
	let offset = 0;
	if (options.cursor !== undefined) {
		const cursor = decodeCursor(options.cursor);
		if (!sameSnapshot(cursor, snapshot))
			throw new RpcMessagesPageError(RPC_MESSAGES_PAGE_STALE_ERROR, "stale_cursor");
		offset = cursor.offset;
	}

	const page: AgentMessage[] = [];
	let pageBytes = 2;
	while (offset + page.length < messages.length && page.length < limit) {
		const message = messages[offset + page.length];
		const messageBytes = Buffer.byteLength(JSON.stringify(message), "utf8") + (page.length === 0 ? 0 : 1);
		if (page.length > 0 && pageBytes + messageBytes > MAX_RPC_MESSAGE_PAGE_BYTES) break;
		page.push(message);
		pageBytes += messageBytes;
	}

	const nextOffset = offset + page.length;
	return {
		messages: page,
		...(nextOffset < messages.length ? { nextCursor: encodeCursor(snapshot, nextOffset) } : {}),
		totalMessages: messages.length,
	};
}

/** Entries a reader of the conversation sees; the others are the session's own bookkeeping. */
const HISTORY_ENTRY_TYPES: Record<SessionEntry["type"], boolean> = {
	message: true,
	custom_message: true,
	compaction: true,
	branch_summary: true,
	model_change: true,
	thinking_level_change: true,
	reset_boundary: true,
	model_usage: false,
	service_tier_change: false,
	sampling_change: false,
	custom: false,
	label: false,
	title_change: false,
	ttsr_injection: false,
	session_init: false,
	mode_change: false,
	credential_pin: false,
};

export function isHistoryEntry(entry: SessionEntry): boolean {
	return HISTORY_ENTRY_TYPES[entry.type] && (entry.type !== "custom_message" || entry.display);
}

const DEFAULT_RPC_HISTORY_PAGE_LIMIT = 50;

export interface RpcHistoryPage {
	/** Oldest first. */
	entries: SessionEntry[];
	leafId: string | null;
	/** Whether older entries precede `entries[0]`. */
	hasMore: boolean;
	/** The walk met `after`: the page is everything newer than it. */
	metAfter?: boolean;
}

/**
 * The newest visible entries of the current branch, down to entry `after`, or those just before entry `before`. Entry ids never change, so
 * pages stay valid while a reply runs, and the walk from the leaf costs the page, not the session. Each entry is as
 * `whole` makes it for its reader (`SessionManager.entryForReader`), and is measured so; without, as the session holds it.
 */
export function pageRpcHistory(
	sessionManager: Pick<SessionManager, "getEntry" | "getLeafId">,
	options: { before?: string; after?: string; limit?: number; whole?: (entry: SessionEntry) => SessionEntry } = {},
): RpcHistoryPage {
	const limit = options.limit ?? DEFAULT_RPC_HISTORY_PAGE_LIMIT;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RPC_MESSAGE_PAGE_LIMIT)
		throw new Error(`RPC history page limit must be between 1 and ${MAX_RPC_MESSAGE_PAGE_LIMIT}`);
	const leafId = sessionManager.getLeafId();
	const before = options.before === undefined ? undefined : sessionManager.getEntry(options.before);
	if (options.before !== undefined && !before)
		throw new RpcMessagesPageError(`Entry ${options.before} not found`, "entry_not_found");
	const entries: SessionEntry[] = [];
	let pageBytes = 0;
	for (let id = before ? before.parentId : leafId; id !== null;) {
		if (id === options.after) return { entries: entries.reverse(), leafId, hasMore: false, metAfter: true };
		const entry = sessionManager.getEntry(id);
		if (!entry) break;
		id = entry.parentId;
		if (!isHistoryEntry(entry)) continue;
		const whole = options.whole?.(entry) ?? entry;
		const entryBytes = Buffer.byteLength(JSON.stringify(whole));
		if (entries.length === limit || (entries.length > 0 && pageBytes + entryBytes > MAX_RPC_MESSAGE_PAGE_BYTES))
			return { entries: entries.reverse(), leafId, hasMore: true };
		entries.push(whole);
		pageBytes += entryBytes;
	}
	return { entries: entries.reverse(), leafId, hasMore: false };
}
