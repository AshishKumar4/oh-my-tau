/**
 * agy owns its Google sign-in, in its normal home (`~/.gemini/antigravity-cli`) and with its normal
 * login: the one its user signs into by running `agy`. OMP stores no Antigravity credential. An
 * `antigravity-cli` row only marks agy as a provider the user enabled; a hold on it keeps OMP from
 * starting agy. Nothing a row holds is read, so a token an earlier OMP stored there goes unused.
 */
import type { OAuthCredentials } from "../../registry/oauth/types";

const MARKER = "agy";
/** The marker never expires: agy renews its own sign-in. */
const MARKER_EXPIRES = 8.64e15;

/** The row `/login antigravity-cli` stores: one fixed identity, so signing in again updates it. */
export function agyProviderMarker(): OAuthCredentials {
	return { access: MARKER, refresh: MARKER, expires: MARKER_EXPIRES, accountId: MARKER };
}
