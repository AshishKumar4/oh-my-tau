/**
 * What a client shows of an agent's session around its transcript, in omp's own shapes: the status, the model picker's
 * rows, and the controls the apps offer.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { RpcModelPickerResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import type { RpcFollowStatus } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import type { AgentCapabilities, AgentKind, AgentModel, AgentSettings, TodoItem } from "../agent";

/** What the status is made of. */
export interface StatusFacts {
	readonly kind: AgentKind;
	readonly sessionId: string;
	readonly title: string | undefined;
	readonly cwd: string;
	readonly settings: AgentSettings;
	readonly models: readonly AgentModel[];
	readonly capabilities: AgentCapabilities | undefined;
	readonly working: boolean;
	readonly compacting: boolean;
	readonly contextTokens: number | undefined;
	readonly contextWindow: number | undefined;
	/** The labels of what waits, of each kind, in the order each goes. */
	readonly steering: readonly string[];
	readonly followUp: readonly string[];
	readonly todos: readonly TodoPhase[];
	/** Why the program does not run now; undefined while it does. */
	readonly problem: string | undefined;
}

export function sessionStatus(facts: StatusFacts): RpcFollowStatus {
	const { settings, contextTokens, contextWindow: window } = facts;
	const model = facts.models.find(candidate => candidate.id === settings.model);
	return {
		sessionId: facts.sessionId,
		title: facts.title,
		cwd: facts.cwd,
		model: settings.model
			? { provider: facts.kind, id: settings.model, name: model?.name ?? settings.model }
			: undefined,
		thinkingLevel: thinkingLevel(settings.effort),
		thinkingLevels: model?.efforts.flatMap(effort => thinkingLevel(effort) ?? []),
		working: facts.working,
		compacting: facts.compacting,
		contextWindow: window,
		contextPercent: window && contextTokens !== undefined ? Math.round((contextTokens / window) * 100) : undefined,
		steering: facts.steering.length > 0 ? [...facts.steering] : undefined,
		followUp: facts.followUp.length > 0 ? [...facts.followUp] : undefined,
		todos: facts.todos.length > 0 ? [...facts.todos] : undefined,
		can: controls(facts.capabilities),
		mode: { ...settings.mode },
		// Told undefined while the program runs, so that a client following it hears the reason gone.
		problem: facts.problem,
	};
}

/** What the apps offer beside prompting, from what the program can do. */
function controls(can: AgentCapabilities | undefined): string[] {
	if (!can) return [];
	const offered: [string, boolean][] = [
		["compact", can.compact],
		// Answered by the service, which starts a session on a copy (`{op:"start", fork}`), not by this one.
		["fork", can.fork],
		["mode", can.plan || can.approvals],
	];
	return offered.flatMap(([control, is]) => (is ? [control] : []));
}

/** The agent's models as the apps' picker lists them: its default first, the one in use marked. */
export function modelPicker(
	kind: AgentKind,
	models: readonly AgentModel[],
	settings: AgentSettings,
	query: string,
	limit: number,
): RpcModelPickerResult {
	const words = query.trim().toLowerCase();
	const matching = models.filter(
		model => !words || model.name.toLowerCase().includes(words) || model.id.toLowerCase().includes(words),
	);
	const ordered = [...matching.filter(model => model.isDefault), ...matching.filter(model => !model.isDefault)];
	const rows = ordered.slice(0, limit).map(model => {
		const thinking = model.efforts.flatMap(effort => thinkingLevel(effort) ?? []);
		const current = model.id === settings.model;
		const effort = thinkingLevel(current ? settings.effort : model.defaultEffort);
		return {
			provider: kind,
			id: model.id,
			name: model.name,
			...(thinking.length > 0 && { thinking, ...(effort && { thinkingLevel: effort }) }),
			...(current && { current: true }),
		};
	});
	return { rows, recent: 0, total: ordered.length };
}

const EFFORT_LEVELS: readonly ConfiguredThinkingLevel[] = [
	ThinkingLevel.Minimal,
	ThinkingLevel.Low,
	ThinkingLevel.Medium,
	ThinkingLevel.High,
	ThinkingLevel.XHigh,
	ThinkingLevel.Max,
];

/** An effort as omp's status names it; one omp has no name for is not shown there. */
function thinkingLevel(effort: string | undefined): ConfiguredThinkingLevel | undefined {
	return EFFORT_LEVELS.find(level => level === effort);
}

/** The agent's plan as omp's todo phases. */
export function todoPhases(todos: readonly TodoItem[]): TodoPhase[] {
	if (todos.length === 0) return [];
	return [{ name: "Plan", tasks: todos.map(todo => ({ content: todo.text, status: todo.status })) }];
}
