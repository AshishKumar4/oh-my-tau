/**
 * An agent over pi's RPC mode: pi itself, or an omp that is not Omoi, which speaks the same protocol with more of its
 * own. One process runs one conversation. What differs between the two comes in an {@link RpcAgentSpec}.
 */
import { type } from "@oh-my-pi/omptype";
import { logger } from "@oh-my-pi/pi-utils";
import type {
	Agent,
	AgentCapabilities,
	AgentCommand,
	AgentConversation,
	AgentEvent,
	AgentInput,
	AgentModel,
	AgentReply,
	AgentSettings,
	AgentStart,
	AgentToolCall,
	TodoItem,
	TurnEndReason,
} from "../agent";
import { Refused } from "../agent";
import { sessionPath } from "../diff";
import { imageParts } from "../images";
import { TurnLife } from "../turn";
import { frameProblem } from "../wire/process";
import { CommandRefused, type PiClientEvent, PiClient } from "../wire/pi/client";
import {
	type PiEvent,
	type PiUiRequest,
	piCommands,
	piEntries,
	piLevels,
	piModels,
	piState,
	piStats,
	textPart,
} from "../wire/pi/protocol";

/** What sets pi and an omp that is not Omoi apart. */
export interface RpcAgentSpec {
	readonly kind: string;
	readonly name: string;
	readonly capabilities: AgentCapabilities;
	/** Arguments after `--mode rpc` that go on with a conversation. */
	resume(conversation: string): string[];
	/** The omp tool a call stands for. */
	tool(name: string, args: Record<string, unknown>): AgentToolCall;
	/** The command that lists its own commands. */
	readonly commands: "get_commands" | "get_available_commands";
	/**
	 * Where a prompt's turn ends: at `agent_settled` (pi), or at the `prompt_result` of its command (omp).
	 */
	readonly endsAt: "agent_settled" | "prompt_result";
	/**
	 * How `fork {entryId}` cuts: before the user's message it names (pi), or after the entry it names, so a copy up to
	 * a turn ends at the entry before the next turn's message (omp).
	 */
	readonly forkCuts: "before" | "after";
	/** Stops the run; the steers it had not taken yet come back: how many. */
	stop(client: PiClient): Promise<number>;
	/** The command that copies the whole conversation: pi's `clone`, or omp's `fork` without an entry. */
	readonly copyWhole: "clone" | "fork";
	/** Takes back the steers it holds and did not take in the turn that ended: the session keeps them. */
	dropQueue(client: PiClient): Promise<void>;
	/** Extra framing the agent speaks (omp's protocol 2). */
	readonly framing?: "v2";
	/** Models that reason take these efforts; the current model tells its own. */
	readonly reasoningLevels: readonly string[];
	/** It tells its subagents when asked (omp). */
	readonly subagents: boolean;
	/** How it runs on Omoi Agent's accounts; on its own sign-in only without. */
	readonly accounts?: RpcAccounts;
	/** Its saved conversation, the file `sessionFile`, once a turn ended; none where Omoi reads none of it. */
	readonly saved?: RpcSaved;
}

/** What the program's saved conversation tells once a turn ended: it holds the whole turn then. */
export interface RpcSaved {
	/** Where it stands: the cursor its history's `after` takes. */
	cursor(sessionFile: string): Promise<string | undefined>;
	/** The entries of its last `count` inputs, oldest first. */
	inputs(sessionFile: string, count: number): Promise<string[]>;
}

/** How a program runs on the access tokens of Omoi Agent's accounts in place of its own sign-in. */
export interface RpcAccounts {
	/** The providers whose access token the program takes as is. */
	readonly providers: readonly string[];
	/** What runs the program on `tokens` (provider → access token), until `close`. */
	prepare(tokens: ReadonlyMap<string, string>): Promise<RpcAccountRun>;
	/**
	 * The models the accounts of `provider` serve, the provider's first choice first; undefined where that is not known.
	 * A model the program took by itself that they do not serve gives way to the first of them it offers.
	 */
	served(provider: string): readonly string[] | undefined;
	/**
	 * The provider of the model the saved conversation `conversation` runs on, as the program keeps it; undefined
	 * before it keeps any. A process that only copies it runs on that provider's account.
	 */
	providerOf(conversation: string): Promise<string | undefined>;
}

export interface RpcAccountRun {
	readonly env: Record<string, string>;
	close(): Promise<void>;
}

/** The provider of a model named `provider/model`, as the program's list names each. */
function providerOf(model: string): string {
	const slash = model.indexOf("/");
	if (slash <= 0) throw new Error(`No model of this program is named ${model}: its models are named provider/model`);
	return model.slice(0, slash);
}

function sameTokens(a: ReadonlyMap<string, string> | undefined, b: ReadonlyMap<string, string> | undefined): boolean {
	return a?.size === b?.size && [...(a ?? [])].every(([provider, token]) => b?.get(provider) === token);
}

/** An agent over pi's RPC at `program`. */
export function rpcAgent(spec: RpcAgentSpec, start: AgentStart, program: string): Agent {
	return new RpcAgent(spec, start, program);
}

const patched = type({ patch: "string" });
/** What omp's web search found. */
const searched = type({ response: { sources: type({ title: "string", url: "string" }).array() } });
/** omp's to-do list, whole, as its `todo` tool (`todo_write` before) tells it after a change. */
const todoPhases = type({
	phases: type({ tasks: type({ content: "string", status: "string" }).array() }).array(),
	"op?": "string",
});
const TODO_STATUSES: Record<string, TodoItem["status"]> = {
	pending: "pending",
	in_progress: "in_progress",
	completed: "completed",
};

/** omp's to-dos as a plan; a task it gave up is none of it. Undefined for a result that changed none. */
function plan(tool: string, result: { details?: unknown }, isError: boolean): AgentEvent | undefined {
	if (isError || (tool !== "todo" && tool !== "todo_write")) return undefined;
	const phases = todoPhases(result.details);
	if (phases instanceof type.errors || phases.op === "view") return undefined;
	const todos = phases.phases.flatMap(phase =>
		phase.tasks.flatMap(task => {
			const status = TODO_STATUSES[task.status];
			return status ? [{ text: task.content, status }] : [];
		}),
	);
	return { type: "plan", todos };
}

function textOf(content: string | readonly unknown[] | undefined): string {
	if (typeof content === "string") return content;
	return (content ?? [])
		.map(part => {
			const text = textPart(part);
			return text instanceof type.errors ? "" : text.text;
		})
		.join("");
}

/** A call's start as omp tells it, and the file it changes when it is an edit or a write. */
export function callStart(
	spec: Pick<RpcAgentSpec, "tool">,
	id: string,
	name: string,
	args: Record<string, unknown>,
): { started: AgentEvent; path?: string } {
	const call = spec.tool(name, args);
	const path = call.tool === "edit" || call.tool === "write" ? call.args.path : undefined;
	return { started: { type: "tool_start", call: id, ...call }, ...(typeof path === "string" && { path }) };
}

/** A call's end as omp tells it: its output, and an edit's change, which pi tells as a unified patch. */
export function callEnd(
	cwd: string,
	id: string,
	path: string | undefined,
	result: { content?: string | readonly unknown[]; details?: unknown },
	isError: boolean,
): AgentEvent {
	const patch = patched(result.details);
	const found = searched(result.details);
	const images = imageParts(result.content);
	const file = path === undefined ? undefined : sessionPath(cwd, path);
	return {
		type: "tool_end",
		call: id,
		output: textOf(result.content),
		isError,
		...(file &&
			!(patch instanceof type.errors) && { changes: [{ path: file, kind: "update" as const, diff: patch.patch }] }),
		...(!(found instanceof type.errors) &&
			found.response.sources.length > 0 && {
				sources: found.response.sources.map(source => ({ title: source.title, url: source.url })),
			}),
		...(images.length > 0 && { images }),
	};
}

/**
 * What a command is, by where pi or omp says it comes from: a skill, a prompt of the user's (pi's templates; omp's
 * files, custom commands and MCP prompts); the program's own otherwise (their builtins and extensions).
 */
const COMMAND_KINDS: Record<string, "skill" | "prompt"> = {
	skill: "skill",
	prompt: "prompt",
	file: "prompt",
	custom: "prompt",
	mcp_prompt: "prompt",
};

/** A prompt's answer when it ran at once without the model, and no run follows. */
const localPrompt = type({ agentInvoked: "false" });

const providerBody = type({ "error?": type({ message: "string" }).or("string"), "message?": "string" });

/** The message of the provider's JSON body an error quotes after the program's own words, and those words. */
function quotedError(raw: string): { said: string; message: string } | undefined {
	const at = raw.indexOf("{");
	if (at < 0) return undefined;
	let quoted: unknown;
	try {
		quoted = JSON.parse(raw.slice(at));
	} catch {
		// Not a quoted body: a brace of the text itself.
		return undefined;
	}
	const body = providerBody(quoted);
	if (body instanceof type.errors) return undefined;
	const message = typeof body.error === "string" ? body.error : (body.error?.message ?? body.message);
	return message === undefined ? undefined : { said: raw.slice(0, at).replace(/[\s:,-]+$/, ""), message };
}

/** A provider's error as one sentence: the program's words, then the message of the JSON body it quotes. */
export function errorSentence(raw: string): string {
	const quoted = quotedError(raw);
	if (!quoted) return raw;
	return quoted.said ? `${quoted.said}: ${quoted.message}` : quoted.message;
}

/** `data` as `schema` reads it; an answer that does not read is the agent's fault, told as such. */
export function decode<T>(
	schema: (data: unknown) => T | InstanceType<typeof type.errors>,
	data: unknown,
	what: string,
): T {
	const decoded = schema(data);
	if (decoded instanceof type.errors)
		throw new Error(`The agent's ${what} did not read as expected: ${frameProblem(decoded)}`);
	return decoded;
}

/** A message of the user on the active branch, with its entry and the entry before it. */
interface BranchInput {
	entry: string;
	parent?: string;
	text: string;
	images: number;
}

/** The words and the number of pictures of a user's message. */
function userContent(content: unknown): { text: string; images: number } {
	if (typeof content === "string") return { text: content, images: 0 };
	if (!Array.isArray(content)) return { text: "", images: 0 };
	let text = "";
	let images = 0;
	for (const part of content) {
		const block = contentBlock(part);
		if (block instanceof type.errors) continue;
		if (block.type === "text") text += block.text ?? "";
		if (block.type === "image") images++;
	}
	return { text, images };
}

const contentBlock = type({ type: "string", "text?": "string" });

interface Turn {
	/** Begins when the agent tells the prompt's message, or at once for a run it began by itself; ends once. */
	life: TurnLife;
	/** The prompt's input; none for a run it began by itself. */
	input?: string;
	/** The inputs it took, in order: its prompt's, then steers'. */
	taken: string[];
	/** The prompt command's id, which omp's `prompt_result` names. */
	request?: string;
	stopping: boolean;
	reason?: TurnEndReason;
	error?: string;
}

class RpcAgent implements Agent {
	readonly #spec: RpcAgentSpec;
	readonly #start: AgentStart;
	readonly #binary: string;
	#client: PiClient | undefined;
	/** The accounts of Omoi Agent the process runs on; its own sign-in when undefined. */
	#account: (RpcAccountRun & { tokens: ReadonlyMap<string, string> }) | undefined;
	/** The conversation's name as last told. */
	#title: string | undefined;
	#conversation: string | undefined;
	#turn: Turn | undefined;
	/** The user's messages the conversation holds: a turn is named by the number of its first. */
	#typed = 0;
	/** The numbers of the messages taken as steers: they belong to the turn before them. */
	readonly #steered = new Set<number>();
	/** Settings given during a turn, for the next one. */
	#next: AgentSettings | undefined;
	/** A compaction told begun and not ended. */
	#compacting = false;
	/** A prompt being prepared (its settings, its account) before it goes to the program; a stop marks it. */
	#preparing: { stopped: boolean } | undefined;
	/** The token asked for while a turn or the conversation is prepared: one ask each, the session's pick. */
	#asked: { provider: string | undefined; tokens: Map<string, string> | undefined } | undefined;
	/** Steers the agent took into its queue and has not told yet, oldest first. */
	readonly #steers: { id: string; resolve(taken: boolean): void }[] = [];
	readonly #asks = new Map<string, (reply: AgentReply) => void>();
	/** Calls running: the output told so far, and the file an edit or a write changes. */
	readonly #calls = new Map<string, { output: string; path?: string }>();
	/** Turn ends and usage wait for the agent's stats; events after them stay in order. */
	#work: Promise<void> = Promise.resolve();
	/** omp's subagents by the index its progress names them by. */
	readonly #subagents = new Map<number, string>();

	constructor(spec: RpcAgentSpec, start: AgentStart, binary: string) {
		this.#spec = spec;
		this.#start = start;
		this.#binary = binary;
	}

	get kind(): string {
		return this.#spec.kind;
	}

	get name(): string {
		return this.#spec.name;
	}

	get capabilities(): AgentCapabilities {
		return this.#spec.capabilities;
	}

	#emit(event: AgentEvent): void {
		this.#start.onEvent(event);
	}

	#open(): PiClient {
		if (!this.#client) throw new Error("No conversation is open");
		return this.#client;
	}

	/** A process on `args`; a live one tells its events while it is the agent's process. */
	/** Runs the program with `args`, on the accounts of `account`; on its own sign-in without. */
	#run(args: readonly string[], live: boolean, account: Record<string, string> | undefined): PiClient {
		const client: PiClient = new PiClient({
			binary: this.#binary,
			name: this.#spec.name,
			cwd: this.#start.cwd,
			args,
			...(account && { account }),
			...(this.#spec.framing && { framing: this.#spec.framing }),
			onEvent: event => {
				if (live) this.#queue(() => (client === this.#client ? this.#receive(event) : undefined));
			},
			onUiRequest: request => {
				if (live) this.#queue(() => (client === this.#client ? this.#ask(request) : undefined));
			},
		});
		return client;
	}

	#queue(work: () => Promise<void> | void): void {
		this.#work = this.#work.then(work).catch(error => {
			this.#emit({ type: "notice", level: "error", message: `${this.#spec.name}: ${String(error)}` });
		});
	}

	/** Starts the process on the conversation, on the accounts of `tokens` or on its own sign-in. */
	async #launch(conversation: string | undefined, tokens: ReadonlyMap<string, string> | undefined): Promise<PiClient> {
		const accounts = this.#spec.accounts;
		if (accounts && tokens?.size) this.#account = { tokens, ...(await accounts.prepare(tokens)) };
		const client = this.#run(conversation ? this.#spec.resume(conversation) : [], true, this.#account?.env);
		this.#client = client;
		this.#conversation = decode(piState, await client.request({ type: "get_state" }), "state").sessionId;
		if (this.#spec.subagents) await client.request({ type: "set_subagent_subscription", level: "progress" });
		return client;
	}

	/**
	 * The token of the account Omoi Agent has of `provider`, as the one the program runs on: only the provider it runs
	 * is asked, so a renewal Omoi Agent makes is of that account. Undefined when the program runs on its own sign-in.
	 */
	async #tokens(provider: string | undefined): Promise<Map<string, string> | undefined> {
		const credentials = this.#start.credentials;
		if (!credentials || provider === undefined || !this.#spec.accounts?.providers.includes(provider))
			return undefined;
		if (this.#asked?.provider === provider) return this.#asked.tokens;
		const token = await credentials.oauthToken(provider);
		const tokens = token === undefined ? undefined : new Map([[provider, token]]);
		this.#asked = { provider, tokens };
		return tokens;
	}

	/**
	 * Runs the process on the account of Omoi Agent of `provider` (the model's when undefined) when it has one, and on
	 * its own sign-in when it has not: anew, on the same conversation, when that changed or a token was renewed.
	 */
	async #onAccount(provider: string | undefined): Promise<PiClient> {
		const client = this.#open();
		if (!this.#spec.accounts || !this.#start.credentials) return client;
		const runs = provider ?? decode(piState, await client.request({ type: "get_state" }), "state").model?.provider;
		const wanted = await this.#tokens(runs);
		if (sameTokens(wanted, this.#account?.tokens)) return client;
		const conversation = this.#conversation;
		await this.#shut();
		return this.#launch(conversation, wanted);
	}

	async open(conversation: string | undefined, settings: AgentSettings): Promise<AgentConversation> {
		await this.close();
		this.#next = undefined;
		this.#asked = undefined;
		await this.#launch(conversation, await this.#tokens(settings.model && providerOf(settings.model)));
		await this.configure(settings);
		const client = await this.#onAccount(undefined);
		const branch = await this.#branch(client);
		this.#typed = branch.inputs.length;
		this.#steered.clear();
		const now = decode(piState, await client.request({ type: "get_state" }), "state");
		this.#title = undefined;
		this.#tellTitle(now.sessionName);
		// A model it has no sign-in or key for is none: pi names such a one "unknown".
		const { models } = decode(piModels, await client.request({ type: "get_available_models" }), "models");
		const offers = (provider: string, id: string) =>
			models.some(offered => offered.provider === provider && offered.id === id);
		let model = now.model;
		const served = model && this.#account?.tokens.has(model.provider) && this.#spec.accounts?.served(model.provider);
		// Its own default, or its settings', that the account does not serve: every turn would fail on it.
		if (model && served && settings.model === undefined && !served.includes(model.id)) {
			const { provider } = model;
			const first = served.find(id => offers(provider, id));
			if (first) {
				await client.request({ type: "set_model", provider, modelId: first });
				model = { provider, id: first };
			}
		}
		const usable = model && offers(model.provider, model.id);
		return {
			id: now.sessionId,
			...(model && usable && { model: `${model.provider}/${model.id}` }),
			...(now.thinkingLevel && { effort: now.thinkingLevel }),
			inputs: branch.inputs.map(input => ({
				entry: input.entry,
				text: input.text,
				...(input.images > 0 && { images: input.images }),
			})),
			...(branch.whole && { inputsFrom: 0 }),
		};
	}

	async prompt(input: AgentInput): Promise<void> {
		if (this.#turn || this.#preparing)
			throw new Error(`${this.#spec.name} is in a turn; steer it or wait for its end`);
		const preparing = { stopped: false };
		this.#preparing = preparing;
		this.#asked = undefined;
		let client: PiClient;
		try {
			const next = this.#next;
			this.#next = undefined;
			if (next) await this.configure(next);
			// Between turns: a renewed token runs on.
			client = await this.#onAccount(undefined);
		} finally {
			this.#preparing = undefined;
		}
		// Stopped while it was being prepared: nothing goes to the program.
		if (preparing.stopped) throw new Error(`Stopped before it went to ${this.#spec.name}`);
		const turn: Turn = {
			life: new TurnLife(String(this.#typed + 1), input.id, event => this.#emit(event)),
			input: input.id,
			taken: [],
			request: crypto.randomUUID(),
			stopping: false,
		};
		this.#turn = turn;
		let answer: unknown;
		try {
			answer = await client.request(
				{ type: "prompt", message: input.text, ...(input.images && { images: [...input.images] }) },
				turn.request,
			);
		} catch (error) {
			if (this.#turn === turn) this.#endTurn("failed", error instanceof Error ? error.message : String(error));
			// Its answer to the prompt, before it took it: the conversation holds nothing of it.
			throw error instanceof CommandRefused ? new Refused(error.message) : error;
		}
		const local = localPrompt(answer);
		if (!(local instanceof type.errors) && this.#turn === turn) {
			// A command of its own that ran at once (omp's builtin slash commands): taken, and no message it holds.
			turn.life.id = `local-${turn.request}`;
			turn.life.begin(undefined);
			this.#endTurn("done", undefined);
		}
		await turn.life.taken;
	}

	async steer(input: AgentInput): Promise<boolean> {
		const client = this.#open();
		if (!this.#turn) return false;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		// Known before the agent answers: the turn may end first, and then it answers no.
		const steer = { id: input.id, resolve };
		this.#steers.push(steer);
		try {
			await client.request({
				type: "steer",
				message: input.text,
				...(input.images && { images: [...input.images] }),
			});
		} catch (error) {
			const at = this.#steers.indexOf(steer);
			if (at >= 0) this.#steers.splice(at, 1);
			throw error instanceof CommandRefused ? new Refused(error.message) : error;
		}
		return promise;
	}

	async stop(): Promise<void> {
		if (this.#preparing) this.#preparing.stopped = true;
		const turn = this.#turn;
		if (!turn || !this.#client) return;
		turn.stopping = true;
		// Steers still queued are not taken: they go back to the session. They are the newest ones.
		const restored = await this.#spec.stop(this.#client);
		for (const steer of this.#steers.splice(this.#steers.length - restored)) steer.resolve(false);
	}

	answer(request: string, reply: AgentReply): void {
		const ask = this.#asks.get(request);
		if (!ask) return;
		this.#asks.delete(request);
		ask(reply);
	}

	async configure(settings: AgentSettings): Promise<void> {
		// The running turn keeps its own: the settings wait for the next.
		if (this.#turn) {
			this.#next = settings;
			return;
		}
		let client = this.#open();
		if (settings.model) {
			const provider = providerOf(settings.model);
			// The process runs on the sign-in of the model's provider: another provider may need another process.
			client = await this.#onAccount(provider);
			await client.request({ type: "set_model", provider, modelId: settings.model.slice(provider.length + 1) });
		}
		if (settings.effort) await client.request({ type: "set_thinking_level", level: settings.effort });
	}

	async models(): Promise<readonly AgentModel[]> {
		const client = this.#open();
		const [models, levels, state] = await Promise.all([
			client.request({ type: "get_available_models" }),
			client.request({ type: "get_available_thinking_levels" }),
			client.request({ type: "get_state" }),
		]);
		const current = decode(piState, state, "state").model;
		const currentLevels = decode(piLevels, levels, "thinking levels").levels.filter(level => level !== "off");
		return decode(piModels, models, "models").models.map(model => {
			const isCurrent = current?.provider === model.provider && current.id === model.id;
			return {
				id: `${model.provider}/${model.id}`,
				name: model.name ?? model.id,
				efforts: isCurrent ? currentLevels : model.reasoning ? [...this.#spec.reasoningLevels] : [],
				images: model.input?.includes("image") ?? false,
				isDefault: isCurrent,
			};
		});
	}

	async commands(): Promise<readonly AgentCommand[]> {
		const { commands } = decode(piCommands, await this.#open().request({ type: this.#spec.commands }), "commands");
		return commands.map(command => {
			const kind = command.source === undefined ? undefined : COMMAND_KINDS[command.source];
			return {
				name: command.name,
				...(command.description && { description: command.description }),
				...(kind && { kind }),
			};
		});
	}

	async compact(): Promise<void> {
		try {
			await this.#open().request({ type: "compact" });
		} catch (error) {
			// It could not compact (nothing to compact): the compaction asked for ends, failed.
			await this.#work;
			if (!this.#compacting) this.#emit({ type: "compaction", phase: "start" });
			this.#compacting = false;
			this.#emit({
				type: "compaction",
				phase: "end",
				failed: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async fork(conversation: string, turn?: string, model?: string): Promise<string> {
		// A fork moves the process it runs in onto the copy: a second one does it, and this one stays as it was. It
		// runs on the account the session picked for the conversation's model, before anything else: none served,
		// none runs. Its model is the one the program saved, else the session's.
		const accounts = this.#spec.accounts;
		const provider = accounts && ((await accounts.providerOf(conversation)) ?? (model && providerOf(model)));
		if (accounts && this.#start.credentials && !provider) {
			throw new Error(
				`${this.#spec.name} cannot tell which account a copy of this conversation runs on: it names no model yet.`,
			);
		}
		const tokens = accounts && (await this.#tokens(provider));
		const account = accounts && tokens?.size ? await accounts.prepare(tokens) : undefined;
		const copy = this.#run(this.#spec.resume(conversation), false, account?.env);
		// The steers this agent saw taken are known of the conversation it has open.
		const steered = conversation === this.#conversation ? this.#steered : new Set<number>();
		try {
			const next = turn === undefined ? undefined : await this.#nextTurn(copy, turn, steered);
			if (!next) await copy.request({ type: this.#spec.copyWhole });
			else if (this.#spec.forkCuts === "before") await copy.request({ type: "fork", entryId: next.entry });
			else if (next.parent) await copy.request({ type: "fork", entryId: next.parent });
			else throw new Error(`${this.#spec.name} holds nothing before that turn`);
			return decode(piState, await copy.request({ type: "get_state" }), "state").sessionId;
		} finally {
			await copy.close();
			await account?.close();
		}
	}

	async rewind(turn: string): Promise<void> {
		if (!this.#spec.capabilities.rewind) throw new Error(`${this.#spec.name} cannot go back to a turn in place`);
		const client = this.#open();
		const next = await this.#nextTurn(client, turn, this.#steered);
		if (!next) return;
		// Going to a message of the user leaves the conversation where it was before it: at the end of `turn`.
		await client.request({ type: "navigate_tree", entryId: next.entry });
		this.#typed = next.number - 1;
		for (const number of this.#steered) if (number > this.#typed) this.#steered.delete(number);
	}

	/**
	 * The user's message that began the turn after `turn`, by its number and entry; undefined when `turn` is the last.
	 * A message taken as a steer belongs to its turn. Which ones were is known while this agent runs; of a conversation
	 * it went on with, each message before counts as a turn's.
	 */
	async #nextTurn(
		client: PiClient,
		turn: string,
		steered: ReadonlySet<number>,
	): Promise<({ number: number } & BranchInput) | undefined> {
		if (!/^\d+$/.test(turn)) throw new Error(`${this.#spec.name}'s conversation holds no message of that turn`);
		const { inputs } = await this.#branch(client);
		for (let number = Number(turn) + 1; number <= inputs.length; number++) {
			const input = inputs[number - 1];
			if (input && !steered.has(number)) return { number, ...input };
		}
		return undefined;
	}

	/**
	 * The user's messages of the active branch, oldest first, with their entries; `whole` when the branch reads back
	 * to the conversation's start.
	 */
	async #branch(client: PiClient): Promise<{ inputs: BranchInput[]; whole: boolean }> {
		const { entries, leafId } = decode(piEntries, await client.request({ type: "get_entries" }), "entries");
		const byId = new Map(entries.map(entry => [entry.id, entry]));
		const inputs: BranchInput[] = [];
		let at = leafId;
		while (at) {
			const entry = byId.get(at);
			// The branch names an entry the agent did not give: what comes before it is unknown.
			if (!entry) return { inputs: inputs.reverse(), whole: false };
			const message = entry.type === "message" ? entry.message : undefined;
			if (message?.role === "user") {
				const { text, images } = userContent(message.content);
				inputs.push({ entry: entry.id, ...(entry.parentId && { parent: entry.parentId }), text, images });
			}
			at = entry.parentId ?? null;
		}
		return { inputs: inputs.reverse(), whole: true };
	}

	async close(): Promise<void> {
		for (const request of this.#asks.keys()) this.answer(request, { type: "cancel" });
		if (this.#turn) this.#endTurn("stopped", undefined);
		for (const steer of this.#steers.splice(0)) steer.resolve(false);
		await this.#shut();
		// What its events still do ends too: an ended program's folder going.
		await this.#work;
	}

	/** Ends the process and what ran it on an account. */
	async #shut(): Promise<void> {
		const client = this.#client;
		const account = this.#account;
		this.#client = undefined;
		this.#account = undefined;
		await client?.close();
		await account?.close();
	}

	#ask(request: PiUiRequest): void {
		const title = request.title ?? request.message ?? `${this.#spec.name} asks`;
		switch (request.method) {
			case "notify":
				this.#emit({
					type: "notice",
					level: request.notifyType === "error" ? "error" : request.notifyType === "warning" ? "warning" : "info",
					message: request.message ?? title,
				});
				return;
			case "select":
			case "confirm":
			case "input":
			case "editor":
				break;
			default:
				return;
		}
		const options =
			request.method === "select"
				? (request.options ?? []).map(label => ({ label }))
				: request.method === "confirm"
					? [{ label: "Yes" }, { label: "No" }]
					: [];
		this.#emit({
			type: "question",
			request: request.id,
			questions: [
				{
					id: request.id,
					header: title,
					question: request.message ?? title,
					options,
					multiple: false,
					other: options.length === 0,
					secret: false,
				},
			],
		});
		const client = this.#client;
		this.#asks.set(request.id, reply => {
			const value = reply.type === "answers" ? reply.answers[request.id]?.[0] : undefined;
			void client?.answer(
				request.id,
				value === undefined
					? { cancelled: true }
					: request.method === "confirm"
						? { confirmed: value === "Yes" }
						: { value },
			);
		});
	}

	async #receive(event: PiClientEvent): Promise<void> {
		switch (event.type) {
			case "fault":
				this.#emit({
					type: "notice",
					level: "error",
					message: `${this.#spec.name} said something Omoi could not read (${event.frame}): ${event.problem}`,
				});
				return;
			case "exit": {
				const error = event.code === 0 ? undefined : `${this.#spec.name} exited with code ${event.code}`;
				this.#client = undefined;
				if (this.#turn) this.#endTurn("failed", error ?? `${this.#spec.name} ended during the turn`);
				for (const steer of this.#steers.splice(0)) steer.resolve(false);
				const account = this.#account;
				this.#account = undefined;
				// Told before its folder of tokens goes, whatever that does.
				this.#emit({ type: "exit", ...(error && { error }) });
				await account
					?.close()
					.catch(cause =>
						logger.warn("The folder of an account's tokens stays after its program", { error: String(cause) }),
					);
				return;
			}
			default:
				await this.#event(event);
		}
	}

	async #event(event: PiEvent): Promise<void> {
		const turn = this.#turn;
		switch (event.type) {
			case "agent_start":
				// A run of steers left queued when the last one ended.
				if (!turn) {
					this.#turn = {
						life: new TurnLife(String(this.#typed + 1), undefined, told => this.#emit(told)),
						taken: [],
						stopping: false,
					};
					this.#turn.life.begin();
				}
				return;
			case "message_end": {
				const { message } = event;
				if (message.role === "user") {
					// The agent took the prompt: the turn begins here, the user's message first.
					if (turn?.life.begin(this.#typed)) {
						if (turn.input !== undefined) turn.taken.push(turn.input);
						this.#typed++;
						return;
					}
					const steer = this.#steers.shift();
					if (!steer) return;
					this.#emit({ type: "input", id: steer.id, position: this.#typed });
					if (turn) turn.taken.push(steer.id);
					this.#typed++;
					this.#steered.add(this.#typed);
					steer.resolve(true);
					return;
				}
				if (message.role !== "assistant") return;
				const usage = message.usage;
				if (usage) {
					this.#emit({
						type: "usage",
						spent: {
							input: usage.input,
							output: usage.output,
							cacheRead: usage.cacheRead ?? 0,
							cacheWrite: usage.cacheWrite ?? 0,
						},
						...(usage.cost?.total !== undefined && { cost: usage.cost.total }),
					});
				}
				if (!turn) return;
				if (message.stopReason === "aborted") turn.reason = "stopped";
				else if (message.stopReason === "length") turn.reason = "length";
				else if (message.stopReason === "error") {
					turn.reason = "failed";
					const raw = message.errorMessage;
					turn.error = raw === undefined ? undefined : errorSentence(raw);
					// pi's own sign-in ran out (its words, from pi-ai's auth): the user signs in again in pi.
					const provider = raw && /^OAuth refresh failed for ([\w.-]+)/.exec(raw)?.[1];
					const quoted = raw === undefined ? undefined : quotedError(raw);
					if (raw && provider) {
						turn.reason = "signed_out";
						this.#emit({
							type: "signed_out",
							message: `${this.#spec.name} is signed out of ${provider}${quoted ? `: ${quoted.message}` : ""}. Run ${this.#spec.kind} in a terminal and sign in again with /login.`,
						});
					} else if (this.#account && quoted && /\b40[13]$/.test(quoted.said)) {
						// The provider refused the account's token: Omoi Agent renews it, or takes another account.
						turn.reason = "signed_out";
						this.#emit({ type: "signed_out", message: `${this.#spec.name}: ${quoted.message}` });
					}
				} else turn.reason = undefined;
				return;
			}
			case "message_update": {
				const { type: kind, delta } = event.assistantMessageEvent;
				if (!delta) return;
				if (kind === "text_delta") this.#emit({ type: "text", delta });
				else if (kind === "thinking_delta") this.#emit({ type: "thinking", delta });
				return;
			}
			case "tool_execution_start": {
				const { started, path } = callStart(this.#spec, event.toolCallId, event.toolName, event.args ?? {});
				this.#calls.set(event.toolCallId, { output: "", ...(path !== undefined && { path }) });
				this.#emit(started);
				return;
			}
			case "tool_execution_update": {
				const output = textOf(event.partialResult?.content);
				const call = this.#calls.get(event.toolCallId);
				if (call && output.length > call.output.length && output.startsWith(call.output)) {
					this.#emit({ type: "tool_output", call: event.toolCallId, delta: output.slice(call.output.length) });
					call.output = output;
				}
				return;
			}
			case "tool_execution_end": {
				const path = this.#calls.get(event.toolCallId)?.path;
				this.#calls.delete(event.toolCallId);
				this.#emit(callEnd(this.#start.cwd, event.toolCallId, path, event.result ?? {}, event.isError ?? false));
				const todos = plan(event.toolName, event.result ?? {}, event.isError ?? false);
				if (todos) this.#emit(todos);
				return;
			}
			case "compaction_start":
			case "auto_compaction_start":
			case "manual_compaction_start":
				this.#compacting = true;
				this.#emit({ type: "compaction", phase: "start" });
				return;
			case "compaction_end":
			case "auto_compaction_end":
			case "manual_compaction_end": {
				this.#compacting = false;
				const failed =
					event.errorMessage ?? (event.aborted ? `${this.#spec.name} stopped the compaction` : undefined);
				this.#emit({
					type: "compaction",
					phase: "end",
					...(event.result?.summary && { summary: event.result.summary }),
					...(event.result?.tokensBefore !== undefined && { tokensBefore: event.result.tokensBefore }),
					...(failed && { failed }),
				});
				return;
			}
			case "auto_retry_start":
				this.#emit({
					type: "retry",
					attempt: event.attempt,
					of: event.maxAttempts,
					message: event.errorMessage ? errorSentence(event.errorMessage) : `${this.#spec.name} tries again`,
				});
				return;
			case "prompt_result": {
				if (!turn || this.#spec.endsAt !== "prompt_result" || event.id !== turn.request) return;
				const status = event.error?.httpStatus;
				if (status === 429) {
					this.#emit({
						type: "rate_limited",
						message: event.error?.message ?? `${this.#spec.name} is rate limited`,
					});
					turn.reason = "limit";
				} else if (status === 401 || status === 403) {
					this.#emit({ type: "signed_out", message: event.error?.message ?? `${this.#spec.name} is signed out` });
					turn.reason = "signed_out";
				}
				await this.#settle(
					turn,
					event.status === "aborted" ? "stopped" : event.status === "error" ? "failed" : undefined,
					event.error?.message,
				);
				return;
			}
			case "available_commands_update":
				this.#emit({ type: "commands" });
				return;
			case "subagent_lifecycle": {
				const { payload } = event;
				if (payload.status === "started") {
					this.#subagents.set(payload.index, payload.id);
					this.#emit({
						type: "subagent_start",
						id: payload.id,
						name: payload.agent,
						...(payload.description && { task: payload.description }),
						...(payload.parentToolCallId && { call: payload.parentToolCallId }),
					});
					return;
				}
				this.#subagents.delete(payload.index);
				this.#emit({
					type: "subagent_end",
					id: payload.id,
					status: payload.status === "completed" ? "done" : payload.status === "aborted" ? "stopped" : "failed",
				});
				return;
			}
			case "subagent_progress": {
				const id = this.#subagents.get(event.payload.index);
				const { progress } = event.payload;
				if (!id) return;
				this.#emit({
					type: "subagent_progress",
					id,
					...(progress.lastIntent && { summary: progress.lastIntent }),
					...(progress.currentTool && { tool: progress.currentTool }),
					...(progress.tokens !== undefined && { tokens: progress.tokens }),
					...(progress.toolCount !== undefined && { toolUses: progress.toolCount }),
				});
				return;
			}
			case "agent_settled":
				if (turn && this.#spec.endsAt === "agent_settled") await this.#settle(turn, undefined, undefined);
				return;
			case "agent_end":
				// A run of steers that no prompt began ends where omp says it yielded.
				if (turn && !turn.request && event.yielded && this.#spec.endsAt === "prompt_result") {
					await this.#settle(turn, undefined, undefined);
				}
				return;
		}
	}

	/** Ends the turn with what the conversation fills now; `reason` and `error` override what the replies told. */
	async #settle(turn: Turn, reason: TurnEndReason | undefined, error: string | undefined): Promise<void> {
		let cursor: string | undefined;
		try {
			const client = this.#open();
			const usage = decode(piStats, await client.request({ type: "get_session_stats" }), "stats").contextUsage;
			if (usage) {
				this.#emit({
					type: "usage",
					...(usage.tokens != null && { contextTokens: usage.tokens }),
					contextWindow: usage.contextWindow,
				});
			}
			const state = decode(piState, await client.request({ type: "get_state" }), "state");
			this.#tellTitle(state.sessionName);
			// It wrote the turn's entries as they came: its file holds the whole turn now, the inputs it took last.
			const { saved } = this.#spec;
			if (state.sessionFile && saved) {
				cursor = await saved.cursor(state.sessionFile);
				const entries = turn.taken.length > 0 ? await saved.inputs(state.sessionFile, turn.taken.length) : [];
				if (entries.length === turn.taken.length) {
					turn.taken.forEach((id, at) => {
						const entry = entries[at];
						if (entry) this.#emit({ type: "input_entry", id, entry });
					});
				}
			}
		} finally {
			// The turn ends whatever the stats did. Steers it did not take answer no, once the agent holds none of them.
			const left = this.#steers.splice(0);
			try {
				if (left.length > 0 && this.#client) await this.#spec.dropQueue(this.#client);
			} finally {
				for (const steer of left) steer.resolve(false);
				this.#endTurn(turn.stopping ? "stopped" : (turn.reason ?? reason ?? "done"), error ?? turn.error, cursor);
			}
		}
	}

	/** Tells the conversation's name when it has one not told yet. */
	#tellTitle(name: string | undefined): void {
		if (name === undefined || name === this.#title) return;
		this.#title = name;
		this.#emit({ type: "title", title: name });
	}

	#endTurn(reason: TurnEndReason, error: string | undefined, cursor?: string): void {
		const turn = this.#turn;
		if (!turn) return;
		this.#turn = undefined;
		for (const request of this.#asks.keys()) {
			this.#emit({ type: "request_closed", request });
			this.answer(request, { type: "cancel" });
		}
		this.#calls.clear();
		turn.life.end(
			reason,
			error ?? (turn.life.running ? undefined : `${this.#spec.name} ended before it took the prompt`),
			cursor,
		);
	}
}
