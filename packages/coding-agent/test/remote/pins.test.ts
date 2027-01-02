/**
 * What binds the agents shows in the apps: the hub reads the pins beside a session's transcript when the session tells
 * of itself, and tells its phones only when they are other ones.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { LinkListener } from "@oh-my-pi/pi-coding-agent/remote/link";
import { SessionWatch } from "@oh-my-pi/pi-coding-agent/remote/hub";
import { PinBoard } from "@oh-my-pi/pi-coding-agent/session/pin-board";
import { TempDir } from "@oh-my-pi/pi-utils";
import { until } from "../home/lab";

/** A session's socket that answers the hub's link as a session does, and tells what the test asks it to. */
class Session implements AsyncDisposable {
	readonly #server: net.Server;
	readonly #clients = new Set<net.Socket>();
	readonly endpoint: string;
	/** The messages the hub sent it. */
	readonly prompts: { id: string; message: string }[] = [];
	sessionId = "s1";

	constructor(
		dir: string,
		public file: string,
	) {
		this.endpoint = path.join(dir, "session.sock");
		this.#server = net.createServer(socket => {
			this.#clients.add(socket);
			let buffered = "";
			socket.on("data", chunk => {
				buffered += chunk.toString();
				for (let at = buffered.indexOf("\n"); at >= 0; at = buffered.indexOf("\n")) {
					const request = JSON.parse(buffered.slice(0, at));
					buffered = buffered.slice(at + 1);
					if (request.type === "follow")
						this.tell({
							type: "response",
							command: "follow",
							success: true,
							data: { entries: [], reset: true, hasMore: false, status: { sessionId: this.sessionId } },
						});
					if (request.type === "prompt") this.prompts.push(request);
					if (request.type === "get_status")
						this.tell({
							type: "response",
							command: "get_status",
							success: true,
							data: { sessionId: this.sessionId, sessionFile: this.file, cwd: dir },
						});
				}
			});
		});
		this.#server.listen(this.endpoint);
	}

	tell(frame: object): void {
		for (const client of this.#clients) client.write(`${JSON.stringify(frame)}\n`);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		for (const client of this.#clients) client.destroy();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#server.close(() => resolve());
		await promise;
	}
}

describe.skipIf(process.platform === "win32")("the pins of a session, through the hub", () => {
	let dir: TempDir;
	beforeEach(() => {
		dir = TempDir.createSync("@pi-pins-");
	});
	afterEach(() => dir.removeSync());

	it("tells the pins when the session tells of itself, only when they changed, and to a phone that comes later", async () => {
		const file = path.join(dir.path(), "2027-01-01_s1.jsonl");
		fs.writeFileSync(file, "");
		const board = new PinBoard(file);
		board.change(() => [{ text: "Never push.\nAsk first.", at: 1 }]);
		await using session = new Session(dir.path(), file);
		const link = new SessionWatch(
			1,
			session.endpoint,
			() => {},
			() => {},
			async () => 0,
		);
		const heard: Parameters<LinkListener["heard"]>[0][] = [];
		link.listen({ heard: frame => heard.push(frame), live: () => {}, down: () => {} });
		// What each status that told pins told of them.
		const pinsTold = () =>
			heard.flatMap(frame => {
				const status = frame.type === "status" ? frame.status : undefined;
				return status && typeof status === "object" && "pins" in status ? [status.pins] : [];
			});
		try {
			// Once its transcript is known, what is pinned beside it comes.
			await until(() => pinsTold().length === 1, "the pins");
			expect(pinsTold()).toEqual([[{ text: "Never push.\nAsk first.", at: 1 }]]);
			// The same pins are not told again: the session tells of itself often.
			for (let n = 0; n < 5; n++) session.tell({ type: "status", status: { working: n % 2 === 0 } });
			await until(() => heard.filter(frame => frame.type === "status").length >= 6, "the statuses");
			expect(pinsTold()).toHaveLength(1);
			// `/keep` writes them and puts out what it did: they come right after it.
			board.change(() => [
				{ text: "Never push.\nAsk first.", at: 1 },
				{ text: "Tests first.", at: 2 },
			]);
			session.tell({ type: "command_output", text: "Kept: Tests first." });
			await until(() => pinsTold().length === 2, "the new pins");
			expect(heard.findLastIndex(frame => frame.type === "command_output")).toBe(heard.length - 2);
			expect(pinsTold()[1]).toHaveLength(2);
			// A snapshot has none of its own: they come after it.
			session.tell({
				type: "snapshot",
				snapshot: { entries: [], reset: true, hasMore: false, status: { sessionId: "s1" } },
			});
			await until(() => pinsTold().length === 3, "the pins after the snapshot");
			expect(link.told().status.pins).toHaveLength(2);
			// All dropped: the field goes.
			board.change(() => []);
			session.tell({ type: "command_output", text: "Dropped everything that was kept." });
			await until(() => pinsTold().length === 4, "no pins");
			expect(pinsTold()[3]).toBeNull();
			expect(link.told().status.pins).toBeUndefined();
		} finally {
			link.close();
		}
	});

	it("tells no pins of a conversation the session left", async () => {
		const first = path.join(dir.path(), "2027-01-01_s1.jsonl");
		const second = path.join(dir.path(), "2027-01-01_s2.jsonl");
		for (const file of [first, second]) fs.writeFileSync(file, "");
		new PinBoard(first).change(() => [{ text: "Of the first.", at: 1 }]);
		await using session = new Session(dir.path(), first);
		const link = new SessionWatch(
			1,
			session.endpoint,
			() => {},
			() => {},
			async () => 0,
		);
		const heard: Parameters<LinkListener["heard"]>[0][] = [];
		link.listen({ heard: frame => heard.push(frame), live: () => {}, down: () => {} });
		try {
			await until(() => JSON.stringify(heard).includes("Of the first."), "the pins of the first");
			const before = heard.length;
			session.sessionId = "s2";
			session.file = second;
			session.tell({
				type: "snapshot",
				snapshot: { entries: [], reset: true, hasMore: false, status: { sessionId: "s2" } },
			});
			session.tell({ type: "status", status: { working: true } });
			await until(() => heard.slice(before).some(frame => frame.type === "status"), "its status");
			await Bun.sleep(50);
			expect(JSON.stringify(heard.slice(before))).not.toContain("Of the first.");
			expect(link.told().status.pins).toBeUndefined();
		} finally {
			link.close();
		}
	});

	it("unpins what each client means, over whichever service, and tells it", async () => {
		const file = path.join(dir.path(), "2027-01-01_s1.jsonl");
		fs.writeFileSync(file, "");
		// As the session and its agents read it.
		const board = new PinBoard(file);
		board.change(() => [1, 2, 3, 4].map(at => ({ text: `pin ${at}`, at })));
		// The phones' service, and another that an app started over ssh: each has its own link to the session.
		await using session = new Session(dir.path(), file);
		const watch = () =>
			new SessionWatch(
				1,
				session.endpoint,
				() => {},
				() => {},
				async () => 0,
			);
		const [link, other] = [watch(), watch()];
		const heard: Parameters<LinkListener["heard"]>[0][] = [];
		link.listen({ heard: frame => heard.push(frame), live: () => {}, down: () => {} });
		try {
			await until(() => [link, other].every(each => each.told().status.pins?.length === 4), "the pins");
			// Two apps drop the first, and each another one: places would have moved under the second.
			expect([link.unpin(1), other.unpin(1), other.unpin(3), link.unpin(4)]).toEqual([true, true, true, true]);
			expect(board.pins).toEqual([{ text: "pin 2", at: 2 }]);
			expect(link.told().status.pins).toEqual([{ text: "pin 2", at: 2 }]);
			expect(heard.at(-1)).toEqual({ type: "status", status: { pins: [{ text: "pin 2", at: 2 }] } });
			// The other service, which looks now and then, tells its app what it did not do itself, once.
			const there: typeof heard = [];
			other.listen({ heard: frame => there.push(frame), live: () => {}, down: () => {} });
			other.lookAtPins();
			other.lookAtPins();
			expect(there).toEqual([{ type: "status", status: { pins: [{ text: "pin 2", at: 2 }] } }]);
			// What the user pins in the terminal meanwhile stays, and what is gone is no longer told.
			board.change(pins => [...pins, { text: "pin 5", at: 5 }]);
			const told = heard.length;
			expect([link.unpin(2), link.unpin(3)]).toEqual([true, true]);
			expect(board.pins).toEqual([{ text: "pin 5", at: 5 }]);
			expect(heard.length).toBe(told + 1);
			expect(session.prompts).toEqual([]);
		} finally {
			link.close();
			other.close();
		}
	});
});
