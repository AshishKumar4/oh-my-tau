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
	#client: net.Socket | undefined;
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
			this.#client = socket;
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
		this.#client?.write(`${JSON.stringify(frame)}\n`);
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.#client?.destroy();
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
		board.set([{ text: "Never push.\nAsk first.", at: 1 }]);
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
			board.set([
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
			board.set([]);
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
		new PinBoard(first).set([{ text: "Of the first.", at: 1 }]);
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

	it("unpins what each client means, once, however long the session takes", async () => {
		const file = path.join(dir.path(), "2027-01-01_s1.jsonl");
		fs.writeFileSync(file, "");
		const board = new PinBoard(file);
		board.set([1, 2, 3].map(at => ({ text: `pin ${at}`, at })));
		await using session = new Session(dir.path(), file);
		const heard: Parameters<LinkListener["heard"]>[0][] = [];
		const link = new SessionWatch(
			1,
			session.endpoint,
			() => {},
			() => {},
			async () => 0,
		);
		link.listen({ heard: frame => heard.push(frame), live: () => {}, down: () => {} });
		/** What the session does when it comes to a command it was sent, which may be long after. */
		const run = (n: number) => {
			const { id, message } = session.prompts[n]!;
			const place = Number(/^\/kept drop (\d+)$/.exec(message)![1]);
			board.set(board.pins.filter((_, index) => index !== place - 1));
			session.tell({ type: "command_output", text: "Dropped." });
			session.tell({ type: "response", id, command: "prompt", success: true });
		};
		try {
			await until(() => link.told().status.pins?.length === 3, "the pins");
			// Two clients drop the first, one tries again as nothing happens, and another drops the last.
			expect([link.unpin(1), link.unpin(1), link.unpin(3)]).toEqual([true, true, true]);
			await until(() => session.prompts.length === 1, "the first command");
			await Bun.sleep(50);
			expect(link.unpin(1)).toBe(true);
			expect(session.prompts.map(({ message }) => message)).toEqual(["/kept drop 1"]);
			run(0);
			await until(() => session.prompts.length === 2, "the second command");
			expect(session.prompts[1]!.message).toBe("/kept drop 2");
			run(1);
			await until(() => link.told().status.pins?.length === 1, "what is left");
			expect(link.told().status.pins).toEqual([{ text: "pin 2", at: 2 }]);
			// One that is gone is no longer asked for; the session's answers to the hub are no client's.
			expect([link.unpin(3), link.unpin(1)]).toEqual([true, true]);
			await Bun.sleep(50);
			expect(session.prompts).toHaveLength(2);
			expect(heard.filter(frame => frame.type === "response")).toEqual([]);
		} finally {
			link.close();
		}
	});
});
