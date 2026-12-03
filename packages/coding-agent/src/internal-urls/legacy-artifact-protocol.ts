/**
 * Read-only `artifact://<id>` for transcripts written before tool output moved to
 * `local://<N>.log`. Older sessions name their spills `artifact://<id>`, stored as
 * `<id>.<tool>.log` in the session's artifacts directory; a resumed session's
 * history still points there. Not advertised: new output never uses it.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { AgentRegistry } from "../registry/agent-registry";
import { LocalProtocolHandler } from "./local-protocol";
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext, SchemeSpec } from "./types";

/** Text resources above this size are read through the filesystem pipeline, which pages them. */
const INLINE_TEXT_MAX_BYTES = 1024 * 1024;

/**
 * Artifact file names by directory. A long session's directory holds a hundred
 * thousand spills, and a transcript may name many in a row; a short reuse window
 * avoids reading the whole listing for each.
 */
const listings = new LRUCache<string, Promise<Map<string, string>>>({ max: 4, ttl: 5_000 });

async function artifactFiles(dir: string): Promise<Map<string, string>> {
	const byId = new Map<string, string>();
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return byId;
		throw error;
	}
	for (const name of names) {
		const id = /^(\d+)\./.exec(name)?.[1];
		if (id !== undefined && !byId.has(id)) byId.set(id, name);
	}
	return byId;
}

function listing(dir: string): Promise<Map<string, string>> {
	const cached = listings.get(dir);
	if (cached) return cached;
	const pending = artifactFiles(dir);
	listings.set(dir, pending);
	pending.catch(() => listings.delete(dir));
	return pending;
}

function artifactId(url: InternalUrl): string {
	const id = url.rawHost || url.hostname;
	if (!id || !/^\d+$/.test(id))
		throw new Error(`artifact:// takes a numeric id, as in artifact://12; got ${url.href}`);
	return id;
}

/** The session's artifacts directory: the local:// root's, else beside the main session file. */
function artifactsDir(context?: ResolveContext): string | undefined {
	const dir = LocalProtocolHandler.resolveOptions(context)?.getArtifactsDir?.();
	if (dir) return dir;
	const sessionFile = AgentRegistry.global()
		.list()
		.find(ref => ref.kind === "main")?.sessionFile;
	return sessionFile?.endsWith(".jsonl") ? sessionFile.slice(0, -".jsonl".length) : undefined;
}

async function artifactPath(url: InternalUrl, context?: ResolveContext): Promise<string> {
	const dir = artifactsDir(context);
	if (!dir) throw new Error("No session - artifact:// unavailable");
	const id = artifactId(url);
	const name = (await listing(dir)).get(id);
	if (!name) throw new Error(`Artifact ${id} not found`);
	return path.join(dir, name);
}

export class LegacyArtifactProtocolHandler implements ProtocolHandler {
	readonly scheme = "artifact";
	readonly spec: SchemeSpec = {
		backing: "file",
		selectors: "lines",
		immutable: true,
		unspilledPages: true,
		spills: true,
		linkable: true,
	};

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const filePath = await artifactPath(url, context);
		const size = (await fs.stat(filePath)).size;
		if (size > INLINE_TEXT_MAX_BYTES) {
			const content = `[artifact ${url.href} is ${size} bytes; read it with a line selector (${url.href}:1-2000) or at ${filePath}.]`;
			return { url: url.href, content, contentType: "text/plain", size: content.length, sourcePath: filePath };
		}
		const content = await Bun.file(filePath).text();
		return {
			url: url.href,
			content,
			contentType: "text/plain",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: filePath,
		};
	}

	async locate(url: InternalUrl, context?: ResolveContext): Promise<string | null> {
		try {
			return await artifactPath(url, context);
		} catch {
			return null;
		}
	}
}
