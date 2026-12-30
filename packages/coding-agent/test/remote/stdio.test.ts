/** `omp remote stdio`: the hub's frames on stdin and stdout, on this computer and through a real ssh. */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { CLI, Home, Sshd, Wire } from "./wire";

/** What every transport holds: `ready` first, requests answered, and the end of stdin ending it without a word. */
async function speaksTheHub(wire: Wire): Promise<void> {
	expect(await wire.next()).toEqual({
		t: "ready",
		name: expect.any(String),
		v: 1,
		features: ["terminals", "input-stream"],
		home: expect.stringMatching(/^\//),
	});
	expect(await wire.next()).toEqual({ t: "sessions", sessions: [] });
	expect((await wire.ask("recent")).data).toEqual({ projects: [], sessions: [] });
	expect((await wire.ask("nonsense")).error).toBe("Unknown request: nonsense");
	// Answered at once, after what came before it: a request still on its way answers later.
	const settings = wire.ask("settings");
	expect(await Promise.race([wire.ask("ping"), settings.then(() => "settings first")])).toEqual({
		t: "result",
		id: expect.any(String),
		data: {},
	});
	await settings;
	wire.child.stdin.end();
	expect(await wire.child.exited).toBe(0);
	expect(await new Response(wire.child.stderr).text()).toBe("");
}

describe("omp remote stdio", () => {
	it("speaks the hub's frames, and ends with its input", async () => {
		await using home = new Home();
		await speaksTheHub(new Wire([process.execPath, CLI, "remote", "stdio"], home.env));
	}, 30_000);

	it("serves on when the settings cannot be read, without the theme", async () => {
		await using home = new Home();
		fs.mkdirSync(home.path(".omp/agent"), { recursive: true });
		fs.writeFileSync(home.path(".omp/agent/config.yml"), "theme: [unclosed\n");
		await using wire = new Wire([process.execPath, CLI, "remote", "stdio"], home.env);
		await wire.next(frame => frame.t === "ready");
		// Long enough for the theme to be read and fail.
		await Bun.sleep(2_000);
		expect((await wire.ask("terminals")).data).toEqual([]);
		expect(wire.child.exitCode).toBeNull();
	}, 30_000);

	it.skipIf(!Sshd.available)(
		"does the same through ssh",
		async () => {
			await using home = new Home();
			await using sshd = await Sshd.start();
			await speaksTheHub(new Wire(sshd.ssh(home.stdioCommand())));
		},
		30_000,
	);
});
