/**
 * Writes distinct lines at about 1 MB a second, far more than a slow terminal takes, then turns tmux's mouse off and
 * bracketed paste on, and says "the end".
 */
for (let at = 0; at < 50; at++) {
	const lines = Array.from({ length: 25 }, (_, line) => `line ${at * 25 + line}`.padEnd(150));
	process.stdout.write(`${lines.join("\n")}\n`);
	await Bun.sleep(4);
}
Bun.spawnSync(["tmux", "set-option", "-g", "mouse", "off"]);
process.stdout.write("\x1b[?2004hthe end\n");
