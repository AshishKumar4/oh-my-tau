import { describe, expect, it } from "bun:test";
import { InputStream, LostError } from "../../src/home/input-stream";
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
		const ticket = stream.command("new-window", { pane: A }, "v");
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
		const failed = stream.command("bad", { pane: A }, "phone");
		stream.input(text("x"), { behind: failed }, "phone");
		stream.input(text("y"), { behind: failed }, "laptop");
		const behind = stream.command("split-window", { behind: failed }, "phone");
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
		const ticket = stream.command("split-window", { pane: A }, "v");
		await settled(stream);
		await expect(ticket.ran).rejects.toBeInstanceOf(ChangedError);
		expect(dropped).toEqual([]);
	});

	it("drops what goes to a pane no port reaches, and runs no command there, telling each through its own way", async () => {
		const dropped: string[] = [];
		const stream = new InputStream<string>(
			() => {
				throw new Error("No window of that tmux server is open");
			},
			origin => dropped.push(origin),
		);
		stream.input(text("typed"), { pane: A }, "first");
		const ticket = stream.command("split-window", { pane: A }, "second");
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
		stream.command("next-layout", { pane: B }, "v");
		// The first batch is on its way, held by the port; it waits until it went, as the rest does.
		await Bun.sleep(1);
		expect(stream.waiting).toBe("abc".length + "Enter".length + Buffer.byteLength("é漢") + "next-layout".length);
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

	it("goes on with what stands behind an entry of the batch it takes: a paste in a reserved place, Enter behind it", async () => {
		const { port, noted } = portOf();
		const stream = new InputStream<string>(
			() => port,
			() => {},
		);
		// As after the prefix while the keys are read: a place for what comes, filled once it is known.
		const slot = stream.reserve({ pane: A }, "v");
		stream.input(text("\r"), { behind: slot.ticket }, "v");
		slot.input({ kind: "paste", text: "pasted" });
		const closed = await Promise.race([settled(stream).then(() => true), Bun.sleep(1000).then(() => false)]);
		expect(closed).toBe(true);
		expect(noted).toEqual(["%1 paste", "%1 \r"]);
	});

	it("tells when nothing of one origin waits or is on its way, whatever another's command holds up", async () => {
		const running = Promise.withResolvers<Answer>();
		const delivered: string[] = [];
		const port: WindowPort = {
			async deliver(pane, typed) {
				delivered.push(
					`${pane.id.slice(-2)} ${typed.map(each => (each.kind === "text" ? each.text : "")).join("")}`,
				);
				return true;
			},
			run: () => running.promise,
		};
		const stream = new InputStream<string>(
			() => port,
			() => {},
		);
		const pending = (promise: Promise<void>) =>
			Promise.race([promise.then(() => false), Bun.sleep(50).then(() => true)]);
		expect(await pending(stream.idle("a"))).toBe(false);
		stream.input(text("x"), { pane: A }, "a");
		const idleA = stream.idle("a");
		stream.command("run-shell 'sleep 30'", { pane: B }, "b");
		expect(await pending(idleA)).toBe(false);
		expect(delivered).toEqual(["%1 x"]);
		// The other's command runs on: its origin, and the stream, are not idle.
		expect(await pending(stream.idle("b"))).toBe(true);
		expect(await pending(stream.idle())).toBe(true);
		running.resolve({ terminal: "default.1@1", pane: B, zoomed: false });
		await stream.idle("b");
		await stream.idle();
	});

	it("holds an origin that left by nothing of its own that will not run, while another's command runs long", async () => {
		const running = Promise.withResolvers<Answer>();
		const port: WindowPort = { deliver: async () => true, run: () => running.promise };
		const stream = new InputStream<string>(
			() => port,
			() => {},
		);
		const pending = (promise: Promise<void>) =>
			Promise.race([promise.then(() => false), Bun.sleep(50).then(() => true)]);
		stream.command("run-shell 'sleep 30'", { pane: B }, "b");
		const left = stream.command("run-shell 'sleep 1'", { pane: A }, "a");
		const place = stream.reserve({ pane: A }, "a");
		const idleA = stream.idle("a");
		expect(await pending(idleA)).toBe(true);
		stream.leave("a");
		expect(await pending(idleA)).toBe(false);
		running.resolve({ terminal: "default.1@1", pane: B, zoomed: false });
		await expect(left.ran).rejects.toThrow("Given up");
		await expect(place.ticket.ran).rejects.toThrow("No command");
		await stream.idle();
	});

	it("withdraws what of an origin still waits, typed too, each told, and goes on with what is on its way", async () => {
		const running = Promise.withResolvers<Answer>();
		const delivered: string[] = [];
		const port: WindowPort = {
			async deliver(_pane, typed) {
				delivered.push(typed.map(each => (each.kind === "text" ? each.text : "")).join(""));
				return true;
			},
			run: () => running.promise,
		};
		const dropped: string[] = [];
		const stream = new InputStream<string>(
			() => port,
			origin => dropped.push(origin),
		);
		const ran = stream.command("run-shell 'sleep 30'", { pane: B }, "b");
		stream.input(text("x"), { pane: A }, "a");
		const command = stream.command("send-keys y", { pane: A }, "a");
		stream.input(text("z"), { pane: B }, "b");
		await Bun.sleep(1);
		const waiting = stream.waiting;
		stream.withdraw("a");
		await stream.idle("a");
		expect(dropped).toEqual(["a"]);
		await expect(command.ran).rejects.toThrow("Given up");
		expect(stream.waiting).toBe(waiting - "x".length - "send-keys y".length);
		running.resolve({ terminal: "default.1@1", pane: B, zoomed: false });
		await ran.ran;
		await stream.idle();
		expect(delivered).toEqual(["z"]);
	});
});
