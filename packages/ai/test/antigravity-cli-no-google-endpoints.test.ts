import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const directories: string[] = [];
const LEGACY = {
	access: "ya29.legacy-access-secret",
	refresh: "1//legacy-refresh-secret",
	expires: Date.now() - 60_000,
	accountId: "116995161130188458418",
	email: "account@example.test",
};
afterEach(async () => {
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

/**
 * A stand-in for agy: `acp` answers ACP over stdio, recording each request with agy's arguments
 * and environment so the test can check where OMP ran it and that OMP sent it no credential.
 */
function fixtureAgy(log: string): string {
	return `#!${process.execPath}
import * as fs from "node:fs/promises";
import * as path from "node:path";
const args = process.argv.slice(2);
const record = line => fs.appendFile(${JSON.stringify(log)}, JSON.stringify(line) + "\\n");
const options = [
	{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-carbon", name: "Carbon" }] },
	{ id: "thought_level", name: "Reasoning", type: "select", currentValue: "medium", options: [{ value: "medium", name: "Medium" }] },
];
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
	buffer += new TextDecoder().decode(chunk);
	let newline;
	while ((newline = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, newline);
		buffer = buffer.slice(newline + 1);
		if (!line.trim()) continue;
		const message = JSON.parse(line);
		await record({ method: message.method, params: message.params, args, env: { override: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null, sshTty: process.env.SSH_TTY ?? null } });
		if (message.id === undefined) continue;
		switch (message.method) {
			case "initialize":
				send({ id: message.id, result: { protocolVersion: 1 } });
				break;
			case "session/new":
				send({ id: message.id, result: { sessionId: crypto.randomUUID(), configOptions: options } });
				break;
			case "session/set_config_option":
				send({ id: message.id, result: { configOptions: options } });
				break;
			case "session/prompt":
				send({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from agy." } } } });
				send({ id: message.id, result: { stopReason: "end_turn", usage: { totalTokens: 12, inputTokens: 10, outputTokens: 2 } } });
				break;
			default:
				send({ id: message.id, result: {} });
		}
	}
}
`;
}

// Contract (Antigravity terms §6(a)): OMP never calls a Google or Antigravity endpoint with an
// Antigravity credential. agy runs in its normal home on its own sign-in; OMP's login, key
// resolution, usage and health, and whole turns make no network request, agy receives no
// credential from OMP (a legacy stored token included), and a hold on the row stops OMP.
describe("Antigravity CLI without Google endpoints", () => {
	it.skipIf(process.platform === "win32")(
		"enables agy, runs turns in its normal home without a credential, and stops at a hold",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-no-google-"));
			directories.push(root);
			const log = path.join(root, "acp.log");
			const executable = path.join(root, "fixture-agy");
			await fs.writeFile(executable, fixtureAgy(log), { mode: 0o700 });
			const src = (relative: string) => JSON.stringify(new URL(`../src/${relative}`, import.meta.url).href);
			const runner = `
const fetched = [];
globalThis.fetch = Object.assign(async (input, init) => {
	fetched.push({ url: input instanceof Request ? input.url : String(input), body: init?.body === undefined ? undefined : String(init.body) });
	throw new Error("network blocked");
}, { preconnect: () => {} });
const LEGACY = ${JSON.stringify(LEGACY)};
// Imported only after the stub, so no module captures the real fetch.
const { loginAntigravityCli } = await import(${src("registry/oauth/antigravity-cli.ts")});
const { AuthStorage, SqliteAuthCredentialStore } = await import(${src("auth-storage.ts")});
const { streamAntigravityCli } = await import(${src("providers/antigravity-cli.ts")});
const { getBundledModel } = await import(${JSON.stringify(Bun.resolveSync("@oh-my-pi/pi-catalog/models", import.meta.dir))});
const credentials = await loginAntigravityCli({ onPrompt: async () => "" });
const dbPath = ${JSON.stringify(path.join(root, "agent.db"))};
// A token an earlier OMP stored, held as row 81 was (written raw, as no current write path stores
// one); opening the store again scrubs it to the marker.
(await SqliteAuthCredentialStore.open(dbPath)).close();
const { Database } = await import("bun:sqlite");
const raw = new Database(dbPath);
const legacyRow = raw.query("INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES ('antigravity-cli', 'oauth', ?, 'account:1169', 0, 0) RETURNING id").get(JSON.stringify(LEGACY));
raw.run("INSERT INTO auth_credential_blocks (credential_id, provider_key, block_scope, blocked_until_ms, updated_at) VALUES (?, 'antigravity-cli:oauth', 'hold', 7258118400000, 0)", [legacyRow.id]);
raw.close();
const store = await SqliteAuthCredentialStore.open(dbPath);
const storage = new AuthStorage(store);
await storage.reload();
const model = getBundledModel("antigravity-cli", "gemini-4-carbon");
const migrated = store.listAuthCredentials("antigravity-cli");
const heldKey = await storage.keys.get("antigravity-cli", "session-0", { modelId: model.id });
const turn = async apiKey => {
	const reply = await streamAntigravityCli(model, { messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }] }, { apiKey, cwd: ${JSON.stringify(root)} }).result();
	return { text: reply.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""), stopReason: reply.stopReason };
};
// Released, the migrated row resolves the marker; so does the row login stores.
storage.releaseCredential("antigravity-cli", legacyRow.id);
const legacyKey = await storage.keys.get("antigravity-cli", "session-1", { modelId: model.id });
const legacyReply = await turn(legacyKey);
await storage.credentials.set("antigravity-cli", [{ type: "api_key", key: credentials, source: "login" }]);
const apiKey = await storage.keys.get("antigravity-cli", "session-2", { modelId: model.id });
const usage = await storage.usage.reports({ provider: "antigravity-cli" });
const health = await storage.health.model("antigravity-cli", { modelId: model.id, reserveFraction: 0.1 });
const reply = await turn(apiKey);
storage.close();
console.log(JSON.stringify({
	credentials,
	migrated: migrated.map(row => ({ id: row.id, credential: row.credential })),
	legacyRowId: legacyRow.id,
	legacyKey,
	apiKey,
	raw: new (await import("bun:sqlite")).Database(dbPath, { readonly: true }).query("SELECT credential_type, data FROM auth_credentials").all(),
	legacyReply,
	usage: usage === null ? null : usage.length,
	health: health.state,
	reply,
	heldKey: heldKey ?? null,
	fetched,
}));
process.exit(0);
`;
			const child = Bun.spawn([process.execPath, "--eval", runner], {
				cwd: root,
				env: {
					...process.env,
					HOME: root,
					USERPROFILE: root,
					PI_CONFIG_DIR: ".omp-fixture",
					PI_CODING_AGENT_DIR: path.join(root, "agent"),
					PI_AGY_PATH: executable,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const text = await new Response(child.stdout).text();
			const stderr = await new Response(child.stderr).text();
			expect({ exit: await child.exited, stderr: stderr.slice(-2000) }).toMatchObject({ exit: 0 });
			const result = JSON.parse(text.trim().split("\n").at(-1) ?? "{}");

			// The whole flow made no network request at all, so none to Google and none with a token.
			expect(result.fetched).toEqual([]);
			expect(result.credentials).toBe("agy");
			// The legacy row is the non-secret marker now, same id, its hold kept under the marker's key.
			expect(result.migrated).toEqual([
				{ id: result.legacyRowId, credential: { type: "api_key", key: "agy", source: "login" } },
			]);
			expect(result.heldKey).toBeNull();
			expect(result.legacyKey).toBe("agy");
			expect(result.apiKey).toBe("agy");
			expect(JSON.stringify(result.raw)).not.toContain("legacy-");
			expect(result.legacyReply).toEqual({ text: "Hello from agy.", stopReason: "stop" });
			expect(result.reply).toEqual({ text: "Hello from agy.", stopReason: "stop" });
			expect(result.usage === null || result.usage === 0).toBe(true);
			expect(result.health).toBe("unknown");
			const acp = (await Bun.file(log).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(acp.filter(line => line.method === "session/prompt")).toHaveLength(2);
			// agy ran in its normal home, on its normal login, with no credential from OMP.
			const homeArg = acp[0].args[acp[0].args.indexOf("--gemini-dir") + 1];
			expect(homeArg).toBe(path.join(root, ".gemini"));
			expect(acp.every(line => line.env.sshTty === null && line.env.override === "90%")).toBe(true);
			expect(JSON.stringify(acp)).not.toContain("legacy-access-secret");
			expect(JSON.stringify(acp)).not.toContain("legacy-refresh-secret");
			// agy runs as its own agent (terms §6): OMP writes no agent of its own into agy's config,
			// lifts none of agy's permission checks, names itself, and adds to agy's prompt only through
			// the extension agy advertises (this agy advertises none).
			expect(await Bun.file(path.join(root, ".gemini", "config", "agents", "omp-bridge.md")).exists()).toBe(false);
			expect(acp[0].args).not.toContain("--agent");
			expect(acp[0].args).not.toContain("--dangerously-skip-permissions");
			expect(acp.find(line => line.method === "initialize")?.params.clientInfo).toMatchObject({ name: "oh-my-pi" });
			const created = acp.filter(line => line.method === "session/new");
			expect(created.length).toBeGreaterThan(0);
			for (const line of created) expect(line.params._meta).toBeUndefined();
		},
		30_000,
	);
});
