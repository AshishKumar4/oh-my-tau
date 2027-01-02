/**
 * The files of a computer, as the apps show them: a client of `omp remote stdio` lists a folder, reads files in
 * pieces, reads again only what changed, and hears when a file it shows changes; and a paired phone on an airplane's
 * line reads a large file while its answers keep coming at once, and gives it up.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Files, PIECE_BYTES } from "../../src/remote/files";
import { PIECE } from "../../src/remote/outbox";
import { until } from "../home/lab";
import { windowsTest } from "../home/tmux-at";
import { Network, Phone, Service } from "./phone";
import { ScreenClient } from "./screen-client";
import { CLI, type Frame, type Frames, Home, Wire } from "./wire";

/** The frames of one list or read, as they come, and its bytes put together. */
class Fetch {
	readonly frames: Frame[] = [];
	readonly at: number[] = [];
	readonly #done = Promise.withResolvers<void>();
	readonly done = this.#done.promise;

	constructor(wire: Frames, t: "list" | "read", id: string) {
		wire.on(
			frame => frame.t === t && frame.id === id,
			frame => {
				this.frames.push(frame);
				this.at.push(performance.now());
				if (frame.end || frame.error || (t === "list" && !frame.more)) this.#done.resolve();
			},
		);
	}

	get head(): Frame {
		return this.frames[0]!;
	}

	get pieces(): Frame[] {
		return this.frames.filter(frame => typeof frame.data === "string");
	}

	bytes(): Buffer {
		const pieces = this.pieces;
		for (const [n, piece] of pieces.entries())
			expect(piece.at).toBe(
				pieces.slice(0, n).reduce((sum, p) => sum + Buffer.from(String(p.data), "base64").length, 0),
			);
		return Buffer.concat(pieces.map(piece => Buffer.from(String(piece.data), "base64")));
	}

	entries(): Record<string, Frame> {
		return Object.fromEntries(
			this.frames.flatMap(frame => frame.entries as Frame[]).map(entry => [String(entry.name), entry]),
		);
	}
}

function fetch(wire: Frames, op: "list" | "read", fields: Frame): Fetch {
	const id = crypto.randomUUID();
	const fetch = new Fetch(wire, op, id);
	wire.send({ id, op, ...fields });
	return fetch;
}

async function read(wire: Frames, fields: Frame): Promise<Fetch> {
	const reading = fetch(wire, "read", fields);
	await reading.done;
	return reading;
}

/** What a client keeps of a file to ask for it again. */
const kept = (head: Frame) => ({ size: head.size, mtime: head.mtime });

/** 256 KB a second, 80 ms each way: a file of 1.5 MB takes seconds. */
const AIRPLANE = { bytesPerSecond: 256 * 1024, ms: 80 };

/**
 * A large file, read while the user asks and types: what they wait for comes within a few round trips, not after the
 * file. Then the file is given up after a few pieces: the rest never crosses the line, and the line is free at once.
 * Real time: the line is another process's, and its pace is what is measured.
 */
async function onAnAirplane(link: Frames, home: Home, pane: { id: string; pid: number }): Promise<void> {
	const view = new ScreenClient(link, "a");
	view.open(pane, 60, 20);
	// The shell's prompt: what is typed from here on shows.
	await view.until(() => view.text().some(row => row.trim() !== ""));
	const large = crypto.getRandomValues(new Uint8Array(1536 * 1024));
	fs.writeFileSync(home.path("film.mov"), large);

	const started = performance.now();
	const film = fetch(link, "read", { path: "~/film.mov" });
	const answers: number[] = [];
	const echoes: number[] = [];
	for (let n = 0; !(await Promise.race([film.done.then(() => true), Bun.sleep(250).then(() => false)])); n++) {
		const asked = performance.now();
		await link.ask("ping");
		answers.push(performance.now() - asked);
		const typed = performance.now();
		view.send([{ t: `echo k${n}` }, { k: "Enter" }]);
		await view.until(() => view.text().includes(`k${n}`));
		echoes.push(performance.now() - typed);
	}
	expect(film.bytes().equals(Buffer.from(large))).toBe(true);
	expect(performance.now() - started).toBeGreaterThan(5_000);
	expect(Math.max(...answers)).toBeLessThan(1_500);
	expect(Math.max(...echoes)).toBeLessThan(1_500);

	const again = fetch(link, "read", { path: "~/film.mov" });
	await until(() => again.pieces.length >= 3, "a few pieces");
	await link.ask("stop", { read: again.frames[0]!.id });
	const asked = performance.now();
	await link.ask("ping");
	expect(performance.now() - asked).toBeLessThan(1_500);
	// What was on its way when it was given up comes, and then nothing: no event tells of what never comes, so the line
	// is watched until it was quiet for a second.
	await until(() => performance.now() - again.at.at(-1)! > 1_000, "a quiet line", 20_000);
	expect(again.frames.some(frame => frame.end)).toBe(false);
	expect(again.pieces.length * PIECE_BYTES).toBeLessThan(large.length / 2);
}

describe("the files of a computer", () => {
	it("lists a folder, reads a file in pieces, and reads it again only once it changed", async () => {
		await using home = new Home();
		const work = home.path("work");
		fs.mkdirSync(`${work}/src`, { recursive: true });
		fs.writeFileSync(`${work}/notes.md`, "# Notes\n");
		fs.writeFileSync(`${work}/.hidden`, "");
		const large = crypto.getRandomValues(new Uint8Array(PIECE_BYTES * 3 + 17));
		fs.writeFileSync(`${work}/report.pdf`, large);
		fs.symlinkSync("notes.md", `${work}/latest.md`);
		fs.symlinkSync("nowhere", `${work}/broken`);
		fs.writeFileSync(`${work}/secret.txt`, "no");
		fs.chmodSync(`${work}/secret.txt`, 0);
		const real = fs.realpathSync(work);
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		const ready = await wire.next(frame => frame.t === "ready");
		expect((ready.features as string[]).includes("files")).toBe(true);
		expect(ready.machine).toMatch(/^[0-9a-f]{32}$/);

		// A folder named from home, with its hidden entries and where its links lead: the client sorts and hides.
		const listing = fetch(wire, "list", { path: "~/work" });
		await listing.done;
		expect(listing.head.path).toBe(real);
		const entries = listing.entries();
		expect(Object.keys(entries).sort()).toEqual([
			".hidden",
			"broken",
			"latest.md",
			"notes.md",
			"report.pdf",
			"secret.txt",
			"src",
		]);
		expect(entries["notes.md"]).toEqual({ name: "notes.md", kind: "file", size: 8, mtime: expect.any(Number) });
		expect(entries["latest.md"]).toMatchObject({ kind: "file", size: 8, link: true });
		expect(entries.broken).toMatchObject({ kind: "other", link: true });
		expect(entries.src!.kind).toBe("folder");

		// A file named as a conversation names it, relative to the session's folder: in pieces, whole and in order.
		const first = await read(wire, { path: "report.pdf", base: work });
		expect(first.head).toMatchObject({ path: `${real}/report.pdf`, kind: "file", size: large.length });
		expect(first.pieces.length).toBe(4);
		for (const frame of first.frames) expect(JSON.stringify(frame).length).toBeLessThanOrEqual(PIECE);
		expect(first.bytes().equals(Buffer.from(large))).toBe(true);

		// What the client keeps is asked for with what it knows of it: nothing comes again while it holds.
		const again = await read(wire, { path: `${real}/report.pdf`, have: kept(first.head) });
		expect(again.frames).toEqual([{ ...first.head, id: again.head.id, same: true, end: true }]);

		// It changes, as an agent writes it anew beside and renames it: a client that shows it hears so, and reads it.
		const watched = await wire.ask("watch", { path: "~/work/report.pdf" });
		expect(watched.data).toMatchObject({ path: `${real}/report.pdf`, kind: "file", size: large.length });
		fs.writeFileSync(`${work}/report.pdf.new`, "changed");
		fs.renameSync(`${work}/report.pdf.new`, `${work}/report.pdf`);
		const changed = await wire.next(frame => frame.t === "changed");
		expect(changed).toMatchObject({ path: `${real}/report.pdf`, kind: "file", size: 7 });
		const third = await read(wire, { path: `${real}/report.pdf`, have: kept(first.head) });
		expect(third.bytes().toString()).toBe("changed");
		expect(third.head.mtime).toBe(changed.mtime);
		fs.rmSync(`${work}/report.pdf`);
		expect(await wire.next(frame => frame.t === "changed")).toEqual({ t: "changed", path: `${real}/report.pdf` });
		expect((await wire.ask("unwatch", { path: `${real}/report.pdf` })).data).toEqual({});

		// A folder is told as one, so that a link to it opens the folder; what cannot be read says why.
		expect((await read(wire, { path: "src", base: work })).frames).toEqual([
			{ t: "read", id: expect.any(String), path: `${real}/src`, kind: "folder", end: true },
		]);
		expect((await read(wire, { path: "~/work/gone.md" })).head.error).toBe("Nothing is at this path");
		expect((await read(wire, { path: "notes.md" })).head.error).toBe("Name the folder it is in");
		if (process.getuid?.() !== 0)
			expect((await read(wire, { path: "~/work/secret.txt" })).head.error).toBe("You may not read it");

		// The names of a conversation that are files: those that are there, and where they lead.
		const { files } = (await wire.ask("stat", { paths: ["notes.md", "latest.md", "gone.md", "src"], base: work }))
			.data as { files: (Frame | null)[] };
		expect(files.map(file => file && [file.path, file.kind])).toEqual([
			[`${real}/notes.md`, "file"],
			[`${real}/notes.md`, "file"],
			null,
			[`${real}/src`, "folder"],
		]);
	}, 30_000);

	it("tells a read whose file changed under it, and not one a log only grew under", async () => {
		using dir = TempDir.createSync("@files-");
		const file = path.join(dir.path(), "run.log");
		const bytes = "a".repeat(PIECE_BYTES * 2 + 5);
		// A line that takes one piece at a time: the test lets each go.
		const sent: Frame[] = [];
		let next: (() => void) | undefined;
		const files = new Files({
			send: (frame, went) => {
				sent.push(frame);
				if (went) next = went;
			},
			flowing: () => true,
			entry: async () => undefined,
		});
		const readWhile = async (id: string, change: () => void): Promise<Frame[]> => {
			const own = () => sent.filter(frame => frame.id === id);
			files.receive({ id, op: "read", path: file });
			await until(() => own().length === 1, "the head");
			next?.();
			await until(() => own().length === 2, "the first piece");
			change();
			for (let n = 2; !own().at(-1)?.end && !own().at(-1)?.error; n++) {
				next?.();
				await until(() => own().length > n, "the next piece");
			}
			return own();
		};
		try {
			fs.writeFileSync(file, bytes);
			const shrunk = await readWhile("shrunk", () => fs.truncateSync(file, PIECE_BYTES + 1));
			expect(shrunk.at(-1)).toEqual({
				t: "read",
				id: "shrunk",
				error: "It changed while it was read",
				changed: true,
			});
			fs.writeFileSync(file, bytes);
			const rewritten = await readWhile("rewritten", () => {
				fs.writeFileSync(file, "b".repeat(bytes.length));
				fs.utimesSync(file, 1, 1);
			});
			expect(rewritten.at(-1)).toMatchObject({ changed: true });
			expect(rewritten.some(frame => frame.end)).toBe(false);
			// Written anew and longer, it is no log that grew.
			fs.writeFileSync(file, bytes);
			const longer = await readWhile("longer", () => fs.writeFileSync(file, "b".repeat(bytes.length + 9)));
			expect(longer.at(-1)).toMatchObject({ changed: true });
			expect(longer.some(frame => frame.end)).toBe(false);
			fs.writeFileSync(file, bytes);
			const grown = await readWhile("grown", () => fs.appendFileSync(file, "more"));
			expect(Buffer.concat(grown.map(frame => Buffer.from(String(frame.data ?? ""), "base64"))).toString()).toBe(
				bytes,
			);
			expect(grown.at(-1)).toMatchObject({ end: true });

			// Broken off, a read goes on where it was while the file is that one, and begins again once it is another.
			const all = crypto.getRandomValues(new Uint8Array(PIECE_BYTES * 2 + 5));
			fs.writeFileSync(file, all);
			const rest = async (id: string, part?: object): Promise<[unknown, Buffer, unknown]> => {
				const own = () => sent.filter(frame => frame.id === id);
				files.receive({ id, op: "read", path: file, part });
				await until(() => {
					next?.();
					return own().at(-1)?.end === true;
				}, "the rest");
				return [
					own()[0]!.at,
					Buffer.concat(own().map(frame => Buffer.from(String(frame.data ?? ""), "base64"))),
					own()[0]!.mark,
				];
			};
			const at = PIECE_BYTES + 3;
			const [, , mark] = await rest("whole");
			expect(await rest("goes on", { mark, at })).toEqual([at, Buffer.from(all.subarray(at)), mark]);
			expect(await rest("past its end", { mark, at: all.length })).toEqual([undefined, Buffer.from(all), mark]);
			// Another file in its place, as large and as old as it was.
			const { atime, mtime } = fs.statSync(file);
			const other = crypto.getRandomValues(new Uint8Array(all.length));
			fs.writeFileSync(`${file}.new`, other);
			fs.utimesSync(`${file}.new`, atime, mtime);
			fs.renameSync(`${file}.new`, file);
			expect((await rest("another", { mark, at })).slice(0, 2)).toEqual([undefined, Buffer.from(other)]);
		} finally {
			files.close();
		}
	});

	it("watches nothing for a client that looked away or left before the watch answered", async () => {
		using dir = TempDir.createSync("@files-");
		const file = path.join(dir.path(), "notes.md");
		fs.writeFileSync(file, "1");
		const real = fs.realpathSync(file);
		const sent: Frame[] = [];
		const client = () =>
			new Files({
				send: (frame, went) => {
					sent.push(frame);
					went?.();
				},
				flowing: () => true,
				entry: async () => undefined,
			});
		const [away, left, stays] = [client(), client(), client()];
		away.receive({ id: "w1", op: "watch", path: file });
		away.receive({ id: "u1", op: "unwatch", path: file });
		left.receive({ id: "w2", op: "watch", path: file });
		left.close();
		stays.receive({ id: "w3", op: "watch", path: file });
		await until(() => sent.length === 4, "every answer");
		fs.writeFileSync(file, "22");
		await until(() => sent.some(frame => frame.t === "changed"), "the change");
		// One of the three watches: the others would have told it by then as well.
		await Bun.sleep(300);
		expect(sent.filter(frame => frame.t === "changed")).toMatchObject([{ path: real, size: 2 }]);
		stays.close();
	});

	windowsTest(
		"reads a large file over an airplane's line, paired, while answers and keystrokes still come at once, and gives it up",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			const service = new Service(home);
			await using _service = service;
			const phone = await Phone.create();
			const device = await service.pair(phone);
			const network = new Network(service.port);
			try {
				network.slow(AIRPLANE.bytesPerSecond, AIRPLANE.ms);
				await onAnAirplane(await service.connect(phone, device, network.port), home, pane);
			} finally {
				network.stop();
			}
		},
		60_000,
	);

	windowsTest(
		"reads a large file over ssh on an airplane's line in the same way, once the client answers pings",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env, false, AIRPLANE);
			await wire.next(frame => frame.t === "ready");
			await onAnAirplane(wire, home, pane);
		},
		60_000,
	);
});
