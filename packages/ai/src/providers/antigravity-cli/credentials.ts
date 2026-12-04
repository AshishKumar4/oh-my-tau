/**
 * agy owns its Google sign-in, in its normal home (`~/.gemini/antigravity-cli`) and with its normal
 * login: the one its user signs into by running `agy`. OMP stores no Antigravity credential. An
 * `antigravity-cli` row is a local, non-secret marker that the user enabled the provider; it never
 * leaves this machine (the auth rule is `device-bound`) and never refreshes.
 */

export const AGY_PROVIDER = "antigravity-cli";
/** The key every `antigravity-cli` row holds: a marker, not a secret. */
export const AGY_PROVIDER_MARKER = "agy";
