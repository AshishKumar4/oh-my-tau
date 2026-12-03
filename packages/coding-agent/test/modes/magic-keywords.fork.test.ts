import { describe, expect, it } from "bun:test";
import { renderOrchestrateNotice, renderWorkflowNotice } from "@oh-my-pi/pi-coding-agent/modes/magic-keywords";

/** Workflow-notice inputs with every eval backend on and no per-call models. */
const WORKFLOW_BASE = {
	taskBatch: true,
	scoutAvailable: true,
	evalTools: true,
	py: true,
	js: true,
	freshAgents: false,
	perCallModel: false,
};

describe("keyword notices under Claude Code", () => {
	// A 2.1.284 surface: `task` is presented as Agent and, with no TaskOutput in
	// its place, `wait` as itself.
	const toolRefs = {
		task: "Agent",
		read: "Read",
		write: "Write",
		edit: "Edit",
		bash: "Bash",
		eval: "eval",
		wait: "wait",
	};
	const tools = ["read", "task", "edit", "write", "bash", "todo", "eval", "wait"];

	it("name the presented tools", () => {
		const orchestrate = renderOrchestrateNotice({ tools, toolRefs });
		expect(orchestrate).toContain("`Agent` subagents");
		expect(orchestrate).toContain("launch all parallel `Agent` subagents in one message");
		expect(orchestrate).toContain("git via `Bash`");
		expect(orchestrate).toContain("Blocked with nothing else to do? Use `wait`.");
		for (const omp of ["`edit`", "`write`", "`bash`", "undefined"]) {
			expect(orchestrate).not.toContain(omp);
		}
		expect(orchestrate).toContain("10. Right-size offload: `Agent` only for substantial");
		expect(orchestrate).toContain("- `Agent` Target/Change/Acceptance scaffolding");
		expect(orchestrate).not.toContain("`task`");
		const workflow = renderWorkflowNotice({ ...WORKFLOW_BASE, toolRefs });
		expect(workflow).toContain("call the `wait` tool");
		expect(workflow).not.toContain("end your turn");
		// An unrendered tool name shows as `undefined` in backticks; prose may say "undefined".
		expect(workflow).not.toContain("`undefined`");
	});

	it("tell a session with no wait tool to end its turn", () => {
		const noWait = { task: "Agent", read: "Read", write: "Write", edit: "Edit", bash: "Bash", eval: "eval" };
		const orchestrate = renderOrchestrateNotice({ tools: tools.filter(tool => tool !== "wait"), toolRefs: noWait });
		expect(orchestrate).not.toContain("`wait`");
		const workflow = renderWorkflowNotice({ ...WORKFLOW_BASE, toolRefs: noWait });
		expect(workflow).toContain("end your turn: results arrive as notifications");
		expect(workflow).not.toContain("`wait`");
	});

	it("name TaskOutput where it stands in for wait", () => {
		const withTaskOutput = { ...toolRefs, wait: "TaskOutput" };
		const orchestrate = renderOrchestrateNotice({ tools, toolRefs: withTaskOutput });
		expect(orchestrate).toContain("Blocked with nothing else to do? Use `TaskOutput`.");
		const workflow = renderWorkflowNotice({ ...WORKFLOW_BASE, toolRefs: withTaskOutput });
		expect(workflow).toContain("call the `TaskOutput` tool");
	});

	it("keep the native text when no refs are given", () => {
		const orchestrate = renderOrchestrateNotice({ tools });
		expect(orchestrate).toContain("Blocked with nothing else to do? Use `wait`.");
		expect(orchestrate).toContain("`task` subagents");
		expect(orchestrate).toContain("10. Right-size offload: `task` only for substantial");
		expect(orchestrate).toContain("- `task` Target/Change/Acceptance scaffolding");
		expect(renderWorkflowNotice(WORKFLOW_BASE)).toContain("Leave `eval` and call the `wait` tool");
	});
});
