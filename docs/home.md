# Omoi Home

`omoi` without arguments opens Home: every session and every terminal of this PC on one screen. `omp` still opens one session in the current folder, and `omoi` with arguments does what `omp` does with them.

```sh
omoi                     # on this PC
ssh yourpc -t omoi       # from anywhere else
```

Home opens windows with [tmux](https://github.com/tmux/tmux) 3.3 or newer, and runs your tmux keys within them from 3.4: with 3.3, typing works, and the prefix says what is missing. With 3.2, as Ubuntu 22.04 has it, Home lists and starts sessions but opens no window, and says why: its server can crash when a pane ends that remain-on-exit keeps while a client like Home's has output of it to send, which 3.3 fixed. The phone and the apps open no terminal there either. What you start in Home runs there, so it goes on when you close the terminal or lose the connection. Your own tmux windows are in the list too.

## The sidebar and the window

Home looks like an app: a sidebar at the left lists everything, and the window of the selected entry fills the rest of the screen. Moving in the sidebar shows each window as it is, cut where it must be; nothing changes in tmux while you only look. Going in, with `Enter` or a click on the window, gives it Home's size and your keys. A click goes into the window it is on, even when the selection has just moved on and the next window has not come yet. An empty column keeps the window's text off the sidebar.

| Section   | What is in it                                           |
| --------- | ------------------------------------------------------- |
| Needs you | Sessions that ask something, and sessions that failed   |
| Replied   | Sessions with an answer you have not read on any device |
| Working   | Sessions with a running turn, and what they do now      |
| Ready     | Sessions that wait for a message. A dot is a new one    |
| Terminals | tmux windows without a session                          |

Each session has a tile in its own color, the same as on the phone, and below its name what it asks, what it does now, or what it is about. When something that needs you is out of view, the edge of the list says so. Under 117 columns the sidebar is slim, of tiles only; under 70 columns the sidebar covers the window while you are in the sidebar, and steps aside when you go into the window. A session that you started outside tmux is in the list, but its screen is not.

When the selected session asks something, Home shows the question as a card over the foot of the window, for sessions in tmux and outside alike: all it says around the question, and each option with what it means. A digit gives that answer once the card has stood there whole for a moment; where the card does not fit, it says how to answer instead, and digits do nothing.

## Keys

| Key         | What it does                                                                          |
| ----------- | ------------------------------------------------------------------------------------- |
| `↑` `↓`     | Select. `j` and `k` work too                                                          |
| `Enter`     | Go into the selected window                                                           |
| `Ctrl+\`    | Between the sidebar and the window. The window goes on as it is                       |
| Prefix, key | What your tmux binds that key to, for the window shown. Your prefix, such as `Ctrl+B` |
| `1` … `9`   | Give that answer to the question of the selected session, if you can read it          |
| `n`         | Start a session: choose a recent folder, or type a path                               |
| `t`         | Start a terminal                                                                      |
| `r`         | Resume a saved session                                                                |
| `e`         | Rename the window                                                                     |
| `x`         | End the session, or close the terminal. Home asks first                               |
| `/`         | Find by name, topic or folder                                                         |
| `Esc`       | Go one step back                                                                      |
| `q`         | Leave Home. Everything goes on                                                        |
| `?`         | The keys                                                                              |

The mouse works too: click an entry to select it, click it again or click its window to go in.

## In a window

Home shows the whole tmux window, every pane where tmux lays it out. The active pane has an edge in its session's color and takes what you type; a click on another pane makes that one active, as in tmux.

- Every key goes to the program, also `Ctrl+C`. Only `Ctrl+\` is for Home, and your tmux prefix with the key after it, which does what your own tmux binds that key to, read from your server as the prefix comes, with the prefix of the window's session:
   - What you bound runs in tmux as you wrote it, all of it, for the pane you see active: splitting, going to a pane, sizing, swapping and closing panes, layouts, pasting, `new-window`, your own scripts and the like. Keys bound with `-r` repeat as in tmux. What you type after such a key goes where tmux then has the keys: into the new pane after a split, into the new window after `new-window`, which Home goes into. A command that takes a while, such as a script of yours, is waited for, as tmux waits for it: all you type, paste or click after a command waits until Home shows where it led, then goes on there in its order, as if you did it then. A click counts on the pane you clicked while that pane still shows. A key that goes to another window waits for it too, as in tmux. A command or a move to another window that fails lets go of what waits, and Home says so. Leaving the window, with Ctrl+\ or a click in the sidebar, never waits: it gives up the command and lets go of what waits.
   - It runs as tmux runs it for a terminal in that window, for the pane you see (`source-file -t`): Home borrows nothing of your session for it, so your other terminals stay where they are. `new-window` and `break-pane`, each alone in a key, such as `new-window -c "$HOME"`, run with `-d`, which leaves the session's current window as it is, and Home goes into the window they made. What else changes the session's current window does so for your other terminals of that session too, as it would in any of them: `next-window -a`, `select-window` by name, a list of commands that makes a window, or `kill-window`, which moves those that look at that window. Home itself stays in the window the key ran in, at the pane active there; if the key closed that window, you are in the sidebar, and what you typed behind it goes nowhere. A command after one that waits, such as `run-shell`, in the same group of a key runs only once that one ended, and without a `-t` of its own it acts on what tmux finds then: if the pane you saw closed meanwhile, the active pane of the session's current window.
   - `resize-pane -Z`, usually `z`, shows the pane alone and the sidebar away, and brings both back, as tmux has the zoom.
   - `next-window`, `previous-window`, `last-window` and `select-window -t :=N` are looking, which Home does itself, without changing your session: the next or previous window of the session in tmux's order, round; the last window you went into in Home in that session; the window of that number. In a session of one window, next and previous go on through the sidebar. Other forms, such as `next-window -a`, run in tmux.
   - `choose-tree` and the like, and `detach-client`, go to the sidebar. `rename-window`, and `kill-pane` and `kill-window`, also within `confirm-before`, ask as Home asks, about that pane or that window with its panes; after the answer you are in the window again, or, if it closed, in the sidebar. `kill-pane -a` and the like run in tmux as written.
   - `copy-mode` is Home's own here: the wheel scrolls back, and a drag selects and copies.
   - What shows a prompt, a menu or a popup of tmux's own says that it needs tmux itself.
- Half a second after the prefix, a panel shows your keys; `?` after the prefix shows all of them.
- If the pane is in copy mode, what you type takes it out first, as `q` would.
- The mouse wheel scrolls through what the pane showed before. If the program uses the mouse, it gets the wheel and the clicks.
- Drag to select and copy, as in a terminal: a double click takes a word, a triple click the line, and `Alt` with a drag takes a block. Dragging to the top or the bottom edge scrolls on. What you select goes to your clipboard when you let go, also over SSH. If the program uses drags itself, such as omp, a drag is its own; with `Alt` it is Home's. A program that copies by itself reaches your clipboard as it does in tmux, with `set-clipboard on` or `allow-passthrough on`.
- When a pane's program ends, the window goes on with the pane tmux makes active; when the last one ends, you are back in the sidebar.
- What you type or click for a pane goes nowhere if another program took the pane over since Home showed it; once Home shows the new one, it goes there.
- A window larger than Home's room shows the part where the active pane's cursor is.
- Images do not show here. To see them, attach with tmux.

Home changes one thing in your tmux: a window that you go into takes the size of Home, each pane its share of it as you laid them out, and gets its old size back when you move on to another entry or leave Home, its panes laid out as they were if they are still the same panes. Panes you split or closed in Home go back the same way, each part of the window as large as it was, the new panes within it. If another Home, or the phone, goes into the same window later, the size is theirs from then on, and the last of them gives it back. Your sessions, your other windows, keys and settings stay as they are; a window that you gave a size of your own keeps it, and one whose panes you laid out anew meanwhile keeps that layout and is sized no more. So does one whose panes a key of yours laid out other than by splitting, closing, sizing or zooming a pane, such as a layout or a script of yours: its size goes back as you leave, and its layout stays as it is then. Home cannot open a window with `synchronize-panes`.

Each session or terminal that you start in Home has a tmux session of its own, such as `omoi-website-3f2a1c`. To open one without Home, use `tmux attach -t omoi-website-3f2a1c`.
