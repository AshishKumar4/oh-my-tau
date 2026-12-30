/**
 * What an agent client (Antigravity CLI) keeps itself, as it gets it on every request: the history before its own
 * latest reply ({@link SessionManager.setReaderHeldThrough}). The client's reconciliation decides what of it to read:
 * nothing while its conversation continues, the anchor after a restart, a bounded brief when it starts over. So
 * these messages skip conversion and the provider transforms, which would read all of them on every request, and
 * each is read only when the client reads it: converted then, and redacted on every read, never kept. A message
 * whose payload stays on disk stays there until then and leaves memory again after.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { convertMessageToLlm } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { Message } from "@oh-my-pi/pi-ai";
import { setMessageOrigin } from "@oh-my-pi/pi-ai/utils/message-version";

/** Fields of a held message that are read through its conversion and redaction; the rest are the message's own. */
const READ_FIELDS: ReadonlySet<PropertyKey> = new Set(["content", "providerPayload", "attribution", "details"]);

export class HeldHistory {
	/** One view per message, so the client recognizes it from request to request. */
	readonly #views = new WeakMap<AgentMessage, Message>();
	readonly #convert: (messages: AgentMessage[]) => Message[];
	readonly #redact: (messages: Message[]) => Message[];

	/**
	 * `convert` is the session's conversion of messages that stay in memory, `redact` its redaction of what leaves
	 * the process.
	 */
	constructor(convert: (messages: AgentMessage[]) => Message[], redact: (messages: Message[]) => Message[]) {
		this.#convert = convert;
		this.#redact = redact;
	}

	/** `held` as the client gets it. */
	messages(held: readonly AgentMessage[]): Message[] {
		const out: Message[] = [];
		for (const message of held) {
			const view = this.#view(message);
			if (view) out.push(view);
			else out.push(...this.#redact(this.#convert([message])));
		}
		return out;
	}

	/**
	 * A view of a reply or tool result, whose payload may stay on disk: its own fields as they are, its payload
	 * converted and redacted on each read. It cannot be written: a held message is the session's.
	 */
	#view(message: AgentMessage): Message | undefined {
		if (message.role !== "assistant" && message.role !== "toolResult") return undefined;
		const known = this.#views.get(message);
		if (known) return known;
		const read = (): Message => {
			const converted = convertMessageToLlm(message);
			return this.#redact(converted ? [converted] : [message])[0] ?? message;
		};
		const view = new Proxy(message, {
			get: (target, key) => (READ_FIELDS.has(key) ? Reflect.get(read(), key) : Reflect.get(target, key)),
			set: () => false,
			defineProperty: () => false,
			deleteProperty: () => false,
		});
		setMessageOrigin(view, message);
		this.#views.set(message, view);
		return view;
	}
}
