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
	/**
	 * The program answered that it does not take the message: its entry stands with the program's words, and the
	 * program's conversation holds nothing of it.
	 */
	| { readonly op: "refused"; readonly id: string }
	| { readonly op: "hold" }
	/**
	 * The input `id` arrived, as the user told or the conversation showed while its turn ran, and the transcript holds
	 * it but not its turn: the next reading finds it, by its record where `entry` tells it, else by its words, and
	 * writes what followed it.
	 */
	| {
			readonly op: "arrived";
			readonly id: string;
			readonly text: string;
			readonly images: number;
			readonly entry?: string;
	  }
	/**
	 * The transcript holds the program's saved conversation `conversation` through `cursor`, as its history tells it:
	 * a later reading goes on after it. Without `cursor`, the conversation begins here: a reading takes all of it.
	 */
	| { readonly op: "read"; readonly conversation: string; readonly cursor?: string }
	/**
	 * The program has an input in its conversation: one the session sent (`id`), or one typed in its own window, the
	 * transcript's user entry just before this one; `entry`: its record in the program's saved conversation, once
	 * known; at `position` where the program counts its inputs. A record with `text` and without a place is an older
	 * form of {@link LineRecord} `arrived`.
	 */
	| {
			readonly op: "took";
			readonly id?: string;
			readonly entry?: string;
			/** The record `entry` is a copy of: the same input, in a conversation copied from another. */
			readonly origin?: string;
			readonly position?: number;
			readonly text?: string;
			readonly images?: number;
	  };

/**
 * The data of the record that the transcript holds the program's saved conversation through `cursor`, for an entry
 * of {@link LINE_ENTRY}: what one that makes a transcript of a conversation writes at its end.
 */
export function readRecord(conversation: string, cursor: string): LineRecord & { readonly v: number } {
	return lineData({ op: "read", conversation, cursor });
}

/** The data of an entry of {@link LINE_ENTRY} for `record`, in this version. */
export function lineData(record: LineRecord): LineRecord & { readonly v: number } {
	return { ...record, v: LINE_VERSION };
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

/**
 * Where the record and the program's conversation are known to agree: the inputs it took, by id, by their records in
 * the program's saved conversation, and by place.
 */
export interface Agreed {
	readonly ids: ReadonlySet<string>;
	readonly entries: ReadonlySet<string>;
	/** The session's inputs by their records in the program's conversation. */
	readonly byEntry: ReadonlyMap<string, string>;
	/** The last place the program told of an input it took. */
	readonly position?: number;
	/** Inputs it took whose record and place are not known, in the order taken: each is found by its words, once. */
	readonly unplaced: readonly Words[];
}

/** An input as the program may hold it without its id: its words and how many pictures, and its record where known. */
export interface Words {
	readonly id: string;
	readonly text: string;
	readonly images: number;
	readonly entry?: string;
}

/**
 * What the branch's record knows the program took: each user entry with a number was written as the program took
 * it, and `took` adds where the program counts it.
 */
export function agreed(branch: readonly SessionEntry[]): Agreed {
	const ids = new Set<string>();
	const entries = new Set<string>();
	const byEntry = new Map<string, string>();
	let position: number | undefined;
	const unplaced = new Map<string, Words>();
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "user" && entry.message.submission !== undefined) {
			ids.add(entry.message.submission);
			continue;
		}
		if (entry.type !== "custom" || entry.customType !== LINE_ENTRY) continue;
		const record = lineRecord(entry.data);
		if (record?.op === "arrived") {
			unplaced.set(record.id, {
				id: record.id,
				text: record.text,
				images: record.images,
				...(record.entry !== undefined && { entry: record.entry }),
			});
			continue;
		}
		if (record?.op !== "took") continue;
		if (record.id !== undefined) ids.add(record.id);
		if (record.entry !== undefined) entries.add(record.entry);
		const owner = record.id ?? (record.origin === undefined ? undefined : byEntry.get(record.origin));
		if (record.entry !== undefined && owner !== undefined) byEntry.set(record.entry, owner);
		if (record.position !== undefined) position = Math.max(position ?? record.position, record.position);
		if (record.id === undefined) continue;
		if (record.text !== undefined && record.position === undefined && record.entry === undefined) {
			unplaced.set(record.id, { id: record.id, text: record.text, images: record.images ?? 0 });
		} else {
			unplaced.delete(record.id);
		}
	}
	return { ids, entries, byEntry, ...(position !== undefined && { position }), unplaced: [...unplaced.values()] };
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
export type Settled = { readonly position?: number } &
	/** `id`: the session's own it was found to be, by its words, where that had an id. */
	(
		| { readonly known: true; readonly id?: string }
		| { readonly arrived: string }
		| { readonly placed: string }
		| { readonly typed: HeldInput }
	);

/**
 * The one comparison of the record with a conversation as it opened again, one input after another, as a reading
 * tells the conversation's inputs after what both know. An input the program keeps a record of (`entry`) is the
 * record's where the record knows that entry or the id it was sent with, and new otherwise, whatever its words: so
 * one typed again after the user went back is new. Only an input the record knows no entry of (`ours`: those the
 * transcript holds without one, in order; see {@link since}), and an input of a program that names none, is known
 * by its words: one of ours in order, one the user said arrived, and one that was on its way only where it was the
 * single one and the program keeps no ids.
 */
export class Comparison {
	readonly #record: Agreed;
	readonly #ours: readonly HeldInput[];
	#next = 0;
	readonly #onWay: number;
	#keepsNumbers: boolean;
	readonly #waiting: Map<string, Words>;
	#byWords: Words | undefined;
	readonly #unplaced: Words[];

	constructor(
		record: Agreed,
		onWay: readonly Words[],
		options: { keepsNumbers: boolean; ours?: readonly HeldInput[] },
	) {
		this.#record = record;
		this.#ours = options.ours ?? [];
		this.#onWay = onWay.length;
		this.#keepsNumbers = options.keepsNumbers;
		this.#waiting = new Map(onWay.map(item => [item.id, item]));
		this.#byWords = !options.keepsNumbers && onWay.length === 1 ? onWay[0] : undefined;
		this.#unplaced = [...record.unplaced];
	}

	/** Where the next input of the conversation, at `position` where the program counts, stands to the record. */
	next(input: HeldInput, position?: number): Settled {
		const at = { ...(position !== undefined && { position }) };
		const record = this.#record;
		if (input.id !== undefined) this.#keepsNumbers = true;
		// One the transcript holds without its turn, known by its record or id.
		const waited = this.#unplaced.findIndex(item =>
			item.entry !== undefined && input.entry !== undefined ? item.entry === input.entry : item.id === input.id,
		);
		const placed = waited >= 0 ? this.#unplaced.splice(waited, 1)[0] : undefined;
		if (placed) return { placed: placed.id, ...at };
		const known =
			(input.entry !== undefined && record.entries.has(input.entry)) ||
			(input.origin !== undefined && record.entries.has(input.origin)) ||
			(input.id !== undefined && record.ids.has(input.id));
		if (known) return { known: true, ...at };
		// Two ids that differ are two inputs; else only the words can tell.
		const ourNext = this.#ours[this.#next];
		if (ourNext !== undefined && (input.id === undefined || ourNext.id === undefined) && sameWords(input, ourNext)) {
			this.#next++;
			return { known: true, ...(ourNext.id !== undefined && { id: ourNext.id }), ...at };
		}
		if (input.id !== undefined && this.#waiting.has(input.id)) {
			this.#waiting.delete(input.id);
			return { arrived: input.id, ...at };
		}
		const found =
			input.id === undefined
				? this.#unplaced.findIndex(item => item.entry === undefined && sameWords(input, item))
				: -1;
		const item = found >= 0 ? this.#unplaced.splice(found, 1)[0] : undefined;
		if (item) return { placed: item.id, ...at };
		const byWords = this.#byWords;
		if (byWords && input.id === undefined && sameWords(input, byWords)) {
			this.#waiting.delete(byWords.id);
			this.#byWords = undefined;
			return { arrived: byWords.id, ...at };
		}
		return { typed: input, ...at };
	}

	/** What was on its way and none of the inputs was: told to be lacking, or unknown. */
	finish(): { lacking: string[]; unknown: string[] } {
		const lacks = this.#keepsNumbers || this.#onWay === 1;
		const left = [...this.#waiting.keys()];
		return { lacking: lacks ? left : [], unknown: lacks ? [] : left };
	}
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
 * The inputs the transcript holds since it last read the program's conversation whose records in it the transcript
 * does not know, in their order: what a reading after that can find again only by its words. `all`: since the
 * conversation began, for a reading of all of it. One the record took without knowing its place is left: the reading
 * places it.
 */
export function since(branch: readonly SessionEntry[], conversation: string, record: Agreed, all = false): HeldInput[] {
	const unplaced = new Set(record.unplaced.map(item => item.id));
	// What the program refused is not in its conversation: no reading finds it there.
	const refused = new Set(
		branch.flatMap(entry => {
			if (entry.type !== "custom" || entry.customType !== LINE_ENTRY) return [];
			const line = lineRecord(entry.data);
			return line?.op === "refused" ? [line.id] : [];
		}),
	);
	let held: (HeldInput & { named?: true })[] = [];
	for (const entry of branch) {
		const read = readOf(entry);
		if (read?.conversation === conversation && (!all || read.cursor === undefined)) {
			held = [];
			continue;
		}
		const took = tookOf(entry);
		// A copy's record of an input the transcript named already: the same input.
		if (took?.origin !== undefined) continue;
		if (took?.entry !== undefined) {
			// Its record in the program's conversation is known: the one of this id, else the typed one just before.
			const index =
				took.id === undefined
					? held.findLastIndex(input => input.id === undefined && !input.named)
					: held.findIndex(input => input.id === took.id);
			const named = held[index];
			if (named) held[index] = { ...named, named: true };
			continue;
		}
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { content, submission } = entry.message;
		if (submission !== undefined && (unplaced.has(submission) || refused.has(submission))) continue;
		const parts = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
		held.push({
			...(submission !== undefined && { id: submission }),
			text: parts.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n"),
			images: parts.filter(part => part.type === "image").length,
		});
	}
	return held.filter(input => !input.named).map(({ named: _named, ...input }) => input);
}

function tookOf(entry: SessionEntry): Extract<LineRecord, { op: "took" }> | undefined {
	if (entry.type !== "custom" || entry.customType !== LINE_ENTRY) return undefined;
	const record = lineRecord(entry.data);
	return record?.op === "took" ? record : undefined;
}

/**
 * The turns of the session's own inputs a crash cut: where the transcript never saw a turn end, no reading of
 * `conversation` follows its input. Read from the branch once.
 */
export class CutTurns {
	readonly #branch: readonly SessionEntry[];
	/** Where each of the session's inputs is in the branch, the last where it is there twice. */
	readonly #inputs = new Map<string, number>();
	/** Where the last reading of the conversation is. */
	readonly #read: number;

	constructor(branch: readonly SessionEntry[], conversation: string) {
		this.#branch = branch;
		let read = -1;
		for (const [index, entry] of branch.entries()) {
			if (entry.type === "message" && entry.message.role === "user" && entry.message.submission !== undefined)
				this.#inputs.set(entry.message.submission, index);
			else if (readOf(entry)?.conversation === conversation) read = index;
		}
		this.#read = read;
	}

	/** What the transcript holds of the turn the input `id` began, up to the next input, where it never saw it end. */
	of(id: string): SessionEntry[] | undefined {
		const at = this.#inputs.get(id);
		if (at === undefined || at < this.#read) return undefined;
		const held: SessionEntry[] = [];
		for (let index = at + 1; index < this.#branch.length; index++) {
			const entry = this.#branch[index];
			if (!entry || (entry.type === "message" && entry.message.role === "user")) break;
			held.push(entry);
		}
		return held;
	}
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
		if (record.op === "took" || record.op === "read" || record.op === "arrived") continue;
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
			...(typeof data.entry === "string" && { entry: data.entry }),
			...(typeof data.origin === "string" && { origin: data.origin }),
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
	if (data.op === "arrived") {
		if (typeof data.id !== "string" || typeof data.text !== "string" || typeof data.images !== "number")
			return undefined;
		return {
			op: "arrived",
			id: data.id,
			text: data.text,
			images: data.images,
			...(typeof data.entry === "string" && { entry: data.entry }),
		};
	}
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
	if (
		data.op === "remove" ||
		data.op === "send" ||
		data.op === "back" ||
		data.op === "doubt" ||
		data.op === "again" ||
		data.op === "refused"
	) {
		return { op: data.op, id: data.id };
	}
	return undefined;
}

function isImage(value: unknown): value is ImageContent {
	return (
		isRecord(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"
	);
}
