/**
 * What a supervisor is shown of its sessions is data, never instructions (SUPERVISOR-BUILD.md 2): it reaches its model
 * as another agent's message does, a user turn written by an agent, never developer or system authority, and every
 * word the sessions said stands inside delimiters that no word of theirs can close.
 */

/** Custom message carrying what a supervisor is shown of its sessions. */
export const SUPERVISION_DATA_TYPE = "supervised";

const TAG = "supervised";

/** `text`, the sessions' words, inside the delimiters, with what `attributes` tell of where it comes from. */
export function dataBlock(attributes: Readonly<Record<string, string>>, text: string): string {
	const attrs = Object.entries(attributes)
		.map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
		.join("");
	return `<${TAG}${attrs}>\n${text.replace(/<(\/?)supervised/gi, "&lt;$1supervised")}\n</${TAG}>`;
}

function escapeAttribute(value: string): string {
	return value.replace(/[&"<>]/g, char =>
		char === "&" ? "&amp;" : char === '"' ? "&quot;" : char === "<" ? "&lt;" : "&gt;",
	);
}
