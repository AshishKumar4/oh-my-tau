import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as pluginCli from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import Update, { notAReleaseHint } from "@oh-my-pi/pi-coding-agent/commands/update";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";

const TEST_CONFIG: CliConfig = {
	bin: "omp",
	version: "0.0.0-test",
	commands: new Map(),
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("update command plugin dispatch", () => {
	it("routes -l to plugin upgrade instead of the app updater", async () => {
		const pluginSpy = spyOn(pluginCli, "runPluginCommand").mockResolvedValue(undefined);
		const write = spyOn(process.stdout, "write").mockReturnValue(true);

		const command = new Update(["-l"], TEST_CONFIG);
		await command.run();

		expect(pluginSpy).toHaveBeenCalledWith({ action: "upgrade", args: [], flags: {} });
		expect(write).not.toHaveBeenCalledWith(`${notAReleaseHint()}\n`);
	});

	it("leaves a build from source to its checkout, and installs nothing", async () => {
		const pluginSpy = spyOn(pluginCli, "runPluginCommand").mockResolvedValue(undefined);
		const write = spyOn(process.stdout, "write").mockReturnValue(true);

		const command = new Update([], TEST_CONFIG);
		await command.run();

		expect(write).toHaveBeenCalledWith(`${notAReleaseHint()}\n`);
		expect(notAReleaseHint()).toContain("built from source");
		expect(pluginSpy).not.toHaveBeenCalled();
	});
});
