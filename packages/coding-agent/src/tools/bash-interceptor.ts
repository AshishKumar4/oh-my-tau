/** Bash intent interceptor: blocks shell patterns (`grep`, `cat`, …) that a dedicated tool should handle. */
import {
	extractFlatShellCommandSegments,
	tokenizeShellSegments,
	withoutLeadingEnvironmentAssignments,
} from "./shell-tokenize";
import { prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import {
	type BashInterceptorRule,
	cfgBashInterceptorEnabled,
	cfgBashInterceptorPatterns,
	DEFAULT_BASH_INTERCEPTOR_RULES,
} from "../exec/settings";
import { harnessToolRefs } from "../harness/manifest";

export interface InterceptionResult {
	/** If true, the bash command should be blocked */
	block: boolean;
	/** Error message to return instead of executing */
	message?: string;
	/** Suggested tool to use instead */
	suggestedTool?: string;
}

/**
 * What a rule message renders against; see {@link BashInterceptorRule}. A type
 * alias, not an interface, so it satisfies the renderer's indexable context.
 */
export type InterceptorMessageData = {
	/** Names the session presents its tools under (`toolRefs`). */
	toolRefs: Readonly<Record<string, string>>;
	/** Bash takes omp's own schema: its native wording (service `name`, `proc://`) applies. */
	nativeBash: boolean;
	/** A harness Bash schema whose `run_in_background` is live: the managed alternative to name. */
	backgroundField: boolean;
};

/** omp's own Bash under omp's own tool names: the wording every rule message had before templating. */
const NATIVE_MESSAGE_DATA: InterceptorMessageData = {
	toolRefs: harnessToolRefs(undefined),
	nativeBash: true,
	backgroundField: false,
};

/**
 * A rule message rendered for the presented surface. A message without template
 * syntax (every custom rule written before templating) passes through
 * untouched, as does one that fails to render.
 */
function renderRuleMessage(message: string, data: InterceptorMessageData): string {
	if (!message.includes("{{")) return message;
	try {
		return prompt.render(message, data);
	} catch {
		return message;
	}
}

function interceptionCandidates(command: string): string[] {
	const candidates = [command.trim()];
	for (const segment of extractFlatShellCommandSegments(command)) {
		// A stage reading piped stdin cannot be replaced by any dedicated tool.
		if (segment.pipedStdin) continue;
		candidates.push(segment.text);
		const withoutAssignments = withoutLeadingEnvironmentAssignments(segment.text);
		if (withoutAssignments) candidates.push(withoutAssignments);
	}
	return candidates;
}

/** Check whether a bash command matches a rule whose suggested tool is available. */
export function checkBashInterception(
	command: string,
	availableTools: string[],
	rules: BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
	originalCommand = command,
	messageData: InterceptorMessageData = NATIVE_MESSAGE_DATA,
): InterceptionResult {
	const candidates = interceptionCandidates(command);
	for (const rule of rules) {
		if (!availableTools.includes(rule.tool)) continue;
		let regex: RegExp;
		try {
			regex = new RegExp(rule.pattern, rule.flags ?? "");
		} catch {
			continue;
		}
		for (const candidate of candidates) {
			// A configured global or sticky regex carries state across calls.
			regex.lastIndex = 0;
			if (!regex.test(candidate)) continue;
			return {
				block: true,
				message: `Blocked: ${renderRuleMessage(rule.message, messageData)}\n\nOriginal command: ${originalCommand}`,
				suggestedTool: rule.tool,
			};
		}
	}
	return { block: false };
}

/**
 * The interceptor's message for a shell command, or undefined when it may run. Checks both the raw
 * command and `command` (after a leading `cd … &&`); commands led by a session tool command pass,
 * and a `managed` run drops rules redirecting to `bash`.
 */
export function bashInterception(
	settings: Settings,
	rawCommand: string,
	command: string,
	managed: boolean,
	toolNames: string[],
	toolCommands: ReadonlySet<string>,
	messageData?: InterceptorMessageData,
): string | undefined {
	if (!cfgBashInterceptorEnabled.get(settings)) return undefined;
	// A managed run (a named service, a background job, a monitor) is the form the `bash` rules steer toward.
	const rules = cfgBashInterceptorPatterns.get(settings).filter(rule => !managed || rule.tool !== "bash");
	for (const commandToCheck of rawCommand === command ? [command] : [rawCommand, command]) {
		const first = tokenizeShellSegments(commandToCheck)[0]?.[0];
		if (first !== undefined && toolCommands.has(first)) continue;
		const interception = checkBashInterception(commandToCheck, toolNames, rules, rawCommand, messageData);
		if (interception.block) return interception.message ?? "Command blocked";
	}
	return undefined;
}
