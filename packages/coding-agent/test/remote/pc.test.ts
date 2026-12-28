/** What a phone changes on this PC, in a home of its own: settings and account holds. */
import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";

const source = (file: string) => JSON.stringify(new URL(`../../src/${file}`, import.meta.url).pathname);

const RUNNER = `
import { discoverAuthStorage } from ${source("sdk.ts")};
import { changeSetting, holdAccount, listSettings } from ${source("remote/pc.ts")};
const row = async id => (await listSettings()).find(setting => setting.id === id);
const refusal = work => work.then(() => "accepted", error => error.message);
const auth = await discoverAuthStorage();
const { id } = await auth.credentials.addApiKey("openai", "sk-kept-on-the-pc");
const held = async () => (await auth.keys.get("openai", crypto.randomUUID())) === undefined;
const seen = {};
await holdAccount("openai", id, true);
seen.held = await held();
await holdAccount("openai", id, false);
seen.released = !(await held());
seen.unknownAccount = await refusal(holdAccount("openai", id + 1, true));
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
		unknownAccount: "This account is not stored any more",
		changed: ["write", "--help"],
		reset: "yolo",
		badValue: true,
		credential: ["Credentials can be changed only on the PC", false],
		leaked: false,
	});
}, 20_000);
