/**
 * A message an agent client took from the session while it ran, and settled only after the run ended, is delivered once:
 * nothing else holds it any more.
 */
import { describe, expect, it } from "bun:test";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Context, LiveSteerClaim } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistant, pinnedModel, useSnapcompactSessions } from "./helpers/t-agent-session-6";

const harness = useSnapcompactSessions();
const MODEL = {
	...pinnedModel("anthropic", "claude-opus-5-5", 1_000_000),
	provider: "antigravity-cli",
	api: "antigravity-acp",
} as const;

/** How often the peer's message stands in a request. */
function told(context: Context): number {
	return JSON.stringify(context.messages).split("LANE-A: done").length - 1;
}

/** A session whose first response takes a peer's message, ends, and settles it only when the test says so. */
async function leftBehind() {
	const requests: Context[] = [];
	const opened = Promise.withResolvers<void>();
	const claimed = Promise.withResolvers<LiveSteerClaim>();
	const mock = createMockModel({ handler: { content: ["done"] }, id: MODEL.id, provider: MODEL.provider });
	const session = harness.create(
		MODEL,
		{},
		{
			sessionManager: SessionManager.inMemory(),
			convertToLlm,
			streamFn: async (model, context, options) => {
				requests.push(context);
				if (requests.length > 1) return mock.stream(mock.model, context, options);
				opened.resolve();
				const stream = new AssistantMessageEventStream();
				void (async () => {
					const signal = new AbortController().signal;
					await options?.liveSteering?.wait(signal);
					const claim = await options?.liveSteering?.claim(signal);
					if (!claim) throw new Error("the peer's message was not offered");
					const message = assistant(model, "working");
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
					claimed.resolve(claim);
				})();
				return stream;
			},
		},
	);
	const running = session.prompt("go on");
	await opened.promise;
	await session.sendCustomMessage(
		{ customType: "note", content: "LANE-A: done", display: false, attribution: "agent" },
		{ deliverAs: "aside" },
	);
	const claim = await claimed.promise;
	await running;
	await session.waitForIdle();
	return { session, requests, claim };
}

describe("a message taken by a run that is over when it settles", () => {
	it.each(["accept", "reject"] as const)("reaches the next turn once after %s", async settle => {
		const { session, requests, claim } = await leftBehind();
		expect(requests).toHaveLength(1);
		claim[settle]();
		await Bun.sleep(20);
		await session.waitForIdle();
		await session.prompt("and now?");
		await session.waitForIdle();
		const last = requests.at(-1);
		expect(last && told(last)).toBe(1);
	});

	it("stays out of the transcript a /new started since", async () => {
		const { session, requests, claim } = await leftBehind();
		await session.newSession();
		claim.reject();
		await Bun.sleep(20);
		await session.prompt("something else");
		await session.waitForIdle();
		expect(requests.map(told)).toEqual([0, 0]);
	});
});
