/** The agent room keeps up when one member says much and another reads slowly. */
import { describe, expect, it } from "bun:test";
import type { ModuleTunnel } from "../../src/daemon/module";
import { agentsModule } from "../../src/daemon/modules/agents";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { AGENT_MESH_KIND, AGENT_MESH_ROOM_KEY, type MeshDown, type MeshState } from "../../src/irc/mesh-protocol";
import { delivered, LocalModuleDaemon } from "../fixtures/local-module-daemon";

/** A member's tunnel as the room sees it: what the room wrote to it, and whether it takes more. */
function member(pid: number) {
	const received: MeshDown[] = [];
	let full = false;
	let drained = Promise.withResolvers<void>();
	let toRoom: ((chunk: Uint8Array) => void) | undefined;
	const end: ModuleTunnel = {
		client: { connectionId: `member-${pid}`, pid, build: "test" },
		send(data) {
			for (const line of String(data).split("\n").filter(Boolean)) received.push(JSON.parse(line));
			return !full;
		},
		drained: () => drained.promise,
		start(onData) {
			toRoom = onData;
		},
		close() {},
	};
	return {
		end,
		received,
		/** Advertises a state titled `title`. */
		say(title: string) {
			const state: MeshState = { project: "/p", sessionFile: null, status: "idle", agents: [], title };
			toRoom?.(new TextEncoder().encode(`${JSON.stringify({ t: "state", state })}\n`));
		},
		/** Sends `body` to the member `toPid`. */
		send(toPid: number, body: string) {
			const message = { t: "send", id: `send-${pid}`, toPid, to: "main", from: "main", body };
			toRoom?.(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
		},
		fill() {
			full = true;
		},
		drain() {
			full = false;
			drained.resolve();
			drained = Promise.withResolvers();
		},
	};
}

/** What `received` says, in order: `title@pid` for a state, `roster[pids]` for a roster. */
function told(received: MeshDown[]): string[] {
	return received.map(message =>
		message.t === "peer"
			? `${message.peer.title}@${message.peer.pid}`
			: message.t === "roster"
				? `roster[${message.peers.map(peer => peer.pid).join(",")}]`
				: message.t === "deliver"
					? `deliver@${message.fromPid}`
					: message.t,
	);
}

describe("the agent room", () => {
	it("gives a reader that cannot keep up the newest of each state once it drained, and the others all of them", async () => {
		const daemon = new LocalModuleDaemon(agentsModule);
		await daemon.open({ kind: AGENT_MESH_KIND, scope: GLOBAL_SCOPE, key: AGENT_MESH_ROOM_KEY, label: "agent mesh" });
		const [loud, slow, fast] = [member(11), member(12), member(13)];
		for (const each of [loud, slow, fast]) await daemon.attachEnd(each.end);
		loud.say("one");
		await delivered();
		slow.fill();
		for (const title of ["two", "three", "four"]) loud.say(title);
		// One that comes meanwhile: its roster holds the states before it.
		const late = member(14);
		await daemon.attachEnd(late.end);
		loud.say("five");
		await delivered();

		expect(told(fast.received)).toEqual([
			"roster[]",
			"one@11",
			"two@11",
			"three@11",
			"four@11",
			"roster[11]",
			"five@11",
		]);
		const beforeDrain = told(slow.received);
		expect(beforeDrain).toEqual(["roster[]", "roster[]", "one@11", "two@11"]);

		slow.drain();
		await delivered();
		expect(told(slow.received).slice(beforeDrain.length)).toEqual(["roster[11]", "five@11"]);
	});

	it("gives a reader that cannot keep up a sender's state before its message", async () => {
		const daemon = new LocalModuleDaemon(agentsModule);
		await daemon.open({ kind: AGENT_MESH_KIND, scope: GLOBAL_SCOPE, key: AGENT_MESH_ROOM_KEY, label: "agent mesh" });
		const reader = member(21);
		await daemon.attachEnd(reader.end);
		reader.say("reader");
		await delivered();
		reader.fill();
		// A newcomer the reader has not heard of yet says who it is, then writes to it.
		const sender = member(22);
		await daemon.attachEnd(sender.end);
		sender.say("sender");
		sender.send(21, "hello");
		await delivered();
		reader.drain();
		await delivered();
		expect(told(reader.received)).toEqual(["roster[]", "roster[21]", "sender@22", "deliver@22"]);
	});
});
