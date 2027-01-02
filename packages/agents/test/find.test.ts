/**
 * Several copies of a program on the PATH, as a person has who installed it twice: the first that works with Omoi is
 * taken whichever comes first, it is the one started, and what it starts of itself by name is the same copy.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { findProgram, type ProgramSpec } from "../src/wire/find";
import { AgentProgram } from "../src/wire/process";

const TOOL: ProgramSpec = {
	name: "My tool",
	command: "mytool",
	install: "install it.",
	minVersion: "1.0.0",
	update: "update it.",
	version: output => /(\d+\.\d+\.\d+)/.exec(output)?.[1],
};

/**
 * `mytool` of `version` in its own folder of `dir`: it tells its version, and else says, as a JSON line, which
 * `mytool` a command of its own finds by name.
 */
function copy(dir: TempDir, folder: string, version: string): string {
	const file = dir.join(folder, "mytool");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(
		file,
		`#!/bin/sh\nif [ "$1" = --version ]; then echo "mytool ${version}"; exit 0; fi\necho "{\\"helper\\":\\"$(command -v mytool)\\"}"\n`,
	);
	fs.chmodSync(file, 0o755);
	return file;
}

describe("a program installed twice", () => {
	it("is the first copy on the PATH that is new enough, in either order, and its helpers find that one", async () => {
		await using dir = await TempDir.create("@find-");
		const old = copy(dir, "old", "0.5.0");
		const fresh = copy(dir, "new", "2.0.0");
		for (const order of [
			[dir.join("new"), dir.join("old")],
			[dir.join("old"), dir.join("new")],
		]) {
			const env = { PATH: [...order, "/usr/bin", "/bin"].join(":") };
			const found = await findProgram(TOOL, { env });
			expect(found).toMatchObject({ found: true, path: fresh, version: "2.0.0" });
			if (!found.found) continue;
			const program = new AgentProgram({ command: [found.path], cwd: dir.path(), env });
			const [said] = await Array.fromAsync(program.lines());
			expect(said).toEqual({ helper: fresh });
			await program.close();
		}
		// Where no copy is new enough, the first one's problem is told.
		const none = await findProgram(TOOL, { env: { PATH: [dir.join("old"), "/usr/bin"].join(":") } });
		expect(none).toMatchObject({ found: false, reason: "too_old", path: old });
	});
});
