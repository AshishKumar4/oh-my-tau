/** agy's accounts as a phone sees and changes them, with a stand-in for agy in a home of its own. */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";

const source = (file: string) => JSON.stringify(new URL(`../../src/${file}`, import.meta.url).pathname);

/** Keeps who is signed in as a file in the account's folder, where agy keeps its sign-in. */
const AGY = `#!/bin/bash
echo "$1 $2" >> "$CALLS"
who="$HOME/.gemini/who"
case "$1 $2" in
"login --status") [ -f "$who" ] && echo "Signed in as $(cat "$who") (Google OAuth)." || exit 1 ;;
"usage --json") cat <<JSON
{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[
{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.98559,"reset_time":"2027-01-03T05:54:26Z"},{"window":"5h","remaining_fraction":0.5}]},
{"name":"Claude and GPT models","buckets":[{"window":"5h","remaining_fraction":1}]}]}}}
JSON
;;
"acp --login")
	echo "Visit https://accounts.google.com/o/oauth2/auth?client_id=x "
	read -r code
	[ "$code" = good ] || { echo "The code is not valid"; exit 1; }
	[ -n "$4" ] && name=second@example.com || name=first@example.com
	echo "$name" > "\${4:-$HOME/.gemini}/who"
	echo "Logged in as $name." ;;
"logout ") rm "$who" ;;
*) exit 2 ;;
esac
`;

const RUNNER = `
import { discoverAuthStorage } from ${source("sdk.ts")};
import { AgyAccounts } from ${source("remote/agy.ts")};
import { usageSummary, useOnly } from ${source("remote/pc.ts")};
const auth = await discoverAuthStorage();
await auth.credentials.addApiKey("antigravity-cli", "agy");
const agy = new AgyAccounts();
const accounts = async () => (await usageSummary(agy)).accounts.filter(account => account.provider === "antigravity-cli");
const refusal = work => work.then(() => "accepted", error => error.message);
const seen = {};
seen.own = (await accounts()).map(({ label, limits, problem, isKey }) => ({ label, limits, problem, isKey }));
await accounts();
seen.warned = Object.keys(await agy.signIn({ add: true, accepted: false }));
const wrong = await agy.signIn({ add: true, accepted: true });
seen.url = wrong.url;
seen.wrongCode = await refusal(agy.enterCode(wrong.id, "bad"));
seen.over = await refusal(agy.enterCode(wrong.id, "good"));
const right = await agy.signIn({ add: true, accepted: true });
seen.added = await agy.enterCode(right.id, " good ");
const both = await accounts();
seen.both = both.map(account => [account.label, account.limits.length]);
await useOnly("antigravity-cli", both[1].credentialId);
seen.used = (await accounts()).map(account => account.hold === undefined);
await agy.signOut(both[1].credentialId);
await useOnly("antigravity-cli", both[0].credentialId);
await agy.signOut(both[0].credentialId);
seen.out = (await accounts()).map(account => [account.label, account.problem, account.hold === undefined]);
const again = await agy.signIn({ add: false, accepted: true });
await agy.enterCode(again.id, "good");
seen.again = (await accounts()).map(account => [account.label, account.problem ?? null]);
console.log(JSON.stringify(seen));
process.exit(0);
`;

it("shows what is left of agy's accounts, and signs in, switches and signs out", async () => {
	using home = TempDir.createSync("@pi-remote-agy-");
	const [agy, calls] = [home.join("agy"), home.join("calls")];
	await fs.writeFile(agy, AGY, { mode: 0o755 });
	await fs.mkdir(home.join(".gemini"));
	await fs.writeFile(home.join(".gemini", "who"), "first@example.com\n");
	const child = Bun.spawn([process.execPath, "--eval", RUNNER], {
		cwd: home.path(),
		env: { PATH: Bun.env.PATH, HOME: home.path(), PI_TEST_RUNTIME: "1", PI_AGY_PATH: agy, CALLS: calls },
		stdout: "pipe",
		stderr: "inherit",
	});
	const limits = [
		{ label: "Gemini 5 hours", left: 50 },
		{ label: "Gemini week", left: 98.6, resetsAt: Date.parse("2027-01-03T05:54:26Z") },
		{ label: "Claude and GPT 5 hours", left: 100, family: "Claude and GPT" },
	];
	expect(JSON.parse((await new Response(child.stdout).text()).trim().split("\n").at(-1)!)).toEqual({
		own: [{ label: "first@example.com", limits, isKey: false }],
		warned: ["warning"],
		url: "https://accounts.google.com/o/oauth2/auth?client_id=x",
		wrongCode: "agy could not sign in: The code is not valid",
		over: "This sign-in is over. Start again.",
		added: { label: "second@example.com" },
		both: [
			["first@example.com", 3],
			["second@example.com", 3],
		],
		used: [false, true],
		out: [["agy", "Signed out of Google", true]],
		again: [["first@example.com", null]],
	});
	// One request for each account, however often a phone looks; a sign-in or sign-out asks anew.
	const asked = (await fs.readFile(calls, "utf8")).split("\n").filter(call => call.startsWith("usage"));
	expect(asked.length).toBe(4);
}, 60_000);
