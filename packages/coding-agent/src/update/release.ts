/**
 * Which Omoi release this program is. The release workflow builds with `OMOI_RELEASE_VERSION` set to the tag's
 * version, and the compiler folds it in (scripts/compile-binary.ts); a build from source has none. Only a
 * release is ever updated, and only where the installer put it ({@link ../update/layout}).
 */
import { APP_NAME, VERSION } from "@oh-my-pi/pi-utils/dirs";

/** This release's version, e.g. `0.1.0`; undefined for a build from source. */
export const OMOI_RELEASE: string | undefined =
	process.env.PI_COMPILED === "true" ? process.env.OMOI_RELEASE_VERSION || undefined : undefined;

/** What `omoi --version` prints: Omoi's own version first, then the oh-my-pi version it carries. */
export function versionLine(): string {
	return `omoi ${OMOI_RELEASE ?? "from source"} (${APP_NAME}/${VERSION})`;
}
