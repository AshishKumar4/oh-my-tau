#!/usr/bin/env bash
# The installer against releases made here, in a home of its own: a throwaway signing key, two versions of the
# packed omoi given, and the ways a release goes wrong. It runs as `curl -fsSL https://omoi.sh/install | sh` does:
# fetched by curl and read by this system's sh from its input. Nothing outside the folder it makes is touched.
#
#   scripts/release/test-install.sh <omoi-<os>-<arch>.tar.gz> [<omoi-app-linux-<arch>.tar.gz>]
set -euo pipefail

archive="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
running=""
cleanup() {
	[ -z "$running" ] || kill "$running" 2>/dev/null || true
	rm -rf "$work"
}
trap cleanup EXIT
case "$(uname -s)" in Darwin) os=darwin ;; *) os=linux ;; esac
case "$(uname -m)" in x86_64 | amd64) arch=x64 ;; *) arch=arm64 ;; esac
[ "$os" = darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ] && arch=arm64
name="omoi-$os-$arch.tar.gz"
if [ "$os" = darwin ]; then app_name=omoi-app-darwin.zip; else app_name="omoi-app-linux-$arch.tar.gz"; fi
echo "     sh is $(readlink -f /bin/sh 2>/dev/null || echo /bin/sh)"

home="$work/home"
mkdir -p "$home" "$work/releases"
ssh-keygen -q -t ed25519 -N '' -C omoi-release -f "$work/key"
# The installer as published, with this test's key in place of the release key.
key="$(cut -d' ' -f1,2 "$work/key.pub")"
sed "s|^RELEASE_KEY=.*|RELEASE_KEY='$key'|" "$repo/scripts/install.sh" >"$work/install.sh"

sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

# release VERSION ARCHIVE [APP]: a signed manifest for VERSION in releases/VERSION, and as the newest in releases/.
release() {
	local version="$1" file="$2" app="${3:-}" dir="$work/releases/$1" f
	mkdir -p "$dir"
	cp "$file" "$dir/$name"
	[ -z "$app" ] || cp "$app" "$dir/$app_name"
	{
		echo "omoi-release 1"
		echo "version $version"
		for f in "$name" ${app:+"$app_name"}; do
			echo "file $f $(wc -c <"$dir/$f" | tr -d ' ') $(sha "$dir/$f") file://$dir/$f"
		done
	} >"$dir/manifest.txt"
	rm -f "$dir/manifest.txt.sig"
	ssh-keygen -q -Y sign -n omoi-release -f "$work/key" "$dir/manifest.txt"
	cp "$dir/manifest.txt" "$dir/manifest.txt.sig" "$work/releases/"
}

# The installer as a new user runs it, `curl … | sh`: own home, own PATH, no terminal, the script on sh's input.
installer_from() {
	local releases="$1"
	shift
	curl -fsSL "file://$work/install.sh" |
		env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin" HOME="$home" TMPDIR="$work" TERM=dumb OMOI_RELEASES="$releases" \
			sh -s -- --no-app --no-record --no-agy "$@"
}
run_installer() { installer_from "file://$work/releases" "$@"; }

pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
data="$home/.local/share/omoi" bin="$home/.local/bin"
current() { basename "$(readlink "$data/current")"; }
leftovers() { [ -n "$(find "$data" "$data/versions" -maxdepth 1 \( -name '.new-*' -o -name '.current-*' \))" ]; }

release 0.0.1 "$archive"
run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "first install"; }
[ "$(current)" = 0.0.1 ] || fail "current is $(current), not 0.0.1"
[ "$(readlink "$bin/omoi")" = "$data/current/omoi" ] && [ "$(readlink "$bin/omp")" = "$data/current/omoi" ] || fail "links"
said="$(env -i HOME="$home" "$bin/omoi" --version)"
case "$said" in "omoi "*) ;; *) fail "omoi --version through the link said: $said" ;; esac
grep -qx "link $bin/omoi" "$data/installed" && grep -qx "link $bin/omp" "$data/installed" || fail "receipt"
pass "curl … | sh installs 0.0.1: links omoi and omp, receipt, starts through the link"

run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "second run"; }
grep -q "is installed, the newest release" "$work/log" && [ "$(current)" = 0.0.1 ] || fail "second run changed something"
pass "run again: nothing to do"

release 0.0.2 "$archive"
run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "update to 0.0.2"; }
[ "$(current)" = 0.0.2 ] && [ -x "$data/versions/0.0.1/omoi" ] || fail "update to 0.0.2 kept 0.0.1"
pass "updates to 0.0.2; 0.0.1 stays beside it"

run_installer --rollback >"$work/log" 2>&1 || { cat "$work/log"; fail "rollback"; }
[ "$(current)" = 0.0.1 ] && [ "$(cat "$data/skip")" = 0.0.2 ] || fail "rollback"
pass "--rollback: back to 0.0.1 without the network, 0.0.2 held back"
run_installer --rollback >"$work/log" 2>&1 && fail "rollback past the oldest"
[ "$(current)" = 0.0.1 ] || fail "a refused rollback changed current"
pass "--rollback with nothing older refuses and changes nothing"
run_installer >/dev/null 2>&1 && [ "$(current)" = 0.0.2 ] && ! [ -e "$data/skip" ] || fail "install after rollback"
pass "installing by hand again takes 0.0.2 and lifts the hold"

# Versions are compared as semver orders them: 0.0.10 after 0.0.9, a prerelease before its release, rc.10 after rc.9.
for pair in 0.0.9:0.0.10 0.1.0-rc.9:0.1.0-rc.10 0.1.0-rc.1:0.1.0 0.1.0-alpha:0.1.0-beta 0.1.0-rc.1:0.1.0-rc.1.1 1.9.9:2.0.0; do
	before="${pair%%:*}" after="${pair#*:}"
	rm -rf "$data/versions/$before" "$data/versions/$after"
	cp -R "$data/versions/0.0.2" "$data/versions/$before"
	cp -R "$data/versions/0.0.2" "$data/versions/$after"
	(cd "$data" && ln -sfn "versions/$after" current)
	run_installer --rollback >"$work/log" 2>&1 || { cat "$work/log"; fail "rollback from $after"; }
	[ "$(current)" = "$before" ] || fail "rollback from $after went to $(current), not $before"
	rm -rf "$data/versions/$before" "$data/versions/$after" "$data/skip"
done
(cd "$data" && ln -sfn versions/0.0.2 current)
pass "versions are ordered as semver orders them"

# A manifest signed by another key.
release 0.0.3 "$archive"
ssh-keygen -q -t ed25519 -N '' -f "$work/other"
rm "$work/releases/0.0.3/manifest.txt.sig"
ssh-keygen -q -Y sign -n omoi-release -f "$work/other" "$work/releases/0.0.3/manifest.txt"
cp "$work/releases/0.0.3/manifest.txt.sig" "$work/releases/"
run_installer >"$work/log" 2>&1 && fail "a manifest signed by another key was taken"
grep -q "does not carry Omoi's signature" "$work/log" && [ "$(current)" = 0.0.2 ] && ! [ -e "$data/versions/0.0.3" ] || fail "wrong signature"
pass "a manifest signed by another key: refused, nothing changed"

# A manifest changed after signing.
release 0.0.3 "$archive"
sed -i.orig 's/^version 0.0.3$/version 0.0.9/' "$work/releases/manifest.txt"
run_installer >"$work/log" 2>&1 && fail "a changed manifest was taken"
[ "$(current)" = 0.0.2 ] || fail "changed manifest"
pass "a manifest changed after signing: refused, nothing changed"

# A download that does not match its checksum: one byte of it changed, to whatever it was not.
release 0.0.3 "$archive"
byte=$(od -An -tu1 -j100 -N1 "$work/releases/0.0.3/$name" | tr -d ' ')
printf "\\$(printf %o $(((byte + 1) % 256)))" | dd of="$work/releases/0.0.3/$name" bs=1 seek=100 count=1 conv=notrunc 2>/dev/null
[ "$(od -An -tu1 -j100 -N1 "$work/releases/0.0.3/$name" | tr -d ' ')" != "$byte" ] || fail "the download could not be changed"
run_installer >"$work/log" 2>&1 && fail "a damaged download was installed"
grep -q "does not match the checksum" "$work/log" && [ "$(current)" = 0.0.2 ] && ! [ -e "$data/versions/0.0.3" ] || fail "damaged download"
! leftovers || fail "a damaged download left files"
pass "a damaged download: refused, nothing changed, nothing left"

# A version that does not start.
mkdir -p "$work/broken"
printf '#!/bin/sh\necho "broken build" >&2\nexit 3\n' >"$work/broken/omoi"
chmod 755 "$work/broken/omoi"
tar -C "$work/broken" -czf "$work/broken.tar.gz" omoi
release 0.0.4 "$work/broken.tar.gz"
run_installer >"$work/log" 2>&1 && fail "a version that does not start was installed"
grep -q "did not start on this computer" "$work/log" && [ "$(current)" = 0.0.2 ] && ! [ -e "$data/versions/0.0.4" ] || fail "broken version"
! leftovers || fail "a broken version left files"
pass "a version that does not start: refused, nothing changed, nothing left"

# No network: the manifest cannot be fetched.
installer_from "file://$work/nowhere" >"$work/log" 2>&1 && fail "no manifest"
grep -q "Could not fetch file://$work/nowhere/manifest.txt. Check the network" "$work/log" && [ "$(current)" = 0.0.2 ] || fail "no network"
pass "no network: says so, nothing changed"

# Programs it did not install keep their names.
release 0.0.5 "$archive"
rm "$bin/omp"
sed -i.orig '/omp$/d' "$data/installed"
printf '#!/bin/sh\necho other omp\n' >"$bin/omp"
chmod 755 "$bin/omp"
run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "install beside a foreign omp"; }
[ "$("$bin/omp")" = "other omp" ] && grep -q "omp is another program, so it stays" "$work/log" || fail "foreign omp"
pass "an omp of its own stays, and omoi is installed"

run_installer --from-source >"$work/log" 2>&1 && fail "a build from source went over a release"
pass "--from-source refuses while a release is installed"

run_installer --uninstall >"$work/log" 2>&1 || { cat "$work/log"; fail "uninstall"; }
! [ -e "$data" ] && ! [ -L "$bin/omoi" ] && [ "$("$bin/omp")" = "other omp" ] || fail "uninstall"
pass "--uninstall takes away what it installed, and the omp of its own stays"
# What omoi itself keeps (~/.omp: sessions, settings, logins) is the user's, and stays.
[ "$(cd "$home" && find . -mindepth 1 | grep -v '^./.local/bin/omp$' | grep -vE '^\./\.local(/bin|/share)?$|^\./\.omp(/|$)' | head -1)" = "" ] ||
	fail "left in the home: $(cd "$home" && find . -mindepth 1 -not -path './.omp/*')"
pass "nothing else left in the home but what omoi keeps for the user in ~/.omp"

# A foreign omoi: nothing is written.
rm -rf "$home" && mkdir -p "$bin"
printf '#!/bin/sh\necho other omoi\n' >"$bin/omoi"
chmod 755 "$bin/omoi"
run_installer >"$work/log" 2>&1 && fail "installed over a foreign omoi"
[ "$("$bin/omoi")" = "other omoi" ] && ! [ -L "$bin/omp" ] || fail "foreign omoi"
! [ -e "$home/.local/share/omoi" ] || fail "an omoi of its own: the installer wrote $home/.local/share/omoi"
pass "an omoi of its own: refused before writing anything"

# The Linux app, when its archive is given: installed with --app, kept through an update, taken away again.
if [ "$os" = linux ] && [ -n "${2:-}" ]; then
	app_archive="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
	rm -rf "$home" && mkdir -p "$home"
	desktop="$home/.local/share/applications/dev.omp_remote.Omoi.desktop"
	icon="$home/.local/share/icons/hicolor/scalable/apps/dev.omp_remote.Omoi.svg"
	release 0.1.0 "$archive" "$app_archive"
	run_installer --app >"$work/log" 2>&1 || { cat "$work/log"; fail "install with --app"; }
	[ -x "$data/versions/0.1.0/app/omoi-desktop" ] && [ -f "$icon" ] || { cat "$work/log"; fail "the app was not installed"; }
	grep -qx "Exec=$data/current/app/omoi-desktop" "$desktop" || fail "the entry's Exec line: $(grep ^Exec "$desktop")"
	[ "$(readlink "$bin/omoi-desktop")" = "$data/current/app/omoi-desktop" ] && grep -qx linux-app "$data/installed" || fail "app link or receipt"
	pass "--app installs the Linux app: its entry starts the current version, its icon, omoi-desktop on the PATH"
	release 0.1.1 "$archive" "$app_archive"
	run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "update with the app"; }
	[ "$(current)" = 0.1.1 ] && [ -x "$data/versions/0.1.1/app/omoi-desktop" ] || fail "the update left the app behind"
	pass "an update brings the app along without asking again"
	run_installer --uninstall >"$work/log" 2>&1 || { cat "$work/log"; fail "uninstall with the app"; }
	! [ -e "$desktop" ] && ! [ -e "$icon" ] && ! [ -L "$bin/omoi-desktop" ] && ! [ -e "$data" ] || fail "uninstall left the app's files"
	pass "--uninstall takes the app's entry, icon and command away too"
fi

# The Mac app, on macOS 26 and later, with a stand-in for Omoi.app: a bundle whose program is a copy of sleep that
# names its version. Installed into ~/Applications, never over one the installer did not put there, never while it
# runs, and placed after it quits.
if [ "$os" = darwin ] && [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 26 ]; then
	mac_app="$home/Applications/Omoi.app"
	stand_in() {
		local dir="$work/app-$1"
		mkdir -p "$dir/Omoi.app/Contents/MacOS"
		cp /bin/sleep "$dir/Omoi.app/Contents/MacOS/Omoi"
		echo "$1" >"$dir/Omoi.app/Contents/version"
		(cd "$dir" && ditto -c -k --keepParent Omoi.app "$dir/$app_name")
		printf '%s' "$dir/$app_name"
	}
	app_version() { cat "$mac_app/Contents/version"; }

	# One the user put there: it stays, and the installer takes no charge of it.
	rm -rf "$home" && mkdir -p "$mac_app"
	echo mine >"$mac_app/mine"
	release 0.1.0 "$archive" "$(stand_in 0.1.0)"
	run_installer --app >"$work/log" 2>&1 || { cat "$work/log"; fail "install beside an app of the user's"; }
	[ "$(cat "$mac_app/mine")" = mine ] && ! grep -q '^mac-app' "$data/installed" && grep -q "is not one this installer put there" "$work/log" ||
		fail "an app of the user's was changed or taken in charge"
	run_installer --uninstall >"$work/log" 2>&1 || { cat "$work/log"; fail "uninstall beside an app of the user's"; }
	[ "$(cat "$mac_app/mine")" = mine ] || fail "--uninstall took an app of the user's"
	pass "an Omoi.app the user put in ~/Applications stays as it is, through install and uninstall"

	rm -rf "$home" && mkdir -p "$home"
	run_installer --app >"$work/log" 2>&1 || { cat "$work/log"; fail "install with --app"; }
	[ "$(app_version)" = 0.1.0 ] && [ -d "$data/versions/0.1.0/Omoi.app" ] && grep -qx "mac-app $mac_app" "$data/installed" ||
		{ cat "$work/log"; fail "the Mac app was not installed"; }
	pass "--app installs Omoi.app into ~/Applications, from the release's own folder"

	"$mac_app/Contents/MacOS/Omoi" 600 &
	running=$!
	release 0.1.1 "$archive" "$(stand_in 0.1.1)"
	run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "update while the app runs"; }
	[ "$(current)" = 0.1.1 ] && [ "$(app_version)" = 0.1.0 ] && grep -q "Omoi.app is open" "$work/log" && kill -0 "$running" ||
		{ cat "$work/log"; fail "the update changed the app while it ran"; }
	pass "an update while the app runs installs omoi and leaves the running app as it is"
	kill "$running" && wait "$running" 2>/dev/null || true
	running=""
	run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "the run after the app quit"; }
	[ "$(app_version)" = 0.1.1 ] || { cat "$work/log"; fail "the app was not placed after it quit"; }
	pass "once it has quit, the new app takes its place"
	run_installer --rollback >"$work/log" 2>&1 && [ "$(current)" = 0.1.0 ] && [ "$(app_version)" = 0.1.0 ] ||
		{ cat "$work/log"; fail "rollback with the app"; }
	pass "--rollback brings the app of the version before back too"
	run_installer --uninstall >"$work/log" 2>&1 || { cat "$work/log"; fail "uninstall with the app"; }
	! [ -e "$mac_app" ] && ! [ -e "$data" ] || fail "uninstall left the app"
	pass "--uninstall takes the app away"
fi

echo "installer: all passed"
