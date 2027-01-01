/** What a phone can do on this PC outside a session: start, resume and end sessions, settings, account holds. */
import * as path from "node:path";
import { knownAgent } from "@oh-my-pi/agents/known";
import { savedConversation, savedConversations } from "@oh-my-pi/agents/saved";
import type { AggregatedStats, DashboardStats } from "@oh-my-pi/omp-stats/shared-types";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import type { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { CREDENTIAL_HOLD_UNTIL_MS } from "@oh-my-pi/pi-ai/auth/blocks";
import {
	CREDENTIAL_FAMILY_HOLD_PREFIX,
	CREDENTIAL_HOLD_SCOPE,
	isManualCredentialHoldScope,
} from "@oh-my-pi/pi-ai/auth/types";
import { AGY_PROVIDER } from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import "../config/all-settings";
import { type AnySetting, all, lookup } from "../config/registry";
import { SETTING_TABS, TAB_GROUPS } from "../config/settings-defs";
import { Settings } from "../config/settings";
import { tmuxWorkspace } from "../home/tmux";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import {
	listRecentProjects,
	listRecentSessions,
	type ProjectSummary,
	type SessionInfo,
	sessionDisplayName,
} from "../session/session-listing";
import { usageReportIdentity } from "../slash-commands/helpers/active-oauth-account";
import { resolveCliEntryCmd, resolveRestartCmd } from "../subprocess/worker-client";
import { processTerminals } from "../utils/process-terminals";
import { agentOfSaved, agentSessions, agentsWithTranscripts, agentTranscripts } from "./agent-sessions";
import type { AgyAccounts } from "./agy";

const REPORT_TIMEOUT_MS = 60_000;
const RECENT_LIMIT = 40;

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
		const credentialId = report.metadata?.credentialId;
		return {
			identity,
			provider: report.provider as string,
			// A report read off a stored row's blocks names that row, a sign-in or not.
			credentialId: typeof credentialId === "number" ? credentialId : undefined,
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
					(row.credentialId !== undefined
						? row.credentialId === id
						: email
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
	/**
	 * Newest first. `uses`: its sessions, each counting half as much per week since; `sessionId` and `title`: its last
	 * conversation. Older services tell only `cwd` and `at`.
	 */
	projects: { cwd: string; at: number; uses: number; sessionId: string; title: string }[];
	/** `agent`: whose conversation it is; absent for Omoi Agent. */
	sessions: { sessionId: string; agent?: string; title: string; cwd: string; at: number }[];
}

/**
 * Where a new session can start, and what can be resumed, of every agent: sessions of Omoi, and conversations begun in
 * an agent's own program.
 */
export async function recentWork(): Promise<RecentWork> {
	const roots = [
		{ agent: undefined, sessionsRoot: getSessionsDir() },
		...(await agentsWithTranscripts()).map(agent => ({ agent, sessionsRoot: agentTranscripts(agent) })),
	];
	const begun = savedConversations({ limit: RECENT_LIMIT });
	const kept = await Promise.all(
		roots.map(async ({ agent, sessionsRoot }) => {
			const [projects, sessions] = await Promise.all([
				listRecentProjects(RECENT_LIMIT, { sessionsRoot }),
				listRecentSessions({ limit: RECENT_LIMIT, sessionsRoot }),
			]);
			return { projects, sessions: sessions.map(info => ({ agent, info })) };
		}),
	);
	// A folder is one, whichever agents work in it.
	const projects = new Map<string, Pick<ProjectSummary, "uses" | "latest">>();
	for (const { cwd, uses, latest } of kept.flatMap(({ projects }) => projects)) {
		const known = projects.get(cwd);
		const newest = known && known.latest.modified > latest.modified ? known.latest : latest;
		projects.set(cwd, { uses: uses + (known?.uses ?? 0), latest: newest });
	}
	const newestFirst = (a: SessionInfo, b: SessionInfo): number => b.modified.getTime() - a.modified.getTime();
	return {
		projects: [...projects]
			.sort(([, a], [, b]) => newestFirst(a.latest, b.latest))
			.slice(0, RECENT_LIMIT)
			.map(([cwd, { uses, latest }]) => ({
				cwd,
				at: latest.modified.getTime(),
				uses,
				sessionId: latest.id,
				title: sessionDisplayName(latest),
			})),
		sessions: [
			...kept.flatMap(({ sessions }) =>
				sessions.map(({ agent, info }) => ({
					sessionId: info.id,
					agent,
					title: sessionDisplayName(info),
					cwd: info.cwd,
					at: info.modified.getTime(),
				})),
			),
			...(await begun).map(({ sessionId, agent, title, cwd, modified }) => ({
				sessionId,
				agent,
				title: title ?? path.basename(cwd),
				cwd,
				at: modified,
			})),
		]
			.sort((a, b) => b.at - a.at)
			.slice(0, RECENT_LIMIT),
	};
}

/**
 * Start a session in `cwd`, of Omoi Agent or of `agent`, resume `sessionId` there, or go on with a copy of `fork`, a
 * conversation of another agent than Omoi Agent, each with the agent whose it is: its pid, and its window in tmux, where it needs no screen, outlives this service, and opens on the PC as Home opens any
 * terminal.
 */
export async function startSession(
	cwd: string,
	{ sessionId, agent, fork }: { sessionId?: string; agent?: string; fork?: string } = {},
): Promise<{ pid: number; window: string }> {
	// A conversation of another agent that is open goes on where it is: its program keeps it for one at a time.
	const open = sessionId && (await agentSessions()).find(session => session.sessionId === sessionId);
	if (open) return { pid: open.pid, window: (await windowOf(open.pid)) ?? "" };
	const saved = fork ?? sessionId;
	const other = saved ? ((await agentOfSaved(saved)) ?? (await savedConversation(saved))?.agent) : agent;
	// A session of Omoi Agent forks itself, where it runs.
	if (fork && !other) throw new Error("This conversation is not on this computer any more");
	if (other) {
		const program = await knownAgent(other).find();
		if (!program.found) throw new Error(program.message);
	}
	// Named, since a launcher called `omoi` opens Home when it is given nothing. Another agent runs from the program of
	// this service, whatever `omp` is beside it.
	const session = other ? [...resolveCliEntryCmd(), "agent-session", other] : [...resolveRestartCmd(), "launch"];
	const from = fork ? ["--fork", fork] : sessionId ? ["--resume", sessionId] : [];
	const { id, pid } = await tmuxWorkspace().start(cwd, [...session, ...from]);
	return { pid, window: id };
}

/** The tmux window process `pid` runs in; undefined for one outside tmux. */
async function windowOf(pid: number): Promise<string | undefined> {
	const [terminals, windows] = await Promise.all([processTerminals([pid]), tmuxWorkspace().windows()]);
	const tty = terminals.get(pid)?.tty;
	return windows.find(({ panes }) => panes.some(pane => pane.tty === tty))?.id;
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
