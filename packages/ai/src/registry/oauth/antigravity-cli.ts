/**
 * `/login antigravity-cli` enables agy as a provider: on the sign-in agy keeps in its normal home, made by running
 * `agy` itself, or on one more account that agy's own login signs in to a home beside it. OMP reads no credential and
 * stores only a local marker key that names the account.
 */
import * as AIError from "../../error";
import { signInAgyAccount } from "../../providers/antigravity-cli/accounts";
import { agySignInHint, resolveAgyBinary } from "../../providers/antigravity-cli/binary";
import { AGY_PROVIDER, AGY_PROVIDER_MARKER } from "../../providers/antigravity-cli/credentials";
import type { OAuthController } from "./types";

export async function loginAntigravityCli(ctrl: OAuthController): Promise<string> {
	if (!ctrl.onPrompt) {
		throw new AIError.OAuthError("Antigravity CLI sign-in requires an interactive prompt", {
			kind: "validation",
			provider: AGY_PROVIDER,
		});
	}
	const binary = await resolveAgyBinary(ctrl.fetch);
	ctrl.signal?.throwIfAborted();
	const answer = await ctrl.onPrompt({
		message: `Press Enter to use the account agy itself is signed in to. If you have not signed in to agy yet: ${agySignInHint(binary)} Or type "add" to sign in one more Google account: OMP moves to the next account when one runs out of quota. Google may restrict accounts it sees used together to get past its limits.`,
		placeholder: "Enter, or add",
		allowEmpty: true,
	});
	ctrl.signal?.throwIfAborted();
	switch (answer.trim().toLowerCase()) {
		case "":
			return AGY_PROVIDER_MARKER;
		case "add":
			return signInAgyAccount(binary, ctrl);
		default:
			throw new AIError.OAuthError(`Unexpected answer "${answer.trim()}": press Enter, or type "add"`, {
				kind: "validation",
				provider: AGY_PROVIDER,
			});
	}
}
