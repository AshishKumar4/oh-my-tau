import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgTodoRemindersMax, cfgDevAutoqaConsent } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";

describe("Settings layer refresh", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let startProject: string;
	let scopedProject: string;
	let bareProject: string;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-settings-reload-");
		agentDir = tempDir.join("agent");
		startProject = tempDir.join("start");
		scopedProject = tempDir.join("scoped");
		bareProject = tempDir.join("bare");
		for (const dir of [agentDir, startProject, bareProject]) fs.mkdirSync(dir, { recursive: true });
		writeProjectSettings(scopedProject, { compaction: { enabled: false } });
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		tempDir.removeSync();
	});

	const configPath = () => path.join(agentDir, "config.yml");
	const writeConfig = (settings: Record<string, unknown>) => Bun.write(configPath(), YAML.stringify(settings));

	function writeProjectSettings(project: string, settings: Record<string, unknown>): void {
		fs.mkdirSync(getProjectAgentDir(project), { recursive: true });
		fs.writeFileSync(path.join(getProjectAgentDir(project), "settings.json"), JSON.stringify(settings));
	}

	// Root ignores directory permissions and Windows ignores POSIX modes, so the save could not fail.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reloads over a save that fails, keeping the unsaved change live until a later save lands",
		async () => {
			// config.yml is a symlink into a read-only directory (e.g. a Nix store file).
			const storeDir = tempDir.join("store");
			const storeConfig = path.join(storeDir, "config.yml");
			fs.mkdirSync(storeDir);
			fs.writeFileSync(storeConfig, YAML.stringify({ temperature: 0.1, modelRoles: { default: "openai/base" } }));
			fs.symlinkSync(storeConfig, configPath());
			fs.chmodSync(storeDir, 0o555);
			const settings = await Settings.init({ cwd: startProject, agentDir });
			try {
				cfgTemperature.set(settings, 0.5);
				settings.setModelRole("default", "openai/session");
				settings.setProjectModelRole("slow", "openai/project");
				await expect(settings.flush()).rejects.toThrow();

				// Every later reload (task preflight) must still succeed with the in-memory values.
				await settings.reloadFromDisk();
				await settings.reloadFromDisk();
				expect(cfgTemperature.get(settings)).toBe(0.5);
				expect(settings.getModelRole("default")).toBe("openai/session");
				expect(settings.getProjectModelRole("slow")).toBe("openai/project");

				fs.chmodSync(storeDir, 0o755);
				await settings.reloadFromDisk();
				expect(YAML.parse(await Bun.file(storeConfig).text())).toEqual({
					temperature: 0.5,
					modelRoles: { default: "openai/session" },
				});
				expect(cfgTemperature.get(settings)).toBe(0.5);
				expect(settings.getModelRole("default")).toBe("openai/session");
				expect(settings.getProjectModelRole("slow")).toBe("openai/project");
			} finally {
				fs.chmodSync(storeDir, 0o755);
			}
		},
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"honors a recreated empty project file while its pending save remains blocked",
		async () => {
			await writeConfig({ temperature: 0.1, compaction: { enabled: true } });
			const projectConfig = path.join(getProjectAgentDir(startProject), "config.yml");
			fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
			await Bun.write(
				projectConfig,
				YAML.stringify({
					temperature: 0.2,
					compaction: { enabled: false },
					modelRoles: { plan: "openai/old-plan" },
				}),
			);
			const settings = await Settings.init({ cwd: startProject, agentDir });
			settings.setProjectModelRole("slow", "openai/pending");
			await Bun.write(projectConfig, "modelRoles: [\n");
			await expect(settings.flush()).rejects.toThrow();
			await Bun.write(projectConfig, "");
			fs.chmodSync(path.dirname(projectConfig), 0o555);
			try {
				await settings.reloadFromDisk();
				expect(cfgTemperature.get(settings)).toBe(0.1);
				expect(cfgCompactionEnabled.get(settings)).toBe(true);
				expect(settings.getProjectModelRole("plan")).toBeUndefined();
				expect(settings.getProjectModelRole("slow")).toBe("openai/pending");
				fs.chmodSync(path.dirname(projectConfig), 0o755);
				await settings.flush();
				expect(YAML.parse(await Bun.file(projectConfig).text())).toEqual({
					modelRoles: { slow: "openai/pending" },
				});
			} finally {
				fs.chmodSync(path.dirname(projectConfig), 0o755);
			}
		},
	);

	it("keeps a distinct provider's fresh contribution when it shares the native file path", async () => {
		const projectConfig = path.join(getProjectAgentDir(startProject), "config.yml");
		fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
		await Bun.write(
			projectConfig,
			YAML.stringify({ temperature: 0.2, compaction: { enabled: false }, modelRoles: { plan: "openai/original" } }),
		);
		const script = `
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { registerProvider } from "@oh-my-pi/pi-coding-agent/capability";
import { settingsCapability } from "@oh-my-pi/pi-coding-agent/capability/settings";
const file = ${JSON.stringify(projectConfig)};
let temperature = 0.3;
registerProvider(settingsCapability.id, { id: "fixture-shared-path", displayName: "Fixture", description: "Fixture", priority: 1,
  async load() { return { items: [{ path: file, data: { temperature }, level: "project", _source: { provider: "fixture-shared-path", providerName: "Fixture", path: file, level: "project" } }] }; }
});
const settings = await Settings.init({ cwd: ${JSON.stringify(startProject)}, agentDir: ${JSON.stringify(agentDir)} });
try {
  if (cfgTemperature.get(settings) !== 0.3) throw new Error("Initial source precedence changed");
  temperature = 0.9;
  settings.setProjectModelRole("slow", "openai/pending");
  await Bun.write(file, "modelRoles: [\\n");
  await settings.reloadFromDisk();
  if (cfgTemperature.get(settings) !== 0.9 || cfgCompactionEnabled.get(settings) !== false) throw new Error("Provider identity or native last-good data was lost");
  if (settings.getProjectModelRole("plan") !== "openai/original" || settings.getProjectModelRole("slow") !== "openai/pending") throw new Error("Role ownership changed");
  await settings.flush();
} finally { settings.cancelPendingSaves(); AgentStorage.close(); }
`;
		const child = Bun.spawn([process.execPath, "--eval", script], {
			cwd: process.cwd(),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
	});

	it.each([false])(
		"keeps each quarantined file at its normal precedence, fresh foreign source=%s (upstream reads no foreign settings)",
		async foreignEnabled => {
			await writeConfig({ temperature: 0.1, compaction: { enabled: true }, modelRoles: { default: "openai/base" } });
			const projectConfig = path.join(getProjectAgentDir(startProject), "config.yml");
			fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
			await Bun.write(
				projectConfig,
				YAML.stringify({ temperature: 0.2, compaction: { enabled: false }, modelRoles: { plan: "openai/plan" } }),
			);
			const settings = await Settings.init({ cwd: startProject, agentDir });
			cfgTemperature.set(settings, 0.5);
			settings.setProjectModelRole("slow", "openai/project");
			if (foreignEnabled) {
				const foreign = path.join(startProject, ".claude", "settings.json");
				fs.mkdirSync(path.dirname(foreign), { recursive: true });
				await Bun.write(foreign, JSON.stringify({ temperature: 0.8 }));
			}
			await Bun.write(configPath(), "temperature: [\n");
			await Bun.write(projectConfig, "modelRoles: [\n");
			await settings.reloadFromDisk();
			expect(cfgTemperature.get(settings)).toBe(foreignEnabled ? 0.8 : 0.2);
			expect(cfgCompactionEnabled.get(settings)).toBe(false);
			expect(settings.getModelRole("default")).toBe("openai/base");
			expect(settings.getProjectModelRole("plan")).toBe("openai/plan");
			expect(settings.getProjectModelRole("slow")).toBe("openai/project");
			await settings.flush();
			expect(YAML.parse(await Bun.file(configPath()).text())).toEqual({
				temperature: 0.5,
				compaction: { enabled: true },
				modelRoles: { default: "openai/base" },
			});
			expect(YAML.parse(await Bun.file(projectConfig).text())).toEqual({
				temperature: 0.2,
				compaction: { enabled: false },
				modelRoles: { plan: "openai/plan", slow: "openai/project" },
			});
		},
	);

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"retains nested legacy settings through repeated blocked reloads and recovery",
		async () => {
			const file = path.join(getProjectAgentDir(startProject), "config.yml");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			await Bun.write(
				file,
				YAML.stringify({ dev: { autoqa: { consent: "denied" } }, todo: { reminders: { max: 7 } } }),
			);
			const settings = await Settings.init({ cwd: startProject, agentDir });
			settings.setProjectModelRole("slow", "openai/pending");
			await Bun.write(file, "todo: [\n");
			await expect(settings.flush()).rejects.toThrow();
			fs.chmodSync(path.dirname(file), 0o555);
			try {
				await settings.reloadFromDisk();
				expect(cfgDevAutoqaConsent.get(settings)).toBe("denied");
				expect(cfgTodoRemindersMax.get(settings)).toBe(7);
				await settings.reloadFromDisk();
				expect(cfgDevAutoqaConsent.get(settings)).toBe("denied");
				expect(cfgTodoRemindersMax.get(settings)).toBe(7);
				fs.chmodSync(path.dirname(file), 0o755);
				await settings.flush();
				expect(YAML.parse(await Bun.file(file).text())).toMatchObject({
					dev: { autoqaConsent: "denied" },
					todo: { remindersMax: 7 },
					modelRoles: { slow: "openai/pending" },
				});
			} finally {
				fs.chmodSync(path.dirname(file), 0o755);
			}
		},
	);
});
