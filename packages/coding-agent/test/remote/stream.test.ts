/**
 * CONTRACT 3b: what a client does in its views is one stream in the order it came, which the PC delivers where tmux
 * says, through `omp remote stdio` on a tmux server of the test's own.
 */
import { describe, expect, it } from "bun:test";
import { isRecord } from "@oh-my-pi/pi-utils";
import { until } from "../home/lab";
import { Phone, Service } from "./phone";
import { ScreenClient } from "./screen-client";
import { CLI, type Frame, Home, Wire } from "./wire";

/** What tmux shows of the pane its workspace id names, a line each. */
async function screenOf(home: Home, id: string): Promise<string[]> {
	return (await home.tmux(["capture-pane", "-p", "-t", /%\d+$/.exec(id)![0]])).split("\n").map(line => line.trimEnd());
}

const ranOf = (n: number) => (frame: Frame) => isRecord(frame.ran) && frame.ran.n === n;

/** Where in what the hub sent the first frame that `match` takes stands, after the client's frame `after`. */
function heardAt(wire: Wire, after: number, match: (frame: Frame) => boolean): number {
	return wire.log.findIndex((entry, at) => at > after && entry.from === "hub" && match(entry.frame));
}

describe.skipIf(process.platform === "win32" || !Bun.which("tmux"))("one stream of what a client does", () => {
	it("keeps the order of what two views of one pane send, a command between them", async () => {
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
		expect(await wire.next(ranOf(1))).toMatchObject({ v: "b", ran: { n: 1, pane: { id: pane.id, pid: pane.pid } } });
		await until(async () => (await screenOf(home, pane.id)).includes("first second"), "the line in its order");
	}, 60_000);

	it("sends what comes behind a command where the command leaves the keys, and nothing after one tmux refuses", async () => {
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
	}, 60_000);

	it("never lets one client's command redirect another's typing", async () => {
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
	}, 60_000);

	it("tells a command's outcome before any step that shows what it did", async () => {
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
		const told = heardAt(wire, sent, ranOf(1));
		expect(told).toBeGreaterThan(-1);
		expect(told).toBeLessThan(
			heardAt(wire, sent, frame => frame.v === "a" && JSON.stringify(frame).includes("shown-after")),
		);

		// What the window looks like after it: the pane is half as high.
		await view.quiet();
		sent = wire.log.length;
		view.send([{ c: "split-window", n: 2 }], 1);
		await view.until(() => view.rows < 30);
		const toldSplit = heardAt(wire, sent, ranOf(2));
		expect(toldSplit).toBeGreaterThan(-1);
		expect(toldSplit).toBeLessThan(heardAt(wire, sent, frame => frame.v === "a" && Array.isArray(frame.size)));
	}, 60_000);

	it("lets the screen go on while a command runs long, and tells its outcome when it ran", async () => {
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
	}, 60_000);

	it("says beside its end what went nowhere once its window was gone", async () => {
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
		expect(view.steps.at(-1)).toMatchObject({ end: "closed", lost: true });
		expect(view.lost).toBe(1);
	}, 60_000);

	it("goes on with the pane tmux made active when its own ends, and ends with its window", async () => {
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
		await until(async () => (await screenOf(home, pane.id)).includes("moved"), "the typing in the pane it shows now");
		await view.until(() => view.text().some(line => line.trim() === "moved"));

		await home.tmux(["kill-window", "-t", pane.window]);
		await view.until(() => view.ended !== undefined);
		expect(view.ended).toBe("closed");
	}, 60_000);
});
