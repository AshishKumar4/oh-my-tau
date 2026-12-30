/**
 * Runs one call of the tmux workspace as Home would, in a process whose environment the test chose.
 *
 *   workspace.ts windows | picture <id> | start <cwd> [command…] | rename <id> <name> | close <id> [panes JSON] | terminals <pid>…
 *     | session <cwd> [session id] | tidy
 *     prints `{"value": result}` as one line of JSON, or `{"error": message}`; `session` is the phone's start
 *   workspace.ts open|view <pane> <events> [columns rows]
 *     opens the pane, as JSON of the list, in a room of `columns` x `rows` (100 x 30), appends `open` to the file <events> once it shows,
 *     `copied <JSON text>` for what its program puts on the clipboard, and `closed` or `error <message>` when it ends;
 *     SIGUSR2 closes it, as the back key would. `view` opens it as the phone's view of one pane does, which goes on in
 *     its window
 */
import * as fs from "node:fs";
import { tmuxWorkspace } from "../../../src/home/tmux";
import { processTerminals } from "../../../src/utils/process-terminals";

const [op, ...args] = process.argv.slice(2);
const workspace = tmuxWorkspace(Bun.env.OMOI_SERVERS ? { servers: Bun.env.OMOI_SERVERS.split(",") } : {});

if (op === "open" || op === "view") {
	const [listed, events, columns = "100", rows = "30"] = args;
	const ref = JSON.parse(listed!);
	const room = { columns: Number(columns), rows: Number(rows) };
	const copy = (text: string) => fs.appendFileSync(events!, `copied ${JSON.stringify(text)}\n`);
	const pane =
		op === "open"
			? workspace.open(ref, room, copy)
			: (() => {
					const view = workspace.view(ref, room, copy);
					return {
						takeRoom: () => view.takeRoom(),
						close: () => view.close(),
						version: () => view.panes().get(ref.id)?.version() ?? 0,
						closed: view.closed,
					};
				})();
	// As the user goes in: a window of the pane alone takes the room's size.
	pane.takeRoom();
	process.on("SIGUSR2", () => pane.close());
	const shown = setInterval(() => {
		if (pane.version() === 0) return;
		clearInterval(shown);
		fs.appendFileSync(events!, "open\n");
	}, 20);
	await pane.closed.then(
		() => fs.appendFileSync(events!, "closed\n"),
		error => fs.appendFileSync(events!, `error ${error instanceof Error ? error.message : String(error)}\n`),
	);
	clearInterval(shown);
	process.exit(0);
}

async function call(): Promise<unknown> {
	switch (op) {
		case "windows":
			return workspace.windows();
		case "picture":
			return workspace.picture(args[0]!);
		case "start":
			return workspace.start(args[0]!, args.length > 1 ? args.slice(1) : undefined);
		case "rename":
			return workspace.rename(args[0]!, args[1]!);
		case "close":
			return workspace.close(args[0]!, args[1] === undefined ? undefined : JSON.parse(args[1]));
		case "tidy":
			return workspace.tidy();
		case "terminals":
			return Object.fromEntries(await processTerminals(args.map(Number)));
		case "session": {
			const { startSession } = await import("../../../src/remote/pc");
			return startSession(args[0]!, args[1]);
		}
	}
	throw new Error(`unknown call ${op}`);
}

const result = await call().then(
	value => ({ value }),
	error => ({ error: error instanceof Error ? error.message : String(error) }),
);
console.log(JSON.stringify(result));
