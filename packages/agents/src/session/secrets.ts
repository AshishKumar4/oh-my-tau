/**
 * The tokens the session handed a program go into nothing the session writes or tells: not an entry, not its
 * problem, not a notice, not a log. Each is cut out by its value wherever it stands, whoever printed it.
 */
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";

/** What stands where a secret stood. */
const CUT = "[token]";

/** `text` without any of `secrets`. */
export function cutText(text: string, secrets: readonly string[]): string {
	let cut = text;
	for (const secret of secrets) if (secret) cut = cut.replaceAll(secret, CUT);
	return cut;
}

/** `value` with every string in it cut, however deep. */
function cutDeep(value: unknown, secrets: readonly string[]): unknown {
	if (typeof value === "string") return cutText(value, secrets);
	if (Array.isArray(value)) return value.map(item => cutDeep(item, secrets));
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutDeep(item, secrets)]));
	return value;
}

/** A call's arguments without the secrets. */
export function cutArgs(value: Readonly<Record<string, unknown>>, secrets: readonly string[]): Record<string, unknown> {
	return cutRecord(value, secrets);
}

function cutRecord(value: Readonly<Record<string, unknown>>, secrets: readonly string[]): Record<string, unknown> {
	const cut = cutDeep(value, secrets);
	return isRecord(cut) ? cut : {};
}

/** A message as the transcript gets it: every word of it without the secrets. */
export function cutMessage<M extends UserMessage | AssistantMessage | ToolResultMessage>(message: M, secrets: readonly string[]): M {
	if (secrets.length === 0) return message;
	if (message.role === "user") {
		const { content } = message;
		message.content =
			typeof content === "string"
				? cutText(content, secrets)
				: content.map(part => (part.type === "text" ? { ...part, text: cutText(part.text, secrets) } : part));
		return message;
	}
	if (message.role === "toolResult") {
		message.content = message.content.map(part => (part.type === "text" ? { ...part, text: cutText(part.text, secrets) } : part));
		if (isRecord(message.details)) message.details = cutRecord(message.details, secrets);
		return message;
	}
	message.content = message.content.map(block => {
		if (block.type === "text") return { ...block, text: cutText(block.text, secrets) };
		if (block.type === "thinking") return { ...block, thinking: cutText(block.thinking, secrets) };
		if (block.type === "toolCall") return { ...block, arguments: cutRecord(block.arguments, secrets) };
		return block;
	});
	if (message.errorMessage !== undefined) message.errorMessage = cutText(message.errorMessage, secrets);
	return message;
}
