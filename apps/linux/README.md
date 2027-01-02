# Omoi for Linux

I run several coding agents at once, on this computer and on others. This app shows every [Omoi](https://github.com/AshishKumar4/omoi) session and terminal of those computers in one GNOME window, live, and lets me answer and steer them.

It is the desktop sibling of Home in the terminal and of the iPhone app: the same sidebar, the same words, the same colors.

## What it does

- Several computers in one list: this one, and any you reach with `ssh`. What needs you comes first, whichever computer it is on. A computer that cannot be reached stays in the list with what was last known, says why, and is tried again by itself.
- The sidebar lists what needs you first, then what works, what is ready, and your terminals. A row is a tile in the session's own color, its name, a sign and its age, and one quiet line: the question, what it does now, or what it is about.
- A session opens as a conversation drawn by the app: Markdown with colored code and formulas, the reply as it is written, and the work folded into lines that open.
- A question is answered with one click, or by typing its number and Enter. One that asks for more opens as a form.
- What you write is kept on disk until the computer has it. After a lost connection it goes out once, or the app asks you.
- Select text in a reply and comment on it; the comments go out together as one message. Or pin it for the agents, where the session's omp has `/keep`: it stays word for word before the agent and all its subagents, and what is pinned shows above the message field, each whole on a click, to unpin.
- Paste a picture, as a screenshot, into the message; it goes with it.
- A terminal opens as the whole tmux window, every pane where tmux puts it. Your tmux prefix works as in Home: after a moment it shows your keys; new and numbered windows, splits, next pane, rename and close work, and every other key of your table runs in tmux on the pane.
- A session that runs in tmux shows its terminal instead of its conversation, and back, with one key.
- What you select does not move or change while new output comes, and what you copy is what you saw.
- Parts side by side, in any mix of conversations and terminals: split right or down, go from part to part, show one part alone. A split starts a terminal in the folder of what is open.
- The files your agents make open beside the conversation with one click: links, file names written as code, and the files a step read or changed. Markdown is drawn as a reply is, with its source on demand; code and text are colored and numbered, at the lines the link names; pictures, PDFs, pages of HTML, tables and films show as they are. A file that changes on the computer shows its new state by itself. Save a copy, copy its path, or open it with another program.
- The folder of a session opens beside it with the folder button under the conversation, or Ctrl+Shift+O: files and folders with their size and time, in the order you choose, hidden ones with Ctrl+H, filtered as you type. It only reads: nothing is deleted, renamed or uploaded.
- Light and dark as GNOME is, in the omp theme of your computer, or one you choose.

## Keys

| Key | What it does |
| --- | --- |
| Ctrl+Shift+N, Ctrl+Shift+T | New session, new terminal |
| Ctrl+K | Find and go to anything (Ctrl+Shift+K in a terminal) |
| Alt+1 … Alt+9 | Entry 1 to 9 of the sidebar |
| Ctrl+Page Down, Ctrl+Page Up | Next and previous entry |
| Ctrl+Shift+U | Next one that needs you |
| Ctrl+Shift+D, Ctrl+Shift+E | Split right, split down |
| Ctrl+Alt+arrows | Go to the part in that direction |
| Ctrl+Shift+Enter | Only this part, and back |
| Ctrl+Shift+W | Close the part |
| Ctrl+B | The full sidebar or its tiles (outside a terminal) |
| Ctrl+Shift+J | A session's conversation or its terminal |
| Ctrl+Shift+O | The files of the session's folder, beside it |
| Alt+Left, Alt+Up | Back, and the enclosing folder, among files |
| Ctrl+Shift+C, Ctrl+Shift+V | Copy and paste in a terminal |
| Ctrl+? | All keys |

In a terminal, all other keys go to the program, and your tmux prefix to tmux.

## What you need

- Linux with GTK 4.22 and libadwaita 1.9, as in Ubuntu 26.04 or Fedora 44.
- [Omoi](https://github.com/AshishKumar4/omoi#install) on each computer you want to see. Its `omoi remote stdio` is what the app talks to. The app finds `omoi` through your login shell's PATH, or `omp` where there is no `omoi`.

## Install

Omoi's installer offers the app on a Linux desktop, and keeps it up to date with Omoi:

```sh
curl -fsSL https://omoi.sh/install | bash -s -- --app
```

It puts `omoi-desktop` into `~/.local/bin` (`omoi` is Home, in the terminal), and its entry and icon where GNOME
finds them. `--uninstall` takes it away with the rest of Omoi.

To build it yourself instead, from a checkout of the Omoi repository (it builds against the Rust client of the omp
protocol in `sdk/rust`), for you alone, into `~/.local`:

```sh
git clone https://github.com/AshishKumar4/omoi
omoi/apps/linux/scripts/install.sh
```

It writes over nothing it did not install itself. `apps/linux/scripts/install.sh --uninstall` takes away what it
installed, unless it was changed since; what the app keeps stays.

## How it reaches a computer

This computer: the app starts `omoi remote stdio` (or `omp remote stdio` where there is no `omoi`) and speaks with it over its stdin and stdout. Nothing listens on the network.

Another computer: the app runs `ssh -C -T <host>` with `omoi remote stdio`, or `omp remote stdio` there, with your own `ssh`: keys, agents, jump hosts and
`~/.ssh/config` are its business. Add one in Preferences, under Computers: the hosts of your ssh configuration are
there, or write any `user@host`. That computer needs Omoi installed and on the PATH of its login shell.

The app keeps what it needs to open fast and to send later in `~/.local/share/omoi-desktop`, and your choices in
`~/.config/omoi-desktop/settings.json`.

## Before a release

```sh
scripts/key-loop/run.sh
```

It types at random moments around every way the keys move between panes, on a desktop, tmux and omp home of its own,
and fails when one word reached another pane than the one it was typed for. See `scripts/key-loop/README.md`.

## License

MIT. The colors of `crates/core/data/themes.json` come from the themes of [Oh My Pi](https://github.com/can1357/oh-my-pi), MIT as well. Formulas are laid out by [RaTeX](https://github.com/erweixin/RaTeX) (MIT) and drawn with the [KaTeX](https://katex.org) fonts it carries, under the SIL Open Font License 1.1.
