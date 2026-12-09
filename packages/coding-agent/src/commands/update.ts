/**
 * Say how to update this build, or update installed plugins.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { updateHelp as commandHelp } from "../cli/command-help";
import * as pluginCli from "../cli/plugin-cli";
import { initTheme } from "../ui/theme/service";

/**
 * oh-my-tau rebuilds from its source checkout. Upstream's release channels (the
 * build service, npm, Homebrew, mise) publish upstream builds, and installing one
 * would replace this fork, so `omp update` never does.
 */
export const FORK_UPDATE_HINT =
	"This is an oh-my-tau build. Update it by running its installer again: ~/.omp/src/oh-my-pi/scripts/install.sh";

export default class Update extends Command {
	static description = commandHelp.description;
	static flags = {
		plugins: Flags.boolean({ char: "l", description: "Update installed plugins", default: false }),
		check: Flags.boolean({
			char: "c",
			description: "With --plugins, report the upgrades without installing",
			default: false,
		}),
	};

	static examples = ["omp update", "omp update --plugins", "omp update --plugins --check"];

	async run(): Promise<void> {
		const { flags } = await this.parse(Update);
		if (!flags.plugins) {
			process.stdout.write(`${FORK_UPDATE_HINT}\n`);
			return;
		}
		initTheme();
		await pluginCli.runPluginCommand({ action: "upgrade", args: [], flags: flags.check ? { dryRun: true } : {} });
	}
}
