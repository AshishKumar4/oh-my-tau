/**
 * The manifest of an Omoi release, signed with the release key: its version, then every file's size, checksum and
 * address. The installer (scripts/install.sh) reads the same lines with awk.
 *
 *   omoi-release 1
 *   version 0.1.0
 *   file omoi-linux-x64.tar.gz <bytes> <sha256> <https url>
 *
 * Lines of another kind are left for later versions of this format to give meaning to.
 */

export const MANIFEST_FORMAT = "omoi-release 1";
/** The namespace of the manifest's signature (`ssh-keygen -Y sign -n omoi-release`). */
export const SIGNATURE_NAMESPACE = "omoi-release";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

export interface ReleaseFile {
	name: string;
	size: number;
	sha256: string;
	url: string;
}

export interface ReleaseManifest {
	version: string;
	files: ReadonlyMap<string, ReleaseFile>;
}

/** Whether `version` is a semantic version Omoi releases are numbered with. */
export function isReleaseVersion(version: string): boolean {
	return SEMVER.test(version);
}

/** The packed omoi for a platform and architecture, as the release workflow names it. */
export function omoiFileName(platform: NodeJS.Platform, arch: string): string {
	return `omoi-${platform}-${arch}.tar.gz`;
}

/** The packed app for a platform and architecture: the Mac app (Apple silicon) as a zip, the Linux app as a tar. */
export function appFileName(platform: NodeJS.Platform, arch: string): string {
	return platform === "darwin" ? "omoi-app-darwin.zip" : `omoi-app-linux-${arch}.tar.gz`;
}

/** Reads a manifest; throws, saying what is wrong, at anything it cannot trust the meaning of. */
export function parseManifest(text: string): ReleaseManifest {
	const lines = text.split("\n").filter(line => line.length > 0);
	if (lines[0] !== MANIFEST_FORMAT) throw new Error(`the manifest is not in the format ${MANIFEST_FORMAT}`);
	let version: string | undefined;
	const files = new Map<string, ReleaseFile>();
	for (const line of lines.slice(1)) {
		const [kind, ...fields] = line.split(" ");
		if (kind === "version") {
			if (fields.length !== 1 || !isReleaseVersion(fields[0]))
				throw new Error(`the manifest's ${line} is no version`);
			version = fields[0];
		} else if (kind === "file") {
			const [name, size, sha256, url] = fields;
			if (
				fields.length !== 4 ||
				!/^\d+$/.test(size) ||
				!/^[0-9a-f]{64}$/.test(sha256) ||
				!/^(https|file):\/\//.test(url)
			) {
				throw new Error(`the manifest's line "${line}" is not a file`);
			}
			files.set(name, { name, size: Number(size), sha256, url });
		}
	}
	if (!version) throw new Error("the manifest names no version");
	return { version, files };
}
