/**
 * The session's record of the messages it took, kept in its transcript beside the conversation: what waits in the line,
 * with its changes and pictures, and what went to the agent. Each record is on disk before the client hears of it, so
 * that after a crash every message is in exactly one place: in the conversation, in the line, or in doubt for the user.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord } from "@oh-my-pi/pi-utils";

/** The custom entry of one step of a message's way. */
export const LINE_ENTRY = "agent-line";

/** The version of the record this Omoi writes and reads; a record of another it refuses to read, as it would misread it. */
export const LINE_VERSION = 1;

/** Every message the session takes has a number: the client's, or one of the session's own for one sent without. */
export interface LineMessage {
	readonly id: string;
	readonly text: string;
	readonly images?: readonly ImageContent[];
	readonly kind: "steering" | "followUp";
	/** The client's number, where it gave one: then `id` is the same. */
	readonly submission?: string;
	readonly sentBy?: string;
}

/**
 * One step of a message's way: taken into the line, changed there, taken out by the user, sent to the agent, back in
 * the line as the agent did not take it, in doubt as nothing tells whether the agent has it, and sent again as the
 * user answered so. Its user entry, with the same number, ends its way. The user's stop holds the line until their
 * next message or their answer to send one again.
 */
export type LineRecord =
	| { readonly op: "take"; readonly message: LineMessage }
	| { readonly op: "edit"; readonly id: string; readonly text: string; readonly images?: readonly ImageContent[] }
	| { readonly op: "remove" | "send" | "back" | "doubt" | "again"; readonly id: string }
	| { readonly op: "hold" }
	/**
	 * The program has an input in its conversation: one the session sent (`id`), or one typed in its own window; at
	 * `position` where the program counts its inputs.
	 */
	| { readonly op: "took"; readonly id?: string; readonly position?: number };

/** Where the record and the program's conversation are known to agree: the inputs it took, by id and by place. */
export interface Agreed {
	readonly ids: ReadonlySet<string>;
	/** The last place the program told of an input it took. */
	readonly position?: number;
}

/**
 * What the branch's record knows the program took: each user entry with a number was written as the program took
 * it, and `took` adds where the program counts it.
 */
export function agreed(branch: readonly SessionEntry[]): Agreed {
	const ids = new Set<string>();
	let position: number | undefined;
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "user" && entry.message.submission !== undefined) {
			ids.add(entry.message.submission);
			continue;
		}
		if (entry.type !== "custom" || entry.customType !== LINE_ENTRY) continue;
		const record = lineRecord(entry.data);
		if (record?.op !== "took") continue;
		if (record.id !== undefined) ids.add(record.id);
		if (record.position !== undefined) position = Math.max(position ?? record.position, record.position);
	}
	return { ids, ...(position !== undefined && { position }) };
}

/** Where a message stands that the record holds and the conversation does not. */
export type Standing = "line" | "sent" | "doubt";

export interface Outstanding {
	readonly message: LineMessage;
	readonly standing: Standing;
}

/** What the branch's record holds that its conversation does not, in the order it goes, and whether the line is held. */
export function outstanding(branch: readonly SessionEntry[]): { items: Outstanding[]; held: boolean } {
	const open = new Map<string, { message: LineMessage; standing: Standing; at: number }>();
	let held = false;
	let front = 0;
	// Each message's place is its own, given once: what left the line before it takes none of it.
	let place = 0;
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "user" && entry.message.submission !== undefined) {
			open.delete(entry.message.submission);
			continue;
		}
		if (entry.type !== "custom" || entry.customType !== LINE_ENTRY) continue;
		const record = lineRecord(entry.data);
		if (!record) continue;
		if (record.op === "hold") {
			held = true;
			continue;
		}
		if (record.op === "take") {
			open.set(record.message.id, { message: record.message, standing: "line", at: place++ });
			held = false;
			continue;
		}
		if (record.op === "took") continue;
		const item = open.get(record.id);
		if (!item) continue;
		switch (record.op) {
			case "edit":
				item.message = { ...item.message, text: record.text, images: record.images };
				break;
			case "send":
				item.standing = "sent";
				break;
			case "doubt":
				item.standing = "doubt";
				break;
			case "back":
			case "again":
				// What went to the agent stood first in the line, and goes first again.
				item.standing = "line";
				item.at = --front;
				if (record.op === "again") held = false;
				break;
			default:
				open.delete(record.id);
		}
	}
	const items = [...open.values()].sort((a, b) => a.at - b.at);
	return { items: items.map(({ message, standing }) => ({ message, standing })), held };
}

function lineRecord(data: unknown): LineRecord | undefined {
	if (!isRecord(data) || typeof data.op !== "string") return undefined;
	// A record without a version was written before it had one, in this version's form.
	if (data.v !== undefined && data.v !== LINE_VERSION) {
		throw new Error(
			`This session's record of its messages was written by another version of Omoi (${String(data.v)}); update Omoi to open it.`,
		);
	}
	if (data.op === "took") {
		return {
			op: "took",
			...(typeof data.id === "string" && { id: data.id }),
			...(typeof data.position === "number" && { position: data.position }),
		};
	}
	if (data.op === "take") {
		const message = data.message;
		if (!isRecord(message) || typeof message.id !== "string" || typeof message.text !== "string") return undefined;
		if (message.kind !== "steering" && message.kind !== "followUp") return undefined;
		return {
			op: "take",
			message: {
				id: message.id,
				text: message.text,
				kind: message.kind,
				...(Array.isArray(message.images) && { images: message.images.filter(isImage) }),
				...(typeof message.submission === "string" && { submission: message.submission }),
				...(typeof message.sentBy === "string" && { sentBy: message.sentBy }),
			},
		};
	}
	if (data.op === "hold") return { op: "hold" };
	if (typeof data.id !== "string") return undefined;
	if (data.op === "edit") {
		if (typeof data.text !== "string") return undefined;
		return {
			op: "edit",
			id: data.id,
			text: data.text,
			...(Array.isArray(data.images) && { images: data.images.filter(isImage) }),
		};
	}
	if (data.op === "remove" || data.op === "send" || data.op === "back" || data.op === "doubt" || data.op === "again") {
		return { op: data.op, id: data.id };
	}
	return undefined;
}

function isImage(value: unknown): value is ImageContent {
	return isRecord(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string";
}
