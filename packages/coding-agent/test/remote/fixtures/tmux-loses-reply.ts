/**
 * tmux as the service runs it, but whose control client dies the moment it passed on the line that resizes a window for
 * the `LOSES`th time: tmux carries the line out, and its answer never comes back. Anything else is tmux itself.
 *
 *   REAL_TMUX=/usr/bin/tmux LOSES=1 bun test/remote/fixtures/tmux-loses-reply.ts <tmux arguments>
 */
const real = Bun.env.REAL_TMUX!;
const args = process.argv.slice(2);
if (!args.includes("-C")) {
	const child = Bun.spawn([real, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	process.exit(await child.exited);
}
const child = Bun.spawn([real, ...args], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
let answering = true;
let resizes = Number(Bun.env.LOSES);
void (async () => {
	for await (const chunk of child.stdout) if (answering) process.stdout.write(chunk);
})();
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	child.stdin.write(chunk);
	child.stdin.flush();
	if (!decoder.decode(chunk).includes("resize-window") || --resizes > 0) continue;
	answering = false;
	// Long enough for tmux to carry it out.
	await Bun.sleep(300);
	child.kill("SIGKILL");
	process.exit(1);
}
