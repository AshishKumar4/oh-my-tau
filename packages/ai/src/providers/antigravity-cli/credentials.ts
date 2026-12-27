/**
 * agy owns its Google sign-ins. OMP stores no Antigravity credential: an `antigravity-cli` row is a local, non-secret
 * marker that names the agy account to run on. It never leaves this machine (the auth rule is `device-bound`) and
 * never refreshes.
 */

export const AGY_PROVIDER = "antigravity-cli";
/** Names agy's own sign-in, in its normal home: the account its user signs into by running `agy`. */
export const AGY_PROVIDER_MARKER = "agy";

const ACCOUNT_PREFIX = `${AGY_PROVIDER_MARKER}:`;
/** Also a safe folder name: no separator, and no leading dot. */
const ACCOUNT_EMAIL = /^[a-z0-9_+-][a-z0-9._+-]*@[a-z0-9.-]+$/;

/** The marker of an account OMP added beside agy's own sign-in. */
export function agyAccountMarker(email: string): string {
	const name = email.toLowerCase();
	if (!ACCOUNT_EMAIL.test(name)) throw new Error(`Unexpected Antigravity account name: ${email}`);
	return ACCOUNT_PREFIX + name;
}

/** The email of an added account; undefined for agy's own sign-in and for anything that is no such marker. */
export function agyAccountEmail(marker: string): string | undefined {
	if (!marker.startsWith(ACCOUNT_PREFIX)) return undefined;
	const email = marker.slice(ACCOUNT_PREFIX.length);
	return ACCOUNT_EMAIL.test(email) ? email : undefined;
}
