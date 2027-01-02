/**
 * The user's shell's environment, read as their terminal has it, from made-up shell files in a home of the test's:
 * what the files add is there, what is the process's own stays its own, and a shell that is slow, asks, prints or
 * fails leaves the process's own environment.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readShellEnvironment, ShellEnvironment, userShell } from "../src/environment";
import { findProgram } from "../src/wire/find";

const BASH = "/usr/bin/bash";
const SH = "/usr/bin/sh";

/** A home with `files` in it, and the environment a service starts with: a bare PATH, its own terminal and socket. */
async function homeWith(files: Record<string, string>): Promise<{ dir: TempDir; base: Record<string, string> }> {
	const dir = await TempDir.create("@shell-env-");
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(dir.join(name)), { recursive: true });
		fs.writeFileSync(dir.join(name), text);
	}
	const base = {
		HOME: dir.path(),
		PATH: "/usr/bin:/bin",
		TERM: "screen-256color",
		NO_COLOR: "1",
		XDG_RUNTIME_DIR: dir.join("run"),
	};
	return { dir, base };
}

/** What a login shell of bash reads, as many people's are: the profile reads the rc. */
const PROFILE = '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n';

describe("the user's shell's environment", () => {
	it("is the one the shell's files make, and finds the programs they put on PATH", async () => {
		const { dir, base } = await homeWith({
			".bash_profile": PROFILE,
			".bashrc": [
				// What people's files do besides: greet, ask, set their terminal's things.
				'echo "Welcome back"',
				"read -r answer",
				'export PATH="$HOME/.tools/bin:$PATH"',
				"export TOOL_HOME=$HOME/.tools",
				"export TERM=xterm-kitty NO_COLOR= XDG_RUNTIME_DIR=/elsewhere TMUX=/tmp/other,1,0",
			].join("\n"),
			".tools/bin/mytool": "#!/bin/sh\necho 1.0.0\n",
		});
		fs.chmodSync(dir.join(".tools/bin/mytool"), 0o755);
		try {
			const env = await new ShellEnvironment({ shell: BASH, base }).get();
			expect(env.PATH?.split(":")[0]).toBe(dir.join(".tools/bin"));
			expect(env.TOOL_HOME).toBe(dir.join(".tools"));
			// The process's own terminal, colours and sockets stay its own; what it has not, the shell does not give.
			expect(env).toMatchObject({ TERM: "screen-256color", NO_COLOR: "1", XDG_RUNTIME_DIR: dir.join("run") });
			expect(env.TMUX).toBeUndefined();
			const found = await findProgram({ name: "My tool", command: "mytool", install: "install it." }, { env });
			expect(found).toMatchObject({ found: true, path: dir.join(".tools/bin/mytool") });
			// Not found in the environment a service starts with.
			const bare = await findProgram({ name: "My tool", command: "mytool", install: "install it." }, { env: base });
			expect(bare.found).toBe(false);
		} finally {
			await dir.remove();
		}
	});

	it("is read again once the shell's files changed, and only then", async () => {
		const { dir, base } = await homeWith({
			".bash_profile": PROFILE,
			".bashrc": 'echo run >> "$HOME/runs"\nexport TOOL_VERSION=1\n',
		});
		try {
			const shell = new ShellEnvironment({ shell: BASH, base });
			expect((await shell.get()).TOOL_VERSION).toBe("1");
			expect((await shell.get()).TOOL_VERSION).toBe("1");
			fs.writeFileSync(dir.join(".bashrc"), 'echo run >> "$HOME/runs"\nexport TOOL_VERSION=22\n');
			expect((await shell.get()).TOOL_VERSION).toBe("22");
			expect(fs.readFileSync(dir.join("runs"), "utf8").trim().split("\n")).toHaveLength(2);
		} finally {
			await dir.remove();
		}
	});

	it("is what a POSIX shell's profile makes", async () => {
		const { dir, base } = await homeWith({ ".profile": "export TOOL_HOME=$HOME/.tools\n" });
		try {
			expect((await new ShellEnvironment({ shell: SH, base }).get()).TOOL_HOME).toBe(dir.join(".tools"));
		} finally {
			await dir.remove();
		}
	});

	it("is read from the shell the user's account names where the process has no $SHELL", async () => {
		const { dir, base } = await homeWith({
			".bash_profile": "export TOOL_HOME=$HOME/.tools\n",
			".profile": "export TOOL_HOME=$HOME/.tools\n",
			".zprofile": "export TOOL_HOME=$HOME/.tools\n",
			".config/fish/config.fish": "set -gx TOOL_HOME $HOME/.tools\n",
		});
		try {
			expect(userShell(base)).not.toBe("/bin/sh");
			expect((await new ShellEnvironment({ base }).get()).TOOL_HOME).toBe(dir.join(".tools"));
		} finally {
			await dir.remove();
		}
	});

	it("is the process's own where the shell is slow, fails, or is none Omoi reads, and what it started ends", async () => {
		const { dir, base } = await homeWith({
			".bash_profile": 'echo $$ > "$HOME/shell.pid"\nsleep 30 & echo $! > "$HOME/child.pid"\nwait\n',
		});
		try {
			const slow = await readShellEnvironment({ shell: BASH, base, timeoutMs: 300 });
			expect("failed" in slow).toBe(true);
			expect(await new ShellEnvironment({ shell: BASH, base, timeoutMs: 300 }).get()).toEqual(base);
			// The shell and what its files started and waited for are gone.
			for (const file of ["shell.pid", "child.pid"]) {
				const pid = Number(fs.readFileSync(dir.join(file), "utf8"));
				expect(isRunning(pid)).toBe(false);
			}

			fs.writeFileSync(dir.join(".bash_profile"), "exit 3\n");
			expect(await new ShellEnvironment({ shell: BASH, base }).get()).toEqual(base);
			expect(await new ShellEnvironment({ shell: "/usr/bin/true", base }).get()).toEqual(base);
		} finally {
			await dir.remove();
		}
	});
});

/** Whether process `pid` runs: one that ended and is not yet reaped runs no more. */
function isRunning(pid: number): boolean {
	const file = `/proc/${pid}/stat`;
	if (!fs.existsSync(file)) return false;
	const stat = fs.readFileSync(file, "utf8");
	return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
}
