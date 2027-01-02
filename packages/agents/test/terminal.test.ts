/**
 * `omp agent-session` in a terminal, as the service starts it: the session is no terminal's, so no terminal's
 * `--continue` can open it, while Omoi Agent's store still knows its transcript.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentSessionEndpoint, agentSessionsDir } from "@oh-my-pi/pi-coding-agent/remote/agent-sessions";
import { isRecord } from "@oh-my-pi/pi-utils";
import { childEnvironment, Client, home, stops, useHomes } from "./harness";
import { standinLog, standinProgram } from "./standins/launch";

setDefaultTimeout(60_000);

/** Every file of `dir`, as its text; none when it is not there. */
function texts(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), "utf8"));
}

describe("an agent session in a terminal", () => {
	useHomes();

	it("leaves no breadcrumb of that terminal, and the store keeps its transcript", async () => {
		const bin = home.join("bin");
		const cwd = home.join("project");
		const codexHome = home.join("codex-home");
		fs.mkdirSync(bin, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		await standinProgram(bin, "codex");
		const states = agentSessionsDir();
		fs.mkdirSync(states, { recursive: true });
		const told = Promise.withResolvers<string>();
		const watcher = fs.watch(states, (_event, name) => {
			if (name?.endsWith(".json")) told.resolve(name);
		});
		stops.push(async () => watcher.close());
		const cli = path.join(import.meta.dir, "..", "..", "coding-agent", "src", "cli.ts");
		// `script` gives it a terminal of its own, as the service's window does; a multiplexer names the pane.
		const child = Bun.spawn(
			["script", "-qec", `exec "${process.execPath}" "${cli}" agent-session codex`, "/dev/null"],
			{
				cwd,
				env: childEnvironment({ PATH: `${bin}:${Bun.env.PATH ?? ""}`, CODEX_HOME: codexHome, TMUX_PANE: "%42" }),
				stdin: "ignore",
				stdout: "ignore",
				stderr: "inherit",
			},
		);
		const pid = Number.parseInt(await told.promise, 10);
		stops.push(async () => {
			process.kill(pid, "SIGTERM");
			await child.exited;
		});
		const client = new Client(agentSessionEndpoint(pid));
		stops.push(async () => client.close());
		await client.next(frame => frame.type === "ready");
		await client.call({ type: "follow" });
		const state = await client.call({ type: "get_state" });
		const file = isRecord(state.answer.data) ? String(state.answer.data.sessionFile) : "";
		expect(fs.existsSync(file)).toBe(true);

		const agentDir = path.join(home.path(), ".omp", "agent");
		expect(texts(path.join(agentDir, "terminal-sessions")).filter(text => text.includes(file))).toEqual([]);
		expect(texts(path.join(agentDir, "custom-session-files")).filter(text => text.includes(file))).toHaveLength(1);
		const started = (await standinLog(path.join(codexHome, "standin.log"))).find(line =>
			Array.isArray(line.environment),
		);
		expect(Array.isArray(started?.environment) && started.environment).not.toContain("TMUX_PANE");
	});

	it("finds and starts its program in the user's shell's environment, not the service's", async () => {
		const bin = home.join(".tools", "bin");
		const cwd = home.join("project");
		const codexHome = home.join("codex-home");
		fs.mkdirSync(bin, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		await standinProgram(bin, "codex");
		// Codex is on PATH only as the user's shell files set it, as a tool installed for one's own terminal.
		fs.writeFileSync(home.join(".bash_profile"), '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n');
		fs.writeFileSync(
			home.join(".bashrc"),
			'echo "Welcome"\nexport PATH="$HOME/.tools/bin:$PATH"\nexport TOOLS_FROM_SHELL=1\n',
		);
		const states = agentSessionsDir();
		fs.mkdirSync(states, { recursive: true });
		const told = Promise.withResolvers<string>();
		const watcher = fs.watch(states, (_event, name) => {
			if (name?.endsWith(".json")) told.resolve(name);
		});
		stops.push(async () => watcher.close());
		const cli = path.join(import.meta.dir, "..", "..", "coding-agent", "src", "cli.ts");
		const child = Bun.spawn(
			["script", "-qec", `exec "${process.execPath}" "${cli}" agent-session codex`, "/dev/null"],
			{
				cwd,
				env: childEnvironment({
					PATH: "/usr/bin:/bin",
					SHELL: "/usr/bin/bash",
					CODEX_HOME: codexHome,
					TMUX_PANE: "%42",
				}),
				stdin: "ignore",
				stdout: "ignore",
				stderr: "inherit",
			},
		);
		const pid = Number.parseInt(await told.promise, 10);
		stops.push(async () => {
			process.kill(pid, "SIGTERM");
			await child.exited;
		});
		const client = new Client(agentSessionEndpoint(pid));
		stops.push(async () => client.close());
		await client.next(frame => frame.type === "ready");
		await client.call({ type: "follow" });
		await client.call({ type: "prompt", message: "hello", submission: "m1" });
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		const started = (await standinLog(path.join(codexHome, "standin.log"))).find(line =>
			Array.isArray(line.environment),
		);
		const names = Array.isArray(started?.environment) ? started.environment : [];
		expect(names).toContain("TOOLS_FROM_SHELL");
		expect(names).not.toContain("TMUX_PANE");
	});
});
