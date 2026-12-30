/**
 * What the owner calls a session where supervision names it. The start of a session's id is the time it began, the
 * same for sessions started together: its end tells them apart.
 */
import * as path from "node:path";
import type { MeshPeer } from "../irc/mesh-protocol";

/**
 * `peer` among `peers`, the sessions named with it: its title, else its folder; with the end of its id when another
 * of `peers` goes by the same, titled or not.
 */
export function sessionName(peer: MeshPeer, peers: readonly MeshPeer[]): string {
	const base = baseName(peer);
	const twin = peers.some(other => other.pid !== peer.pid && baseName(other) === base);
	return twin ? `${base} ${idEnd(peer)}` : base;
}

/** The end of the session's id, what tells it apart from one started at the same time; its process without one. */
export function idEnd(peer: { sessionId?: string; pid?: number }): string {
	return peer.sessionId ? peer.sessionId.slice(-8) : `process ${peer.pid}`;
}

function baseName(peer: MeshPeer): string {
	return peer.title || path.basename(peer.cwd ?? peer.project);
}
