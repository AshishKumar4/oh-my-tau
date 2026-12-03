/**
 * A transcript's first-turn memory recall is part of its system prompt, so it
 * is history: a session resumed in a new process must send the same block, not
 * a fresh recall from a memory store that has changed since, or the prompt
 * bytes differ and every provider prompt-cache entry for the transcript misses.
 * What changed in the recalled memories since is reported once, as a note
 * delivered with the next prompted turn, instead of rewriting the block. A fresh
 * recall replaces the block only where the transcript asks a new question:
 * another memory store, a context reset, or a branch that edits the first prompt.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { MEMORY_RECALL_CHANGES_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { MemoryPromptPreparation } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const PROMPT = "Where is the deploy host?";
const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose({ consolidate: false });
	for (const dir of dirs.splice(0)) await dir.remove();
});

function tempDir(): TempDir {
	const dir = TempDir.createSync("@memory-recall-resume-");
	dirs.push(dir);
	return dir;
}

/** What a process's session runs on, for tests of automatic recall's relevance filter. */
interface ProcessOptions {
	/** The judge-role chain the relevance filter asks. */
	automaticRecallJudge?: Pick<ChainJudge, "withCandidate">;
	/** Resolves the judge role, which decides whether `auto` filters. */
	modelRegistry?: ModelRegistry;
	/** The session's model. */
	model?: Model;
}

/** One omp process: a session over `sessionManager` with its own Mnemopi state on the store in `storeDir`. */
function startProcess(
	storeDir: TempDir,
	sessionManager: SessionManager,
	overrides: Record<string, unknown> = {},
	{ automaticRecallJudge, modelRegistry, model }: ProcessOptions = {},
): MnemopiSessionState {
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": storeDir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		...overrides,
	});
	const session = {
		sessionId: sessionManager.getSessionId(),
		settings,
		sessionManager,
		model,
		modelRegistry: modelRegistry ?? {
			getApiKeyForProvider: async () => undefined,
			resolver: () => async () => undefined,
		},
		getXdevToolEntries: () => [],
		emitNotice: vi.fn(),
		getHindsightSessionState: () => undefined,
		subscribe: () => () => {},
		refreshBaseSystemPrompt: async () => {},
	};
	const state = new MnemopiSessionState({
		sessionId: session.sessionId,
		config: loadMnemopiConfig(settings, storeDir.path()),
		session: session as never,
		automaticRecallJudge,
	});
	setMnemopiSessionState(session as never, state);
	states.push(state);
	return state;
}

async function resume(
	storeDir: TempDir,
	sessionFile: string,
	sessionDir: TempDir,
	overrides: Record<string, unknown> = {},
): Promise<MnemopiSessionState> {
	return startProcess(storeDir, await SessionManager.open(sessionFile, sessionDir.join("sessions")), overrides);
}

/** Runs the first turn's recall; returns the block and the change note delivered with it. */
async function firstTurn(
	state: MnemopiSessionState,
): Promise<Pick<MemoryPromptPreparation, "notice"> & { block?: string }> {
	const preparation = await mnemopiBackend.beforeAgentStartPrompt?.(state.session, PROMPT);
	if (!preparation) throw new Error("no first-turn recall was prepared");
	expect(preparation.commit()).toBe(true);
	return { block: preparation.context, notice: preparation.notice };
}

function newSession(dir: TempDir): SessionManager {
	return SessionManager.create(dir.path(), dir.join("sessions"));
}

/** Persists a turn as the session does: the user message, the delivered note if any, then the reply. */
async function writeTranscript(
	sessionManager: SessionManager,
	notice?: MemoryPromptPreparation["notice"],
): Promise<string> {
	sessionManager.appendMessage({ role: "user", content: PROMPT, timestamp: Date.now() });
	if (notice) {
		sessionManager.appendCustomMessageEntry(
			MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
			notice.content,
			false,
			notice.details,
		);
	}
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "alpha-7" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await sessionManager.flush();
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("session was not persisted");
	return sessionFile;
}

function recallEntryCount(sessionManager: SessionManager): number {
	return sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "memory_recall")
		.length;
}

describe("Recall entries written before scopes", () => {
	const LEGACY_BLOCK = "- The deploy host is alpha-7.";

	/** A transcript whose first turn recorded its recall the way sessions did before scopes. */
	async function legacyTranscript(entry: { backend?: string; cwd?: string; block?: string } = {}) {
		const dir = tempDir();
		const sessionManager = newSession(dir);
		sessionManager.appendCustomEntry("memory_recall", {
			backend: entry.backend ?? "mnemopi",
			cwd: entry.cwd ?? sessionManager.getCwd(),
			block: entry.block ?? LEGACY_BLOCK,
		});
		const sessionFile = await writeTranscript(sessionManager);
		return { dir, sessionManager, sessionFile };
	}

	it("resends the recorded block unchanged after the store changed", async () => {
		const { dir, sessionFile } = await legacyTranscript();
		const resumed = await resume(dir, sessionFile, dir);
		resumed.rememberScoped("The deploy host moved to beta-9.");

		expect(await firstTurn(resumed)).toEqual({ block: LEGACY_BLOCK, notice: undefined });
		// Reused, not recalled again: no second entry.
		expect(recallEntryCount(resumed.session.sessionManager)).toBe(1);
	});

	it("cuts an over-budget block to the injection budget, the same bytes on every resume", async () => {
		// Those entries hold the whole recall; every send cut it to the budget beside the instructions.
		const longBlock = Array.from(
			{ length: 80 },
			(_, i) => `- Deploy note ${i}: host alpha-${i} serves region ${i}.`,
		).join("\n");
		const { dir, sessionFile } = await legacyTranscript({ block: longBlock });
		const budget = { "mnemopi.injectionTokenLimit": 300 };

		const first = await resume(dir, sessionFile, dir, budget);
		const { block } = await firstTurn(first);
		expect(block).toBe(first.budgetRecallBlock(longBlock));
		expect(block?.length).toBeLessThan(longBlock.length);
		expect(block).toContain("Deploy note 0");
		expect(block).not.toContain("Deploy note 79");

		const again = await resume(dir, sessionFile, dir, budget);
		expect((await firstTurn(again)).block).toBe(block);
	});

	it("recalls afresh for an entry from another cwd or backend", async () => {
		for (const entry of [{ cwd: "/elsewhere" }, { backend: "hindsight" }]) {
			const { dir, sessionFile } = await legacyTranscript(entry);
			const resumed = await resume(dir, sessionFile, dir);
			resumed.rememberScoped("The deploy host moved to beta-9.");
			const { block } = await firstTurn(resumed);
			expect(block).toContain("beta-9");
			expect(block).not.toContain("alpha-7");
		}
	});
});
