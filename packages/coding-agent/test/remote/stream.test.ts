/**
 * CONTRACT 3b: what a client does in its views is one stream in the order it came, which the PC delivers where tmux
 * says, through `omp remote stdio` on a tmux server of the test's own.
 */
import { describe, expect } from "bun:test";
import { isRecord } from "@oh-my-pi/pi-utils";
import { STEP_MS } from "../../src/remote/view";
import { until } from "../home/lab";
import { Phone, Service } from "./phone";
import { ScreenClient } from "./screen-client";
import { CLI, type Frame, Home, Wire } from "./wire";
import { keysTest, windowsTest } from "../home/tmux-at";

/** What tmux shows of the pane its workspace id names, a line each. */
async function screenOf(home: Home, id: string): Promise<string[]> {
	return (await home.tmux(["capture-pane", "-p", "-t", /%\d+$/.exec(id)![0]])).split("\n").map(line => line.trimEnd());
}

const ranOf = (n: number) => (frame: Frame) => isRecord(frame.ran) && frame.ran.n === n;

/** Where in what the hub sent the first frame that `match` takes stands, after the client's frame `after`. */
function heardAt(wire: Wire, after: number, match: (frame: Frame) => boolean): number {
	return wire.log.findIndex((entry, at) => at > after && entry.from === "hub" && match(entry.frame));
}

/**
 * Command `n`, which the client sent as the frame at `sent` of the log, and what showed it, `shows`: its outcome comes,
 * once. The hub holds the views' steps while a command runs, for a step at most (STEP_MS), so that the screen is never
 * more than a step late: of one the client heard back from within a step of sending it, which answered within a step of
 * starting, the outcome stands before any step that shows what it did.
 */
async function toldOnce(wire: Wire, sent: number, n: number, shows: (frame: Frame) => boolean): Promise<void> {
	await until(() => heardAt(wire, sent, ranOf(n)) >= 0, `the outcome of command ${n}`);
	const told = heardAt(wire, sent, ranOf(n));
	if (wire.log[told]!.at - wire.log[sent]!.at < STEP_MS) expect(told).toBeLessThan(heardAt(wire, sent, shows));
	expect(wire.log.filter(entry => entry.from === "hub" && ranOf(n)(entry.frame))).toHaveLength(1);
}

describe.skipIf(process.platform === "win32" || !Bun.which("tmux"))("one stream of what a client does", () => {
	keysTest(
		"keeps the order of what two views of one pane send, a command between them",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			expect((await wire.next(frame => frame.t === "ready")).features).toContain("input-stream");
			const [a, b] = [new ScreenClient(wire, "a"), new ScreenClient(wire, "b")];
			a.open(pane, 100, 30, false);
			b.open(pane, 100, 30, false);
			await a.until(() => a.rows > 0);
			await b.until(() => b.rows > 0);
			// Typed in one view, a command in the other, Enter in the first: the pane gets them in that order.
			a.send([{ t: "echo first" }], 0);
			b.send([{ c: "send-keys -l ' second'", n: 1 }], 0);
			a.send([{ k: "Enter" }], 1);
			expect(await wire.next(ranOf(1))).toMatchObject({
				v: "b",
				ran: { n: 1, pane: { id: pane.id, pid: pane.pid } },
			});
			await until(async () => (await screenOf(home, pane.id)).includes("first second"), "the line in its order");
		},
		60_000,
	);

	keysTest(
		"sends what comes behind a command where the command leaves the keys, and nothing after one tmux refuses",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 100, 30, false);
			await view.until(() => view.rows > 0);

			// A split, and typing right behind it before its outcome showed: the typing goes to the new pane.
			view.send([{ c: "split-window", n: 1 }, { t: "echo in-new" }, { k: "Enter" }], 0);
			const { ran } = (await wire.next(ranOf(1))) as { ran: { pane: { id: string } } };
			expect(ran.pane.id).not.toBe(pane.id);
			// Typed before its shell read it, the line shows as the terminal echoed it.
			await until(
				async () => (await screenOf(home, ran.pane.id)).join("\n").includes("echo in-new"),
				"the typing there",
			);
			expect((await screenOf(home, pane.id)).join("\n")).not.toContain("in-new");

			// One tmux refuses: what came behind it, unseen, goes nowhere, and the view says so.
			view.send([{ c: "no-such-command", n: 2 }, { t: "echo never" }, { k: "Enter" }], 1);
			expect((await wire.next(ranOf(2))) as { ran: { error?: string } }).toMatchObject({
				ran: { error: expect.any(String) },
			});
			await view.until(() => view.lost > 0);
			const shown = [...(await screenOf(home, pane.id)), ...(await screenOf(home, ran.pane.id))].join("\n");
			expect(shown).not.toContain("never");
		},
		60_000,
	);

	keysTest(
		"says which input a picture is complete up to: it holds all of that and nothing after it, however fast it is typed",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a", 120);
			view.open(pane, 100, 30, false);
			await view.until(() => view.complete.has(0) && (view.text()[view.cursor[0]] ?? "") === "$");
			const words = ": the quick brown fox jumps over";
			for (const [at, letter] of [...words].entries()) {
				view.send([{ t: letter }], 0, at + 1);
				// As fingers do: some together, some apart.
				await Bun.sleep([5, 20, 90, 140][at % 4]!);
			}
			await view.until(() => view.complete.has(words.length));
			expect(view.complete.size).toBeGreaterThan(8);
			view.complete.delete(0);
			for (const [typed, line] of view.complete)
				expect([typed, line]).toEqual([typed, `$ ${words.slice(0, typed)}`.trimEnd()]);
			// A key no program answers counts as well, and so does one tmux does not know.
			view.send([{ k: "F12" }], 0, words.length + 1);
			view.send([{ k: "No-Such-Key" }], 0, words.length + 2);
			await view.until(() => view.complete.has(words.length + 2));
			// Nor is a picture complete up to a command that still runs, however long it takes.
			view.send([{ c: "run-shell 'sleep 1'", n: 1 }], 0, words.length + 3);
			const ran = wire.next(ranOf(1));
			expect(await Promise.race([ran, view.until(() => view.complete.has(words.length + 3))])).toBeDefined();
			await view.until(() => view.complete.has(words.length + 3));
		},
		60_000,
	);

	keysTest(
		"goes on with a program that writes as its window takes the size of the view",
		async () => {
			await using home = new Home();
			const pane = await home.shell([
				"sh",
				"-c",
				"i=0; while :; do i=$((i+1)); printf '\\r%s ' $i; sleep 0.002; done",
			]);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			await wire.next(frame => frame.t === "ready");
			// What it writes before its first picture is there comes from a pane nobody shows yet.
			const still: number[] = [];
			for (let at = 0; at < 24; at++) {
				const view = new ScreenClient(wire, at);
				view.open(pane, 80 + at, 24 + (at % 3));
				await view.until(() => /\d/.test(view.text()[0] ?? ""));
				const shown = view.text()[0];
				await view.until(() => view.text()[0] !== shown, 1_000).catch(() => still.push(at));
				wire.send({ v: view.v, close: true });
				await Bun.sleep(100);
			}
			expect(still).toEqual([]);
		},
		60_000,
	);

	keysTest(
		"goes on with a program that writes while the computer is too busy to open its view",
		async () => {
			await using home = new Home();
			// Much at a time, as a program that draws its whole screen: a second of it is more than the pipes between hold.
			const draws = `p=$(printf '%02500d' 0); i=0; while :; do i=$((i+1)); printf '\\033[H\\033[2J%s\\n%s' $i $p; sleep 0.01; done`;
			const pane = await home.shell(["sh", "-c", draws]);
			// A hook of the user's runs for what they do, not for what the computer asks by itself once all is still.
			await home.tmux(["set-hook", "-g", "after-start-server", "set-option -g @asked yes"]).catch(() => undefined);
			await home.tmux(["set-hook", "-g", "after-display-message", "set-option -ag @messages x"]);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			await wire.next(frame => frame.t === "ready");
			// tmux pauses a pane for a client a second behind: also while that takes the first picture of it, wherever in its
			// opening it stands still.
			const still: number[] = [];
			for (const [at, ms] of [2, 5, 8, 12, 16, 20, 25, 30, 40, 60].entries()) {
				const view = new ScreenClient(wire, `view ${at}`);
				view.open(pane, 100, 30, false);
				await Bun.sleep(ms);
				wire.child.kill("SIGSTOP");
				await Bun.sleep(1_600);
				wire.child.kill("SIGCONT");
				await view.until(() => /\d/.test(view.text()[0] ?? ""));
				await Bun.sleep(700);
				const shown = view.text()[0];
				await Bun.sleep(700);
				if (view.text()[0] === shown) still.push(ms);
				wire.send({ v: view.v, close: true });
				await Bun.sleep(300);
			}
			expect(still).toEqual([]);
			const messages = async () => (await home.tmux(["show-options", "-gqv", "@messages"])).trim().length;
			const idle = new ScreenClient(wire, "idle");
			await home.tmux(["respawn-pane", "-k", "-t", /%\d+$/.exec(pane.id)![0], "printf quiet; sleep 60"]);
			idle.open(
				{ id: pane.id, pid: Number((await home.tmux(["display-message", "-p", "#{pane_pid}"])).trim()) },
				100,
				30,
				false,
			);
			await idle.until(() => idle.text()[0] === "quiet");
			const before = await messages();
			await Bun.sleep(1_500);
			expect(await messages()).toBe(before);
		},
		60_000,
	);

	keysTest(
		"never shows what a program left as the one that took its pane over",
		async () => {
			await using home = new Home();
			const pane = await home.shell(["sh", "-c", "printf 'Password: '; sleep 60"]);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 100, 30, false);
			await view.until(() => view.text()[0] === "Password:");
			const shown: string[] = [];
			const apply = view.apply.bind(view);
			view.apply = step => {
				apply(step);
				if (step.pane) shown.push(view.text()[0]!);
			};
			await home.tmux(["respawn-pane", "-k", "-t", /%\d+$/.exec(pane.id)![0], "printf 'another program'; sleep 60"]);
			await view.until(() => view.text()[0] === "another program");
			expect(shown).toHaveLength(1);
			expect(shown[0]).not.toContain("Password");
		},
		60_000,
	);

	keysTest(
		"never lets one client's command redirect another's typing",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using service = new Service(home);
			const [phone, other] = [await Phone.create(), await Phone.create()];
			const [device, otherDevice] = [await service.pair(phone), await service.pair(other)];
			const [link, otherLink] = [await service.connect(phone, device), await service.connect(other, otherDevice)];
			const [view, otherView] = [new ScreenClient(link, "a"), new ScreenClient(otherLink, "b")];
			view.open(pane, 100, 30, false);
			otherView.open(pane, 100, 30, false);
			await view.until(() => view.rows > 0);
			await otherView.until(() => otherView.rows > 0);

			// One client splits the window and has not seen the outcome; the other types meanwhile, into the pane it shows.
			view.send([{ c: "split-window", n: 1 }], 0);
			otherView.send([{ t: "echo from-the-other" }, { k: "Enter" }], 0);
			const { ran } = (await link.next(ranOf(1))) as { ran: { pane: { id: string } } };
			await until(async () => (await screenOf(home, pane.id)).includes("from-the-other"), "the other's typing");
			expect((await screenOf(home, ran.pane.id)).join("\n")).not.toContain("from-the-other");
			link.close();
			otherLink.close();
		},
		60_000,
	);

	keysTest(
		"tells a command's outcome once, and before any step that shows what it did when it answered within a step",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env, true);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 100, 30, false);
			await view.until(() => view.rows > 0);
			await view.quiet();

			// What the pane shows after it.
			let sent = wire.log.length;
			view.send([{ c: "send-keys -l shown-after", n: 1 }], 0);
			await view.until(() => view.text().some(line => line.includes("shown-after")));
			await toldOnce(wire, sent, 1, frame => frame.v === "a" && JSON.stringify(frame).includes("shown-after"));

			// What the window looks like after it: the pane is half as high.
			await view.quiet();
			sent = wire.log.length;
			view.send([{ c: "split-window", n: 2 }], 1);
			await view.until(() => view.rows < 30);
			await toldOnce(wire, sent, 2, frame => frame.v === "a" && Array.isArray(frame.size));
		},
		60_000,
	);

	keysTest(
		"lets the screen go on while a command runs long, and tells its outcome when it ran",
		async () => {
			await using home = new Home();
			const pane = await home.shell(["sh", "-c", "while :; do date +%s%N; sleep 0.05; done"]);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env, true);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 100, 30, false);
			await view.until(() => view.rows > 0);
			const sent = wire.log.length;
			view.send([{ c: "run-shell 'sleep 1'", n: 1 }], 0);
			await wire.next(ranOf(1), 10_000);
			const told = heardAt(wire, sent, ranOf(1));
			// The pane wrote twenty times a second all along: its steps went on before the outcome came.
			const steps = wire.log
				.slice(sent, told)
				.filter(({ from, frame }) => from === "hub" && frame.v === "a" && "n" in frame);
			expect(steps.length).toBeGreaterThan(5);
		},
		60_000,
	);

	windowsTest(
		"gives up a long command of a client that left, and gives its window back at once",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			const wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 60, 20);
			await view.until(() => view.steps.some(step => step.sizes === true));
			view.send([{ c: "run-shell 'sleep 30'", n: 1 }, { t: "echo typed-before-it-left" }], 0);
			await Bun.sleep(300);
			// The client goes: its service ends once all it changed is given back, not once the command would have ended.
			const at = performance.now();
			wire.child.stdin.end();
			expect(
				await Promise.race([wire.child.exited.then(() => "ended"), Bun.sleep(10_000).then(() => "still there")]),
			).toBe("ended");
			expect(performance.now() - at).toBeLessThan(10_000);
			expect(await home.windowSize(pane.window)).toBe("100x30");
			expect((await home.tmux(["list-clients"])).trim()).toBe("");
		},
		60_000,
	);

	windowsTest(
		"says beside its end what went nowhere once its window was gone",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 100, 30, false);
			await view.until(() => view.rows > 0);
			// A command that takes its time, typing behind it, and the window ends meanwhile.
			view.send([{ c: "run-shell 'sleep 1'", n: 1 }, { t: "echo after-the-end" }, { k: "Enter" }], 0);
			await home.tmux(["kill-window", "-t", pane.window]);
			await view.until(() => view.ended !== undefined);
			// Told once, beside its end or in a step just before it.
			expect(view.steps.at(-1)).toMatchObject({ end: "closed" });
			expect(view.lost).toBe(1);
		},
		60_000,
	);

	windowsTest(
		"goes on with the pane tmux made active when its own ends, and ends with its window",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			const [other, pid] = (
				await home.tmux(["split-window", "-t", pane.pane, "-P", "-F", "#{pane_id} #{pane_pid}", "--", "sh", "-i"])
			)
				.trim()
				.split(" ");
			const split = { id: pane.id.replace(/%\d+$/, other!), pid: Number(pid) };
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(split, 100, 30, false);
			await view.until(() => view.rows > 0);

			await home.tmux(["kill-pane", "-t", other!]);
			await view.until(() => view.pane !== undefined);
			expect(view.pane).toEqual({ id: pane.id, pid: pane.pid });
			expect(view.ended).toBeUndefined();
			view.send([{ t: "echo moved" }, { k: "Enter" }]);
			await until(
				async () => (await screenOf(home, pane.id)).includes("moved"),
				"the typing in the pane it shows now",
			);
			await view.until(() => view.text().some(line => line.trim() === "moved"));

			await home.tmux(["kill-window", "-t", pane.window]);
			await view.until(() => view.ended !== undefined);
			expect(view.ended).toBe("closed");
		},
		60_000,
	);

	windowsTest(
		"types into the pane it went on with only once the client has that pane's picture",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			const [other, pid] = (
				await home.tmux(["split-window", "-t", pane.pane, "-P", "-F", "#{pane_id} #{pane_pid}", "--", "sh", "-i"])
			)
				.trim()
				.split(" ");
			const split = { id: pane.id.replace(/%\d+$/, other!), pid: Number(pid) };
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			// A slow road: what the client has seen is told two seconds later.
			const view = new ScreenClient(wire, "a", 2_000);
			view.open(split, 100, 30, false);
			await view.until(() => view.rows > 0);
			await Bun.sleep(2_200);
			await home.tmux(["kill-pane", "-t", other!]);
			await view.until(() => view.pane !== undefined);
			view.send([{ t: "echo stray" }, { k: "Enter" }]);
			await view.until(() => view.lost > 0);
			expect((await screenOf(home, pane.id)).join("\n")).not.toContain("stray");
			await Bun.sleep(2_200);
			view.send([{ t: "echo meant" }, { k: "Enter" }]);
			await until(
				async () => (await screenOf(home, pane.id)).includes("meant"),
				"the typing after its picture was seen",
			);
		},
		60_000,
	);

	keysTest.each(["command", "numbered"] as const)(
		"makes the pane of a view that is not active the active one with select-pane, through %s, and it stays so",
		async how => {
			await using home = new Home();
			const pane = await home.shell(["sleep", "600"]);
			// The split is the active pane; the view shows the first.
			await home.tmux(["split-window", "-t", pane.pane, "--", "sleep", "600"]);
			const active = async () =>
				(await home.tmux(["list-panes", "-t", pane.window, "-F", "#{pane_id}#{?pane_active, active,}"]))
					.trim()
					.split("\n");
			expect(await active()).not.toContain(`${pane.pane} active`);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(pane, 50, 30, false);
			await view.until(() => view.rows > 0);
			if (how === "command") {
				const answer = await wire.ask("terminal", { do: "command", pane, command: "select-pane" });
				expect(answer.error).toBeUndefined();
			} else {
				view.send([{ c: "select-pane", n: 1 }], 0);
				await wire.next(ranOf(1));
			}
			expect(await active()).toContain(`${pane.pane} active`);
			await Bun.sleep(500);
			expect(await active()).toContain(`${pane.pane} active`);
		},
		60_000,
	);

	windowsTest(
		"types through each view into its own pane, of windows in sessions of their own",
		async () => {
			await using home = new Home();
			const [one, two] = [await home.shell(), await home.shell()];
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const [a, b] = [new ScreenClient(wire, "a"), new ScreenClient(wire, "b")];
			a.open(one, 100, 30, false);
			b.open(two, 100, 30, false);
			await a.until(() => a.rows > 0);
			await b.until(() => b.rows > 0);
			b.send([{ t: "echo into-two" }, { k: "Enter" }]);
			a.send([{ t: "echo into-one" }, { k: "Enter" }]);
			await until(async () => (await screenOf(home, two.id)).includes("into-two"), "the typing of the second view");
			await until(async () => (await screenOf(home, one.id)).includes("into-one"), "the typing of the first view");
			expect(b.ended).toBeUndefined();
		},
		60_000,
	);

	windowsTest(
		"takes no window's size for a view closed before its window opened, from a view of another client that holds it",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using first = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const holds = new ScreenClient(first, "a");
			holds.open(pane, 60, 20);
			await holds.until(() => holds.steps.some(step => step.sizes === true));
			// Another client, whose window opens anew: its view asks for the size, and closes before the window opened.
			await using second = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			await second.next(frame => frame.t === "ready");
			const leaves = new ScreenClient(second, "b");
			leaves.open(pane, 80, 24);
			second.send({ v: "b", close: true });
			await Bun.sleep(1500);
			expect(await home.windowSize(pane.window)).toBe("60x20");
			expect(holds.steps.some(step => step.sizes === false)).toBe(false);
		},
		60_000,
	);

	windowsTest(
		"sends nothing typed behind the last pane of a window closed by a command into another window of its session",
		async () => {
			await using home = new Home();
			const first = await home.shell();
			// A second window of the session, not its current one: its last pane closes.
			const session = (await home.tmux(["display-message", "-p", "-t", first.pane, "#{session_id}"])).trim();
			const [window, id, pid] = (
				await home.tmux([
					"new-window",
					"-d",
					"-t",
					`${session}:`,
					"-P",
					"-F",
					"#{window_id} #{pane_id} #{pane_pid}",
					"--",
					"sh",
					"-i",
				])
			)
				.trim()
				.split(" ");
			const closing = { id: first.id.replace(/@\d+%\d+$/, `${window}${id}`), pid: Number(pid) };
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(closing, 100, 30, false);
			await view.until(() => view.rows > 0);
			view.send([{ c: "kill-pane", n: 1 }, { t: "echo stray" }, { k: "Enter" }], 0);
			const told = (await wire.next(ranOf(1))) as { ran: { error?: string } };
			expect(told.ran.error).toBeDefined();
			await Bun.sleep(800);
			expect((await screenOf(home, first.id)).join("\n")).not.toContain("stray");
		},
		60_000,
	);

	/** A window more in `first`'s session, not its current one, with a shell: its pane as a client names it. */
	async function windowBeside(home: Home, first: { id: string }, session: string) {
		const [window, id, pid] = (
			await home.tmux([
				"new-window",
				"-d",
				"-t",
				`${session}:`,
				"-P",
				"-F",
				"#{window_id} #{pane_id} #{pane_pid}",
				"--",
				"sh",
				"-i",
			])
		)
			.trim()
			.split(" ");
		return { window: window!, id: first.id.replace(/@\d+%\d+$/, `${window}${id}`), pid: Number(pid) };
	}

	keysTest(
		"keeps typing behind a slow command in its window, while another terminal of the user goes to another window",
		async () => {
			await using home = new Home();
			const first = await home.shell();
			const session = (await home.tmux(["display-message", "-p", "-t", first.pane, "#{session_id}"])).trim();
			const viewed = await windowBeside(home, first, session);
			const elsewhere = await windowBeside(home, first, session);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(viewed, 100, 30, false);
			await view.until(() => view.rows > 0);
			view.send([{ c: "run-shell 'sleep 1'", n: 1 }, { t: "echo after-the-script" }, { k: "Enter" }], 0);
			await Bun.sleep(300);
			// The owner, in a terminal of their own, goes from the first window to a third while the script runs.
			await home.tmux(["select-window", "-t", elsewhere.window]);
			const { ran } = (await wire.next(ranOf(1), 10_000)) as { ran: { pane: { id: string } } };
			expect(ran.pane.id).toBe(viewed.id);
			await until(
				async () => (await screenOf(home, viewed.id)).join("\n").includes("after-the-script"),
				"the typing",
			);
			expect((await screenOf(home, elsewhere.id)).join("\n")).not.toContain("after-the-script");
		},
		60_000,
	);

	windowsTest(
		"sends nothing typed behind the last pane of the session's current window, closed by a command, anywhere",
		async () => {
			await using home = new Home();
			const first = await home.shell();
			const session = (await home.tmux(["display-message", "-p", "-t", first.pane, "#{session_id}"])).trim();
			const other = await windowBeside(home, first, session);
			await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
			const view = new ScreenClient(wire, "a");
			view.open(first, 100, 30, false);
			await view.until(() => view.rows > 0);
			// The first window is the session's current one: as it closes, tmux makes the other one current.
			view.send([{ c: "kill-pane", n: 1 }, { t: "echo stray" }, { k: "Enter" }], 0);
			const told = (await wire.next(ranOf(1))) as { ran: { error?: string } };
			expect(told.ran.error).toBeDefined();
			await Bun.sleep(800);
			expect((await screenOf(home, other.id)).join("\n")).not.toContain("stray");
		},
		60_000,
	);

	keysTest(
		"runs one client's command while another's runs long in the same window, and the other's leaving ends only its own",
		async () => {
			await using home = new Home();
			const pane = await home.shell();
			await using service = new Service(home);
			const [phone, other] = [await Phone.create(), await Phone.create()];
			const [device, otherDevice] = [await service.pair(phone), await service.pair(other)];
			const [link, otherLink] = [await service.connect(phone, device), await service.connect(other, otherDevice)];
			const [view, otherView] = [new ScreenClient(link, "a"), new ScreenClient(otherLink, "b")];
			view.open(pane, 100, 30, false);
			otherView.open(pane, 100, 30, false);
			await view.until(() => view.rows > 0);
			await otherView.until(() => otherView.rows > 0);
			view.send([{ c: "run-shell 'sleep 30'", n: 1 }], 0);
			await Bun.sleep(300);
			otherView.send([{ c: "send-keys -l from-the-other", n: 1 }], 0);
			const told = (await otherLink.next(ranOf(1), 5_000)) as { ran: { error?: string } };
			expect(told.ran.error).toBeUndefined();
			// The first client goes; a command of the other's, still running, is not given up with it.
			otherView.send([{ c: "run-shell 'sleep 1'", n: 2 }], 1);
			await Bun.sleep(300);
			link.close();
			const second = (await otherLink.next(ranOf(2), 10_000)) as { ran: { error?: string } };
			expect(second.ran.error).toBeUndefined();
			await until(
				async () => (await screenOf(home, pane.id)).join("\n").includes("from-the-other"),
				"the other's command",
			);
			otherLink.close();
		},
		60_000,
	);
});
