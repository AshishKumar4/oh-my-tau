/** MCP tools' call names as Omoi Agent's card reads them. */

/**
 * The call name of the MCP server `server`'s tool `tool` as Omoi Agent names its own, `mcp__<server>_<tool>`: its card
 * takes the server up to the first `_`, so the server's own underscores become dashes.
 */
export function mcpToolName(server: string, tool: string): string {
	return `mcp__${server.replaceAll("_", "-")}_${tool}`;
}
