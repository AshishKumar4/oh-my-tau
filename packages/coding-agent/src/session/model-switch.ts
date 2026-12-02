/**
 * A user-initiated change of a session's model goes through `AgentSession.switchModel`,
 * the one place that decides whether to compact with the current model first, runs that
 * pass, re-checks, and applies or keeps the model. Hosts only present it.
 */
import type { CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";

/**
 * Runs the compact-first pass for a switch onto `readerModel` with the current model and
 * reports its outcome, calling `beforeFlush` with it before queued prompts run so they
 * execute on the target. The TUI passes its loader-driven `/compact`; other hosts use the
 * session's own `compact()`.
 */
export type ModelSwitchCompactor = (
	readerModel: Model,
	beforeFlush: (outcome: CompactionOutcome) => Promise<void>,
) => Promise<CompactionOutcome>;

/** A user-initiated change of the session's model; see `AgentSession.switchModel`. */
export interface ModelSwitchRequest<T> {
	/** The model the session lands on. */
	model: Model;
	/** Applies the change: a session-only pick, a role assignment or role pick, a cycle step. */
	apply: () => Promise<T>;
	compact?: ModelSwitchCompactor;
}

/** A switch that kept the current model, and why. */
export interface KeptModelSwitch {
	switched: false;
	/**
	 * `cancelled`: the compact-first pass was cancelled. `compaction-failed`: the pass the
	 * target's window needed failed. `context-too-large`: it ran, and the target still
	 * cannot hold the context.
	 */
	reason: "cancelled" | "compaction-failed" | "context-too-large";
	/** The pass's error, when the host's compactor surfaces one. */
	error?: unknown;
}

export type ModelSwitchResult<T> =
	| {
			switched: true;
			value: T;
			/** A compact-first pass the target did not need failed; the switch went ahead. */
			compactionError?: unknown;
	  }
	| KeptModelSwitch;

/** Why a switch onto `model` kept the current model, for hosts that report it as text. */
export function keptModelSwitchMessage(model: Model, kept: KeptModelSwitch): string {
	const target = `${model.provider}/${model.id}`;
	const detail = kept.error instanceof Error ? `: ${kept.error.message}` : "";
	switch (kept.reason) {
		case "cancelled":
			return `Kept the current model: compaction before switching to ${target} was cancelled${detail}`;
		case "compaction-failed":
			return `Kept the current model: compaction before switching to ${target} failed${detail}`;
		case "context-too-large":
			return `Kept the current model: ${target} still cannot hold this context after compaction`;
	}
}

/** The applied value of a switch onto `model`; a kept model is an error, for hosts that answer requests. */
export function switchedValue<T>(model: Model, result: ModelSwitchResult<T>): T {
	if (!result.switched) throw new Error(keptModelSwitchMessage(model, result), { cause: result.error });
	return result.value;
}
