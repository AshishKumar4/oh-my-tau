# Omoi Home

`omoi` without arguments opens Home: every session and every terminal of this PC on one screen. `omp` still opens one session in the current folder, and `omoi` with arguments does what `omp` does with them.

```sh
omoi                     # on this PC
ssh yourpc -t omoi       # from anywhere else
```

Home needs [tmux](https://github.com/tmux/tmux) 3.2 or newer. What you start in Home runs there, so it goes on when you close the terminal or lose the connection. Your own tmux windows are in the list too.

## The list

| Section   | What is in it                                             |
| --------- | --------------------------------------------------------- |
| Needs you | Sessions that ask something, and sessions that failed     |
| Working   | Sessions with a running turn, and what they do now        |
| Ready     | Sessions that wait for a message. A full dot is a new one |
| Terminals | tmux windows without a session                            |

A wide terminal also shows the screen of the selected entry. A session that you started outside tmux is in the list, but Home cannot open it.

## Keys

| Key       | What it does                                             |
| --------- | -------------------------------------------------------- |
| `↑` `↓`   | Select. `j` and `k` work too                             |
| `Enter`   | Open the selected entry                                  |
| `Ctrl+\`  | Come back from an open entry. It goes on without you     |
| `1` … `9` | Give that answer to the question of the selected session |
| `n`       | Start a session: choose a recent folder, or type a path  |
| `t`       | Start a terminal                                         |
| `r`       | Resume a saved session                                   |
| `e`       | Rename the window                                        |
| `x`       | End the session, or close the terminal. Home asks first  |
| `/`       | Find by name, topic or folder                            |
| `Esc`     | Go one step back                                         |
| `q`       | Leave Home. Everything goes on                           |

The mouse works too: click an entry to select it, click it again to open it, and click a key hint to use it.

## An open entry

Home shows one pane of tmux, below a line of its own. This line tells you when another session needs you.

- Every key goes to the program, also `Ctrl+C` and the prefix key of tmux. Only `Ctrl+\` is for Home. A click on `← omoi` comes back too.
- If the pane is in copy mode, what you type takes it out first, as `q` would.
- The mouse wheel scrolls through what the pane showed before. If the program uses the mouse, it gets the wheel and the clicks.
- Drag to select and copy, as in a terminal: a double click takes a word, a triple click the line, and `Alt` with a drag takes a block. Dragging past the top or the bottom edge scrolls on. What you select goes to your clipboard when you let go, also over SSH. If the program uses drags itself, such as omp, a drag is its own; with `Alt` it is Home's. A program that copies by itself reaches your clipboard as it does in tmux, with `set-clipboard on` or `allow-passthrough on`.
- When the program ends, Home comes back by itself.
- Images do not show here. To see them, attach with tmux.

Home changes one thing in your tmux: a window with one pane takes the size of Home while it is open, and gets its old size back when you leave. Your sessions, your other windows, keys and settings stay as they are, and so do windows that you split or gave a size yourself. Home cannot open a window with `synchronize-panes`.

Each session or terminal that you start in Home has a tmux session of its own, such as `omoi-website-3f2a1c`. To open one without Home, use `tmux attach -t omoi-website-3f2a1c`.
