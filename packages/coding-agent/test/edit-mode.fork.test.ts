import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditMode, cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { type EditMode } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { type EditModeSessionLike, resolveEditMode } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";

const originalEditVariant = Bun.env.PI_EDIT_VARIANT;
const originalStrictEditMode = Bun.env.PI_STRICT_EDIT_MODE;

function restoreEnv(): void {
	if (originalEditVariant === undefined) {
		delete Bun.env.PI_EDIT_VARIANT;
	} else {
		Bun.env.PI_EDIT_VARIANT = originalEditVariant;
	}
	if (originalStrictEditMode === undefined) {
		delete Bun.env.PI_STRICT_EDIT_MODE;
	} else {
		Bun.env.PI_STRICT_EDIT_MODE = originalStrictEditMode;
	}
}

function createSession(args: {
	activeModel?: string;
	activeModelObject?: Model;
	/** Configured `edit.modelVariants` entry keyed by the whole active model selector. */
	modelVariant?: EditMode;
	settingsMode?: EditMode;
}): EditModeSessionLike {
	// Persisted (global-layer) values: a runtime override would outrank `PI_EDIT_VARIANT`.
	const settings = Settings.isolated();
	cfgEditMode.set(settings, args.settingsMode ?? "hashline");
	if (args.modelVariant && args.activeModel) {
		cfgEditModelVariants.set(settings, { [args.activeModel]: args.modelVariant });
	}
	return { getActiveModelString: () => args.activeModel, getActiveModel: () => args.activeModelObject, settings };
}

describe("resolveEditMode", () => {
	beforeEach(() => {
		delete Bun.env.PI_EDIT_VARIANT;
		delete Bun.env.PI_STRICT_EDIT_MODE;
	});

	afterEach(() => {
		restoreEnv();
	});

	test("defaults to apply_patch under the codex harness profile", () => {
		delete Bun.env.PI_EDIT_VARIANT;
		const codex = getBundledModel("openai-codex", "gpt-6-astra");

		expect(
			resolveEditMode(createSession({ activeModel: "openai-codex/gpt-6-astra", activeModelObject: codex })),
		).toBe("apply_patch");
		// An explicit user setting still wins over the profile default.
		expect(
			resolveEditMode(
				createSession({ activeModel: "openai-codex/gpt-6-astra", activeModelObject: codex, settingsMode: "patch" }),
			),
		).toBe("patch");
		// Unprofiled codex models keep the hashline default.
		expect(resolveEditMode(createSession({ activeModel: "openai-codex/gpt-5.1-codex" }))).toBe("hashline");
	});
});
