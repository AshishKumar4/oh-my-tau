#!/usr/bin/env bash
# The packed omoi at work, in a home of its own: a session that asks a stand-in model (a local server that answers
# as an OpenAI-compatible API does) and prints its answer, and the phone service offering a pairing.
#
#   scripts/release/test-session.sh <omoi-<os>-<arch>.tar.gz>
set -euo pipefail

archive="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
work="$(mktemp -d)"
home="$work/home"
mkdir -p "$work/bin" "$home/.omp/agent"
tar -xzf "$archive" -C "$work/bin"
# Run by its path everywhere, so that what it leaves running names it too, and stop_left finds that.
omoi="$work/bin/omoi"
# End what the builds under test left running, and wait until it has: it writes into the folder this removes.
stop_left() {
	pkill -f "$1" 2>/dev/null || true
	for _ in $(seq 1 50); do pgrep -f "$1" >/dev/null || return 0; sleep 0.1; done
	pkill -9 -f "$1" 2>/dev/null || true
	sleep 0.2
}
server="" service=""
cleanup() {
	[ -n "$service" ] && kill "$service" 2>/dev/null
	[ -n "$server" ] && kill "$server" 2>/dev/null
	# What the sessions started and left running, the shared daemon above all.
	stop_left "$omoi"
	rm -rf "$work"
}
trap cleanup EXIT
pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

# The stand-in: every chat completion is one streamed answer, and the last prompt it was given is kept.
cat >"$work/standin.ts" <<'EOF'
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "echo", object: "model" }] });
		// What else a client probes for, a server of this kind does not have.
		if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) return new Response("not here", { status: 404 });
		const body = await request.json();
		await Bun.write(`${process.env.WORK}/prompt.json`, JSON.stringify(body.messages));
		const chunk = (delta: object, finish: string | null) =>
			`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "echo", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
		const usage = { prompt_tokens: 1, completion_tokens: 4, total_tokens: 5 };
		const stream = `${chunk({ role: "assistant", content: "The stand-in says hello." }, null)}${chunk({}, "stop").replace("}]}", `}],"usage":${JSON.stringify(usage)}}`)}data: [DONE]\n\n`;
		return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
	},
});
await Bun.write(`${process.env.WORK}/port`, String(server.port));
EOF
WORK="$work" bun "$work/standin.ts" &
server=$!
for _ in $(seq 1 50); do [ -s "$work/port" ] && break; sleep 0.1; done
[ -s "$work/port" ] || fail "the stand-in model did not start"
cat >"$home/.omp/agent/models.yml" <<EOF
providers:
   standin:
      baseUrl: http://127.0.0.1:$(cat "$work/port")/v1
      apiKey: STANDIN_KEY
      api: openai-completions
      models:
         - id: echo
           name: Stand-in
           reasoning: false
           input: [text]
EOF

# A new user's environment: nothing of this shell's, and a tmux of its own.
clean=(env -i PATH="$work/bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$home" TMPDIR="$work" TMUX_TMPDIR="$work" TERM=dumb STANDIN_KEY=stand-in)
fresh() { "${clean[@]}" "$@"; }
# `timeout` is not on a Mac; perl's alarm is, as everywhere.
within() { local seconds="$1"; shift; perl -e 'alarm shift; exec @ARGV or die "$!\n"' "$seconds" "$@"; }

within 180 "${clean[@]}" "$omoi" -p "Say hello" --model standin/echo >"$work/session.out" 2>&1 || { cat "$work/session.out"; fail "the session"; }
grep -q "The stand-in says hello." "$work/session.out" || fail "the session printed: $(cat "$work/session.out")"
grep -q "Say hello" "$work/prompt.json" || fail "the stand-in was not asked what was typed"
pass "a session asks the stand-in model what was typed and prints its answer"

fresh "$omoi" config set remote.host 127.0.0.1 >/dev/null
fresh "$omoi" remote serve >"$work/serve.out" 2>&1 &
service=$!
for _ in $(seq 1 50); do
	within 5 "${clean[@]}" "$omoi" remote pair >"$work/pair.out" 2>&1 </dev/null || true
	grep -q "omp-remote://pair?" "$work/pair.out" && break
	sleep 0.3
done
grep -q "omp-remote://pair?host=127.0.0.1" "$work/pair.out" || fail "no pairing offer: $(cat "$work/pair.out" "$work/serve.out")"
kill -0 "$service" || fail "the phone service ended"
pass "the phone service runs and offers a pairing"
# The terminal session a user starts, in a tmux pane, where the systemd user manager is reachable (a desktop's
# session bus kept): it starts, takes what is typed, and shows the stand-in's answer. Where systemd-run is, the tmux
# server runs in a user scope of its own, as a terminal's does, so the session's way out of such a scope runs too.
if command -v tmux >/dev/null; then
	fresh "$omoi" config set startup.setupWizard false >/dev/null
	user_bus=()
	[ -n "${XDG_RUNTIME_DIR:-}" ] && user_bus+=(XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR")
	[ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] && user_bus+=(DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS")
	scope=()
	if command -v systemd-run >/dev/null && systemctl --user show --property=Version >/dev/null 2>&1; then
		scope=(systemd-run --user --scope --quiet --)
		echo "     (systemd $(systemctl --user show --property=Version --value) user manager; the tmux server in a scope of its own)"
	fi
	pane() { "${clean[@]}" "${user_bus[@]}" tmux -S "$work/tmux.sock" "$@"; }
	"${clean[@]}" "${user_bus[@]}" "${scope[@]}" tmux -S "$work/tmux.sock" -f /dev/null new-session -d -x 140 -y 40 "$omoi --model standin/echo"
	for _ in $(seq 1 60); do pane capture-pane -p -t 0 | grep -q "standin\|Stand-in\|echo" && break; sleep 0.5; done
	pane send-keys -t 0 "Say hello from tmux" Enter
	for _ in $(seq 1 120); do pane capture-pane -p -t 0 | grep -q "The stand-in says hello." && break; sleep 0.5; done
	pane capture-pane -p -t 0 >"$work/pane.txt"
	pane kill-server 2>/dev/null || true
	grep -q "The stand-in says hello." "$work/pane.txt" || { cat "$work/pane.txt"; fail "the terminal session did not show the answer"; }
	grep -q "Say hello from tmux" "$work/prompt.json" || fail "the terminal session did not send what was typed"
	pass "a terminal session in tmux starts, takes what is typed and shows the stand-in's answer"
	# What it logged about its scope, to read where systemd is older or newer.
	grep -rhi "scope" "$home/.omp/logs" 2>/dev/null | tail -5 | sed 's/^/     log: /' || true
fi
echo "session: all passed"
