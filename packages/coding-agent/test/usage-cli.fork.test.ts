import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { AuthStorage, type UsageReport, type UsageResetCredit } from "@oh-my-pi/pi-ai";
import { openaiCodexUsageProvider } from "@oh-my-pi/pi-ai/usage/openai-codex";
import { __resetDirsFromEnvForTests, TempDir } from "@oh-my-pi/pi-utils";
import {
	formatUsageBreakdown,
	type UsagePolicyDiagnosticsOptions,
	type UsageResetExpiryOptions,
} from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

const HOUR = 3_600_000;
const FIVE_HOURS = 5 * HOUR;
const SEVEN_DAYS = 7 * 24 * HOUR;

function makeLimit(opts: {
	id: string;
	label?: string;
	usedFraction: number;
	durationMs?: number;
	windowId?: string;
	tier?: string;
	accountId?: string;
	provider?: string;
	notes?: string[];
	shared?: boolean;
	sharedGroup?: string;
	status?: UsageReport["limits"][number]["status"];
}): UsageReport["limits"][number] {
	return {
		id: opts.id,
		label: opts.label ?? opts.id,
		scope: {
			provider: opts.provider ?? "anthropic",
			windowId: opts.windowId,
			tier: opts.tier,
			accountId: opts.accountId,
			...(opts.shared !== undefined ? { shared: opts.shared } : {}),
			...(opts.sharedGroup !== undefined ? { shared: true, sharedGroup: opts.sharedGroup } : {}),
		},
		window:
			opts.durationMs !== undefined
				? { id: opts.windowId ?? opts.id, label: opts.windowId ?? opts.id, durationMs: opts.durationMs }
				: undefined,
		amount: { unit: "percent", usedFraction: opts.usedFraction },
		...(opts.notes ? { notes: opts.notes } : {}),
		...(opts.status ? { status: opts.status } : {}),
	};
}

function codexResetReport(opts: {
	nowMs: number;
	accountId: string;
	email?: string;
	weeklyUsed: number;
	expiresInMs: number[];
}): UsageReport {
	return {
		provider: "openai-codex",
		fetchedAt: opts.nowMs,
		limits: [
			makeLimit({
				id: "openai-codex:primary",
				label: "5 hours",
				provider: "openai-codex",
				usedFraction: 0.1,
				durationMs: FIVE_HOURS,
				windowId: "5h",
			}),
			makeLimit({
				id: "openai-codex:secondary",
				label: "7 days",
				provider: "openai-codex",
				usedFraction: opts.weeklyUsed,
				durationMs: SEVEN_DAYS,
				windowId: "7d",
			}),
		],
		metadata: {
			email: opts.email ?? "codex@example.test",
			accountId: opts.accountId,
			orgId: opts.accountId,
			planType: "team",
		},
		resetCredits: {
			availableCount: opts.expiresInMs.length,
			credits: opts.expiresInMs.map(ms => ({
				expiresAt: new Date(opts.nowMs + ms).toISOString(),
				status: "available",
			})),
		},
	};
}

/** A Cedar grant clearing the 5h and weekly windows, spendable now unless overridden. */
function cedarGrant(
	nowMs: number,
	id: string,
	expiresInMs: number,
	overrides: Partial<UsageResetCredit> = {},
): UsageResetCredit {
	return {
		id,
		program: "cedar_ember",
		remainingCount: 1,
		usable: true,
		requiresLimit: false,
		clears: ["anthropic:5h", "anthropic:7d"],
		blocking: [],
		usedFractions: {},
		expiresAt: new Date(nowMs + expiresInMs).toISOString(),
		status: "available",
		...overrides,
	};
}

/** Claude usage whose first grant is the server-selected one; every grant's remaining resets count as banked. */
function claudeResetReport(nowMs: number, usage: Record<string, number>, grants: UsageResetCredit[]): UsageReport {
	const selected = grants[0];
	return {
		provider: "anthropic",
		fetchedAt: nowMs,
		limits: Object.entries(usage).map(([id, usedFraction]) =>
			makeLimit({ id, label: id, usedFraction, durationMs: id === "anthropic:5h" ? FIVE_HOURS : SEVEN_DAYS }),
		),
		metadata: { email: "claude@example.test", accountId: "claude-account", orgId: "claude-org" },
		resetCredits: {
			availableCount: grants.reduce((sum, grant) => sum + (grant.remainingCount ?? 0), 0),
			redeemableCount: selected?.usable ? (selected.remainingCount ?? 0) : 0,
			nextCreditId: selected?.id,
			eligible: true,
			credits: grants,
		},
	};
}

function resetExpiryOptions(overrides: Record<string, unknown> = {}): UsageResetExpiryOptions {
	return { settings: Settings.isolated(overrides), accounts: () => [] };
}

describe("formatUsageBreakdown", () => {
	it("keeps the usage view consistent with reserve-boundary pool selection and recovery", async () => {
		await using tempDir = await TempDir.create("@omp-usage-reserve-");
		let preferredUsedPercent = 70;
		const usageFetch: typeof fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				const url = new URL(input instanceof Request ? input.url : input.toString());
				if (url.pathname !== "/backend-api/wham/usage") return new Response(null, { status: 404 });
				const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id");
				if (accountId !== "preferred" && accountId !== "sibling") return new Response(null, { status: 503 });
				return Response.json({
					plan_type: "plus",
					rate_limit: {
						allowed: true,
						limit_reached: false,
						primary_window: { used_percent: accountId === "preferred" ? preferredUsedPercent : 50 },
					},
				});
			},
			{ preconnect: fetch.preconnect },
		);
		const storage = await AuthStorage.create(path.join(tempDir.path(), "agent.db"), {
			usageFetch,
			usageProviderResolver: provider => (provider === "openai-codex" ? openaiCodexUsageProvider : undefined),
			defaultReservePct: 30,
			accountPolicies: [
				{ provider: "openai-codex", account: { accountId: "preferred" }, priority: 100, reservePct: 30 },
				{ provider: "openai-codex", account: { accountId: "sibling" }, priority: 20, reservePct: 0 },
			],
		});
		try {
			await storage.credentials.set("openai-codex", [
				{
					type: "oauth",
					access: "preferred-access",
					refresh: "preferred-refresh",
					expires: Date.now() + SEVEN_DAYS,
					accountId: "preferred",
					email: "preferred@example.test",
				},
				{
					type: "oauth",
					access: "sibling-access",
					refresh: "sibling-refresh",
					expires: Date.now() + SEVEN_DAYS,
					accountId: "sibling",
					email: "sibling@example.test",
				},
			]);
			const policyOptions: UsagePolicyDiagnosticsOptions = {
				globalReservePct: 30,
				getAccountPolicy: (provider, identity) => storage.oauth.policy(provider, identity),
			};
			const reports = await storage.usage.reports();
			if (!reports) throw new Error("expected account usage reports");
			const text = stripVTControlCharacters(
				formatUsageBreakdown(reports, [], Date.now(), undefined, [], policyOptions),
			);
			expect(text.split("\n").find(line => line.includes("priority 100"))).toContain("inside reserve");
			expect((await storage.health.model("openai-codex", { reserveFraction: 0.3 })).accounts[0]?.state).toBe(
				"reserve",
			);
			expect(await storage.keys.get("openai-codex", "cli-boundary")).toBe("sibling-access");

			preferredUsedPercent = 69;
			await storage.usage.invalidate("openai-codex");
			const recoveredReports = await storage.usage.reports();
			if (!recoveredReports) throw new Error("expected recovered usage reports");
			const recoveredText = stripVTControlCharacters(
				formatUsageBreakdown(recoveredReports, [], Date.now(), undefined, [], policyOptions),
			);
			expect(recoveredText.split("\n").find(line => line.includes("priority 100"))).toContain("eligible");
			expect((await storage.health.model("openai-codex", { reserveFraction: 0.3 })).accounts[0]?.state).toBe(
				"healthy",
			);
			expect(await storage.keys.get("openai-codex", "cli-recovered")).toBe("preferred-access");
		} finally {
			storage.close();
		}
	});

	it.each([
		{ name: "highlights a reset exactly 7 days out", expiresInMs: SEVEN_DAYS, used: 0.5, tier: "soon", due: "7d" },
		{ name: "keeps a reset just past 7 days plain", expiresInMs: SEVEN_DAYS + 60_000, used: 0.5, due: "7d" },
		{
			name: "raises the banner exactly 24 hours out",
			expiresInMs: 24 * HOUR,
			used: 0.5,
			tier: "imminent",
			due: "1d",
		},
		{
			name: "only highlights a reset just past 24 hours",
			expiresInMs: 24 * HOUR + 60_000,
			used: 0.5,
			tier: "soon",
			due: "1d",
		},
		{ name: "escalates an account at 25% used", expiresInMs: 6 * HOUR, used: 0.25, tier: "imminent", due: "6h" },
		{ name: "keeps an account below 25% used plain", expiresInMs: 6 * HOUR, used: 0.24, due: "6h" },
	])("$name", ({ expiresInMs, used, tier, due }) => {
		const now = Date.parse("2026-01-01T00:00:00.000Z");
		const report = codexResetReport({
			nowMs: now,
			accountId: "ws-team",
			weeklyUsed: used,
			expiresInMs: [expiresInMs],
		});
		const text = stripVTControlCharacters(
			formatUsageBreakdown([report], [], now, undefined, [], undefined, resetExpiryOptions()),
		);
		const date = new Date(now + expiresInMs).toISOString().slice(0, 10);
		if (tier === undefined) {
			expect(text).toContain(`soonest expires in ${due} (${date})`);
			expect(text).not.toContain("▲");
		} else if (tier === "soon") {
			expect(text).toContain(`▲ 1 expires in ${due} (${date})`);
			expect(text).not.toContain("within 24h");
		} else {
			expect(text).toContain(`▲ 1 expires in ${due}`);
			expect(text).not.toContain(`▲ 1 expires in ${due} (`);
			expect(text).toContain("▲ 1 saved reset expires within 24h");
			expect(text).toContain(`7 days (7d) ${Math.round(used * 100)}% used`);
		}
	});

	it.each([
		{ name: "the account is not eligible", inventory: { eligible: false } },
		{ name: "nothing is redeemable", inventory: { redeemableCount: 0 } },
		{ name: "the server selected another grant", inventory: { nextCreditId: "other" } },
	])("offers no spend command when $name", ({ inventory }) => {
		const now = Date.parse("2026-01-01T00:00:00.000Z");
		const base = claudeResetReport(now, { "anthropic:5h": 0.6 }, [cedarGrant(now, "cedar", 6 * HOUR)]);
		const report = { ...base, resetCredits: { ...base.resetCredits!, ...inventory } };
		const text = stripVTControlCharacters(
			formatUsageBreakdown([report], [], now, undefined, [], undefined, resetExpiryOptions()),
		);
		expect(text).toContain("▲ 1 saved reset expires within 24h");
		expect(text).not.toContain("/usage reset");
	});

	it.each([
		{
			mode: "yes",
			verdict: "→ an open interactive omp session spends it by its last 5 min if eligible then",
			lost: false,
		},
		{ mode: "unset", verdict: "→ an open interactive omp session asks before spending it", lost: false },
		{ mode: "no", verdict: "→ not spent automatically", lost: true },
	])(
		"says what codexResets.autoRedeemWeekly=$mode does with a weekly-governed expiring reset",
		({ mode, verdict, lost }) => {
			const now = Date.parse("2026-01-01T00:00:00.000Z");
			const report = codexResetReport({ nowMs: now, accountId: "ws-team", weeklyUsed: 1, expiresInMs: [6 * HOUR] });
			const text = stripVTControlCharacters(
				formatUsageBreakdown(
					[report],
					[],
					now,
					undefined,
					[],
					undefined,
					resetExpiryOptions({ "codexResets.autoRedeemWeekly": mode }),
				),
			);
			expect(text).toContain(`${verdict}  (codexResets.autoRedeemWeekly: ${mode})\n`);
			expect(text.includes("within 24h and will be lost")).toBe(lost);
			expect(text).toContain(lost ? "spend it:  /usage reset" : "or now:  /usage reset");
		},
	);

	it.each([
		{
			name: "an unavailable grant behind the selected one",
			grants: (now: number) => [
				cedarGrant(now, "selected", 20 * 24 * HOUR),
				cedarGrant(now, "behind", 6 * HOUR, { remainingCount: 2, usable: false, status: "unavailable" }),
			],
			header: "✦ 3 saved resets · 1 usable now · ▲ 2 expire, soonest in 6h",
			title: "▲ 2 saved resets expire within 24h\n",
			eligibleNow: false,
		},
		{
			name: "a paused grant",
			grants: (now: number) => [cedarGrant(now, "paused", 6 * HOUR, { usable: false, status: "paused" })],
			header: "✦ 1 saved reset · 0 usable now · ▲ 1 expires in 6h",
			title: "▲ 1 saved reset expires within 24h\n",
			eligibleNow: false,
		},
		{
			name: "the selected grant among several",
			grants: (now: number) => [
				cedarGrant(now, "selected", 6 * HOUR),
				cedarGrant(now, "next", 10 * HOUR, { usable: false, status: "unavailable" }),
				cedarGrant(now, "later", 30 * 24 * HOUR, { usable: false, status: "unavailable" }),
			],
			header: "✦ 3 saved resets · 1 usable now · ▲ 2 expire, soonest in 6h",
			title: "▲ 2 saved resets expire within 24h\n",
			eligibleNow: true,
		},
	])("counts $name among the expiring Claude resets", ({ grants, header, title, eligibleNow }) => {
		const now = Date.parse("2026-01-01T00:00:00.000Z");
		const report = claudeResetReport(now, { "anthropic:5h": 0.1, "anthropic:7d": 0.5 }, grants(now));
		const options = resetExpiryOptions({ "claudeResets.autoRedeemWeekly": "yes" });
		const text = stripVTControlCharacters(formatUsageBreakdown([report], [], now, undefined, [], undefined, options));
		expect(text).toContain(header);
		expect(text).toContain(title);
		expect(text).toContain(
			`→ an open interactive omp session spends it by its last 5 min if eligible then  (claudeResets.autoRedeemWeekly: yes)${eligibleNow ? "" : " · not eligible now"}\n`,
		);
		// Only a reset the provider lets omp spend now gets a command that spends it.
		expect(text.includes("/usage reset")).toBe(eligibleNow);
	});

	it.each<{
		name: string;
		usage: Record<string, number>;
		grant: Partial<UsageResetCredit>;
		fetchedAgoMs: number;
		eligibleNow: boolean;
	}>([
		{
			name: "keeps the spend conditional when the exhausted window that makes a grant usable may reset first",
			usage: { "anthropic:5h": 1, "anthropic:7d": 0.5 },
			grant: { requiresLimit: true },
			fetchedAgoMs: 0,
			eligibleNow: true,
		},
		{
			name: "marks a grant not eligible now, not lost, while a window it does not clear is exhausted",
			usage: { "anthropic:5h": 0.5, "anthropic:7d": 0.5, "anthropic:7d:sonnet": 1 },
			grant: {},
			fetchedAgoMs: 0,
			eligibleNow: false,
		},
		{
			name: "leaves eligibility unmarked on a report too old for the planner",
			usage: { "anthropic:5h": 0.5, "anthropic:7d": 0.5, "anthropic:7d:sonnet": 1 },
			grant: {},
			fetchedAgoMs: 20 * 60_000,
			eligibleNow: true,
		},
	])("$name", ({ usage, grant, fetchedAgoMs, eligibleNow }) => {
		const now = Date.parse("2026-01-01T00:00:00.000Z");
		const report = {
			...claudeResetReport(now, usage, [cedarGrant(now, "cedar", 6 * HOUR, grant)]),
			fetchedAt: now - fetchedAgoMs,
		};
		const options = resetExpiryOptions({
			"claudeResets.autoRedeem5h": "yes",
			"claudeResets.autoRedeemWeekly": "yes",
			"claudeResets.salvageHorizonHours": 0,
		});
		const text = stripVTControlCharacters(formatUsageBreakdown([report], [], now, undefined, [], undefined, options));
		const verdict = text.match(
			/→ an open interactive omp session spends it by its last 5 min if eligible then {2}\(claudeResets\.autoRedeem\w+: yes\)(.*)\n/,
		);
		expect(verdict?.[1]).toBe(eligibleNow ? "" : " · not eligible now");
		expect(text).not.toContain("will be lost");
		expect(text).toContain("or now:  /usage reset");
	});
});
