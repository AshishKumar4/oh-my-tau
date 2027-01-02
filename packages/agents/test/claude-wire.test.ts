import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type ClaudeEvent, ClaudeClient, type ClaudeStartOptions } from "../src/wire/claude/client";
import type { ClaudePermissionRequest } from "../src/wire/claude/protocol";
import { standinLog, standinProgram } from "./standins/launch";

interface Run {
	client: ClaudeClient;
	events: ClaudeEvent[];
	asked: ClaudePermissionRequest[];
	log: string;
	/** Resolves with the events up to the next `result`. */
	turn(): Promise<ClaudeEvent[]>;
	/** Resolves once an event not seen by {@link turn} yet meets `test`. */
	until(test: (event: ClaudeEvent) => boolean): Promise<void>;
}

async function startStandin(
	dir: TempDir,
	options: Partial<ClaudeStartOptions> & { account?: string } = {},
): Promise<Run> {
	const configDir = dir.join("config");
	await Bun.write(path.join(configDir, ".keep"), "");
	if (options.account) await Bun.write(path.join(configDir, "standin-account"), options.account);
	const log = dir.join(`log-${crypto.randomUUID()}.jsonl`);
	const events: ClaudeEvent[] = [];
	const asked: ClaudePermissionRequest[] = [];
	let seen = 0;
	let waiter: (() => void) | undefined;
	const client = await ClaudeClient.start({
		binary: await standinProgram(dir.path(), "claude"),
		cwd: dir.path(),
		configDir,
		env: { ...Bun.env, STANDIN_LOG: log },
		onEvent: event => {
			events.push(event);
			waiter?.();
		},
		onPermission: async request => {
			asked.push(request);
			if (request.tool_name === "AskUserQuestion") {
				return { behavior: "allow", updatedInput: { ...request.input, answers: { "Which color?": "Blue" } } };
			}
			return request.tool_name === "Bash" ? { behavior: "allow" } : { behavior: "deny", message: "Not now." };
		},
		...options,
	});
	const find = async (test: (event: ClaudeEvent) => boolean): Promise<number> => {
		while (true) {
			const at = events.findIndex((event, index) => index >= seen && test(event));
			if (at >= 0) return at;
			const { promise, resolve } = Promise.withResolvers<void>();
			waiter = resolve;
			await promise;
		}
	};
	return {
		client,
		events,
		asked,
		log,
		async turn() {
			const end = await find(event => event.type === "result");
			const turn = events.slice(seen, end + 1);
			seen = end + 1;
			return turn;
		},
		async until(test) {
			await find(test);
		},
	};
}

function texts(events: ClaudeEvent[]): string {
	let text = "";
	for (const event of events) {
		if (event.type === "stream_event" && event.event.type === "content_block_delta")
			text += event.event.delta.text ?? "";
	}
	return text;
}

describe("Claude Code wire", () => {
	it("runs a whole turn: models at start, streamed text, a permission asked and answered, tool results, the result", async () => {
		await using dir = await TempDir.create("@claude-wire-");
		const run = await startStandin(dir, { account: "ada@example.com", model: "claude-standin-1" });
		expect(run.client.info.account?.email).toBe("ada@example.com");
		expect(run.client.info.models?.map(model => model.value)).toEqual(["default", "standin", "claude-standin-2"]);

		await run.client.send({ text: "work", uuid: "00000000-0000-4000-8000-000000000001" });
		const turn = await run.turn();
		const init = turn.find(event => event.type === "system" && event.subtype === "init");
		expect(init?.type === "system" && init.subtype === "init" && init.model).toBe("claude-standin-1");
		expect(texts(turn)).toBe("Working with claude-standin-1 at medium.Done.");
		expect(run.asked.map(request => request.tool_name)).toEqual(["Bash"]);
		const results = turn.flatMap(event =>
			event.type === "user" && Array.isArray(event.message.content) ? event.message.content : [],
		);
		expect(results).toHaveLength(3);
		const last = turn.at(-1);
		expect(last?.type === "result" && last.total_cost_usd).toBe(0.0125);

		// The next turn runs on the model and effort changed between turns.
		await run.client.setModel("claude-standin-2");
		await run.client.setEffort("high");
		await run.client.send({ text: "work" });
		expect(texts(await run.turn())).toStartWith("Working with claude-standin-2 at high.");

		await run.client.close();
		expect(run.events.at(-1)).toMatchObject({ type: "exit", code: 0 });
		const frames = await standinLog(run.log);
		expect(frames[0]).toMatchObject({ configDir: path.join(dir.path(), "config") });
		const sent = frames.filter(frame => frame.type === "user");
		expect(sent[0]).toMatchObject({ uuid: "00000000-0000-4000-8000-000000000001", message: { content: "work" } });
	});

	it("takes a message into the running turn, stops a turn, and answers Claude's question", async () => {
		await using dir = await TempDir.create("@claude-wire-");
		const run = await startStandin(dir, { account: "ada@example.com" });

		await run.client.send({ text: "wait" });
		await run.client.send({ text: "also this", priority: "next" });
		expect(texts(await run.turn())).toBe("Waiting.Heard: also this");

		await run.client.send({ text: "wait" });
		await run.until(event => event.type === "assistant");
		await run.client.interrupt();
		const stopped = (await run.turn()).at(-1);
		expect(stopped?.type === "result" && stopped.terminal_reason).toBe("aborted_streaming");

		await run.client.send({ text: "ask" });
		expect(texts(await run.turn())).toBe("You chose Blue.");
		expect(run.asked.at(-1)?.tool_name).toBe("AskUserQuestion");

		await run.client.send({
			text: "look",
			images: [{ data: Buffer.from("png").toString("base64"), mimeType: "image/png" }],
		});
		await run.turn();
		await run.client.close();
		const sent = (await standinLog(run.log)).filter(frame => frame.type === "user").at(-1);
		expect(sent).toMatchObject({
			message: {
				content: [
					{ type: "image", source: { media_type: "image/png" } },
					{ type: "text", text: "look" },
				],
			},
		});
	});

	it("starts on a saved conversation, a copy of it, or signed out", async () => {
		await using dir = await TempDir.create("@claude-wire-");
		const missing = startStandin(dir, { account: "ada@example.com", resume: "11111111-1111-4111-8111-111111111111" });
		await expect(missing).rejects.toThrow();
		const first = await startStandin(dir, {
			account: "ada@example.com",
			sessionId: "11111111-1111-4111-8111-111111111111",
		});
		await first.client.send({ text: "hello" });
		const reply = (await first.turn()).find(event => event.type === "assistant");
		const at = reply?.type === "assistant" ? reply.uuid : undefined;
		if (!at) throw new Error("The stand-in told no reply");
		await first.client.close();

		const resumed = await startStandin(dir, {
			account: "ada@example.com",
			resume: "11111111-1111-4111-8111-111111111111",
		});
		await resumed.client.send({ text: "hello" });
		const init = (await resumed.turn()).find(event => event.type === "system" && event.subtype === "init");
		expect(init?.type === "system" && init.subtype === "init" && init.session_id).toBe(
			"11111111-1111-4111-8111-111111111111",
		);
		await resumed.client.close();

		const forked = await startStandin(dir, {
			account: "ada@example.com",
			resume: "11111111-1111-4111-8111-111111111111",
			fork: true,
			sessionId: "22222222-2222-4222-8222-222222222222",
			resumeAt: at,
		});
		await forked.client.send({ text: "hello" });
		const forkInit = (await forked.turn()).find(event => event.type === "system" && event.subtype === "init");
		expect(forkInit?.type === "system" && forkInit.subtype === "init" && forkInit.session_id).toBe(
			"22222222-2222-4222-8222-222222222222",
		);
		await forked.client.close();
		const [started] = await standinLog(forked.log);
		expect(started?.args).toEqual(expect.arrayContaining(["--resume-session-at", at, "--fork-session"]));

		await using signedOut = await TempDir.create("@claude-wire-");
		const run = await startStandin(signedOut);
		expect(run.client.info.account?.email).toBeUndefined();
		await run.client.send({ text: "hello" });
		const turn = await run.turn();
		expect(turn.find(event => event.type === "assistant")).toMatchObject({ error: "authentication_failed" });
		expect(turn.at(-1)).toMatchObject({ type: "result", is_error: true });
		await run.client.close();
	});

	it("fails to start when the program cannot run, in Omoi's words and not in what it printed", async () => {
		await using dir = await TempDir.create("@claude-wire-");
		const broken = dir.join("claude");
		await Bun.write(broken, "#!/bin/sh\necho 'claude: cannot read settings' >&2\necho 'not json either'\nexit 3\n");
		await Bun.$`chmod 755 ${broken}`;
		const start = ClaudeClient.start({
			binary: broken,
			cwd: dir.path(),
			onEvent: () => {},
			onPermission: async () => ({ behavior: "deny", message: "no" }),
		});
		const error = await start.then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).not.toContain("cannot read settings");
		expect(String(error)).not.toContain("not json");
	});
});
