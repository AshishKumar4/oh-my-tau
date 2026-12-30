import * as fs from "node:fs";
import type { AgentHubRemote } from "./view-model/overlays/agent-hub";
import { type AgentCostSnapshot, type AgentTreeSpend, aggregateCost } from "./view-model/overlays/agent-hub-projection";
import type { AgentTranscriptSource } from "./view-model/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "../task/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { RegistryProjection } from "../registry/registry-projection";
import { isSessionTreeRef, registerPersistedSubagents } from "../registry/persisted-agents";
import { type AiuTotals, sessionAiu } from "../session/aiu-billing";
import type { UsageStatistics } from "../session/session-entries";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import type { AgentHubProps } from "../ui/overlays/pickers/agent-hub";

/** Filesystem and parser used by local and host-backed transcript viewers. */
export const agentTranscriptSource: AgentTranscriptSource = {
	fs,
	parseEntries: text => {
		const entries = parseSessionEntries(text).filter(
			entry => entry.type === "message" || entry.type === "model_change",
		);
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
		}
		return entries;
	},
};

/** Host services the Agent Hub reads (registry, lifecycle, IRC, activity), plus the transcript source its viewer reads. */
export function createAgentHubRuntime(
	options: {
		registry?: AgentRegistryApi;
		lifecycle?: AgentLifecycleApi;
		irc?: IrcBusApi;
		activity?: AgentActivityIndex;
		remote?: AgentHubRemote;
		settings?: Settings;
		sessionFile?: string | null;
		/** Id of the session whose tree the hub lists; refs whose record names it are in scope. */
		sessionId?: string | null;
	} = {},
): Pick<
	AgentHubProps<AgentRef>,
	"registry" | "inSession" | "lifecycle" | "irc" | "activity" | "manageActivityLive" | "loadPersisted" | "getRoleInfo"
> & { transcript: AgentTranscriptSource } {
	const registry = options.registry ?? AgentRegistry.global();
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	const rootSessionId = options.sessionId ?? undefined;
	// Keyed by id and source transcript, not ref identity: reviving a killed copy
	// (`AgentRegistry.reopen`) swaps in a new ref on the same transcript.
	const copied = new Set<string>();
	const copyKey = (ref: { id: string; sessionFile: string | null }): string => `${ref.id}\0${ref.sessionFile}`;
	return {
		registry,
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session. A ref that
		// names this session as its root belongs wherever its transcript lives
		// (a security scan keeps its tree in the security store).
		inSession:
			rootSessionFile && !options.remote
				? ref =>
						(rootSessionId !== undefined && ref.history?.rootSessionId === rootSessionId) ||
						isSessionTreeRef(ref, rootSessionFile) ||
						copied.has(copyKey(ref))
				: undefined,
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote }),
		manageActivityLive: !options.activity,
		transcript: agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				onCopiedRef: ref => copied.add(copyKey(ref)),
			}),
		getRoleInfo: options.settings ? role => getRoleInfo(role, options.settings!) : undefined,
	};
}

/** What a subagent tree's spend is summed over, and how; see {@link sumSubagentTreeCost}. */
export interface SubagentTreeScope {
	observers?: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	/** Id of the main session whose tree is summed; undefined for a subagent's own tree. */
	rootSessionId?: string;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}

/**
 * What one ref adds to a tree's spend: a ref without a live session adds what its record and its last live read say,
 * which change only with the ref; one with a session, or one only an observer ties to the tree, is read each time.
 */
type TreeShare = { kind: "settled"; spend: AgentTreeSpend } | { kind: "live"; ref: AgentRef; whileObserved: boolean };

/**
 * Multi-session hosts (ACP, SDK) register each root as `kind: "main"` under its own id, not `MAIN_AGENT_ID`. A root
 * and its advisors are billed apart from the tree, and a root's transcript always belongs to itself. A `main` session
 * that names this tree's root (a security scan) is a member, not a root.
 */
function treeRootIds(refs: readonly AgentRef[], rootSessionId: string | undefined): Set<string> {
	const mainIds = new Set([MAIN_AGENT_ID]);
	for (const ref of refs) {
		if (ref.kind === "main" && (rootSessionId === undefined || ref.history?.rootSessionId !== rootSessionId)) {
			mainIds.add(ref.id);
		}
	}
	return mainIds;
}

/** What `ref` adds to the tree of `scope`, undefined when it is no member; see {@link sumSubagentTreeCost}. */
function treeShare(ref: AgentRef, scope: SubagentTreeScope, mainIds: ReadonlySet<string>): TreeShare | undefined {
	if (mainIds.has(ref.id)) return undefined;
	if (ref.kind === "advisor" && mainIds.has(ref.parentId ?? MAIN_AGENT_ID)) return undefined;
	const { rootSessionFile, rootSessionId } = scope;
	const refRootSessionId = ref.history?.rootSessionId;
	if (rootSessionId === undefined || refRootSessionId === undefined) {
		// A file-less ref belongs while this session's observer tracks it: that is read each time.
		if (!ref.sessionFile) return { kind: "live", ref, whileObserved: true };
		if (!rootSessionFile || !isSessionTreeRef(ref, rootSessionFile)) return undefined;
	} else if (refRootSessionId !== rootSessionId) {
		return undefined;
	}
	if (ref.session) return { kind: "live", ref, whileObserved: false };
	return {
		kind: "settled",
		spend: aggregateCost({ rows: [ref], observedById: observedOf([ref], scope), sessionCosts: scope.sessionCosts }),
	};
}

function observedOf(refs: readonly AgentRef[], scope: SubagentTreeScope): Map<string, ObservableSession> {
	const observed = new Map<string, ObservableSession>();
	for (const ref of refs) {
		const session = scope.observers?.getSession(ref.id);
		if (session) observed.set(ref.id, session);
	}
	return observed;
}

/** The spend of the live shares, read now: one that belongs only while observed counts while the observer tracks it. */
function liveSpend(shares: Iterable<Extract<TreeShare, { kind: "live" }>>, scope: SubagentTreeScope): AgentTreeSpend {
	const rows: AgentRef[] = [];
	const observedById = new Map<string, ObservableSession>();
	for (const { ref, whileObserved } of shares) {
		const observed = scope.observers?.getSession(ref.id);
		if (observed) observedById.set(ref.id, observed);
		if (observed || !whileObserved) rows.push(ref);
	}
	return aggregateCost({ rows, observedById, sessionCosts: scope.sessionCosts });
}

function addSpend(total: AgentTreeSpend, spend: AgentTreeSpend, sign: 1 | -1 = 1): void {
	total.cost += sign * spend.cost;
	total.aiu.nano += sign * spend.aiu.nano;
	total.aiu.unknownCalls += sign * spend.aiu.unknownCalls;
}

function noSpend(): AgentTreeSpend {
	return { cost: 0, aiu: { nano: 0, unknownCalls: 0 } };
}

/**
 * Agent Hub spend (dollars and AI credits) for the main session's subagent tree
 * (descendants included). Excludes the main session's own advisors, which the
 * status line bills separately. With `rootSessionId`, a ref whose record names
 * its main session (`history.rootSessionId`, written at spawn and restore)
 * counts when that is `rootSessionId`, with or without a transcript (a run with
 * no session keeps its subagents' transcripts outside any session tree). Any
 * other ref with a transcript counts only inside `rootSessionFile`'s artifacts
 * tree (the process-global registry keeps earlier sessions' agents); a
 * file-less one counts only while this session's observer tracks it, so
 * without `observers` only transcript-backed refs count.
 */
export function sumSubagentTreeCost(args: SubagentTreeScope & { refs: readonly AgentRef[] }): AgentTreeSpend {
	const mainIds = treeRootIds(args.refs, args.rootSessionId);
	const total = noSpend();
	const live: Extract<TreeShare, { kind: "live" }>[] = [];
	for (const ref of args.refs) {
		const share = treeShare(ref, args, mainIds);
		if (share?.kind === "settled") addSpend(total, share.spend);
		else if (share) live.push(share);
	}
	addSpend(total, liveSpend(live, args));
	return total;
}

/**
 * {@link sumSubagentTreeCost} kept as the registry reports changes: a long session's registry holds every agent it
 * ever had (thousands), and the status line reads the sum at every event. A ref is weighed again only when it
 * changes; the refs with a live session are read each time.
 */
export class SubagentTreeSpend {
	#projection: RegistryProjection<TreeShare> | undefined;
	#unsubscribeRoots: (() => void) | undefined;
	#scope: SubagentTreeScope | undefined;
	#mainIds: ReadonlySet<string> = new Set();
	#rootsChanged = true;
	#settled = noSpend();
	readonly #live = new Map<AgentRef, Extract<TreeShare, { kind: "live" }>>();

	/** The tree's spend in `registry` under `scope`. */
	read(registry: AgentRegistryApi, scope: SubagentTreeScope): AgentTreeSpend {
		let projection = this.#projection;
		if (projection?.registry !== registry) {
			this.dispose();
			projection = new RegistryProjection<TreeShare>(
				registry,
				ref => (this.#scope ? treeShare(ref, this.#scope, this.#mainIds) : undefined),
				(before, after) => this.#changed(before, after),
			);
			this.#projection = projection;
			// Another root's registration changes who is a root, for every ref.
			this.#unsubscribeRoots = registry.onChange(event => {
				if (event.ref.kind === "main") this.#rootsChanged = true;
			});
		}
		const previous = this.#scope;
		if (
			this.#rootsChanged ||
			previous === undefined ||
			previous.rootSessionFile !== scope.rootSessionFile ||
			previous.rootSessionId !== scope.rootSessionId ||
			previous.observers !== scope.observers ||
			previous.sessionCosts !== scope.sessionCosts
		) {
			this.#rootsChanged = false;
			this.#mainIds = treeRootIds(registry.list(), scope.rootSessionId);
			projection.reset();
		}
		this.#scope = scope;
		projection.refresh();
		const total = noSpend();
		addSpend(total, this.#settled);
		addSpend(total, liveSpend(this.#live.values(), scope));
		return total;
	}

	dispose(): void {
		this.#projection?.dispose();
		this.#projection = undefined;
		this.#unsubscribeRoots?.();
		this.#unsubscribeRoots = undefined;
		this.#rootsChanged = true;
		this.#settled = noSpend();
		this.#live.clear();
	}

	#changed(before: TreeShare | undefined, after: TreeShare | undefined): void {
		if (before?.kind === "settled") addSpend(this.#settled, before.spend, -1);
		else if (before) this.#live.delete(before.ref);
		if (after?.kind === "settled") addSpend(this.#settled, after.spend);
		else if (after) this.#live.set(after.ref, after);
	}
}

/**
 * A session's server-reported AI credits: its own recorded calls (`usage`, its usage index) plus
 * its subagent tree's (`tree`, from {@link sumSubagentTreeCost}). Undefined until a call reported
 * a charge or missed its frame.
 */
export function sessionTreeAiu(
	usage: Pick<UsageStatistics, "aiuNano" | "aiuUnknownCalls">,
	tree: AgentTreeSpend,
): AiuTotals | undefined {
	return sessionAiu({ nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls }, tree.aiu);
}
