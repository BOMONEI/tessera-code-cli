# tessera-code

<p align="center"><img src="assets/thumbnail.png" alt="tessera-code" width="640"></p>

Fast, precise single-agent coding CLI for your terminal, with [OpenCode Go](https://opencode.ai) as the default provider and OpenAI, Anthropic, Gemini and many other providers supported.
Default model: `mimo-v2.6-flash`.

Design goal: **fast and accurate**. One agent, a small toolset (read/write/edit/glob/grep/bash), a short system prompt,
and fewer LLM round trips — files mentioned in a prompt are pre-attached and the project file list is in the system
prompt, so a typical "fix X in file Y" finishes in a single tool step.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/BOMONEI/tessera-code-cli/main/install.sh | bash
```

Then run `tessera-code` (or just `tessera`) in a project folder and register your OpenCode Go API key once with `/auth <key>`.

- Needs Node.js 22+ and npm (the installer says how to get them if missing). Nothing else is downloaded: the
  package bundles everything.
- Installs the latest [release](https://github.com/BOMONEI/tessera-code-cli/releases) with `npm install -g`, after
  checking its SHA-256 against the release's `SHA256SUMS`. If the global npm folder is not writable (system Node),
  it installs under `~/.local` and tells you how to add `~/.local/bin` to PATH, instead of asking for sudo.
- When a newer release is out, the app says so at startup (`↑ x.y.z is available`, also in the bottom bar). It asks
  GitHub at each start, in the background; `"updateCheck": false` in `config.json` turns it off.
- Update: `tessera-code update` (`--check` only says whether one is available). It runs the new release's
  `install.sh`, checked against that release's `SHA256SUMS`, so updates go through the same verified path. A source
  checkout (`npm link`) is pointed at `git pull && npm ci && npm run build` instead of being replaced.
- A specific version: `curl -fsSL …/install.sh | TESSERA_VERSION=0.3.0 bash`. Remove: `npm uninstall -g tessera-code`.

### Windows

There is no installer script (it is bash-only); install with npm and check the requirements afterwards:

```powershell
npm install -g C:\path\to\tessera-code-0.7.19.tgz   # from github.com/BOMONEI/tessera-code-cli/releases
tessera doctor
```

- The bash tool prefers **Git Bash** (Git for Windows) and falls back to `cmd.exe`; `/doctor` says which one it
  found. `tessera update` installs the SHA-verified release tarball through npm on Windows too.
- LibreOffice is needed to view slides, PDFs and documents as images: `winget install TheDocumentFoundation.LibreOffice`.
- ripgrep makes `grep` fast: `winget install BurntSushi.ripgrep.MSVC`. Windows Terminal is recommended (legacy
  conhost misses mouse, tab title and notification sequences).

## Build from source

```bash
npm install
npm run build
npm link            # optional: puts `tessera` / `tessera-code` on PATH
```

Releases: pushing a tag `vX.Y.Z` (matching `package.json`) runs `.github/workflows/release.yml`. It tests, builds
and packs the package and publishes a GitHub Release with the tarball, `SHA256SUMS` and `install.sh`.

Requires Node.js 22+. With nvm, run `nvm alias default 22` before `npm link`: nvm keeps global commands per Node
version, so a link made under another version is not on PATH after `nvm use 22`.

**API key.** Register your OpenCode Go API key once, in the TUI:

```
/auth <key>
```

The key is checked against OpenCode Go (a rejected key is not saved), stored as `"apiKey"` in
`~/.tessera-code/config.json` (readable by you only) and used right away. While you type it, the key is drawn as
dots; the transcript shows only `sk-…abcd`, and it is not kept in the prompt history. `/auth` without an argument
shows which key is in use. Outside the TUI, `tessera-code auth <key>` does the same.

Until a key is registered the app starts, but prompts are refused with a pointer to `/auth`. Keys of other tools
(such as an opencode CLI login) are not picked up; `OPENCODE_API_KEY` in the environment overrides the registered key
for one run (CI, scripts). Project settings (`.tessera/settings.json`) can never provide a key.

Some Go models (e.g. DeepSeek) require selecting **Global** in the workspace Privacy settings.

## Usage

```bash
tessera-code                       # interactive TUI
tessera-code "fix the failing test"  # TUI with an initial prompt
tessera-code -p "explain src/app.ts" # print mode (no prompts; edits/commands are denied unless the permission mode allows)
tessera-code -c                    # continue the latest session here
tessera-code -r                    # pick a session to resume (or -r <id prefix>)
tessera-code -m minimax-m3         # pick a model (see `tessera-code models`)
tessera-code --no-thinking         # reasoning off for this run (also: /think, ctrl+t)
tessera-code --repl                # plain readline UI
```

TUI keys:

| Key | Action |
|---|---|
| `enter` | send |
| `\` + `enter`, `option/alt+enter`, `shift+enter`* | new line (pasted text keeps its line breaks) |
| `↑` / `↓` | move between lines; on the first/last line, browse earlier prompts (saved per directory) |
| `ctrl+r` | search earlier prompts (`ctrl+r` again for older matches, `enter` to use) |
| `ctrl+g` | edit the prompt in `$VISUAL` / `$EDITOR` |
| `ctrl+o` | expand or fold all tool output, diffs and thinking (folded by default) |
| click | expand or fold just that item (full screen) |
| wheel, `PgUp` / `PgDn` | scroll the conversation (full screen) |
| drag | select conversation text; it is copied when you let go (full screen) |
| `ctrl+l` | clear the screen and redraw the conversation (if the terminal left stale frames behind) |
| `/` | command menu with descriptions; after a command, its arguments (`/model`, `/mode`, `/think`, `/resume`, `/copy`). `enter` runs, `tab` completes |
| `tab` | complete the path you are typing (`src/to` → `src/tools/`, common prefix first, then cycle the matches — they are listed under the input as you cycle); `~/` and absolute paths complete too (the real directory is listed) — a leading `/` stays a command |
| `@` | file picker (↑↓, tab/enter to insert) |
| `ctrl+v` | attach the clipboard image (screenshots); dragging image/audio/video files into the terminal attaches them too |
| typing while the agent works | the message is delivered after the current step and steers the running turn (`↳`); if the turn was already answering, it runs next. `/` and `!` lines wait for the turn |
| `ctrl+enter` | while the agent works: send what is typed and cut in immediately — the running step is cancelled and the message goes out at once (the turn continues; a running command is killed). `esc` still ends the whole turn |
| `!command` | run a shell command directly; its output goes to the model with your next message (earlier `!` commands are suggested) |
| `ctrl+t` / `shift+tab` | cycle thinking on → auto → off / cycle permission mode |
| `esc` | interrupt |
| `ctrl+c` | copy the selected prompt text; otherwise clear the prompt; on an empty prompt interrupt (running) or exit (idle) |
| `shift+←/→/↑/↓`, `shift+home/end` | select text in the prompt (typing or backspace replaces it) |

The TUI runs full screen: the conversation scrolls inside the app (wheel, `PgUp`/`PgDn`), a click on a folded tool
output, diff or thinking line expands just that item (click again to fold), and dragging over the conversation selects
text and copies it when you let go. The terminal's own selection still works with `option` (alt) held while dragging
in most terminals. On exit the terminal shows what it had before; `"fullscreen": false` in the config keeps the old
behavior (the conversation printed into the terminal's scrollback, `ctrl+o` to expand).

\* `shift+enter` needs a terminal with the kitty keyboard protocol (kitty, Ghostty, WezTerm, recent iTerm2).
The terminal cursor follows the caret, so Korean/Japanese/Chinese IME composition shows in place. After a terminal
resize the history is redrawn at the new width. Images (PNG/JPEG/GIF/WebP, up to 10 MB) need a model that accepts them;
the default model does.
A desktop notification (OSC 9 + bell) fires when a turn took longer than `notifyAfterSeconds` (default 20, `0` = off).

Slash commands:

| Command | |
|---|---|
| `/resume [id]` · `/sessions` · `/rename <title>` · `/fork` | session list/picker, title, copy the session and continue in the copy |
| `/undo` · `/rewind` · `/diff` | undo the last turn (files + messages), go back to any earlier prompt (code, conversation or both), show this session's file changes |
| `/new` · `/compact [focus]` · `/context` | new session, summarize now, context usage |
| `/copy [n]` | copy the last response or one of its code blocks (pbcopy / wl-copy / xclip, OSC 52 over SSH) |
| `/model [id]` · `/think` · `/mode` | model (ZDR only), reasoning, permission mode |
| `/permissions` · `/cost` · `/mcp` · `/doctor` · `/init` · `/help` · `/exit` | allow rules, spend, MCP status, environment check, TESSERA.md |
| `/auth [key]` | register the OpenCode Go API key (verified, saved to `~/.tessera-code/config.json`); without a key, show the one in use |
| `/skills` · `/<skill> [task]` | list, toggle, add or run skills (see Skills) |
| `/providers` · `/auth <provider> <key>` · `/model <provider>/<model>` | connect and use other model providers (see Other providers) |
| `/agents [single\|subagents\|multi]` | single agent, subagents or parallel subagents (saved to config.json) |
| `/rule [<text> \| g1]` | your own instruction snippets (see Configuration) |
| `/keys` | keyboard shortcuts and what the bottom bar shows (`path ⎇ branch · ctx ▕██░░▏ · 5h ▕█░░░▏` / `model · thinking level · mode · mcp connected/configured`) |

Markdown commands from `~/.tessera-code/commands/*.md` and `.tessera/commands/*.md` are added too (`$ARGUMENTS` is substituted).

## Release notes

The first TUI run after an update shows one line, `✨ Updated to x.y.z (from …) · N changes`; `ctrl+o` expands the
notes for every version since the one last seen, and `/changelog [all|x.y.z]` shows them again any time. Notes come
from the packaged `CHANGELOG.md` (no network). A first install shows nothing; the last seen version is kept in
`~/.tessera-code/state.json`. `-p` and `--repl` runs do not count as seeing them.

## Sessions and undo

Sessions are stored per directory under `~/.tessera-code/sessions/` (JSONL). Each session keeps its title (generated
after the first prompt), model, thinking and its level, plan mode (other modes come from the config each run) and
usage, and resuming redraws the conversation. Before a turn first changes a file through the
write/edit tools, the file's previous content is saved, so `/undo` and `/rewind` can restore it — also after resuming.
A rewind first saves the files' current state, so running `/undo` right after it brings them back. Changes made by
shell commands are not tracked. When the conversation was compacted after a checkpoint, rewinding restores the files
only. Session switches and rewinds wait for a running turn; prompts typed meanwhile are queued.

## @ mentions

`@path` attaches a file — text files are pre-read, images/audio/video (png, jpg, gif, webp, wav, mp3, mp4, webm,
mov) go as media parts the model can see/hear — and `@dir/` attaches a file listing.
Bare file names with an extension (`fix median.ts`) are attached too when they exist and are small. Files over 60 KB
or 2000 lines are attached partially and must be read before editing. Secrets (`.env*`, keys, credentials, tokens),
paths outside the project and `.git`/`.tessera` are never attached. In `--repl` mode, Tab completes `@` mentions.

## Images, audio, video and documents

The agent's `read` tool looks at files the way you see them:

- **Images** (png, jpg, gif, webp) are shown to the model as images.
- **Audio** (wav, mp3) and **video** (mp4, webm, mov) are sent with the prompt as media parts — drag the file into
  the terminal, or mention it with `@` — when the current model accepts that kind (`modalities` on models.dev; for a
  custom endpoint set `"audio": true` / `"video": true` in its `models` entry). The model cannot `read` them as text:
  attaching is the only way in, and a model that cannot read a kind says so instead of sending it.
- **Documents** are read as text first: a PDF's full text (one `[page n]` block per page), a spreadsheet's every sheet
  as CSV (`[sheet: …]` markers), a Word document's plain text — the whole document in one result, no 10-pages-per-call
  splitting. Reading again with a range (`pages: "11-20"`) renders those pages as images instead: exactly as they look
  (layout, tables, pictures, text drawn over pictures), up to 10 pages per call — that is also the only way to see
  slides (pptx, ppt, key, odp), which are always rendered. A scanned document with no text layer comes as page images
  right away. One rendered page counts as about 1.5k tokens of context.

Rendering uses [LibreOffice](https://www.libreoffice.org) (free), only when a document is read; install it once
(`brew install --cask libreoffice`, or `apt install libreoffice-impress libreoffice-writer libreoffice-calc`), or point
`TESSERA_SOFFICE` at its `soffice`. Each render runs headless with its own temporary LibreOffice profile, so it does
not touch a LibreOffice window you have open. A model that cannot see images gets a message saying so (the default
`mimo-v2.6-flash` can).

## Providers

OpenCode Go is the default. Any other provider is added with a key and used as `<provider>/<model>`:

```
/auth openai <key>          # saved under "providers" in ~/.tessera-code/config.json
/model openai/gpt-5
/model openrouter/anthropic/claude-sonnet-4.5
/model ollama/qwen3:8b      # local servers need no key
```

`/providers` lists them with their state; ``/model` lists every model you can pick now (bare opens the picker). Supported: OpenAI,
Anthropic (Claude), OpenRouter, Command Code, Google Gemini, xAI, DeepSeek, Mistral, Cohere, Groq, Cerebras, Together,
Fireworks, DeepInfra, Perplexity, Moonshot (Kimi), Z.ai (GLM), Alibaba (Qwen), NVIDIA NIM, Hugging Face, Baseten,
OpenCode Zen, and locally Ollama and LM Studio. Model lists, limits and prices come from models.dev. A key can also come
from the provider's usual environment variable (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, …).

```json
"providers": {
  "openai":     { "apiKey": "sk-…", "models": { "my-finetune": { "context": 128000, "reasoning": true } } },
  "openrouter": { "apiKey": "sk-or-…", "zdr": true },
  "ollama":     { "baseURL": "http://127.0.0.1:8000/v1", "models": ["qwen3:32b"] }
}
```

A model's media input can be declared per model too: `"images": true, "audio": true, "video": true` (from models.dev's
`modalities` when the model is listed there; a custom endpoint's model defaults to images-only unless set).

`"models"` adds models models.dev does not know (a fine-tune, a model on a self-hosted server): a list of ids, or ids
with `name`, `context`, `output`, `reasoning`, `images`, which also override models.dev's values for a listed model.
Unknown models default to a 128k context; set `context` to what the server really loads (unless `output` is
set, an answer may use at most a quarter of it). Local servers' own models (their `/models`) are listed anyway. A provider name tessera does not know is a
**custom endpoint** when it carries a `"baseURL"` — an OpenAI-compatible address used as-is:

```json
"providers": {
  "tessera": { "apiKey": "tk-…", "baseURL": "https://gw.example/api/llm", "models": ["mimo-v2.6-flash"] }
}
```

…then `/model tessera/mimo-v2.6-flash`. Custom endpoints are non-ZDR (add `"zdr": true` if yours agrees not to keep
data). A name without a `"baseURL"` is ignored with a warning at startup (one that is a typo of a known name —
`lm-studio` for `lmstudio` — says so).

**Data retention.** OpenCode Go stays limited to its zero-data-retention models. Other providers may keep prompts and
code under their own terms, so their models are marked **non-ZDR**: a warning when one is picked or used at startup,
and `non-ZDR` in red on the bottom bar. `"zdr": true` declares a ZDR agreement on your account (for OpenRouter it also
makes every request ask for ZDR endpoints only); local servers count as ZDR. Keys and addresses are read from your own
config only, never from a project's `.tessera/settings.json`. Every request goes to the chosen model (no
fallback), and the 5h gauge counts Go spend only.

## Skills

Skills are folders with a `SKILL.md` (front matter `name` and `description`, then instructions) plus any scripts or
reference files — the same format as Claude Code, whose skills work here too. The agent sees one line per skill and
loads a skill with its `skill` tool when a task fits; `/<name> [task]` runs one directly.

| Where | |
|---|---|
| `.tessera/skills/<name>/` | this project (used once you trust the project) |
| `~/.tessera-code/skills/<name>/` | every project |
| `.claude/skills/<name>/` | this project's Claude skills (trusted projects) |
| `~/.claude/skills/<name>/` | your Claude skills |

On a name clash the first in this order wins. `/skills` lists them (bare opens the toggle picker); `/skills install <git URL|folder> [global|project]`
copies skills in (a folder with `SKILL.md`, or every `*/SKILL.md` / `skills/*/SKILL.md`; existing ones are not
replaced); `/skills new <name> [global|project]` creates one to fill in; `/skills remove <name>`. A project's own skills
are instructions from the repository, so like its hooks and MCP servers they are used only after you trust the project
(asked again when they change).

## Subagents and multi-agent

Off by default: one agent does everything, which is fastest. `/agents` (or `"subagents"` / `"multiAgent"` in
`config.json`) switches:

| Mode | config | |
|---|---|---|
| `single` | both `false` | no delegation |
| `subagents` | `"subagents": true` | the agent may hand a self-contained job to a subagent with its own context (`task` tool): `explore` reads only, `general` may edit and run commands under the same permissions; one at a time |
| `multi` | `"multiAgent": true` | as above, with up to 4 subagents running in parallel for independent parts |

The choice is saved and applies at once; the bottom bar shows `agents: sub` / `agents: multi`, and the spinner shows
what a subagent is doing. Subagents cost extra requests (their spend counts toward the session and the 5h budget), so
they pay off for broad research and independent work, not small edits.

A `task` call starts the subagent in the background and returns at once — the main agent keeps working and the report
arrives with the next prompt (`tasks` lists progress; `wait: true` blocks for the result instead). Background
subagents survive `esc` and are stopped when the session is replaced (`/new`, `/resume`, `/fork`).

## Remote control (preview)

Design, protocol and security model: [docs/remote-control.md](docs/remote-control.md).

`tessera-code serve` keeps running without a terminal UI and lets a paired browser drive sessions: start or resume a
session, follow the answer as it streams, send prompts (`!shell` and most `/commands` too), steer or stop a running
turn, and answer permission prompts.

```sh
cd ~/work && tessera-code serve        # prints a one-time pairing link; p = new link, q = quit
```

Open the printed link (valid 10 minutes, pairs one browser). The browser keeps a token from then on (in the page's
own storage, not a cookie, which other local servers could read); `tessera-code serve --forget-devices` unpairs them
all. A paired browser can do anything you can in a terminal there, `!` shell lines included: pair only your own
devices. Settings in `~/.tessera-code/config.json` (never from a project):

```json
{ "remote": { "port": 8723, "roots": ["~/work"] } }
```

`roots` are the directories (with everything under them) where sessions may be opened; without it, the directory
`serve` was started in (a warning is printed when that is your whole home directory). `serve` itself listens on
`127.0.0.1` only.

From a phone, anywhere: run `tessera-code relay` on a server of yours (a small VPS behind Caddy for HTTPS; setup in
[docs/remote-control.md](docs/remote-control.md#27-deploying-the-relay-on-a-vps)) and add it on the computer — either
the `"relay"` setting below, or one command:
`tessera-code serve --relay https://relay.example.com --relay-token <token>` stores it in `config.json` and starts
serving through the relay right away (the two options always go together; the token is at least 32 characters).

```json
{ "remote": { "roots": ["~/work"], "relay": { "url": "https://relay.example.com", "token": "…" } } }
```

`serve` then connects out to the relay (no open ports on the computer) and prints a QR code: scan it to pair the
phone. Everything between the phone and the computer is end-to-end encrypted (ECDH P-256, AES-256-GCM): the relay
forwards ciphertext and cannot read or alter it. The phone keeps its key in the browser, unextractable.

With a relay configured, `/serve` in the TUI does the same in one step: it checks whether `serve` is already running
on this computer, and if not starts it in the background — detached, so it keeps running after the TUI closes — and
shows the fresh pairing URL with a QR code to scan. When `serve` is already running it points you to the terminal
where it runs (press `p` there for a new pairing link). Without a relay, `/serve` sets one up by itself: it signs in
with your AI Chat account (the saved one if you have run `/sync login`, otherwise a browser sign-in window opens),
registers this computer at the account's backend (`POST /api/agents/register`, idempotent per daemon key), stores the
relay it returns as `"remote.relay"`, and starts serving through it — the QR code appears as usual. A sign-in that has
expired asks you to run `/sync login` again; the manual relay setup above still works if you prefer your own relay.
Whenever `serve` starts with an account signed in it re-registers by itself (the same idempotent registration) and
seeds the fresh pairing code it gets, so a backend that still holds the previous code can re-pair after a restart —
no `/serve` needed. If the backend is unreachable or the sign-in has expired, one warning is printed and serving
continues with the manual pairing link.

Safeguards: the server answers only requests for its own host name, from its own page, with a paired device's
token; the page cannot load anything from elsewhere (model output is shown with HTML escaped). Remote changes stay in
the session and never alter this computer's setup: a session never runs in `dangerous` mode (it falls back to
`bypass`), `/mode` switches only that session and only to `default`, `acceptEdits` or `plan`, permission answers are
remembered for the session at most (no "always" rules), and `/auth`, `/rule`, `/providers`, `/permissions`,
`/agents`, `/copy`, `/keys`, `/exit`, `/skills` (install/create/remove) and `/mcp reload` are refused. Project hooks and
MCP servers run only if the project was trusted at the computer before. At most 8 sessions are open at once. On macOS
the computer is kept awake while `serve` runs.

## Configuration

The first run creates `~/.tessera-code/config.json` with the main defaults and an empty API key (an existing file is
never overwritten; one without `"apiKey"` gets the entry added):

```json
{
  "apiKey": "",
  "model": "mimo-v2.6-flash",
  "thinking": true,
  "thinkingLevel": "medium",
  "showThinking": true,
  "permissionMode": "default",
  "mcpServers": {
    "exa": { "type": "remote", "url": "https://mcp.exa.ai/mcp", "enabled": false }
  }
}
```

| Key | Values | |
|---|---|---|
| `model` | a ZDR model id (`tessera-code models`) | startup model |
| `thinking` | `true` / `false` | reasoning on/off (`ctrl+t`, `/think on\|off`) |
| `thinkingAuto` | `true` / `false` | with thinking on, pick the level per prompt, at most `thinkingLevel` (`/think auto [low\|medium\|high]`; default `false`) |
| `thinkingLevel` | `low` / `medium` / `high` | effort when thinking is on (`/think low\|medium\|high`: always that level); the cap in auto (`/think auto low\|medium\|high`) |
| `showThinking` | `true` / `false` | show the thinking text live, then folded (`/think show\|hide`; `ctrl+o` always shows it) |
| `fullscreen` | `true` (default) / `false` | full-screen TUI: click to expand one item, wheel to scroll, drag to copy. `false` prints the conversation into the terminal's scrollback instead (the terminal's own scrolling and selection; `ctrl+o` only) |
| `permissionMode` | `default` (ask) / `acceptEdits` (alias `edit`) / `plan` (read-only) / `bypass` (ask only for destructive commands and protected paths) / `dangerous` (never ask) | startup mode; `shift+tab` and `/mode` change it here too, so the new mode applies to every project from then on |
| `mcpServers` | name → `{ "command", "args", "env" }` or `{ "url", "headers" }` | the built-in `parallel-search` web-search server (on) and `playwright` browser server (on) are always there; `exa` is built in but disabled by default (`"enabled": true` turns it on); `"enabled": false` turns one off |

`--model`, `--thinking`/`--no-thinking` and `--permission-mode` override these for one run (without saving).
`default` asks before every edit, command and MCP call ("always allow" remembers an answer per project). `bypass`
runs edits and commands without asking, also in `-p` mode. Two cases still
ask in every mode (in `-p` mode they are denied): destructive commands (`rm -rf`, `sudo`, `git push --force`,
`git reset --hard`, `find -delete` or `-exec rm …`, piping into a shell or interpreter, …) and edits outside the project
or inside `.git`, `.tessera` and `~/.tessera-code`. `dangerous` asks for nothing at all, those included; it is not in
the `shift+tab` cycle, so choose it with `/mode dangerous`, `--permission-mode dangerous` or the config file.

All settings, in `~/.tessera-code/config.json` (global) and `.tessera/settings.json` (project, overrides global; `allow` and `hooks` merge):

```json
{
  "model": "mimo-v2.6-flash",
  "thinking": true,
  "thinkingLevel": "medium",
  "permissionMode": "default",
  "notifyAfterSeconds": 20,
  "maxSteps": 50,
  "contextLimit": 350000,
  "allow": ["bash(npm test *)", "edit"],
  "mcpServers": {
    "fs": { "command": "npx", "args": ["-y", "some-mcp-server"] },
    "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ..." } }
  },
  "hooks": {
    "PreToolUse": [{ "matcher": "bash", "command": "./scripts/check-cmd.sh" }],
    "PostToolUse": [{ "matcher": "edit|write", "command": "npx prettier --write \"$(jq -r .input.path)\"" }],
    "UserPromptSubmit": [{ "command": "echo 'extra context'" }],
    "Stop": [{ "command": "say done" }]
  }
}
```

Every install has three servers built in: **parallel-search** (tools `web_search` and `web_fetch`), remote web
search with no key needed, and **playwright** (`npx @playwright/mcp`, tools `browser_*`) to drive a real browser — navigate, click,
fill forms, take screenshots. They are written into `config.json` on first run (and added to an existing one that
lacks them), and loaded even if the entries are deleted; set `"enabled": false` on one, globally or in a project's
settings, to turn it off. **exa** (`https://mcp.exa.ai/mcp`, tools `web_search_exa` and `web_fetch_exa`) is also
written in, but **disabled by default** — `"enabled": true` (or `/mcp on exa`) turns it on. Playwright's browser (Chromium, a few hundred MB) is checked at every start and
downloaded once in the background when it is missing — never again while it is installed. The first session's
15-second connect window may still be missed; the server is there from the next one. Entries may use opencode's form (`"type": "remote" | "local"`, `"enabled"`).

Servers connect in the background from startup, and each one's tools are usable as soon as it is connected. A
prompt sent before they are all up waits at most 1.5 s; a server still connecting then (slow or unreachable ones can
take up to their 15 s connect timeout) joins from the next prompt, and the turn says so.

The bottom bar shows `mcp 2/3`: servers connected out of configured (yellow while starting, red when one failed); `/mcp`
lists each server with its tools or error.

Project-level `hooks`, `mcpServers`, `allow` and `permissionMode` run code or widen permissions, so they are ignored until you trust the project (asked once per change of those settings; never in `-p` mode). "Always allow" answers are stored per project under `~/.tessera-code/projects/`, not in the repo.

`contextLimit` (default 350k tokens) caps the context, Codex-style: at **90% of the limit** the older history is summarized in one pass and the session restarts on the small summary (a long tool loop compacts between steps the same way), and the limit itself is the hard ceiling (95% of the model's window). There is no incremental clearing in between, so the prompt cache holds between compactions. A prompt that would cross the limit compacts first; a provider 400 tries a free clear of old tool results before paying for a summary. `/context` shows usage against the limit, `/compact [focus]` compacts on demand.

Hooks receive a JSON payload on stdin. Exit `0` continues (stdout becomes context for `UserPromptSubmit`), exit `2` blocks with stderr as the reason.

**Instructions.** The default working rules (reply in your language, verify, no unsolicited commits, ask when unclear,
final inspection, …) are built into the system prompt. Your own instructions are added on top and take precedence:

- `/rule global <text>` — every project; saved in `~/.tessera-code/TESSERA.md`.
- `/rule project <text>` — this project only; saved in `<project>/.tessera/TESSERA.md` (kept out of the project root so it
  never hides a `TESSERA.md`, `AGENTS.md` or `CLAUDE.md` there).
- `/rule <text>` asks which of the two; `/rule` lists them and opens the picker (g1, p1, …); `/rule g1` removes one. Changes
  apply from the next message.

Added rules are bullets under `## Added with /prompt` in those files (the heading predates the /rule rename and stays for existing files); you can also edit the files by hand, and
anything else in them is kept. Instructions are also read from `TESSERA.md` (or `AGENTS.md` / `CLAUDE.md`) in the
working directory and its parents. An unedited copy of the defaults that earlier versions put in
`~/.tessera-code/TESSERA.md` is removed (the rules are built in now); an edited one is kept.

## Performance

The model's own speed cannot be changed, so everything around it is kept off the critical path:

- **Startup**: the CLI is bundled with esbuild (`npm run build` → `dist/bundle`), React runs its production build, and
  heavy parts load only when needed (TUI for interactive runs, the markdown renderer after the first frame, MCP SDK
  only with servers configured). `tessera-code -v` takes ~0.07s; the TUI is ready in ~0.27s.
- **Network**: one keep-alive connection pool (60s idle) for all API calls, warmed up in the background at startup,
  so turns do not pay a TLS handshake (~300-400ms) after the user paused for more than 4s (Node's default).
- **Nothing blocks startup**: the model catalog is refreshed in the background, MCP servers connect in the
  background (the first turn waits only if they are still starting), git info is read concurrently.
- **Per turn**: read-only tools (read/glob/grep) start as soon as their call streams in instead of after the whole
  model response; provider clients and markdown renderers are reused; the usage ledger and session list are read
  incrementally (session summaries are indexed by mtime).
- Each turn ends with `⏱ total (first token …)` so model latency and agent overhead are visible.

The packed tarball has no runtime dependencies (everything is in the bundle), so `npm install -g ./tessera-code-*.tgz`
works offline.

## Architecture

```
src/
  cli.ts            entry: TUI / REPL / print mode, subcommands
  app.ts            wires config, catalog, permissions, tools, MCP, hooks, agent
  agent/            agent loop (AI SDK streamText), system prompt, file attachments, compaction
  providers/        models.dev catalog -> chat/messages/responses routing; x-opencode-session header
  tools/            read write edit glob grep bash
  permissions.ts    modes, allow rules, dangerous-command guard
  hooks.ts mcp.ts   extensibility
  session/          JSONL session store (~/.tessera-code/sessions)
  cost/             local spend ledger vs Go 5h/week/month caps
  ui/               Ink TUI, readline REPL, formatting
  remote/           `serve`: session controller, HTTP/SSE server, pairing, web app (web/)
```

`npm run poc` runs the Phase 1 provider check across all three API formats.

`npm run assets` regenerates `assets/icon.{svg,png}` and `assets/thumbnail.{svg,png}` from the pixel map in
`src/ui/logo.ts`, which also draws the startup card's icon in the terminal (truecolor half-blocks).

## Thinking

`thinking: true` (default) lets reasoning models deliberate before acting; `false` sends `reasoning: 'none'`.
Measured on mimo-v2.6-flash via Go: thinking off cuts output tokens roughly in half but wall time is dominated by
upstream latency, and it answered a multi-step arithmetic question wrongly where thinking on was correct.
Keep it on by default; turn it off for trivial edits. The level (`thinkingLevel`, default `medium`) is always sent
explicitly: with the provider default, mimo-v2.6-flash started answering later (median 8.2s vs 5.2s at `medium` over
7 identical requests). While the model thinks, the TUI streams its reasoning dimly; afterwards it folds into one
line (`ctrl+o` shows it in full).

**Auto** (`/think auto [low|medium|high]`, `ctrl+t`, or `"thinkingAuto": true`) picks the level per turn from the
prompt, with no extra model call, and never above `thinkingLevel` (the cap: `/think auto high` lets hard prompts
think at `high`, `/think auto low` keeps every turn quick). Short plain requests (a question, a confirmation, "commit
this") get no thinking; small changes (add, rename, 변경) `low`; debugging, building, reviewing, prompts that are long
or contain code or images `medium`; design, performance, security, refactoring, root causes and stack traces `high`.
"continue" keeps the previous turn's level. When unsure it thinks. The status line shows the cap (`auto ≤high`) and,
during a turn, its level (`auto: medium` / `auto: fast`). On Anthropic models switching thinking on or off between
turns invalidates the cached conversation (not the system prompt and tools), so that turn's input costs more.

## Retries (no model fallback)

Every request goes to the one model you chose, and only to it — nothing is ever moved to another model. What is
retried is the transport: a stream that dies before its first byte (a connection drop, or a hang the fetch timeout
kills) is re-requested on the same model once. An application error (an HTTP status, a provider 400) is reported
as-is instead, and once output has started the stream is never re-run. A `fallback` key left in an older
`config.json` is simply ignored.
