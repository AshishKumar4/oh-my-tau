/**
 * Update this Omoi release now, go back to the version before, or update installed plugins.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { updateHelp as commandHelp } from "../cli/command-help";
import * as pluginCli from "../cli/plugin-cli";
import { initTheme } from "../ui/theme/service";
import { runBackgroundUpdate } from "../update/auto";
import { currentVersion, placeMacApp, releaseInstall, rollback } from "../update/install";
import { OMOI_RELEASE, RELEASE_KEY } from "../update/release";
import { fetchManifest, releasesUrl, update, wantedVersion } from "../update/updater";

/** How a build that is not an installed release updates: from its checkout, or by installing a release. */
export function notAReleaseHint(): string {
	return OMOI_RELEASE
		? `This Omoi release is not where the installer puts it (~/.local/share/omoi/versions), so it does not update itself.\nInstall it with: curl -fsSL https://omoi.sh/install | sh`
		: "This Omoi is built from source, and only its checkout updates it: run its installer again, ~/.omp/src/oh-my-pi/scripts/install.sh --from-source";
}

export default class Update extends Command {
	static description = commandHelp.description;
	static flags = {
		check: Flags.boolean({
			char: "c",
			description: "Only say whether a newer release is out (with --plugins: report plugin upgrades)",
			default: false,
		}),
		rollback: Flags.boolean({
			description: "Go back to the version before this one; needs no network",
			default: false,
		}),
		background: Flags.boolean({ description: "One quiet look, as Omoi itself starts it once a day", default: false }),
		plugins: Flags.boolean({ char: "l", description: "Update installed plugins", default: false }),
	};

	static examples = ["omoi update", "omoi update --check", "omoi update --rollback", "omoi update --plugins"];

	async run(): Promise<void> {
		const { flags } = await this.parse(Update);
		if (flags.plugins) {
			initTheme();
			await pluginCli.runPluginCommand({ action: "upgrade", args: [], flags: flags.check ? { dryRun: true } : {} });
			return;
		}
		const install = releaseInstall();
		if (!install) {
			if (!flags.background) process.stdout.write(`${notAReleaseHint()}\n`);
			return;
		}
		if (flags.background) {
			await runBackgroundUpdate(install);
			return;
		}
		// A Mac app is copied into place after a change of version, unless it is open.
		const placeApp = async (): Promise<void> => {
			if ((await placeMacApp(install.home)) === "open") {
				process.stdout.write(
					"Omoi.app is open, so it stays as it is for now: the new one replaces it when Omoi next starts with the app closed.\n",
				);
			}
		};
		if (flags.rollback) {
			const { from, to } = rollback(install.home);
			process.stdout.write(
				`Omoi ${to} starts from now on; what runs now goes on as it is.\n${from} is not installed again by itself, only a newer release.\n`,
			);
			await placeApp();
			return;
		}
		const options = {
			install,
			key: RELEASE_KEY,
			releases: releasesUrl(),
			platform: process.platform,
			arch: process.arch,
			say: (line: string) => process.stdout.write(`${line}\n`),
		};
		const current = currentVersion(install.home) ?? install.version;
		if (flags.check) {
			const manifest = await fetchManifest(options);
			const wanted = wantedVersion(install, manifest);
			process.stdout.write(
				wanted
					? `Omoi ${wanted} is out; ${current} is installed. \`omoi update\` installs it.\n`
					: `Omoi ${current} is the newest release.\n`,
			);
			return;
		}
		const updated = await update(options);
		process.stdout.write(
			updated
				? `Omoi ${updated.to} is installed; sessions you start from now on run it. What runs now goes on as it is.\n`
				: `Omoi ${current} is the newest release.\n`,
		);
		await placeApp();
	}
}
