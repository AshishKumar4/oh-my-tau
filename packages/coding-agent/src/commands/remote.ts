/** Remote access for paired phones, and for clients on this computer or over SSH. */
import { Args, Command } from "@oh-my-pi/pi-utils/cli";
import { remoteHelp as commandHelp } from "../cli/command-help";
import { runRemoteCommand } from "../cli/remote-cli";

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
		await runRemoteCommand(args.action ?? "devices", args.id);
	}
}
