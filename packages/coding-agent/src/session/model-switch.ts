/**
 * A user's change of a session's model goes through `AgentSession.selectModel` on the session
 * that owns it (locally, or through a thread handle): the one place that decides whether to
 * compact with the current model first, runs that pass, re-checks, and applies or keeps the
 * model. Hosts only present it.
 */
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { ResolvedRoleModel } from "./agent-session-types";

/** What a user selected, applied by the owning session once its switch policy allows it. */
export type ModelSelection =
	/** A session-only model (`/switch`, the Alt+P picker); never persisted. */
	| { kind: "session"; model: Model; thinkingLevel?: ConfiguredThinkingLevel }
	/** A configured role's model (quick roles, Ctrl+P). */
	| { kind: "role"; entry: ResolvedRoleModel }
	/** A model change recorded under `role` (`/model`, the model hub, RPC and ACP setters). */
	| {
			kind: "model";
			model: Model;
			role?: string;
			selector?: string;
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
	  };

/** Why a switch kept the current model. */
export type KeptModelSwitchReason =
	/** The compact-first pass was cancelled. */
	| "cancelled"
	/** The pass the target's window needed failed. */
	| "compaction-failed"
	/** The pass ran, and the target still cannot hold the context. */
	| "context-too-large"
	/** A later selection replaced this one before it applied. */
	| "superseded";

/** A switch's outcome, plain data so a session in another thread can return it. */
export type ModelSelectionResult =
	| {
			switched: true;
			/** A compact-first pass the target did not need failed; the switch went ahead. */
			compactionError?: string;
	  }
	| {
			switched: false;
			reason: KeptModelSwitchReason;
			/** The pass's error, when one surfaced. */
			detail?: string;
			/** The pass was cancelled by the host's interrupt (RPC `abort`, ACP `session/cancel`, Esc). */
			interrupted?: boolean;
	  };

/** A switch that kept the current model. */
export type KeptModelSwitch = Extract<ModelSelectionResult, { switched: false }>;

/**
 * Runs the compact-first pass for a switch onto `readerModel` with the current model and
 * reports its outcome. The session passes `beforeRelease`, which applies the switch inside the
 * pass, before queued input drains or an interrupted turn resumes; the compactor hands it to
 * `compact()` (`CompactOptions.beforeRelease`). The TUI passes its loader-driven `/compact`.
 */
export type ModelSwitchCompactor = (
	readerModel: Model,
	beforeRelease: (outcome: CompactionOutcome) => Promise<void>,
) => Promise<CompactionOutcome>;

/** The model `selection` lands the session on. */
export function selectedModel(selection: ModelSelection): Model {
	return selection.kind === "role" ? selection.entry.model : selection.model;
}

/** Why a switch onto `model` kept the current model, for hosts that report it as text. */
export function keptModelSwitchMessage(model: Model, kept: KeptModelSwitch): string {
	const target = `${model.provider}/${model.id}`;
	const detail = kept.detail ? `: ${kept.detail}` : "";
	switch (kept.reason) {
		case "cancelled":
			return `Kept the current model: compaction before switching to ${target} was cancelled${detail}`;
		case "compaction-failed":
			return `Kept the current model: compaction before switching to ${target} failed${detail}`;
		case "context-too-large":
			return `Kept the current model: ${target} still cannot hold this context after compaction`;
		case "superseded":
			return `Kept the current model: a later model selection replaced the switch to ${target}`;
	}
}

/** Throws when a selection of `model` kept the current model, for hosts that answer requests. */
export function requireSwitched(model: Model, result: ModelSelectionResult): void {
	if (!result.switched) throw new Error(keptModelSwitchMessage(model, result));
}
