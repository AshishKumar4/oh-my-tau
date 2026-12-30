/**
 * Which Omoi release this program is. The release workflow builds with `OMOI_RELEASE_VERSION` set to the tag's
 * version, and the compiler folds it in (scripts/compile-binary.ts); a build from source has none. Only a
 * release is ever updated, and only where the installer put it ({@link ../update/layout}).
 */
import { APP_NAME, VERSION } from "@oh-my-pi/pi-utils/dirs";

const compiled = process.env.PI_COMPILED === "true";

/** This release's version, e.g. `0.1.0`; undefined for a build from source. */
export const OMOI_RELEASE: string | undefined = compiled ? process.env.OMOI_RELEASE_VERSION || undefined : undefined;

/**
 * The public key (`ssh-ed25519 AAAA…`) an update's manifest must be signed with, as the installer carries it;
 * empty where none was built in.
 */
export const RELEASE_KEY: string = compiled ? (process.env.OMOI_RELEASE_KEY ?? "") : "";

/** What `omoi --version` prints: Omoi's own version first, then the oh-my-pi version it carries. */
export function versionLine(): string {
	return `omoi ${OMOI_RELEASE ?? "from source"} (${APP_NAME}/${VERSION})`;
}
