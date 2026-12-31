"""Writes conversation.json: a made-up conversation, as the computer's hub sends its entries, with every kind of thing
the apps read in it: prompts with pictures, thoughts, texts in Markdown of every block, steps of every kind with their
results (Windows line ends, trailers, cut output, failures), waits, questions, agents, notices, failures again and
again, a stop, a compaction and a change of model. Nothing in it is anyone's: it is written here."""
import json

entries, n = [], 0
def at(): return f"2026-12-30T10:{n // 60:02d}:{n % 60:02d}.000Z"
def add(entry):
    global n
    n += 1
    entry.setdefault("id", f"e{n:03d}")
    entry.setdefault("parentId", entries[-1]["id"] if entries else None)
    entry.setdefault("timestamp", at())
    entries.append(entry)
    return entry["id"]
def user(text, images=0):
    content = [{"type": "text", "text": text}] + [{"type": "image", "data": "", "mimeType": "image/png"}] * images
    add({"type": "message", "message": {"role": "user", "content": content, "timestamp": 0}})
def assistant(*blocks, stop="toolUse", error=None, cost=0.0123):
    message = {"role": "assistant", "content": list(blocks), "model": "m", "stopReason": stop, "timestamp": 0, "tokens": 10}
    if cost: message["cost"] = cost
    if error: message["errorMessage"] = error
    add({"type": "message", "message": message})
def think(text): return {"type": "thinking", "thinking": text}
def say(text): return {"type": "text", "text": text}
def call(id, name, **arguments): return {"type": "toolCall", "id": id, "name": name, "arguments": arguments}
def result(id, name, text, error=False, tail=None, elided=None, details=None):
    block = {"type": "text", "text": text}
    if tail is not None: block.update(tail=tail, elided=elided)
    message = {"role": "toolResult", "toolCallId": id, "toolName": name, "content": [block], "isError": error}
    if details: message["details"] = details
    add({"type": "message", "message": message})
def notice(**notice): add({"type": "custom_message", "customType": "notice", "notice": notice})

MARKDOWN = """# A heading

Some **bold** and `code` words, a [link](https://example.com).

## Smaller

- one
  - nested two
- three

1. first
2. second

> A quote
> over two lines

```swift
let pool = try await sharedPool() // once
```

```e.
weird label
```

```bash
cd /tmp && ls -la --color
```

| file | before | after |
|---|---:|---:|
| a.ts | 12 s | 0.4 s |

---

The end."""

# 1. A prompt with pictures; thoughts; a step of each kind; a short answer.
user("Fix the retry bug, please.", images=2)
assistant(think("Look at the client first."), call("c1", "bash", command="git status", intent="See what changed"))
result("c1", "bash", "On branch main\r\nnothing to commit\r\n\r\n[exit code 0]\r\n", details={"ms": 120, "exitCode": 0})
assistant(call("c2", "read", path="src/client.ts"), call("c3", "grep", pattern="retry", path="src"))
result("c2", "read", "export function retry() {}\n", details={"language": "typescript", "totalLines": 1})
result("c3", "grep", "src/client.ts:1:retry\n", details={"matchCount": 1})
assistant(say("The client retries without a key."), call("c4", "edit", path="src/client.ts", oldText="a", newText="b"))
result("c4", "edit", "Edited.", details={"diff": "-a\n+b", "added": 1, "removed": 1})
assistant(call("c5", "bash", command="bun test"), call("c6", "web_search", query="idempotency keys"))
result("c5", "bash", "1 fail\n" + "x" * 50, error=True, tail="the end of it\n[took 4s]\n", elided=120, details={"exitCode": 1})
result("c6", "web_search", "found it")
assistant(say(MARKDOWN), stop="stop")
# 2. A long turn: many texts, some long, a wait that waited for nothing, a wait that failed, a question, an agent.
user("Now make every test pass.")
for i in range(7):
    text = (f"Step {i}: " + "a reasonable explanation of what happens next. " * (2 if i % 3 else 12)).strip()
    assistant(say(text), call(f"w{i}", "bash", command=f"echo {i}"))
    result(f"w{i}", "bash", f"{i}\n")
assistant(call("j1", "job", poll=["bg_1"]), call("j2", "wait", seconds=5))
result("j1", "job", "done")
result("j2", "wait", "timed out", error=True)
assistant(call("q1", "ask_question", question="Which one?"))
result("q1", "ask_question", "the first")
assistant(call("a1", "task", agent="explore", tasks=[{"id": "A"}, {"id": "B"}]))
result("a1", "task", "two agents ran", details={"agents": [{"id": "A"}, {"id": "B"}]})
assistant(call("m1", "irc", to="peer", message="hello"))
result("m1", "irc", "sent")
assistant(call("t1", "todo_write", ops=[]), call("r1", "recall", query="x"), call("o1", "unknown_tool"))
result("t1", "todo_write", "ok")
# A todo whose task is no text says its op; a folder's path ends in "/".
assistant(call("t2", "todo_write", task={"content": "x"}, op="init"), call("r2", "read", path="docs/guide/"))
result("t2", "todo_write", "ok")
result("r2", "read", "a folder")
result("r1", "recall", "nothing")
result("o1", "unknown_tool", "?")
notice(jobs=[{"id": "bg_1", "type": "bash", "status": "completed", "label": "build"}, {"id": "t_1", "type": "task", "status": "completed", "label": "explore"}])
notice(**{"from": "peer", "message": "Thanks."})
assistant(say("All tests pass now."), stop="stop")
# Markdown while it is still being written, and lists, quotes and tables of every kind.
assistant(say("""## Plan
Two *steps*:
- first
  goes on
  1. nested

| a | b |
|---|:-:|
| 1 | 2 |

```swift
let x = 1"""), stop="stop")
assistant(say("""1. One
   ```sh
   ls
   ```
   - deeper
2. Two

> [!NOTE]
> Mind
> this

| Name | Count |
| --- | ---: |
| `a \\| b` | 12<br>13 |"""), stop="stop")
# Some models number their calls from zero in each reply: each keeps its own result.
assistant(call("call_0", "bash", command="one"))
result("call_0", "bash", "first")
assistant(call("call_0", "bash", command="stopped"))
assistant(call("call_0", "bash", command="two"))
result("call_0", "bash", "second")
# 3. Failures again and again with news between, a stop, a compaction, a change of model.
user("Once more.")
assistant(say(""), stop="error", error="overloaded", cost=0)
notice(**{"from": "peer", "message": "still there?"})
assistant(say(""), stop="error", error="overloaded", cost=0)
assistant(say("Half"), stop="aborted")
add({"type": "compaction", "summary": "What happened so far."})
add({"type": "model_change", "model": "m2"})
assistant(think("Thinking while it runs."), call("z1", "bash", command="sleep 1"))

with open("conversation.json", "w") as out:
    json.dump(entries, out, indent=1, ensure_ascii=False)
print(len(entries), "entries")
