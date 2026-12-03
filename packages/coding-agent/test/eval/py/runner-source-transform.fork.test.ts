import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { $which } from "@oh-my-pi/pi-utils";

const pythonPath = Bun.env.PYTHON ?? $which("python3") ?? $which("python");
const runnerPath = path.resolve(import.meta.dir, "../../../src/eval/py/runner.py");

interface RunnerFrame {
	type: string;
	id?: string;
	data?: string;
	status?: string;
	evalue?: string;
}

async function executeCell(code: string): Promise<RunnerFrame[]> {
	if (!pythonPath) throw new Error("Python is required for the runner regression");
	const proc = Bun.spawn([pythonPath, "-u", runnerPath], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
	});
	const stderr = new Response(proc.stderr).text();
	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	const frames: RunnerFrame[] = [];
	let pending = "";
	try {
		proc.stdin.write(`${JSON.stringify({ id: "probe", code })}\n`);
		proc.stdin.flush();
		while (true) {
			const newline = pending.indexOf("\n");
			if (newline >= 0) {
				const frame = JSON.parse(pending.slice(0, newline)) as RunnerFrame;
				pending = pending.slice(newline + 1);
				frames.push(frame);
				if (frame.type === "done" && frame.id === "probe") return frames;
				continue;
			}
			const { value, done } = await reader.read();
			if (done) throw new Error(`Runner exited before completing the cell: ${await stderr}`);
			pending += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
		proc.kill();
		await proc.exited;
	}
}

function expectSuccess(frames: RunnerFrame[], marker: string): void {
	expect(frames.filter(frame => frame.type === "error")).toEqual([]);
	expect(frames.find(frame => frame.type === "done")?.status).toBe("ok");
	expect(
		frames
			.filter(frame => frame.type === "stdout")
			.map(frame => frame.data ?? "")
			.join(""),
	).toContain(marker);
}

describe.skipIf(!pythonPath)("Python runner quoted-source transformation", () => {
	it("preserves raw generated text, interpolated strings and quoted closing delimiters", async () => {
		const payload = "%.o: %.c\n![image](plot.png)\n!literal\n%pwd\n%%bash\nvalue = %pwd";
		const code = [
			`source = r"""${payload}"""`,
			`assert source == ${JSON.stringify(payload)}`,
			"value = 7",
			'source = f"""first {value}\n%pwd\n!literal\n"""',
			'assert source == "first 7\\n%pwd\\n!literal\\n"',
			"import io",
			"output = io.StringIO()",
			'output.write("""\nbool ok;\nok = !done;""")',
			'assert output.getvalue() == "\\nbool ok;\\nok = !done;"',
			'print("preserved")',
		].join("\n");
		expectSuccess(await executeCell(code), "preserved");
	});

	it("executes real indented and assigned magics without scanning shell quotes as Python", async () => {
		const code = [
			"import os",
			"!echo \"'''\"",
			'source = """%pwd\n!literal\n"""',
			'assert source == "%pwd\\n!literal\\n"',
			"cwd = %pwd",
			"assert cwd == os.getcwd()",
			"out = !echo assigned",
			'assert out == ["assigned"]',
			"if True:",
			"    %pwd",
			"    !echo indented",
			'print("completed")',
			"%%bash",
			"printf cell-completed",
		].join("\n");
		const frames = await executeCell(code);
		expectSuccess(frames, "completed");
		const output = frames
			.filter(frame => frame.type === "stdout")
			.map(frame => frame.data ?? "")
			.join("");
		expect(output).toContain("indented");
		expect(output).toContain("cell-completed");
	});
});
