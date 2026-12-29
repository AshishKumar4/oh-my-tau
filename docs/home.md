# Omoi Home

`omoi` without arguments opens Home: every session and every terminal of this PC on one screen. `omp` still opens one session in the current folder, and `omoi` with arguments does what `omp` does with them.

```sh
omoi                     # on this PC
ssh yourpc -t omoi       # from anywhere else
```

Home needs [tmux](https://github.com/tmux/tmux). What you open in Home runs there, so it goes on when you close the terminal or lose the connection. Your own tmux sessions and settings stay as they are, and their windows are in the list too.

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

While you are in an open entry, the line above it tells you when another session needs you.
