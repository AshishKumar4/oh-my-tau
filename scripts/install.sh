#!/usr/bin/env bash
# Install, update, roll back or uninstall Omoi, a fork of oh-my-pi. Run with --help for the options.
#
#   curl -fsSL https://omoi.sh/install | bash
#
# Nothing runs before main() at the very end, so a download cut short does nothing.

set -euo pipefail

# The public half of the key Omoi's releases are signed with (scripts/release/publish.ts). A release is installed
# only when its manifest carries this key's signature. The builds take the key from this line too
# (packages/coding-agent/scripts/compile-binary.ts), so it is written in one place.
RELEASE_KEY=''
RELEASE_REPO='https://github.com/AshishKumar4/omoi'

usage() {
	cat <<'EOF'
Install or update Omoi (a fork of oh-my-pi): the finished build for this computer, checked against its signature.

  curl -fsSL https://omoi.sh/install | bash
  curl -fsSL https://omoi.sh/install | bash -s -- [options]

Run it again to update. Omoi also updates itself in the background (omoi update --help says how, and how to
turn that off). It never writes over a program it did not install.

Options:
  --app             also install the Omoi app (macOS 27 on Apple silicon, or Linux with GTK 4.22), without asking
  --no-app          leave the app out
  --version <v>     install release <v> instead of the newest
  --rollback        go back to the version installed before this one, without the network
  --uninstall       take away what this installer put here; your sessions and settings in ~/.omp stay
  --from-source     build from source instead, as a developer would: needs Bun and Rust, takes minutes
  --agy, --no-agy   set up Antigravity CLI (agy), or skip that step, without asking
  --no-record       skip recording client profiles (Claude Code, Codex, Gemini CLI)
  --record-only     only record client profiles; install nothing
  -y, --yes         answer yes to every question
  -h, --help        show this help

Environment:
  OMOI_HOME      where releases are kept (default: ~/.local/share/omoi)
  OMOI_BIN       where the omoi and omp commands go (default: ~/.local/bin)
  OMOI_RELEASES  where the newest signed manifest is read (default: https://omoi.sh)

With --from-source:
  OMP_INSTALL_DIR            where omp goes (default: where omp is now, else ~/.local/bin)
  OMP_INSTALL_SRC            source checkout (default: ~/.omp/src/oh-my-pi)
  OMP_INSTALL_REPO           repository to build (default: the Omoi GitHub repository)
  OMP_INSTALL_BRANCH         branch to build (default: main)
  OMP_HARNESS_CACHE_DIR      client profile cache (default: ~/.omp/cache/harness)
  OMP_HARNESS_CLAUDE_MODELS  Claude models to record a profile for
EOF
}

OMOI_HOME="${OMOI_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/omoi}"
BIN_DIR="${OMOI_BIN:-$HOME/.local/bin}"
RELEASES="${OMOI_RELEASES:-https://omoi.sh}"
# What the installer put here, one `<kind> <path>` per line: --uninstall takes these away and nothing else.
RECEIPT="$OMOI_HOME/installed"
# A version rolled back from: the updater installs nothing up to it again, only a newer release.
SKIP_FILE="$OMOI_HOME/skip"

REPO="${OMP_INSTALL_REPO:-https://github.com/AshishKumar4/omoi.git}"
BRANCH="${OMP_INSTALL_BRANCH:-main}"
SRC_DIR="${OMP_INSTALL_SRC:-$HOME/.omp/src/oh-my-pi}"
CACHE_DIR="${OMP_HARNESS_CACHE_DIR:-$HOME/.omp/cache/harness}"

MODE=release
APP=ask
WANT_VERSION=""
DO_RECORD=1
AGY=ask
ASSUME_YES=0
ARGS=("$@")
# The PATH the user's shell has, before this script adds tool homes to it (kept across the re-exec below).
ORIGINAL_PATH="${OMP_INSTALL_ORIGINAL_PATH:-$PATH}"

parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
			--app) APP=yes ;;
			--no-app) APP=no ;;
			--version)
				[ $# -gt 1 ] || die "--version needs a version, such as --version 0.1.0"
				WANT_VERSION="${2#v}"
				shift
				;;
			--rollback) MODE=rollback ;;
			--uninstall) MODE=uninstall ;;
			--from-source) MODE=source ;;
			--agy) AGY=yes ;;
			--no-agy) AGY=no ;;
			--no-record) DO_RECORD=0 ;;
			--record-only) MODE=record ;;
			-y | --yes) ASSUME_YES=1 ;;
			-h | --help) usage; exit 0 ;;
			*) printf 'unknown option: %s (try --help)\n' "$1" >&2; exit 2 ;;
		esac
		shift
	done
	# The source checkout's own installer, which a --from-source run continues with.
	[ "${OMP_INSTALL_FETCHED:-0}" = 1 ] && MODE=source
	return 0
}

# ─── output and questions ───────────────────────────────────────────────────

if [ -t 1 ]; then
	BOLD=$'\033[1m' DIM=$'\033[2m' GREEN=$'\033[32m' YELLOW=$'\033[33m' RED=$'\033[31m' RESET=$'\033[0m'
else
	BOLD='' DIM='' GREEN='' YELLOW='' RED='' RESET=''
fi
step() { printf '\n%s==> %s%s\n' "$BOLD" "$*" "$RESET"; }
info() { printf '    %s\n' "$*"; }
ok() { printf '    %s✓%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '    %s!%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die() { printf '\n%serror:%s %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }

# `curl ... | bash` hands the script to bash on stdin, so questions read the terminal.
has_tty() { [ -t 1 ] && (: </dev/tty) 2>/dev/null; }

# ask QUESTION DEFAULT(y|n): yes or no, from the terminal; --yes answers yes, no terminal answers the default.
ask() {
	local question="$1" default="$2" hint answer
	[ "$ASSUME_YES" = 1 ] && return 0
	if ! has_tty; then [ "$default" = y ]; return; fi
	[ "$default" = y ] && hint="[Y/n]" || hint="[y/N]"
	printf '    %s %s ' "$question" "$hint" >/dev/tty
	read -r answer </dev/tty || answer=""
	case "${answer:-$default}" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

# The command that runs this installer again with the given options.
rerun_hint() {
	if [ "$MODE" = source ] && [ -f "$SRC_DIR/scripts/install.sh" ]; then
		printf '%s --from-source %s' "$SRC_DIR/scripts/install.sh" "$*"
	else
		printf 'curl -fsSL https://omoi.sh/install | bash -s -- %s' "$*"
	fi
}

# ─── versions ───────────────────────────────────────────────────────────────

# Whether semantic version $1 is older than $2. Releases are x.y.z, and a prerelease (x.y.z-rc.1) comes before x.y.z.
version_older() {
	local a="$1" b="$2" a_core b_core a_pre="" b_pre="" i a_part b_part
	a_core="${a%%-*}" b_core="${b%%-*}"
	[ "$a_core" = "$a" ] || a_pre="${a#*-}"
	[ "$b_core" = "$b" ] || b_pre="${b#*-}"
	for i in 1 2 3; do
		a_part="$(printf '%s' "$a_core" | cut -d. -f"$i")" b_part="$(printf '%s' "$b_core" | cut -d. -f"$i")"
		[ "${a_part:-0}" -lt "${b_part:-0}" ] && return 0
		[ "${a_part:-0}" -gt "${b_part:-0}" ] && return 1
	done
	[ -n "$a_pre" ] && [ -z "$b_pre" ] && return 0
	[ -n "$a_pre" ] && [ -n "$b_pre" ] && [ "$a_pre" != "$b_pre" ] &&
		[ "$(printf '%s\n%s\n' "$a_pre" "$b_pre" | LC_ALL=C sort | head -1)" = "$a_pre" ] && return 0
	return 1
}

# The version `current` points at, if this installer installed one.
current_version() {
	local target
	target="$(readlink "$OMOI_HOME/current" 2>/dev/null)" || return 1
	printf '%s' "${target##*/}"
}

# The newest installed version older than $1.
version_before() {
	local dir version best=""
	for dir in "$OMOI_HOME"/versions/*/; do
		version="$(basename "$dir")"
		[ -x "$dir/omoi" ] || continue
		version_older "$version" "$1" || continue
		if [ -z "$best" ] || version_older "$best" "$version"; then best="$version"; fi
	done
	printf '%s' "$best"
}

# Point `current` at versions/$1 in one rename: a program that starts meanwhile finds one version or the other.
switch_to() {
	local next="$OMOI_HOME/.current-$$"
	rm -f "$next"
	ln -s "versions/$1" "$next"
	# Rename the link itself, not into the folder the old link points at (GNU mv -T, BSD mv -h).
	if [ "$(uname -s)" = Darwin ]; then mv -f -h "$next" "$OMOI_HOME/current"; else mv -f -T "$next" "$OMOI_HOME/current"; fi
}

# ─── the receipt ────────────────────────────────────────────────────────────

recorded() { [ -f "$RECEIPT" ] && grep -qxF "$1${2:+ $2}" "$RECEIPT"; }
record() {
	mkdir -p "$OMOI_HOME"
	recorded "$1" "${2:-}" || printf '%s\n' "$1${2:+ $2}" >>"$RECEIPT"
}

# ─── this computer ──────────────────────────────────────────────────────────

detect_platform() {
	case "$(uname -s)" in
		Linux) OS=linux ;;
		Darwin) OS=darwin ;;
		*) die "Omoi's builds are for macOS and Linux. On $(uname -s), build it from source: --from-source" ;;
	esac
	case "$(uname -m)" in
		x86_64 | amd64) ARCH=x64 ;;
		arm64 | aarch64) ARCH=arm64 ;;
		*) die "There is no Omoi build for $(uname -m). Build it from source: --from-source" ;;
	esac
	# A shell under Rosetta says x86_64 on an Apple silicon Mac, whose own build is the arm64 one.
	if [ "$OS" = darwin ] && [ "$ARCH" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
		ARCH=arm64
	fi
	if [ "$OS" = linux ]; then
		local glibc
		glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null | sed -n 's/^glibc //p')"
		[ -n "$glibc" ] || die "Omoi's Linux builds need glibc, and this system has another C library. Build it from source: --from-source"
		version_older "$glibc" 2.35 &&
			die "Omoi's Linux builds need glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36 and later); this system has $glibc. Build it from source: --from-source"
	fi
	return 0
}

need_tools() {
	local tool
	for tool in curl tar; do
		command -v "$tool" >/dev/null || die "$tool is needed. Install it with your package manager, then run this again."
	done
	command -v ssh-keygen >/dev/null ||
		die "ssh-keygen checks the signature of Omoi's releases. Install OpenSSH's client (openssh-client, openssh or openssh-clients), then run this again."
}

# ─── the signed manifest ────────────────────────────────────────────────────
#
#   omoi-release 1
#   version 0.1.0
#   file omoi-linux-x64.tar.gz <bytes> <sha256> <https url>
#
# Its signature (manifest.txt.sig, from `ssh-keygen -Y sign -n omoi-release`) names every file's size and checksum.

# Only https, and file:// when OMOI_RELEASES is a folder on this computer (tests).
PROTOS='=https'
case "$RELEASES" in file://*) PROTOS='=https,file' ;; esac

fetch() { curl -fsSL --proto "$PROTOS" --proto-redir "$PROTOS" --retry 2 -o "$2" "$1"; }

file_size() { wc -c <"$1" | tr -d ' '; }
sha256_of() {
	if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

DL_DIR=""
STAGE=""

fetch_manifest() {
	local base="$RELEASES"
	[ -n "$WANT_VERSION" ] && [ -z "${OMOI_RELEASES:-}" ] && base="$RELEASE_REPO/releases/download/v$WANT_VERSION"
	DL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/omoi-install.XXXXXX")"
	fetch "$base/manifest.txt" "$DL_DIR/manifest.txt" && fetch "$base/manifest.txt.sig" "$DL_DIR/manifest.txt.sig" ||
		die "Could not fetch the release manifest from $base. Check the network, then run this again."
	[ -n "$RELEASE_KEY" ] || die "This installer carries no release key, so it cannot check a release. Build from source instead: --from-source"
	printf 'omoi-release %s\n' "$RELEASE_KEY" >"$DL_DIR/allowed_signers"
	ssh-keygen -Y verify -f "$DL_DIR/allowed_signers" -I omoi-release -n omoi-release -s "$DL_DIR/manifest.txt.sig" \
		<"$DL_DIR/manifest.txt" >"$DL_DIR/verify.log" 2>&1 ||
		die "The release manifest does not carry Omoi's signature, so nothing was installed. ($(tr '\n' ' ' <"$DL_DIR/verify.log"))"
	[ "$(head -1 "$DL_DIR/manifest.txt")" = "omoi-release 1" ] ||
		die "This installer does not know the manifest's format. Run the newest one: curl -fsSL https://omoi.sh/install | bash"
	VERSION="$(awk '$1 == "version" { print $2; exit }' "$DL_DIR/manifest.txt")"
	# A version names a folder here: a semantic version, nothing else.
	printf '%s' "$VERSION" | grep -Eqx '(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?' ||
		die "The release manifest names no version Omoi releases have (it says '$VERSION')."
	[ -z "$WANT_VERSION" ] || [ "$VERSION" = "$WANT_VERSION" ] || die "Asked for $WANT_VERSION, but the manifest is of $VERSION."
	return 0
}

# Whether the manifest lists file $1.
has_file() { awk -v n="$1" '$1 == "file" && $2 == n { found = 1 } END { exit !found }' "$DL_DIR/manifest.txt"; }

# Download file $1 of the manifest to $2: its size and checksum must be the signed ones.
download_checked() {
	local size sum url
	read -r size sum url <<EOF
$(awk -v n="$1" '$1 == "file" && $2 == n { print $3, $4, $5; exit }' "$DL_DIR/manifest.txt")
EOF
	case "$url" in https://*) ;; file://*) [ "$PROTOS" = '=https,file' ] || die "$1 is not on https." ;; *) die "$1 has no https address." ;; esac
	fetch "$url" "$2" || die "Could not download $url. Check the network, then run this again."
	[ "$(file_size "$2")" = "$size" ] || die "$1 arrived with $(file_size "$2") bytes, not the $size its manifest names."
	[ "$(sha256_of "$2")" = "$sum" ] || die "$1 does not match the checksum its signed manifest names, so nothing was installed."
}

# ─── omoi ───────────────────────────────────────────────────────────────────

# Start a build once as on a new machine: an empty home, none of this shell's settings.
start_check() {
	local home="$DL_DIR/start-home"
	mkdir -p "$home"
	# A tmux of its own too: nothing the user runs is reached.
	fresh() { env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME="$home" TMPDIR="$DL_DIR" TMUX_TMPDIR="$DL_DIR" TERM=dumb "$@"; }
	fresh "$1" --version >"$DL_DIR/start.log" 2>&1 && fresh "$1" --smoke-test >>"$DL_DIR/start.log" 2>&1
}

install_omoi() {
	local name="omoi-$OS-$ARCH.tar.gz" target="$OMOI_HOME/versions/$VERSION" current with_app=0
	current="$(current_version || true)"
	linux_app_wanted && with_app=1
	if [ "$current" = "$VERSION" ] && [ -x "$target/omoi" ] && { [ "$with_app" = 0 ] || [ -x "$target/app/omoi-desktop" ]; }; then
		ok "Omoi $VERSION is installed, the newest release"
		LINUX_APP=$with_app
		return 0
	fi
	if ! [ -x "$target/omoi" ]; then
		has_file "$name" ||
			die "Omoi $VERSION has no finished build for $OS-$ARCH. Build it from source instead: curl -fsSL https://omoi.sh/install | bash -s -- --from-source"
		step "Downloading Omoi $VERSION for $OS-$ARCH"
		download_checked "$name" "$DL_DIR/$name"
		ok "the checksum is the signed one"
		STAGE="$OMOI_HOME/versions/.new-$VERSION-$$"
		rm -rf "$STAGE"
		mkdir -p "$STAGE"
		tar -xzf "$DL_DIR/$name" -C "$STAGE"
		# The app comes in the same folder, so that one rename changes both over.
		[ "$with_app" = 0 ] || fetch_linux_app "$STAGE" || with_app=0
		info "Starting it once to see that it works here"
		start_check "$STAGE/omoi" ||
			die "Omoi $VERSION did not start on this computer, so nothing changed. It said: $(tail -5 "$DL_DIR/start.log")"
		mv "$STAGE" "$target"
		STAGE=""
	elif [ "$with_app" = 1 ] && ! [ -x "$target/app/omoi-desktop" ]; then
		fetch_linux_app "$target" || with_app=0
	fi
	LINUX_APP=$with_app
	[ "$current" = "$VERSION" ] && return 0
	switch_to "$VERSION"
	# Installing a version by hand takes back an earlier rollback's hold.
	rm -f "$SKIP_FILE"
	if [ -n "$current" ]; then ok "Omoi $VERSION installed; $current stays beside it (--rollback goes back)"; else ok "Omoi $VERSION installed"; fi
}

# Whether $BIN_DIR/$1 is free for a link to $2, or already this installer's link.
name_free() {
	local link="$BIN_DIR/$1"
	[ -L "$link" ] && [ "$(readlink "$link")" = "$2" ] && return 0
	[ -e "$link" ] || [ -L "$link" ] || return 0
	recorded link "$link" && [ -L "$link" ]
}

# Put command $1 on the PATH as a link to $2, unless another program has that name.
link_command() {
	local link="$BIN_DIR/$1"
	name_free "$1" "$2" || return 1
	if ! [ "$(readlink "$link" 2>/dev/null)" = "$2" ]; then
		mkdir -p "$BIN_DIR"
		ln -sfn "$2" "$link"
	fi
	record link "$link"
}

# Before anything is written: omoi must be free to be this installer's.
check_names() {
	name_free omoi "$OMOI_HOME/current/omoi" ||
		die "$BIN_DIR/omoi is another program (an Omoi built from source?), and this installer writes over nothing it did not install. Move it away, or set OMOI_BIN to another folder on your PATH, then run this again."
}

link_commands() {
	link_command omoi "$OMOI_HOME/current/omoi"
	# omp is oh-my-pi's name too: an oh-my-pi of its own keeps it, and Omoi answers to omoi alone.
	link_command omp "$OMOI_HOME/current/omoi" || warn "$BIN_DIR/omp is another program, so it stays; start Omoi as omoi."
	hash -r 2>/dev/null || true
	ok "omoi$( [ -L "$BIN_DIR/omp" ] && recorded link "$BIN_DIR/omp" && printf ' and omp') in $BIN_DIR"
	path_hint "$BIN_DIR" omoi
}

# ─── the app ────────────────────────────────────────────────────────────────

MAC_APP="$HOME/Applications/Omoi.app"
# Whether this run installed the Linux app into the current version (install_omoi decides it).
LINUX_APP=0

want_app() {
	case "$APP" in
		yes) return 0 ;;
		no) return 1 ;;
	esac
	# Asked once: an app installed before is updated without asking.
	if [ "$OS" = darwin ] && recorded mac-app "$MAC_APP"; then return 0; fi
	if [ "$OS" = linux ] && [ -z "${WAYLAND_DISPLAY:-}${DISPLAY:-}" ]; then return 1; fi
	if [ "$OS" = darwin ]; then
		ask "Also install the Omoi app, to see and answer every session in a window?" y
	else
		ask "Also install the Omoi app for GNOME, to see and answer every session in a window?" y
	fi
}

install_mac_app() {
	local name="omoi-app-darwin.zip" macos
	macos="$(sw_vers -productVersion)"
	if [ "${macos%%.*}" -lt 27 ]; then
		info "The app needs macOS 27 or newer, and this Mac has $macos. Omoi itself works here."
		return 0
	fi
	has_file "$name" || { info "Omoi $VERSION has no Mac app."; return 0; }
	if [ -e "$MAC_APP" ] && ! recorded mac-app "$MAC_APP"; then
		warn "$MAC_APP is not one this installer put there, so it stays."
		return 0
	fi
	if [ -e "$MAC_APP" ]; then
		# The app updates itself (Sparkle) and is changed only while it is closed.
		if pgrep -f "$MAC_APP/Contents/MacOS/" >/dev/null 2>&1; then
			info "Omoi.app is open; it updates itself when you quit it."
			return 0
		fi
		local have
		have="$(defaults read "$MAC_APP/Contents/Info" CFBundleShortVersionString 2>/dev/null || true)"
		if [ "$have" = "$VERSION" ]; then ok "Omoi.app $VERSION is installed"; return 0; fi
	fi
	step "Downloading the Omoi app"
	download_checked "$name" "$DL_DIR/$name"
	mkdir -p "$DL_DIR/app"
	ditto -x -k "$DL_DIR/$name" "$DL_DIR/app"
	[ -d "$DL_DIR/app/Omoi.app" ] || die "$name holds no Omoi.app."
	mkdir -p "$(dirname "$MAC_APP")"
	rm -rf "$MAC_APP"
	mv "$DL_DIR/app/Omoi.app" "$MAC_APP"
	record mac-app "$MAC_APP"
	ok "Omoi.app in ~/Applications; it updates itself"
}

# The Linux app lives in the release's own folder (versions/<v>/app), so it changes over with omoi in one rename.
LINUX_APP_ID=dev.omp_remote.Omoi
DESKTOP_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/applications/$LINUX_APP_ID.desktop"
ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"

# Whether this run brings the Linux app: one installed before always comes along, since its entry starts the
# current version; a new one when asked.
linux_app_wanted() {
	[ "$OS" = linux ] || return 1
	recorded linux-app && return 0
	want_app
}

# Put this release's Linux app into folder $1/app: a version's folder, or the stage of one. Fails when this system
# cannot run it, or when the release has none and no version before it had one.
fetch_linux_app() {
	local dir="$1" name="omoi-app-linux-$ARCH.tar.gz" before missing
	if ! has_file "$name"; then
		# A release without the app keeps the one of the version before, so the entry still starts an app.
		before="$(current_version || true)"
		if [ -n "$before" ] && [ -x "$OMOI_HOME/versions/$before/app/omoi-desktop" ]; then
			cp -R "$OMOI_HOME/versions/$before/app" "$dir/app"
			return 0
		fi
		info "Omoi $VERSION has no Linux app for $ARCH."
		return 1
	fi
	step "Downloading the Omoi app"
	download_checked "$name" "$DL_DIR/$name"
	rm -rf "$DL_DIR/app"
	mkdir -p "$DL_DIR/app"
	tar -xzf "$DL_DIR/$name" -C "$DL_DIR/app"
	[ -x "$DL_DIR/app/app/omoi-desktop" ] || die "$name holds no app/omoi-desktop."
	# Every library the app links, with every function it calls: an older GTK lacks some of them.
	missing="$(ldd -r "$DL_DIR/app/app/omoi-desktop" 2>&1 | grep -E 'not found|undefined symbol' | head -3 || true)"
	if [ -n "$missing" ]; then
		info "The app needs GTK 4.22 and libadwaita 1.9 (Ubuntu 26.04, Fedora 44 and later), which this system lacks. Omoi itself works here."
		info "${DIM}$(printf '%s' "$missing" | tr '\n\t' '  ')${RESET}"
		return 1
	fi
	mv "$DL_DIR/app/app" "$dir/app"
}

# The app's entry, icons and command, for the app in the current version.
integrate_linux_app() {
	local app="$OMOI_HOME/current/app"
	record linux-app
	local file icon
	for icon in "scalable/apps/$LINUX_APP_ID.svg" "symbolic/apps/$LINUX_APP_ID-symbolic.svg"; do
		file="$ICON_DIR/$icon"
		if [ -e "$file" ] && ! recorded icon "$file"; then warn "$file is not this installer's, so it stays."; continue; fi
		mkdir -p "$(dirname "$file")"
		cp "$app/icons/hicolor/$icon" "$file"
		record icon "$file"
	done
	if [ -e "$DESKTOP_FILE" ] && ! recorded desktop "$DESKTOP_FILE"; then
		warn "$DESKTOP_FILE is not this installer's, so it stays, and the app is not in your applications."
	else
		# The entry names the program by its full path, quoted as the Desktop Entry spec says: a desktop's PATH may
		# lack ~/.local/bin. It starts whichever version is current.
		local exec_path="$OMOI_HOME/current/app/omoi-desktop" exec_value
		case "$exec_path" in
			*[!A-Za-z0-9/._+-]*) exec_value="$(printf '%s' "$exec_path" | sed -e 's/[\\"`$]/\\&/g' -e 's/^/"/' -e 's/$/"/' -e 's/\\/\\\\/g' -e 's/%/%%/g')" ;;
			*) exec_value="$exec_path" ;;
		esac
		mkdir -p "$(dirname "$DESKTOP_FILE")"
		EXEC="$exec_value" awk '$0 == "Exec=omoi-desktop" { print "Exec=" ENVIRON["EXEC"]; next } { print }' \
			"$app/$LINUX_APP_ID.desktop" >"$DESKTOP_FILE"
		record desktop "$DESKTOP_FILE"
	fi
	link_command omoi-desktop "$OMOI_HOME/current/app/omoi-desktop" || warn "$BIN_DIR/omoi-desktop is another program, so it stays."
	command -v update-desktop-database >/dev/null && update-desktop-database -q "$(dirname "$DESKTOP_FILE")" 2>/dev/null || true
	ok "The Omoi app is in your applications"
}


install_app() {
	if [ "$OS" = linux ]; then
		[ "$LINUX_APP" = 0 ] || integrate_linux_app
	elif want_app; then
		install_mac_app
	fi
}

# ─── rollback and uninstall ─────────────────────────────────────────────────

rollback() {
	local current previous
	current="$(current_version)" || die "No Omoi release is installed in $OMOI_HOME."
	previous="$(version_before "$current")"
	[ -n "$previous" ] || die "No version before $current is kept in $OMOI_HOME to go back to."
	switch_to "$previous"
	printf '%s\n' "$current" >"$SKIP_FILE"
	ok "Omoi $previous starts from now on. What runs now goes on as it is."
	info "$current is not installed again by itself; the next newer release is."
}

# Remove link $1 if it still points into OMOI_HOME.
remove_link() {
	[ -L "$1" ] || return 0
	case "$(readlink "$1")" in "$OMOI_HOME"/*) rm -f "$1" && ok "removed $1" ;; esac
}

uninstall() {
	[ -f "$RECEIPT" ] || die "This installer installed nothing in $OMOI_HOME."
	step "Uninstalling Omoi"
	local unit="$HOME/.config/systemd/user/omp-remote.service"
	if [ -f "$unit" ] && grep -qF -e "$BIN_DIR/" -e "$OMOI_HOME/" "$unit" && [ -x "$OMOI_HOME/current/omoi" ]; then
		"$OMOI_HOME/current/omoi" remote uninstall || warn "The phone service would not stop; run: omoi remote uninstall"
	fi
	local kind path
	while read -r kind path; do
		case "$kind" in
			link) remove_link "$path" ;;
			mac-app)
				if pgrep -f "$path/Contents/MacOS/" >/dev/null 2>&1; then
					warn "Omoi.app is open, so it stays. Quit it, then run this again."
					return 1
				fi
				rm -rf "$path" && ok "removed $path"
				;;
			desktop | icon) rm -f "$path" && ok "removed $path" ;;
		esac
	done <"$RECEIPT"
	command -v update-desktop-database >/dev/null && update-desktop-database -q "$(dirname "$DESKTOP_FILE")" 2>/dev/null || true
	rm -rf "$OMOI_HOME"
	ok "removed $OMOI_HOME"
	info "Your sessions, settings and logins in ~/.omp stay. To remove them as well: rm -rf ~/.omp"
}

# ─── from source ────────────────────────────────────────────────────────────

check_prerequisites() {
	step "Checking your system"
	if ! command -v bun >/dev/null; then
		warn "Bun is not installed. Omoi builds and runs with Bun."
		ask "Install Bun with its official installer (bun.sh)?" y ||
			die "Install Bun (curl -fsSL https://bun.sh/install | bash), then run this again."
		curl -fsSL https://bun.sh/install | bash
		PATH="$HOME/.bun/bin:$PATH"
		command -v bun >/dev/null || die "Bun installed, but this shell cannot find it. Open a new terminal and run this again."
	fi
	ok "bun $(bun --version)"

	if ! command -v cargo >/dev/null; then
		warn "Rust is not installed. The native addon is built from Rust."
		ask "Install Rust with rustup (rustup.rs)?" y ||
			die "Install Rust (https://rustup.rs), then run this again."
		curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
		PATH="$HOME/.cargo/bin:$PATH"
		command -v cargo >/dev/null || die "Rust installed, but this shell cannot find cargo. Open a new terminal and run this again."
	fi
	ok "cargo $(cargo --version | cut -d' ' -f2)"
}

fetch_source() {
	step "Getting the source ($BRANCH)"
	command -v git >/dev/null || die "git is required. Install it with your package manager, then run this again."
	if [ -d "$SRC_DIR/.git" ]; then
		# Fetch the configured fork, not the checkout's `origin`: an upstream clone at this path must not install upstream.
		git -C "$SRC_DIR" fetch -q --depth 1 "$REPO" "$BRANCH"
		git -C "$SRC_DIR" checkout -q FETCH_HEAD
	else
		mkdir -p "$(dirname "$SRC_DIR")"
		git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$SRC_DIR"
	fi
	ok "$(git -C "$SRC_DIR" log --oneline -1)"
	info "${DIM}checkout: $SRC_DIR${RESET}"
}

build_and_install() {
	local started=$SECONDS
	step "Building omp (the first build takes a few minutes)"
	info "Installing dependencies"
	(cd "$SRC_DIR" && bun install --frozen-lockfile >/dev/null)
	info "Building the native addon (Rust)"
	(cd "$SRC_DIR" && bun run build:native)
	info "Compiling the omp binary"
	(cd "$SRC_DIR/packages/coding-agent" && bun scripts/build-binary.ts)
	local built="$SRC_DIR/packages/coding-agent/dist/omp"
	[ -x "$built" ] || die "The build produced no binary at $built"
	ok "built in $(((SECONDS - started) / 60))m $(((SECONDS - started) % 60))s"

	step "Installing"
	# Replace the omp already on PATH, so the shell keeps finding the new one.
	TARGET="$(command -v omp || true)"
	[ -n "${OMP_INSTALL_DIR:-}" ] && TARGET="$OMP_INSTALL_DIR/omp"
	[ -n "$TARGET" ] || TARGET="$HOME/.local/bin/omp"
	mkdir -p "$(dirname "$TARGET")"
	if [ -f "$TARGET" ]; then
		local backup
		backup="$HOME/.omp/omp-backup-$("$TARGET" --version 2>/dev/null | sed 's#.*/##' || echo previous)"
		mkdir -p "$HOME/.omp"
		cp "$TARGET" "$backup"
		info "${DIM}previous omp kept at $backup${RESET}"
	fi
	install -m 755 "$built" "$TARGET"
	# Both names start the same program. Another program that is called omoi keeps its name.
	local name
	name="$(dirname "$TARGET")/omoi"
	if [ -L "$name" ] || ! [ -e "$name" ]; then ln -sfn omp "$name"; else warn "$name is another program, so only 'omp' starts Omoi."; fi
	hash -r 2>/dev/null || true
	ok "$("$TARGET" --version) installed to $TARGET"
	path_hint "$(dirname "$TARGET")" omp
}

# Print $1 in single quotes, so POSIX shells read it literally.

# ─── client profiles ────────────────────────────────────────────────────────
#
# Under the Claude Code, Codex and Gemini CLI profiles, omp serves each client's own system prompt. That
# text is the vendor's, so it cannot ship in this repository: this step records it from the clients
# installed here, through a local gateway, into OMP_HARNESS_CACHE_DIR.

free_port() {
	# Ask the kernel for an unused loopback port instead of guessing.
	python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()'
}

# `timeout` is missing on stock macOS; without it a client simply runs to its own end.
with_timeout() {
	if command -v timeout >/dev/null; then timeout "$@"; else shift; "$@"; fi
}

wait_for_port() {
	local port="$1" tries=0
	while [ "$tries" -lt 100 ]; do
		python3 -c "import socket,sys;s=socket.socket();s.settimeout(0.2);sys.exit(0 if s.connect_ex(('127.0.0.1',$port))==0 else 1)" && return 0
		sleep 0.3
		tries=$((tries + 1))
	done
	return 1
}

WORK_DIR=""
BROKER_PID=""
GATEWAY_PID=""
CLAUDE_CFG="$HOME/.claude.json"

restore_claude_config() {
	[ -n "$WORK_DIR" ] && [ -f "$WORK_DIR/claude.json.orig" ] || return 0
	cp "$WORK_DIR/claude.json.orig" "$CLAUDE_CFG"
	rm -f "$WORK_DIR/claude.json.orig"
}

# Runs on exit: its own status must not become the script's.
cleanup() {
	restore_claude_config
	if [ -n "$GATEWAY_PID" ]; then kill "$GATEWAY_PID" 2>/dev/null || true; fi
	if [ -n "$BROKER_PID" ]; then kill "$BROKER_PID" 2>/dev/null || true; fi
	if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR"; fi
	if [ -n "$DL_DIR" ]; then rm -rf "$DL_DIR"; fi
	if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
	rm -f "$OMOI_HOME/.current-$$"
}
trap cleanup EXIT

# Claude Code refuses to run in an untrusted directory and its trust prompt is interactive. Pre-accept it
# for the throwaway directory, keeping a byte-exact backup so the user's config is restored verbatim.
trust_scratch_dir() {
	[ -f "$CLAUDE_CFG" ] || return 0
	cp "$CLAUDE_CFG" "$WORK_DIR/claude.json.orig"
	python3 - "$CLAUDE_CFG" "$WORK_DIR" <<'PY'
import json, sys, pathlib
cfg_path, work_dir = pathlib.Path(sys.argv[1]), sys.argv[2]
cfg = json.loads(cfg_path.read_text())
cfg.setdefault("projects", {}).setdefault(work_dir, {})["hasTrustDialogAccepted"] = True
cfg_path.write_text(json.dumps(cfg, indent=2))
PY
}

# `claude -p` is NOT usable here: print mode routes through the Agent SDK and reports `cc_entrypoint=sdk-cli`,
# which the recorder rejects on purpose. Only the interactive TUI sends the `cli` entrypoint omp serves, so
# drive a PTY. One recording per model: the vendor prompt names the model it runs on.
drive_claude_tui() {
	python3 - "$WORK_DIR" "$GATEWAY_PORT" "$1" "$WORK_DIR/claude-$1.log" <<'PY'
import os, pty, select, sys, time

work_dir, port, model, transcript = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(work_dir)
    os.environ["ANTHROPIC_BASE_URL"] = f"http://127.0.0.1:{port}"
    try:
        os.execvp("claude", ["claude", "--model", model])
    finally:
        os._exit(1)


def drain(seconds):
    end = time.time() + seconds
    out = b""
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.5)
        if not ready:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
        log.write(chunk)
    return out


log = open(transcript, "wb")


try:
    banner = drain(8)
    # Trust is pre-accepted, but answer the prompt anyway if this client still
    # shows it: the second option is "Yes, I trust this folder".
    if b"trust" in banner.lower():
        os.write(fd, b"\x1b[B\r")
        drain(4)
    os.write(fd, b"hi\r")
    drain(25)
finally:
    log.close()
    os.close(fd)
    try:
        os.kill(pid, 15)
        os.waitpid(pid, 0)
    except OSError:
        pass
PY
}

# The last lines a client printed, as plain text, to say why a recording failed.
client_tail() {
	python3 - "$1" <<'PY'
import re, sys
raw = open(sys.argv[1], "rb").read().decode("utf-8", "replace")
# A TUI places words by moving the cursor across the row: each move separates words.
raw = re.sub(r"\x1b\[\d*[CG]", " ", raw)
raw = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]", "", raw)
lines = []
for line in raw.replace("\r", "\n").split("\n"):
    line = " ".join(line.split())
    if len(line) > 3 and line not in lines[-4:]:
        lines.append(line)
print("\n".join(f"      | {line}" for line in lines[-6:]))
PY
}

# Captures this run wrote: a capture from an earlier run never counts as this run's success.
recorded_since_mark() {
	find "$CACHE_DIR/$1" -maxdepth 1 -name "*$2.json" -newer "$WORK_DIR/.record-start" 2>/dev/null | grep -q .
}

RECORDED=()
FAILED_CAPTURES=()

record_profiles() {
	local omp="$1" clients=()
	command -v claude >/dev/null && clients+=("Claude Code")
	command -v codex >/dev/null && clients+=("Codex")
	command -v gemini >/dev/null && clients+=("Gemini CLI")
	step "Recording client profiles"
	if [ "${#clients[@]}" -eq 0 ]; then
		info "No Claude Code, Codex or Gemini CLI on PATH; skipping. Every model still works with Omoi's own prompt."
		return 0
	fi
	if ! command -v python3 >/dev/null; then
		warn "python3 is needed to record profiles; skipping. Install it, then run: $(rerun_hint --record-only)"
		return 0
	fi
	printf -v found '%s, ' "${clients[@]}"
	info "Found ${found%, }. Recording each one's system prompt through a local gateway."

	BROKER_PORT="$(free_port)"
	GATEWAY_PORT="$(free_port)"
	WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/omp-install.XXXXXX")"

	"$omp" auth-broker serve --bind "127.0.0.1:$BROKER_PORT" >"$WORK_DIR/broker.log" 2>&1 &
	BROKER_PID=$!
	if ! wait_for_port "$BROKER_PORT"; then
		warn "The local auth broker did not start; skipping. Its log:"
		tail -5 "$WORK_DIR/broker.log" >&2 || true
		return 0
	fi
	local token_file="$HOME/.omp/auth-broker.token"
	[ -f "$token_file" ] || { warn "The auth broker wrote no token at $token_file; skipping."; return 0; }

	# --no-auth is refused on a non-loopback bind, which is why this stays on 127.0.0.1:
	# any host that could reach it would be able to author the prompts omp later serves.
	OMP_AUTH_BROKER_URL="http://127.0.0.1:$BROKER_PORT" \
	OMP_AUTH_BROKER_TOKEN="$(tr -d '\n' <"$token_file")" \
		"$omp" auth-gateway serve --record-harness --no-auth --bind "127.0.0.1:$GATEWAY_PORT" \
		>"$WORK_DIR/gateway.log" 2>&1 &
	GATEWAY_PID=$!
	if ! wait_for_port "$GATEWAY_PORT"; then
		warn "The recording gateway did not start; skipping. Its log:"
		tail -5 "$WORK_DIR/gateway.log" >&2 || true
		return 0
	fi

	if command -v claude >/dev/null; then
		trust_scratch_dir
		# Claude Code refuses to start without a login of its own, though the gateway answers it with omp's
		# credentials. Lend it an access token from omp's pool for this run: an access token only, so it can
		# never refresh, and so rotate, the login omp stores. Without one, Claude Code's own login is used.
		local lent
		lent="$("$omp" token anthropic 2>/dev/null || true)"
		case "$lent" in sk-ant-oat*) export CLAUDE_CODE_OAUTH_TOKEN="$lent" ;; esac
		# The capture is written from the INBOUND request, before omp calls Anthropic, so a rate-limited or
		# out-of-quota account still produces a valid capture.
		local model
		for model in ${OMP_HARNESS_CLAUDE_MODELS:-claude-fable-5-1 claude-opus-5 claude-opus-5-5}; do
			touch "$WORK_DIR/.record-start"
			drive_claude_tui "$model" || true
			if recorded_since_mark claude-code "-$model"; then
				ok "Claude Code ($model)"
				RECORDED+=("Claude Code")
			else
				warn "No Claude Code profile for $model. The client's last output:"
				client_tail "$WORK_DIR/claude-$model.log" >&2 || true
				FAILED_CAPTURES+=("Claude Code ($model)")
			fi
		done
		restore_claude_config
		unset CLAUDE_CODE_OAUTH_TOKEN
	fi

	if command -v codex >/dev/null; then
		touch "$WORK_DIR/.record-start"
		(cd "$WORK_DIR" && with_timeout 120 codex exec --skip-git-repo-check \
			-c 'model_provider="omprec"' \
			-c 'model_providers.omprec.name="omprec"' \
			-c "model_providers.omprec.base_url=\"http://127.0.0.1:$GATEWAY_PORT/v1\"" \
			-c 'model_providers.omprec.wire_api="responses"' \
			"hi" >"$WORK_DIR/codex.log" 2>&1) || true
		if recorded_since_mark codex ""; then
			ok "Codex"
			RECORDED+=("Codex")
		else
			warn "No Codex profile. The client's last output:"
			client_tail "$WORK_DIR/codex.log" >&2 || true
			FAILED_CAPTURES+=("Codex")
		fi
	fi

	# Gemini CLI records in API-key mode only: a placeholder key, its base URL on the gateway, which answers
	# locally, and a private home with no login, no GEMINI.md memory, no usage statistics and no update check.
	# Nothing reaches Google and no OAuth or Code Assist path runs. Builds that do not define CLI_VERSION put
	# Node's version in the User-Agent, so pass the CLI's own.
	if command -v gemini >/dev/null; then
		touch "$WORK_DIR/.record-start"
		local gemini_home="$WORK_DIR/gemini-home"
		mkdir -p "$gemini_home/.gemini" "$WORK_DIR/gemini-work"
		cat >"$gemini_home/.gemini/settings.json" <<'JSON'
{"privacy":{"usageStatisticsEnabled":false},"general":{"disableAutoUpdate":true,"disableUpdateNag":true},"security":{"auth":{"selectedType":"gemini-api-key"}}}
JSON
		local gemini_version
		gemini_version="$(gemini --version 2>/dev/null | tail -1 | tr -d '[:space:]')"
		(cd "$WORK_DIR/gemini-work" && env -u GOOGLE_API_KEY -u GOOGLE_GENAI_USE_VERTEXAI -u GOOGLE_CLOUD_PROJECT \
			-u GOOGLE_CLOUD_LOCATION -u GOOGLE_APPLICATION_CREDENTIALS -u GOOGLE_VERTEX_BASE_URL -u GEMINI_SYSTEM_MD \
			HOME="$gemini_home" GEMINI_API_KEY="omp-harness-recording" CLI_VERSION="$gemini_version" \
			GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:$GATEWAY_PORT" \
			with_timeout 120 gemini --yolo --prompt "hi" >"$WORK_DIR/gemini.log" 2>&1) || true
		if recorded_since_mark gemini-cli ""; then
			ok "Gemini CLI"
			RECORDED+=("Gemini CLI")
		else
			warn "No Gemini CLI profile. The client's last output:"
			client_tail "$WORK_DIR/gemini.log" >&2 || true
			FAILED_CAPTURES+=("Gemini CLI")
		fi
	fi

	if [ "${#FAILED_CAPTURES[@]}" -gt 0 ]; then
		warn "Older profiles keep serving until a new one records. Fix what each client printed, then run:"
		printf '\n        %s\n\n' "$(rerun_hint --record-only)"
		info "${DIM}Gateway log (last lines):${RESET}"
		tail -5 "$WORK_DIR/gateway.log" | sed 's/^/      | /' >&2 || true
	fi
	return 0
}

# ─── Antigravity CLI (agy) ──────────────────────────────────────────────────
#
# agy is Google's Antigravity CLI. OMP runs it as its own agent, on the Google sign-in you make in agy. OMP
# never signs in for you, never reads agy's credentials and never changes agy's settings.

# Whether OMP has the provider enabled: `omp login antigravity-cli` stores a marker row, never a credential.
agy_enabled() { "$1" auth keys list antigravity-cli --json 2>/dev/null | grep -q '"keys":\[{'; }

setup_agy() {
	local omp="$1"
	step "Antigravity CLI (agy)"
	if command -v agy >/dev/null && agy_enabled "$omp"; then
		ok "agy is set up: $(agy --version 2>/dev/null | head -1)"
		return 0
	fi
	info "agy runs Gemini and other models on your own Google sign-in. Omoi drives it as an agent."
	if [ "$AGY" = ask ]; then
		if ! has_tty && [ "$ASSUME_YES" = 0 ]; then
			info "Skipped. To set it up later: $(rerun_hint --no-record --agy)"
			return 0
		fi
		ask "Set up agy now?" n || { info "Skipped. To set it up later, see the steps printed at the end."; return 0; }
	fi

	if ! command -v agy >/dev/null; then
		if ask "agy is not installed. Install it with Google's installer (antigravity.google/cli)?" y; then
			curl -fsSL https://antigravity.google/cli/install.sh | bash
			case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$PATH:$HOME/.local/bin" ;; esac
			hash -r 2>/dev/null || true
		else
			info "Omoi will download Google's release of agy itself when you enable it."
		fi
	fi
	command -v agy >/dev/null && ok "$(agy --version 2>/dev/null | head -1) at $(command -v agy)"

	if grep -A6 '^disabledProviders:' "$HOME/.omp/agent/config.yml" 2>/dev/null | grep -q 'antigravity-cli'; then
		warn "antigravity-cli is listed under disabledProviders in ~/.omp/agent/config.yml. Remove it there to use agy."
	fi

	if ! has_tty; then
		info "Enabling agy needs a terminal. Run: omp login antigravity-cli"
		return 0
	fi
	info "agy keeps its own sign-in. If you have never signed in to agy, open another terminal now,"
	info "run ${BOLD}agy${RESET}, sign in with Google, and quit it. Then come back here."
	if "$omp" login antigravity-cli </dev/tty; then
		ok "agy is enabled in Omoi"
	else
		warn "agy was not enabled. Try again later with: omp login antigravity-cli"
	fi
}

# ─── PATH ───────────────────────────────────────────────────────────────────

# Print $1 in single quotes, so POSIX shells read it literally.
sh_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# Tell the user how to put DIR, where command NAME was installed, on PATH: one command for their login shell that
# adds it to the startup file it reads.
path_hint() {
	local dir="$1" name="$2" active rc_file="" load_cmd="source" line
	active="$(command -v "$name" 2>/dev/null || true)"
	if [ -n "$active" ] && ! [ "$active" -ef "$dir/$name" ]; then
		warn "'$name' still starts $active. Remove that install or put $dir ahead of it on PATH."
		return
	fi
	case ":$ORIGINAL_PATH:" in *":$dir:"*) return ;; esac
	case "$(basename "${SHELL:-sh}")" in
		zsh) rc_file="${ZDOTDIR:-$HOME}/.zshrc" ;;
		bash)
			if [ "$(uname -s)" = Darwin ]; then
				# macOS terminals start bash as a login shell, which reads only the first of these that exists.
				rc_file="$HOME/.bash_profile"
				for f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
					[ -f "$f" ] && { rc_file="$f"; break; }
				done
			else
				rc_file="$HOME/.bashrc"
			fi
			;;
		fish) ;;
		*) rc_file="$HOME/.profile" load_cmd="." ;;
	esac
	warn "$dir is not on your PATH yet. To add it, run:"
	if [ -z "$rc_file" ]; then
		printf '\n        fish_add_path %s\n\n' "$(sh_quote "$dir")"
	else
		# Write $HOME, not the expanded home, so the line survives a moved home directory. The startup file
		# reads the path inside double quotes, so escape what those quotes expand.
		local base="" rest="$dir"
		case "$dir" in "$HOME"/*) base='$HOME/' rest="${dir#"$HOME"/}" ;; esac
		rest="$(printf '%s' "$rest" | sed 's/[\\"$`]/\\&/g')"
		line="export PATH=\"$base$rest:\$PATH\""
		printf '\n        echo %s >> %s && %s %s\n\n' "$(sh_quote "$line")" "$(sh_quote "$rc_file")" "$load_cmd" "$(sh_quote "$rc_file")"
	fi
}

# ─── summary ────────────────────────────────────────────────────────────────

summary() {
	local omp="$1" name=omp session=omp
	if [ "$MODE" != source ]; then
		name=omoi
		# Where omp is oh-my-pi's own, a session in this folder is `omoi launch`.
		recorded link "$BIN_DIR/omp" || session="omoi launch"
	fi
	printf '\n%s%s✓ Omoi is ready.%s %s\n' "$BOLD" "$GREEN" "$RESET" "$("$omp" --version 2>/dev/null)"
	command -v tmux >/dev/null || warn "Home, Omoi's view of every session, runs in tmux 3.2 or newer. Install tmux with your package manager (on a Mac: brew install tmux)."
	cat <<EOF

${BOLD}Start${RESET}
    omoi                       # Home: every session and terminal on one screen; n starts a session
    cd your-project && $session    # or one session in this folder
    In a session, /login connects a provider (Claude, ChatGPT, Gemini, an API key) and /model picks a model.

${BOLD}Your phone and your other computers${RESET}
    $name remote install        # Linux: the phone service, started with the computer (macOS: keep $name remote serve running)
    $name remote pair           # a code for the iPhone app to scan
    ssh yourpc -t omoi         # Home of another computer where Omoi is installed

EOF
	if agy_enabled "$omp"; then
		cat <<EOF
${BOLD}Use agy${RESET}
    $name --model antigravity-cli/gemini-4-neon
    $name models antigravity-cli # every model agy offers

EOF
	else
		cat <<EOF
${BOLD}Add Gemini through Antigravity CLI (agy)${RESET}
    curl -fsSL https://antigravity.google/cli/install.sh | bash   # install agy
    agy                                                            # sign in with Google, then quit
    $name login antigravity-cli                                    # enable it in Omoi
    $name --model antigravity-cli/gemini-4-neon

EOF
	fi
	if [ "${#RECORDED[@]}" -gt 0 ]; then
		local unique
		unique="$(printf '%s\n' "${RECORDED[@]}" | sort -u | paste -sd, - | sed 's/,/, /g')"
		info "Client profiles recorded: $unique. Record again after updating those clients:"
		info "    $(rerun_hint --record-only)"
		echo
	fi
	if [ "$MODE" = source ]; then
		cat <<EOF
${BOLD}Update${RESET}
    $(rerun_hint)
EOF
	else
		cat <<EOF
${BOLD}Updates${RESET}
    Omoi updates itself in the background; the next session you start is the new version.
    omoi update                          # look now
    omoi update --rollback               # back to the version before
    omoi config set update.auto false    # no background updates

${BOLD}Uninstall${RESET}
    $(rerun_hint --uninstall)
EOF
	fi
}

# ─── main ───────────────────────────────────────────────────────────────────

# Tools installed earlier into their default homes, even when this shell's PATH lacks them.
add_tool_homes() {
	local dir
	for dir in "$HOME/.bun/bin" "$HOME/.cargo/bin" "$BIN_DIR"; do
		case ":$PATH:" in *":$dir:"*) ;; *) [ -d "$dir" ] && PATH="$PATH:$dir" ;; esac
	done
	export PATH
}

main_release() {
	printf '%sOmoi installer%s\n' "$BOLD" "$RESET"
	detect_platform
	need_tools
	check_names
	step "Looking for the newest release"
	fetch_manifest
	ok "Omoi $VERSION, signed by Omoi's release key"
	install_omoi
	link_commands
	install_app
	local omoi="$OMOI_HOME/current/omoi"
	[ "$DO_RECORD" = 1 ] && record_profiles "$omoi"
	[ "$AGY" != no ] && setup_agy "$omoi"
	summary "$omoi"
}

main_source() {
	[ -f "$RECEIPT" ] &&
		die "Omoi is installed from a release in $OMOI_HOME. To build from source instead, take that away first: curl -fsSL https://omoi.sh/install | bash -s -- --uninstall"
	if [ "${OMP_INSTALL_FETCHED:-0}" != 1 ]; then
		printf '%sOmoi installer (from source)%s\n' "$BOLD" "$RESET"
		fetch_source
		# Continue with the installer just fetched, so an update always runs the newest steps.
		OMP_INSTALL_FETCHED=1 OMP_INSTALL_ORIGINAL_PATH="$ORIGINAL_PATH" \
			exec bash "$SRC_DIR/scripts/install.sh" ${ARGS[@]+"${ARGS[@]}"}
	fi
	check_prerequisites
	build_and_install
	[ "$DO_RECORD" = 1 ] && record_profiles "$TARGET"
	[ "$AGY" != no ] && setup_agy "$TARGET"
	summary "$TARGET"
}

main_record() {
	local omp
	omp="$(command -v omoi || command -v omp || true)"
	[ -n "$omp" ] && [ -x "$omp" ] || die "Omoi is not installed yet. Run this installer without --record-only first."
	record_profiles "$omp"
}

main() {
	parse_args "$@"
	add_tool_homes
	case "$MODE" in
		release) main_release ;;
		source) main_source ;;
		rollback) rollback ;;
		uninstall) uninstall ;;
		record) main_record ;;
	esac
}

main "$@"
