import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentEvent } from "../src/agent";
import { claudeAgent } from "../src/agents/claude";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { inputId } from "../src/agents/claude-transcript";
import { WentBack } from "../src/history";
import { LINE_ENTRY, lastRead } from "../src/session/line";
import {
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

/** Each user message of a transcript's entries with the record beside it of its entry in the program's conversation. */
function inputsWithEntries(entries: readonly SessionEntry[]): { text: unknown; took: unknown }[] {
	return entries.flatMap((entry, at) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const next = entries[at + 1];
		const took = next?.type === "custom" && next.customType === LINE_ENTRY ? next.data : undefined;
		return [{ text: entry.message.content, took }];
	});
}

/** The one project folder of Claude's config folder `home`. */
async function projectOf(home: string): Promise<string> {
	const [project] = await fs.readdir(path.join(home, "projects"));
	if (!project) throw new Error("Claude kept no project");
	return project;
}

/** Runs Claude Code's stand-in on the config folder `home` until its turn for `text` ends. */
async function claudeTurn(dir: TempDir, home: string, conversation: string | undefined, text: string) {
	// Claude Code's own sign-in, as the stand-in keeps it.
	await Bun.write(path.join(home, "standin-account"), "ada@example.com");
	const ended = Promise.withResolvers<string | undefined>();
	const inputs: string[] = [];
	const agent = await claudeAgent(
		{
			cwd: dir.path(),
			home,
			onEvent: (event: AgentEvent) => {
				if (event.type === "turn_end") ended.resolve(event.cursor);
			},
		},
		await standinProgram(dir.path(), "claude"),
	);
	// Its calls run without asking: nobody answers here.
	const opened = await agent.open(conversation, YOLO);
	for (const input of opened.inputs ?? []) inputs.push(input.text);
	await agent.prompt({ id: crypto.randomUUID(), text });
	const cursor = await ended.promise;
	await agent.close();
	return { id: opened.id, inputs, cursor };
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

		// A thread of Codex's app server: its first message is a completed UserMessage item, after instructions long
		// enough to pass the start read to list it, and before the model's first answer.
		const served = crypto.randomUUID();
		const appRollout = path.join(
			codex,
			"sessions",
			"2026",
			"01",
			"03",
			`rollout-2026-01-03T00-00-00-${served}.jsonl`,
		);
		await fs.mkdir(path.dirname(appRollout), { recursive: true });
		const event = (payload: Record<string, unknown>) => JSON.stringify({ type: "event_msg", payload });
		await Bun.write(
			appRollout,
			`${[
				JSON.stringify({ type: "session_meta", payload: { id: served, cwd: "/work/api", source: "vscode" } }),
				JSON.stringify({
					type: "response_item",
					payload: {
						type: "message",
						role: "developer",
						content: [{ type: "input_text", text: "x".repeat(100_000) }],
					},
				}),
				event({
					type: "item_completed",
					item: { type: "UserMessage", content: [{ type: "text", text: "sums.py has a bug" }] },
				}),
				JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [] } }),
				event({ type: "user_message", message: "a later one" }),
			].join("\n")}\n`,
		);
		await fs.utimes(appRollout, new Date(9500), new Date(9500));
		expect((await codexSaved(codex).list(1)).map(saved => [saved.id, saved.title])).toEqual([
			[served, "sums.py has a bug"],
		]);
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

		// A file where a folder goes is passed over; a program whose list fails leaves the others' whole.
		await Bun.write(path.join(claudeRoot, "projects", ".DS_Store"), "x");
		await Bun.write(path.join(sessions, ".DS_Store"), "x");
		expect((await claudeSaved(claudeRoot).list(1)).map(saved => saved.id)).toEqual([typed]);
		expect((await piSaved(sessions).list(10)).length).toBe(2);
		const failing: SavedSource = {
			...piSaved(sessions),
			list: async () => {
				throw new Error("unreadable");
			},
		};
		const rest = await savedConversations({ limit: 10, sources: [failing, codexSaved(codex)], ours: none });
		expect(rest.length).toBeGreaterThan(0);
		expect(rest.every(saved => saved.agent === "codex")).toBe(true);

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

	it("reads a file again only once it changed: of a thousand newer scripted runs and seven a person began", async () => {
		await using dir = await TempDir.create("@saved-");
		const codex = dir.join("codex-home");
		const day = path.join(codex, "sessions", "2026", "01", "01");
		await fs.mkdir(day, { recursive: true });
		const rollout = async (id: string, source: string, first: string, at: number) => {
			const file = path.join(day, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
			await Bun.write(
				file,
				`${[
					JSON.stringify({ type: "session_meta", payload: { id, cwd: "/work/api", source } }),
					JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: first } }),
				].join("\n")}\n`,
			);
			await fs.utimes(file, new Date(at), new Date(at));
			return file;
		};
		const people = await Promise.all(
			Array.from({ length: 7 }, (_, index) =>
				rollout(crypto.randomUUID(), "cli", `Person ${index + 1}`, 1000 + index),
			),
		);
		for (let at = 0; at < 1000; at += 100) {
			await Promise.all(
				Array.from({ length: 100 }, (_, index) =>
					rollout(crypto.randomUUID(), "exec", "A scripted run", 10_000 + at + index),
				),
			);
		}
		const titles = async () => (await codexSaved(codex).list(40)).map(saved => saved.title);
		const listed = ["Person 7", "Person 6", "Person 5", "Person 4", "Person 3", "Person 2", "Person 1"];
		expect(await titles()).toEqual(listed);

		// What a file was found to be stands while its time and size stay: words of the same length, at the same time,
		// are not read again.
		const [, second] = people;
		if (!second) throw new Error("No second person's file");
		const id = path.basename(second, ".jsonl").slice(-36);
		await rollout(id, "cli", "Altered!", 1001);
		expect(await titles()).toEqual(listed);
		// A file that changed is read again; Codex's name of a thread is read with each listing.
		await rollout(id, "cli", "Changed words", 1001);
		await Bun.write(
			path.join(codex, "session_index.jsonl"),
			`${JSON.stringify({ id: path.basename(people[0] ?? "", ".jsonl").slice(-36), thread_name: "Named" })}\n`,
		);
		expect(await titles()).toEqual([...listed.slice(0, 5), "Changed words", "Named"]);
		// One gone is gone from the list.
		await fs.rm(second);
		expect(await titles()).toEqual([...listed.slice(0, 5), "Named"]);
	});

	it("makes a Claude conversation a session of ours with its whole turns as the session writes them, and reads on after them", async () => {
		await using dir = await TempDir.create("@saved-");
		const home = dir.join("claude-home");
		await fs.mkdir(home, { recursive: true });
		await Bun.write(dir.join("a.txt"), "one\n");
		const worked = await claudeTurn(dir, home, undefined, "work");
		const [row] = await claudeSaved(home).list(10);
		if (!row) throw new Error("No conversation listed");
		const root = dir.join("ours");
		const source = claudeSaved(home);
		// Where the live turn's end, the file's end and a reading of it all stand, they agree.
		expect(worked.cursor).toBeString();
		expect(await source.cursor(row.id, row.cwd)).toBe(worked.cursor);
		expect((await Array.fromAsync(source.history(row.id, row.cwd))).at(-1)?.cursor).toBe(worked.cursor);
		expect(await importConversation(row, { root, sources: [source] })).toBe(row.sessionId);

		const [name] = await Array.fromAsync(new Bun.Glob(`*/*_${row.sessionId}.jsonl`).scan(root));
		if (!name) throw new Error("No transcript");
		const file = path.join(root, name);
		const manager = await SessionManager.open(file, path.dirname(file));
		const entries = manager.getEntries();
		await manager.close();
		const kinds = entries.map(entry =>
			entry.type === "message" ? `${entry.message.role}` : entry.type === "custom" ? entry.customType : entry.type,
		);
		expect(kinds[0]).toBe("agent-session");
		const record = entries.find(entry => entry.type === "custom" && entry.customType === "agent-session");
		expect(record?.type === "custom" && record.data).toEqual({ agent: "claude", conversation: row.id });
		// The session reads on from where the import read to.
		expect(lastRead(entries, row.id)?.cursor).toBe(worked.cursor);
		// Each input with its record in Claude's conversation beside it, as the session keeps one typed there.
		expect(inputsWithEntries(entries)).toEqual([
			{ text: "work", took: { op: "took", entry: expect.any(String), position: 0, v: expect.any(Number) } },
		]);
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry] : []));
		// The user's message, its entry too, at the time Claude kept it.
		const kept = (await Bun.file(path.join(home, "projects", await projectOf(home), `${row.id}.jsonl`)).text())
			.split("\n")
			.flatMap(line => (line.includes('"content":"work"') ? [JSON.parse(line).timestamp] : []));
		expect(messages[0]).toMatchObject({ timestamp: kept[0], message: { role: "user", content: "work" } });
		expect(messages[0]?.message.timestamp).toBe(Date.parse(kept[0]));
		const calls = messages.flatMap(({ message }) =>
			message.role === "assistant"
				? message.content.flatMap(block => (block.type === "toolCall" ? [block.name] : []))
				: [],
		);
		expect(calls).toEqual(["bash", "edit"]);
		const edited = messages.find(({ message }) => message.role === "toolResult" && message.toolName === "edit");
		expect(edited?.message.role === "toolResult" && edited.message.details).toMatchObject({
			perFileResults: [{ path: "a.txt" }],
		});
		expect(await Array.fromAsync(new Bun.Glob("*/.import-*").scan({ cwd: root, onlyFiles: false }))).toEqual([]);

		// A transcript already there is left as it is: the session reads on itself.
		const went = await claudeTurn(dir, home, row.id, "go on");
		const before = await Bun.file(file).text();
		expect(await importConversation(row, { root, sources: [source] })).toBe(row.sessionId);
		expect(await Bun.file(file).text()).toBe(before);
		const since = await Array.fromAsync(source.history(row.id, row.cwd, worked.cursor));
		expect(since.flatMap(({ event }) => (event.type === "user_message" ? [event.text] : []))).toEqual(["go on"]);
		// An input read back names its record, the id it went with, and its place from the conversation's start.
		const typedRecords = (
			await Bun.file(path.join(home, "projects", await projectOf(home), `${row.id}.jsonl`)).text()
		)
			.trim()
			.split("\n")
			.map(line => JSON.parse(line))
			.filter(record => record.type === "user" && typeof record.message?.content === "string");
		const goOn = typedRecords.find(record => record.message.content === "go on");
		expect(since.find(({ event }) => event.type === "user_message")?.event).toMatchObject({
			entry: goOn?.uuid,
			id: inputId(goOn?.uuid),
			position: 1,
		});
		expect(since.at(-1)).toMatchObject({ event: { type: "turn_end" }, cursor: went.cursor });
		expect(await Array.fromAsync(source.history(row.id, row.cwd, went.cursor))).toEqual([]);
		await expect(Array.fromAsync(source.history(row.id, row.cwd, "gone"))).rejects.toBeInstanceOf(WentBack);

		// A turn still running comes without its end and without a cursor, and the file stands where its last whole turn
		// ended.
		const transcript = path.join(home, "projects", await projectOf(home), `${row.id}.jsonl`);
		const line = (fields: Record<string, unknown>) =>
			`${JSON.stringify({ sessionId: row.id, cwd: row.cwd, ...fields })}\n`;
		const typed = crypto.randomUUID();
		await fs.appendFile(
			transcript,
			line({ type: "user", uuid: typed, parentUuid: went.cursor, message: { role: "user", content: "half" } }),
		);
		const running = await Array.fromAsync(source.history(row.id, row.cwd, went.cursor));
		expect(running.map(({ event }) => event.type)).toEqual(["turn_start", "user_message"]);
		expect(running.some(told => told.cursor !== undefined)).toBe(false);
		expect(await source.cursor(row.id, row.cwd)).toBe(went.cursor);
		const answer = crypto.randomUUID();
		await fs.appendFile(
			transcript,
			line({
				type: "assistant",
				uuid: answer,
				parentUuid: typed,
				message: { role: "assistant", content: [{ type: "text", text: "Whole." }], stop_reason: "end_turn" },
			}),
		);
		const whole = await Array.fromAsync(source.history(row.id, row.cwd, went.cursor));
		expect(whole.map(({ event }) => event.type)).toEqual(["turn_start", "user_message", "text", "turn_end"]);
		expect(await source.cursor(row.id, row.cwd)).toBe(answer);

		// A reading cut in the middle leaves no transcript.
		const broken: SavedSource = {
			...source,
			async *history(id, cwd, after) {
				for await (const told of source.history(id, cwd, after)) {
					yield told;
					throw new Error("cut");
				}
			},
		};
		const other = dir.join("other");
		await expect(importConversation(row, { root: other, sources: [broken] })).rejects.toThrow("cut");
		expect(await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: other, onlyFiles: false }))).toEqual([
			path.basename(path.dirname(file)),
		]);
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
					content: [
						{ type: "text", text: "Edited" },
						{ type: "image", data: "aGk=", mimeType: "image/png" },
					],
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
		// A conversation with no file yet has nothing in it, with each program.
		const unwritten = crypto.randomUUID();
		for (const source of [piSaved(sessions), claudeSaved(dir.join("claude")), codexSaved(dir.join("codex"))]) {
			expect(await source.cursor(unwritten, "/work/app")).toBeUndefined();
			expect(await Array.fromAsync(source.history(unwritten, "/work/app"))).toEqual([]);
		}
		const root = dir.join("ours");
		await importConversation(row, { root, sources: [piSaved(sessions)] });
		const [file] = await Array.fromAsync(new Bun.Glob(`*/*_${id}.jsonl`).scan(root));
		if (!file) throw new Error("No transcript");
		const manager = await SessionManager.open(path.join(root, file), path.dirname(path.join(root, file)));
		const entries = manager.getEntries();
		await manager.close();
		expect(lastRead(entries, row.id)?.cursor).toBe("a2");
		expect(inputsWithEntries(entries).map(input => input.took)).toEqual([
			{ op: "took", entry: "u1", position: 0, v: expect.any(Number) },
		]);
		expect(
			(await Array.fromAsync(piSaved(sessions).history(id, "/work/app"))).find(
				({ event }) => event.type === "user_message",
			)?.event,
		).toMatchObject({ entry: "u1", position: 0 });
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		expect(entries.find(entry => entry.type === "message")?.timestamp).toBe(at(1));
		expect(messages[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: "fix a.txt" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
			],
			timestamp: Date.parse(at(1)),
		});
		const edit = messages.find(message => message.role === "toolResult");
		// Its picture too, as a block of the result after its words.
		expect(edit).toMatchObject({
			toolName: "edit",
			content: [
				{ type: "text", text: "Edited" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
			],
			details: { perFileResults: [{ path: "a.txt" }] },
		});
		expect(messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Done." }] });
	});
});
