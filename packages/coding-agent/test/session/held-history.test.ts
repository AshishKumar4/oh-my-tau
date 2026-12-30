import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { convertMessageToLlm } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { Message } from "@oh-my-pi/pi-ai";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { HeldHistory } from "@oh-my-pi/pi-coding-agent/session/held-history";

/** A plain secret whose friendly label reads as the `tok_abc123` value the pattern protects. */
const tokCollision = () =>
	new SecretObfuscator([
		{ type: "plain", content: "OTHERSECRET", friendlyName: "TOKABC123" },
		{ type: "regex", content: "tok_[a-z0-9]+" },
	]);

const convert = (messages: AgentMessage[]): Message[] =>
	messages.flatMap(message => {
		const converted = convertMessageToLlm(message);
		return converted ? [converted] : [];
	});

describe("held history's redaction", () => {
	const carries: AgentMessage = { role: "user", content: "this message carries OTHERSECRET", timestamp: 1 };
	const reveals: AgentMessage = { role: "user", content: "this message reveals tok_abc123", timestamp: 2 };

	it.each([
		{
			name: "what the client holds reveals a value the request's own message is labelled after",
			held: reveals,
			sent: carries,
		},
		{ name: "what the request sends reveals a value a held message is labelled after", held: carries, sent: reveals },
	])("labels one conversation as one: $name", ({ held, sent }) => {
		const obfuscator = tokCollision();
		const history = new HeldHistory(convert, () => obfuscator);
		// The request is assembled first; the client reads what it holds afterwards.
		const views = history.messages([held]);
		const redacted = history.redactSent(convert([sent]));
		const conversation = JSON.stringify([
			...views.map(view => view.content),
			...redacted.map(message => message.content),
		]);

		expect(conversation).not.toContain("OTHERSECRET");
		expect(conversation).not.toContain("tok_abc123");
		expect(conversation).not.toContain("TOKABC123_");
		const restored = obfuscator.deobfuscate(conversation);
		expect(restored).toContain("OTHERSECRET");
		expect(restored).toContain("tok_abc123");
	});
});
