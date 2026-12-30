/**
 * `agents` module: the switchboard of the agent mesh (`irc/mesh-protocol.ts`).
 *
 * One global unit is the room. Every omp instance, whatever its project,
 * attaches one tunnel. The room fans out peer status to its members and
 * forwards `send`s to the recipient instance and its receipt back.
 * It holds no mailbox: an absent recipient fails the send at once.
 */
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { IrcDeliveryReceipt } from "../../irc/irc-types";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_VERSION,
	lineReader,
	type MeshDown,
	type MeshPeer,
	type MeshUp,
} from "../../irc/mesh-protocol";
import type { DaemonModule, ModuleTunnel, ModuleUnit } from "../module";
import type { UnitPolicy } from "../protocol";

/** How long a forwarded send waits for the recipient's receipt. */
const RECEIPT_TIMEOUT_MS = 30_000;

const POLICY: UnitPolicy = { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };

interface Member {
	tunnel: ModuleTunnel;
	pid: number;
	/** Last advertised state; the member joins the roster with its first. */
	peer?: MeshPeer;
	/**
	 * While its tunnel takes no more, what waits for it, in the order it came: deliveries and receipts each, of rosters
	 * and states only the newest. One loud member must not queue gigabytes behind a slow reader.
	 */
	pending?: Waiting[];
}

/** A line that waits for a member's tunnel: `of` the member whose state it is, {@link ROSTER}, or none for the rest. */
interface Waiting {
	of?: number;
	line: string;
}

/** {@link Waiting.of} for a roster, which no member's pid is. */
const ROSTER = 0;

/** A send forwarded to `toPid`, awaiting its receipt for `originPid`'s request `originId`. */
interface Forward {
	originPid: number;
	originId: string;
	toPid: number;
	to: string;
	timer: NodeJS.Timeout;
}

class RoomUnit implements ModuleUnit {
	label = "agent mesh";
	readonly ready = Promise.resolve();
	readonly exited: Promise<{ exitCode?: number; reason?: string }>;
	readonly #exit = Promise.withResolvers<{ exitCode?: number; reason?: string }>();
	readonly #members = new Map<number, Member>();
	readonly #forwards = new Map<string, Forward>();

	constructor() {
		this.exited = this.#exit.promise;
	}

	pids(): number[] {
		return [];
	}

	busy(): boolean {
		return this.#forwards.size > 0;
	}

	attach(tunnel: ModuleTunnel): void {
		const pid = tunnel.client.pid;
		const member: Member = { tunnel, pid };
		// A reconnecting instance replaces its stale tunnel.
		this.#members.get(pid)?.tunnel.close();
		this.#members.set(pid, member);
		tunnel.start(
			lineReader(message => {
				if (isRecord(message)) this.#onMessage(member, message as unknown as MeshUp);
			}),
			() => {
				if (this.#members.get(pid) !== member) return;
				this.#members.delete(pid);
				for (const [id, forward] of this.#forwards) {
					if (forward.toPid === pid)
						this.#settle(id, { to: forward.to, outcome: "failed", error: `Instance ${pid} left.` });
					else if (forward.originPid === pid) this.#drop(id);
				}
				this.#broadcastRoster();
			},
		);
		this.#broadcastRoster();
	}

	#onMessage(member: Member, message: MeshUp): void {
		if (this.#members.get(member.pid) !== member) return;
		switch (message.t) {
			case "state":
				member.peer = { ...message.state, pid: member.pid };
				this.#tellOthers(member.pid, { t: "peer", peer: member.peer });
				return;
			case "send": {
				const target = this.#members.get(message.toPid);
				const to = message.to;
				if (!target) {
					this.#send(member, {
						t: "receipt",
						id: message.id,
						receipt: {
							to,
							outcome: "failed",
							error: `No live omp instance with pid ${message.toPid}.`,
						},
					});
					return;
				}
				const id = crypto.randomUUID();
				const timer = setTimeout(
					() => this.#settle(id, { to, outcome: "failed", error: "Delivery unconfirmed (timed out)." }),
					RECEIPT_TIMEOUT_MS,
				);
				timer.unref();
				this.#forwards.set(id, {
					originPid: member.pid,
					originId: message.id,
					toPid: message.toPid,
					to,
					timer,
				});
				this.#send(target, {
					t: "deliver",
					id,
					fromPid: member.pid,
					from: message.from,
					to,
					body: message.body,
					...(message.progress ? { progress: true } : {}),
				});
				return;
			}
			case "receipt": {
				const forward = this.#forwards.get(message.id);
				// Only the recipient may answer its delivery.
				if (forward?.toPid === member.pid) this.#settle(message.id, message.receipt);
				return;
			}
			default:
				logger.debug("agent mesh: unknown message", { pid: member.pid });
		}
	}

	#settle(id: string, receipt: IrcDeliveryReceipt): void {
		const forward = this.#drop(id);
		if (!forward) return;
		const origin = this.#members.get(forward.originPid);
		if (origin) this.#send(origin, { t: "receipt", id: forward.originId, receipt });
	}

	#drop(id: string): Forward | undefined {
		const forward = this.#forwards.get(id);
		if (!forward) return undefined;
		clearTimeout(forward.timer);
		this.#forwards.delete(id);
		return forward;
	}

	#broadcastRoster(): void {
		const peers = [...this.#members.values()].flatMap(member => (member.peer ? [member.peer] : []));
		this.#tellOthers(ROSTER, { t: "roster", peers });
	}

	/** Tells every member but `from` the state `message`, written out once for all of them. */
	#tellOthers(from: number, message: Extract<MeshDown, { t: "peer" | "roster" }>): void {
		const line = `${JSON.stringify(message)}\n`;
		for (const member of this.#members.values()) if (member.pid !== from) this.#tell(member, line, from);
	}

	/**
	 * Sends `line` to `member`: a state of `of`, a roster, or with neither a delivery or receipt. A member whose tunnel
	 * is full gets, once it drained, everything in the order it came, but only the newest of each state: a newer one
	 * takes the place of the older, and a roster, which holds every state, the place of the first state waiting. So a
	 * delivery never comes before the state of its sender that came before it.
	 */
	#tell(member: Member, line: string, of?: number): void {
		const pending = member.pending;
		if (pending) {
			// Where the newest takes the place of what it replaces: the same member's state, or for a roster every state.
			const replaced = (each: Waiting) => each.of === of || (of === ROSTER && each.of !== undefined);
			const states = of === undefined ? [] : pending.flatMap((each, at) => (replaced(each) ? [at] : []));
			const [first] = states;
			if (first === undefined) pending.push({ of, line });
			else {
				pending[first] = { of, line };
				for (const at of states.slice(1).reverse()) pending.splice(at, 1);
			}
			return;
		}
		if (member.tunnel.send(line)) return;
		member.pending = [];
		void member.tunnel.drained().then(() => {
			const waiting = member.pending;
			member.pending = undefined;
			if (!waiting || this.#members.get(member.pid) !== member) return;
			for (const each of waiting) this.#tell(member, each.line, each.of);
		});
	}

	/** {@link #tell} for a message that is no state. */
	#send(member: Member, message: MeshDown): void {
		this.#tell(member, `${JSON.stringify(message)}\n`);
	}

	async stop(reason: string): Promise<void> {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove forwards
		for (const id of [...this.#forwards.keys()]) this.#drop(id);
		for (const member of this.#members.values()) member.tunnel.close();
		this.#members.clear();
		this.#exit.resolve({ reason });
	}
}

/** Agent mesh switchboard, one global room unit (key: `AGENT_MESH_ROOM_KEY`). */
export const agentsModule: DaemonModule = {
	kind: AGENT_MESH_KIND,
	version: AGENT_MESH_VERSION,
	policy: () => POLICY,
	open: () => new RoomUnit(),
};
