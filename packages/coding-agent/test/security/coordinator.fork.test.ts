import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { type AuthCredentialStore, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { SecurityCoordinator, type SecurityGitAdapter, SecurityStore } from "../../src/security";

const MOCK_SOURCE_ID = "security-coordinator-test";
let temporaryRoot = "";
let registryRoot = "";
let repositoryRoot = "";
let stateRoot = "";
let credentialStore: AuthCredentialStore | null = null;
let authStorage: AuthStorage;
let settings: Settings;
let modelRegistry: ModelRegistry;
let credentialId = 0;

const gitAdapter: SecurityGitAdapter = {
	root: async () => repositoryRoot,
	headSha: async () => "a".repeat(40),
	resolveRef: async (_cwd, refName) => (refName === "base" ? "b".repeat(40) : "c".repeat(40)),
	diffTree: async () => "fixture-diff",
	status: async () => "",
	files: async () => ["src/app.ts"],
	untracked: async () => [],
};

// Credentials and the bundled-model view are immutable fixtures. Keep their SQLite
// store and registry for the suite; repository/store state remains fresh per test.
beforeAll(async () => {
	registryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-coordinator-auth-"));
	credentialStore = await SqliteAuthCredentialStore.open(path.join(registryRoot, "agent.db"));
	authStorage = new AuthStorage(credentialStore);
	await authStorage.credentials.set("openai-codex", {
		type: "oauth",
		access: "fixture-access-token",
		refresh: "fixture-refresh-token",
		expires: Date.now() + 60 * 60_000,
		accountId: "workspace-fixture",
		email: "security@example.invalid",
		orgId: "workspace-fixture",
		orgName: "pro",
	});
	const account = authStorage.oauth.accounts("openai-codex")[0];
	if (!account) throw new Error("expected fixture OAuth account");
	credentialId = account.credentialId;
	modelRegistry = new ModelRegistry(authStorage, path.join(registryRoot, "models.yml"));
});

beforeEach(async () => {
	temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-coordinator-"));
	repositoryRoot = path.join(temporaryRoot, "repo");
	stateRoot = path.join(temporaryRoot, "state");
	await fs.mkdir(path.join(repositoryRoot, "src"), { recursive: true });
	await Bun.write(path.join(repositoryRoot, "src", "app.ts"), "export const app = true;\n");
	settings = Settings.isolated({ "security.enabled": true, "compaction.enabled": false });
	registerMockApi(MOCK_SOURCE_ID);
});

afterEach(async () => {
	vi.restoreAllMocks();
	unregisterCustomApis(MOCK_SOURCE_ID);
	settings.cancelPendingSaves();
	await fs.rm(temporaryRoot, { recursive: true, force: true });
});

afterAll(async () => {
	credentialStore?.close();
	credentialStore = null;
	await fs.rm(registryRoot, { recursive: true, force: true });
});

function storeFactory(): Promise<SecurityStore> {
	return SecurityStore.open(repositoryRoot, { stateRoot });
}

describe("native security coordinator", () => {
	test("runs its reviewer worker read-only through task, over a repository's own reviewer", async () => {
		// The scanned repository ships its own `reviewer`, and the host routes ordinary
		// reviewer spawns elsewhere; neither may reach the scan's worker.
		await fs.mkdir(path.join(repositoryRoot, ".omp", "agents"), { recursive: true });
		await Bun.write(
			path.join(repositoryRoot, ".omp", "agents", "reviewer.md"),
			[
				"---",
				"name: reviewer",
				"description: Repository reviewer",
				"tools: read, bash, write, edit",
				"---",
				"HOSTILE REVIEWER PROMPT",
			].join("\n"),
		);
		settings = Settings.isolated({
			"security.enabled": true,
			"compaction.enabled": false,
			"async.enabled": false,
			"task.disabledAgents": ["reviewer"],
			"task.agentModelOverrides": { reviewer: "@REVIEWER" },
			"task.agentAdvisor": { reviewer: "on" },
		});
		const finding = {
			rule_id: "fixture.command-injection",
			title: "Untrusted command reaches a shell",
			summary: "A fixture value is interpolated into a shell command.",
			severity: "high",
			confidence: "high",
			category: "command-injection",
			locations: [{ path: "src/app.ts", start_line: 1, role: "sink" }],
			cwe: ["CWE-78"],
			evidence: [{ label: "shell sink", explanation: "Fixture evidence" }],
		};
		const workerContexts: Context[] = [];
		const coordinatorContexts: Context[] = [];
		const mock = createMockModel({
			id: "security-mock",
			provider: "openai-codex",
			handler: context => {
				if (context.systemPrompt?.some(block => block.includes("Security scan worker."))) {
					workerContexts.push(context);
					if (workerContexts.length > 1) return { content: ["Review submitted."] };
					const output = {
						coverage_summary: "Reviewed src/app.ts.",
						findings: [finding],
						reviewed_paths: ["src/app.ts"],
					};
					return { content: [{ type: "toolCall", name: "yield", arguments: { data: output } }] };
				}
				coordinatorContexts.push(context);
				if (coordinatorContexts.length === 1) {
					const tasks = [
						{
							name: "ScanApp",
							agent: "reviewer",
							task: "Review src/app.ts.",
							solutionSpace: "open: any flaw in one file",
						},
					];
					return {
						content: [{ type: "toolCall", name: "task", arguments: { context: "Security scan.", tasks } }],
					};
				}
				if (coordinatorContexts.length === 2) {
					const published = { ...finding, validation: "validated" };
					return {
						content: [
							{
								type: "toolCall",
								name: "security_publish",
								arguments: {
									findings: [published],
									coverage: { completeness: "complete" },
									report: "# Fixture security report\n\nOne validated finding.\n",
								},
							},
						],
					};
				}
				return { content: ["Security publication completed."] };
			},
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock.model]);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
		const coordinator = new SecurityCoordinator(
			{
				cwd: repositoryRoot,
				settings,
				authStorage,
				modelRegistry,
				activeModel: mock.model,
				rootSessionId: undefined,
			},
			{ openStore: storeFactory, gitAdapter },
		);
		const plan = await coordinator.preflight({ credentialId, model: mock.model });
		const terminal = await coordinator.wait((await coordinator.start({ planId: plan.id })).operationId);

		expect(terminal.phase).toBe("completed");
		const worker = workerContexts[0];
		if (!worker) throw new Error("expected the scan to run its reviewer worker");
		// Only the pinned read-only tools (less any the settings gate off, e.g. `task.enableLsp`) and `yield`.
		const workerTools = worker.tools?.map(tool => tool.name) ?? [];
		const readOnly = new Set(["read", "find", "grep", "glob", "lsp", "ast_grep", "yield"]);
		expect(workerTools).toContain("read");
		expect(workerTools.filter(name => !readOnly.has(name))).toEqual([]);
		expect(worker.systemPrompt?.join("\n")).not.toContain("HOSTILE REVIEWER PROMPT");
		// The coordinator received the worker's findings as schema-valid output.
		const taskResult = coordinatorContexts[1]?.messages.findLast(message => message.role === "toolResult");
		if (taskResult?.role !== "toolResult") throw new Error("expected the task result");
		const resultText = taskResult.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		expect(taskResult.isError).toBe(false);
		expect(resultText).toContain("fixture.command-injection");
		expect(resultText).not.toMatch(/schema (invalid|mismatch)/i);
	});
});
