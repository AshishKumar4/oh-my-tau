/**
 * `/login antigravity-cli` enables agy as a provider. agy keeps its own sign-in in its normal home,
 * made by running `agy` itself; OMP runs nothing to sign in, reads no credential, and stores only a
 * marker row (a hold on it keeps OMP from starting agy).
 */
import * as AIError from "../../error";
import { resolveAgyBinary } from "../../providers/antigravity-cli/binary";
import { agyProviderMarker } from "../../providers/antigravity-cli/credentials";
import type { OAuthController, OAuthCredentials } from "./types";

export async function loginAntigravityCli(ctrl: OAuthController): Promise<OAuthCredentials> {
	if (!ctrl.onPrompt) {
		throw new AIError.OAuthError("Antigravity CLI sign-in requires an interactive prompt", {
			kind: "validation",
			provider: "antigravity-cli",
		});
	}
	const binary = await resolveAgyBinary(ctrl.fetch);
	ctrl.signal?.throwIfAborted();
	await ctrl.onPrompt({
		message: `Antigravity CLI uses agy's own sign-in. If you have not signed in to agy yet, run \`${binary}\` in a terminal and sign in with Google there. Press Enter to enable Antigravity CLI in OMP.`,
		allowEmpty: true,
	});
	ctrl.signal?.throwIfAborted();
	return agyProviderMarker();
}
