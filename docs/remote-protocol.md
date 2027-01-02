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

A client is gone only once all it held is settled: what it had typed has reached its panes, and the windows it sized have their size back. A phone has one connection on the paired transport, the one it opened last: a newer one, as after a change of networks, ends the older one and is let in at once, but what it asks waits until all the older one held is through. So what was typed through the old connection reaches a pane before anything typed through the new one, and a size the old one took is given back before the new one takes it. `omp remote serve` ends only after every client is settled, also one whose connection was gone before.

Over `omp remote stdio` the same holds once the client says it answers pings: it sends `{op:"pong", n:0}`, and from then on the service sends `{t:"ping", n}` among its frames, which the client answers with `{op:"pong", n}` as it reads each. So over ssh on a slow line a word, a keystroke's screen or an answer waits no longer than on the paired transport, whatever ssh's buffers would hold. A client that never says so gets every frame as it comes, at the pace of the pipe.

A frame the paired transport cannot take any more, as of a phone that reads nothing for long while much is said, ends the connection: what followed would build on what the phone never got. The phone connects again and gets everything anew.

What the service sends a paired phone waits in the service, not in the network, and goes in the order that serves the user. About one and a half round trips of it are on the way at a time: the service pings the phone over the WebSocket, and the phone's pong, which comes after every byte before the ping, tells the round trip and what the line delivers. A phone that answers no ping within 5 seconds gets everything as it comes. Frames keep their order within a session (its `closed` with it), within a view, within the list, and within the answers with the changes of the terminals, which build on the answer to `terminals`. Nothing goes before a session's `closed` that was sent after it. Across those, a small frame (under 4 KB) goes before large ones, changes of the list and of the terminals go after small frames and before large ones, and sessions opened `later` go last. A change of the list or of the terminals that still waits takes in the next one, the newer state winning, so on a slow line those lines come less often. So a keystroke's screen, an answer or a word of a reply never waits behind pages still crossing a slow line.

## The first frame

```json
{"t":"ready","name":"workstation","v":1,"features":["terminals","input-stream","folders","supervise","accounts","agents","files","pins"],"home":"/home/me","machine":"5b2c…"}
```

`name` is the computer's name. A client uses only the features named in `features`; `terminals` stands for the terminals and their screens, `input-stream` for the one stream of what a client does in them ([below](#one-stream)), `accounts` for adding accounts, `agents` for starting other agents than Omoi Agent, `files` for the computer's [files](#files), `pins` for dropping what is [pinned](#open-sessions), `pictures` for [pictures](#pictures) as small as they show. `machine` is the same for this user of this computer under every name and address, and another for any other: what a client keeps of the computer's files it keeps under it. `home` is the user's home folder there: a client may show paths as `~/…`, and sends them back absolute. On the paired transport, `ready` follows the handshake.

## Sessions

These frames come to every client without being asked:

| Frame | Meaning |
| --- | --- |
| `{t:"sessions", sessions}` | Every live session, right after `ready` |
| `{t:"sessions", changed?, gone?}` | What differs since: whole sessions in `changed`, pids in `gone` |
| `{t:"sessions", theme:{dark?, light?}}` | The names of the user's terminal themes |

A session (`HubSession` in `src/remote/hub.ts`) has its `pid`, `status` (`asking`, `working`, `idle`), the question it waits on, what it does now, its `tty`, and the `agent` it runs (`codex`, `claude`, …; absent for Omoi Agent). A session belongs to the terminal pane with the same `tty`.

## Requests

A request has an `id` of the client's choice and an `op`. The answer is `{t:"result", id, data}` or `{t:"result", id, error}`, where `error` is a sentence for the user.

| Request | Answer |
| --- | --- |
| `{op:"ping"}` | `{}` at once, after everything sent before it on the connection was taken: the connection is read |
| `{op:"usage"}`, `{op:"recent"}`, `{op:"settings"}` | Usage, recent folders and sessions, settings. Among the sessions are conversations begun in the program of another agent itself, such as Codex in a terminal: `agent` says whose, and a start with `sessionId` goes on with one, with what was said |
| `{op:"stats", range?}` | Statistics of `24h`, `7d`, `30d` or `all` |
| `{op:"folders", path}` | `{folders}`: whole paths of the folders that continue `path` as typed so far (`~/wo`, or `~/work/` for that folder and those in it), at most 200, hidden ones once their dot is typed. Only with the feature `folders` |
| `{op:"agents"}` | The agents that can start beside Omoi Agent: `[{id, name, problem?}]`, where `problem` says why one cannot now and what to do. Only with the feature `agents` |
| `{op:"start", cwd, agent?, sessionId?, fork?}` | A new session in `cwd`, of Omoi Agent or of `agent`, or the saved one resumed with the agent whose it is: `{pid, window}`. `fork`: a conversation of another agent, which stays as it is while the new session goes on with a copy. `agent` and `fork` only with the feature `agents` |
| `{op:"end", pid}` | `{}`; the session saves and ends |
| `{op:"supervise", conversation, supervisor, prior}` | `{}`; the session of `conversation` is supervised by that of `supervisor` (both a `sessionId`; null: by none) from now on. `prior` is the supervisor the user saw it under, null for none: refused when it has another by now. A session's `supervisedBy` tells it. With `supervise` in `features` |
| `{op:"answer", pid, response}` | `{}`; the answer to the question the session asks |
| `{op:"set", setting, value}` | `{}`; `value` `null` resets it |
| `{op:"hold" \| "use" \| "unblock", provider, credentialId, ...}` | `{}`; accounts. `use` lets sessions use this account and holds the provider's others |
| `{op:"signOut", provider, credentialId}` | `{}`; the account goes, as `/logout` takes it; agy's own sign-in signs agy out |
| `{op:"providers"}` | The providers an account can be added of, as `/login` offers them (below). Only with the feature `accounts` |
| `{op:"add", provider, how, accepted?, own?, key?}` | `{signIn}` at once; the sign-in's steps follow (below) |
| `{op:"signInReply", signIn, n, text}`, `{op:"signInCancel", signIn}` | `{}`; what the user typed for step `n`, or the sign-in given up |

## Adding an account

With the feature `accounts`. `{op:"providers"}` answers each provider's `id`, `name`, `signIn: true`, `key` (it takes a plain API key too) and, when signing in puts the account at risk, `warning`: the client shows it, and `add` goes on only with `accepted: true`.

`add` with `how:"key"` adds `key` to the provider's key pool; with `how:"signIn"` it runs the sign-in `/login` runs. For agy, `own:true` signs agy itself in again (the account it runs on), and otherwise one more Google account is added beside it. Each step comes as `{t:"signIn", signIn, n, step}`:

| Step | The client shows |
| --- | --- |
| `{kind:"open", url, instructions?}` | A button that opens the page |
| `{kind:"progress", message}` | Text while it waits, such as a device code and where to enter it |
| `{kind:"paste", message}` | A field: the code, or the address the browser ended on. A sign-in that calls back to the PC's `localhost` finishes this way from a phone, as `/login` takes it |
| `{kind:"ask", message, placeholder?, secret?, allowEmpty?, choices?}` | A field, masked when `secret`; with `choices`, one of them |
| `{kind:"done", account: {provider, credentialId?, label}}` | The account; `usage` lists it now |
| `{kind:"failed", reason}` | Why; a sign-in through the PC's own browser cookies fails here, and runs on the PC |

A step that asks waits for `signInReply` with its `n`. A client runs one sign-in at a time: a new `add` gives up the one before, as do `signInCancel`, leaving, and ten minutes. A key or token never comes to a client, a frame or a log.

## Open sessions

| Frame | Meaning |
| --- | --- |
| `{op:"open", pid, later?}` | The client follows the session. With `later: true` it follows it ahead of need, as a session it brings up to date that is not on screen: on a slow line its frames go after all others. `{op:"open", pid}` again while it is open makes it one the user looks at |
| `{s:pid, f:frame}` | Both ways: the session's own [follow](rpc.md#following-a-session) frames and commands |
| `{op:"close", pid}` | The client stops following it. It has no answer |
| `{t:"closed", pid}` | The session ended, or could not be opened |

A client that draws formulas says so in its follow, `math: true`: texts and thoughts then keep their TeX as written, `$k \ge 2$`. Every other client gets them as the terminal writes them, `k ≥ 2`, so that an older app reads them all the same ([compact entries](rpc.md#following-a-session)).

A session at work can take seconds to answer. The PC follows every live session on one connection of its own, which the list and every client that opens the session share, and keeps what the session told there. So a `follow` with `early: true` waits for nothing: the answer is the page from the session's file on the branch the session told, with its status and the reply it writes, as the session itself would answer at that point, and its frames from there on follow in the order the session sent them, the answers to what the client sent among them. Nothing comes twice. Only while the session has not answered the PC yet, as right after it started or after the service started while it was busy, is the answer the page from its file and what the PC knows of the session, with `status.asking`; once the session answers, a `snapshot` brings what it does now: what its file gained since that page, or all of it anew (`reset`) when the session is on another branch than its file's last line. Meanwhile `get_history_page` and `get_entry` are answered from the file, and what the client sends goes on to the session, which takes it after the follow. While `asking`, the status knows nothing of what the session took (`taken`, the line). Without `early`, the answer is the same, and never `asking`: the PC waits until the session answered it once. To the session, the clients of the PC are one client: an interrupt or a session change from one drops what another sent just before it that the session had not taken yet, which hears `cancelled`, as one client's own does; a question one answers is over on all of them, which hear its `cancel`; and what a connection carries is the same for all, so `set_event_filter`, `set_subagent_subscription`, `set_form_dialog` and `negotiate_protocol` are refused.

What the user pinned for the agents of a live session (`/keep`) is in its status as `pins`, read from beside its transcript whenever the session tells its status, a snapshot or what a command put out, and told again only when it changed: `null` once nothing is. `/kept drop <n>` drops the nth, by its place in that list; a client drops one with `{op:"unpin", pid, at}` (the feature `pins`), by when it was pinned, so that two clients that drop the same pin drop one.

## Files

With the feature `files`, a client shows the files of the computer: those a conversation names, and its folders. It reads them as the user, read only: a client may type in the user's terminals already, so this grants nothing new. A path is absolute, `~/…`, or relative to an absolute `base`, the folder of the conversation that names it; the service resolves it once, links and all, and answers where it led.

| Request | Answer |
| --- | --- |
| `{op:"list", path, base?}` | `{t:"list", id, path, entries, more?}`, in pieces: the last one has no `more`. An entry is `{name, kind, size, mtime, link?}`: `kind` is `file`, `folder` or `other` (a device, a socket, a link that leads nowhere), of where a link leads; `mtime` is epoch milliseconds with their fractions. Hidden entries are among them; the client hides and orders |
| `{op:"read", path, base?, have?, part?}` | `{t:"read", id, path, kind:"file", size, mtime, mark}`, then the bytes as `{t:"read", id, at, data}`, base64, in order, the last with `end: true`. All of them together are `size` bytes. `have` is the `{size, mtime}` of the copy the client keeps: while they still hold, the head says `same: true, end: true` and nothing follows. `mark` is another once the file is another or was written to. `part` is `{mark, at}`, the first `at` bytes of a read that broke off: while the mark holds, the head says `at` too and the bytes go on there, else it has no `at` and they come from the first on. A folder is answered `{t:"read", id, path, kind:"folder", end:true}`, so that a link to one opens it |
| `{op:"stop", read}` | `{}`: the list or read of the request `read` is given up; what was on its way still comes |
| `{op:"stat", paths, base?}` | `{files}`: for each path `{path, kind, size, mtime}`, or `null` where nothing is, as for the names in a reply that may be files |
| `{op:"watch", path, base?}` | `{path, kind, size, mtime}`; from then on `{t:"changed", path, kind?, size?, mtime?}` whenever it is not what was answered or told last, a file once its writing settled, a folder at any change of its entries, without `kind` once it is gone |
| `{op:"unwatch", path}` | `{}`, with the `path` the watch answered or the one it was asked with, also before it answered |

A list or read that fails says why in `{t:"list" | "read", id, error}`, a sentence for the user: nothing is there, it may not be read, it is not a file. A read whose file changed or shrank under it ends so as well, with `changed: true`: its bytes are of two files, and the client reads it again. What is only added to a file, as to a log, leaves the read whole. Each list and read is a stream of its own, one piece at a time at the pace of the line, each piece at most half the least window: a word, a keystroke's screen or an answer never waits behind a file, and a file that is given up stops crossing the line at once.

## Pictures

A picture an agent read, or one the user sent, has megabytes. With the feature `pictures` the computer makes it as small as the client shows it: WebP, the longer side at most `most` pixels, never more than it has. A page tells only that there is one (`{type:"image"}` without `data`), so a client shows its room first and asks once it comes into sight.

| Request | Answer |
| --- | --- |
| `{op:"read", pid, entry, index, most}` | The `index`th picture of an entry, of a session the client has open or of one of its agents |
| `{op:"read", path, base?, most}` | The picture in a file, as a reply shows one in its text |

Both are answered as the bytes of a [file](#files) are, in pieces at the pace of the line, and given up in the same way. One that is gone, that is no picture, or that has more than 64 megapixels ends with a sentence that says so.

## Terminals

A client that wants the terminals of the computer asks once. Clients that never ask, such as the iPhone app, never get them.

| Request | Answer |
| --- | --- |
| `{op:"terminals"}` | Every terminal: `Terminal[]`. From then on `{t:"terminals", changed?, gone?}` tells what differs |
| `{op:"terminal", do:"start", cwd}` | `{terminal}`: a shell in `cwd`, in a tmux session of its own |
| `{op:"terminal", do:"rename", terminal, name}` | `{}` |
| `{op:"terminal", do:"close", terminal, panes:[{id, pid}]}` | `{}`; refused unless the window has exactly these panes, each still with this process |
| `{op:"terminal", do:"bindings", terminal}` | The user's prefix and key table, of the tmux server of `terminal` |
| `{op:"terminal", do:"command", pane:{id, pid}, command}` | `{terminal, pane:{id, pid}}` once tmux ran one command of the key table on the pane, through the view of it this client has open, after all the client sent before: where the pane's tmux session has the keys then |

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

`command` is the same trust as typing: whoever may type into the pane can run `tmux` there anyway, so the service runs any one command on that pane, not only those of the key table. What it keeps strict is the form: one command, quoted as tmux reads it, on that pane alone. It takes a command as `bindings` gives it, such as `split-window -h -c "#{pane_current_path}"`. The service puts the pane in as its target, since tmux takes none from where a command runs, and runs it in the same step that checks the pane is still the one listed, as typing does. `new-window` goes into the pane's tmux session. The answer names the active window of the pane's session and its active pane, read in the same step: the window or pane a `new-window` or `split-window` made, and where the keys stayed after one made with `-d`. A command that needs tmux itself is refused with a sentence saying so: more than one command, one with commands inside it (`{ … }`), one that names a target of its own (such as `select-window -t :3`), or one tmux refuses with the pane as its target. Moving between windows, choosing, renaming, copy mode and zoom are the client's own.

## Screens

A client shows a pane without a terminal emulator of its own. The service keeps the screen, equal to tmux cell by cell, and sends what changed, never the program's bytes. A slow network shows the newest screen, not a backlog.

### Opening and closing

| Frame | Meaning |
| --- | --- |
| `{v, op:"view", pane:{id, pid}, columns, rows, sizes}` | Opens a view; `v` is the client's name for it, a string or a number, new for each view |
| `{v, ack:n}` | The client has step `n` |
| `{v, input:[...], seen, typed}` | What the user does, in order, and the last command whose outcome the user could see ([below](#one-stream)). `typed` numbers the inputs of a view, from 1 up; without it no step tells of them |
| `{v, size:[columns, rows]}` | The room changed |
| `{v, sizes:true}` | Gives the window the size of the room again |
| `{v, close:true}` | Closes the view. It has no answer. What was typed before still reaches the pane, also when the view closes before its first step, once the pane shows as the one named |
| `{id, op:"lines", v, from, to}` | History lines `[from, to)`, at most 500: `{rows, styles?}` |

`pane` is a pane of a terminal, with the `pid` the list gave. A pane that runs another program by the time the view opens ends it with `changed`. Once the view showed its pane, a pane that ends, or that another program takes over, takes with it what was addressed to it, and the view goes on with the pane tmux made active in its window: its next step says `pane`, with that pane's screen, and what the user types goes there. The view ends when its window does, once what the client sent before it was delivered or dropped: its `end` says `lost: true` when something went nowhere. No pane in another window is guessed. `columns` are 2 to 10000 and `rows` 1 to 10000: tmux sizes a window up to 10000 a side, and the screen the service keeps of a pane has two columns at least. A view asked or resized past that ends with a sentence saying so.

With `sizes:false` the view only looks: nothing of the user's changes, and the pane keeps its size. With `sizes:true`, `columns` x `rows` is the size of the whole window, as Home gives it when the user goes in: the window takes it, and gets its own size and layout back once the last view that sized it closes. The latest view that asked has the window. This holds between services too, Home and `omp remote` on the same computer. A view that lost the window goes on as one that only looks and hears `sizes:false`; `{v, sizes:true}` takes it back. A view that asked for the size hears in its first step whether it has it: a window of several panes keeps its own size, and such a view hears `sizes:false`, also each time it asks again.

The window's size goes back however a view ends: closed, its connection gone, its client asleep (below), or its service stopped (`omp remote serve` and `omp remote stdio` give every window back before they exit, on a stop signal and on a hangup too).

A view is a tmux client, attached to the pane's session as Home is. So tmux counts it in `#{session_attached}`: a session with `destroy-unattached on` ends when its last client leaves, and while someone views it, that is when the view closes.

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
| `pane: {id, pid}` | The view shows this pane from now on: tmux made it the active one after the one before ended |
| `lost: true` | Something this client sent since the step before went nowhere |
| `typed: n` | With this step the picture is complete up to input `n`: it holds what the program made of it in 50 ms or more, and nothing this client sent after it. Another client can have typed in the same pane meanwhile. 0 in the first step; told anew with `pane`. A client shows what it typed since at the cursor of this picture, before the steps with it come |
| `end: reason` | `closed`, `changed`, or a sentence for the user, with `lost: true` beside it when something was dropped. Nothing follows |

Steps of a view come in order; acknowledge each one as it arrives. A step holds everything that changed since the one before, and they come never more than 60 a second, and only as fast as the network takes them. Two may always be on the way. More may follow while the oldest one on the way left less than a round trip ago, and a quarter more (at least 1/60 s): the round trip is the shortest the acks measured in the last 10 s, none when none came in that time. So on a long but fast network steps flow as they come, and on a slow one the acks come later and the steps wait: either way the screen shows the newest state about a round trip later, never a backlog. Answers of `lines` wait for the same: while the connection takes nothing more, they wait their turn, 64 at most; one more is answered with a sentence saying so.

A client that acknowledges nothing for 15 s while steps are on the way (counted from its last ack, or from the oldest step on the way when that left later) is gone, as a phone whose app was put to sleep: by then TCP itself sent again four times. Its view ends with `stalled`, and its window gets its size back. A client that wakes hears the `end` and opens the view again.

A client has at most 32 views open at once: each is a tmux client of its own (about 2 MB of its own memory) and holds the pane's screen and history in the service (about 3 MB for 100 columns and a full history). One more ends at once with a sentence saying so.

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

History lines have numbers. `lines` tells which exist, `[first, top)`, and `{op:"lines"}` reads them, as numbered by the last step the client has: what the service has dropped since is not in the answer. A number is never used again for other content: when tmux wraps the history anew, at a new size, on leaving the alternate screen or after it paused a pane that wrote too fast, the history gets numbers past all old ones, and what a client kept below `first` is gone.

Style numbers are a view's own. A view that met more than 4096 styles, as of a program that keeps changing true colors, starts its styles anew: that step brings every row that is not blank again, with styles numbered from 1, and the history gets numbers past all old ones, as above. So no row a client keeps refers to a style number given anew.

The screen is tmux's in what tmux keeps too: clearing the whole screen moves it into history as the pane's `scroll-on-clear` says (a change of the option counts within a second, as tmux tells it), a reset (`ESC c`) keeps the history, and a scroll moves a region by its height at most.

### Input

| Item | Meaning |
| --- | --- |
| `{t:"text"}` | Typed text, as it is |
| `{k:"S-Enter"}` | A key by its tmux name: `C-`, `M-` and `S-` before a name such as `Enter`, `BSpace`, `Up`, `PPage`, `F5`, or one character. Other names are dropped |
| `{p:"pasted"}` | Pasted text; it is bracketed if the program asked for that |
| `{m:[action, button, y, x, mods]}` | The mouse on cell `x`, `y` of the pane. `action` is `press`, `release`, `move` or `drag`; `button` is `left`, `middle`, `right`, `wheel-up`, `wheel-down`, `wheel-left`, `wheel-right` or `none`; `mods` holds `S`, `M`, `C`. The program gets it only as it asked for the mouse |
| `{c:"split-window -h", n}` | A tmux command as the user's key has it (`bindings`), numbered by the client: `n` counts up for the connection |

Input reaches only the pane it is meant for, and only while that pane runs what the service saw there. tmux encodes keys the way the program asked. Selecting and copying is the client's: it has the lines, and `wrapped` tells which belong together.

What waits to reach the panes of one client's views, such as a paste while a pane opens, may hold 8 MiB less 32 KiB (8355840 bytes): text counts as UTF-8, a key by its name, a click as 16 bytes, a command as written. More ends the view it was sent to with a sentence saying so. A paste that long reaches its pane over every transport, in one frame: the paired transport carries frames of 16 MiB of JSON, and the paste fits in one with room for the frame around it even where each of its bytes takes two in JSON, as line ends, tabs, quotes and backslashes do. Other control characters take six bytes each in JSON (`\u0001`): text of many of those reaches the paired transport's bound sooner. A view's name, `v`, is a number or a string of 256 characters at most.

### One stream

What a client does in all its views is one stream, in the order it came, in front of the tmux windows that deliver it. A client never works out where a key goes after a split, a close or a change of pane: the service knows, because tmux told it.

- What stands before a command goes to the pane of the view it was sent to, as the view's last step named it.
- What comes behind a command of the client's own, with `seen` lower than that command's `n`, goes to the pane that has the keys after the command, as tmux answered, in whatever window that is. `seen` is the last command whose outcome the user could see; a frame without it follows no command. Commands of other clients never redirect it; between services (Home, `serve`, `stdio`) tmux orders.
- `{v, ran:{n, terminal, pane:{id, pid}}}` or `{v, ran:{n, error}}` tells the outcome of command `n`, in a frame of its own, at once, before the step that shows its effect: while a command of the client runs, its views send no steps, for one step interval (1/60 s) at most. Ordinary commands of keys take about a millisecond. One that runs longer, as a `run-shell` of a script, lets the steps go after that, and its `ran` comes when it ran. After an error, what came behind that command and was not yet `seen` is dropped: a command meant for a new shell never runs in the old program. The next step of the view says `lost: true`.
- A command runs for the view's pane as tmux runs a key for a terminal that shows it, and borrows nothing of the session: the user's other terminals stay where they are. Where it leads: `new-window` and `break-pane`, each alone, name the window they made, which they leave the session's current window as it is for (`-d`); after any other command the keys stay in the window it ran in, at the pane active there, and if that window is gone, nowhere: what came behind it is dropped. What the session's current window does meanwhile is never taken for the command's doing.
- A client whose connection ends leaves its stream: what it typed still reaches its panes; a command of its that runs, as a long `run-shell`, is given up, and those that wait run no more. Its windows get their size back at once.
- A client that pastes puts the paste into the stream at once and holds what comes after it until its clipboard answered. That is the only thing a client ever holds.

`{op:"terminal", do:"command"}` runs in the same stream, after all the client sent before it, on the pane it names.
