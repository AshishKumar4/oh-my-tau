/**
 * Runs one call of the tmux workspace as Home would, in a process whose environment the test chose.
 *
 *   workspace.ts windows | picture <id> | start <cwd> [command…] | rename <id> <name> | close <id> [pane…] | terminals <pid>…
 *     | session <cwd> [session id] | tidy
 *     prints `{"value": result}` as one line of JSON, or `{"error": message}`; `session` is the phone's start
 *   workspace.ts open <id> <events> [title]
 *     appends `closed` or `error <message>` to the file <events>, and lists the windows once a second meanwhile, as
 *     Home does; SIGUSR2 changes the title to `again`
 */
import * as fs from "node:fs";
import { tmuxWorkspace } from "../../../src/home/tmux";
import type { WindowHeader } from "../../../src/home/workspace";
import { processTerminals } from "../../../src/utils/process-terminals";

const [op, ...args] = process.argv.slice(2);
const workspace = tmuxWorkspace(Bun.env.OMOI_SERVERS ? { servers: Bun.env.OMOI_SERVERS.split(",") } : {});

function header(title: string): WindowHeader {
	return {
		title,
		detail: "the detail",
		news: "the news",
		colors: { ground: "#202020", ink: "#eeeeee", soft: "#888888", accent: "#ff8800" },
	};
}

if (op === "open") {
	const [id, events, title = "the title"] = args;
	const open = workspace.open(id!, header(title));
	process.on("SIGUSR2", () => open.show(header("again")));
	const beat = setInterval(() => void workspace.windows(), 1_000);
	await open.closed.then(
		() => fs.appendFileSync(events!, "closed\n"),
		error => fs.appendFileSync(events!, `error ${error instanceof Error ? error.message : String(error)}\n`),
	);
	clearInterval(beat);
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
			return workspace.close(args[0]!, args.length > 1 ? args.slice(1) : undefined);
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
