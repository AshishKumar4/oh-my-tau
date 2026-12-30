import { describe, expect, it } from "bun:test";
import { InputStream, LeftError, LostError, type Recipient, type Ticket } from "../../src/home/input-stream";
import { ChangedError } from "../../src/home/tmux-server";
import type { Answer, PaneRef, Typed, WindowPort } from "../../src/home/workspace";

const A: PaneRef = { id: "default.1@1%1", pid: 11 };
const B: PaneRef = { id: "default.1@1%2", pid: 12 };
const C: PaneRef = { id: "default.1@2%3", pid: 13 };
const text = (value: string): Typed => ({ kind: "text", text: value });

/** A port that notes each batch and command, as `<pane> <what>`, and answers as the test says. */
function portOf(options: { refuses?: (pane: PaneRef) => boolean; answers?: (written: string) => Answer | Error } = {}) {
	const noted: string[] = [];
	const held: { release: () => void }[] = [];
	let holding = false;
	const port: WindowPort = {
		async deliver(pane, typed) {
			noted.push(
				`${pane.id.slice(-2)} ${typed.map(each => (each.kind === "text" ? each.text : each.kind)).join("")}`,
			);
			if (holding) await new Promise<void>(release => held.push({ release }));
			return !options.refuses?.(pane);
		},
		async run(written, pane) {
			noted.push(`${pane.id.slice(-2)} run ${written}`);
			const answer = options.answers?.(written) ?? { terminal: "default.1@1", pane, zoomed: false };
			if (answer instanceof Error) throw answer;
			return answer;
		},
	};
	return {
		port,
		noted,
		hold: () => {
			holding = true;
		},
		release: () => {
			holding = false;
			for (const each of held.splice(0)) each.release();
		},
	};
}

async function settled(stream: InputStream<string>): Promise<void> {
	await stream.close();
}

/** `written`, commands of a key, in their place in the stream, as tmux runs them on the pane through `port`. */
function command(
	stream: InputStream<string>,
	port: WindowPort,
	written: string,
	on: Recipient,
	origin: string,
): Ticket {
	return stream.act((pane, signal) => port.run(written, pane, signal), on, origin);
}

describe("the stream of what one client does", () => {
	it("goes in its order, one entry at a time, and what goes to the same pane in a row as one batch", async () => {
		const { port, noted } = portOf();
		const stream = new InputStream<string>(
			() => port,
			() => {},
		);
		stream.input(text("a"), { pane: A }, "v");
		stream.input(text("b"), { pane: A }, "v");
		stream.input(text("c"), { pane: B }, "v");
		stream.input(text("d"), { pane: A }, "v");
		await settled(stream);
		expect(noted).toEqual(["%1 ab", "%2 c", "%1 d"]);
	});

	it("sends what stands behind a command to the pane tmux answered, in whatever window that is", async () => {
		const { port, noted } = portOf({ answers: () => ({ terminal: "default.1@2", pane: C, zoomed: false }) });
		const stream = new InputStream<string>(
			() => port,
			() => {},
		);
		stream.input(text("before"), { pane: A }, "v");
		const ticket = command(stream, port, "new-window", { pane: A }, "v");
		stream.input(text("after"), { behind: ticket }, "v");
		await settled(stream);
		expect(noted).toEqual(["%1 before", "%1 run new-window", "%3 after"]);
		expect((await ticket.ran).pane).toEqual(C);
	});

	it("drops what stands behind a command that failed, each entry told to its origin, and runs nothing behind it", async () => {
		const { port, noted } = portOf({
			answers: written => (written === "bad" ? new Error("unknown command: bad") : undefined) as never,
		});
		const dropped: string[] = [];
		const stream = new InputStream<string>(
			() => port,
			origin => dropped.push(origin),
		);
		const failed = command(stream, port, "bad", { pane: A }, "phone");
		stream.input(text("x"), { behind: failed }, "phone");
		stream.input(text("y"), { behind: failed }, "laptop");
		const behind = command(stream, port, "split-window", { behind: failed }, "phone");
		stream.input(text("z"), { pane: B }, "phone");
		await settled(stream);
		await expect(failed.ran).rejects.toThrow("unknown command: bad");
		await expect(behind.ran).rejects.toBeInstanceOf(LostError);
		// The refused command says so through its ticket alone; what stood behind it is dropped, the command too.
		expect(dropped).toEqual(["phone", "laptop", "phone"]);
		expect(noted).toEqual(["%1 run bad", "%2 z"]);
	});

	it("drops a batch the pane did not take, as it ended or runs another process, and tells each origin", async () => {
		const { port } = portOf({ refuses: pane => pane === B });
		const dropped: string[] = [];
		const stream = new InputStream<string>(
			() => port,
			origin => dropped.push(origin),
		);
		stream.input(text("a"), { pane: B }, "one");
		stream.input(text("b"), { pane: B }, "two");
		stream.input(text("c"), { pane: A }, "three");
		await settled(stream);
		expect(dropped).toEqual(["one", "two"]);
	});

	it("tells a command that found its pane changed through its ticket, not as a drop", async () => {
		const { port } = portOf({ answers: () => new ChangedError() as never });
		const dropped: string[] = [];
		const stream = new InputStream<string>(
			() => port,
			origin => dropped.push(origin),
		);
		const ticket = command(stream, port, "split-window", { pane: A }, "v");
		await settled(stream);
		await expect(ticket.ran).rejects.toBeInstanceOf(ChangedError);
		expect(dropped).toEqual([]);
	});

	it("drops what goes to a pane no port reaches, and runs no command there, telling each through its own way", async () => {
		const dropped: string[] = [];
		const unreached = (): WindowPort => {
			throw new Error("No window of that tmux server is open");
		};
		const stream = new InputStream<string>(unreached, origin => dropped.push(origin));
		stream.input(text("typed"), { pane: A }, "first");
		const ticket = stream.act((pane, signal) => unreached().run("split-window", pane, signal), { pane: A }, "second");
		await expect(ticket.ran).rejects.toThrow("No window of that tmux server is open");
		await stream.idle();
		expect(dropped).toEqual(["first"]);
		expect(stream.waiting).toBe(0);
	});

	it("counts what waits, and settles its close only once all of it is through; after that it takes nothing", async () => {
		const { port, hold, release } = portOf();
		const stream = new InputStream<string>(
			() => port,
			() => {},
		);
		hold();
		stream.input(text("abc"), { pane: A }, "v");
		stream.input({ kind: "key", name: "Enter" }, { pane: B }, "v");
		stream.input(text("é漢"), { pane: B }, "v");
		command(stream, port, "next-layout", { pane: B }, "v");
		// The first batch is on its way, held by the port; it waits until it went, as the rest does.
		await Bun.sleep(1);
		expect(stream.waiting).toBe("abc".length + "Enter".length + Buffer.byteLength("é漢"));
		let closed = false;
		const closing = stream.close().then(() => {
			closed = true;
		});
		await Bun.sleep(5);
		expect(closed).toBe(false);
		expect(() => stream.input(text("late"), { pane: A }, "v")).toThrow();
		release();
		await closing;
		expect(stream.waiting).toBe(0);
	});

	it("gives up the commands of a client that left, the one that runs and those that wait, while what it typed goes", async () => {
		const given: unknown[] = [];
		const delivered: string[] = [];
		const port: WindowPort = {
			async deliver(_pane, typed) {
				delivered.push(typed.map(each => (each.kind === "text" ? each.text : "")).join(""));
				return true;
			},
			// Scripts run until they are given up; another command answers at once.
			run: (written, pane, signal) =>
				written.startsWith("run-shell")
					? new Promise((_, reject) =>
							signal?.addEventListener("abort", () => {
								given.push(signal.reason);
								reject(signal.reason);
							}),
						)
					: Promise.resolve({ terminal: "default.1@1", pane, zoomed: false }),
		};
		const stream = new InputStream<string>(
			() => port,
			() => {},
		);
		const running = command(stream, port, "run-shell 'sleep 30'", { pane: A }, "a");
		stream.input(text("x"), { pane: A }, "a");
		const waiting = command(stream, port, "split-window", { pane: A }, "a");
		const other = command(stream, port, "next-layout", { pane: B }, "b");
		await Bun.sleep(1);
		stream.leave("a");
		await expect(running.ran).rejects.toBeInstanceOf(LeftError);
		await expect(waiting.ran).rejects.toBeInstanceOf(LeftError);
		expect(given).toHaveLength(1);
		expect(delivered).toEqual(["x"]);
		// Another client's command waited for it, and runs.
		await expect(other.ran).resolves.toMatchObject({ pane: B });
		await stream.idle();
	});
});
