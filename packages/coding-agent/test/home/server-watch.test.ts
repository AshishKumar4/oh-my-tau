import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ServerWatch } from "./server-watch";

const hasTmux = Bun.which("tmux") !== null;

/** A watch of servers of a folder of their own, and tmux on them. */
function watched() {
	const dir = TempDir.createSync("@omoi-watch-");
	const { TMUX: _, ...outside } = Bun.env;
	const env = { ...outside, TMUX_TMPDIR: dir.path() } as Record<string, string>;
	const command = (label: string) => ["tmux", "-f", "/dev/null", "-L", label];
	const watch = new ServerWatch(command, env);
	const tmux = async (label: string, ...args: string[]) => {
		const child = Bun.spawn([...command(label), ...args], { env, stdout: "pipe", stderr: "ignore" });
		const said = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		return said.trim();
	};
	const runs = (label: string) => Bun.spawnSync([...command(label), "has-session"], { env }).exitCode === 0;
	const start = async (label: string) => {
		await tmux(label, "new-session", "-d", "-x", "80", "-y", "24", "cat");
		await watch.watch(label);
	};
	return { watch, tmux, start, runs, [Symbol.dispose]: () => dir.removeSync() };
}

describe.skipIf(!hasTmux)("the servers of a test, watched", () => {
	it("fail the test when one died while it ran", async () => {
		using lab = watched();
		await lab.start("died");
		await lab.start("lives");
		process.kill(Number(await lab.tmux("died", "display-message", "-p", "#{pid}")), "SIGKILL");
		await expect(lab.watch.end(["died", "lives"])).rejects.toThrow("the tmux server died died");
		expect(lab.runs("lives")).toBe(false);
	});

	it("end well when the test ended one itself, and as the test ends with a window zoomed", async () => {
		using lab = watched();
		await lab.start("ended");
		await lab.tmux("ended", "kill-server");
		await lab.start("zoomed");
		await lab.tmux("zoomed", "split-window", "-d", "cat");
		await lab.tmux("zoomed", "resize-pane", "-Z");
		await lab.watch.end(["ended", "zoomed"]);
		expect(lab.runs("zoomed")).toBe(false);
	});
});
