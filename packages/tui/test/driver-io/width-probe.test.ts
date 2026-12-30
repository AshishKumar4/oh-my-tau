/**
 * How wide a real tmux draws characters of ambiguous width, as the driver asks it at start: tmux answers the cursor
 * reports itself, from its own grid, laid out by its own widths (`codepoint-widths`), which is what holds for the rows
 * a program draws in its pane.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const INPUT = path.join(import.meta.dir, "..", "..", "src", "driver", "process", "terminal-input.ts");

/** A program that starts the driver's input on its terminal and writes what it learned of ambiguous widths to `out`. */
const program = (out: string) => `
import { createProcessInput } from ${JSON.stringify(INPUT)};
const input = createProcessInput({ write: data => process.stdout.write(data) });
await input.start();
// The probe waits for nothing; its answer comes with the batch after the startup sentinels.
await Bun.sleep(1000);
require("node:fs").writeFileSync(${JSON.stringify(out)}, String(input.capabilities.ambiguousNarrow));
await input.stop();
process.exit(0);
`;

describe.skipIf(!Bun.which("tmux"))("the width of characters of ambiguous width, as tmux answers it", () => {
	it("is narrow as tmux lays them out, and not once tmux is told they are wide", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "width-probe-"));
		const env = { PATH: Bun.env.PATH ?? "", HOME: dir, TMUX_TMPDIR: dir, TERM: "xterm-256color", LANG: "C.UTF-8" };
		const tmux = async (...args: string[]) => {
			const child = Bun.spawn(["tmux", "-L", "probe", "-f", "/dev/null", ...args], { env, stdout: "pipe" });
			const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			return out;
		};
		/** What the driver learned in a pane of a session `name`. */
		const learned = async (name: string): Promise<string> => {
			const script = path.join(dir, `${name}.ts`);
			const out = path.join(dir, `${name}.out`);
			fs.writeFileSync(script, program(out));
			await tmux("new-session", "-d", "-s", name, "-x", "80", "-y", "10", process.execPath, script);
			const until = Date.now() + 20_000;
			while (!fs.existsSync(out) && Date.now() < until) await Bun.sleep(100);
			return fs.readFileSync(out, "utf8");
		};
		try {
			// A session that keeps the server, and its options, while the others end.
			await tmux("new-session", "-d", "-s", "keeps", "sleep", "600");
			expect(await learned("narrow")).toBe("true");
			// As a terminal set to draw them wide does: the sample of each kind, wide.
			await tmux(
				"set-option",
				"-s",
				"codepoint-widths",
				"U+2500=2,U+2502=2,U+258E=2,U+2026=2,U+2192=2,U+00E9=2,U+03B1=2,U+0416=2,U+00B0=2",
			);
			expect(await learned("wide")).toBe("false");
		} finally {
			await tmux("kill-server");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
