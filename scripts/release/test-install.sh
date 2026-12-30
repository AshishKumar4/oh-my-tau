#!/usr/bin/env bash
# The installer against releases made here, in a home of its own: a throwaway signing key, two versions of the
# packed omoi given, and the ways a release goes wrong. Nothing outside the folder it makes is touched.
#
#   scripts/release/test-install.sh <omoi-<os>-<arch>.tar.gz>
set -euo pipefail

archive="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
case "$(uname -s)" in Darwin) os=darwin ;; *) os=linux ;; esac
case "$(uname -m)" in x86_64 | amd64) arch=x64 ;; *) arch=arm64 ;; esac
[ "$os" = darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ] && arch=arm64
name="omoi-$os-$arch.tar.gz" app_name="omoi-app-linux-$arch.tar.gz"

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

# The installer as a new user runs it: own home, own PATH, no terminal.
run_installer() {
	env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin" HOME="$home" TMPDIR="$work" TERM=dumb OMOI_RELEASES="file://$work/releases" \
		bash "$work/install.sh" --no-app --no-record --no-agy "$@" </dev/null
}

pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
data="$home/.local/share/omoi" bin="$home/.local/bin"
current() { basename "$(readlink "$data/current")"; }
leftovers() { ls -a "$data" "$data/versions" | grep -E '^\.(new|current)-'; }

release 0.0.1 "$archive"
run_installer >"$work/log" 2>&1 || { cat "$work/log"; fail "first install"; }
[ "$(current)" = 0.0.1 ] || fail "current is $(current), not 0.0.1"
[ "$(readlink "$bin/omoi")" = "$data/current/omoi" ] && [ "$(readlink "$bin/omp")" = "$data/current/omoi" ] || fail "links"
env -i HOME="$home" "$bin/omoi" --version | grep -q '^omoi ' || fail "omoi --version through the link"
grep -qx "link $bin/omoi" "$data/installed" && grep -qx "link $bin/omp" "$data/installed" || fail "receipt"
pass "installs 0.0.1: links omoi and omp, receipt, starts through the link"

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

# A download that does not match its checksum.
release 0.0.3 "$archive"
printf 'x' | dd of="$work/releases/0.0.3/$name" bs=1 seek=100 count=1 conv=notrunc 2>/dev/null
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
env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin" HOME="$home" TMPDIR="$work" TERM=dumb OMOI_RELEASES="file://$work/nowhere" \
	bash "$work/install.sh" --no-app --no-record --no-agy </dev/null >"$work/log" 2>&1 && fail "no manifest"
grep -q "Could not fetch the release manifest" "$work/log" && [ "$(current)" = 0.0.2 ] || fail "no network"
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
if [ -n "${2:-}" ]; then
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

echo "installer: all passed"
