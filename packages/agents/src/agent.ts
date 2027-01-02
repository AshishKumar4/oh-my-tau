/**
 * What one coding agent is to the session process: a program (Codex, Claude Code, agy, pi, another omp) that keeps
 * its own conversation, spoken to through its wire and told here in omp's words. The session writes the transcript,
 * keeps the line of the user's messages and serves the apps; an agent runs turns and reports them, in order.
 *
 * What an agent cannot do it says in {@link AgentCapabilities}, and the session does without it: no steering means a
 * message waits for the end of the turn. Nothing is emulated in a way that could lose or repeat words.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";

/** `codex`, `claude`, `agy`, `pi`, `omp`, or the name of another ACP agent. */
export type AgentKind = string;

export interface AgentCapabilities {
	/** Input reaches a running turn between two model calls. */
	readonly steer: boolean;
	/** A saved conversation goes on by its id after the program or the session process started again. */
	readonly resume: boolean;
	/** A conversation can be copied up to one of its turns into a new one; the old one stays as it is. */
	readonly fork: boolean;
	/** A conversation can go back to one of its turns, dropping those after it. */
	readonly rewind: boolean;
	/** The user's messages may carry images. */
	readonly images: boolean;
	/** The model can change between turns: {@link Agent.models} lists them. */
	readonly models: boolean;
	/** The effort can change between turns: each model lists its efforts. */
	readonly efforts: boolean;
	/**
	 * The conversation goes on in another account's home: every home sees the same conversations. Without it, an
	 * account that reached its limit ends the session's turn instead of moving it.
	 */
	readonly movesAccounts: boolean;
	/** It compacts its conversation when asked: {@link Agent.compact}. */
	readonly compact: boolean;
	/** It has a plan mode: {@link AgentMode.plan} takes effect. */
	readonly plan: boolean;
	/** It asks permission for what it does: {@link AgentMode.approval} takes effect. */
	readonly approvals: boolean;
}

/** A slash command of the agent's own, as it offers it. */
export interface AgentCommand {
	/** Without its slash: `review`. */
	readonly name: string;
	readonly description?: string;
	/** A skill, or a prompt of the user's; a command of the program's own without it. */
	readonly kind?: "skill" | "prompt";
}

/** A model as the agent offers it. */
export interface AgentModel {
	/** What {@link Agent.configure} takes. */
	readonly id: string;
	readonly name: string;
	/** The efforts it takes, lowest first; empty when it has no choice. */
	readonly efforts: readonly string[];
	readonly defaultEffort?: string;
	readonly images: boolean;
	/** The agent's own default. */
	readonly isDefault: boolean;
}

/**
 * How the session lets the agent work. `yolo` allows everything without asking; `ask` puts each permission the
 * agent asks for to the user. `plan`: the agent's own plan mode, where it has one.
 */
export interface AgentMode {
	readonly approval: "yolo" | "ask";
	readonly plan: boolean;
}

export interface AgentSettings {
	readonly model?: string;
	readonly effort?: string;
	readonly mode: AgentMode;
}

/** What starts an agent: the program on one account, in one folder. */
export interface AgentStart {
	readonly cwd: string;
	/**
	 * The folder of the account the program runs on (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, agy's home); the program's
	 * own default without one.
	 */
	readonly home?: string;
	/** Every event, in the order the agent reported it, from the start until {@link Agent.close}. */
	readonly onEvent: (event: AgentEvent) => void;
	/**
	 * The account of Omoi Agent the program runs on, when it runs on one and not on its own sign-in. Omoi Agent's store
	 * renews the token; the program never sees the refresh token. The token goes nowhere else: no log, argv or file
	 * but the one the program reads it from.
	 */
	readonly credentials?: AgentCredentials;
}

export interface AgentCredentials {
	/**
	 * The access token of the account of Omoi Agent's `provider` (`anthropic`, `openai-codex`) the session picked for
	 * this turn and its model; asking again does not pick anew. Undefined when Omoi Agent keeps no account of it, and
	 * the program runs on its own sign-in; it throws when Omoi Agent keeps some and serves none now (all held or set
	 * aside): then the program sends nothing. `refused`: the token the provider just refused; the answer is then a
	 * renewed one or another account's, never it.
	 */
	oauthToken(provider: string, refused?: string): Promise<string | undefined>;
	/**
	 * The key of Omoi Agent's `provider` (`opencode-go`, `google`) the session picked for this turn and its model, as
	 * {@link oauthToken} picks a sign-in: undefined where Omoi Agent keeps no account of it, throwing where it keeps
	 * some and serves none now.
	 */
	apiKey(provider: string): Promise<string | undefined>;
}

/** One message of the user, or of whoever speaks in the user's place (a supervisor, `/reground`). */
export interface AgentInput {
	/**
	 * The message's number. It goes to the program where its protocol takes an id of the client's, so that the
	 * conversation itself tells whether the message arrived ({@link AgentConversation.inputs}).
	 */
	readonly id: string;
	readonly text: string;
	readonly images?: readonly ImageContent[];
}

/** An input the saved conversation holds, as the program tells it. */
export interface HeldInput {
	/** The number it was sent with, where the program keeps it. */
	readonly id?: string;
	/**
	 * The program's own record of it in its saved conversation: Claude's record uuid, pi's entry id, Codex's item id.
	 * Stable across readings: one typed again after the user went back is another entry.
	 */
	readonly entry?: string;
	/** The record `entry` was copied from, where the program made the conversation as a copy of another. */
	readonly origin?: string;
	/** Its words; empty for pictures alone. */
	readonly text: string;
	/** How many pictures it carries, where it carries any. */
	readonly images?: number;
}

/**
 * The program answered that it does not take an input, in these words (`message`), and its conversation holds
 * nothing of it: a limit, a message too long. Not for a program that ended: that one may hold the input.
 */
export class Refused extends Error {
	constructor(words: string) {
		super(words);
		this.name = "Refused";
	}
}

export interface Agent {
	readonly kind: AgentKind;
	/** The name people know it by: "Codex", "Claude Code". */
	readonly name: string;
	readonly capabilities: AgentCapabilities;
	/**
	 * Starts a new conversation, or goes on with `conversation`, and answers its id, with the model and effort it runs
	 * on. Events of the conversation come from here on.
	 */
	open(conversation: string | undefined, settings: AgentSettings): Promise<AgentConversation>;
	/**
	 * Starts a turn with `input`. Resolves once the agent took it: `turn_start` and `input` came before. Rejects when it
	 * did not take it: with {@link Refused} where the program answered so, its conversation holding nothing of it.
	 */
	prompt(input: AgentInput): Promise<void>;
	/**
	 * Puts `input` into the running turn. True once the agent took it (`input` came before); false when no turn runs
	 * or the turn ends first, and then the input was not taken; rejects with {@link Refused} where the program answered
	 * that it does not take it. Only with {@link AgentCapabilities.steer}.
	 */
	steer(input: AgentInput): Promise<boolean>;
	/**
	 * Stops the running turn; its `turn_end` with `stopped` follows. A prompt still being prepared (its token asked
	 * for, the program started again) goes nowhere: its {@link prompt} rejects, and nothing reached the program.
	 * Nothing when neither runs.
	 */
	stop(): Promise<void>;
	/** The user's answer to a `question` or a `permission` it asked. */
	answer(request: string, reply: AgentReply): void;
	/** Model, effort and mode for the next turn; the running turn keeps its own. */
	configure(settings: AgentSettings): Promise<void>;
	/** The models the account offers now. Only with {@link AgentCapabilities.models}. */
	models(): Promise<readonly AgentModel[]>;
	/** Its own slash commands, prompts and skills the user can send as `/name`; empty where it tells none. */
	commands(): Promise<readonly AgentCommand[]>;
	/** Compacts the conversation now; `compaction` events follow. Only with {@link AgentCapabilities.compact}. */
	compact(): Promise<void>;
	/**
	 * A new conversation holding `conversation` up to `turn`, else all its program finished of it. It need not be
	 * open here, and a program that has it open elsewhere goes on undisturbed; this agent stays as it was. Only with
	 * {@link AgentCapabilities.fork}. `model`: the one the session runs the conversation on, as
	 * {@link AgentSettings.model}: the account the copy is made on is its provider's where the program keeps none yet.
	 */
	fork(conversation: string, turn?: string, model?: string): Promise<string>;
	/** Drops every turn after `turn`. Only with {@link AgentCapabilities.rewind}. */
	rewind(turn: string): Promise<void>;
	/** Stops the program. The conversation stays where the agent keeps it. */
	close(): Promise<void>;
}

export interface AgentConversation {
	readonly id: string;
	readonly model?: string;
	readonly effort?: string;
	/**
	 * The last inputs the conversation holds, oldest first: at least those of its last turn. The session reads in them
	 * whether a message sent before a crash arrived. Undefined when the program tells none: such a message stands in
	 * doubt, and the user decides.
	 */
	readonly inputs?: readonly HeldInput[];
	/**
	 * How many inputs of the conversation come before the first of {@link inputs}: 0 when they are all of it;
	 * undefined when the program cannot tell. It places each input, so that one without a number is known by its place.
	 */
	readonly inputsFrom?: number;
}

/** The omp tool a call stands for, so that it gets that tool's card: `bash`, `read`, `edit`, `write`, `grep`, `find`, `web_search`, `fetch`; else the agent's own name. */
export interface AgentToolCall {
	readonly tool: string;
	readonly args: Readonly<Record<string, unknown>>;
}

export interface FileChange {
	readonly path: string;
	readonly kind: "add" | "delete" | "update";
	/** A unified diff of the change. */
	readonly diff: string;
	/** Where an update moved the file. */
	readonly movedTo?: string;
}

export interface TodoItem {
	readonly text: string;
	readonly status: "pending" | "in_progress" | "completed";
}

export interface Question {
	readonly id: string;
	/** A short title. */
	readonly header?: string;
	readonly question: string;
	readonly options: readonly { readonly label: string; readonly description?: string }[];
	/** More than one option may be chosen. */
	readonly multiple: boolean;
	/** An answer of the user's own words is welcome beside the options. */
	readonly other: boolean;
	/** The answer is a secret (a password): it is not shown again. */
	readonly secret: boolean;
}

export type AgentReply =
	| { readonly type: "answers"; readonly answers: Readonly<Record<string, readonly string[]>> }
	| { readonly type: "allow"; readonly always: boolean }
	| { readonly type: "deny" }
	/** The user did not answer: the session ended, or the turn stopped. */
	| { readonly type: "cancel" };

export interface TokenUse {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly reasoning?: number;
}

/** One limit of the account: how much of it is used, and when it starts anew. */
export interface AgentLimit {
	readonly label: string;
	readonly usedPercent: number;
	/** Epoch ms. */
	readonly resetsAt?: number;
	/** Its window, in minutes. */
	readonly windowMinutes?: number;
}

/** Work of a subagent: its `subagent_start` id. Absent for the agent's own. */
interface OfSubagent {
	readonly subagent?: string;
}

/** Why a turn ended. */
export type TurnEndReason =
	/** The agent finished its answer. */
	| "done"
	/** {@link Agent.stop}, or the user stopped it in the agent's own window. */
	| "stopped"
	/** The model's output reached its limit. */
	| "length"
	/** The account's limit was reached: see `rate_limited`. */
	| "limit"
	/** The account is signed out: see `signed_out`. */
	| "signed_out"
	| "failed";

export type AgentEvent =
	/** A turn began, the agent's id of it; a turn started in the agent's own window too. */
	| { readonly type: "turn_start"; readonly turn: string }
	/**
	 * The agent took the input of {@link Agent.prompt} or {@link Agent.steer} with this id: what follows comes after it.
	 * `position`: its place among the conversation's inputs as the program counts them (0-based, as
	 * {@link AgentConversation.inputsFrom} counts), where it counts them; absent for a command that leaves no input
	 * in the conversation, and where the program keeps the id instead.
	 */
	| {
			readonly type: "input";
			readonly id: string;
			readonly position?: number;
			/** Its record in the program's saved conversation (see {@link HeldInput.entry}), where the agent knows it now. */
			readonly entry?: string;
	  }
	/** The record in the program's saved conversation of the input `id` it took, learned after it told `input`. */
	| { readonly type: "input_entry"; readonly id: string; readonly entry: string }
	/** The agent's own commands changed: {@link Agent.commands} tells them anew. */
	| { readonly type: "commands" }
	/** The conversation's title as the agent names it; a name the user gave stays. */
	| { readonly type: "title"; readonly title: string }
	/** Input the session did not send: typed in the agent's own window; read back, any input of the conversation. */
	| {
			readonly type: "user_message";
			readonly text: string;
			readonly images?: readonly ImageContent[];
			/** Its place among the conversation's inputs, as `input` tells it. */
			readonly position?: number;
			/** Read back: the id it was sent with, where the program keeps it. */
			readonly id?: string;
			/** Read back: its record in the program's saved conversation (see {@link HeldInput.entry}). */
			readonly entry?: string;
			/** Read back: the record it was copied from (see {@link HeldInput.origin}). */
			readonly origin?: string;
	  }
	| ({ readonly type: "text"; readonly delta: string } & OfSubagent)
	| ({ readonly type: "thinking"; readonly delta: string } & OfSubagent)
	/** A call begins; `call` is the agent's id of it. */
	| ({ readonly type: "tool_start"; readonly call: string } & AgentToolCall & OfSubagent)
	/** Output of a running call, appended to what it had. */
	| ({ readonly type: "tool_output"; readonly call: string; readonly delta: string } & OfSubagent)
	| ({
			readonly type: "tool_end";
			readonly call: string;
			/** The whole output; what `tool_output` told is replaced by it. */
			readonly output: string;
			readonly isError: boolean;
			readonly exitCode?: number;
			/** Files the call changed, each with its diff. */
			readonly changes?: readonly FileChange[];
			/** What a web search found. */
			readonly sources?: readonly { readonly title: string; readonly url: string }[];
			/** Pictures the call put out: one it looked at, or made. */
			readonly images?: readonly ImageContent[];
	  } & OfSubagent)
	/** The agent's plan, whole, as it stands now. */
	| { readonly type: "plan"; readonly todos: readonly TodoItem[] }
	/** Questions for the user; {@link Agent.answer} takes the answers. */
	| { readonly type: "question"; readonly request: string; readonly questions: readonly Question[] }
	/** The agent asks to be let do something; {@link Agent.answer} takes `allow` or `deny`. */
	| {
			readonly type: "permission";
			readonly request: string;
			/** The call it is for, when it named one. */
			readonly call?: string;
			/** `plan`: leave plan mode and carry out {@link plan}; a denial keeps plan mode, to revise it. */
			readonly action: "command" | "edit" | "fetch" | "plan" | "other";
			/** What it wants to do, in one line: the command, the file. */
			readonly title: string;
			readonly reason?: string;
			/** The whole plan, in markdown, for `plan`. */
			readonly plan?: string;
	  }
	/** A question or a permission was settled without the user: the turn ended, or another client answered. */
	| { readonly type: "request_closed"; readonly request: string }
	/** What the conversation fills of the model's window now, and what the model calls since the last one spent. */
	| {
			readonly type: "usage";
			readonly contextTokens?: number;
			readonly contextWindow?: number;
			readonly spent?: TokenUse;
			/** US dollars spent since the last `usage`, where the program tells it. */
			readonly cost?: number;
	  }
	/** The agent compacts its conversation: it began, or it ended, with what it tells of it. */
	| { readonly type: "compaction"; readonly phase: "start" }
	| {
			readonly type: "compaction";
			readonly phase: "end";
			/** What the agent kept of what came before, where it tells. */
			readonly summary?: string;
			/** The context it held before, in tokens, where it tells. */
			readonly tokensBefore?: number;
			/** Why it did not compact; absent when it did. */
			readonly failed?: string;
	  }
	| {
			readonly type: "subagent_start";
			readonly id: string;
			readonly name?: string;
			readonly task?: string;
			readonly model?: string;
			/** The call that started it. */
			readonly call?: string;
	  }
	/** What a running subagent does now; each field as it stands, absent when unknown. */
	| {
			readonly type: "subagent_progress";
			readonly id: string;
			readonly summary?: string;
			readonly tool?: string;
			readonly tokens?: number;
			readonly toolUses?: number;
	  }
	| {
			readonly type: "subagent_end";
			readonly id: string;
			readonly status: "done" | "failed" | "stopped";
			readonly output?: string;
	  }
	| { readonly type: "limits"; readonly limits: readonly AgentLimit[] }
	/** The account reached a limit. `until`: epoch ms when it starts anew, when known. */
	| { readonly type: "rate_limited"; readonly message: string; readonly until?: number }
	| { readonly type: "signed_out"; readonly message: string }
	/** The program failed to reach its model and tries again by itself: the `attempt`th try, of `of` where it tells. */
	| { readonly type: "retry"; readonly attempt: number; readonly of?: number; readonly message: string }
	/** Something the user should know that is none of the above: a warning. */
	| { readonly type: "notice"; readonly level: "info" | "warning" | "error"; readonly message: string }
	| {
			readonly type: "turn_end";
			readonly turn: string;
			readonly reason: TurnEndReason;
			readonly error?: string;
			/**
			 * Where the program's saved conversation stands once this turn ended, as its history's `after` takes it (see
			 * `SavedSource.history`); absent where the program keeps none or cannot tell.
			 */
			readonly cursor?: string;
	  }
	/** The program ended by itself. Nothing follows. */
	| { readonly type: "exit"; readonly error?: string };

/** What each agent module exports: it starts the program and answers the agent once it can take a conversation. */
export type StartAgent = (start: AgentStart) => Promise<Agent>;
