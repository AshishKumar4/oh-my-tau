/**
 * An agent's session from outside: a stand-in agent, the session process's own parts, and a client on its socket that
 * speaks as the hub and the apps do. Numbered messages go to the agent once, in order, and land in the transcript where
 * the agent took them, also across crashes of the program and of the session process.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { isRecord } from "@oh-my-pi/pi-utils";
import { customOf, drops, entryOf, run, stops, tells, useHomes } from "./harness";
import type { LimitMove } from "../src/accounts/accounts";
import type { AccountsInUse } from "../src/accounts/handover";
import { AGENT_ACCOUNT_ENTRY } from "../src/session/session";
import { StandInStore } from "./stand-in";

/** Accounts as the store serves them: each limit sets the account aside, and the next serves. */
class FakeAccounts implements AccountsInUse {
	readonly met: number[] = [];
	readonly secrets: readonly string[];
	serving: "same" | "other" | "none" = "same";
	#at = 1;
	readonly #count: number;

	constructor(count: number) {
		this.#count = count;
		this.secrets = [`token-${crypto.randomUUID()}`];
	}

	get current(): { id: number; label: string } {
		return { id: this.#at, label: `account-${this.#at}@example.test` };
	}

	get renewAt(): undefined {
		return undefined;
	}

	/** How many times the store fails before it answers. */
	failures = 0;

	async serves(): Promise<"same" | "other" | "none"> {
		if (this.failures > 0) {
			this.failures--;
			throw new Error("The store is busy");
		}
		return this.serving;
	}

	async reached(): Promise<LimitMove> {
		this.met.push(this.#at);
		if (this.#at >= this.#count) return { moved: false, until: Date.now() + 3_600_000 };
		this.#at++;
		return { moved: true };
	}

	renew(): void {}
}

/** The numbers of what waits, in the order a status frame tells them. */
function waitingOf(frame: Record<string, unknown>): string[] | undefined {
	const status = frame.type === "status" ? frame.status : undefined;
	if (!isRecord(status) || !Array.isArray(status.waiting)) return undefined;
	return status.waiting.flatMap(item =>
		isRecord(item) && typeof item.submission === "string" ? [item.submission] : [],
	);
}

useHomes();

setDefaultTimeout(20_000);

describe("an agent's session", () => {
	it("takes a numbered message once, tells it in order, and writes the turn as omp's steps", async () => {
		const running = await run();
		const { client } = running;
		const first = await client.call({ type: "prompt", message: "Fix the build", submission: "m1" });
		expect(first.answer.success).toBe(true);
		// The status that first holds it comes before the answer to its prompt.
		const told = client.indexOf(tells("m1"));
		expect(told).toBeGreaterThanOrEqual(0);
		expect(told).toBeLessThan(first.at);

		const agent = running.agent();
		await client.next(entryOf("m1"));
		agent.emit({ type: "thinking", delta: "The build fails in one place." });
		agent.emit({ type: "text", delta: "Running the tests." });
		agent.emit({ type: "tool_start", call: "c1", tool: "bash", args: { command: "bun test" } });
		agent.emit({ type: "tool_output", call: "c1", delta: "1 fail\n" });
		agent.emit({ type: "tool_end", call: "c1", output: "1 fail", isError: true, exitCode: 1 });
		agent.emit({ type: "tool_start", call: "c2", tool: "edit", args: { path: "src/a.ts" } });
		const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-broken\n+fixed";
		agent.emit({
			type: "tool_end",
			call: "c2",
			output: "Changed src/a.ts",
			isError: false,
			changes: [{ path: "src/a.ts", kind: "update", diff }],
		});
		agent.emit({ type: "text", delta: "Fixed." });
		agent.emit({ type: "usage", contextTokens: 50_000, contextWindow: 200_000 });
		// A resend of the same number while it runs: the same answer, and nothing more.
		const again = await client.call({ type: "prompt", message: "Fix the build", submission: "m1" });
		expect(again.answer.success).toBe(true);
		agent.end();
		await client.next(frame => frame.type === "live" && frame.phase === "end");

		// The entry comes before the status that drops its number.
		const entry = client.indexOf(entryOf("m1"));
		expect(entry).toBeGreaterThan(told);
		expect(client.indexOf(drops("m1"), told + 1)).toBeGreaterThan(entry);
		expect(agent.prompts.map(input => input.text)).toEqual(["Fix the build"]);
		expect(running.store.taken.map(input => input.id)).toEqual(["m1"]);
		expect(running.messages()).toEqual([
			{ role: "user", text: "Fix the build", submission: "m1" },
			{ role: "assistant", text: "Running the tests.", stopReason: "toolUse" },
			{ role: "toolResult", text: "1 fail" },
			{ role: "assistant", text: "", stopReason: "toolUse" },
			{ role: "toolResult", text: "Changed src/a.ts" },
			{ role: "assistant", text: "Fixed.", stopReason: "stop" },
		]);
		// The cards of omp's own tools: the command's exit, the file's diff.
		const results = running.session.sessionManager
			.getBranch()
			.flatMap(item =>
				item.type === "message" && item.message.role === "toolResult" ? [item.message.details] : [],
			);
		expect(results).toEqual([{ exitCode: 1 }, { perFileResults: [{ path: "src/a.ts", diff }] }]);
		const status = await client.call({ type: "get_status" });
		expect(status.answer.data).toMatchObject({ isStreaming: false, agent: "stand-in" });
		await running.state(state => state.agent === "stand-in" && state.status === "idle" && state.pid === process.pid);
	});

	it("steers a running turn where the agent can, and puts the words between the steps they came between", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Build it", submission: "m1" });
		const agent = running.agent();
		await client.next(entryOf("m1"));
		agent.emit({ type: "text", delta: "Starting." });
		await client.call({ type: "steer", message: "Use the fast path", submission: "m2" });
		await client.next(entryOf("m2"));
		agent.emit({ type: "text", delta: "Fast path it is." });
		agent.end();
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		expect(agent.steers.map(input => input.id)).toEqual(["m2"]);
		expect(running.messages()).toEqual([
			{ role: "user", text: "Build it", submission: "m1" },
			{ role: "assistant", text: "Starting.", stopReason: "stop" },
			{ role: "user", text: "Use the fast path", submission: "m2" },
			{ role: "assistant", text: "Fast path it is.", stopReason: "stop" },
		]);
	});

	it("keeps what waits in line where the agent cannot steer: it can be changed or taken back, and goes after the turn", async () => {
		const running = await run({ standIn: { capabilities: { steer: false } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "First", submission: "m1" });
		const agent = running.agent();
		await client.next(entryOf("m1"));
		await client.call({ type: "prompt", message: "Second", submission: "m2" });
		await client.call({ type: "follow_up", message: "Third", submission: "m3" });
		const waiting = await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && Array.isArray(frame.status.steering),
		);
		expect(waiting).toBeDefined();
		const edited = await client.call({ type: "edit_queued_message", submission: "m2", message: "Second, changed" });
		expect(edited.answer.data).toEqual({ edited: true });
		const removed = await client.call({ type: "remove_waiting_message", submission: "m3" });
		expect(removed.answer.data).toEqual({ removed: true });
		// Taken back: it leaves `taken` without an entry.
		await client.next(drops("m3"), client.indexOf(tells("m3")));
		agent.emit({ type: "text", delta: "One." });
		agent.end();
		await client.next(entryOf("m2"));
		expect(agent.prompts.map(input => input.text)).toEqual(["First", "Second, changed"]);
		// Once the agent has it, it is no longer in line.
		const late = await client.call({ type: "edit_queued_message", submission: "m2", message: "Too late" });
		expect(late.answer.data).toEqual({ edited: false });
		agent.end();
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		expect(running.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "First", submission: "m1" },
			{ role: "user", text: "Second, changed", submission: "m2" },
		]);
	});

	it("stops the turn on abort and sends what waits with the user's next message", async () => {
		const running = await run({ standIn: { capabilities: { steer: false } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "Long job", submission: "m1" });
		const agent = running.agent();
		await client.next(entryOf("m1"));
		agent.emit({ type: "text", delta: "Working" });
		agent.emit({ type: "tool_start", call: "c1", tool: "bash", args: { command: "sleep 100" } });
		await client.call({ type: "follow_up", message: "Then this", submission: "m2" });
		await client.call({ type: "abort" });
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		expect(agent.prompts).toHaveLength(1);
		await client.call({ type: "prompt", message: "Now this", submission: "m3" });
		await client.next(entryOf("m3"));
		expect(agent.prompts.map(input => input.id)).toEqual(["m1", "m3"]);
		agent.end();
		await client.next(entryOf("m2"));
		expect(agent.prompts.map(input => input.id)).toEqual(["m1", "m3", "m2"]);
		const messages = running.messages();
		expect(messages.slice(0, 3)).toEqual([
			{ role: "user", text: "Long job", submission: "m1" },
			{ role: "assistant", text: "Working", stopReason: "toolUse" },
			{ role: "toolResult", text: "(interrupted before it finished)" },
		]);
	});

	it("sends what waits in the order its status tells", async () => {
		const running = await run({ standIn: { capabilities: { steer: false } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "Long job", submission: "m1" });
		await client.next(entryOf("m1"));
		await client.call({ type: "follow_up", message: "After it", submission: "m2" });
		await client.call({ type: "steer", message: "Meanwhile", submission: "m3" });
		const told = await client.next(frame => waitingOf(frame)?.length === 2);
		running.agent().end();
		await client.next(entryOf("m3"));
		running.agent().end();
		await client.next(entryOf("m2"));
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m1", ...(waitingOf(told) ?? [])]);
	});

	it("is called by its first message until the agent names it, and by the user's name above all", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Fix the login page\nIt breaks on Safari", submission: "m1" });
		const first = await running.state(state => state.title !== undefined);
		expect(first.title).toBe("Fix the login page");
		running.agent().emit({ type: "title", title: "Safari login fix" });
		const named = await running.state(state => state.title === "Safari login fix");
		expect(named.title).toBe("Safari login fix");
		await client.call({ type: "set_session_name", name: "Mine" });
		running.agent().emit({ type: "title", title: "Another" });
		await running.state(state => state.title === "Mine");
		expect(running.session.sessionManager.getSessionName()).toBe("Mine");
	});

	it("writes a step when its call begins, with what the call runs on", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Test it", submission: "m1" });
		await client.next(entryOf("m1"));
		running.agent().emit({ type: "text", delta: "Running the tests" });
		running.agent().emit({ type: "tool_start", call: "c1", tool: "bash", args: { command: "bun test" } });
		const step = await client.next(
			frame =>
				frame.type === "entry" &&
				isRecord(frame.entry) &&
				isRecord(frame.entry.message) &&
				frame.entry.message.role === "assistant",
		);
		const message = isRecord(step.entry) && isRecord(step.entry.message) ? step.entry.message : {};
		expect(message.stopReason).toBe("toolUse");
		expect(
			Array.isArray(message.content) && message.content.find(block => isRecord(block) && block.type === "toolCall"),
		).toMatchObject({
			name: "bash",
			arguments: { command: "bun test" },
		});
		expect(running.messages().at(-1)).toMatchObject({ role: "assistant", text: "Running the tests" });
	});

	it("goes around four accounts' limits in one turn with its own word, and stops at the last", async () => {
		const accounts = new FakeAccounts(4);
		const running = await run({ accounts, standIn: { capabilities: { movesAccounts: true } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "Big job", submission: "m1" });
		await client.next(entryOf("m1"));
		for (let met = 1; met <= 4; met++) {
			const agent = running.agent();
			const from = client.frames.length;
			agent.emit({ type: "rate_limited", message: "Limit reached" });
			agent.end("limit", "Limit reached");
			if (met < 4) await client.next(customOf(AGENT_ACCOUNT_ENTRY), from);
		}
		await running.state(state => state.problem !== undefined);
		const prompts = running.agents.flatMap(agent => agent.prompts.map(input => input.text));
		expect(prompts.filter(text => text === "Big job")).toHaveLength(1);
		expect(prompts).toHaveLength(4);
		expect(accounts.met).toEqual([1, 2, 3, 4]);
		expect(running.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "Big job", submission: "m1" },
		]);
	});

	it("asks which account serves each turn: moves between turns, and begins none while none serves", async () => {
		const accounts = new FakeAccounts(2);
		const running = await run({ accounts });
		const { client } = running;
		await client.call({ type: "prompt", message: "First", submission: "m1" });
		await client.next(entryOf("m1"));
		running.agent().end();
		accounts.serving = "other";
		await client.call({ type: "prompt", message: "Second", submission: "m2" });
		await client.next(entryOf("m2"));
		expect(running.agents).toHaveLength(2);
		expect(running.agents[0]?.closed).toBe(true);
		running.agent().end();
		accounts.serving = "none";
		await client.call({ type: "prompt", message: "Third", submission: "m3" });
		await running.state(state => state.problem !== undefined);
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m2"]);
		accounts.serving = "same";
		await client.call({ type: "prompt", message: "Fourth", submission: "m4" });
		await client.next(entryOf("m3"));
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m2", "m3"]);
	});

	it("keeps no token it handed the program, whatever the program prints", async () => {
		const accounts = new FakeAccounts(1);
		const [secret] = accounts.secrets;
		const running = await run({ accounts });
		const { client } = running;
		await client.call({ type: "prompt", message: "Show it", submission: "m1" });
		await client.next(entryOf("m1"));
		const agent = running.agent();
		agent.emit({ type: "text", delta: `The token is ${secret}` });
		agent.emit({ type: "tool_start", call: "c1", tool: "bash", args: { command: `echo ${secret}` } });
		agent.emit({ type: "tool_output", call: "c1", delta: `${secret}\n` });
		agent.emit({ type: "tool_end", call: "c1", output: `${secret}\n`, isError: false });
		agent.emit({ type: "notice", level: "error", message: `failed with ${secret}` });
		agent.emit({ type: "title", title: `About ${secret}` });
		agent.end("failed", `refused ${secret}`);
		agent.emit({ type: "exit", error: `died holding ${secret}` });
		await running.state(state => state.problem !== undefined);
		const file = running.session.sessionManager.getSessionFile();
		if (!file) throw new Error("The session keeps no file");
		await running.session.sessionManager.flush();
		expect(await Bun.file(file).text()).not.toContain(String(secret));
		expect(JSON.stringify(running.states)).not.toContain(String(secret));
	});

	it("writes a subagent's work as its own transcript, which the apps read by its id", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Delegate it", submission: "m1" });
		await client.next(entryOf("m1"));
		const agent = running.agent();
		agent.emit({ type: "tool_start", call: "c1", tool: "task", args: { prompt: "Look at the tests" } });
		agent.emit({ type: "subagent_start", id: "helper-1", name: "helper", task: "Look at the tests", call: "c1" });
		agent.emit({ type: "text", delta: "Reading them", subagent: "helper-1" });
		agent.emit({ type: "tool_start", call: "h1", tool: "bash", args: { command: "bun test" }, subagent: "helper-1" });
		agent.emit({ type: "tool_end", call: "h1", output: "12 pass", isError: false, subagent: "helper-1" });
		agent.emit({ type: "text", delta: "All pass", subagent: "helper-1" });
		agent.emit({ type: "subagent_end", id: "helper-1", status: "done" });
		agent.emit({ type: "tool_end", call: "c1", output: "All pass", isError: false });
		agent.end();
		await client.next(frame => frame.type === "live" && frame.phase === "end");
		const answer = await client.call({ type: "get_subagent_messages", subagentId: "helper-1" });
		const data = isRecord(answer.answer.data) ? answer.answer.data : {};
		const roles = Array.isArray(data.messages) ? data.messages.filter(isRecord).map(message => message.role) : [];
		expect(roles).toEqual(["user", "assistant", "toolResult", "assistant"]);
		// Its work is not the session's own.
		expect(running.messages().map(message => message.text)).not.toContain("Reading them");
	});

	it("sends nothing of a message the user stopped while it was being prepared; it waits, held", async () => {
		const running = await run();
		const { client } = running;
		running.agent().mishaps.push("prepares");
		await client.call({ type: "prompt", message: "Not yet", submission: "m1" });
		await client.call({ type: "abort" });
		await client.next(frame => waitingOf(frame)?.includes("m1") === true);
		expect(running.agent().prompts).toHaveLength(0);
		expect(running.session.problem).toBeUndefined();
		await client.call({ type: "prompt", message: "Now", submission: "m2" });
		await client.next(entryOf("m1"));
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m1"]);
	});

	it("after a limit sends the turn's input itself, once, where the next account's conversation lacks it", async () => {
		const accounts = new FakeAccounts(3);
		const running = await run({ accounts, standIn: { capabilities: { movesAccounts: true } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "Big job", submission: "m1" });
		await client.next(entryOf("m1"));
		const first = running.agent();
		// The next account's home does not have the conversation: it opens a new one.
		running.store.conversations.clear();
		first.end("limit", "Limit reached");
		await client.next(customOf(AGENT_ACCOUNT_ENTRY));
		const second = running.agent();
		expect(second).not.toBe(first);
		expect(second.prompts.map(input => input.id)).toEqual(["m1"]);
		expect(running.messages().filter(message => message.role === "user")).toHaveLength(1);
	});

	it("after a limit asks the user whether the next account's conversation holds the input, where it cannot tell", async () => {
		const accounts = new FakeAccounts(2);
		const running = await run({ accounts, standIn: { tellsNoInputs: true, capabilities: { movesAccounts: true } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "Big job", submission: "m1" });
		await client.next(entryOf("m1"));
		const first = running.agent();
		first.end("limit", "Limit reached");
		const asked = await client.next(frame => frame.type === "extension_ui_request" && frame.method === "select");
		const [, arrived] = Array.isArray(asked.options) ? asked.options : [];
		client.send({ type: "extension_ui_response", id: asked.id, value: arrived });
		await client.next(customOf(AGENT_ACCOUNT_ENTRY));
		const second = running.agent();
		expect(second).not.toBe(first);
		// It arrived: the turn goes on with the session's own word, not the input again.
		expect(second.prompts.map(input => input.text)).not.toContain("Big job");
		expect(second.prompts).toHaveLength(1);
	});

	it("compacts only on an account that serves, and answers a compaction the program never ended", async () => {
		const accounts = new FakeAccounts(1);
		const running = await run({ accounts, standIn: { capabilities: { compact: true } } });
		const { client } = running;
		accounts.serving = "none";
		const refused = await client.call({ type: "compact" });
		expect(refused.answer.success).toBe(false);
		expect(running.agent().compactions).toBe(0);

		accounts.serving = "same";
		const from = client.frames.length;
		const asked = client.call({ type: "compact" });
		await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && frame.status.compacting === true,
			from,
		);
		// The program ends before it tells the compaction's end: whoever asked hears so.
		running.agent().exit();
		const ended = await asked;
		expect(ended.answer.success).toBe(false);
		expect(running.agent().compactions).toBe(1);
	});

	it("waits for a store that does not answer, telling why, and asks it again by itself", async () => {
		const accounts = new FakeAccounts(1);
		accounts.failures = 1;
		const running = await run({ accounts });
		const { client } = running;
		await client.call({ type: "prompt", message: "Go", submission: "m1" });
		await running.state(state => state.problem !== undefined);
		expect(running.agent().prompts).toHaveLength(0);
		await client.next(entryOf("m1"));
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m1"]);
	});

	it("puts a refused message back, tells why, and tries it again only with the user's next message", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Long job", submission: "m1" });
		await client.next(entryOf("m1"));
		running.agent().mishaps.push("refuses");
		await client.call({ type: "steer", message: "Refused once", submission: "m2" });
		await running.state(state => state.problem !== undefined);
		const waits = await client.next(frame => waitingOf(frame)?.includes("m2") === true);
		expect(waits).toBeDefined();
		expect(running.agent().steers).toHaveLength(0);
		await client.call({ type: "steer", message: "And this", submission: "m3" });
		await client.next(entryOf("m3"));
		expect(running.agent().steers.map(input => input.id)).toEqual(["m2", "m3"]);
	});

	it("sends nothing after the user stopped the agent while its program started", async () => {
		const opening = Promise.withResolvers<void>();
		const running = await run({ failures: ["Not yet"], standIn: { opens: opening.promise } });
		const { client } = running;
		await client.call({ type: "prompt", message: "First", submission: "m1" });
		await client.call({ type: "abort" });
		opening.resolve();
		await client.next(frame => frame.type === "status" && isRecord(frame.status) && isRecord(frame.status.model));
		expect(running.agent().prompts).toHaveLength(0);
		await client.call({ type: "prompt", message: "Second", submission: "m2" });
		await client.next(entryOf("m2"));
		expect(running.agent().prompts.map(input => input.id)).toEqual(["m1"]);
		expect(running.agent().steers.map(input => input.id)).toEqual(["m2"]);
	});

	it("writes a message the program took before it ended, and sends again one it never took", async () => {
		const running = await run();
		const { client } = running;
		running.agent().dropsNextTold = true;
		await client.call({ type: "prompt", message: "Taken, then gone", submission: "m1" });
		await client.next(frame => frame.type === "notice");
		// The next message starts the program again; the conversation tells that the first one arrived.
		await client.call({ type: "prompt", message: "Next", submission: "m2" });
		await client.next(entryOf("m2"));
		expect(running.agents).toHaveLength(2);
		const second = running.agent();
		second.end();
		second.diesBeforeTaking = true;
		await client.call({ type: "prompt", message: "Never taken", submission: "m3" });
		await client.next(entryOf("m3"));
		expect(running.store.taken.map(input => input.id)).toEqual(["m1", "m2", "m3"]);
		expect(running.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "Taken, then gone", submission: "m1" },
			{ role: "user", text: "Next", submission: "m2" },
			{ role: "user", text: "Never taken", submission: "m3" },
		]);
	});

	it("after its own restart, writes what the conversation took unnoted and takes no resend of it", async () => {
		const store = new StandInStore();
		const first = await run({ store });
		first.agent().dropsNextTold = true;
		await first.client.call({ type: "prompt", message: "Lost in the crash", submission: "m1" });
		await first.client.next(frame => frame.type === "notice");
		const file = first.session.sessionManager.getSessionFile();
		if (!file) throw new Error("The session keeps no file");
		await first.session.sessionManager.flush();
		for (const stop of stops.splice(0)) await stop();

		const second = await run({ store, file });
		// The app sends it again: the conversation has it, so it is written once and not sent.
		const again = await second.client.call({ type: "prompt", message: "Lost in the crash", submission: "m1" });
		expect(again.answer.success).toBe(true);
		expect(store.taken.map(input => input.id)).toEqual(["m1"]);
		expect(second.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "Lost in the crash", submission: "m1" },
		]);
		expect(second.agent().conversation).toBe(first.agent().conversation);
	});

	it("puts questions and permissions to the user, and allows without asking in yolo", async () => {
		const running = await run();
		const { client } = running;
		await client.call({ type: "prompt", message: "Go", submission: "m1" });
		const agent = running.agent();
		agent.emit({
			type: "question",
			request: "q1",
			questions: [
				{
					id: "db",
					question: "Which database?",
					options: [{ label: "Postgres" }, { label: "SQLite" }],
					multiple: false,
					other: true,
					secret: false,
				},
			],
		});
		const form = await client.next(frame => frame.type === "extension_ui_request" && frame.method === "form_fields");
		client.send({ type: "extension_ui_response", id: form.id, data: { db: "SQLite", "db.other": "" } });
		// The question is answered before the permission is asked: the answers come in that order.
		await agent.answered(1);
		agent.emit({ type: "permission", request: "p1", action: "command", title: "rm -rf build" });
		const select = await client.next(frame => frame.type === "extension_ui_request" && frame.method === "select");
		client.send({ type: "extension_ui_response", id: select.id, value: "Allow for this session" });
		await agent.answered(2);
		expect(agent.answers).toEqual([
			{ request: "q1", reply: { type: "answers", answers: { db: ["SQLite"] } } },
			{ request: "p1", reply: { type: "allow", always: true } },
		]);
		for (const stop of stops.splice(0)) await stop();

		const yolo = await run({ mode: { approval: "yolo", plan: false } });
		await yolo.client.call({ type: "prompt", message: "Go", submission: "m1" });
		yolo.agent().emit({ type: "permission", request: "p2", action: "edit", title: "src/a.ts" });
		expect(yolo.agent().answers).toEqual([{ request: "p2", reply: { type: "allow", always: false } }]);
	});

	it("ends a program that started but could not open the conversation, and tells why", async () => {
		const running = await run({ standIn: { refusesOpen: "It loads no conversation again" } });
		await running.state(state => state.problem !== undefined);
		expect(running.agents.length).toBeGreaterThan(0);
		expect(running.agents.every(agent => agent.closed)).toBe(true);
	});

	it("can only be read where its program cannot go on with the conversation it had", async () => {
		const store = new StandInStore();
		const standIn = { capabilities: { resume: false } };
		const first = await run({ store, standIn });
		await first.client.call({ type: "prompt", message: "Once", submission: "m1" });
		await first.client.next(entryOf("m1"));
		first.agent().end();
		const file = first.session.sessionManager.getSessionFile();
		if (!file) throw new Error("The session keeps no file");
		await first.session.sessionManager.flush();
		for (const stop of stops.splice(0)) await stop();

		const second = await run({ store, file, standIn });
		await second.state(state => state.problem !== undefined);
		const refused = await second.client.call({ type: "prompt", message: "Twice", submission: "m2" });
		expect(refused.answer.success).toBe(false);
		const status = await second.client.call({ type: "follow" });
		expect(
			isRecord(status.answer.data) && isRecord(status.answer.data.status) && status.answer.data.status.can,
		).toEqual([]);
		expect(second.agents.every(agent => agent.closed)).toBe(true);
		expect(second.messages().filter(message => message.role === "user")).toEqual([
			{ role: "user", text: "Once", submission: "m1" },
		]);
	});

	it("can only be read from the moment its program, which cannot go on with a conversation, ends", async () => {
		const running = await run({ standIn: { capabilities: { resume: false } } });
		const { client } = running;
		await client.call({ type: "prompt", message: "Once", submission: "m1" });
		await client.next(entryOf("m1"));
		running.agent().end();
		running.agent().exit();
		await running.state(state => state.problem !== undefined);
		const refused = await client.call({ type: "prompt", message: "Twice", submission: "m2" });
		expect(refused.answer.success).toBe(false);
		expect(running.agents).toHaveLength(1);
	});

	it("tells a message as waiting for the next turn, not on its way, while its program cannot start", async () => {
		const running = await run({ failures: ["It ended as it started", "It ended as it started"] });
		const { client } = running;
		const from = client.frames.length;
		await client.call({ type: "prompt", message: "Go", submission: "m1" });
		const status = await client.next(
			frame =>
				frame.type === "status" &&
				isRecord(frame.status) &&
				Array.isArray(frame.status.followUp) &&
				frame.status.followUp.length === 1,
			from,
		);
		expect(isRecord(status.status) && status.status.steering).toBeUndefined();
		await running.state(state => state.problem !== undefined);
		expect(running.agents).toHaveLength(0);
	});

	it("stays readable with the reason when its program cannot start, and starts it with the next message", async () => {
		const running = await run({ failures: ["Stand-in is not installed"] });
		const { client } = running;
		const followed = client.frames.find(frame => frame.type === "response" && frame.command === "follow");
		// A client that follows it reads why, as the list does.
		expect(isRecord(followed?.data) && followed.data.status).toMatchObject({
			can: [],
			mode: { approval: "ask", plan: false },
			problem: "Stand-in is not installed",
		});
		await running.state(state => state.problem === "Stand-in is not installed");
		const from = client.frames.length;
		await client.call({ type: "prompt", message: "Now start", submission: "m1" });
		await client.next(entryOf("m1"));
		// Its program runs: the reason is gone.
		await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && frame.status.problem === null,
			from,
		);
		await running.state(state => state.problem === undefined && state.status === "idle");
		expect(running.agents).toHaveLength(1);
		// What the program can do now, as the apps offer it.
		const status = await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && Array.isArray(frame.status.can),
		);
		expect(isRecord(status.status) && status.status.can).toEqual(["mode"]);
	});

	it("offers the agent's models, efforts, commands and controls, and names the session", async () => {
		const running = await run();
		const { client } = running;
		const picker = await client.call({ type: "get_model_picker" });
		expect(picker.answer.data).toEqual({
			rows: [
				{
					provider: "stand-in",
					id: "fast",
					name: "Fast",
					thinking: ["low", "high"],
					thinkingLevel: "low",
					current: true,
				},
				{ provider: "stand-in", id: "deep", name: "Deep", thinking: ["medium", "xhigh"], thinkingLevel: "medium" },
			],
			recent: 0,
			total: 2,
		});
		const commands = await client.call({ type: "get_available_commands" });
		expect(commands.answer.data).toEqual({
			commands: [{ name: "review", description: "Review the changes", source: "custom" }],
		});
		const mode = await client.call({ type: "set_agent_mode", plan: true });
		expect(mode.answer.data).toEqual({ approval: "ask", plan: true });
		expect(running.agent().configured.at(-1)?.mode).toEqual({ approval: "ask", plan: true });
		const set = await client.call({
			type: "set_model",
			provider: "stand-in",
			modelId: "deep",
			thinkingLevel: "xhigh",
		});
		expect(set.answer.success).toBe(true);
		expect(running.agent().configured.at(-1)).toMatchObject({ model: "deep", effort: "xhigh" });
		const refused = await client.call({ type: "set_thinking_level", level: "low" });
		expect(refused.answer.success).toBe(false);
		const named = await client.call({ type: "name_session", name: "Build fixes" });
		expect(named.answer.success).toBe(true);
		const status = await client.next(
			frame => frame.type === "status" && isRecord(frame.status) && frame.status.title === "Build fixes",
		);
		expect(status).toBeDefined();
	});
});
