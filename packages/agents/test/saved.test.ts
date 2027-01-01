import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentEvent } from "../src/agent";
import { claudeAgent } from "../src/agents/claude";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	AGENT_IMPORT_ENTRY,
	claudeSaved,
	codexSaved,
	conversationsOfOurs,
	importConversation,
	piSaved,
	type SavedSource,
	savedConversation,
	savedConversations,
} from "../src/saved";
import { standinProgram } from "./standins/launch";

const YOLO = { mode: { approval: "yolo" as const, plan: false } };

/** Runs Claude Code's stand-in on the config folder `home` until its turn for `text` ends. */
async function claudeTurn(dir: TempDir, home: string, conversation: string | undefined, text: string) {
	// Claude Code's own sign-in, as the stand-in keeps it.
	await Bun.write(path.join(home, "standin-account"), "ada@example.com");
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
	// Its calls run without asking: nobody answers here.
	const opened = await agent.open(conversation, YOLO);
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

		// Only what a person began: Codex's exec, MCP and subagent threads and Claude's -p, SDK and nested runs are left
		// out, however new; the limit is filled with older ones.
		const ran = async (source: unknown, at: number) => {
			const id = crypto.randomUUID();
			const file = path.join(codex, "sessions", "2026", "01", "02", `rollout-2026-01-02T00-00-00-${id}.jsonl`);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await Bun.write(
				file,
				`${JSON.stringify({ type: "session_meta", payload: { id, cwd: "/work/api", source } })}\n`,
			);
			await fs.utimes(file, new Date(at), new Date(at));
		};
		await ran("exec", 9000);
		await ran("mcp", 9001);
		await ran({ subagent: "review" }, 9002);
		expect((await codexSaved(codex).list(1)).map(saved => saved.id)).toEqual([thread]);
		const claudeRoot = dir.join("claude");
		const project = path.join(claudeRoot, "projects", "-work-web");
		await fs.mkdir(project, { recursive: true });
		const claudeFile = async (fields: Record<string, unknown>, at: number) => {
			const id = crypto.randomUUID();
			const record = { type: "user", uuid: crypto.randomUUID(), parentUuid: null, cwd: "/work/web", ...fields };
			const file = path.join(project, `${id}.jsonl`);
			await Bun.write(file, `${JSON.stringify({ ...record, message: { role: "user", content: "hi" } })}\n`);
			await fs.utimes(file, new Date(at), new Date(at));
			return id;
		};
		const typed = await claudeFile({ entrypoint: "cli" }, 1000);
		await claudeFile({ entrypoint: "sdk-cli" }, 5000);
		await claudeFile({ entrypoint: "sdk-ts" }, 5001);
		await claudeFile({ entrypoint: "cli", sessionKind: "daemon" }, 5002);
		await claudeFile({ entrypoint: "cli", userType: "external", nestedSession: true }, 5003);
		expect((await claudeSaved(claudeRoot).list(1)).map(saved => saved.id)).toEqual([typed]);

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

	it("makes a Claude conversation a session of ours with its past turns as the session writes them, and adds what came after", async () => {
		await using dir = await TempDir.create("@saved-");
		const home = dir.join("claude-home");
		await fs.mkdir(home, { recursive: true });
		await Bun.write(dir.join("a.txt"), "one\n");
		await claudeTurn(dir, home, undefined, "work");
		const [row] = await claudeSaved(home).list(10);
		if (!row) throw new Error("No conversation listed");
		const root = dir.join("ours");
		const sources = [claudeSaved(home)];
		expect(await importConversation(row, { root, sources })).toBe(row.sessionId);

		const read = async () => {
			const [file] = await Array.fromAsync(new Bun.Glob(`*/*_${row.sessionId}.jsonl`).scan(root));
			if (!file) throw new Error("No transcript");
			const manager = await SessionManager.open(path.join(root, file), path.dirname(path.join(root, file)));
			const entries = manager.getEntries();
			await manager.close();
			return { file: path.join(root, file), entries };
		};
		const first = await read();
		const kinds = first.entries.map(entry =>
			entry.type === "message" ? `${entry.message.role}` : entry.type === "custom" ? entry.customType : entry.type,
		);
		expect(kinds[0]).toBe("agent-session");
		expect(kinds.at(-1)).toBe(AGENT_IMPORT_ENTRY);
		const record = first.entries.find(entry => entry.type === "custom" && entry.customType === "agent-session");
		expect(record?.type === "custom" && record.data).toEqual({ agent: "claude", conversation: row.id });
		const messages = first.entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		// The user's message at the time Claude kept it.
		expect(messages[0]).toMatchObject({ role: "user", content: "work" });
		const calls = messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "toolCall" ? [block.name] : []))
				: [],
		);
		expect(calls).toEqual(["bash", "edit"]);
		const edited = messages.find(message => message.role === "toolResult" && message.toolName === "edit");
		expect(edited?.role === "toolResult" && edited.details).toMatchObject({ perFileResults: [{ path: "a.txt" }] });
		expect(await Array.fromAsync(new Bun.Glob("*/.import-*").scan({ cwd: root, onlyFiles: false }))).toEqual([]);

		// What came after is added, nothing twice; asked with nothing new, the transcript stays as it is.
		await claudeTurn(dir, home, row.id, "go on");
		expect(await importConversation(row, { root, sources })).toBe(row.sessionId);
		const second = await read();
		const typed = second.entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
		);
		expect(typed).toEqual(["work", "go on"]);
		const before = await Bun.file(second.file).text();
		await importConversation(row, { root, sources });
		expect(await Bun.file(second.file).text()).toBe(before);

		// Where the conversation stands: a reading from there takes only what comes after; one from a record no longer on
		// its branch is refused.
		const source = sources[0]!;
		const standing = await source.cursor(row.id, row.cwd);
		const all = await Array.fromAsync(source.history(row.id, row.cwd));
		expect(standing).toBe(all.at(-1)?.cursor);
		expect(await Array.fromAsync(source.history(row.id, row.cwd, standing))).toEqual([]);
		await expect(Array.fromAsync(source.history(row.id, row.cwd, "gone"))).rejects.toThrow("went back");

		// A reading cut in the middle leaves the transcript as it was.
		await claudeTurn(dir, home, row.id, "more");
		const since = await Array.fromAsync(source.history(row.id, row.cwd, standing));
		expect(since.flatMap(({ event }) => (event.type === "user_message" ? [event.text] : []))).toEqual(["more"]);
		expect(since.at(-1)?.event.type).toBe("turn_end");
		const broken: SavedSource = {
			...sources[0]!,
			async *history(id, cwd, after) {
				for await (const told of sources[0]!.history(id, cwd, after)) {
					yield told;
					throw new Error("cut");
				}
			},
		};
		await expect(importConversation(row, { root, sources: [broken] })).rejects.toThrow("cut");
		expect(await Bun.file(second.file).text()).toBe(before);
		expect(await Array.fromAsync(new Bun.Glob("*/.import-*").scan({ cwd: root, onlyFiles: false }))).toEqual([]);
	});

	it("makes a pi conversation a session of ours: its pictures, its calls on omp's cards, its edits", async () => {
		await using dir = await TempDir.create("@saved-");
		const sessions = dir.join("pi-sessions");
		const folder = path.join(sessions, "--work-app--");
		await fs.mkdir(folder, { recursive: true });
		const id = crypto.randomUUID();
		const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
		const lines = [
			{ type: "session", version: 3, id, timestamp: at(0), cwd: "/work/app" },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: at(1),
				message: {
					role: "user",
					content: [
						{ type: "text", text: "fix a.txt" },
						{ type: "image", data: "aGk=", mimeType: "image/png" },
					],
				},
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: at(2),
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Editing." },
						{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "/work/app/a.txt" } },
					],
					stopReason: "toolUse",
				},
			},
			{
				type: "message",
				id: "r1",
				parentId: "a1",
				timestamp: at(3),
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "edit",
					content: [{ type: "text", text: "Edited" }],
					details: { patch: "--- a.txt\n+++ a.txt\n@@ -1 +1 @@\n-one\n+two\n" },
					isError: false,
				},
			},
			{
				type: "message",
				id: "a2",
				parentId: "r1",
				timestamp: at(4),
				message: { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" },
			},
		];
		await Bun.write(
			path.join(folder, `${at(0).replace(/[:.]/g, "-")}_${id}.jsonl`),
			`${lines.map(line => JSON.stringify(line)).join("\n")}\n`,
		);
		const [row] = await piSaved(sessions).list(10);
		if (!row) throw new Error("No conversation listed");
		expect(await piSaved(sessions).cursor(id, "/work/app")).toBe("a2");
		const root = dir.join("ours");
		await importConversation(row, { root, sources: [piSaved(sessions)] });
		const [file] = await Array.fromAsync(new Bun.Glob(`*/*_${id}.jsonl`).scan(root));
		if (!file) throw new Error("No transcript");
		const manager = await SessionManager.open(path.join(root, file), path.dirname(path.join(root, file)));
		const messages = manager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		await manager.close();
		expect(messages[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: "fix a.txt" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
			],
			timestamp: Date.parse(at(1)),
		});
		const edit = messages.find(message => message.role === "toolResult");
		expect(edit).toMatchObject({ toolName: "edit", details: { perFileResults: [{ path: "a.txt" }] } });
		expect(messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Done." }] });
	});
});
