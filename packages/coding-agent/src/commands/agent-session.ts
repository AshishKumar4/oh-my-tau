/** A session of another coding agent, which the service starts in a window of its own and the apps open. */
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { agentSessionHelp as commandHelp } from "../cli/command-help";

export default class AgentSession extends Command {
	static description = commandHelp.description;

	static args = {
		agent: Args.string({ description: "The agent: codex, claude, agy, pi, omp", required: true }),
	};

	static flags = {
		resume: Flags.string({ description: "Go on with this saved session of the agent" }),
	};

	static examples = ["omp agent-session codex", "omp agent-session claude --resume <session id>"];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(AgentSession);
		if (!args.agent) throw new Error("Name the agent: omp agent-session <agent>");
		const { runAgentSession } = await import("@oh-my-pi/agents/session/run");
		await runAgentSession({ agent: args.agent, resume: flags.resume });
	}
}
