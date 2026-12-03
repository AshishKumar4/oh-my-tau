import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { __providerInFlightForTesting } from "@oh-my-pi/pi-ai/stream";
import { __physicalTargetSegmentsForTesting, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import {
	cfgCodeModeInputs,
	cfgProvidersOpenaiCodexCodeMode,
	cfgProvidersOpenaiCodexCodeModeDirectTools,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgEvalJs } from "@oh-my-pi/pi-coding-agent/eval/settings";

/** Lets microtask-coalesced setting listeners run. */
const tick = () => Promise.resolve();

describe("Settings", () => {
	let settingsState: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let projectDir: string;

	beforeEach(() => {
		settingsState = beginSettingsTest();

		// Use TempDir for Windows-safe cleanup (retries on EBUSY from SQLite
		// file handle release delays).
		tempDir = TempDir.createSync("@pi-settings-test-");
		agentDir = tempDir.join("agent");
		projectDir = tempDir.join("project");

		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(getProjectAgentDir(projectDir), { recursive: true });
	});

	const getConfigPath = () => path.join(agentDir, "config.yml");

	const writeSettings = async (settings: Record<string, unknown>) => {
		await Bun.write(getConfigPath(), YAML.stringify(settings, null, 2));
	};

	afterEach(async () => {
		vi.restoreAllMocks();
		clearCustomApis();
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		await Bun.sleep(0);
		await tempDir?.remove();
	});

	describe("live persisted reload", () => {
		it("signals Code Mode partition inputs picked up from disk", async () => {
			await writeSettings({ providers: { "openai-codex": { codeMode: "off" } }, eval: { js: true } });
			const settings = await Settings.init({ cwd: projectDir, agentDir });
			let signalCount = 0;
			const unsubscribe = cfgCodeModeInputs.listen(settings, () => {
				signalCount++;
			});

			try {
				await settings.reloadFromDisk();
				await tick();
				expect(signalCount).toBe(0);

				await writeSettings({ providers: { "openai-codex": { codeMode: "on" } }, eval: { js: true } });
				await settings.reloadFromDisk();
				await tick();

				expect(cfgProvidersOpenaiCodexCodeMode.get(settings)).toBe("on");
				expect(signalCount).toBe(1);

				// A single reload that changes several partition inputs signals once.
				await writeSettings({
					providers: { "openai-codex": { codeMode: "on", codeModeDirectTools: ["bash"] } },
					eval: { js: false },
				});
				await settings.reloadFromDisk();
				await tick();

				expect(cfgEvalJs.get(settings)).toBe(false);
				expect(cfgProvidersOpenaiCodexCodeModeDirectTools.get(settings)).toEqual(["bash"]);
				expect(signalCount).toBe(2);

				// `edit.mode` renames the direct edit tool on the wire.
				await writeSettings({
					providers: { "openai-codex": { codeMode: "on", codeModeDirectTools: ["bash"] } },
					eval: { js: false },
					edit: { mode: "apply_patch" },
				});
				await settings.reloadFromDisk();
				await tick();

				expect(cfgEditMode.get(settings)).toBe("apply_patch");
				expect(signalCount).toBe(3);
			} finally {
				unsubscribe();
			}
		});

		it("signals Code Mode partition inputs supplied by the destination project", async () => {
			await writeSettings({ providers: { "openai-codex": { codeMode: "off" } } });
			const settings = await Settings.init({ cwd: projectDir, agentDir });
			const otherProject = tempDir.join("code-mode-project");
			await Bun.write(
				path.join(getProjectAgentDir(otherProject), "config.yml"),
				YAML.stringify({ providers: { "openai-codex": { codeMode: "on" } } }, null, 2),
			);
			let signalCount = 0;
			const unsubscribe = cfgCodeModeInputs.listen(settings, () => {
				signalCount++;
			});

			try {
				await settings.reloadForCwd(otherProject);
				await tick();

				expect(cfgProvidersOpenaiCodexCodeMode.get(settings)).toBe("on");
				expect(signalCount).toBe(1);
			} finally {
				unsubscribe();
			}
		});
	});
});
