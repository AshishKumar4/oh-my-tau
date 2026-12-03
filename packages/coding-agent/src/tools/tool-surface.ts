/**
 * The session's tool surface, decided in one place: which enabled tools present top-level, which
 * mount as `bash` commands (or ride ToolSearch deferred), which bind to `eval`, and which the
 * model sees directly once Code Mode narrows the set. Side-effect free: session construction and
 * every later reconfiguration project the same inputs here, then commit the result themselves.
 */
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ToolSearchSurface } from "../harness/capture";
import { isEvalNamespaceTool } from "../mcp/eval-namespaces";
import type { CodeModeResolution } from "../session/code-mode";
import { SPECIAL_TOOL_NAMES, specialToolApplies } from "./special-tools";
import { deferredToolPresentation, isMountableAsToolCommand } from "./tool-commands";
import { defersUnderToolSearch } from "./tool-search";

export interface SelectedTool {
	readonly name: string;
	readonly tool: AgentTool;
}

export interface ToolSurfaceInput {
	/** Enabled tools in presentation order, special tools excluded. */
	readonly selected: readonly SelectedTool[];
	/** A tool-command state exists, so deferred tools have somewhere to mount. */
	readonly toolCommands: boolean;
	/** A tool that can run tool commands is still registered. */
	readonly commandHost: boolean;
	/** The served ToolSearch surface; undefined keeps deferred tools `bash` commands. */
	readonly toolSearch: ToolSearchSurface | undefined;
	/** The model the surface is presented to. */
	readonly model: Model | undefined;
	readonly codeMode: CodeModeResolution;
	/** Explicitly requested tools stay top-level instead of mounting. */
	readonly isPinned: (name: string) => boolean;
	/** `mcp.evalNamespaces`: MCP tools present as `eval` namespace methods while `eval` is enabled. */
	readonly bindsMcpToEval: boolean;
	readonly planModeEnabled: boolean;
	/** The registered special tool `name`, as presented; undefined when it is not registered. */
	readonly special: (name: string) => AgentTool | undefined;
}

export interface ToolSurface {
	/** Tools presented top-level before Code Mode narrows them, special tools included. */
	readonly topLevel: readonly SelectedTool[];
	/** Tools mounted as `bash` commands, or deferred behind ToolSearch. */
	readonly mounted: ReadonlySet<string>;
	/** MCP tools reached as `eval` namespace methods. */
	readonly evalBound: ReadonlySet<string>;
	/** Mountable tools left top-level because no transport runs them. */
	readonly transportDemoted: ReadonlySet<string>;
	/** `bash` runs tool commands: the mounted tools and, where they apply, the special tools. */
	readonly commandTransport: boolean;
	/** The mounted tools ride ToolSearch, which joins the top-level tools. */
	readonly searchesDeferred: boolean;
	/** Names declared to the model: the top-level set, narrowed by Code Mode to its keep-set. */
	readonly direct: ReadonlySet<string>;
}

/** Project the enabled tools onto their presentation. */
export function projectToolSurface(input: ToolSurfaceInput): ToolSurface {
	const { selected, toolSearch, codeMode } = input;
	const commandTransport =
		toolSearch === undefined &&
		input.toolCommands &&
		input.commandHost &&
		selected.some(({ name }) => name === "bash");
	const evalBound = new Set(
		input.bindsMcpToEval && selected.some(({ name }) => name === "eval")
			? selected.filter(({ tool }) => isEvalNamespaceTool(tool)).map(({ name }) => name)
			: [],
	);
	const mountEligible = selected.filter(
		({ name, tool }) =>
			input.toolCommands &&
			!evalBound.has(name) &&
			!input.isPinned(name) &&
			(toolSearch ? defersUnderToolSearch(tool, toolSearch) : isMountableAsToolCommand(tool)),
	);
	// Code Mode reaches demoted tools through the eval bridge, so nothing mounts while it narrows the
	// direct surface; a client that owns the prompt gets every tool directly.
	const presentsDirectly =
		codeMode.active || deferredToolPresentation(input.model, toolSearch !== undefined) === "direct";
	const mounts = !presentsDirectly && (commandTransport || toolSearch !== undefined);
	const mounted = new Set(mounts ? mountEligible.map(({ name }) => name) : []);
	const transportDemoted = new Set(
		mounts || presentsDirectly || toolSearch !== undefined ? [] : mountEligible.map(({ name }) => name),
	);
	const topLevel = selected.filter(({ name }) => !mounted.has(name) && !evalBound.has(name));
	const sessionTools = topLevel.map(({ tool }) => tool);
	const specials = [...SPECIAL_TOOL_NAMES].flatMap(name => {
		const tool = input.special(name);
		return tool && specialToolApplies(name, { tools: sessionTools, planModeEnabled: input.planModeEnabled })
			? [{ name, tool }]
			: [];
	});

	if (!codeMode.active) {
		// Without a running command transport the special tools are top-level tools of their own.
		const specialsTopLevel = !commandTransport || presentsDirectly ? specials : [];
		const withSpecials = [...topLevel, ...specialsTopLevel];
		return {
			topLevel: withSpecials,
			mounted,
			evalBound,
			transportDemoted,
			commandTransport,
			searchesDeferred: toolSearch !== undefined && mounted.size > 0,
			direct: new Set(withSpecials.map(({ name }) => name)),
		};
	}
	// Under Code Mode the special tools keep exactly one transport. Where `bash` runs tool commands they
	// are its commands, never declarations of their own (the captured Codex surface has none of them),
	// and `bash` stays direct while plan approval or a staged preview needs it, as `write` once carried
	// xd:// devices. Without that transport they are declared directly: nothing else could settle them.
	const direct = new Set(topLevel.filter(({ name }) => codeMode.directToolNames.has(name)).map(({ name }) => name));
	const transportNeeded = input.planModeEnabled || sessionTools.some(tool => tool.deferrable === true);
	if (commandTransport && transportNeeded) direct.add("bash");
	const specialsDirect = commandTransport ? [] : specials;
	for (const { name } of specialsDirect) direct.add(name);
	return {
		topLevel: [...topLevel, ...specialsDirect],
		mounted,
		evalBound,
		transportDemoted,
		commandTransport,
		searchesDeferred: false,
		direct,
	};
}
