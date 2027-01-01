import * as fs from "node:fs/promises";
import * as path from "node:path";

/** An executable in `dir` that runs the stand-in `name` (a file beside this one) with Bun, as the real program would run. */
export async function standinProgram(dir: string, name: string): Promise<string> {
	const program = path.join(dir, name);
	const script = path.join(import.meta.dir, `${name}.ts`);
	await Bun.write(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
	await fs.chmod(program, 0o755);
	return program;
}

/** Every line the stand-in logged, parsed. */
export async function standinLog(file: string): Promise<Record<string, unknown>[]> {
	if (!(await Bun.file(file).exists())) return [];
	const text = await Bun.file(file).text();
	return text
		.split("\n")
		.filter(line => line.trim())
		.map(line => {
			const value: unknown = JSON.parse(line);
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Not a frame: ${line}`);
			return Object.fromEntries(Object.entries(value));
		});
}
