#!/usr/bin/env bash
# Start the packed Linux app as on a new desktop: an empty home, a display of its own (Xvfb) and a session bus. It
# must still run after a few seconds; it finds no omoi here, which it shows in its window, not by ending.
#
#   scripts/release/start-linux-app.sh <omoi-app-linux-<arch>.tar.gz>
set -euo pipefail

archive="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home"
tar -xzf "$archive" -C "$work"
if ldd -r "$work/app/omoi-desktop" 2>&1 | grep -E "not found|undefined symbol"; then
	echo "::error::the app's libraries are missing here"
	exit 1
fi
status=0
env -i PATH=/usr/bin:/bin HOME="$work/home" XDG_RUNTIME_DIR="$work" GDK_BACKEND=x11 \
	dbus-run-session -- xvfb-run -a timeout 10 "$work/app/omoi-desktop" >"$work/app.log" 2>&1 || status=$?
cat "$work/app.log"
# 124: still running when timeout stopped it.
[ "$status" = 124 ] || { echo "::error::omoi-desktop ended by itself with $status"; exit 1; }
echo "omoi-desktop: started and kept running"
