#!/bin/sh
# The key loop, to run before each release: types at random moments around opening, splitting and switching terminals
# on a desktop of its own and checks that each piece reached the pane it was typed for.
#   scripts/key-loop/run.sh [iterations] [seed] [case ...]
# It needs sway, tmux, dbus-daemon, python3 and omp. OMP names the command that runs omp when it is not `omp` on the
# PATH. Nothing of yours is touched: the desktop, tmux server and home it uses live in target/key-loop.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
base=${KEY_LOOP:-$repo/target/key-loop}
omp=${OMP:-omp}
iterations=${1:-150}
seed=${2:-1}
# What follows the seed names the cases to try, all of them when none is named.
if [ $# -gt 2 ]; then shift 2; else set --; fi

for tool in sway tmux dbus-daemon python3; do
	command -v "$tool" >/dev/null 2>&1 || { echo "The key loop needs $tool." >&2; exit 1; }
done

mkdir -p "$base/home" "$base/tmux" "$base/xdg" "$base/rec"
chmod 700 "$base/xdg"
cargo build --release -p omoi-desktop --manifest-path "$repo/Cargo.toml"
cargo build --release --manifest-path "$here/drive/Cargo.toml" --target-dir "$repo/target/key-loop-drive"

# The computer the app reaches: omp with a home and tmux server of the loop's own.
cat >"$base/stdio.sh" <<EOF
#!/bin/sh
cd "$base/home" && exec env -i HOME="$base/home" TMPDIR="$base/tmux" TMUX_TMPDIR="$base/tmux" XDG_RUNTIME_DIR="$base/xdg" PATH="$PATH" TERM=xterm-256color LANG=C.UTF-8 $omp remote stdio
EOF
chmod +x "$base/stdio.sh"

# Everything of the loop's world ends with it, and nothing else: what runs on its desktop or in its home, as the app,
# sway, the bus and what the bus started, the tmux server and omp's helpers.
stop() {
	for pid in $(pgrep -u "$(id -u)"); do
		if tr '\0' '\n' 2>/dev/null <"/proc/$pid/environ" | grep -qx -e "XDG_RUNTIME_DIR=$base/desk" -e "HOME=$base/home"; then
			kill "$pid" 2>/dev/null || true
		fi
	done
	"$here/desk.sh" stop "$base"
}
trap stop EXIT
trap 'exit 130' INT TERM HUP
"$here/desk.sh" start "$base"
# The app is where cargo builds it, also with CARGO_TARGET_DIR.
KEY_LOOP="$base" KEY_LOOP_DRIVE="$repo/target/key-loop-drive/release/drive" python3 -u "$here/loop.py" "${CARGO_TARGET_DIR:-$repo/target}/release/omoi-desktop" "$iterations" "$seed" "$@"
