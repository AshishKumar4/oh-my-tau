import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AGY_OAUTH_CLIENT_ID } from "../src/providers/antigravity-cli/credentials";

const directories: string[] = [];
afterEach(async () => {
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

/**
 * A stand-in for agy: `acp --login` prints agy's sign-in URL and writes its token into its own
 * app-data directory; plain `acp` answers ACP over stdio, recording each request so the test can
 * check that OMP sent agy no credential.
 */
function fixtureAgy(log: string): string {
	return `#!${process.execPath}
import * as fs from "node:fs/promises";
import * as path from "node:path";
const args = process.argv.slice(2);
const record = line => fs.appendFile(${JSON.stringify(log)}, JSON.stringify(line) + "\\n");
if (args.includes("--login")) {
	const appData = args[args.indexOf("--app-data-dir") + 1];
	process.stdout.write("https://accounts.google.com/o/oauth2/v2/auth?client_id=${AGY_OAUTH_CLIENT_ID}&state=fixture\\n");
	if ((await Bun.stdin.text()).trim() !== "fixture-code") process.exit(8);
	await fs.mkdir(appData, { recursive: true, mode: 0o700 });
	await fs.writeFile(path.join(appData, "antigravity-oauth-token"), JSON.stringify({
		token: { access_token: "ya29.agy-owned-access", refresh_token: "1//agy-owned-refresh" }, auth_method: "consumer",
	}), { mode: 0o600 });
	process.exit(0);
}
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
		await record({ method: message.method, params: message.params, env: { override: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE } });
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
// Antigravity credential. agy signs in and keeps its token; OMP's sign-in, key resolution, usage
// and health, and a whole turn make no network request, and agy receives no credential from OMP.
describe("Antigravity CLI without Google endpoints", () => {
	it.skipIf(process.platform === "win32")(
		"signs in, resolves the account, reports usage and runs a turn with fetch stubbed and no credential sent",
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
// Imported only after the stub, so no module captures the real fetch.
const { loginAntigravityCli } = await import(${src("registry/oauth/antigravity-cli.ts")});
const { AuthStorage, SqliteAuthCredentialStore } = await import(${src("auth-storage.ts")});
const { streamAntigravityCli } = await import(${src("providers/antigravity-cli.ts")});
const { getBundledModel } = await import(${JSON.stringify(Bun.resolveSync("@oh-my-pi/pi-catalog/models", import.meta.dir))});
const credentials = await loginAntigravityCli({ onPrompt: async () => "fixture-code" });
const store = await SqliteAuthCredentialStore.open(${JSON.stringify(path.join(root, "agent.db"))});
const storage = new AuthStorage(store);
await storage.credentials.set("antigravity-cli", [{ type: "oauth", ...credentials }]);
const model = getBundledModel("antigravity-cli", "gemini-4-carbon");
const apiKey = await storage.keys.get("antigravity-cli", "session-1", { modelId: model.id });
const usage = await storage.usage.reports({ provider: "antigravity-cli" });
const health = await storage.health.model("antigravity-cli", { modelId: model.id, reserveFraction: 0.1 });
const stream = streamAntigravityCli(model, { messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }] }, { apiKey, cwd: ${JSON.stringify(root)} });
const reply = await stream.result();
storage.close();
console.log(JSON.stringify({
	credentials,
	apiKey,
	usage: usage === null ? null : usage.length,
	health: health.state,
	reply: reply.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""),
	stopReason: reply.stopReason,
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
			expect(result.reply).toBe("Hello from agy.");
			expect(result.stopReason).toBe("stop");
			expect(result.usage === null || result.usage === 0).toBe(true);
			expect(result.health).toBe("unknown");
			// OMP holds a handle, never agy's token.
			const everything = JSON.stringify(result);
			expect(everything).not.toContain("agy-owned-access");
			expect(everything).not.toContain("agy-owned-refresh");
			// agy received no credential from OMP, and ran with its own auto-compaction threshold.
			const acp = (await Bun.file(log).text())
				.trim()
				.split("\n")
				.map(line => JSON.parse(line));
			expect(acp.map(line => line.method)).toContain("session/prompt");
			expect(JSON.stringify(acp)).not.toContain("agy-owned");
			expect(JSON.stringify(acp)).not.toContain(result.credentials.access);
			expect(acp.every(line => line.env.override === "90%")).toBe(true);
		},
		30_000,
	);
});
