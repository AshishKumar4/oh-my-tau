import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentEvent } from "../src/agent";
import { claudeAgent } from "../src/agents/claude";
import {
	claudeSaved,
	codexSaved,
	conversationsOfOurs,
	piSaved,
	savedConversation,
	savedConversations,
} from "../src/saved";
import { standinProgram } from "./standins/launch";

const ASK = { mode: { approval: "ask" as const, plan: false } };

/** Runs Claude Code's stand-in on the config folder `home` until its turn for `text` ends. */
async function claudeTurn(dir: TempDir, home: string, conversation: string | undefined, text: string) {
	const ended = Promise.withResolvers<void>();
	const inputs: string[] = [];
	const agent = await claudeAgent(
		{
			cwd: dir.path(),
			home,
			onEvent: (event: AgentEvent) => {
				if (event.type === "turn_end") ended.resolve();
			},
		},
		await standinProgram(dir.path(), "claude"),
	);
	const opened = await agent.open(conversation, ASK);
	for (const input of opened.inputs ?? []) inputs.push(input.text);
	await agent.prompt({ id: crypto.randomUUID(), text });
	await ended.promise;
	await agent.close();
	return { id: opened.id, inputs };
}

describe("conversations the programs keep", () => {
	it("lists Claude Code's with its title and folder, and one resumes in Claude Code", async () => {
		await using dir = await TempDir.create("@saved-");
		const home = dir.join("claude-home");
		await fs.mkdir(home, { recursive: true });
		const first = await claudeTurn(dir, home, undefined, "look around");

		const listed = await claudeSaved(home).list(10);
		expect(listed).toEqual([
			{
				agent: "claude",
				id: first.id,
				sessionId: first.id,
				title: "A stand-in's work",
				cwd: dir.path(),
				created: expect.any(Number),
				modified: expect.any(Number),
			},
		]);
		const again = await claudeTurn(dir, home, listed[0]?.id, "go on");
		expect(again.inputs).toEqual(["look around"]);
		expect(await savedConversation(first.id, [claudeSaved(home)])).toMatchObject({ agent: "claude", id: first.id });
		expect(await savedConversation("../../elsewhere", [claudeSaved(home)])).toBeUndefined();
	});

	it("lists pi's by their name or first message, Codex's threads, and all of them newest first", async () => {
		await using dir = await TempDir.create("@saved-");
		const sessions = dir.join("pi-sessions");
		const folder = path.join(sessions, "--work-app--");
		await fs.mkdir(folder, { recursive: true });
		const header = (id: string, at: string) =>
			JSON.stringify({ type: "session", version: 3, id, timestamp: at, cwd: "/work/app" });
		const user = (text: string) =>
			JSON.stringify({
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "",
				message: { role: "user", content: text },
			});
		await Bun.write(
			path.join(folder, "2026-01-01T00-00-00-000Z_p1.jsonl"),
			[header("p1", "2026-01-01T00:00:00.000Z"), user("Fix the login\nand the tests"), ""].join("\n"),
		);
		await Bun.write(
			path.join(folder, "2026-01-02T00-00-00-000Z_p2.jsonl"),
			[
				header("p2", "2026-01-02T00:00:00.000Z"),
				user("hello"),
				JSON.stringify({ type: "session_info", id: "b1", parentId: "a1", timestamp: "", name: "Refactor auth" }),
				"",
			].join("\n"),
		);
		await fs.utimes(path.join(folder, "2026-01-01T00-00-00-000Z_p1.jsonl"), new Date(1000), new Date(1000));
		await fs.utimes(path.join(folder, "2026-01-02T00-00-00-000Z_p2.jsonl"), new Date(3000), new Date(3000));

		const codex = dir.join("codex-home");
		const thread = "019b0000-0000-7000-8000-000000000001";
		const rollout = path.join(codex, "sessions", "2026", "01", "01", `rollout-2026-01-01T00-00-00-${thread}.jsonl`);
		await fs.mkdir(path.dirname(rollout), { recursive: true });
		await Bun.write(
			rollout,
			`${JSON.stringify({ type: "session_meta", payload: { id: thread, cwd: "/work/api", timestamp: "2026-01-01T00:00:00.000Z" } })}\n`,
		);
		await fs.utimes(rollout, new Date(2000), new Date(2000));
		await Bun.write(
			path.join(codex, "session_index.jsonl"),
			`${JSON.stringify({ id: thread, thread_name: "Speed up the build", updated_at: new Date(2000).toISOString() })}\n`,
		);

		expect((await piSaved(sessions).list(10)).map(saved => [saved.id, saved.title, saved.cwd])).toEqual(
			expect.arrayContaining([
				["p1", "Fix the login", "/work/app"],
				["p2", "Refactor auth", "/work/app"],
			]),
		);
		const none = async () => new Set<string>();
		const all = await savedConversations({ limit: 10, sources: [piSaved(sessions), codexSaved(codex)], ours: none });
		expect(all.map(saved => [saved.agent, saved.id, saved.title, saved.cwd, saved.modified])).toEqual([
			["pi", "p2", "Refactor auth", "/work/app", 3000],
			["codex", thread, "Speed up the build", "/work/api", 2000],
			["pi", "p1", "Fix the login", "/work/app", 1000],
		]);
		expect(await piSaved(dir.join("nothing")).list(10)).toEqual([]);
		// The newest only, by the files' time.
		expect(
			(await savedConversations({ limit: 2, sources: [piSaved(sessions), codexSaved(codex)], ours: none })).map(
				saved => saved.id,
			),
		).toEqual(["p2", thread]);
		expect(await savedConversation(thread, [piSaved(sessions), codexSaved(codex)])).toMatchObject({
			agent: "codex",
			title: "Speed up the build",
		});

		// A session of ours that went on with p2, and one that imported p1: neither is offered again.
		const transcripts = dir.join("ours");
		await fs.mkdir(path.join(transcripts, "--work-app--"), { recursive: true });
		const ourHeader = (id: string) =>
			JSON.stringify({ type: "session", version: 3, id, timestamp: "", cwd: "/work/app" });
		const record = (conversation: string) =>
			JSON.stringify({
				type: "custom",
				id: "r1",
				parentId: null,
				timestamp: "",
				customType: "agent-session",
				data: { agent: "pi", conversation },
			});
		await Bun.write(path.join(transcripts, "--work-app--", "t_s1.jsonl"), `${ourHeader("s1")}\n${record("p2")}\n`);
		await Bun.write(path.join(transcripts, "--work-app--", "t_p1.jsonl"), `${ourHeader("p1")}\n`);
		const ours = await conversationsOfOurs("pi", transcripts);
		expect([...ours].sort()).toEqual(["p1", "p2", "s1"]);
		expect(
			(await savedConversations({ limit: 10, sources: [piSaved(sessions)], ours: async () => ours })).map(
				saved => saved.id,
			),
		).toEqual([]);
	});
});
