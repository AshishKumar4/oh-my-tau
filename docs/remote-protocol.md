# Remote protocol

This is how a client talks to the service of one computer: the iPhone app, Home, and the desktop apps. Sessions and terminals live on the computer. A client shows them and passes on what the user does.

Each message is one JSON object. `packages/coding-agent/test/remote/fixtures` holds a recorded example of every frame, from a real `omp remote stdio`; `record.ts` there records them again.

## Transports

| Transport | How | Who may connect |
| --- | --- | --- |
| Paired | TLS WebSocket of `omp remote serve`, see [Remote access](remote.md) | A phone paired at the computer |
| This computer | `omp remote stdio`: stdin and stdout, one JSON per line | Whoever can start the command |
| SSH | `ssh -T <host> omp remote stdio` | Whoever can log in |

Over SSH, the login shell finds `omp` through its `PATH`. Keys, agents, jump hosts and `~/.ssh/config` are SSH's business.

`omp remote stdio` ends at once when its stdin ends; a stop, a hangup or a lost stdout end it the same way. The windows its views sized get their size back first, and nothing is left behind.

## The first frame

```json
{"t":"ready","name":"workstation","v":1,"features":["terminals"],"home":"/home/me"}
```

`name` is the computer's name. A client uses only the features named in `features`; `terminals` stands for the terminals and their screens. `home` is the user's home folder there: a client may show paths as `~/…`, and sends them back absolute. On the paired transport, `ready` follows the handshake.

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

## Terminals

A client that wants the terminals of the computer asks once. Clients that never ask, such as the iPhone app, never get them.

| Request | Answer |
| --- | --- |
| `{op:"terminals"}` | Every terminal: `Terminal[]`. From then on `{t:"terminals", changed?, gone?}` tells what differs |
| `{op:"terminal", do:"start", cwd}` | `{terminal}`: a shell in `cwd`, in a tmux session of its own |
| `{op:"terminal", do:"rename", terminal, name}` | `{}` |
| `{op:"terminal", do:"close", terminal, panes:[{id, pid}]}` | `{}`; refused unless the window has exactly these panes, each still with this process |
| `{op:"terminal", do:"bindings", terminal}` | The user's prefix and key table, of the tmux server of `terminal` |
| `{op:"terminal", do:"command", pane:{id, pid}, command}` | `{}` once tmux ran one command of the key table on the pane, through the view of it this client has open |

```
Terminal = { id, server, group, index, name?, command?, cwd, activeAt, layout, panes: [{ id, pid, tty, active }] }
```

A terminal is a tmux window. `server` names its tmux server, a word without meaning to clients; it changes when that server starts again. Each server has its own sessions and keys: two servers can both have a session `0`. `group` is the tmux session on that server, and `index` the window's number there. `name` is there only when a person named the window. `command` is what runs in its active pane; it is absent while the shell waits. `layout` is tmux's `#{window_layout}`. A session belongs to the pane with the same `tty`.

A pane is always named with its process, `{id, pid}`, also in `view`. tmux keeps a pane's id when another program takes it over (`respawn-pane`), so the service compares both in the same tmux command that closes, types or runs: what the user asked about is what ends.

While a client follows the terminals, the service reads them once a second, and only then. A change reaches the client within about a second, also when the user works in tmux itself. A new terminal, a rename, a split or a closed window goes out within 150 ms of the reading that found it. A change of `activeAt` alone goes out every 5 seconds at most.

The service does not attach to tmux to hear of changes: tmux would show an attached client as `(attached)` and count it in `#{session_attached}`, and its leaving could end a session that has `destroy-unattached` on.

`bindings` answers:

```json
{"prefix":"C-a","prefix2":"C-b","repeatTime":500,"keys":[{"key":"%","command":"split-window -h","repeat":false}]}
```

Keys and commands are as `tmux list-keys -T prefix` prints them. A key bound with `-r` repeats within `repeatTime` ms.

`command` takes a command as `bindings` gives it, such as `split-window -h -c "#{pane_current_path}"`. The service puts the pane in as its target, since tmux takes none from where a command runs, and runs it in the same step that checks the pane is still the one listed, as typing does. `new-window` goes into the pane's tmux session. A command that needs tmux itself is refused with a sentence saying so: more than one command, one with commands inside it (`{ … }`), one that names a target of its own (such as `select-window -t :3`), or one tmux refuses with the pane as its target. Moving between windows, choosing, renaming, copy mode and zoom are the client's own.

## Screens

A client shows a pane without a terminal emulator of its own. The service keeps the screen, equal to tmux cell by cell, and sends what changed, never the program's bytes. A slow network shows the newest screen, not a backlog.

### Opening and closing

| Frame | Meaning |
| --- | --- |
| `{v, op:"view", pane:{id, pid}, columns, rows, sizes}` | Opens a view; `v` is the client's name for it, a string or a number, new for each view |
| `{v, ack:n}` | The client has step `n` |
| `{v, input:[...]}` | What the user does, in order (below) |
| `{v, size:[columns, rows]}` | The room changed |
| `{v, sizes:true}` | Gives the window the size of the room again |
| `{v, close:true}` | Closes the view. It has no answer. What was typed before still reaches the pane, also when the view closes before its first step, once the pane shows as the one named |
| `{id, op:"lines", v, from, to}` | History lines `[from, to)`, at most 500: `{rows, styles?}` |

`pane` is a pane of a terminal, with the `pid` the list gave. A pane that runs another program by now ends the view with `changed`.

With `sizes:false` the view only looks: nothing of the user's changes, and the pane keeps its size. With `sizes:true`, `columns` x `rows` is the size of the whole window, as Home gives it when the user goes in: the window takes it, and gets its own size and layout back once the last view that sized it closes. The latest view that asked has the window. This holds between services too, Home and `omp remote` on the same computer. A view that lost the window goes on as one that only looks and hears `sizes:false`; `{v, sizes:true}` takes it back.

### Steps

`{v, n, ...}` is one step of the screen. `n` counts from 1. Only what changed is in it. A client applies its parts in this order:

| Part | Meaning |
| --- | --- |
| `size: [columns, rows]` | The pane's size. The screen is blank after it, and every row that is not comes in the same step |
| `scroll: k` | The screen moved up by `k` rows, 1 to `rows`; the `k` rows at the bottom are blank. On the normal screen the rows that left are history now, numbered from the old `top` on, exactly as they were. On the alternate screen only the screen moved |
| `styles: {"3": style}` | Styles that come now, before their first use |
| `rows: [[y, runs, wrapped?], ...]` | Rows that changed. `wrapped` is `true` when the row goes on from the row above it |
| `cursor: [y, x, shape, visible]` | `shape` is DECSCUSR 0 to 6, the odd ones blinking. `x` may equal the columns: the next character wraps |
| `modes: {mouse?, alternate?, title?}` | Whole, whenever a part changed. `mouse` is `click`, `drag` or `any`; none means the program wants no mouse |
| `lines: [first, top]` | The numbers of the oldest history line kept and of the first row of the screen |
| `clip: text` | The program copied this, as tmux would pass it on (`set-clipboard`) |
| `bell: true` | The program rang the bell |
| `sizes: true \| false` | This view has the window's size now, or lost it |
| `end: reason` | `closed`, `changed`, or a sentence for the user. Nothing follows |

The service sends the next step once fewer than two are on the way, with everything that changed meanwhile, and never more than 60 a second. Steps of a view come in order; acknowledge each one.

### Rows and styles

`runs` is `[text, style?, text, style?, ...]`. A number after a text is the style of that text; a text without one has style 0, which is plain. A string is one cell per code point. An array of strings is one cell per element, for cells of several code points, such as `e` with U+0301, a flag or joined emoji. The service says where cells begin: a client never counts widths itself. Cells past the last run are blank in style 0.

```
style = { f?, b?, u?, a?, l?, w? }
```

| Key | Meaning |
| --- | --- |
| `f`, `b`, `u` | Text, background and underline color: an index of the 256, or `"#rrggbb"`. None is the terminal's own |
| `a` | Letters: `b` bold, `d` dim, `i` italic, `u` underline, `r` reverse, `s` strikethrough, `o` overline, `k` blink, `h` hidden |
| `l` | The kind of underline: 2 double, 3 curly, 4 dotted, 5 dashed. With `u` alone it is single |
| `w` | `2`: each cell of the text is two columns wide |

```json
{"v":"a","n":4,"styles":{"7":{"f":2,"a":"b"},"8":{"w":2}},"rows":[[3,["$ ","ls",7," ",["é"],"日本",8]]],"cursor":[3,9,0,true]}
```

### History

History lines have numbers. `lines` tells which exist, `[first, top)`, and `{op:"lines"}` reads them. A number is never used again for other content: when tmux wraps the history anew, at a new size, on leaving the alternate screen or after it paused a pane that wrote too fast, the history gets numbers past all old ones, and what a client kept below `first` is gone.

### Input

| Item | Meaning |
| --- | --- |
| `{t:"text"}` | Typed text, as it is |
| `{k:"S-Enter"}` | A key by its tmux name: `C-`, `M-` and `S-` before a name such as `Enter`, `BSpace`, `Up`, `PPage`, `F5`, or one character. Other names are dropped |
| `{p:"pasted"}` | Pasted text; it is bracketed if the program asked for that |
| `{m:[action, button, y, x, mods]}` | The mouse on cell `x`, `y` of the pane. `action` is `press`, `release`, `move` or `drag`; `button` is `left`, `middle`, `right`, `wheel-up`, `wheel-down`, `wheel-left`, `wheel-right` or `none`; `mods` holds `S`, `M`, `C`. The program gets it only as it asked for the mouse |

Input reaches only this pane, and only while it runs what the list showed. tmux encodes keys the way the program asked. Selecting and copying is the client's: it has the lines, and `wrapped` tells which belong together.
