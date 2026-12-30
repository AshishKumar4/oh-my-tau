import type { Model } from "@oh-my-pi/pi-ai";
import { register } from "./registry";
import type { Settings } from "./settings";

/** Restrict judge calls to the active session's provider. */
export const cfgNoJudge = register({ id: "models.noJudge", type: "boolean", default: false });

/** Restrict Spotlight calls to the active session's provider. */
export const cfgNoSpotlight = register({ id: "models.noSpotlight", type: "boolean", default: false });

/** Apply both auxiliary-model provider restrictions. */
export const cfgOffline = register({ id: "models.offline", type: "boolean", default: false });

/**
 * The models an auxiliary call (a smol helper of the session) may use: every available one, or with `models.offline`
 * only those of the active model's provider, none without an active model.
 */
export function auxiliaryModels(settings: Settings, available: Model[], activeProvider: string | undefined): Model[] {
	if (!cfgOffline.get(settings)) return available;
	return available.filter(candidate => candidate.provider === activeProvider);
}
