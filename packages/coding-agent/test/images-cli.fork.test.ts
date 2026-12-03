import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import type {
	BlobBrokerDoctorResponse,
	BlobBrokerProbeResponse,
	BlobBrokerPurgeResponse,
	BlobBrokerStatus,
} from "@oh-my-pi/pi-coding-agent/blob-broker/protocol";
import { ProviderFileCache } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import {
	type ImagesCliDependencies,
	type ImagesCommandArgs,
	type ImagesResolvedConfig,
	runImagesCommand,
} from "@oh-my-pi/pi-coding-agent/cli/images-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { FetchImpl } from "@oh-my-pi/pi-utils";

interface CapturedRequest {
	readonly method: string;
	readonly pathname: string;
	readonly body: unknown;
}

type RouteHandler = (request: CapturedRequest) => unknown | Promise<unknown>;

let root: string;
let socketPath: string;
let server: Bun.Server<undefined> | undefined;
let requests: CapturedRequest[];
let routes: Map<string, RouteHandler>;
let stdout: string[];
let stderr: string[];
let stdoutSpy: { mockRestore(): void } | undefined;
let stderrSpy: { mockRestore(): void } | undefined;
const originalExitCode = process.exitCode;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-images-cli-"));
	socketPath = path.join(root, "images.sock");
	requests = [];
	routes = new Map();
	stdout = [];
	stderr = [];
	process.exitCode = 0;
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation(chunk => {
		stdout.push(String(chunk));
		return true;
	});
	stderrSpy = spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderr.push(String(chunk));
		return true;
	});
	server = Bun.serve({
		unix: socketPath,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			let body: unknown;
			if (request.method !== "GET") {
				const text = await request.text();
				body = text.length === 0 ? undefined : (JSON.parse(text) as unknown);
			}
			const captured = { method: request.method, pathname, body } satisfies CapturedRequest;
			requests.push(captured);
			const handler = routes.get(pathname);
			if (!handler) return Response.json({ error: "not found" }, { status: 404 });
			return Response.json(await handler(captured));
		},
	});
});

afterEach(async () => {
	server?.stop(true);
	server = undefined;
	stdoutSpy?.mockRestore();
	stdoutSpy = undefined;
	stderrSpy?.mockRestore();
	stderrSpy = undefined;
	process.exitCode = originalExitCode;
	await fs.rm(root, { recursive: true, force: true });
});

async function unixJson<T>(pathname: string, method: "GET" | "POST", body?: unknown): Promise<T | null> {
	try {
		const response = await fetch(`http://images.test${pathname}`, {
			method,
			unix: socketPath,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (!response.ok) return null;
		return (await response.json()) as T;
	} catch {
		return null;
	}
}

function resolvedConfig(): ImagesResolvedConfig {
	return {
		enabled: true,
		orderedBackends: ["direct"],
		configs: [
			{
				kind: "direct",
				options: {},
				credentials: {},
				publicBaseUrl: "https://public.example.test",
				bindHost: "127.0.0.1",
			},
		],
		providerFileCachePath: path.join(root, "provider-files.json"),
		savingsJournalPath: path.join(root, "savings.jsonl"),
	};
}

function dependencies(overrides: Partial<ImagesCliDependencies> = {}): Partial<ImagesCliDependencies> {
	return {
		loadSettings: async () => Settings.isolated(),
		resolveConfig: () => resolvedConfig(),
		queryStatus: () => unixJson<BlobBrokerStatus>("/status", "GET"),
		queryDoctor: (_projectDir, request) => unixJson<BlobBrokerDoctorResponse>("/doctor", "POST", request),
		queryProbe: (_projectDir, _config, options) => unixJson<BlobBrokerProbeResponse>("/probe", "POST", options),
		queryPurge: (_projectDir, request) => unixJson<BlobBrokerPurgeResponse>("/purge", "POST", request),
		...overrides,
	};
}

function args(action: ImagesCommandArgs["action"], flags: ImagesCommandArgs["flags"] = {}): ImagesCommandArgs {
	return { action, flags: { dir: root, ...flags } };
}

describe("images purge", () => {
	test("--apply deletes an Anthropic file with the workspace of the pooled key that uploaded it", async () => {
		const credential = "sk-ant-api03-PURGEpooledKey000000000";
		const cache = new ProviderFileCache(resolvedConfig().providerFileCachePath, { saveDebounceMs: 60_000 });
		cache.set("anthropic", credential, "b".repeat(64), {
			provider: "anthropic",
			id: "file_purge",
			mimeType: "image/png",
			bytes: 3,
			delete: { method: "DELETE", url: "https://api.anthropic.com/v1/files/file_purge" },
		});
		cache.save();
		routes.set("/purge", () => ({
			applied: true,
			purgedBlobs: 0,
			reclaimedBytes: 0,
			publications: [],
			remoteDeletes: [],
			attempted: 0,
			deleted: 0,
			errors: [],
		}));
		const deletions: Array<{ url: string; workspace: string | null }> = [];
		const providerFetch: FetchImpl = async (input, init) => {
			deletions.push({ url: String(input), workspace: new Headers(init?.headers).get("anthropic-workspace-id") });
			return new Response(null, { status: 204 });
		};

		const result = await runImagesCommand(
			args("purge", { apply: true, all: true, json: true }),
			dependencies({
				openAuthStorage: async () => {
					const storage = await AuthStorage.create(":memory:");
					await storage.credentials.addApiKey("anthropic", credential, { workspaceId: "wrkspc_01PURGEworkspace" });
					return storage;
				},
				fetch: providerFetch,
			}),
		);

		expect(result).toMatchObject({ providerFiles: { selected: 1, deleted: 1, skippedAuth: 0 } });
		expect(deletions).toEqual([
			{ url: "https://api.anthropic.com/v1/files/file_purge", workspace: "wrkspc_01PURGEworkspace" },
		]);
	});
});
