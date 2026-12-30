/** What a supervisor and its sessions call a session: its title, else its folder, and its id's end beside a namesake. */
import { describe, expect, it } from "bun:test";
import type { MeshPeer } from "@oh-my-pi/pi-coding-agent/irc/mesh-protocol";
import { sessionName } from "@oh-my-pi/pi-coding-agent/supervisor/names";

const peer = (pid: number, sessionId: string, cwd: string, title?: string): MeshPeer => ({
	pid,
	project: cwd,
	cwd,
	sessionFile: null,
	sessionId,
	status: "idle",
	agents: [],
	...(title && { title }),
});

describe("the name of a session", () => {
	it("is its title, else its folder; with the end of its id beside another of the same name, titled or not", () => {
		// Started in the same second: their ids begin alike.
		const first = peer(1, "01a2c747-0000-7000-8000-00000000a1b2", "/work/api");
		const second = peer(2, "01a2c747-0000-7000-8000-00000000c3d4", "/work/api");
		const titled = peer(3, "01a2c747-0000-7000-8000-00000000e5f6", "/work/api", "Release");
		const alone = peer(4, "01a2c747-0000-7000-8000-0000000017a8", "/work/watch");
		const all = [first, second, titled, alone];
		expect(all.map(each => sessionName(each, all))).toEqual(["api 0000a1b2", "api 0000c3d4", "Release", "watch"]);
		// Alone in its folder, it goes by the folder.
		expect(sessionName(first, [first, alone])).toBe("api");
		// A title the same as another's folder is no name of its own either.
		const named = peer(5, "01a2c747-0000-7000-8000-00000000b9c0", "/work/other", "api");
		expect([first, named].map(each => sessionName(each, [first, named]))).toEqual(["api 0000a1b2", "api 0000b9c0"]);
	});
});
