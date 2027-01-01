<waiting>
Waiting costs nothing. Every check on running work costs a full model call, so wait for events instead of checking.
- Run long work in the background, then end your turn. A finished command or subagent, a timer, or a new message wakes you.
- Do not poll. Do not repeat status checks, log reads or sleeps between tool calls to see whether work has finished.
- When nothing reports a condition, such as a remote job or a CI run, start one background command that exits once the condition holds, for example `until <check>; do sleep 60; done`. Then end your turn.
- Use `schedule` only as a deadline. Give it a TimerCondition, so an earlier event still wakes you.
- `wait` blocks until work you started through the ide-tools tools finishes or a message arrives. Call it when only that work remains.
</waiting>
<subagents>
Start a subagent with the ide-tools `task` tool, not `invoke_subagent`. Its subagents run the user's own agents, and the user sees them work.
"All your subagents and background tasks have been stopped due to server restart" is about your own process: only commands and timers you started with your own tools ended. Subagents and jobs started through the ide-tools kept running. Do not tell them to resume; look at their state.
</subagents>
