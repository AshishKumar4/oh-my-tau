/**
 * The session's record of the messages it took, kept in its transcript beside the conversation: what waits in the line,
 * with its changes and pictures, and what went to the agent. Each record is on disk before the client hears of it, so
 * that after a crash every message is in exactly one place: in the conversation, in the line, or in doubt for the user.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentConversation, HeldInput } from "../agent";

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
	 * The transcript holds the program's saved conversation `conversation` through `cursor`, as its history tells it:
	 * a later reading goes on after it. Without `cursor`, the conversation begins here: a reading takes all of it.
	 */
	| { readonly op: "read"; readonly conversation: string; readonly cursor?: string }
	/**
	 * The program has an input in its conversation: one the session sent (`id`), or one typed in its own window; at
	 * `position` where the program counts its inputs. `text` and `images`: its words and pictures, where the user told
	 * it arrived and its place is not known yet: the next comparison places it by them.
	 */
	| {
			readonly op: "took";
			readonly id?: string;
			readonly position?: number;
			readonly text?: string;
			readonly images?: number;
	  };

/**
 * The data of the record that the transcript holds the program's saved conversation through `cursor`, for an entry
 * of {@link LINE_ENTRY}: what one that makes a transcript of a conversation writes at its end.
 */
export function readRecord(conversation: string, cursor: string): LineRecord & { readonly v: number } {
	return { op: "read", conversation, cursor, v: LINE_VERSION };
}

/**
 * Where the branch's record last read the program's saved conversation `conversation` to: `cursor` undefined for one
 * that began in the transcript before any of it was read; undefined when the record never read it.
 */
export function lastRead(branch: readonly SessionEntry[], conversation: string): { cursor?: string } | undefined {
	let read: { cursor?: string } | undefined;
	for (const entry of branch) {
		const record = readOf(entry);
		if (record?.conversation === conversation) read = record.cursor === undefined ? {} : { cursor: record.cursor };
	}
	return read;
}

function readOf(entry: SessionEntry): Extract<LineRecord, { op: "read" }> | undefined {
	if (entry.type !== "custom" || entry.customType !== LINE_ENTRY) return undefined;
	const record = lineRecord(entry.data);
	return record?.op === "read" ? record : undefined;
}

/** Where the record and the program's conversation are known to agree: the inputs it took, by id and by place. */
export interface Agreed {
	readonly ids: ReadonlySet<string>;
	/** The last place the program told of an input it took. */
	readonly position?: number;
	/** Inputs it took whose place is not known, in the order taken: each is placed by its words. */
	readonly unplaced: readonly Words[];
}

/** An input as the program may hold it without its id: its words and how many pictures. */
export interface Words {
	readonly id: string;
	readonly text: string;
	readonly images: number;
}

/**
 * What the branch's record knows the program took: each user entry with a number was written as the program took
 * it, and `took` adds where the program counts it.
 */
export function agreed(branch: readonly SessionEntry[]): Agreed {
	const ids = new Set<string>();
	let position: number | undefined;
	const unplaced = new Map<string, Words>();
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
		if (record.id === undefined) continue;
		if (record.text !== undefined && record.position === undefined) {
			unplaced.set(record.id, { id: record.id, text: record.text, images: record.images ?? 0 });
		} else if (record.position !== undefined) {
			unplaced.delete(record.id);
		}
	}
	return { ids, ...(position !== undefined && { position }), unplaced: [...unplaced.values()] };
}

/** An input of the program's conversation, with its place where the program counts its inputs. */
export interface ReadInput {
	readonly input: HeldInput;
	readonly position?: number;
}

/**
 * An input the conversation holds after what the record and the conversation agree on, in the conversation's order,
 * as the comparison finds it: one the transcript holds already (`known`), one that was on its way (`arrived`), one the
 * record took without knowing its place (`placed`), or one nobody sent: typed in the program's own window.
 */
export type Settled = { readonly position?: number } & (
	| { readonly known: true }
	| { readonly arrived: string }
	| { readonly placed: string }
	| { readonly typed: HeldInput }
);

/** How the reopened conversation stands to what the record knows was sent. */
export interface Settlement {
	/** One for each input compared, in its order. */
	readonly inputs: readonly Settled[];
	/** What was on its way and the conversation is told to lack. */
	readonly lacking: readonly string[];
	/** What was on its way and nothing tells of. */
	readonly unknown: readonly string[];
}

/**
 * The one comparison of the record with a conversation as it opened again. `read`: the conversation's inputs after
 * what both know, undefined when nothing places them; `ours`: those of them the transcript holds already, in order
 * (see {@link since}). Each is known by its id where the program keeps ids, else by its words: one of ours in order,
 * one the record took without knowing its place, and one that was on its way only where it was the single one.
 */
export function settle(
	read: readonly ReadInput[] | undefined,
	record: Agreed,
	onWay: readonly Words[],
	options: { keepsNumbers: boolean; ours?: readonly HeldInput[] },
): Settlement {
	if (!read) return { inputs: [], lacking: [], unknown: onWay.map(item => item.id) };
	const { keepsNumbers } = options;
	const ours = options.ours ?? [];
	const ourIds = new Set(ours.flatMap(item => (item.id === undefined ? [] : [item.id])));
	let next = 0;
	const waiting = new Map(onWay.map(item => [item.id, item]));
	let byWords = !keepsNumbers && onWay.length === 1 ? onWay[0] : undefined;
	const unplaced = [...record.unplaced];
	const inputs: Settled[] = [];
	for (const { input, position } of read) {
		const at = { ...(position !== undefined && { position }) };
		const ourNext = ours[next];
		if (input.id !== undefined ? ourIds.has(input.id) : ourNext !== undefined && sameWords(input, ourNext)) {
			if (input.id === undefined) next++;
			inputs.push({ known: true, ...at });
			continue;
		}
		if (input.id !== undefined && waiting.has(input.id)) {
			waiting.delete(input.id);
			inputs.push({ arrived: input.id, ...at });
			continue;
		}
		const found = unplaced.findIndex(item =>
			input.id === undefined ? sameWords(input, item) : item.id === input.id,
		);
		const item = found >= 0 ? unplaced.splice(found, 1)[0] : undefined;
		if (item) {
			inputs.push({ placed: item.id, ...at });
			continue;
		}
		if (byWords && input.id === undefined && sameWords(input, byWords)) {
			waiting.delete(byWords.id);
			inputs.push({ arrived: byWords.id, ...at });
			byWords = undefined;
			continue;
		}
		inputs.push({ typed: input, ...at });
	}
	const lacks = keepsNumbers || onWay.length === 1;
	const left = [...waiting.keys()];
	return { inputs, lacking: lacks ? left : [], unknown: lacks ? [] : left };
}

/**
 * The held inputs of a conversation as it opened that the record lacks, each with its place where the program
 * counts: those after the last one both know, by id where the program keeps ids, else by the program's own place.
 * Undefined when the program tells none, or nothing places them.
 */
export function freshInputs(opened: AgentConversation, record: Agreed): ReadInput[] | undefined {
	const held = opened.inputs;
	if (!held) return undefined;
	const from = opened.inputsFrom;
	const placed = held.map((input, index) => ({ input, ...(from !== undefined && { position: from + index }) }));
	const last = held.findLastIndex(input => input.id !== undefined && record.ids.has(input.id));
	if (last >= 0) return placed.slice(last + 1);
	if (from !== undefined)
		return placed.filter(({ position }) => position !== undefined && position > (record.position ?? -1));
	return record.ids.size === 0 && record.position === undefined ? placed : undefined;
}

/**
 * The inputs the transcript holds since it last read the program's conversation, in their order: what a reading
 * after that finds again, where a turn ended before its place was noted. `all`: since the conversation began, for a
 * reading of all of it. One the record took without knowing its place is left: the reading places it.
 */
export function since(branch: readonly SessionEntry[], conversation: string, record: Agreed, all = false): HeldInput[] {
	const unplaced = new Set(record.unplaced.map(item => item.id));
	let held: HeldInput[] = [];
	for (const entry of branch) {
		const read = readOf(entry);
		if (read?.conversation === conversation && (!all || read.cursor === undefined)) {
			held = [];
			continue;
		}
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { content, submission } = entry.message;
		if (submission !== undefined && unplaced.has(submission)) continue;
		const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
		held.push({
			...(submission !== undefined && { id: submission }),
			text: parts.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n"),
			images: parts.filter(part => part.type === "image").length,
		});
	}
	return held;
}

/**
 * Whether the conversation holds the input the record knows the program took last: by its id, else by its place;
 * undefined when nothing tells.
 */
export function holdsInput(opened: AgentConversation, last: { id: string; position?: number }): boolean | undefined {
	const held = opened.inputs;
	if (!held) return undefined;
	if (held.some(input => input.id === last.id)) return true;
	if (last.position !== undefined && opened.inputsFrom !== undefined)
		return opened.inputsFrom + held.length > last.position;
	// A program that keeps ids, or a conversation told whole that holds no input at all, lacks it.
	if (held.some(input => input.id !== undefined) || (opened.inputsFrom === 0 && held.length === 0)) return false;
	return undefined;
}

/** Whether two inputs have the same words and as many pictures. */
function sameWords(held: HeldInput, words: HeldInput): boolean {
	return held.text === words.text && (held.images ?? 0) === (words.images ?? 0);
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
		if (record.op === "took" || record.op === "read") continue;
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
			...(typeof data.text === "string" && { text: data.text }),
			...(typeof data.images === "number" && { images: data.images }),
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
	if (data.op === "read") {
		if (typeof data.conversation !== "string") return undefined;
		return {
			op: "read",
			conversation: data.conversation,
			...(typeof data.cursor === "string" && { cursor: data.cursor }),
		};
	}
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
	return (
		isRecord(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"
	);
}
