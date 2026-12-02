/**
 * The TUI's presentation of a user's model selection: routing to the session that owns it and
 * reporting what it kept. The policy (compact first, re-check, apply) stays in
 * `AgentSession.selectModel`.
 */
import {
	keptModelSwitchMessage,
	type ModelSelection,
	type ModelSelectionResult,
	selectedModel,
} from "../session/model-switch";
import type { InteractiveModeContext, ModelSelectionPresentation } from "./types";

/**
 * Applies `selection` through its owning session: the viewed session (a focused agent's through
 * its handle), or the main session for `main` (the model hub). The main session compacts first
 * with the mode's `/compact` (loader, Esc); `beforeCompact` runs only when that compaction starts.
 * Input queued during the pass is flushed only after the switch settles: a queued `/switch`
 * waits on this one's transaction, so flushing inside the pass would deadlock. `onResult`
 * presents the outcome before that flush, so a queued switch's report comes after this one's.
 */
export async function presentModelSelection(
	ctx: InteractiveModeContext,
	selection: ModelSelection,
	options?: ModelSelectionPresentation,
): Promise<ModelSelectionResult> {
	const model = selectedModel(selection);
	if (ctx.focusedAgentId && !options?.main) {
		// The focused agent's session decides and compacts itself; its handle forwards the selection.
		const result = await ctx.viewSession.selectModel(selection);
		if (!result.switched && result.reason !== "superseded") {
			ctx.showError(keptModelSwitchMessage(model, result));
		} else if (result.switched && result.compactionError) {
			ctx.showWarning(`Compaction before the switch failed (${result.compactionError}); switched anyway.`);
		}
		options?.onResult?.(result);
		return result;
	}
	let compacted = false;
	try {
		const result = await ctx.session.selectModel(selection, (readerModel, beforeRelease) => {
			compacted = true;
			options?.beforeCompact?.();
			// The target reads what this pass writes: no provider-native method it cannot replay.
			return ctx.handleCompactCommand(undefined, undefined, undefined, {
				readerModel,
				beforeRelease,
				flushQueue: false,
			});
		});
		// `/compact` already reported a cancelled or failed pass.
		if (!result.switched && result.reason === "context-too-large") {
			ctx.showError(keptModelSwitchMessage(model, result));
		}
		options?.onResult?.(result);
		return result;
	} finally {
		if (compacted) await ctx.flushCompactionQueue({ willRetry: false });
	}
}
