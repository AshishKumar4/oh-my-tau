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

	constructor(
		dir: string,
		readonly file: string,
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
							data: { entries: [], reset: true, hasMore: false, status: { sessionId: "s1" } },
						});
					if (request.type === "get_status")
						this.tell({
							type: "response",
							command: "get_status",
							success: true,
							data: { sessionId: "s1", sessionFile: this.file, cwd: dir },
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
});
