# Remote protocol

This is how a client talks to the service of one computer: the iPhone app, Home, and the desktop apps. Sessions and terminals live on the computer. A client shows them and passes on what the user does.

Each message is one JSON object.

## Transports

| Transport | How | Who may connect |
| --- | --- | --- |
| Paired | TLS WebSocket of `omp remote serve`, see [Remote access](remote.md) | A phone paired at the computer |
| This computer | `omp remote stdio`: stdin and stdout, one JSON per line | Whoever can start the command |
| SSH | `ssh -T <host> omp remote stdio` | Whoever can log in |

Over SSH, the login shell finds `omp` through its `PATH`. Keys, agents, jump hosts and `~/.ssh/config` are SSH's business.

`omp remote stdio` ends at once when its stdin ends, and leaves nothing behind.

## The first frame

```json
{"t":"ready","name":"workstation","v":1,"features":[]}
```

`name` is the computer's name. A client uses only the features named in `features`. On the paired transport, `ready` follows the handshake.

## Sessions

These frames come to every client without being asked:

| Frame | Meaning |
| --- | --- |
| `{t:"sessions", sessions}` | Every live session, right after `ready` |
| `{t:"sessions", changed?, gone?}` | What differs since: whole sessions in `changed`, pids in `gone` |
| `{t:"sessions", theme:{dark?, light?}}` | The names of the user's terminal themes |

A session (`HubSession` in `src/remote/hub.ts`) has its `pid`, `status` (`asking`, `working`, `idle`), the question it waits on, what it does now, and its `tty`. A session belongs to the terminal pane with the same `tty`.

## Requests

A request has an `id` of the client's choice and an `op`. The answer is `{t:"result", id, data}` or `{t:"result", id, error}`, where `error` is a sentence for the user.

| Request | Answer |
| --- | --- |
| `{op:"usage"}`, `{op:"recent"}`, `{op:"settings"}` | Usage, recent folders and sessions, settings |
| `{op:"stats", range?}` | Statistics of `24h`, `7d`, `30d` or `all` |
| `{op:"start", cwd, sessionId?}` | A new session in `cwd`, or the saved one resumed: `{pid, window}` |
| `{op:"end", pid}` | `{}`; the session saves and ends |
| `{op:"answer", pid, response}` | `{}`; the answer to the question the session asks |
| `{op:"set", setting, value}` | `{}`; `value` `null` resets it |
| `{op:"hold" \| "use" \| "unblock", provider, credentialId, ...}` | `{}`; accounts |

## Open sessions

| Frame | Meaning |
| --- | --- |
| `{op:"open", pid}` | The client follows the session |
| `{s:pid, f:frame}` | Both ways: the session's own [follow](rpc.md#following-a-session) frames and commands |
| `{op:"close", pid}` | The client stops following it. It has no answer |
| `{t:"closed", pid}` | The session ended, or could not be opened |
