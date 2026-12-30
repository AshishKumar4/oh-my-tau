# The key loop

Run it before each release:

```sh
scripts/key-loop/run.sh            # 150 tries
scripts/key-loop/run.sh 400 7      # 400 tries, another seed
scripts/key-loop/run.sh 40 3 refused-split paste-window   # only these cases
```

It starts a desktop without a screen (headless sway), a tmux server and an omp home of its own in `target/key-loop`,
and the app on that desktop. Each pane there runs `rec.sh`, which keeps every line it is given. Then it types a word
and Enter at random moments, from 0 to 700 ms, around each way the keys can move:

- opening a terminal from the sidebar, clicking another pane, the next pane with the prefix;
- splitting a pane, opening and stepping windows with the prefix, a new terminal, a split part;
- clicking another pane while a split still runs (what was typed before the click goes to the new pane);
- typing before the prefix table has come (`late_keys.py` gives its answer 1.5 s late), then clicking another pane;
- typing into a terminal that is still on its way (`late_keys.py` gives the answer to its start 3 s late);
- a split tmux refuses (a pane two rows high): what was typed ahead for the new pane goes nowhere;
- two splits typed through: what follows goes to the pane the second one made;
- the pane with the keys ends: what follows goes to the pane tmux made active, never elsewhere;
- a paste whose clipboard answers late (`drive slowclip`), then the next window: each reaches its own pane;
- the window with the keys ends: what follows goes nowhere, not into the window tmux shows next.

After each try it looks which pane got the word: the one the keys were in when it was typed, or the one the split,
window or start made. Each try prints one line; the last line counts them. It exits with 1 when one went wrong or
was lost.

It needs `sway`, `tmux`, `dbus-daemon`, `python3` and `omp`. Set `OMP` to the command that runs omp when it is not
`omp` on the PATH. Nothing of yours is touched: not your desktop, your tmux server, your omp home or an Omoi you have
open. `drive/` is the small program that types, clicks and takes pictures on that desktop.
