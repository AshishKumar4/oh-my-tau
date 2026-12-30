/**
 * What the owner calls a session where supervision names it. The start of a session's id is the time it began, the
 * same for sessions started together: its end tells them apart.
 */
import * as path from "node:path";
import type { MeshPeer } from "../irc/mesh-protocol";

/**
 * `peer` among `peers`, the sessions named with it: its title; an untitled one by its folder, with the end of its id
 * when another untitled one of `peers` has the same folder.
 */
export function sessionName(peer: MeshPeer, peers: readonly MeshPeer[]): string {
	if (peer.title) return peer.title;
	const folder = folderOf(peer);
	const twin = peers.some(other => other.pid !== peer.pid && !other.title && folderOf(other) === folder);
	return twin ? `${folder} ${idEnd(peer)}` : folder;
}

/** The end of the session's id, what tells it apart from one started at the same time; its process without one. */
export function idEnd(peer: { sessionId?: string; pid?: number }): string {
	return peer.sessionId ? peer.sessionId.slice(-8) : `process ${peer.pid}`;
}

function folderOf(peer: MeshPeer): string {
	return path.basename(peer.cwd ?? peer.project);
}
