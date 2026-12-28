/** What a phone changes on this PC, in a home of its own: settings and account holds. */
import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";

const source = (file: string) => JSON.stringify(new URL(`../../src/${file}`, import.meta.url).pathname);

const RUNNER = `
import { discoverAuthStorage } from ${source("sdk.ts")};
import { changeSetting, holdAccount, listSettings, unblockAccount } from ${source("remote/pc.ts")};
const row = async id => (await listSettings()).find(setting => setting.id === id);
const refusal = work => work.then(() => "accepted", error => error.message);
const auth = await discoverAuthStorage();
const { id } = await auth.credentials.addApiKey("openai", "sk-kept-on-the-pc");
const held = async () => (await auth.keys.get("openai", crypto.randomUUID())) === undefined;
const seen = {};
const scopes = () => auth.blocks.list([id]).map(block => block.blockScope).sort();
await holdAccount("openai", id, { held: true });
seen.held = await held();
await holdAccount("openai", id, { held: false });
seen.released = !(await held());
await holdAccount("openai", id, { held: true, until: Date.now() + 700 });
seen.timed = await held();
await holdAccount("openai", id, { held: true, family: "gpt" });
auth.blocks.upsert({ credentialId: id, providerKey: "openai:api_key", blockScope: "", blockedUntilMs: Date.now() + 60_000 });
seen.scopes = scopes();
await unblockAccount("openai", id);
seen.unblocked = scopes();
await Bun.sleep(750);
await holdAccount("openai", id, { held: false, family: "gpt" });
seen.free = [scopes(), !(await held())];
seen.unknownAccount = await refusal(holdAccount("openai", id + 1, { held: true }));
auth.close();
await changeSetting("tools.approvalMode", "write");
await changeSetting("collab.displayName", "--help");
seen.changed = [(await row("tools.approvalMode")).value, (await row("collab.displayName")).value];
await changeSetting("tools.approvalMode", null);
seen.reset = (await row("tools.approvalMode")).value;
seen.badValue = (await refusal(changeSetting("tools.approvalMode", "nonsense"))) !== "accepted";
process.env.OMP_AUTH_BROKER_TOKEN = "secret-token";
seen.credential = [await refusal(changeSetting("auth.broker.token", "x")), "value" in (await row("auth.broker.token"))];
seen.leaked = JSON.stringify(await listSettings()).includes("secret-token");
console.log(JSON.stringify(seen));
process.exit(0);
`;

it("holds and releases a stored account, and saves settings without ever sending a credential", async () => {
	using home = TempDir.createSync("@pi-remote-pc-");
	const child = Bun.spawn([process.execPath, "--eval", RUNNER], {
		cwd: home.path(),
		env: { PATH: Bun.env.PATH, HOME: home.path(), PI_TEST_RUNTIME: "1" },
		stdout: "pipe",
		stderr: "inherit",
	});
	expect(JSON.parse((await new Response(child.stdout).text()).trim().split("\n").at(-1)!)).toEqual({
		held: true,
		released: true,
		timed: true,
		scopes: ["", "hold", "hold:family:gpt"],
		unblocked: ["hold", "hold:family:gpt"],
		free: [[], true],
		unknownAccount: "This account is not stored any more",
		changed: ["write", "--help"],
		reset: "yolo",
		badValue: true,
		credential: ["Credentials can be changed only on the PC", false],
		leaked: false,
	});
}, 20_000);
