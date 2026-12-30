/**
 * Antigravity CLI provider: one stateful ACP conversation spans multiple omp
 * stream calls. An MCP request parks at each tool boundary until the next
 * stream call supplies its result. agy runs on its own sign-in, or on one of
 * the accounts added beside it; inference always runs through the official CLI.
 */
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import * as AIError from "../error";
import type { Context, CursorToolResultHandler, Model, StreamFunction, StreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { agyAccountHome } from "./antigravity-cli/accounts";
import { agyGeminiDir } from "./antigravity-cli/binary";
import { AgyHost } from "./antigravity-cli/host";
import { StepWriter } from "./antigravity-cli/step-writer";

/** Per-request settings supported by the ACP transport. */
export interface AntigravityCliOptions extends StreamOptions {
	/** Selected model's native `thought_level`. */
	reasoning?: Effort;
	/** Receives the results of the tools agy runs itself, while their assistant message is still open. */
	onToolResult?: CursorToolResultHandler;
}

interface RetainedHost {
	host: AgyHost;
	idle?: NodeJS.Timeout;
	/** When the host first waited with an unresolved turn; bounded by MAX_PENDING_MS. */
	idleSince?: number;
}

const implicitSessions = new Map<string, RetainedHost>();
const IDLE_MS = 5 * 60_000;
// An abandoned tool boundary would otherwise renew retirement forever.
const MAX_PENDING_MS = 30 * 60_000;

/** Streams one assistant step while retaining agy's unfinished turn across tool results. */
export const streamAntigravityCli: StreamFunction<"antigravity-acp"> = (
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(model, stream);
	void runStep(model, context, options, writer).catch(async error => {
		writer.fail(
			await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				model: model.id,
				signal: options.signal,
			}),
		);
	});
	return stream;
};

async function runStep(
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityCliOptions,
	writer: StepWriter,
): Promise<void> {
	options.signal?.throwIfAborted();
	// The key is the local marker an `antigravity-cli` row holds: it names the agy account and is never sent.
	if (!options.apiKey) throw new Error("Antigravity CLI is not enabled. Run /login antigravity-cli.");
	const directory = agyGeminiDir();
	const { rotateApiKey } = options;
	const stepOptions = {
		accountHome: agyAccountHome(options.apiKey),
		nextAccountHome:
			rotateApiKey &&
			(async (error: Error) => {
				const marker = await rotateApiKey(error);
				return marker === undefined ? undefined : agyAccountHome(marker);
			}),
		cwd: options.cwd,
		reasoning: options.reasoning,
		signal: options.signal,
		onToolResult: options.onToolResult,
		liveSteering: options.liveSteering,
		elicit: options.elicit,
		continueConversation: options.continueConversation,
	};
	const sessions = options.providerSessionState;
	const sessionId = options.sessionId ?? "default";
	const key = `antigravity-acp:${sessionId}`;
	if (sessions) {
		const existing = sessions.get(key);
		const host =
			existing instanceof AgyHost ? existing : new AgyHost(directory, {}, { id: sessionId, key, states: sessions });
		if (host !== existing) sessions.set(key, host);
		await host.step(model, context, stepOptions, writer);
		return;
	}

	// SDK callers may omit a session-state map. A stable session id owns the
	// host; otherwise the native conversation recorded on the last assistant
	// step identifies the parked turn. This never requires a caller-visible key.
	const latest = [...(context.held ?? []), ...context.messages].findLast(message => message.role === "assistant");
	const payload = latest?.role === "assistant" ? latest.providerPayload : undefined;
	let implicitKey = options.sessionId ? key : undefined;
	if (!implicitKey && payload?.type === "antigravityCli") {
		for (const [candidate, entry] of implicitSessions) {
			if (entry.host.conversationId === payload.conversationId) {
				implicitKey = candidate;
				break;
			}
		}
	}
	implicitKey ??= `request:${crypto.randomUUID()}`;
	const retained = implicitSessions.get(implicitKey);
	const host = retained?.host ?? new AgyHost(directory);
	const entry = retained ?? { host };
	// The host refuses an overlapping step, which must not touch the running request's idle deadline.
	if (host.hasActiveStep) {
		await host.step(model, context, stepOptions, writer);
		return;
	}
	clearTimeout(retained?.idle);
	delete retained?.idleSince;
	// Register before publishing any terminal event: callers can immediately
	// start the next stream when toolUse resolves, before our finally runs.
	implicitSessions.set(implicitKey, entry);
	try {
		await host.step(model, context, stepOptions, writer);
	} finally {
		if (host.hasPendingTurn || options.sessionId) {
			retireWhenIdle(implicitKey, entry);
		} else {
			implicitSessions.delete(implicitKey);
			await host.dispose();
		}
	}
}

/**
 * Close and forget an implicit host once its idle deadline passes. A parked tool renews that deadline until
 * MAX_PENDING_MS, then the host is closed even if the tool is still unanswered. A stale timer does not retire a
 * replacement session.
 */
function retireWhenIdle(key: string, entry: RetainedHost): void {
	const idleSince = (entry.idleSince ??= Date.now());
	entry.idle = setTimeout(() => {
		if (implicitSessions.get(key) !== entry) return;
		if (entry.host.hasPendingTurn && Date.now() - idleSince < MAX_PENDING_MS) {
			retireWhenIdle(key, entry);
			return;
		}
		entry.host.close();
		implicitSessions.delete(key);
	}, IDLE_MS);
	entry.idle.unref();
}
