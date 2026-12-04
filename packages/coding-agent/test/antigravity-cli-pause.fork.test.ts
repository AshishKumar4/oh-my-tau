import { afterEach, describe, expect, test, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { isProviderDisabled, setDisabledProviders } from "@oh-my-pi/pi-ai/oauth";
import { createStrictCompletionProbe } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

afterEach(() => {
	vi.restoreAllMocks();
	setDisabledProviders([]);
});

// Contract: `disabledProviders` is the one pause for agy. It reaches the process-wide gate agy's
// host checks before it starts or prompts, and a credential health probe never launches agy.
describe("Antigravity CLI pause", () => {
	test("disabledProviders drives the process-wide pause", () => {
		const settings = Settings.isolated();
		const release = bindEffects(settings);
		try {
			expect(isProviderDisabled("antigravity-cli")).toBe(false);
			cfgDisabledProviders.set(settings, ["openrouter", "antigravity-cli"]);
			expect(isProviderDisabled("antigravity-cli")).toBe(true);
			cfgDisabledProviders.set(settings, ["openrouter"]);
			expect(isProviderDisabled("antigravity-cli")).toBe(false);
		} finally {
			release();
		}
	});

	test("the strict health probe never runs agy", async () => {
		// Answers instead of launching anything, so a probe that tried would only be seen calling it.
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "pong" }],
		} as Awaited<ReturnType<typeof ai.completeSimple>>);
		const result = await createStrictCompletionProbe()({
			provider: "antigravity-cli",
			credentialId: 81,
			credential: { type: "api_key", apiKey: "agy" },
			signal: new AbortController().signal,
		});
		expect(result.ok).toBeNull();
		expect(complete).not.toHaveBeenCalled();
	});
});
