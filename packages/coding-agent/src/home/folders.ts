import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The folders on this computer that continue what was typed so far of a path, whole: those in it when it ends in a
 * slash, itself first, else those beside it that begin as it does. Hidden ones only once their dot is typed.
 */
export async function foldersAt(typed: string): Promise<string[]> {
	const full = path.resolve(typed.replace(/^~(?=\/|$)/, os.homedir()));
	const isWhole = typed.endsWith("/") || typed === "~";
	const parent = isWhole ? full : path.dirname(full);
	const start = isWhole ? "" : path.basename(full).toLowerCase();
	const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => undefined);
	if (!entries) return [];
	const named = entries.filter(
		({ name }) => name.toLowerCase().startsWith(start) && (start.startsWith(".") || !name.startsWith(".")),
	);
	const below = await Promise.all(
		named.map(async entry => ((await isFolder(parent, entry)) ? path.join(parent, entry.name) : undefined)),
	);
	return [...(isWhole ? [full] : []), ...below.filter(folder => folder !== undefined).sort()];
}

/** A folder, or a link to one. */
async function isFolder(parent: string, entry: Dirent): Promise<boolean> {
	if (!entry.isSymbolicLink()) return entry.isDirectory();
	const target = await fs.stat(path.join(parent, entry.name)).catch(() => undefined);
	return target?.isDirectory() === true;
}
