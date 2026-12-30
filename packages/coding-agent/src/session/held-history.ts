/**
 * What an agent client (Antigravity CLI) keeps itself, as it gets it on every request: the history before its own
 * latest reply ({@link SessionManager.setReaderHeldThrough}). The client's reconciliation decides what of it to read:
 * nothing while its conversation continues, the anchor after a restart, a bounded brief when it starts over. So
 * these messages skip conversion and the provider transforms, which would read all of them on every request, and
 * each is read only when the client reads it: from a detached copy of its line when its payload stays on disk,
 * converted then and redacted on every read, nothing of it kept.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { convertMessageToLlm } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { Message } from "@oh-my-pi/pi-ai";
import { setMessageOrigin } from "@oh-my-pi/pi-ai/utils/message-version";
import { collectMessageRegexSecretValues, obfuscateMessages } from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { detachedMessage } from "./cold-history";

/** A held message whose role conversion keeps, one message for one. */
function keepsItsRole(message: AgentMessage): message is Extract<AgentMessage, Message> {
	return (
		message.role === "user" ||
		message.role === "developer" ||
		message.role === "assistant" ||
		message.role === "toolResult"
	);
}
/** Fields of a held message that are read through its conversion and redaction; the rest are the message's own. */
const READ_FIELDS: ReadonlySet<PropertyKey> = new Set(["content", "providerPayload", "attribution", "details"]);

export class HeldHistory {
	/** One view per message, so the client recognizes it from request to request. */
	readonly #views = new WeakMap<AgentMessage, Message>();
	/** Held messages whose pattern-matched secret values are in {@link conversationValues}. */
	readonly #scanned = new WeakSet<AgentMessage>();
	readonly #convert: (messages: AgentMessage[]) => Message[];
	readonly #obfuscator: () => SecretObfuscator | undefined;
	/**
	 * The values secret patterns match in the conversation the client gets: what it holds, gathered once per message
	 * from its line, and what each request sends besides. Every redaction of it labels them as one, so a label
	 * never spells a value another message reveals.
	 */
	readonly conversationValues = new Set<string>();

	/** `convert` is the session's conversion of messages that stay in memory; `obfuscator` its redaction's. */
	constructor(convert: (messages: AgentMessage[]) => Message[], obfuscator: () => SecretObfuscator | undefined) {
		this.#convert = convert;
		this.#obfuscator = obfuscator;
	}

	/**
	 * Redact what a request sends besides what the client holds, which it reads afterwards: its values join the
	 * conversation's first.
	 */
	redactSent(messages: Message[]): Message[] {
		const obfuscator = this.#patternObfuscator();
		if (obfuscator)
			for (const value of collectMessageRegexSecretValues(obfuscator, messages)) this.conversationValues.add(value);
		return this.#redact(messages);
	}

	#redact(messages: Message[]): Message[] {
		const obfuscator = this.#obfuscator();
		return obfuscator?.hasSecrets() ? obfuscateMessages(obfuscator, messages, this.conversationValues) : messages;
	}

	/** The obfuscator, while it redacts and a secret is a pattern whose values it must find first. */
	#patternObfuscator(): SecretObfuscator | undefined {
		const obfuscator = this.#obfuscator();
		return obfuscator?.obfuscates() && obfuscator.hasRegexSecrets() ? obfuscator : undefined;
	}

	/** `held` as the client gets it. */
	messages(held: readonly AgentMessage[]): Message[] {
		for (const message of held) this.#scan(message);
		const out: Message[] = [];
		for (const message of held) {
			const view = this.#view(message);
			if (view) out.push(view);
			else out.push(...this.#redact(this.#convert([message])));
		}
		return out;
	}

	#scan(message: AgentMessage): void {
		if (this.#scanned.has(message)) return;
		const obfuscator = this.#patternObfuscator();
		if (!obfuscator) return;
		for (const value of collectMessageRegexSecretValues(obfuscator, this.#converted(message))) {
			this.conversationValues.add(value);
		}
		this.#scanned.add(message);
	}

	/** `message` converted from a detached copy, so a payload on disk stays there. */
	#converted(message: AgentMessage): Message[] {
		if (message.role !== "assistant" && message.role !== "toolResult") return this.#convert([message]);
		const converted = convertMessageToLlm(detachedMessage(message));
		return converted ? [converted] : [];
	}

	/**
	 * A view of a message the client reads as it is (a turn, a reply, a tool result; a reply's or result's payload
	 * may stay on disk): its own fields as they are, its payload converted and redacted on each read, when the
	 * request has gathered the secret values of all it sends. It cannot be written: a held message is the session's.
	 */
	#view(message: AgentMessage): Message | undefined {
		if (!keepsItsRole(message)) return undefined;
		const known = this.#views.get(message);
		if (known) return known;
		const read = (): Message | undefined => this.#redact(this.#converted(message))[0];
		const view = new Proxy(message, {
			get: (target, key) => (READ_FIELDS.has(key) ? Reflect.get(read() ?? target, key) : Reflect.get(target, key)),
			set: () => false,
			defineProperty: () => false,
			deleteProperty: () => false,
		});
		setMessageOrigin(view, message);
		this.#views.set(message, view);
		return view;
	}
}
