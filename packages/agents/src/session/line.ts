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
	| { readonly op: "hold" };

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
			open.set(record.message.id, { message: record.message, standing: "line", at: open.size });
			held = false;
			continue;
		}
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
