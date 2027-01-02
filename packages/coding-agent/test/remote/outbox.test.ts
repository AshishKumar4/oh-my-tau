import { describe, expect, it } from "bun:test";
import { LARGE_FRAME, mergeChanges, Outbox, PIECE } from "../../src/remote/outbox";

/** A phone's socket as the outbox sees it: what went out, in order, and the pings among it. */
function phone() {
	const out: string[] = [];
	const pings: number[] = [];
	let clock = 0;
	let ended = false;
	const outbox = new Outbox(
		{
			send: text => {
				out.push(text);
				return text.length;
			},
			ping: mark => pings.push(mark),
			end: () => {
				ended = true;
			},
		},
		() => {},
		() => clock,
	);
	return {
		outbox,
		out,
		pings,
		/** The phone answers every ping so far, `ms` after they went. */
		pong(ms: number) {
			clock += ms;
			for (const mark of pings.splice(0)) outbox.pong(mark);
		},
		wait(ms: number) {
			clock += ms;
		},
		get ended() {
			return ended;
		},
	};
}

const page = (n: number) => `{"s":7,"f":{"type":"response","n":${n},"data":"${"x".repeat(LARGE_FRAME)}"}}`;
const SESSIONS = mergeChanges("pid");
const TERMINALS = mergeChanges("id");

describe("a phone's outbox", () => {
	it("lets small frames of other streams go before pages, and keeps each stream's order", () => {
		const { outbox, out, pong } = phone();
		// The first window lets these go at once; the line's pace then holds the rest.
		for (let n = 0; n < 20; n++) outbox.send(page(n), "s:7");
		const sent = out.length;
		expect(sent).toBeLessThan(20);
		outbox.send('{"t":"result","id":"c9","data":{}}', "main");
		outbox.send('{"s":8,"f":{"type":"message_update"}}', "s:8");
		// A small frame behind a page of its own session waits for it.
		outbox.send('{"s":7,"f":{"type":"message_update"}}', "s:7");
		pong(100);
		const next = out.slice(sent);
		expect(next.slice(0, 2)).toEqual(['{"t":"result","id":"c9","data":{}}', '{"s":8,"f":{"type":"message_update"}}']);
		const pages = next.filter(text => text.startsWith('{"s":7'));
		expect(pages.at(-1)).toBe('{"s":7,"f":{"type":"message_update"}}');
		while (out.length < 23) pong(100);
		expect(
			out.filter(text => text.startsWith('{"s":7,"f":{"type":"response"')).map(text => JSON.parse(text).f.n),
		).toEqual(Array.from({ length: 20 }, (_, n) => n));
	});

	/**
	 * A line of `perMs` bytes a millisecond, `oneWay` ms long, that stands still for `still` ms of each `every`: a film
	 * crosses it, and from 6 s on the user types, a letter each 400 ms. `ahead`: the
	 * film goes ahead of need, until then or always. `draws`: a terminal draws by itself all the time. Tells how long the letters took, the first ones by themselves, and how much of
	 * the line the film used before.
	 */
	async function filmOver({
		perMs,
		oneWay,
		every = 1,
		still = 0,
		ahead,
		draws = false,
	}: {
		perMs: number;
		oneWay: number;
		every?: number;
		still?: number;
		ahead?: "until typing" | "always";
		draws?: boolean;
	}) {
		let [now, freeAt, lastDown, lastUp, arrived, used] = [0, 0, 0, 0, 0, 0];
		const due: { at: number; go: () => void }[] = [];
		const at = (time: number, go: () => void) => {
			const before = due.findIndex(each => each.at > time);
			due.splice(before < 0 ? due.length : before, 0, { at: time, go });
		};
		const over = (time: number) => (time % every < still ? time - (time % every) + still : time);
		const letters: number[] = [];
		const down = (bytes: number, go: () => void) => {
			freeAt = Math.max(freeAt, now) + bytes / perMs;
			lastDown = Math.max(lastDown, over(freeAt + oneWay));
			at(lastDown, go);
		};
		const film = "f".repeat(PIECE);
		// A file goes a piece after the other: the next is made once the one before went to the socket.
		let isWaiting = false;
		const fill = () => {
			if (isWaiting || !outbox.flowing) return;
			isWaiting = true;
			outbox.send(film, "film", {
				sent: () => {
					isWaiting = false;
					fill();
				},
			});
		};
		const outbox: Outbox = new Outbox(
			{
				send: text => {
					const typed = /^key (\d+)/.exec(text);
					down(text.length, () => {
						arrived += text.length;
						if (typed) letters.push(now - Number(typed[1]));
					});
					return text.length;
				},
				ping: mark =>
					down(10, () => {
						lastUp = Math.max(lastUp, over(now + oneWay));
						at(lastUp, () => outbox.pong(mark));
					}),
				end: () => {},
			},
			fill,
			() => now,
		);
		outbox.later("film", ahead !== undefined);
		if (draws)
			for (let time = 0; time < 6_000; time += 200)
				at(time, () => outbox.send("".padEnd(300), "view", { urgent: true }));
		fill();
		at(6_000, () => {
			used = arrived / (perMs * (6_000 - oneWay));
			outbox.later("film", ahead === "always");
		});
		// Each key takes its way to the PC first. All of them are waited for: the slowest are those that count.
		const typed = Array.from({ length: 75 }, (_, n) => 6_000 + n * 400);
		for (const time of typed)
			at(over(time + oneWay), () => {
				outbox.typed();
				outbox.send(`key ${time} `.padEnd(300), "view", { urgent: true });
			});
		for (let next = due.shift(); next && letters.length < typed.length; next = due.shift()) {
			now = next.at;
			next.go();
			// A sender hears that its frame went after the send returned.
			await Bun.sleep(0);
		}
		expect(letters).toHaveLength(typed.length);
		// What the film had put on the line before the first letter has to leave it first.
		const first = Math.max(...letters.splice(0, 8));
		letters.sort((a, b) => a - b);
		return {
			used,
			first,
			middle: letters[letters.length >> 1]!,
			late: letters[Math.floor(letters.length * 0.95)]!,
		};
	}

	it("shows a letter soon while a film crosses a far line, and uses the line while nobody types", async () => {
		for (const [name, line, used, first, middle, late] of [
			["over the ocean", { perMs: 92, oneWay: 160 }, 0.9, 1_500, 700, 1_000],
			["with dropouts", { perMs: 92, oneWay: 160, every: 5_000, still: 1_200 }, 0.6, 1_800, 800, 2_000],
			["in short pushes", { perMs: 262, oneWay: 80, every: 400, still: 50 }, 0.9, 600, 350, 450],
			// A spinner or a clock in a terminal is not the user's typing: the file goes on as fast.
			["beside a spinner", { perMs: 262, oneWay: 80, every: 400, still: 50, draws: true }, 0.85, 600, 350, 450],
			// It holds far more than what goes at first.
			["wide and far", { perMs: 2_500, oneWay: 100 }, 0.8, 600, 350, 450],
			// A session warmed, which the user opens as they go into a terminal.
			["warmed, then open", { perMs: 92, oneWay: 160, ahead: "until typing" }, 0.75, 1_000, 700, 1_000],
			["warmed, wide and far", { perMs: 2_500, oneWay: 100, ahead: "until typing" }, 0.3, 500, 350, 450],
			["warmed all along", { perMs: 92, oneWay: 160, ahead: "always" }, 0.75, 1_000, 700, 1_000],
		] as const) {
			const film = await filmOver(line);
			expect({
				name,
				...film,
				isSoon: film.first < first && film.middle < middle && film.late < late,
				isUsed: film.used > used,
			}).toMatchObject({ name, isSoon: true, isUsed: true });
		}
	});

	it("sends everything to a phone that answers no ping, once its patience is over", async () => {
		const { outbox, out, wait } = phone();
		for (let n = 0; n < 50; n++) outbox.send(page(n), "s:7");
		expect(out.length).toBeLessThan(50);
		wait(6_000);
		outbox.send(page(50), "s:7");
		expect(out.length).toBe(51);
	});

	it("gives sessions followed ahead of need what the line has left, until the phone looks at one", () => {
		const { outbox, out, pong } = phone();
		outbox.later("s:5", true);
		for (let n = 0; n < 30; n++) outbox.send(page(n).replace('"s":7', '"s":5'), "s:5");
		const sent = out.length;
		// The session the user opens now goes before the ones warmed earlier.
		outbox.send(page(100), "s:7");
		outbox.send('{"s":5,"f":{"type":"message_update"}}', "s:5");
		pong(100);
		expect(JSON.parse(out[sent]!).f.n).toBe(100);
		// Looked at: what of it waits goes in its order, before nothing else that waits.
		outbox.later("s:5", false);
		while (out.length < 32) pong(100);
		const five = out.filter(text => text.startsWith('{"s":5'));
		expect(five.at(-1)).toBe('{"s":5,"f":{"type":"message_update"}}');
		expect(five.slice(0, -1).map(text => JSON.parse(text).f.n)).toEqual(Array.from({ length: 30 }, (_, n) => n));
	});

	it("lets pages go between screens that never stop, and a letter's screen before pages", () => {
		const { outbox, out, pong } = phone();
		const screen = (n: number, chars: number) => `{"v":"a","n":${n},"rows":"${"x".repeat(chars)}"}`;
		for (let n = 0; n < 40; n++) outbox.send(page(n), "s:7");
		let before = out.length;
		// Several programs draw all the time: there is always a screen that could go.
		for (let n = 0; n < 400; n++) outbox.send(screen(n, page(0).length), `v:${n % 4}`, { urgent: true });
		while (out.slice(before).filter(text => text.startsWith('{"s"')).length < 20) pong(100);
		const pageAt = out.flatMap((text, at) => (at >= before && text.startsWith('{"s"') ? [at] : []));
		// 20 pages, and hardly more screens among them.
		expect(pageAt[19]! - before).toBeLessThanOrEqual(40);
		while (out.length < 440) pong(100);
		// A list that changes all the time takes no turn of a page's.
		const change = '{"t":"sessions","changed":[{"pid":1}]}';
		outbox.send(page(99), "s:9");
		for (let n = 0; n < 60 && !out.includes(page(99)); n++) {
			outbox.send(change, "list", { merge: SESSIONS });
			for (let more = 0; more < 20; more++)
				outbox.send(screen(n, page(0).length), `v:${more % 4}`, { urgent: true });
			pong(100);
		}
		expect(out).toContain(page(99));
		while (outbox.send("{}", "main") === false) pong(100);
		// As many pages as it takes until one waits for the line.
		for (let n = 0; outbox.send(page(n), "s:8"); n++);
		before = out.length;
		outbox.send(screen(900, 60), "v:9", { urgent: true });
		// What comes while nothing can go costs the screen that waits nothing.
		for (let n = 0; n < 100; n++) outbox.send("{}", "main");
		expect(out).toHaveLength(before);
		pong(100);
		expect(out[before]).toBe(screen(900, 60));
	});

	it("ends the connection of a phone that takes nothing while more waits than a socket holds", () => {
		const box = phone();
		const big = `{"t":"result","data":"${"x".repeat(1024 * 1024)}"}`;
		for (let n = 0; n < 16 && !box.ended; n++) box.outbox.send(big, "main");
		expect(box.ended).toBe(false);
		box.outbox.send(big, "main");
		expect(box.ended).toBe(true);
		expect(box.outbox.send("{}", "main")).toBe(false);
	});

	it("lets nothing behind a session's end go before it", () => {
		const { outbox, out, pong } = phone();
		for (let n = 0; n < 30; n++) outbox.send(page(n), "s:5");
		outbox.send('{"t":"closed","pid":5}', "s:5", { barrier: true });
		outbox.send('{"t":"sessions","changed":[{"pid":9,"sessionId":"was-5"}]}', "list", { merge: SESSIONS });
		while (out.length < 32) pong(100);
		expect(out.slice(-2)).toEqual([
			'{"t":"closed","pid":5}',
			'{"t":"sessions","changed":[{"pid":9,"sessionId":"was-5"}]}',
		]);
	});

	it("merges no change of the list into one that waits before a session's end", () => {
		const { outbox, out, pong } = phone();
		for (let n = 0; n < 30; n++) outbox.send(page(n), "s:9");
		outbox.send('{"t":"sessions","changed":[{"pid":1,"status":"idle"}]}', "list", { merge: SESSIONS });
		outbox.send(page(100).replace('"s":7', '"s":5'), "s:5");
		outbox.send('{"t":"closed","pid":5}', "s:5", { barrier: true });
		outbox.send('{"t":"sessions","changed":[{"pid":6,"sessionId":"was-5"}]}', "list", { merge: SESSIONS });
		while (out.length < 34) pong(100);
		const closed = out.indexOf('{"t":"closed","pid":5}');
		expect(out.indexOf('{"t":"sessions","changed":[{"pid":6,"sessionId":"was-5"}]}')).toBeGreaterThan(closed);
		expect(out.indexOf('{"t":"sessions","changed":[{"pid":1,"status":"idle"}]}')).toBeLessThan(closed);
	});

	it("keeps changes of the terminals behind the answer they build on", () => {
		const { outbox, out, pong } = phone();
		for (let n = 0; n < 30; n++) outbox.send(page(n), "s:5");
		const answer = `{"t":"result","id":"c1","data":[${'{"id":"@1"},'.repeat(LARGE_FRAME / 10)}{"id":"@2"}]}`;
		outbox.send(answer, "main");
		outbox.send('{"t":"terminals","gone":["@1"]}', "main", { merge: TERMINALS });
		while (out.length < 32) pong(100);
		expect(out.indexOf(answer)).toBeLessThan(out.indexOf('{"t":"terminals","gone":["@1"]}'));
	});

	it("sends what is followed ahead of need to a phone that answers no ping, once its patience is over", async () => {
		const { outbox, out, wait } = phone();
		outbox.later("s:5", true);
		outbox.send(page(0), "s:7");
		wait(4_990);
		// Held at half the window, with nothing else to come: the patience alone lets them go.
		for (let n = 0; n < 20; n++) outbox.send(page(n), "s:5");
		expect(out.length).toBeLessThan(21);
		wait(20);
		await Bun.sleep(50);
		expect(out.length).toBe(21);
	});

	it("merges changes of the list that wait, and never the whole list", () => {
		const { outbox, out, pong } = phone();
		for (let n = 0; n < 40; n++) outbox.send(page(n), "s:7");
		const sent = out.length;
		outbox.send('{"t":"sessions","sessions":[]}', "list");
		outbox.send('{"t":"sessions","changed":[{"pid":1,"status":"working"},{"pid":2,"status":"idle"}]}', "list", {
			merge: SESSIONS,
		});
		outbox.send('{"t":"sessions","changed":[{"pid":1,"status":"idle"}],"gone":[2]}', "list", { merge: SESSIONS });
		outbox.send('{"t":"sessions","changed":[{"pid":3,"status":"asking"}]}', "list", { merge: SESSIONS });
		expect(out.length).toBe(sent);
		pong(100);
		// Before the pages that wait: the whole list, then one change with the newest of each.
		expect(out.slice(sent, sent + 2).map(text => JSON.parse(text))).toEqual([
			{ t: "sessions", sessions: [] },
			{
				t: "sessions",
				changed: [
					{ pid: 1, status: "idle" },
					{ pid: 3, status: "asking" },
				],
				gone: [2],
			},
		]);
	});
});
