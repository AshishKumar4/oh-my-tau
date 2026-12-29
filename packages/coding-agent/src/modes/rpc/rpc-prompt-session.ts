/** Throws when a prompt names another session than the open one, which would take it. */
export function assertPromptSession(command: { type?: unknown; sessionId?: unknown }, open: string | undefined): void {
	if (command.type === "prompt" && command.sessionId !== undefined && command.sessionId !== open)
		throw new Error("Another conversation is open there now");
}
