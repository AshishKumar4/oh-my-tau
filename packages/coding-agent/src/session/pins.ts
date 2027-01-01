/**
 * What the user pinned for a session: text that stands word for word in the context of its main agent and of every
 * agent working for it, whatever compacts or hands over the conversation around it.
 *
 * One file beside the session holds the pins (`PinBoard`), and every agent of the session reads it. Before each model call an agent compares what its context shows
 * with what is pinned ({@link pinsDue}): one rule for a new pin, a removed one, a compaction, a provider's own
 * compaction and a new subagent.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createCustomMessage, PINS_MESSAGE_TYPE } from "@oh-my-pi/pi-agent-core/compaction";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import pinsTemplate from "../prompts/system/pins.md" with { type: "text" };
import { contextLostAt } from "./user-words";
import { type ConversationRecord, ConversationSorter, conversationEntryMessage } from "./conversation";
import type { CustomMessage } from "./messages";
import type { Pin } from "./pin-board";
import type { SessionEntry } from "./session-entries";
import { localMinute } from "./time-window";

/** The most tokens all pins of a session take together: every agent of the session carries them at all times. */
export const PINS_TOKENS = 8_000;

/** What the agent last answered the user on `branch`: what a pin without a text of its own pins. */
export function newestAnswer(branch: readonly SessionEntry[]): string | undefined {
	const sorter = new ConversationSorter();
	const answers: ConversationRecord[] = [];
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		const message = conversationEntryMessage(entry, true);
		const record = message && sorter.add(entry.id, message);
		if (record?.kind === "answer") answers.push(record);
		// Whom an answer answered is settled by what came before it.
		const answer = answers.find(candidate => candidate.to === "user" && candidate.text);
		if (answer) return answer.text;
	}
	return undefined;
}

/** The pins as the model reads them; with none, that nothing is pinned any more. */
export function renderPins(pins: readonly Pin[]): string {
	return prompt.render(pinsTemplate, { pins: pins.map(pin => ({ text: pin.text, when: localMinute(pin.at) })) });
}

/**
 * The message that brings `messages` in line with `pins`; undefined when the context already shows them. It no longer
 * does when the provider's own client compacted after the newest pins it was sent: its newest reply says so, as every
 * request brings the pins back right after one, or `lost` says it just did.
 */
export function pinsDue(
	messages: readonly AgentMessage[],
	pins: readonly Pin[],
	redact: (text: string) => string,
	lost = false,
): CustomMessage | undefined {
	const shownAt = messages.findLastIndex(
		message => message.role === "custom" && message.customType === PINS_MESSAGE_TYPE,
	);
	if (shownAt < 0 && pins.length === 0) return undefined;
	const shown = messages[shownAt];
	const content = redact(renderPins(pins));
	if (shown?.role === "custom" && shown.content === content) {
		// That nothing is pinned any more needs no second telling.
		if (pins.length === 0) return undefined;
		const reply = messages.findLastIndex(message => message.role === "assistant");
		if (!lost && !(reply > shownAt && contextLostAt(messages[reply]))) return undefined;
	}
	return createCustomMessage(PINS_MESSAGE_TYPE, content, false, undefined, new Date().toISOString(), "agent");
}
