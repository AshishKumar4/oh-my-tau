import { describe, expect, it } from "bun:test";

/** What a program spawned in `way` sees of `name`. */
async function seen(way: "array" | "object" | "undefined" | "sync", name: string): Promise<string> {
	const cmd = ["sh", "-c", `printf %s "\${${name}-unset}"`];
	if (way === "sync") return Bun.spawnSync(cmd, { stdout: "pipe" }).stdout.toString();
	const child =
		way === "object"
			? Bun.spawn({ cmd, stdout: "pipe" })
			: Bun.spawn(cmd, { stdout: "pipe", ...(way === "undefined" ? { env: undefined } : {}) });
	return new Response(child.stdout).text();
}

describe("what a test spawns", () => {
	it("has the environment of the test as it is now, without the tmux this run may be in", async () => {
		const name = `OMP_HARNESS_SEEN_${process.pid}`;
		process.env[name] = "now";
		try {
			for (const way of ["array", "object", "undefined", "sync"] as const) {
				expect(await seen(way, name)).toBe("now");
				expect(await seen(way, "TMUX")).toBe("unset");
				expect(await seen(way, "TMUX_TMPDIR")).toBe(process.env.TMUX_TMPDIR!);
			}
		} finally {
			delete process.env[name];
		}
	});
});
