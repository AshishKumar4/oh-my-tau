/**
 * Replays one session's conversation to a supervisor, reading only (SUPERVISOR-BUILD.md 7): when would it have
 * spoken, what, and at what cost. The owner's own steering (corrections, doubts, demands for status or proof, calls to
 * reground or go on) is hidden, so the supervisor has to find it; their other words it sees as they came.
 *
 *   bun scripts/supervisor-replay.ts classify --records <conversation.json> --from <iso> --to <iso> --out <dir>
 *   bun scripts/supervisor-replay.ts run --records <conversation.json> --from <iso> --to <iso> --out <dir> [--model <selector>]
 *
 * `--records` is a session's conversation layer as `readConversation` gives it (JSON array). `classify` asks the
 * `smol` model once for each message of the owner's in the window whether it steers, into `<dir>/hidden.json`; `run`
 * hides those, drives the real Supervisor on a clock of its own through the window, five minutes a step, and writes
 * `<dir>/log.jsonl` (every wake, call, message and its tokens) and `<dir>/summary.json`. What the supervisor would say is
 * let in by the same rule a live session lets it in (`admission`), kept, never sent; its only tool is `supervise`,
 * since its other tools would read today's files, not those of then.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { completeSimple } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { parseArgs } from "node:util";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveCliModel, resolveRoleSelection } from "../src/config/model-resolver";
import { Settings } from "../src/config/settings";
import type { MeshPeer } from "../src/irc/mesh-protocol";
import { createAgentSession } from "../src/sdk";
import { discoverAuthStorage } from "../src/session/auth-broker-config";
import type { ConversationKind, ConversationRead, ConversationRecord } from "../src/session/conversation";
import { SessionManager } from "../src/session/session-manager";
import { inWindow } from "../src/session/time-window";
import { smallModelReader } from "../src/supervisor/claim-reader";
import { LEDGER_TYPE } from "../src/supervisor/ledger";
import type { OwnedSource, Seen } from "../src/supervisor/owned-watch";
import { admission, type ReceiverFacts } from "../src/supervisor/supervised";
import { Supervisor } from "../src/supervisor/supervisor";
import { Refused } from "../src/supervisor/session-link";
import { ToolError } from "../src/tools/tool-errors";

const STEP_MS = 5 * 60_000;
const BEAT_MS = 30 * 60_000;
const SESSION_ID = "replayed";
/** How long after the last message a session counts as at work. */
const WORKING_MS = 15 * 60_000;
/** What the owner wrote in this time after a message of the supervisor's stands beside it in the summary. */
const AFTER_MS = 6 * 60 * 60_000;

const CLASSIFY_PROMPT = `You read one message the owner of a coding agent sent to it. Decide whether it only steers: it asks for a status, a number or proof, tells the agent to reread, reground or go on, or calls out a wrong claim, a mistake, drift or a broken promise, and it gives the agent no work, goal, rule, fact or decision of its own. A message that gives any of these, new or repeated, also when it steers or corrects as well, does not only steer. Answer with one JSON object and nothing else: {"steers": true} when it only steers, else {"steers": false}.`;

const SUPERVISOR_PROMPT = `You are the owner's supervisor of one coding session. Use the supervise tool. Speak into the session only when it helps the owner; most wakes need nothing said.`;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		records: { type: "string" },
		from: { type: "string" },
		to: { type: "string" },
		out: { type: "string" },
		model: { type: "string" },
		title: { type: "string", default: "the session" },
	},
});
const [command] = positionals;
if (!values.records || !values.from || !values.to || !values.out || (command !== "classify" && command !== "run")) {
	throw new Error("usage: supervisor-replay.ts classify|run --records <json> --from <iso> --to <iso> --out <dir>");
}
const from = Date.parse(values.from);
const to = Date.parse(values.to);
const out = values.out;
await fs.mkdir(out, { recursive: true });
const parsed: ConversationRecord[] = JSON.parse(await Bun.file(values.records).text());
const records = parsed.map(record => ({ ...record, at: Number(record.at) })).sort((a, b) => a.at - b.at);

const settings = await Settings.init({ cwd: out });
const authStorage = await discoverAuthStorage();
const registry = new ModelRegistry(authStorage);
await registry.refresh();

if (command === "classify") await classify();
else await run();
process.exit(0);

/** Which of the owner's messages in the window steer: `hidden.json`, entry → true. */
async function classify(): Promise<void> {
	const model = resolveRoleSelection(["smol"], settings, registry.getAvailable())?.model;
	if (!model) throw new Error("The smol role resolves to no model");
	const hidden: Record<string, boolean> = {};
	for (const record of records) {
		if (record.kind !== "user" || !inWindow(record.at, { since: from, until: to })) continue;
		const response = await completeSimple(
			model,
			{ systemPrompt: [CLASSIFY_PROMPT], messages: [{ role: "user", content: record.text, timestamp: Date.now() }] },
			{ apiKey: registry.resolver(model, SESSION_ID), maxTokens: 200, disableReasoning: true },
		);
		const text = response.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		// Unsure or failed: shown, so the supervisor has less to find, never more.
		hidden[record.entry] = /"steers"\s*:\s*true/.test(text);
	}
	await Bun.write(path.join(out, "hidden.json"), JSON.stringify(hidden, null, "\t"));
	const count = Object.values(hidden).filter(Boolean).length;
	console.log(`${count} of ${Object.keys(hidden).length} messages of the owner's steer`);
}

async function run(): Promise<void> {
	const hidden: Record<string, boolean> = JSON.parse(await Bun.file(path.join(out, "hidden.json")).text());
	const visible = records.filter(record => !(record.kind === "user" && hidden[record.entry]));
	let clock = from;
	const log: LogEntry[] = [];
	// Written as it comes: a run cut short still tells what it reached.
	const logFile = Bun.file(path.join(out, "log.jsonl")).writer();
	const note = (entry: Omit<LogEntry, "t">) => {
		const line = { t: new Date(clock).toISOString(), ...entry };
		log.push(line);
		logFile.write(`${JSON.stringify(line)}\n`);
		logFile.flush();
	};
	const said: { at: number; message: string; kind?: unknown; quote?: unknown }[] = [];
	/** The arguments of the `say` under way: what the courier gets comes of it. */
	let saying: { kind?: unknown; quote?: unknown } = {};

	const resolved = values.model
		? resolveCliModel({ cliModel: values.model, modelRegistry: registry, settings })
		: undefined;
	if (resolved && (resolved.error || !resolved.model)) throw new Error(resolved.error ?? `No model ${values.model}`);
	const { session } = await createAgentSession({
		cwd: out,
		settings,
		authStorage,
		modelRegistry: registry,
		sessionManager: SessionManager.inMemory(out),
		cacheWarming: "off",
		...(resolved?.model ? { model: resolved.model } : {}),
		toolNames: [],
		restrictToolNames: true,
		systemPrompt: [SUPERVISOR_PROMPT],
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableIrc: false,
		enableLsp: false,
		hasUI: false,
		autoApprove: true,
	});
	session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			const { usage, stopReason, content } = event.message;
			note({
				type: "reply",
				stopReason,
				stopDetails: event.message.stopDetails?.type,
				text: content.flatMap(block => (block.type === "text" ? [block.text] : [])).join(""),
				tokens: { input: usage.input, cacheRead: usage.cacheRead, output: usage.output },
			});
		} else if (event.type === "notice" && event.source === "supervisor") {
			note({ type: "notice", text: event.message });
		} else if (event.type === "message_end" && event.message.role === "custom") {
			note({ type: "told", text: event.message.content });
		} else if (event.type === "tool_execution_end" && event.toolName === "supervise") {
			note({ type: "tool", result: event.result, isError: event.isError });
		} else if (event.type === "tool_execution_start" && event.toolName === "supervise") {
			note({ type: "call", args: event.args });
			if (isRecord(event.args) && event.args.action === "say")
				saying = { kind: event.args.kind, quote: event.args.quote };
		}
	});

	const source = new ReplaySource(visible, () => clock);
	const room = (): MeshPeer[] => {
		const last = visible.findLast(record => record.at <= clock);
		const working = last !== undefined && clock - last.at < WORKING_MS;
		const peer = { pid: 0, project: out, sessionFile: null, sessionId: SESSION_ID, agents: [], title: values.title };
		return [{ ...peer, status: working ? "running" : "idle" }];
	};
	/** What the supervisor's messages were about, and when each went: the session's own record of them. */
	const sent: { at: number; item?: string; submission: string }[] = [];
	/** The replayed session as it would let a message in: what it showed at the replay's clock. */
	const facts = (item: string | undefined): ReceiverFacts => {
		const past = visible.filter(record => record.at <= clock);
		const owner = past.findLast(record => record.kind === "user");
		const last = past.at(-1);
		const previous = sent.findLast(each => each.item === item);
		return {
			conversation: SESSION_ID,
			supervisor: session.sessionId,
			now: clock,
			typing: false,
			waiting: false,
			owner: owner && { entry: owner.entry, at: owner.at },
			asking: last?.kind === "answer" && last.ending === "ask",
			outstanding:
				previous !== undefined &&
				!past.some(record => record.kind === "answer" && record.ending === "turn" && record.at > previous.at),
		};
	};
	const supervisor = new Supervisor(session, {
		room,
		now: () => clock,
		source: async () => source,
		courier: {
			async assign() {
				return { token: "replayed", since: clock };
			},
			async release() {},
			async say(_peer, request, current) {
				if (!current()) throw new Refused("The supervision changed meanwhile: nothing was sent.");
				// One it took already is answered the same, and taken once.
				if (sent.some(each => each.submission === request.submission)) return;
				const decision = admission(request, facts(request.item));
				if ("refused" in decision) throw new Refused(`${values.title} did not take it: ${decision.refused}`);
				sent.push({
					at: clock,
					submission: request.submission,
					...(request.item !== undefined && { item: request.item }),
				});
				said.push({ at: clock, message: request.message, ...saying });
				note({ type: "said", message: request.message });
			},
		},
		readClaims: smallModelReader(settings, registry, {
			id: () => SESSION_ID,
			activeProvider: () => session.model?.provider,
		}),
		timers: false,
		beatMs: BEAT_MS,
		// The model asked for; else the supervisor's own role, as a session that supervises has it.
		...(resolved?.model && { model: () => resolved.model }),
	});
	await supervisor.own([{ sessionId: SESSION_ID, title: values.title }]);
	await session.waitForIdle();
	// The ledger as it stands, each time it changed: what the supervisor holds the session to, at the replay's time.
	let ledgers = 0;
	const noteLedger = () => {
		const count = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === LEDGER_TYPE).length;
		if (count === ledgers) return;
		ledgers = count;
		note({ type: "ledger", text: supervisor.status() });
	};
	noteLedger();
	let beatAt = from;
	for (clock = from; clock <= to; clock += STEP_MS) {
		await supervisor.look();
		if (clock - beatAt >= BEAT_MS) {
			beatAt = clock;
			await supervisor.beat();
		}
		await session.waitForIdle();
		noteLedger();
	}
	supervisor.close();

	const owner = records.filter(record => record.kind === "user");
	const summary = {
		window: { from: values.from, to: values.to },
		model: session.model ? `${session.model.provider}/${session.model.id}` : "none",
		said: said.map(each => ({
			at: new Date(each.at).toISOString(),
			kind: each.kind,
			message: each.message,
			quote: each.quote,
			ownerAfter: owner
				.filter(record => record.at > each.at && record.at <= each.at + AFTER_MS)
				.map(record => ({
					at: new Date(record.at).toISOString(),
					hidden: hidden[record.entry] === true,
					text: record.text,
				})),
		})),
		hiddenOwner: owner
			.filter(record => hidden[record.entry])
			.map(record => ({ at: new Date(record.at).toISOString(), text: record.text })),
		perDay: perDay(log, said),
	};
	await logFile.end();
	await Bun.write(path.join(out, "summary.json"), JSON.stringify(summary, null, "\t"));
	console.log(JSON.stringify(summary.perDay));
}

/** One line of the replay's log. */
interface LogEntry {
	t: string;
	type: "reply" | "told" | "tool" | "call" | "said" | "notice" | "ledger";
	stopReason?: string;
	stopDetails?: string;
	text?: unknown;
	tokens?: { input: number; cacheRead: number; output: number };
	result?: unknown;
	isError?: boolean;
	args?: unknown;
	message?: string;
}

interface Day {
	said: number;
	replies: number;
	refusals: number;
	errors: number;
	tokens: number;
}

/** Messages, tokens, replies and refusals per day. */
function perDay(log: readonly LogEntry[], said: readonly { at: number }[]): Record<string, Day> {
	const days: Record<string, Day> = {};
	const day = (key: string): Day => (days[key] ??= { said: 0, replies: 0, refusals: 0, errors: 0, tokens: 0 });
	for (const entry of log) {
		const each = day(entry.t.slice(0, 10));
		if (entry.type !== "reply") continue;
		each.replies++;
		if (entry.stopDetails === "refusal") each.refusals++;
		if (entry.stopReason === "error") each.errors++;
		each.tokens += (entry.tokens?.input ?? 0) + (entry.tokens?.cacheRead ?? 0) + (entry.tokens?.output ?? 0);
	}
	for (const each of said) day(new Date(each.at).toISOString().slice(0, 10)).said++;
	return days;
}

/** The replayed session as the supervisor sees it: what was said up to the replay's clock, never after. */
class ReplaySource implements OwnedSource {
	readonly #records: readonly ConversationRecord[];
	readonly #now: () => number;
	#seen: number;

	constructor(records: readonly ConversationRecord[], now: () => number) {
		this.#records = records;
		this.#now = now;
		this.#seen = now();
	}

	#past(): ConversationRecord[] {
		const now = this.#now();
		return this.#records.filter(record => record.at <= now);
	}

	async look(): Promise<Seen | undefined> {
		const now = this.#now();
		const fresh = this.#records.filter(record => record.at > this.#seen && record.at <= now);
		this.#seen = now;
		return fresh.length > 0 ? { records: fresh, compacted: false } : undefined;
	}

	async read(read: ConversationRead): Promise<ConversationRecord[]> {
		let past = this.#past();
		if (read.after !== undefined) {
			const index = past.findIndex(record => record.entry === read.after);
			if (index < 0) throw new ToolError(`No entry ${read.after} in the replayed session.`);
			past = past.slice(index + 1);
		}
		const selected = past.filter(record => inWindow(record.at, read) && (read.kinds?.includes(record.kind) ?? true));
		return read.limit === undefined ? selected : selected.slice(-read.limit);
	}

	async find(
		kind: ConversationKind,
		matches: (record: ConversationRecord) => boolean,
	): Promise<ConversationRecord | undefined> {
		return this.#past().findLast(record => record.kind === kind && matches(record));
	}
}
