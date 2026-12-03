import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import "@oh-my-pi/pi-coding-agent/discovery";
import { loadSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { restoreEnvValue } from "./helpers/settings-test-state";

async function writeSkill(dir: string, name: string, description: string): Promise<void> {
	const file = path.join(dir, name, "SKILL.md");
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, ["---", `description: ${description}`, "---", "", `# ${name}`].join("\n"));
}

describe("managed-skills discovery", () => {
	let tempHome: string;
	let tempCwd: string;
	let managedDir: string;
	let originalClaudeConfigDir: string | undefined;

	let originalAgentDir: string;
	beforeEach(async () => {
		originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
		delete Bun.env.CLAUDE_CONFIG_DIR;
		originalAgentDir = getAgentDir();
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-managed-disco-home-"));
		// cwd MUST live under the fake home so loadSkills' ancestor walk is bounded
		// and cannot pick up ambient /tmp/.omp or /.omp fixtures (full-suite-safe).
		tempCwd = path.join(tempHome, "work");
		await fs.mkdir(tempCwd, { recursive: true });
		spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, ".omp", "agent"));
		managedDir = getManagedSkillsDir();
		// Authored user skills live in the sibling `skills/` dir under .../agent.
	});

	afterEach(async () => {
		restoreEnvValue("CLAUDE_CONFIG_DIR", originalClaudeConfigDir);
		spyOn(os, "homedir").mockRestore();
		setAgentDir(originalAgentDir);
		await removeWithRetries(tempHome);
	});

	// Managed skills were the one source with no per-source toggle, so a caller
	// that switched every other source off still got them (and a test asserting
	// "no sources" silently read the developer's real ~/.omp/agent).
	it("hides managed skills when enableManagedUser is off", async () => {
		await writeSkill(managedDir, "foo", "A managed skill.");
		const { skills } = await loadSkills({ cwd: tempCwd, enableManagedUser: false });
		expect(skills.some(s => s.name === "foo")).toBe(false);
	});
});
