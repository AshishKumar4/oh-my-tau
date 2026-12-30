#!/bin/sh
# A pane that keeps what it is given, a line at a time, in a file named after the pane.
exec cat >>"$KEY_LOOP_REC/${TMUX_PANE#%}.log"
