#!/bin/sh
# Builds Omoi for the desktop and installs it for you alone: the program omoi-desktop, its entry in the applications,
# and its icon. It writes over and takes away only what it installed itself and nobody changed since.
#   scripts/install.sh              build and install into ~/.local
#   scripts/install.sh --uninstall  take it away again
# PREFIX=/some/where installs there instead.
set -eu

prefix=${PREFIX:-$HOME/.local}
here=$(cd "$(dirname "$0")/.." && pwd)
id=dev.omp_remote.Omoi
bin=$prefix/bin/omoi-desktop
desktop=$prefix/share/applications/$id.desktop
icons=$prefix/share/icons/hicolor
icon=$icons/scalable/apps/$id.svg
symbolic=$icons/symbolic/apps/$id-symbolic.svg
# What this script installed, each file with its checksum then.
record=$prefix/share/omoi-desktop/installed

case $prefix in
*'
'*)
	echo "A folder with a line break in its name cannot be written into the desktop entry." >&2
	exit 1
	;;
esac
command -v sha256sum >/dev/null 2>&1 || { echo "The installer needs sha256sum, of coreutils." >&2; exit 1; }

# The checksum this script recorded for a file, or nothing.
recorded() {
	if [ -f "$record" ]; then
		FILE=$1 awk 'substr($0, 67) == ENVIRON["FILE"] { print substr($0, 1, 64) }' "$record"
	fi
}

# Whether the file is the one this script put there, unchanged.
ours() {
	sum=$(recorded "$1")
	[ -n "$sum" ] && [ "$(sha256sum <"$1" | cut -c1-64)" = "$sum" ]
}

refresh() {
	# The desktop finds a new or removed entry and icon at once where these tools are there.
	if command -v update-desktop-database >/dev/null 2>&1; then
		update-desktop-database -q "$prefix/share/applications" || echo "The list of applications is not made anew; it shows the change after you log in again." >&2
	fi
	# An icon cache that is there must be made anew, or it hides the icon; none is made where there was none.
	if [ -e "$icons/icon-theme.cache" ] && command -v gtk4-update-icon-cache >/dev/null 2>&1; then
		gtk4-update-icon-cache -q -t -f "$icons" || echo "The icon cache is not made anew; the icon shows after you log in again." >&2
	fi
}

if [ "${1:-}" = "--uninstall" ]; then
	[ -f "$record" ] || { echo "This script installed nothing in $prefix: there is nothing to take away."; exit 0; }
	kept=0
	for file in "$bin" "$desktop" "$icon" "$symbolic"; do
		if [ -n "$(recorded "$file")" ] && [ -e "$file" ]; then
			if ours "$file"; then
				rm -f "$file"
			else
				echo "$file changed since it was installed, so it stays." >&2
				kept=1
			fi
		fi
	done
	rm -f "$record"
	rmdir "$(dirname "$record")"
	refresh
	if [ $kept = 1 ]; then
		echo "The rest of Omoi is taken away. What it kept stays in ~/.local/share/omoi-desktop and ~/.config/omoi-desktop."
	else
		echo "Omoi is taken away. What it kept stays in ~/.local/share/omoi-desktop and ~/.config/omoi-desktop."
	fi
	exit $kept
fi

# Nothing is written while one file in the way is not this script's own.
for file in "$bin" "$desktop" "$icon" "$symbolic"; do
	if [ -e "$file" ] && ! ours "$file"; then
		echo "$file is there and was not installed by this script, or was changed since. Nothing was changed." >&2
		echo "Move it away, or install elsewhere with PREFIX=/some/where." >&2
		exit 1
	fi
done

command -v cargo >/dev/null 2>&1 || { echo "Omoi needs Rust to build: https://rustup.rs" >&2; exit 1; }
cd "$here"
cargo build --release -p omoi-desktop
install -Dm755 "${CARGO_TARGET_DIR:-target}/release/omoi-desktop" "$bin"
# The entry names the program by its full path, as the Desktop Entry spec quotes and escapes it: the desktop's PATH may
# not have ~/.local/bin.
case $bin in
*[!A-Za-z0-9/._+-]*) exec_value=$(printf '%s' "$bin" | sed -e 's/[\\"`$]/\\&/g' -e 's/^/"/' -e 's/$/"/' -e 's/\\/\\\\/g' -e 's/%/%%/g') ;;
*) exec_value=$bin ;;
esac
mkdir -p "$(dirname "$desktop")"
EXEC=$exec_value awk '$0 == "Exec=omoi-desktop" { print "Exec=" ENVIRON["EXEC"]; next } { print }' "data/$id.desktop" >"$desktop"
install -Dm644 "data/icons/hicolor/scalable/apps/$id.svg" "$icon"
install -Dm644 "data/icons/hicolor/symbolic/apps/$id-symbolic.svg" "$symbolic"
mkdir -p "$(dirname "$record")"
for file in "$bin" "$desktop" "$icon" "$symbolic"; do
	printf '%s  %s\n' "$(sha256sum <"$file" | cut -c1-64)" "$file"
done >"$record"
refresh
echo "Omoi is installed: $bin. Open it from your applications."
