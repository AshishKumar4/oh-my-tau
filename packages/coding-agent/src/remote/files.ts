/**
 * The files of this computer, for a client that shows them: what a folder holds, a file's bytes, whether the paths a
 * conversation names are there, and a word when what a client shows changes. Read only. A client may type in the
 * user's terminals already, so reading as the user grants nothing new; a path is still resolved here, once, and what
 * goes wrong is told in plain words.
 *
 *   client {id, op:"list", path, base?}        hub {t:"list", id, path, entries, more?}, in pieces, the last without
 *                                              `more`; an entry is {name, kind, size, mtime, link?}
 *   client {id, op:"read", path, base?, have?, part?}
 *                                              hub {t:"read", id, path, kind, size, mtime, mark, same?, at?, end?}, then the
 *                                              bytes as {t:"read", id, at, data, end?}, base64, in order; `have` is the
 *                                              {size, mtime} a client keeps, and `same` says they still hold: no bytes
 *                                              follow. `mark` is another once the file is another or was written to.
 *                                              `part` is {mark, at}, the first `at` bytes of a read that broke off:
 *                                              while the mark holds, the head says `at` too, and the bytes go on there.
 *                                              A folder is answered {t:"read", id, path, kind:"folder", end}.
 *   client {id, op:"read", most, path, base? | pid, entry, index}   a picture, in a file or of an entry, as WebP with
 *                                              its longer side at most `most` pixels, answered as a file is
 *   client {id, op:"stop", read}               gives up the list or read of that id
 *   client {id, op:"stat", paths, base?}       {files: [{path, kind, size, mtime} | null]}, null where nothing is
 *   client {id, op:"watch", path, base?}       {path, kind, size, mtime}; then {t:"changed", path, kind?, size?,
 *                                              mtime?} as it changes, without `kind` once it is gone, until
 *   client {id, op:"unwatch", path}            with the `path` the watch answered
 *   hub    {t:"list" | "read", id, error}      instead, at any point
 *
 * `path` is absolute, `~/…`, or relative to the absolute `base`; what is answered is the path it resolved to. `kind` is
 * `file`, `folder`, or `other` (a device, a socket, a link that leads nowhere); `mtime` is epoch milliseconds, with
 * their fractions. A list and a read go in pieces of their own stream, one at a time at the pace of the line: a word,
 * a keystroke's screen or a message never waits behind a file (`outbox.ts`).
 */
import type { Stats } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import { expandTilde, isEacces, isEnoent, isEnotdir, isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import { PIECE } from "./outbox";
import { drawPicture, pictureAt, pictureIn } from "./picture";
import { isCount } from "./view";

type Json = Record<string, unknown>;

export type Kind = "file" | "folder" | "other";

export interface Facts {
	kind: Kind;
	size: number;
	mtime: number;
}

export interface Entry extends Facts {
	name: string;
	/** A symbolic link, with the facts of where it leads. */
	link?: true;
}

/** Bytes of a piece: their base64 and the frame around it stay within a {@link PIECE}. */
export const PIECE_BYTES = Math.floor((PIECE - 256) / 4) * 3;

/** Entries looked at together: a folder of thousands starts to arrive before all of them are read. */
const STAT_AT_ONCE = 256;

/** A change is told once it settled this long: a file written in many writes is told once. */
const SETTLE_MS = 150;

/** The transport the files go out on, as a client of the hub has it. */
export interface FilesLink {
	/** `sent` is called once the frame is on its way, unless the connection ends before. */
	send(frame: Json, sent?: () => void): void;
	/** Whether the transport takes more now. */
	flowing(): boolean;
	/** A whole entry of a session the client has open, whose pictures it reads. */
	entry(pid: number, id: string): Promise<Json | undefined>;
}

function factsOf(stat: Stats): Facts {
	return {
		kind: stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other",
		size: stat.size,
		mtime: stat.mtimeMs,
	};
}

/** Which file it is, and as of when: nobody sets the time of a change, unlike a file's `mtime`. */
function markOf(stat: Stats): string {
	return `${stat.dev}.${stat.ino}.${stat.ctimeMs}`;
}

/** What went wrong with a path, as the user reads it. */
function plain(error: unknown): string {
	if (isEnoent(error) || isEnotdir(error)) return "Nothing is at this path";
	if (isEacces(error)) return "You may not read it";
	if (error instanceof Error) return error.message;
	return String(error);
}

/** Bytes read at a time to compare what a file has now with what went out. */
const HASHED_BYTES = 1 << 20;

/** A file that became another while it went out: what the client has of it is of both. */
class Changed extends Error {
	constructor() {
		super("It changed while it was read");
	}
}

/** A digest of the first `size` bytes the file has now; of fewer when it is shorter. */
async function beginning(handle: fs.promises.FileHandle, size: number, signal: AbortSignal): Promise<string> {
	const hash = new Bun.CryptoHasher("sha256");
	const buffer = Buffer.alloc(Math.min(HASHED_BYTES, size));
	for (let at = 0; at < size;) {
		signal.throwIfAborted();
		const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - at), at);
		if (bytesRead === 0) break;
		hash.update(buffer.subarray(0, bytesRead));
		at += bytesRead;
	}
	return hash.digest("hex");
}

/** The path a client names, resolved once: `~/…` in this user's home, a relative one in `base`, links followed. */
export async function resolvePath(named: unknown, base: unknown): Promise<string> {
	if (typeof named !== "string" || !named) throw new Error("Name a path");
	const expanded = expandTilde(named);
	if (!path.isAbsolute(expanded) && (typeof base !== "string" || !path.isAbsolute(expandTilde(base))))
		throw new Error("Name the folder it is in");
	const whole = path.isAbsolute(expanded) ? expanded : path.resolve(expandTilde(base as string), expanded);
	return fs.promises.realpath(whole);
}

/** A file or folder a client shows: it hears when it changes, or goes. */
class Watch {
	readonly #path: string;
	readonly #told: (facts: Facts | undefined) => void;
	readonly #watcher: fs.FSWatcher;
	#facts: Facts | undefined;
	#timer: NodeJS.Timeout | undefined;
	#closed = false;
	/** Clients watch a path once for each thing that shows it. */
	count = 1;

	constructor(where: string, facts: Facts, told: (facts: Facts | undefined) => void) {
		this.#path = where;
		this.#facts = facts;
		this.#told = told;
		// A file is watched in its folder: a program that saves by writing anew and renaming leaves the old one's watch
		// on nothing.
		const name = facts.kind === "folder" ? undefined : path.basename(where);
		this.#watcher = fs.watch(name ? path.dirname(where) : where, { persistent: false }, (_event, changed) => {
			if (name === undefined || changed === null || changed === name) this.#soon();
		});
		this.#watcher.on("error", () => this.#soon());
		// What changed between the facts and the watch.
		void this.#look(true);
	}

	#soon(): void {
		if (this.#closed) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.#look(), SETTLE_MS);
	}

	async #look(isFirst = false): Promise<void> {
		const facts = await fs.promises.stat(this.#path).then(factsOf, () => undefined);
		if (this.#closed) return;
		// What a folder holds changes without its own facts changing: it is told at every change.
		const before = this.#facts;
		if (
			(isFirst || facts?.kind !== "folder") &&
			facts?.kind === before?.kind &&
			facts?.size === before?.size &&
			facts?.mtime === before?.mtime
		)
			return;
		this.#facts = facts;
		this.#told(facts);
	}

	close(): void {
		this.#closed = true;
		clearTimeout(this.#timer);
		this.#watcher.close();
	}
}

/** The files one client of the hub reads and watches. */
export class Files {
	readonly #link: FilesLink;
	/** Lists and reads that go on, by the id of their request. */
	readonly #jobs = new Map<string, AbortController>();
	readonly #watches = new Map<string, Watch>();
	/** Watches whose path is still looked at, each by the path asked for: `unwatch` and a closed link give them up. */
	readonly #looking = new Set<{ named: string; givenUp: boolean }>();
	/** Where the paths watched led, by the path asked for. */
	readonly #led = new Map<string, string>();
	#drained = Promise.withResolvers<void>();
	#closed = false;

	constructor(link: FilesLink) {
		this.#link = link;
	}

	/** Whether this is a request of the files; it is answered. */
	receive(request: Json): boolean {
		switch (request.op) {
			case "list":
				void this.#job(request, (id, signal) => this.#list(id, request, signal));
				return true;
			case "read":
				void this.#job(request, (id, signal) =>
					request.most === undefined ? this.#read(id, request, signal) : this.#picture(id, request, signal),
				);
				return true;
			case "stop":
				this.#jobs.get(String(request.read))?.abort();
				this.#answer(request, async () => ({}));
				return true;
			case "stat":
				this.#answer(request, () => this.#stat(request));
				return true;
			case "watch":
				this.#answer(request, () => this.#watch(request));
				return true;
			case "unwatch":
				this.#answer(request, async () => this.#unwatch(request));
				return true;
			default:
				return false;
		}
	}

	/** The transport takes more: pieces that waited go on. */
	drained(): void {
		this.#drained.resolve();
		this.#drained = Promise.withResolvers<void>();
	}

	close(): void {
		this.#closed = true;
		for (const job of this.#jobs.values()) job.abort();
		this.#jobs.clear();
		for (const watch of this.#watches.values()) watch.close();
		this.#watches.clear();
		this.#led.clear();
	}

	#answer(request: Json, run: () => Promise<unknown>): void {
		const { id } = request;
		run().then(
			data => this.#link.send({ t: "result", id, data }),
			error => this.#link.send({ t: "result", id, error: plain(error) }),
		);
	}

	/** A list or read, which `stop` gives up; a second one of the same id takes the place of the first. */
	async #job(request: Json, run: (id: unknown, signal: AbortSignal) => Promise<void>): Promise<void> {
		const { id } = request;
		const key = String(id);
		this.#jobs.get(key)?.abort();
		const job = new AbortController();
		this.#jobs.set(key, job);
		try {
			await run(id, job.signal);
		} catch (error) {
			if (job.signal.aborted) return;
			const changed = error instanceof Changed ? { changed: true } : {};
			this.#link.send({ t: request.op, id, error: plain(error), ...changed });
		} finally {
			if (this.#jobs.get(key) === job) this.#jobs.delete(key);
		}
	}

	/**
	 * Sends a piece of the stream of `id`, and settles once the next may go: this one left the transport's order, and
	 * the transport takes more. So a stream has one piece waiting at most, and all else goes before the rest of it.
	 */
	async #piece(frame: Json, signal: AbortSignal): Promise<void> {
		if (signal.aborted || this.#closed) throw new Error("Given up");
		const sent = Promise.withResolvers<void>();
		this.#link.send(frame, sent.resolve);
		await untilAborted(signal, sent.promise);
		while (!this.#link.flowing()) await untilAborted(signal, this.#drained.promise);
	}

	async #list(id: unknown, request: Json, signal: AbortSignal): Promise<void> {
		const where = await resolvePath(request.path, request.base);
		const names = await fs.promises.readdir(where);
		let entries: Entry[] = [];
		let chars = 0;
		let first = true;
		const flush = async (more: boolean) => {
			await this.#piece(
				{ t: "list", id, ...(first ? { path: where } : {}), entries, ...(more ? { more } : {}) },
				signal,
			);
			first = false;
			entries = [];
			chars = 0;
		};
		for (let at = 0; at < names.length; at += STAT_AT_ONCE) {
			const some = await Promise.all(names.slice(at, at + STAT_AT_ONCE).map(name => entryOf(where, name)));
			for (const entry of some) {
				if (!entry) continue;
				const length = JSON.stringify(entry).length + 1;
				if (chars + length > PIECE - 256 && entries.length > 0) await flush(true);
				entries.push(entry);
				chars += length;
			}
		}
		await flush(false);
	}

	async #read(id: unknown, request: Json, signal: AbortSignal): Promise<void> {
		const where = await resolvePath(request.path, request.base);
		// Looked at before it is opened: opening a pipe would wait for whoever writes to it.
		const facts = factsOf(await fs.promises.stat(where));
		if (facts.kind === "folder")
			return this.#piece({ t: "read", id, path: where, kind: "folder", end: true }, signal);
		if (facts.kind !== "file") throw new Error("It is not a file");
		const handle = await fs.promises.open(where, "r");
		try {
			const opened = await handle.stat();
			const { size, mtime } = factsOf(opened);
			const mark = markOf(opened);
			const have = isRecord(request.have) ? request.have : undefined;
			const same = have?.size === size && have?.mtime === mtime;
			const part = isRecord(request.part) ? request.part : undefined;
			const from = part?.mark === mark && isCount(part.at) && part.at < size ? part.at : 0;
			const head = {
				t: "read",
				id,
				path: where,
				kind: "file",
				size,
				mtime,
				mark,
				...(from > 0 ? { at: from } : {}),
			};
			if (same || size === 0) return this.#piece({ ...head, ...(same ? { same } : {}), end: true }, signal);
			await this.#piece(head, signal);
			const buffer = Buffer.alloc(Math.min(PIECE_BYTES, size));
			const sent = new Bun.CryptoHasher("sha256");
			// Up to the size the head told: what is added meanwhile, as to a log, a watch tells of. What was there may not
			// change under it: the client would keep bytes of two files as one.
			for (let at = from; at < size;) {
				const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - at), at);
				const end = at + bytesRead >= size;
				if (bytesRead === 0) throw new Changed();
				sent.update(buffer.subarray(0, bytesRead));
				// Changed meanwhile: a log that only grew still begins with what went out; what was written anew does not,
				// however long it is. Of a read that went on, the first bytes went out in another: it has the mark alone.
				if (end && markOf(await handle.stat()) !== mark) {
					if (from > 0 || (await beginning(handle, size, signal)) !== sent.digest("hex")) throw new Changed();
				}
				const data = buffer.toString("base64", 0, bytesRead);
				await this.#piece({ t: "read", id, at, data, ...(end ? { end } : {}) }, signal);
				if (end) break;
				at += bytesRead;
			}
		} finally {
			await handle.close();
		}
	}

	/** A picture as small as the client shows it, of an entry or in a file, as the bytes of a file of its own. */
	async #picture(id: unknown, request: Json, signal: AbortSignal): Promise<void> {
		const found = async () => {
			signal.throwIfAborted();
			if (request.entry === undefined) return pictureAt(await resolvePath(request.path, request.base));
			const entry = await this.#link.entry(Number(request.pid), String(request.entry));
			if (!entry) throw new Error("This entry cannot be read now");
			return pictureIn(entry, Number(request.index) || 0);
		};
		const bytes = Buffer.from((await drawPicture(found, Number(request.most) || 0)).buffer);
		await this.#piece({ t: "read", id, path: "picture.webp", kind: "file", size: bytes.length, mtime: 0 }, signal);
		for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
			const data = bytes.toString("base64", at, Math.min(at + PIECE_BYTES, bytes.length));
			const end = at + PIECE_BYTES >= bytes.length;
			await this.#piece({ t: "read", id, at, data, ...(end ? { end } : {}) }, signal);
		}
	}

	async #stat(request: Json): Promise<{ files: ((Facts & { path: string }) | null)[] }> {
		if (!Array.isArray(request.paths)) throw new Error("Name the paths");
		const files = await Promise.all(
			request.paths.map(async named => {
				try {
					const where = await resolvePath(named, request.base);
					return { path: where, ...factsOf(await fs.promises.stat(where)) };
				} catch (error) {
					if (isEnoent(error) || isEnotdir(error) || isEacces(error)) return null;
					throw error;
				}
			}),
		);
		return { files };
	}

	async #watch(request: Json): Promise<Facts & { path: string }> {
		const looking = { named: String(request.path), givenUp: false };
		this.#looking.add(looking);
		let where: string;
		let facts: Facts;
		try {
			where = await resolvePath(request.path, request.base);
			facts = factsOf(await fs.promises.stat(where));
		} finally {
			this.#looking.delete(looking);
		}
		if (this.#closed || looking.givenUp) return { path: where, ...facts };
		this.#led.set(looking.named, where);
		const watching = this.#watches.get(where);
		if (watching) watching.count++;
		else
			this.#watches.set(
				where,
				new Watch(where, facts, now => this.#link.send({ t: "changed", path: where, ...now })),
			);
		return { path: where, ...facts };
	}

	/** By the path asked for, also while that is still looked at, or the one answered. */
	#unwatch(request: Json): Json {
		const named = String(request.path);
		const looking = [...this.#looking].find(one => one.named === named && !one.givenUp);
		if (looking) {
			looking.givenUp = true;
			return {};
		}
		const where = this.#watches.has(named) ? named : this.#led.get(named);
		const watch = where === undefined ? undefined : this.#watches.get(where);
		if (where !== undefined && watch && --watch.count <= 0) {
			watch.close();
			this.#watches.delete(where);
			for (const [asked, led] of this.#led) if (led === where) this.#led.delete(asked);
		}
		return {};
	}
}

/** What a folder tells of one of its entries: of where a link leads, or a link that leads nowhere. */
async function entryOf(folder: string, name: string): Promise<Entry | undefined> {
	const at = path.join(folder, name);
	try {
		const own = await fs.promises.lstat(at);
		if (!own.isSymbolicLink()) return { name, ...factsOf(own) };
		const target = await fs.promises.stat(at).then(factsOf, () => ({ ...factsOf(own), kind: "other" as const }));
		return { name, ...target, link: true };
	} catch (error) {
		// Gone between reading the folder and looking at it.
		if (isEnoent(error)) return undefined;
		logger.debug("Could not look at an entry of a folder", { error: String(error) });
		return undefined;
	}
}
