import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { openRpcSession, type RpcOpenSessionSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { selectRpcModel } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-commands";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";

/** AgentSession stand-in whose session transitions run against a real SessionManager. */
function sessionOver(manager: SessionManager): { session: RpcOpenSessionSession; transitions: string[] } {
	const transitions: string[] = [];
	const session: RpcOpenSessionSession = {
		get sessionFile() {
			return manager.getSessionFile();
		},
		get messages(): AgentMessage[] {
			return manager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		},
		model: undefined,
		// The session's model switch, which here never needs a compaction.
		async selectModel() {
			transitions.push("selectModel");
			return { switched: true };
		},
		async newSession(options) {
			transitions.push("new");
			await manager.newSession(options);
			return true;
		},
		async switchSession(sessionPath) {
			transitions.push("switch");
			await manager.setSessionFile(sessionPath);
			return true;
		},
		sessionManager: manager,
	};
	return { session, transitions };
}

describe("openRpcSession", () => {
	let root: string;
	let cwd: string;
	let threadDir: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-open-session-"));
		setAgentDir(path.join(root, "agent"));
		cwd = path.join(root, "project");
		threadDir = path.join(root, "threads", "thread-a");
		await fs.mkdir(cwd, { recursive: true });
	});

	afterEach(async () => {
		if (originalAgentDir) setAgentDir(originalAgentDir);
		else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		await fs.rm(root, { recursive: true, force: true });
	});

	// Contract: selecting a model over RPC runs the session's one switch, so a switch the session
	// keeps (its compact-first pass failed) fails the request and leaves the model alone.
	it("fails a model selection the session's switch keeps, without setting the model", async () => {
		const manager = SessionManager.create(cwd);
		const { session, transitions } = sessionOver(manager);
		session.selectModel = async () => ({ switched: false, reason: "compaction-failed", detail: "summarizer down" });
		const target = getBundledModel("anthropic", "claude-opus-4-5");
		try {
			await expect(
				openRpcSession(
					session,
					{ resume: null, alreadyOpen: false, fresh: { sessionDir: threadDir } },
					undefined,
					target,
				),
			).rejects.toThrow("summarizer down");
			await expect(selectRpcModel(session, target)).rejects.toThrow("summarizer down");
			expect(transitions).toEqual(["new"]);
		} finally {
			await manager.close();
		}
	});
});
