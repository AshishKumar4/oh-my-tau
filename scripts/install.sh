#!/usr/bin/env bash
# Install or update Omoi, a fork of oh-my-pi, from source. Run with --help for the options.
#
#   curl -fsSL https://raw.githubusercontent.com/AshishKumar4/omoi/main/scripts/install.sh | bash

set -euo pipefail

usage() {
	cat <<'EOF'
Install or update Omoi (a fork of oh-my-pi) from source.

  curl -fsSL https://raw.githubusercontent.com/AshishKumar4/omoi/main/scripts/install.sh | bash

Run it again, or run ~/.omp/src/oh-my-pi/scripts/install.sh, to update.

Options:
  --agy           set up Antigravity CLI (agy) without asking
  --no-agy        skip the Antigravity CLI step
  --no-record     skip recording client profiles (Claude Code, Codex, Gemini CLI)
  --record-only   only record client profiles; build nothing
  -y, --yes       answer yes to every question
  -h, --help      show this help

Environment:
  OMP_INSTALL_DIR            where omp goes (default: where omp is now, else ~/.local/bin)
  OMP_INSTALL_SRC            source checkout (default: ~/.omp/src/oh-my-pi)
  OMP_INSTALL_REPO           repository to build (default: the Omoi GitHub repository)
  OMP_INSTALL_BRANCH         branch to build (default: main)
  OMP_HARNESS_CACHE_DIR      client profile cache (default: ~/.omp/cache/harness)
  OMP_HARNESS_CLAUDE_MODELS  Claude models to record a profile for
EOF
}

REPO="${OMP_INSTALL_REPO:-https://github.com/AshishKumar4/omoi.git}"
BRANCH="${OMP_INSTALL_BRANCH:-main}"
SRC_DIR="${OMP_INSTALL_SRC:-$HOME/.omp/src/oh-my-pi}"
CACHE_DIR="${OMP_HARNESS_CACHE_DIR:-$HOME/.omp/cache/harness}"
DO_BUILD=1
DO_RECORD=1
AGY=ask
ASSUME_YES=0
ARGS=("$@")
# The PATH the user's shell has, before this script adds tool homes to it (kept across the re-exec below).
ORIGINAL_PATH="${OMP_INSTALL_ORIGINAL_PATH:-$PATH}"

while [ $# -gt 0 ]; do
	case "$1" in
		--agy) AGY=yes ;;
		--no-agy) AGY=no ;;
		--no-record) DO_RECORD=0 ;;
		--record-only) DO_BUILD=0 ;;
		-y | --yes) ASSUME_YES=1 ;;
		-h | --help) usage; exit 0 ;;
		*) printf 'unknown option: %s (try --help)\n' "$1" >&2; exit 2 ;;
	esac
	shift
done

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

# Tools installed earlier into their default homes, even when this shell's PATH lacks them.
for dir in "$HOME/.bun/bin" "$HOME/.cargo/bin" "$HOME/.local/bin"; do
	case ":$PATH:" in *":$dir:"*) ;; *) [ -d "$dir" ] && PATH="$PATH:$dir" ;; esac
done
export PATH

# ─── prerequisites ──────────────────────────────────────────────────────────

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

# ─── source ─────────────────────────────────────────────────────────────────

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

# ─── build and install ──────────────────────────────────────────────────────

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
	path_hint "$(dirname "$TARGET")"
}

# Print $1 in single quotes, so POSIX shells read it literally.
sh_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# Tell the user how to put DIR on PATH: one command for their login shell that adds it to the startup file it reads.
path_hint() {
	local dir="$1" active rc_file="" load_cmd="source" line
	active="$(command -v omp 2>/dev/null || true)"
	if [ -n "$active" ] && ! [ "$active" -ef "$dir/omp" ]; then
		warn "'omp' still resolves to $active. Remove that install or put $dir ahead of it on PATH."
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
		info "No Claude Code, Codex or Gemini CLI on PATH; skipping. Every model still works with OMP's own prompt."
		return 0
	fi
	if ! command -v python3 >/dev/null; then
		warn "python3 is needed to record profiles; skipping. Install it, then run: $SRC_DIR/scripts/install.sh --record-only"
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
		printf '\n        %s --record-only\n\n' "$SRC_DIR/scripts/install.sh"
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
	info "agy runs Gemini and other models on your own Google sign-in. OMP drives it as an agent."
	if [ "$AGY" = ask ]; then
		if ! has_tty && [ "$ASSUME_YES" = 0 ]; then
			info "Skipped. To set it up later: $SRC_DIR/scripts/install.sh --no-record --agy"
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
			info "OMP will download Google's release of agy itself when you enable it."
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
		ok "agy is enabled in OMP"
	else
		warn "agy was not enabled. Try again later with: omp login antigravity-cli"
	fi
}

# ─── summary ────────────────────────────────────────────────────────────────

summary() {
	local omp="$1"
	printf '\n%s%s✓ Omoi is ready.%s %s\n' "$BOLD" "$GREEN" "$RESET" "$("$omp" --version 2>/dev/null)"
	cat <<EOF

${BOLD}Start${RESET}
    cd your-project
    omoi                       # or omp. Then /login to connect a provider and /model to pick a model

EOF
	if agy_enabled "$omp"; then
		cat <<EOF
${BOLD}Use agy${RESET}
    omp --model antigravity-cli/gemini-4-neon
    omp models antigravity-cli # every model agy offers

EOF
	else
		cat <<EOF
${BOLD}Add Gemini through Antigravity CLI (agy)${RESET}
    curl -fsSL https://antigravity.google/cli/install.sh | bash   # install agy
    agy                                                            # sign in with Google, then quit
    omp login antigravity-cli                                      # enable it in OMP
    omp --model antigravity-cli/gemini-4-neon

EOF
	fi
	if [ "${#RECORDED[@]}" -gt 0 ]; then
		local unique
		unique="$(printf '%s\n' "${RECORDED[@]}" | sort -u | paste -sd, - | sed 's/,/, /g')"
		info "Client profiles recorded: $unique. Record again after updating those clients:"
		info "    $SRC_DIR/scripts/install.sh --record-only"
		echo
	fi
	local update="curl -fsSL https://raw.githubusercontent.com/AshishKumar4/omoi/main/scripts/install.sh | bash"
	[ -f "$SRC_DIR/scripts/install.sh" ] && update="$SRC_DIR/scripts/install.sh"
	cat <<EOF
${BOLD}Update${RESET}
    $update
EOF
}

# ─── main ───────────────────────────────────────────────────────────────────

[ "${OMP_INSTALL_FETCHED:-0}" = 1 ] || printf '%sOmoi installer%s\n' "$BOLD" "$RESET"

if [ "$DO_BUILD" = 1 ]; then
	if [ "${OMP_INSTALL_FETCHED:-0}" != 1 ]; then
		fetch_source
		# Continue with the installer just fetched, so an update always runs the newest steps.
		OMP_INSTALL_FETCHED=1 OMP_INSTALL_ORIGINAL_PATH="$ORIGINAL_PATH" \
			exec bash "$SRC_DIR/scripts/install.sh" ${ARGS[@]+"${ARGS[@]}"}
	fi
	check_prerequisites
	build_and_install
fi

OMP="$(command -v omp || true)"
[ -n "${TARGET:-}" ] && OMP="$TARGET"
[ -n "$OMP" ] && [ -x "$OMP" ] || die "omp is not installed yet. Run this script without --record-only first."

[ "$DO_RECORD" = 1 ] && record_profiles "$OMP"
[ "$AGY" != no ] && setup_agy "$OMP"
summary "$OMP"
