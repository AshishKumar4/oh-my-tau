#!/bin/sh
# A desktop of its own, without a screen: sway on its own runtime folder and D-Bus. desk.sh start|stop <folder>
set -eu
base=$2
export XDG_RUNTIME_DIR="$base/desk"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
unset DISPLAY SWAYSOCK WAYLAND_DISPLAY
case $1 in
start)
	mkdir -p "$XDG_RUNTIME_DIR"
	chmod 700 "$XDG_RUNTIME_DIR"
	cat >"$base/sway.conf" <<'CONF'
output HEADLESS-1 resolution 1600x1000 scale 1
default_border none
default_floating_border none
xwayland disable
focus_follows_mouse no
seat seat0 hide_cursor 100
for_window [app_id=".*"] border none
# A key is pressed once: a loaded machine that reads the release late repeats nothing.
input type:keyboard repeat_delay 60000
CONF
	[ -S "$XDG_RUNTIME_DIR/bus" ] || dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile >/dev/null
	WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman sway -c "$base/sway.conf" >"$base/sway.log" 2>&1 &
	echo $! >"$base/sway.pid"
	for _ in $(seq 50); do [ -S "$XDG_RUNTIME_DIR/wayland-1" ] && exit 0; sleep 0.1; done
	echo "sway did not start; see $base/sway.log" >&2
	exit 1
	;;
stop)
	[ -f "$base/sway.pid" ] && kill "$(cat "$base/sway.pid")" 2>/dev/null || true
	pkill -f "dbus-daemon --session --address=$DBUS_SESSION_BUS_ADDRESS" || true
	rm -f "$XDG_RUNTIME_DIR/bus" "$base/sway.pid"
	;;
esac
