import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import { type Diagnostic, type LspClient, type ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { EquivalentUriMap, fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { DeferredDiagnosticsEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { type ptree, TempDir } from "@oh-my-pi/pi-utils";

const TEST_SERVER: ServerConfig = {
	command: "test-lsp",
	fileTypes: ["ts"],
	rootMarkers: [],
};

function createDiagnostic(message: string): Diagnostic {
	return {
		message,
		severity: 1,
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	};
}

function createClient(cwd: string, config: ServerConfig): LspClient {
	return {
		name: "test-lsp",
		cwd,
		config,
		proc: {} as ptree.ChildProcess<"pipe">,
		requestId: 0,
		diagnostics: new EquivalentUriMap(),
		publishedDiagnostics: new Map(),
		pulledDiagnostics: new Map(),
		diagnosticsVersion: 0,
		openFiles: new Map(),
		pendingRequests: new Map(),
		isReading: false,
		status: "ready",
		lastActivity: Date.now(),
		startedAt: Date.now(),
		writeQueue: Promise.resolve(),
		activeProgressTokens: new Map(),
		projectLoaded: Promise.resolve(),
		resolveProjectLoaded: () => {},
	};
}

function publishDiagnostics(client: LspClient, uri: string, diagnostics: Diagnostic[], version: number | null): void {
	client.diagnostics.set(uri, { diagnostics, version });
	client.diagnosticsVersion += 1;
}

/**
 * Deterministic virtual clock that drives the production diagnostics poll/settle
 * loop and the inline-vs-deferred race without any real wall-clock waiting.
 *
 * The writethrough's only time sources are `Bun.sleep` (100ms poll interval,
 * 500ms inline budget) and `Date.now()` (poll-loop deadline + settle window).
 * {@link installVirtualTime} routes both through this clock: each `Bun.sleep(ms)`
 * advances virtual time by `ms` (firing any publish callbacks that come due) and
 * resolves on the microtask queue, so the loop spins to completion instantly and
 * `Date.now()` math stays consistent with the same advancing time. Server
 * publishes are scheduled on the clock via {@link VirtualClock.in}, so the loop's
 * own advancing drives exactly when fresh/stale diagnostics become visible.
 */
class VirtualClock {
	now: number;
	private seq = 0;
	private events: Array<{ at: number; seq: number; fn: () => void }> = [];
	constructor(base: number) {
		this.now = base;
	}
	/** Schedule `fn` to fire `delay` ms from the current virtual time. */
	in(delay: number, fn: () => void): void {
		this.events.push({ at: this.now + delay, seq: this.seq++, fn });
	}
	/** Advance virtual time by `ms`, firing every due callback in scheduled order. */
	advance(ms: number): void {
		const target = this.now + ms;
		this.events.sort((a, b) => a.at - b.at || a.seq - b.seq);
		while (this.events.length > 0 && this.events[0]!.at <= target) {
			const ev = this.events.shift()!;
			this.now = Math.max(this.now, ev.at);
			ev.fn();
		}
		this.now = target;
	}
}

/**
 * Replace real time with `clock` for the duration of a test. Restored by
 * `vi.restoreAllMocks()` in afterEach, keeping the file full-suite-safe.
 */
function installVirtualTime(clock: VirtualClock): void {
	vi.spyOn(Date, "now").mockImplementation(() => clock.now);
	vi.spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
		clock.advance(ms);
		return Promise.resolve();
	}) as typeof Bun.sleep);
}

describe("LSP diagnostics freshness", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-lsp-freshness-");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	it("delivers a slow edit diagnostic until a subsequent mutation supersedes it", async () => {
		const filePath = path.join(tempDir.path(), "edit-tool.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, "export const value = 1;\n");
		const client = createClient(tempDir.path(), TEST_SERVER);
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			mockClient.openFiles.set(fileToUri(syncedFilePath), {
				version: 1,
				languageId: "typescript",
				lastUsedAt: Date.now(),
			});
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			clock.in(2000, () => publishDiagnostics(mockClient, uri, [createDiagnostic("late edit diagnostic")], null));
		});
		const queued = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const versions = new Map<string, number>();
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"lsp.formatOnWrite": false,
				"lsp.diagnosticsOnEdit": true,
				"lsp.diagnosticsDeduplicate": true,
			}),
			enableLsp: true,
			queueDeferredDiagnostics: entry => queued.resolve(entry),
			bumpFileMutationVersion: target => {
				const version = (versions.get(target) ?? 0) + 1;
				versions.set(target, version);
				return version;
			},
			getFileMutationVersion: target => versions.get(target) ?? 0,
		};
		const tool = new EditTool(session, "replace");
		const result = await tool.execute("edit-deferred", {
			path: filePath,
			old_string: "export const value = 1;",
			new_string: "export const value: number = 'x';",
		});
		expect(result.isError).not.toBe(true);
		const late = await queued.promise;
		expect(late.isStale()).toBe(false);
		expect(late.messages.some(message => message.includes("late edit diagnostic"))).toBe(true);
		expect(await Bun.file(filePath).text()).toBe("export const value: number = 'x';\n");
		await tool.execute("edit-again", {
			path: filePath,
			old_string: "export const value: number = 'x';",
			new_string: "export const value = 2;",
		});
		expect(late.isStale()).toBe(true);
	});
});
