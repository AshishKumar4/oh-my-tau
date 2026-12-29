# Omoi Home

`omoi` without arguments opens Home: every session and every terminal of this PC on one screen. `omp` still opens one session in the current folder, and `omoi` with arguments does what `omp` does with them.

```sh
omoi                     # on this PC
ssh yourpc -t omoi       # from anywhere else
```

Home needs [tmux](https://github.com/tmux/tmux) 3.2 or newer. What you start in Home runs there, so it goes on when you close the terminal or lose the connection. Your own tmux windows are in the list too.

## The sidebar and the window

Home looks like an app: a sidebar at the left lists everything, and the window of the selected entry fills the rest of the screen. Moving in the sidebar shows each window as it is, cut where it must be; nothing changes in tmux while you only look. Going in, with `Enter` or a click on the window, gives it Home's size and your keys. A click goes into the window it is on, even when the selection has just moved on and the next window has not come yet. An empty column keeps the window's text off the sidebar.

| Section   | What is in it                                         |
| --------- | ----------------------------------------------------- |
| Needs you | Sessions that ask something, and sessions that failed |
| Working   | Sessions with a running turn, and what they do now    |
| Ready     | Sessions that wait for a message. A dot is a new one  |
| Terminals | tmux windows without a session                        |

Each session has a tile in its own color, the same as on the phone, and below its name what it asks, what it does now, or what it is about. When something that needs you is out of view, the edge of the list says so. Under 117 columns the sidebar is slim, of tiles only; under 70 columns the sidebar covers the window while you are in the sidebar, and steps aside when you go into the window. A session that you started outside tmux is in the list, but its screen is not.

When the selected session asks something, Home shows the question as a card over the foot of the window, for sessions in tmux and outside alike: all it says around the question, and each option with what it means. A digit gives that answer once the card has stood there whole for a moment; where the card does not fit, it says how to answer instead, and digits do nothing.

## Keys

| Key         | What it does                                                                 |
| ----------- | ---------------------------------------------------------------------------- |
| `↑` `↓`     | Select. `j` and `k` work too                                                 |
| `Enter`     | Go into the selected window                                                  |
| `Ctrl+\`    | Between the sidebar and the window. The window goes on as it is              |
| Prefix, `z` | The window alone, and the sidebar back. Your tmux prefix, such as `Ctrl+B`   |
| `1` … `9`   | Give that answer to the question of the selected session, if you can read it |
| `n`         | Start a session: choose a recent folder, or type a path                      |
| `t`         | Start a terminal                                                             |
| `r`         | Resume a saved session                                                       |
| `e`         | Rename the window                                                            |
| `x`         | End the session, or close the terminal. Home asks first                      |
| `/`         | Find by name, topic or folder                                                |
| `Esc`       | Go one step back                                                             |
| `q`         | Leave Home. Everything goes on                                               |
| `?`         | The keys                                                                     |

The mouse works too: click an entry to select it, click it again or click its window to go in.

## In a window

- Every key goes to the program, also `Ctrl+C`. Only `Ctrl+\` is for Home, and your tmux prefix followed by `z`; the prefix twice sends it to the program, and the prefix with any other key sends both.
- If the pane is in copy mode, what you type takes it out first, as `q` would.
- The mouse wheel scrolls through what the pane showed before. If the program uses the mouse, it gets the wheel and the clicks.
- Drag to select and copy, as in a terminal: a double click takes a word, a triple click the line, and `Alt` with a drag takes a block. Dragging to the top or the bottom edge scrolls on. What you select goes to your clipboard when you let go, also over SSH. If the program uses drags itself, such as omp, a drag is its own; with `Alt` it is Home's. A program that copies by itself reaches your clipboard as it does in tmux, with `set-clipboard on` or `allow-passthrough on`.
- When the program ends, you are back in the sidebar.
- Images do not show here. To see them, attach with tmux.

Home changes one thing in your tmux: a window with one pane that you go into takes the size of Home, and gets its old size back when you move on to another entry or leave Home. If another Home, or the phone, goes into the same window later, the size is theirs from then on, and the last of them gives it back. Your sessions, your other windows, keys and settings stay as they are, and so do windows that you split or gave a size yourself. Home cannot open a window with `synchronize-panes`.

Each session or terminal that you start in Home has a tmux session of its own, such as `omoi-website-3f2a1c`. To open one without Home, use `tmux attach -t omoi-website-3f2a1c`.
