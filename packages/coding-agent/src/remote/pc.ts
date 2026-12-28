/** What a phone can do on this PC outside a session: start, resume and end sessions, settings, account holds. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AggregatedStats, DashboardStats } from "@oh-my-pi/omp-stats/shared-types";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { CREDENTIAL_HOLD_UNTIL_MS } from "@oh-my-pi/pi-ai/auth/blocks";
import {
	CREDENTIAL_FAMILY_HOLD_PREFIX,
	CREDENTIAL_HOLD_SCOPE,
	isManualCredentialHoldScope,
} from "@oh-my-pi/pi-ai/auth/types";
import { $which } from "@oh-my-pi/pi-utils";
import { AGY_PROVIDER } from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import "../config/all-settings";
import { type AnySetting, all, lookup } from "../config/registry";
import { SETTING_TABS, TAB_GROUPS } from "../config/settings-defs";
import { Settings } from "../config/settings";
import { discoverAuthStorage } from "../sdk";
import { listRecentProjects, listRecentSessions, sessionDisplayName } from "../session/session-listing";
import { usageReportIdentity } from "../slash-commands/helpers/active-oauth-account";
import { resolveRestartCmd } from "../subprocess/worker-client";
import type { AgyAccounts } from "./agy";

const REPORT_TIMEOUT_MS = 60_000;
const RECENT_LIMIT = 40;
/** tmux server that holds the sessions a phone starts: `tmux -L omp-remote attach` opens them on this PC. */
const TMUX_SOCKET = "omp-remote";

async function run(command: string[], cwd?: string): Promise<string> {
	const child = Bun.spawn(command, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: REPORT_TIMEOUT_MS,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(stderr.trim() || `${path.basename(command[0]!)} failed`);
	return stdout;
}

/** Run this omp's own command line, so the phone and the terminal go through the same code. */
function omp(...args: string[]): Promise<string> {
	return run([...resolveRestartCmd(), ...args]);
}

export interface UsageAccount {
	provider: string;
	label: string;
	credentialId?: number;
	/** An API key rather than a sign-in. */
	isKey?: boolean;
	/** Set aside by hand: no session uses it, until then or until it is released. */
	hold?: { until?: number };
	/** Set aside for one family of models. */
	familyHolds: { family: string; until?: number }[];
	/** Rate limits that OMP waits out, of one kind of model or, without a scope, of all. */
	blocks: { scope: string; until: number }[];
	problem?: string;
	limits: { label: string; left?: number; resetsAt?: number; family?: string }[];
}

export interface UsageSummary {
	at: number;
	accounts: UsageAccount[];
}

function percentLeft({ amount }: UsageLimit): number | undefined {
	const { remainingFraction, usedFraction, remaining, used, limit } = amount;
	const left =
		remainingFraction ??
		(usedFraction !== undefined ? 1 - usedFraction : undefined) ??
		(limit ? (remaining ?? limit - (used ?? 0)) / limit : undefined);
	return left === undefined ? undefined : Math.round(Math.min(1, Math.max(0, left)) * 1000) / 10;
}

/** What `omp usage` knows, as a phone shows it: every signed-in account with what is left of each limit; and agy's. */
export async function usageSummary(agy: AgyAccounts): Promise<UsageSummary> {
	const { generatedAt, reports }: { generatedAt: number; reports: UsageReport[] } = JSON.parse(
		await omp("usage", "--json"),
	);
	const rows = reports.map(report => {
		const identity = usageReportIdentity(report);
		return {
			identity,
			provider: report.provider as string,
			label: identity.email ?? identity.accountId ?? identity.orgName ?? "API key",
			limits: report.limits.map(limit => ({
				label: limit.label,
				left: percentLeft(limit),
				resetsAt: limit.window?.resetsAt,
				// Of one family of models only, such as the weekly limit of Fable.
				family: limit.scope.shared ? undefined : limit.scope.tier,
			})),
		};
	});
	const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
	try {
		const stored = auth.credentials.list();
		const blocks = Map.groupBy(auth.blocks.list(stored.map(({ id }) => id)), block => block.credentialId);
		const agyFacts = new Map(
			await Promise.all(
				stored.flatMap(({ id, provider, credential }) =>
					provider === AGY_PROVIDER && credential.type === "api_key"
						? [agy.facts(credential.key).then(facts => [id, facts] as const)]
						: [],
				),
			),
		);
		const accounts = stored.map(({ id, provider, credential, disabledCause }): UsageAccount => {
			const { email, accountId } = credential.type === "oauth" ? credential : {};
			// Some providers name no email: a sign-in that is the only one of its provider needs none.
			const isOnly =
				stored.filter(entry => entry.provider === provider && entry.credential.type === "oauth").length === 1;
			const same = rows.filter(
				row =>
					row.provider === provider &&
					(email
						? row.identity.email?.toLowerCase() === email.toLowerCase()
						: isOnly && credential.type === "oauth"),
			);
			const row = same.find(row => row.identity.accountId === accountId) ?? same[0];
			if (row) rows.splice(rows.indexOf(row), 1);
			const own = blocks.get(id) ?? [];
			const until = (at: number) => (at >= CREDENTIAL_HOLD_UNTIL_MS ? undefined : at);
			const hold = own.find(block => block.blockScope === CREDENTIAL_HOLD_SCOPE);
			return {
				provider,
				label: email ?? row?.label ?? accountId ?? (credential.type === "oauth" ? provider : `API key ${id}`),
				credentialId: id,
				isKey: credential.type !== "oauth" && !agyFacts.has(id),
				hold: hold && { until: until(hold.blockedUntilMs) },
				familyHolds: own.flatMap(({ blockScope, blockedUntilMs }) =>
					blockScope.startsWith(CREDENTIAL_FAMILY_HOLD_PREFIX)
						? [{ family: blockScope.slice(CREDENTIAL_FAMILY_HOLD_PREFIX.length), until: until(blockedUntilMs) }]
						: [],
				),
				blocks: own.flatMap(({ blockScope, blockedUntilMs }) =>
					isManualCredentialHoldScope(blockScope) ? [] : [{ scope: blockScope, until: blockedUntilMs }],
				),
				problem: disabledCause ?? undefined,
				limits: row?.limits ?? [],
				...agyFacts.get(id),
			};
		});
		const others = rows.map(({ provider, label, limits }) => ({
			provider,
			label,
			familyHolds: [],
			blocks: [],
			limits,
		}));
		return { at: generatedAt, accounts: [...accounts, ...others] };
	} finally {
		auth.close();
	}
}

export interface StatsSummary {
	cost: number;
	requests: number;
	tokens: number;
	cacheRate: number;
	models: { name: string; cost: number; tokens: number }[];
	projects: { name: string; cost: number; tokens: number }[];
	series: { at: number; cost: number }[];
}

const TOP = 8;

/** The headline figures of `omp stats` over a range; its full report is megabytes. */
export async function statsSummary(range = "7d"): Promise<StatsSummary> {
	if (!["24h", "7d", "30d", "all"].includes(range)) throw new Error(`Unknown range: ${range}`);
	const stats: DashboardStats = JSON.parse(await omp("stats", "--json", "--range", range));
	const tokens = (part: AggregatedStats) =>
		part.totalInputTokens + part.totalOutputTokens + part.totalCacheReadTokens + part.totalCacheWriteTokens;
	const share = (name: string, part: AggregatedStats) => ({ name, cost: part.totalCost, tokens: tokens(part) });
	const top = <Part extends AggregatedStats>(parts: Part[], name: (part: Part) => string) =>
		[...parts]
			.sort((a, b) => b.totalCost - a.totalCost)
			.slice(0, TOP)
			.map(part => share(name(part), part));
	return {
		cost: stats.overall.totalCost,
		requests: stats.overall.totalRequests,
		tokens: tokens(stats.overall),
		cacheRate: stats.overall.cacheRate,
		models: top(stats.byModel, part => part.model),
		projects: top(stats.byFolder, part => path.basename(part.folder)),
		series: stats.timeSeries.map(({ timestamp, cost }) => ({ at: timestamp, cost })),
	};
}

export interface RecentWork {
	projects: { cwd: string; at: number }[];
	sessions: { sessionId: string; title: string; cwd: string; at: number }[];
}

/** Where a new session can start, and what can be resumed. */
export async function recentWork(): Promise<RecentWork> {
	const [projects, sessions] = await Promise.all([
		listRecentProjects(RECENT_LIMIT),
		listRecentSessions({ limit: RECENT_LIMIT }),
	]);
	return {
		projects: projects.map(({ cwd, latest }) => ({ cwd, at: latest.modified.getTime() })),
		sessions: sessions.map(info => ({
			sessionId: info.id,
			title: sessionDisplayName(info),
			cwd: info.cwd,
			at: info.modified.getTime(),
		})),
	};
}

/**
 * Start a terminal session in `cwd`, or resume `sessionId` there, and return its pid. It runs in tmux: it needs no
 * window, outlives this service, and can be opened on the PC. The user's login shell starts it, so its tools find the
 * same PATH as in a terminal.
 */
export async function startSession(cwd: string, sessionId?: string): Promise<number> {
	if (!path.isAbsolute(cwd) || !(await fs.stat(cwd).catch(() => undefined))?.isDirectory())
		throw new Error(`${cwd} is not a folder on this PC`);
	const tmux = $which("tmux");
	if (!tmux) throw new Error("Starting a session needs tmux on this PC");
	const shell = /\/(ba|z)?sh$/.test(Bun.env.SHELL ?? "") ? Bun.env.SHELL! : "/bin/sh";
	const session = [...resolveRestartCmd(), ...(sessionId ? ["--resume", sessionId] : [])];
	const start = [tmux, "-L", TMUX_SOCKET, "new-session", "-d", "-P", "-F", "#{pane_pid}", "-x", "140", "-y", "45"];
	const command = [...start, "-c", cwd, "--", shell, "-lic", 'exec "$@"', "omp", ...session];
	// Outside this service's own control group, or stopping the service would stop the sessions.
	const scope = $which("systemd-run");
	const output = await run(scope ? [scope, "--user", "--scope", "--quiet", "--collect", "--", ...command] : command);
	const pid = Number(output.trim());
	if (!Number.isInteger(pid) || pid <= 0) throw new Error("tmux did not start the session");
	return pid;
}

export interface SettingRow {
	id: string;
	type: string;
	label?: string;
	description?: string;
	tab?: string;
	group?: string;
	/** The values it can have, as the terminal names them. */
	choices?: { value: string; label: string; description?: string }[];
	/** It has another value than omp comes with. */
	changed?: boolean;
	/** What it puts at risk. */
	warning?: string;
	/** Absent for a credential, which only says whether it is set. */
	value?: unknown;
	credential?: { set: boolean };
}

/** Every setting, in the order of the terminal's own settings; those it does not show come last. */
export async function listSettings(): Promise<SettingRow[]> {
	const settings = await Settings.loadReadOnly();
	const place = ({ ui }: AnySetting): number => {
		if (!ui) return Number.MAX_SAFE_INTEGER;
		return SETTING_TABS.indexOf(ui.tab) * 100 + (ui.group ? TAB_GROUPS[ui.tab].indexOf(ui.group) + 1 : 0);
	};
	const sorted = all().toSorted((a, b) => place(a) - place(b));
	return sorted.map(setting => {
		const { label, description, tab, group, warning, options } = setting.ui ?? {};
		const value = setting.get(settings);
		return {
			id: setting.id,
			type: setting.type,
			label,
			description,
			tab,
			group,
			choices: Array.isArray(options)
				? options.map(({ value, label, description }) => ({ value: String(value), label, description }))
				: setting.enumValues?.map(value => ({ value, label: value })),
			changed: settings.rawValue(setting) !== undefined || undefined,
			warning,
			...(setting.isCredential ? { credential: { set: value !== undefined && value !== "" } } : { value }),
		};
	});
}

/** The themes the terminal uses; a phone starts with the same. */
export async function themeNames(): Promise<{ dark?: string; light?: string }> {
	const settings = await Settings.loadReadOnly();
	const read = (id: string) => {
		const name = lookup(id)?.get(settings);
		return typeof name === "string" ? name : undefined;
	};
	return { dark: read("theme.dark"), light: read("theme.light") };
}

/** Save a global setting, or with null remove it, as `omp config` does. Credentials are typed on the PC only. */
export async function changeSetting(id: string, value: unknown): Promise<void> {
	const setting = lookup(id);
	if (!setting) throw new Error(`Unknown setting: ${id}`);
	if (setting.isCredential) throw new Error("Credentials can be changed only on the PC");
	const settings = await Settings.loadIsolated();
	if (value === null) setting.unset(settings);
	else setting.set(settings, setting.parse(typeof value === "string" ? value : JSON.stringify(value)));
	await settings.flush();
}

/** Changes what keeps sessions from an account. Its saved sign-in stays. */
async function changeAccount(
	provider: string,
	credentialId: number,
	change: (auth: AuthStorage, providerKey: string) => void,
): Promise<void> {
	const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
	try {
		const stored = auth.credentials.list(provider).find(entry => entry.id === credentialId);
		if (!stored) throw new Error("This account is not stored any more");
		change(auth, `${provider}:${stored.credential.type}`);
	} finally {
		auth.close();
	}
}

/** Set an account aside, for good or until `until`; or let sessions use it again, for a family of models or for all. */
export function holdAccount(
	provider: string,
	credentialId: number,
	{ held, until, family }: { held: boolean; until?: number; family?: string },
): Promise<void> {
	return changeAccount(provider, credentialId, (auth, providerKey) => {
		const blockScope = family ? CREDENTIAL_FAMILY_HOLD_PREFIX + family : CREDENTIAL_HOLD_SCOPE;
		if (!held) auth.blocks.delete(credentialId, providerKey, blockScope);
		else
			auth.blocks.upsert({
				credentialId,
				providerKey,
				blockScope,
				blockedUntilMs: until ?? CREDENTIAL_HOLD_UNTIL_MS,
			});
	});
}

/** Let sessions use this account of the provider and set its others aside. */
export async function useOnly(provider: string, credentialId: number): Promise<void> {
	const auth = await discoverAuthStorage(undefined, { settings: await Settings.loadReadOnly() });
	const others = auth.credentials.list(provider).filter(({ id }) => id !== credentialId);
	auth.close();
	await holdAccount(provider, credentialId, { held: false });
	for (const { id } of others) await holdAccount(provider, id, { held: true });
}

/** Forget the rate limits OMP waits out for an account, such as after its limits were reset. Holds stay. */
export function unblockAccount(provider: string, credentialId: number): Promise<void> {
	return changeAccount(provider, credentialId, auth => auth.blocks.deleteAll(credentialId));
}
