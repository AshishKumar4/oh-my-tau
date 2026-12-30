/**
 * What the labs of Home's tests run their programs with: nothing of the user's. No `TMUX` or `TMUX_PANE`, which lead to
 * the user's own server, and the sockets of the test's servers in the test's folder, each reached by `-S`: by a label
 * tmux looks in /tmp once that folder is gone.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** The environment of a lab in `home`. */
export function labEnv(home: string): Record<string, string> {
	return {
		PATH: Bun.env.PATH ?? "",
		HOME: home,
		XDG_CONFIG_HOME: home,
		TMUX_TMPDIR: home,
		TERM: "xterm-256color",
		LANG: "C.UTF-8",
		SHELL: "/bin/sh",
	};
}

/**
 * The socket of the server `label` of a lab in `home`, where Home finds it, and tmux would by `-L`; its folder made as
 * tmux makes it, the user's alone.
 */
export function socketOf(home: string, label: string): string {
	const folder = path.join(fs.realpathSync(home), `tmux-${process.getuid?.()}`);
	fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
	return path.join(folder, label);
}
