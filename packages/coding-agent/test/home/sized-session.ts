/** What the labs of Home's and the service's tests share of starting tmux sessions. */

/**
 * `args` of a tmux command, and when they start a session detached at a size, the commands that give its window that
 * size as its own, its policy as ever: tmux 3.2 makes it 80x24, whatever `-x` and `-y` say.
 */
export function sizedSession(args: readonly string[]): readonly string[] {
	const options = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined);
	const value = (flag: string) => {
		const at = options.indexOf(flag);
		return at < 0 ? undefined : options[at + 1];
	};
	const [columns, rows] = [value("-x"), value("-y")];
	if (args[0] !== "new-session" || !options.includes("-d") || !columns || !rows) return args;
	// What follows the command in the same line is of the session it started.
	return [...args, ";", "resize-window", "-x", columns, "-y", rows, ";", "set-option", "-wu", "window-size"];
}
