/** Remote access for paired phones, and for clients on this computer or over SSH. */
import { Args, Command } from "@oh-my-pi/pi-utils/cli";
import { remoteHelp as commandHelp } from "../cli/command-help";
import { serveStdio } from "../remote/stdio";

export default class Remote extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: "devices (default), pair, remove, install, uninstall, serve, or stdio",
			required: false,
			options: ["devices", "pair", "remove", "install", "uninstall", "serve", "stdio"],
		}),
		id: Args.string({ description: "Phone to remove, as `omp remote devices` lists it", required: false }),
	};

	static examples = [
		"omp remote install",
		"omp remote pair",
		"omp remote devices",
		"omp remote remove <id>",
		"ssh -T <host> omp remote stdio",
	];

	async run(): Promise<void> {
		const { args } = await this.parse(Remote);
		if (args.action === "stdio") {
			await serveStdio();
			// The client is gone: nothing that still runs, as a report, holds the process open.
			process.exit(0);
		}
		// Latency boundary: a desktop app starts `stdio` at every connection and every reconnect over SSH, and it
		// needs none of the settings, pairing and service code that the other actions load.
		const { runRemoteCommand } = await import("../cli/remote-cli");
		await runRemoteCommand(args.action ?? "devices", args.id);
	}
}
