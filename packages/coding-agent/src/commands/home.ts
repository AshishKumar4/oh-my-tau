/** Every session and terminal of this PC on one screen. */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { homeHelp as commandHelp } from "../cli/command-help";
import { runHome } from "../cli/home-cli";
import { Settings, settings } from "../config/settings";
import { cfgColorBlindMode, cfgSymbolPreset, cfgThemeDark, cfgThemeLight } from "../modes/settings";
import { initTheme } from "../ui/theme/service";

export default class Home extends Command {
	static description = commandHelp.description;

	static examples = ["omoi", "omp home", "ssh yourpc -t omoi"];

	async run(): Promise<void> {
		await this.parse(Home);
		if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Home needs a terminal");
		await Settings.init();
		initTheme({
			symbolPreset: cfgSymbolPreset.get(settings),
			colorBlindMode: cfgColorBlindMode.get(settings),
			dark: cfgThemeDark.get(settings),
			light: cfgThemeLight.get(settings),
		});
		await runHome();
	}
}
