# Omoi

<picture>
  <source media="(prefers-color-scheme: light)" srcset="assets/omoi-banner-light.svg">
  <img alt="Omoi: familiar tools, shared context" src="assets/omoi-banner-dark.svg">
</picture>

Omoi (思い, Japanese for a thought or a feeling) is one place for your coding agents and terminals. They run on your own computers. You reach all of them from [the terminal](docs/home.md), [the Mac and the iPhone](https://github.com/AshishKumar4/omoi-ios), and [Linux](apps/linux).

The coding agent in your sessions is Omoi Agent. Its command is `omp`. I build it on [Oh My Pi](https://github.com/can1357/oh-my-pi) with model profiles, context-sharing subagents, and a Fusion mode inspired by Devin Fusion. It keeps the tools and integrations of Oh My Pi and changes how supported models receive instructions and delegate work.

## What is different, and why?

I want supported models to feel at home in Omoi Agent. The Claude Code, Codex and Gemini CLI profiles load locally recorded client prompts and present familiar tool names and schemas. Omoi Agent executes these tools. Its tools with no native counterpart remain available.

The goal is to reduce interface differences, not to reproduce the original clients. Conversation forks and Fusion mode extend how agents share context and divide work. These changes do not guarantee identical behavior or cost savings. Provider subscriptions and usage limits still apply.

## Install

```sh
curl -fsSL https://omoi.sh/install | sh
```

For macOS (Apple silicon and Intel) and Linux (x64 and arm64, with glibc 2.35 or newer: Ubuntu 22.04, Debian 12, Fedora 36 and later, and WSL). The installer:

1. Downloads the finished build for your computer from this repository's [releases](https://github.com/AshishKumar4/omoi/releases), built on GitHub's own machines, and checks it against the release's signature and checksums.
2. Starts it once to see that it works, keeps it in `~/.local/share/omoi`, and puts `omoi` and `omp` into `~/.local/bin`. They are the same program. If `omp` is already Oh My Pi's own, that one keeps its name and Omoi is `omoi`. The installer never writes over a program it did not install.
3. Records the Claude Code, Codex and Gemini CLI prompts for the clients it finds (see [profiles](#profiles-and-forks)), and offers to set up [Antigravity CLI](#gemini-through-antigravity-cli-agy).

What you need: [tmux](https://github.com/tmux/tmux) 3.3 or newer for Home (`brew install tmux`, `sudo apt install tmux`; Ubuntu 22.04 has 3.2, where Home lists your sessions but opens no window), an account with a model provider (Claude, ChatGPT, Gemini, or an API key), and OpenSSH's `ssh-keygen`, which checks the signature (every Mac has it; on Linux it is in `openssh-client`).

A tmux bug to know about, Omoi or not: with `destroy-unattached` on, detaching a session's client from another client (`tmux detach-client -s`) now and then crashes the tmux server, in 3.4 and in 3.6 alike. Detaching with your own key, or closing the terminal, is fine.

### First steps

1. Type `omoi`. [Home](docs/home.md) opens: every session and terminal of your computer on one screen, in tmux, so they go on when you close the terminal. Press `n` to start a session in a folder. Or, for one session in the current folder, type `omp` (`omoi launch` where `omp` is Oh My Pi's).
2. In the session, `/login` connects a provider.
3. `/model` picks a model. Then say what you want done.

<img alt="Omoi Home: a sidebar with every session by what it needs, beside the window of the selected one and the question it asks" src="assets/omoi-home.png">

You can also choose the model when you start:

```sh
omp --model openai-codex/gpt-6-astra
omp --model anthropic/claude-opus-5
```

### Your phone and your other computers

- **iPhone**: on Linux, `omoi remote install` keeps the phone service running and starts it with the computer; on a Mac, keep `omoi remote serve` running. Then `omoi remote pair` shows a code to scan with [the iPhone app](https://github.com/AshishKumar4/omoi-ios). The phone reaches your computer over a private network such as Tailscale; tell Omoi the address it has there with `omoi config set remote.host <address>`.
- **Another computer**: install Omoi there too. `ssh yourpc -t omoi` opens its Home from anywhere.

### The apps

On a Mac with macOS 26 or newer, and on a Linux desktop with GTK 4.22 and libadwaita 1.9 (Ubuntu 26.04, Fedora 44), the installer offers the Omoi app: one window with every session and terminal of your computers, live, to read, answer and steer them. On a Mac it goes to `~/Applications/Omoi.app`; on Linux it is in your applications and `omoi-desktop` starts it. `--app` installs it without asking, `--no-app` leaves it out. The Linux app's source is in [apps/linux](apps/linux), the Mac's in [omoi-ios](https://github.com/AshishKumar4/omoi-ios).

### Updates

Omoi updates itself. Once a day it looks at the newest release's signed manifest, and when there is a newer version it downloads it beside the one you use, checks its signature and checksum, and starts it once. The next session you start is the new version and says so in one line; nothing that runs is stopped or changed. The request carries nothing about you or your computer.

| Command | Effect |
| --- | --- |
| `omoi update` | Look now, and install a newer release. `--check` only says whether there is one. |
| `omoi update --rollback` | Go back to the version before, without the network. That version stays until a newer release comes. |
| `omoi config set update.auto false` | No more updates by themselves; `omoi update` still works. |

If Omoi will not start at all, the installer goes back too: `curl -fsSL https://omoi.sh/install | sh -s -- --rollback`. A build from source is never updated by itself. The apps are updated with Omoi. The Mac app is not changed while it is open: the new one takes its place the next time Omoi starts after you quit it. An `Omoi.app` you put into Applications yourself is never touched.

### Uninstall

```sh
curl -fsSL https://omoi.sh/install | sh -s -- --uninstall
```

It takes away what the installer put there, and nothing else. Your sessions, settings and logins stay in `~/.omp`; remove that folder too if you want them gone.

### Installer options

| Option | Effect |
| --- | --- |
| `--app` / `--no-app` | Install the Omoi app too, or leave it out, without asking. |
| `--version <v>` | Install release `<v>` instead of the newest. |
| `--agy` / `--no-agy` | Set up Antigravity CLI without asking, or skip it. |
| `--no-record` | Skip recording client profiles. |
| `--record-only` | Only record client profiles. Run it after you update Claude Code, Codex or Gemini CLI. |
| `-y`, `--yes` | Answer yes to every question. |

`--help` lists every option and the environment variables, such as `OMOI_BIN` for another folder for the commands.

### From source

```sh
curl -fsSL https://omoi.sh/install | sh -s -- --from-source
```

This builds Omoi from source, as before: it checks for Bun and Rust and offers to install the ones you lack, keeps the source in `~/.omp/src/oh-my-pi`, and installs `omp` over your current `omp` or into `~/.local/bin`, with `omoi` beside it. You need git; the first build takes a few minutes. To update, run `sh ~/.omp/src/oh-my-pi/scripts/install.sh --from-source` again.

### My working setup (optional)

To also use my working rules, the `expert` and `debugger` agents, and my lane-orchestration playbook, install the profile from a checkout made with `--from-source`:

```sh
omp plugin install ~/.omp/src/oh-my-pi/profile
```

See [profile/README.md](profile/README.md) for what it contains.

## Gemini through Antigravity CLI (agy)

agy is Google's Antigravity CLI. Omoi Agent runs it as an agent on your own Google sign-in, so models such as Gemini 4 Neon work inside Omoi Agent.

Set it up once:

1. Install agy with Google's installer:

   ```sh
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```

2. Run `agy`, sign in with Google, then quit agy.
3. Enable agy in Omoi Agent: run `omp login antigravity-cli`, or `/login` inside Omoi Agent.
4. Start Omoi Agent on an agy model:

   ```sh
   omp --model antigravity-cli/gemini-4-neon
   ```

   `omp models antigravity-cli` lists every model agy offers.

The installer does steps 1 and 3 for you when you answer yes, or with `--agy`. The sign-in in step 2 is yours alone: Omoi Agent never signs in for you and never reads agy's credentials.

### How Omoi Agent works with agy

agy is the agent. It keeps its own prompt and runs its own file, shell, search and web tools; Omoi Agent shows those calls with its own tool cards. Omoi Agent offers its other tools (subagents, memory, IRC and the like) to agy over MCP, including `read`, `write` and `grep`, which open, message and search Omoi Agent's own links such as `history://` and `agent://`. Omoi Agent answers agy's permission requests from the session's tools, so a session without write or shell tools keeps agy from writing or running commands too. agy reads your project's `AGENTS.md` itself. Omoi Agent adds a short note to agy's system prompt, through the extension agy offers for it, so agy waits for events instead of polling and starts subagents with Omoi Agent's `task` tool.

Messages you send while agy works reach it between two of its own model calls, and so do advisor notes and finished jobs. agy's questions open Omoi Agent's question form. Omoi Agent continues agy's saved conversation, also after a restart or a failed turn. When you return to agy after another model's turns, or after Omoi Agent compacted the session, agy keeps its conversation and first reads an update of what it missed. agy starts a new conversation, with a short handoff of the earlier text, only when it has none yet or when you rewind past its last turn; a first switch with long history compacts first.

agy runs in its normal home (`~/.gemini/antigravity-cli`). Omoi Agent prefers the `agy` on your `PATH` and otherwise downloads Google's release itself. Enabling agy stores a marker row in Omoi Agent, never a credential; a hold on that row keeps Omoi Agent from starting agy. Omoi Agent's agy sessions share the home with your own: Omoi Agent writes nothing into agy's config, leaves every conversation in agy's store, and changes no agy settings. Omoi Agent starts agy with `AGY_CLI_AUTO_COMPACT_OVERRIDE=90%` unless you set that variable yourself.

## Profiles and forks

The installer records each client's system prompt from the clients installed on your machine; the prompts are not bundled in this repository. Sign in to Claude Code or Codex first. Gemini CLI needs no sign-in: the installer records it in API-key mode against a local gateway that answers for it, so the recording never reaches Google. Recording needs Python 3. Without a capture, the Claude Code and Codex profiles keep their tool adaptations but use Omoi Agent's prompt, and Gemini models stay native.

`harness.mode` accepts `auto` (the default), `native`, `claude-code`, `codex`, `gemini-cli`, or `pi`. Each session, including each subagent, resolves `auto` from its own active model:

- `claude-code`: Claude Opus or Fable version 5 or later on the Anthropic Messages API.
- `codex`: `openai-codex/gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna`, or `gpt-5.6-sol` on the Codex Responses API.
- `gemini-cli`: Gemini 2.5 or later on the `google`, `google-vertex`, or `google-gemini-cli` providers, while a valid Gemini CLI capture exists. Antigravity (`google-antigravity`, `antigravity-cli`) stays native.
- `native`: everything else.

Use `native` to disable profile prompts and tool adaptations. The other explicit values force that profile on the selected model. The `pi` profile uses a bundled prompt.

Under `gemini-cli`, Omoi Agent's tools answer to Gemini CLI's names: `run_shell_command`, `read_file`, `write_file`, `replace`, `glob`, `search_file_content`, `google_web_search`, `write_todos`, and `save_memory`. `list_directory` and `web_fetch` read through `read`; `web_fetch` fetches the first URL in its prompt. Gemini CLI's `codebase_investigator` has no Omoi Agent counterpart and is not offered. Requests keep each provider's own client headers. Profiles do not promise the original clients' behavior or request settings. `wait` stays available in Claude Code mode; captures that declare `TaskOutput` present it under that name.

When a capture is served, Claude Code request headers use its client version. `PI_AI_CLAUDE_CODE_VERSION` overrides it.

Codex `spawn_agent` inherits the resolved parent conversation by default. Use `fork_turns: "none"` for a fresh context, or a positive integer string for recent turns. Each child keeps its own session and tool state.

Claude drops prior reasoning it cannot replay instead of sending it as prose. This avoids `reasoning_extraction` refusals in mixed-model histories. Claude on Bedrock also folds adjacent user turns left by dropped reasoning.

## Agents and subagents

The bundled roster is small:

- `task` implements fully specified work and runs its checks. It cannot spawn subagents.
- `scout` handles cheap, read-only exploration, git history, and data collection. It has `bash` for read-only commands and takes over the old `sonic` exploration work.
- `reviewer` reviews correctness and design. It loads review skills, including prose skills for user-facing text. It cannot spawn subagents and does not implement changes.

`sonic` and `security-reviewer` are no longer bundled. `/security` uses a private, pinned read-only worker named `reviewer`. That worker has no `bash` or spawning. User agent files cannot replace it. Add your own agent files in `~/.omp/agent/agents/`; see [agent discovery](docs/task-agent-discovery.md).

After a crash or quit, resume the session and run `/recover`. It repairs unfinished tail tool calls and lists lost background jobs for re-run. It checks each subagent's own transcript, resumes interrupted work as a background job, and delivers lost final reports once. It does not re-run finished work. The parent then continues; a second call does not repeat recovery.

Message-woken subagents show as running jobs and deliver their results to their parent. Message-only `wait` uses peer liveness and dependency checks instead of short polling timeouts. It returns on a message or when waiting cannot make progress; a 2-hour safety cap still applies. See [wait](docs/tools/wait.md).

Background `bash` and `eval` commands, whether started in the background or moved there after 60 seconds, have no default deadline. They run until they finish or you cancel them, and their result arrives on its own. An explicit timeout still applies.

## Fusion mode

Fusion mode is inspired by Devin Fusion. A lead agent plans and reviews the work; a persistent sidekick implements and verifies it. The default sidekick is Devin's SWE-2: connect Devin with `/login devin` or `DEVIN_API_KEY`.

Inside Omoi Agent:

```text
/fusion on
/fusion status
/fusion devin/swe-2:high
/fusion off
```

Each lead has one sidekick. Calling it again updates the current handoff. For parallel work, use separate agent lanes. An agent definition with `sidekick: true` can lead its own sidekick when Fusion is enabled.

Devin requests follow the CLI's completion defaults and request format. Explicit `temperature`, `topP`, and `stopSequences` options still take precedence. Fusion instructions come from MIT-licensed OpenCode Fusion and OpenHands sources. Changing the worker model does not select different worker instructions.

## Prompt caching

Extension `context` clones preserve symbol-keyed message and block metadata, so an unchanged clone does not invalidate the cache prefix. Claude OAuth requests default to a 1-hour stable head and a 5-minute message tail where long caching is supported. API keys default to 5 minutes; explicit cache-retention settings override these defaults. Claude Code mode also separates the stable head from per-subagent context.

Codex forks retain the parent's prompt-cache lineage when the provider, endpoint, and account match. Full same-model forks can reuse the native request prefix when history and tool contracts stay compatible. Restricted tools, forced tool choices, or changed history use normal replay while keeping compatible lineage. Other models receive the conversation through their normal provider conversion.

On the four GPT-6 Codex models listed above, thinking-effort changes use `configuration_update` instead of changing request-level effort. This keeps the response chain and cached prefix across effort changes; GPT-5.6 Sol does not use this path.

The status line can show prompt-cache health from per-request usage. Context accounting includes the served profile prompt.

## Configuration

Set `OMP_HARNESS_CACHE_DIR` to choose a different local profile cache. The default is `~/.omp/cache/harness`. Configure Fusion through `/fusion` or the settings panel.

- `tools.disabled` lists built-in tools to exclude from every session and profile. Use native names such as `glob` or `grep`, not profile names.
- `skills.enableManagedUser` controls the managed auto-learn skill source independently of other sources. It defaults to `true`; set it in `config.yml` to hide managed skills. See [skills](docs/skills.md).
- The model hub's Roles view lists enabled agents for each role. A custom role with no agents and outside the quick-switch cycle shows `no agents`. Selecting it explains how to assign an agent to it.
- When you save a non-default role assignment, Omoi Agent warns if a higher settings layer still overrides it.

`task.agentModelOverrides` accepts `@ROLE` aliases. For example, put this in `~/.omp/agent/config.yml` to run `reviewer` on a custom `review` role:

```yaml
modelRoles:
  review: openai-codex/gpt-6.1-sol
task:
  agentModelOverrides:
    reviewer: "@review"
```

You can also use `model: "@review"` in an agent file or select it in `/agents`. This repository's project skills set `disable-model-invocation: true`. They remain available for explicit use but do not appear in the model's skill list.

## Auth and memory

An Anthropic org-wide OAuth denial blocks that credential for 6 hours. Fresh usage reports, including valid cache hits, can clear recovered quota blocks. Stale reports do not extend quota blocks. Usage reports do not clear auth or policy blocks.

Programmatic OAuth credential holds exclude an account from selection and pinning until you release it. Holds survive resets and usage-block healing. There is no slash-command or CLI hold toggle.

Hindsight and Mnemopi replay saved memory recall on resume instead of recalling again when the journal matches the backend and project. `/clear` starts a new recall segment. See [memory backends](docs/mnemosyne-memory-backend.md).

## Extension and code-mode APIs

`session_before_compact` handlers can return `rewrite: [{ entryId, message }]` to reduce existing message bodies before compaction, or instead of a summary. The host preserves message roles and branch order. Check `supportsRewrite`; experimental rollover paths disable rewriting. See [compaction](docs/compaction.md).

Codex code mode renders base64 `data:` URLs passed to `image(...)` as image content rather than JSON text.

For Omoi Agent's other features and settings, see the [upstream documentation](https://github.com/can1357/oh-my-pi#readme).

## Credits and license

Built on [Oh My Pi](https://github.com/can1357/oh-my-pi) by [@can1357](https://github.com/can1357), which builds on [Pi](https://github.com/badlogic/pi-mono) by [@mariozechner](https://github.com/mariozechner).

See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
