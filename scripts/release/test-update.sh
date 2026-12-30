#!/usr/bin/env bash
# omoi updating itself, as built for this runner: two builds that trust a throwaway key (OMOI_RELEASE_KEY, which the
# build takes in place of the installer's), the first installed by the installer in a home of its own, the second
# published beside it. A client connected to the first keeps running through the update; rollback needs no network.
#
#   scripts/release/test-update.sh <target, e.g. linux-x64>
set -euo pipefail

target="$1"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
home="$work/home" data="$work/home/.local/share/omoi" bin="$work/home/.local/bin"
mkdir -p "$home" "$work/releases"
# End what the builds under test left running, and wait until it has: it writes into the folder this removes.
stop_left() {
	pkill -f "$1" 2>/dev/null || true
	for _ in $(seq 1 50); do pgrep -f "$1" >/dev/null || return 0; sleep 0.1; done
	pkill -9 -f "$1" 2>/dev/null || true
	sleep 0.2
}
client=""
cleanup() {
	[ -n "$client" ] && kill "$client" 2>/dev/null
	# What the versions under test started and left running.
	stop_left "$work/home/.local/share/omoi/"
	rm -rf "$work"
}
trap cleanup EXIT

pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; [ -f "$work/log" ] && cat "$work/log" >&2; exit 1; }
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
current() { basename "$(readlink "$data/current")"; }

ssh-keygen -q -t ed25519 -N '' -C omoi-release -f "$work/key"
key="$(cut -d' ' -f1,2 "$work/key.pub")"
sed "s|^RELEASE_KEY=.*|RELEASE_KEY='$key'|" "$repo/scripts/install.sh" >"$work/install.sh"
for version in 0.0.1 0.0.2; do
	(cd "$repo/packages/coding-agent" && OMOI_RELEASE_VERSION="$version" OMOI_RELEASE_KEY="$key" CROSS_TARGET="$target" bun run build >/dev/null)
	mkdir -p "$work/releases/$version"
	bash "$repo/scripts/release/package.sh" "$repo/packages/coding-agent/dist/omp-$target" \
		"$work/releases/$version/omoi-$target.tar.gz" >/dev/null
done

# The build the installer picks on this machine. An Intel build tested on Apple silicon (under Rosetta) is listed
# under that name too: the installer takes the Mac's own, omoi updating itself takes its own.
case "$(uname -s)-$(uname -m)" in
	Darwin-arm64) host=darwin-arm64 ;; Darwin-x86_64) host=darwin-x64 ;;
	Linux-aarch64 | Linux-arm64) host=linux-arm64 ;; *) host=linux-x64 ;;
esac

# Publish VERSION as the newest release.
publish() {
	local dir="$work/releases/$1" file="omoi-$target.tar.gz" name
	[ "$host" = "$target" ] || cp "$dir/$file" "$dir/omoi-$host.tar.gz"
	{
		echo "omoi-release 1"
		echo "version $1"
		for name in "$file" "omoi-$host.tar.gz"; do
			if [ -f "$dir/$name" ]; then echo "file $name $(wc -c <"$dir/$name" | tr -d ' ') $(sha "$dir/$name") file://$dir/$name"; fi
		done | sort -u
	} >"$dir/manifest.txt"
	rm -f "$dir/manifest.txt.sig"
	ssh-keygen -q -Y sign -n omoi-release -f "$work/key" "$dir/manifest.txt"
	cp "$dir/manifest.txt" "$dir/manifest.txt.sig" "$work/releases/"
}

# A new user's environment: nothing of this shell's, and a tmux of its own.
fresh() {
	env -i PATH="$bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$home" TMPDIR="$work" TMUX_TMPDIR="$work" TERM=dumb \
		OMOI_RELEASES="file://$work/releases" "$@"
}

publish 0.0.1
fresh sh "$work/install.sh" --no-app --no-record --no-agy </dev/null >"$work/log" 2>&1 || fail "install 0.0.1"
said="$(fresh omoi --version)"
case "$said" in "omoi 0.0.1 (omp/"*) ;; *) fail "omoi --version after install: $said" ;; esac
pass "the installer installs 0.0.1"

# A client of 0.0.1 that stays connected, as the desktop app's is: its input a pipe, as an app or ssh gives it,
# held open by a writer of its own until the test lets go.
(while [ -d "$work" ] && ! [ -e "$work/let-go" ]; do sleep 0.2; done) |
	env -i PATH="$bin:/usr/bin:/bin" HOME="$home" TMPDIR="$work" TMUX_TMPDIR="$work" TERM=dumb "$bin/omoi" remote stdio \
		>"$work/client.out" 2>&1 &
client=$!
for _ in $(seq 1 100); do grep -q . "$work/client.out" && break; sleep 0.2; done
kill -0 "$client" || fail "the connected client did not start: $(cat "$work/client.out")"

fresh omoi update >"$work/log" 2>&1 || fail "omoi update with nothing newer"
grep -q "0.0.1 is the newest release" "$work/log" || fail "omoi update with nothing newer said: $(cat "$work/log")"
pass "omoi update: 0.0.1 is the newest"

publish 0.0.2
fresh omoi update --check >"$work/log" 2>&1 && grep -q "0.0.2 is out" "$work/log" || fail "omoi update --check"
fresh omoi update >"$work/log" 2>&1 || fail "omoi update to 0.0.2"
said="$(fresh omoi --version)"
[ "$(current)" = 0.0.2 ] && case "$said" in "omoi 0.0.2 "*) ;; *) false ;; esac || fail "after the update, omoi is $said"
kill -0 "$client" || fail "the update stopped the connected client"
if [ -e "/proc/$client/exe" ]; then
	[ "$(readlink "/proc/$client/exe")" = "$(cd "$data/versions/0.0.1" && pwd -P)/omoi" ] || fail "the client now runs $(readlink "/proc/$client/exe")"
fi
pass "omoi update installs 0.0.2, checked and started once; the connected client of 0.0.1 runs on, unchanged"

fresh omoi update --rollback >"$work/log" 2>&1 || fail "omoi update --rollback"
said="$(fresh omoi --version)"
[ "$(current)" = 0.0.1 ] && case "$said" in "omoi 0.0.1 "*) ;; *) false ;; esac || fail "rollback: omoi is $said"
fresh omoi update >"$work/log" 2>&1 && grep -q "0.0.1 is the newest release" "$work/log" && [ "$(current)" = 0.0.1 ] ||
	fail "after a rollback, omoi update took 0.0.2 again"
pass "omoi update --rollback: 0.0.1 again, and 0.0.2 is not taken again"

# The background look a session starts: a fresh install of 0.0.1 with 0.0.2 out.
touch "$work/let-go"
for _ in $(seq 1 50); do kill -0 "$client" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$client" 2>/dev/null; then
	# What else holds a pipe of its, what it said, and how it stands: what to look at.
	lsof -p "$client" 2>&1 | grep -iE "pipe|fifo|COMMAND" | sed 's/^/     /' || true
	ps -o pid,ppid,stat,command -p "$client" 2>&1 | sed 's/^/     /' || true
	tail -c 600 "$work/client.out" | sed 's/^/     /'
	fail "the client did not end with its input"
fi
client=""
pass "the connected client ends as soon as its input, a pipe, does"
fresh sh "$work/install.sh" --uninstall </dev/null >"$work/log" 2>&1 || fail "uninstall"
publish 0.0.1
fresh sh "$work/install.sh" --no-app --no-record --no-agy </dev/null >"$work/log" 2>&1 || fail "install 0.0.1 again"
publish 0.0.2
fresh omoi update --background >"$work/log" 2>&1 || fail "omoi update --background"
[ "$(current)" = 0.0.2 ] && grep -q "Omoi 0.0.2 now (it was 0.0.1)" "$data/update/notice" || fail "background update: $(cat "$data/update/notice" 2>&1)"
pass "omoi update --background installs 0.0.2 and leaves the next session one line"
fresh omoi config set update.auto false >/dev/null
said="$(fresh omoi config get update.auto --json)"
case "$said" in *'"value": false'*) ;; *) fail "update.auto off: $said" ;; esac
fresh sh "$work/install.sh" --uninstall </dev/null >"$work/log" 2>&1 || fail "uninstall"
publish 0.0.1
fresh sh "$work/install.sh" --no-app --no-record --no-agy </dev/null >"$work/log" 2>&1 || fail "install 0.0.1 a third time"
publish 0.0.2
fresh omoi update --background >"$work/log" 2>&1 || fail "omoi update --background, turned off"
[ "$(current)" = 0.0.1 ] && ! [ -e "$data/update/notice" ] || fail "update.auto off, the background look installed $(current)"
pass "update.auto turned off: the background look installs nothing"

fresh sh "$work/install.sh" --uninstall </dev/null >"$work/log" 2>&1 || fail "uninstall"
! [ -e "$data" ] && ! [ -e "$bin/omoi" ] && ! [ -e "$bin/omp" ] || fail "uninstall left $(ls -la "$bin" "$data" 2>&1)"
pass "the installer's --uninstall takes all of it away"

echo "update: all passed"
