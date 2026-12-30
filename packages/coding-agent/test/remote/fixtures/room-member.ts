/**
 * A session process as the daemon's agent room sees it: once a line comes on stdin, it joins the room with `title`,
 * `project` and its transcript `sessionFile` if given, prints the daemon's pid, and stays until it is killed.
 */
import { daemonClient, openTunnel } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { GLOBAL_SCOPE } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { AGENT_MESH_KIND, AGENT_MESH_ROOM_KEY, type MeshUp } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";

const [title, project, sessionFile] = process.argv.slice(2);
if (!title || !project) throw new Error("usage: room-member <title> <project>");
for await (const _line of console) break;
const daemon = await daemonClient();
const { tunnel } = await openTunnel(daemon, {
	kind: AGENT_MESH_KIND,
	scope: GLOBAL_SCOPE,
	key: AGENT_MESH_ROOM_KEY,
	label: "agent mesh",
});
tunnel.start(
	() => {},
	() => process.exit(0),
);
const state: MeshUp = {
	t: "state",
	state: {
		project,
		sessionFile: sessionFile ?? null,
		sessionId: `session-${process.pid}`,
		status: "idle",
		agents: [],
		title,
	},
};
tunnel.send(`${JSON.stringify(state)}\n`);
console.log(daemon.welcome.daemon.pid);
await new Promise(() => {});
