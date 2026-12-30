/**
 * `/supervise` (SUPERVISOR-BUILD.md 1): which running sessions this one owns. Alone it lists them; with names or
 * numbers of that list, separated by commas, it owns those in place of the ones before, each session taking it as its
 * supervisor; `off` owns none. Taking a session another supervisor holds says so and asks.
 */
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { MeshPeer } from "../irc/mesh-protocol";
import { clearSubmittedText } from "../slash-commands/helpers/draft";
import type { ParsedSlashCommand, TuiSlashCommandRuntime } from "../slash-commands/types";
import { supervisorOf } from ".";
import { sessionName } from "./names";

/**
 * What each supervisor's last list showed, in which of its conversations: its numbers are those sessions, by their
 * conversation, as they were named; for that conversation only.
 */
const listed = new WeakMap<object, { conversation: string; sessions: { sessionId: string; name: string }[] }>();

export async function handleSuperviseTui(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): Promise<void> {
	const { ctx } = runtime;
	clearSubmittedText(runtime);
	const supervisor = supervisorOf(ctx.session);
	if (!supervisor) return ctx.showWarning("This session cannot supervise.");
	const candidates = supervisor.candidates();
	const self = supervisor.sessionId;
	const titleOf = (peer: MeshPeer) => sessionName(peer, candidates);
	/** The name of the session that supervises `peer`, as its own record says; none for itself or nobody. */
	const holder = (peer: MeshPeer) => {
		const by = peer.supervisedBy?.supervisor;
		if (by === undefined || by === self) return undefined;
		const found = candidates.find(other => other.sessionId === by);
		return found ? titleOf(found) : "a session not running now";
	};
	const args = command.args.trim();
	if (!args) {
		listed.set(supervisor, {
			conversation: self,
			sessions: candidates.map(peer => ({ sessionId: peer.sessionId!, name: titleOf(peer) })),
		});
		if (candidates.length === 0) return ctx.showStatus("No other session runs now.");
		const rows = candidates.map((peer, index) => {
			const by = holder(peer);
			const facts = [
				peer.status === "running" ? "working" : "idle",
				peer.supervisedBy?.supervisor === self ? "yours" : by && `supervised by ${by}`,
			].filter(Boolean);
			return `${index + 1}. ${titleOf(peer)} (${facts.join(", ")})`;
		});
		return ctx.showStatus(`${rows.join("\n")}\n/supervise 1, 3 or by name owns those; /supervise off owns none.`);
	}
	if (args === "off") {
		try {
			await supervisor.own([]);
		} catch (error) {
			return ctx.showWarning(errorMessage(error));
		}
		return ctx.showStatus("This session supervises nothing now.");
	}
	const chosen: MeshPeer[] = [];
	for (const wanted of args
		.split(",")
		.map(part => part.trim())
		.filter(Boolean)) {
		const number = Number(wanted);
		if (Number.isInteger(number) && number >= 1) {
			// A number is one of the list the owner saw, and the session it showed, or nothing.
			const list = listed.get(supervisor);
			const shown = list?.conversation === self ? list.sessions[number - 1] : undefined;
			if (!shown) return ctx.showWarning(`The list shows no ${number}: /supervise alone lists the sessions.`);
			const peer = candidates.find(each => each.sessionId === shown.sessionId);
			if (!peer)
				return ctx.showWarning(`${number}. ${shown.name} no longer runs: /supervise alone lists them anew.`);
			if (!chosen.includes(peer)) chosen.push(peer);
			continue;
		}
		const found = pick(candidates, wanted, titleOf);
		if (found.length !== 1) {
			return ctx.showWarning(
				found.length === 0
					? `No running session is "${wanted}". /supervise alone lists them.`
					: `"${wanted}" names ${found.length} sessions: ${found.map(titleOf).join(", ")}. Say which, or its number.`,
			);
		}
		const peer = found[0]!;
		if (!chosen.includes(peer)) chosen.push(peer);
	}
	const taken = chosen.filter(peer => holder(peer));
	if (taken.length > 0) {
		const which = taken.map(peer => `${titleOf(peer)} (supervised by ${holder(peer)})`).join(", ");
		if (!(await ctx.showHookConfirm("Take over?", `${which}: another supervisor holds it. Take it over?`))) return;
		// Confirmed for the conversation that asked: another one since takes nothing of it.
		if (supervisor.sessionId !== self) {
			return ctx.showWarning("This session went on in another conversation meanwhile: nothing was assigned.");
		}
	}
	try {
		// Each with the holder the owner saw here, and confirmed taking it over from.
		await supervisor.own(
			chosen.map(peer => ({
				sessionId: peer.sessionId!,
				// By the name the owner chose it by: the session goes by it while it does not run.
				title: titleOf(peer),
				file: peer.sessionFile ?? undefined,
				prior: peer.supervisedBy?.supervisor ?? null,
			})),
		);
	} catch (error) {
		return ctx.showWarning(errorMessage(error));
	}
	ctx.showStatus(`Supervising ${chosen.map(titleOf).join(", ")}.`);
}

/** The running sessions `wanted` names: by their name or id, else the names that contain it. One is a pick. */
function pick(candidates: readonly MeshPeer[], wanted: string, titleOf: (peer: MeshPeer) => string): MeshPeer[] {
	const lower = wanted.toLowerCase();
	const exact = candidates.filter(peer => titleOf(peer).toLowerCase() === lower || peer.sessionId === wanted);
	if (exact.length > 0) return exact;
	return candidates.filter(peer => titleOf(peer).toLowerCase().includes(lower));
}
