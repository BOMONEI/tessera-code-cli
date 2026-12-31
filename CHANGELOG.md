# Changelog

## 0.8.47 — 2026-12-31

### Changed
- **The startup card is borderless with an ANSI Shadow lockup.** The rounded box around the startup card is gone; the
  hero now draws `TESSERA` and `CODE` in six-row ANSI Shadow block letters colored along the brand gradient
  (blue → violet → pink) instead of the boxed tile-and-text row. Terminal width adapts in four tiers: at 88+ columns
  the mark sits beside the wordmark, at 62–87 the wordmark is centered alone, at 58–61 the mark returns beside a
  gradient `tessera-code` lockup, and below that the text-only lockup is centered. Key hints wrap evenly without a
  trailing separator or orphaned last line, and the `Try:` examples line is shown only when it fits (74+ columns).
- **The startup mark tiles are squarer.** The four tiles are now 9×9 on a 24×24 canvas with a 2-pixel grout gap and
  outer margin, a subtle 1.2-pixel corner radius instead of 3.5, and 8×8 supersampling; the bottom-right tile stays
  tilted 8° and is no longer clipped by the edge.

## 0.8.46 — 2026-12-31

### Changed
- **The startup card mark is cleaner in the terminal.** The icon switched from a 14×14 grid of 6-pixel tiles to a 22×22
  half-block canvas with 10×10 rounded tiles, 6×6 supersampling, and edge pixels blended toward the dark card
  background — the rounded corners and the 8°-tilted bottom-right tile now match the app's TesseraMark much more
  closely, with the same four tile gradients.

## 0.8.45 — 2026-12-31

### Added
- **Dangerous permission mode works on remote sessions.** `serve` and the app now accept `dangerous` like the TUI:
  `/mode dangerous` (or the mode dropdown in the app) skips every permission check, including destructive bash
  commands and files outside the project, and a session saved with `"permissionMode": "dangerous"` no longer falls
  back to `bypass`.

## 0.8.44 — 2026-12-31

### Changed
- **Startup card and mark refreshed.** The banner now draws the app's four-tile TesseraMark (the terminal icon and
  regenerated icon/thumbnail assets follow it); cwd and model lines were removed since the HUD already shows them,
  and the HUD's 5h/wk/mo spend gauges are disabled. README/CLI wording no longer frames tessera-code as OpenCode Go
  only.
- **The model picker lists only registered providers' models.** Bare `/model`, argument completion, and the picker
  shown after `/auth` or `/login` now include OpenCode Go models only when a Go key is set, and other providers only
  with a config/env key or a configured local/custom entry; stale models of removed providers are hidden. Every
  model row also names its provider.

## 0.8.43 — 2026-12-31

### Fixed
- **/compact works again on providers whose reasoning_effort menu has no "none".** Command Code–style upstreams only
  accept `off|low|medium|high|xhigh|max` and reject `reasoning_effort: "none"` (sent by /compact, titles and Ctrl+T)
  with a 400 `Invalid option: expected one of …`. The thinking-only fallback now recognizes that error too: the
  model is remembered and the call is retried once with `low`, so /compact finishes in the TUI and from the app.

## 0.8.42 — 2026-12-31

### Fixed
- **The Compact button now works for sessions opened from the app.** Those are TUI sessions proxied through the
  daemon; they had no compact path, so POST /api/sessions/:id/compact failed with 400. The TUI live-control socket
  now accepts a compact request that runs the same code as the TUI's `/compact` command (summary + store sync), and
  the daemon relays it.

## 0.8.41 — 2026-12-31

### Fixed
- **Quiet but healthy remote sessions no longer reconnect every ~90 seconds.** 0.8.40's idle-slot reaper closed an
  answered browser connection after 90s without daemon-side traffic — but a browser that is only reading or typing
  makes no traffic at all, so every open session got cut mid-conversation. The daemon-side reaper is gone; the relay
  now treats a successful ping write to the browser stream as the connection's liveness signal, so only genuinely
  vanished browsers are reclaimed.

## 0.8.40 — 2026-12-31

### Added
- **`/serve` now installs process supervision.** On macOS the serve daemon is registered as a launchd agent
  (KeepAlive + login autostart) and on Linux as a systemd user service (Restart=always) — a crashed, killed or
  rebooted-away serve comes back by itself, and re-running `/serve` restarts the supervised service and reads the
  fresh pairing URL from its log instead of fighting the supervisor. Windows still runs unattended (manual setup).
- **`tessera doctor` and a new `/serve-status` show why remote control is not working.** The doctor gains a remote
  section (serve running, supervision, relay config, relay-link health, recent account refusals) and the daemon
  writes a periodic status snapshot to `~/.tessera-code/remote-status.json`, so a serve that died silently — the
  cause of the "연결 안 됨" incidents — is visible from any terminal.
- **The daemon tells the app its version.** The E2E welcome carries the CLI version; the app shows an update
  banner when a connected PC runs an old tessera-code.

### Changed
- **Account connection refusals now say why.** The refusal frame carries a machine-readable reason and HTTP status
  (`token-expired`/`token-revoked`/`not-registered` vs `offline`/`server-error`) beside the legacy message — the
  app stops asking on permanent refusals and keeps retrying temporary ones.
- **The relay pings every 10s (was 25s)** so brief Cloudflare jitter no longer trips the daemon's 60s idle
  watchdog or the app's 75s read idle.

### Fixed
- **A vanished browser can no longer wedge reconnects.** Both the relay and the daemon reap answered-but-idle
  connections after 90s and reclaim the oldest idle slot at the connection cap, instead of letting half-open
  browsers pile up until reconnects failed with 429.
- **Concurrent token refreshes no longer race.** The daemon's account refresh is single-flight — a rotated refresh
  token is consumed exactly once at the expiry moment, and a failed config save is logged with a re-login hint
  instead of being swallowed.

## 0.8.39 — 2026-12-30

### Fixed
- **A reconnecting browser is no longer cut off mid-handshake.** The daemon's handshake window rose from 10s to
  45s and the relay's unanswered-connection limit from 15s to 50s, so an account reconnect that needs an online
  approval round trip (token refresh ≤15s + authorize ≤15s) completes instead of being closed. The daemon's lazy
  token refresh is capped at 15s so both requests fit the handshake budget.
- **The daemon's relay stream now detects a silent stall and reopens it.** `tessera-code serve` aborts and
  reconnects its outbound relay stream after 60s without data — the relay pings every 25s — instead of waiting
  forever on a half-open connection after sleep or a network switch.

## 0.8.38 — 2026-12-28

### Changed
- **Command Code is now zero data retention by default — no `"zdr": true` in the config needed.** Every request to
  Command Code carries `x-cmd-zdr: 1` and its models are shown as ZDR in `tessera models` / `/model` without any
  setting; previously the header and the ZDR marking only applied when the provider was declared `"zdr": true`
  (0.8.37), so a key-only setup looked and behaved non-ZDR. A model without a ZDR-capable upstream still fails with
  `422 (cmd_zdr_no_providers)` instead of keeping data. `"zdr": true` remains accepted for this provider (a no-op
  now) and still matters for OpenRouter.

## 0.8.37 — 2026-12-28

### Added
- **Command Code requests now carry the zero-data-retention header when the provider is declared `"zdr": true`.**
  Command Code enforces ZDR per request with the `x-cmd-zdr: 1` header (its Provider API routes only through
  ZDR-capable upstreams when it is set); previously `"zdr": true` only changed the on-screen ZDR marking for this
  provider, so requests went out without it. With the header set, a model that has no ZDR-capable upstream fails
  with `422 (cmd_zdr_no_providers)` instead of silently keeping data — that is the guarantee the flag makes.

## 0.8.36 — 2026-12-28

### Changed
- **Remote attachments of non-media files now arrive as real files, not inlined text.** Binary formats (pptx, xlsx,
  pdf) used to be inlined as up to 20k chars of truncated UTF-8 — unusable. Each non-media attachment is now written
  to a per-session temp directory (file name sanitized, UUID-prefixed) and referenced by path in the prompt, so the
  model reads it with the read tool when it needs the contents. The temp dir is removed when the session closes.
  Image/audio/video attachments are unchanged.

## 0.8.35 — 2026-12-28

### Added
- **The remote app can compact a session's context (`POST /api/sessions/:id/compact`) and pick the permission mode
  remotely.** `/mode bypass` is now accepted for the session (the saved default is unchanged); `dangerous` stays
  computer-only because it skips every prompt. `SessionState` now carries `contextTokens`/`contextLimit` so the app
  can draw the usage bar. TUI sessions answer the compact route with 400 — they compact on the computer.

### Fixed
- **Permission prompts no longer offer buttons that silently do nothing.** The daemon reported `rememberable` from
  `!req.sensitive` alone, so a dangerous bash request looked rememberable while `PermissionManager.rememberable()`
  refused to store the rule; the app's "allow-session"/"allow-always" buttons then answered as allow-once with no
  feedback. `rememberable` now uses the same condition as the manager, and those decisions downgrade to allow-once.

## 0.8.34 — 2026-12-28

### Changed
- **The sign-in URL is now printed before the browser opens.** `/login <provider>` and `/sync login` write the
  authorization URL to the terminal and still attempt to open the browser, so the URL can be copied and opened
  manually when the browser doesn't open itself (headless machines, blocked `open`/`xdg-open`).

## 0.8.33 — 2026-12-28

### Added
- **The remote app can reach this computer's sessions by signing in to the account — no QR pairing per
  browser.** A hello carrying `acct`/`acct_proof` (an HMAC proof made with the account's user-key secret) is
  now accepted: the daemon forwards it to the account server (`POST /api/agents/authorize`) and completes the
  connection only when the server approves. The decision is re-made on every connection and nothing is stored
  locally, so signing out, revoking the user key or removing the device cuts access off from the next
  connection. QR pairing is unchanged, and account connections do not appear in this computer's device list.

## 0.8.32 — 2026-12-27

### Fixed
- **`/sync login` without a URL now signs in to the tessera app.** It used to fall back to
  `http://127.0.0.1:8000` even though every account lives on the tessera platform, so the server address had
  to be typed by hand. The bare command now uses `DEFAULT_ACCOUNT_SERVER`
  (`https://tessera.20120816.xyz`) — the same default as the `/serve` registration flow. An explicit URL
  still wins, and a saved account's server still takes precedence over the default.

## 0.8.31 — 2026-12-27

### Fixed
- **A slash command typed in the remote app can no longer kill the computer's connection.** `/serve` was allowed
  from a remote session, and it stops whatever serve holds the port — which, when the command came in through
  that serve, was the daemon running it: the process terminated mid-command, the relay link and every open
  session went with it, and the PC could not be reached until serve was started again by hand. `serve`,
  `update`, `login` and `forget` are now refused remotely like the other host-setup commands (they manage this
  computer's daemon, installation or saved credentials — run them on the computer), and a command result that
  asks the process to exit or restart is not acted on in a remote session.

## 0.8.30 — 2026-12-27

### Fixed
- **Resuming a session now shows the file diffs its turns wrote.** Diffs used to exist only in the live stream
  (the `onDiff` callback), so a resumed session — in the TUI or in the remote app — rebuilt its history with
  tool results but no change cards, and turns run from the app left no trace of what they edited. Each turn's
  diffs are now saved with it (`{type:"diff"}` records next to the turn summary, cleared when the history is
  replaced by rewind/compaction) and replayed after the turn's tool entries: the TUI prints `diff` items and
  the remote controller emits `diff` events so the app shows its `✎ path` cards again. Turns recorded before
  this change have no saved diffs to restore.

## 0.8.29 — 2026-12-27

### Added
- **The remote app can send files with a prompt.** `POST /api/sessions/:id/send` accepts `attachments`
  (up to 4 × `{name, mime, size, data}` base64, total data under 1.5 MB). Images/audio/video reach the model
  as media parts; other files are inlined (first 20k characters) as a `<context>` block for that turn. The
  `user` event echoes the attachment list so the sender's bubble shows previews (media data only); text
  files appear as chips. Attachments work only with normal prompts (not `/…`/`!…` commands) and only on
  sessions opened from the app — TUI sessions refuse them with a 400. A prompt with files always queues
  behind the running turn instead of steering it.

### Fixed
- **Resuming a session in the remote app now arrives in one shot instead of trickling.** The daemon used to
  POST each streamed event to the relay separately, paying a round trip per frame — a long conversation
  could take minutes. Events produced in the same tick are now sent as one `{id, batch:[{seq,event}…]}`
  message (capped at 200 frames / 200 KB); a single frame keeps the old `{id, seq, event}` shape.

## 0.8.28 — 2026-12-26

### Fixed
- **The remote app now shows the conversation that happened before it connected.** Subscribing to a live TUI
  session used to replay only what the control ring had (events since the TUI started) and sent nothing at all
  for an idle session. Subscribing now answers with a state event first, then synthesizes the session's prior
  conversation (`agent.messages` → user/reasoning/tool/tool-result events, negative seqs that never collide
  with live ones) before the live stream.

## 0.8.27 — 2026-12-26

### Changed
- **Pairings now survive a `serve` restart.** `/serve` used to start with `--forget-devices`, unpairing every
  client on every re-run — the app then needed a fresh QR scan for no good reason (Pi's remote keeps the
  phone paired; so do we now). Keys live in `remote.json`; revoking is explicit: the app's 연결 해제 sends
  `POST /api/logout`, which unregisters the device for real.

### Added
- **Permission requests can be answered from the remote app.** When the TUI process has live-control
  subscribers, a permission prompt is published to the ring/subscribers as a `permission` event and the
  socket answers with the app's decision; the terminal prompt races the remote one and the first answer
  wins (the loser is cancelled with a `permission-done` deny so the app's card clears). Works for both the
  interactive TUI and `-p`/REPL ask paths.

## 0.8.26 — 2026-12-26

### Added
- **A live TUI session is now visible and drivable from the remote app.** A `tessera` interactive process
  keeps a local control socket (`~/.tessera-code/live/<pid>.sock`, mode 0600) and a heartbeat registry
  (`~/.tessera-code/live/<pid>.json`, refreshed every 5 s, stale after 20 s); `serve` reads that registry and
  merges the live TUI sessions into `GET /api/sessions` (`source: "tui"`, with a busy flag), and channel
  actions (send, interrupt, events) are proxied to the TUI socket — the phone and the terminal then work on
  the same conversation. Prompts arriving mid-turn are queued (up to 8) and run when the turn ends.

### Changed
- **The turn engine fans out instead of being consumed once.** `app.run` used to be a generator only its
  caller could iterate, so a remote-driven turn could not be rendered in the TUI (and the other way around).
  The engine is now `app.turn(prompt, signal, images, onEvent)` with passive listeners: the TUI renders
  remote turns live, and the relay client receives user-driven turns. `run` stays as a compatibility
  wrapper. Events are kept in a 2 000-entry ring on the TUI side so a reconnecting client replays what it
  missed.

## 0.8.25 — 2026-12-25

### Changed
- **`/serve` now replaces a serve that is already running instead of telling you to go find it.** Running
  `/serve` while a daemon holds the port used to print "serve is already running on this computer" and stop;
  now it stops that daemon first (SIGTERM via the listening port, up to 5 s to release) and spawns a fresh
  one, so a re-run always ends with a new pairing QR. Only when the old daemon cannot be stopped does it
  still ask you to close that terminal.

## 0.8.24 — 2026-12-25

### Changed
- **`/serve` no longer requires an account and revokes previous pairings on every run.** It used to register
  the computer through the AI Chat account (and refused to start with an expired sign-in); now it pairs
  directly through the built-in relay without any sign-in, and `serve` starts with `--forget-devices` so a
  re-run always issues a fresh pairing code and unlinks every paired client.

### Added
- **The pairing QR now deep-links into the tessera app's 원격(remote) menu.** The phone pairing URL points at
  `https://tessera.20120816.xyz/remote#d=…&k=…&p=…` (the `r=` parameter carries the relay origin), so scanning
  the QR opens the web remote view that connects browser-to-daemon end-to-end. A default relay
  (`remote.relay` fallback) is built in; an existing `remote.relay` or an account registration still wins.
- **The relay server speaks CORS.** `OPTIONS` preflight is answered and `Access-Control-Allow-Origin: *` is
  added to every response, so a browser page (the app's remote menu) can hold the SSE stream and send
  directly. The channel stays end-to-end encrypted — the relay still cannot read anything.

## 0.8.23 — 2026-12-24

### Added
- **`tessera roots` manages the directories remote sessions may open in.** `tessera roots` lists what is
  allowed, `tessera roots add <path…>` saves directories (each must exist; `~` is expanded; duplicates are
  skipped with a note), `tessera roots remove <path…>` takes them back out (refused when it would leave none).
  The list is written to `remote.roots` in ~/.tessera-code/config.json atomically; restart `serve` to apply.

### Fixed
- **`tessera serve` no longer refuses to start when "remote.roots" is an empty list.** `roots: []` in
  config.json (saved by an earlier run, or cleared by hand) raised "use a list of directories" and left serve
  unstartable until the file was edited by hand. An empty list now behaves like an absent one: sessions open
  in the directory serve was started in. A "roots" that is not a list of directories is still an error.

## 0.8.22 — 2026-12-22

### Changed
- **Slash commands renamed to what they do, and bare calls now decide everything from inside.** `/command` is
  `/keys`, `/prompt` is `/rule` (a snippet id removes it: `/rule g1`), `/account` is `/sync`, `/logout` is
  `/forget`, `/skill` folds into `/skills` (install, new, remove, on/off), and `/models` and `/clear` are gone —
  `/model` alone opens the model picker and `/new` starts a fresh session. No aliases are kept.
- **Typing a subcommand is no longer the primary interface: calling a command bare opens a picker.** `/mcp`
  shows the servers as checkboxes (toggle one and the picker refreshes, esc until done) with a reload entry,
  `/skills` lists skills with checkboxes plus install/create/remove, `/sync` offers sign in / push / pull /
  sign out, `/rule` and `/memo` list their items with remove actions, `/sessions` offers open/delete, and
  `/system-prompt` shows the current mode marked. Free-text needs (a git URL, the rule's wording) continue in
  the input box pre-filled; the typed forms still work underneath.
- `/help` is grouped into sections so commands are found by what they do, not alphabetically.

## 0.8.21 — 2026-12-21

### Fixed
- **A closed remote session no longer leaves its streams (and the tabs watching them) hanging.** Closing a
  session never told the open event streams about it: a stream opened from another tab kept heart-beating
  forever while holding the session's whole event log, every new stream waited on a 32-slot cap filled by
  these zombies, and the phone showed a session that was already gone. The session now emits a final "closed"
  event on close; the server ends the stream on it, the relay drops its subscription, and the browser says so
  and refreshes its session list. No subscription can retain a closed controller any more.
- **Reading a large file no longer loads the whole file to show a slice of it.** `read` with offset/limit
  streamed through a 200 MB log line by line but loaded it whole first — a transient heap spike the size of
  the file, on the very machine that may be running the model server. The read scans to the requested window
  only now (capped at two million lines; deeper offsets get a `sed` hint).
- **The Codex backend's per-step body rewrite is gone.** Every request to the ChatGPT subscription was parsed
  and re-serialized whole just to drop `max_output_tokens` and set `store: false` — a full JSON round-trip of
  the system prompt, the history and the step, per step. Both go as call options now (`providerOptions`), so
  the body passes through untouched.
- **A long single-block answer no longer re-renders itself whole every streaming tick.** A response that is
  one giant code fence made the live view re-lex, re-highlight and re-wrap everything at up to 20 fps just to
  show the last few rows; the live text is capped to what the view can show now, and the finished-prefix
  check runs twice a second instead of every tick. The full answer still lands in the history untouched.

### Changed
- docs/releasing.md: the snapshot chain table is current again (0.8.19, 0.8.20).

## 0.8.20 — 2026-12-21

### Fixed
- **Compaction now frees context on small local models for real.** Right after a compaction, the heads of the
  recently edited files were re-injected verbatim — a fixed 5 × 20,000 characters, ~25k tokens: ~7% of the
  350k default, but a fifth of a 128k local model's window, so the compaction that had just freed the context
  was immediately followed by the biggest single block in it (measured: a 128k window restarting at 32% after
  a 92% compaction). The injection is scaled to the window now — 5% of the effective limit, 1% per file, never
  above the old caps — so the same session on a 131k model restarts around 17% after a compaction, and the
  350k default keeps a proportionate restore.

## 0.8.19 — 2026-12-21

### Fixed
- **Resuming a session no longer re-reads the whole history on models with a prompt cache.** The system prompt
  was rebuilt on every start — and it contains data that changes between runs (git status, the project file
  list), so the resumed session's first request differed from the saved one a few bytes in and the server's
  prompt cache missed, re-prefilling every earlier turn. The prompt a session was built with is recorded in
  its session file now, and a resume sends it back verbatim; the cache then survives a restart. A model switch
  (state restore or a forced `-m`) or a prompt rebuild (`/mcp reload`, `/system-prompt`, `/agents`) records its
  own prompt instead — that turn's cache was gone regardless.

### Changed
- **docs/local-models.md** says how to keep the model loaded between sessions (Ollama unloads it, prompt cache
  and all, 5 minutes after the last request by default — `OLLAMA_KEEP_ALIVE=-1` keeps it), and explains the
  resume/cache interaction above.

## 0.8.18 — 2026-12-21

### Changed
- **Local models get fewer needless requests and effort values they actually accept.**
  - Session titles on a local model are no longer a model call: the session is named from the prompt's first
    words (cloud models still get a generated title). A global `"titles": false` skips the call everywhere.
  - Reasoning effort is snapped to the model's own menu: Qwen4 accepts exactly xhigh/high/low/off, so tessera's
    `medium` goes out as `high` and off as `off` instead of a 400. Models without a known menu are untouched.
- **A guide for running local models** (`docs/local-models.md`): the prefill cuts built in, what to set
  yourself (`contextLimit`, thinking level, titles), how to connect Ollama / LM Studio / any endpoint, and the
  streaming-trouble proxy for servers that drop deltas.
- **The prompt-cache invariants are locked by tests** (`tests/prefix-stability.test.ts`): the system prompt is
  byte-identical across builds in a session and the history stays append-only while the context fits — the two
  things a local server's prompt cache depends on, which a refactor could quietly break.

## 0.8.17 — 2026-12-20

### Fixed
- **Pasted text no longer sits in memory for the whole session.** Long pastes were kept in a map forever so the
  `"[Pasted text #n]"` stand-in could be expanded — even after the prompt they belonged to was already sent,
  queued and interjected prompts carry the expanded text. Entries are dropped as soon as their tag leaves the
  prompt (a restored prompt that is waiting for a model switch keeps its entry), so a session of many big pastes
  no longer accumulates them.
- **The remote session cap cannot be raced open past.** The 8-session limit was checked before an awaited open:
  two opens arriving together both saw room and both registered — nine sessions at once. The slot is reserved
  synchronously before the first await now, so the count checked includes opens that are in flight.
- **An unmount with a permission dialog pending cannot wedge the agent.** The waiting dialog's resolver is kept
  on a ref and denied when the view is replaced (/rewind, /resume, /clear), and the bridge is detached — a
  permission asked after that is denied at once by the existing guard, never awaited by a dead component.

### Changed
- **Command files are scanned at most every 2 seconds.** Running a command and opening its completion menu
  re-read every markdown file under `~/.tessera-code/commands` and `.tessera/commands` each time; only the file
  scan is cached now (built-ins and skills merge fresh, so a skill reload is never stale).
- **Picker number keys reach past nine.** Options past the ninth are selectable by number now (1–99): digits
  buffer for 300 ms so "12" is not read as "1" then "2", and a digit that cannot start a larger number
  picks at once. Arrow keys, enter, esc and ctrl+s all work as before.
- **Sorts are locale-independent.** The lists the terminal orders (models, skills, commands, file suggestions,
  repo map, catalog) compared with the machine's locale before; all compare with `en` now, so the same version
  sorts identically on every computer.

## 0.8.16 — 2026-12-20

### Changed
- **The repo map is built without a regex per file pair.** Scoring used to compile a fresh `RegExp` for every
  (file × symbol × other file) — millions on a large repo — and held every mapped file's text in memory at once
  (up to ~200 MB at the 1000-file cap). It now indexes each symbol once into a name → defining-files map and
  counts the other files' identifier tokens against it, re-reading one file at a time so no file's contents stay
  in memory beyond that file. On this repository the map builds in milliseconds (66 ms measured).

### Fixed
- **Resource bounds closed on six fronts** (found and fixed after an external audit):
  - Unreferenced image blobs are collected when a rewind or compaction replaces a session's history — they used
    to sit on disk until the session was deleted, however far back the checkpoint that referenced them was.
  - The grep and glob tools honor the interrupt now: the abort signal kills the rg/grep child process (ESC
    stopped waiting for the result, but the subprocess ran on), and captured output is capped at 2 MB with a
    truncation marker instead of growing with the match set.
  - A hook that ignores SIGTERM no longer hangs the turn: after the timeout kill a 3-second reaper resolves it
    anyway, a rejecting hook shell resolves with an error instead of hanging forever, and hook output is capped
    at 2 MB. The promise is no longer written in the `new Promise(async …)` form that can strand a resolve.
  - An MCP server that has already exited at close skips the 500 ms grace wait entirely, so closing n servers
    no longer costs a fixed ~550 ms apiece.
  - The background-job cap (32) now holds even when nothing ever finishes: past it, the oldest still-running
    job is killed and dropped, instead of finished jobs being the only ones pruned (each job could hold up to
    2 MB of output).
  - The remote page's SSE transport removes its abort listener when the stream ends normally, so a long session
    no longer leaves one listener behind per subscription.

## 0.8.15 — 2026-12-08

### Fixed
- **Two gaps closed in the interrupt's subagent cancellation.** An interrupt landing while the turn still waits
  for the MCP servers (up to 800 ms) never reached the abort listener — the signal was already aborted when it
  was registered, and a listener added to an aborted signal does not fire, so the subagents kept running. The
  listener check now runs first, synchronously. And a cancelled subagent's report still woke an auto-turn seconds
  after the user pressed esc, resuming the work by itself: an interrupted subagent's note is now flagged and
  skipped — it neither rides the next prompt nor wakes a turn (failed runs still deliver).

## 0.8.14 — 2026-12-08

### Fixed
- **Esc stops the background subagents too.** A background subagent's run is decoupled from the turn's signal on
  purpose — a soft cut-in (ctrl+enter) keeps it working so its report still arrives — but the turn interrupt
  (esc, ctrl+c, the REPL, a remote interrupt) never cancelled it either: the agent looked stopped while the
  subagent kept spending tokens, and nothing said it was still running. The interrupt now cancels every queued or
  running background subagent, and the interrupted turn's timing note says how many were stopped.

## 0.8.13 — 2026-12-08

### Changed
- **exa ships disabled by default.** parallel-search is the web-search server; exa stays built in — new installs
  list it with `"enabled": false`, and `/mcp on exa` or `"enabled": true` in the config turns it on. One fewer
  remote connection at every session start. An existing config with exa enabled keeps it enabled; `/mcp off exa`
  turns it off there.

## 0.8.12 — 2026-12-08

### Fixed
- **OpenAI (ChatGPT/Codex) subscription sign-ins work again.** OpenAI's tokens now carry the account id inside the
  nested `https://api.openai.com/auth` object claim instead of the flat `…auth.chatgpt_account_id` one — tessera
  read only the flat form, so the account id never reached the config, and every call to the Codex backend failed
  with 401: signed in, but no model worked. The parser reads the nested claim first now, and the model client
  re-derives the id from a token saved before this change, so no re-login is needed.

## 0.8.11 — 2026-12-08

### Changed
- **The built-in system prompt is halved from the original** — 8,125 → 4,154 characters (~2.0k → ~1.0k tokens) after
  a second compression pass (0.8.10 took it to 5,074). Every rule stays: all ten working rules, the
  delegate-by-default policy, the playwright live-check offer, batching and path:line references — only the wording
  is compressed. The system prompt rides every request, so this cuts prefill every turn, most on local models
  without a prompt cache.
- **Compaction frees more context on small windows.** The verbatim tail kept after a compaction shrinks from 25%
  of the history (8k–40k tokens) to 10% (4k–16k), and the trigger rises from 90% to 92% of the hard ceiling (95%
  of the model window). On a 128k model the context after a compaction drops from ~34k to ~15k tokens — ~113k free
  to keep working — while ~9.7k tokens of buffer remain to absorb the token estimator's error.

## 0.8.10 — 2026-12-08

### Changed
- **The built-in system prompt is 38% shorter** (8,125 → 5,074 characters, ~2.0k → ~1.3k tokens) — same content in
  fewer words: all ten working rules, every principle, the delegate-by-default policy and the playwright
  live-check offer are kept, only the wording is compressed. The system prompt rides every request, so this cuts
  the prefill on every turn — most of all on models without a server-side prompt cache (local models).

## 0.8.9 — 2026-12-08

### Added
- **`/mcp on | off`** — enables and disables MCP servers. `/mcp off` turns every server off (with a name, just
  that one: `/mcp off playwright`), `/mcp on` turns them back on. Saved globally as `"enabled"` in config.json's
  `mcpServers`, so the choice survives sessions, and applied at once through the same reconnect `/mcp reload`
  uses — the server's tools disappear from the next message and reappear when it reconnects. `/mcp` lists
  turned-off servers as `○ name: off (/mcp on name)`. Only the user's command changes the switch.

## 0.8.8 — 2026-12-08

### Changed
- **`/system-prompt off` now reads no instruction files.** It used to drop the built-in rules but still send
  TESSERA.md, AGENTS.md and CLAUDE.md — on machines where those are large knowledge bases the system prompt
  stayed too big for a small local model. Off now skips reading them (and the repo map): only environment data
  (a few hundred bytes) goes in the system slot. `user` keeps its fallback to the built-in prompt while
  `~/.tessera-code/system-prompt.md` does not exist yet.

## 0.8.7 — 2026-12-08

### Added
- **Per-skill on/off switches** — `/skill off <name>` hides a skill everywhere (the prompt's skill section, the
  skill tool, /skills) until `/skill on <name>`; `/skills` marks off ones with `(off)`. Saved as
  `"skills": { "<name>": false }` in config.json, so it survives sessions. Only the user's command changes the
  switch — the agent can neither disable its own limits nor re-enable a skill the user turned off.

### Fixed
- **The repo map is built only for git repositories.** Without git the file listing falls back to a directory
  walk, and run in a home directory it crawled caches (`.bun`, `.Trash` — 10k paths) and mapped dependencies'
  `.d.ts` files, costing over two minutes of disk reads per map and bloating the system prompt. No git, no map —
  the same decision the project file list already makes.

## 0.8.6 — 2026-12-08

### Added
- **webfetch tool** — fetches a URL you already know and reads it as text: HTML becomes readable text with link
  URLs kept, JSON and plain text pass through, binaries are refused with a note. Safe by construction: link-local
  (cloud metadata) addresses are refused outright, loopback/private hosts always prompt and are never remembered,
  redirects are re-validated per hop, 5 MB body cap, 30 s timeout.
- **Background bash** — `bash` gained `run_in_background`: it returns at once with a job id (`bash_1`), and two new
  tools read and manage it — `bash_output` (output so far, offset slicing for long logs, running/exit/killed status)
  and `bash_kill`. Background jobs have no default timeout, so a long build or a dev server runs to completion
  while the session continues.
- **Repo map** (Aider-style) — the signature names (functions, classes, types…) of the source files referenced
  most by the rest of the code, grouped by file and cut at ~1.7k tokens, as a `# Repo map` block in the system
  prompt. Regex extraction per language (TS/JS, Python, Go, Java/Kotlin/C#, Rust, Ruby) — no new dependencies,
  cached for 10 minutes. `"repoMap": false` in config.json turns it off.
- **/system-prompt on | off | user** — chooses which system prompt is used. `on` is tessera's built-in persona and
  working rules (the default); `off` sends only environment data (cwd, model, git, project files); `user` sends
  `~/.tessera-code/system-prompt.md` verbatim as the whole system prompt (until that file exists the built-in one
  stands). Bare `/system-prompt` toggles; the choice is saved as `"builtinPrompt"` in config.json.

### Fixed
- **429 and transient 5xx responses are retried with backoff** instead of failing the turn: up to three attempts,
  waiting for the response's Retry-After when present, else exponential backoff (3 s → 6 s → 12 s, capped at 30 s);
  a rate limit mid-stream also restarts the attempt once. Application errors (400, 401) still surface untouched.
- **The phone client now renders images** — markdown images were shown as bracketed text; http(s) and inline data
  images display (lazy-loaded, no referrer, size-capped by CSS).

## 0.8.5 — 2026-12-08

### Fixed
- **Subagent titles now match between the two places they are shown** — the live line in the conversation and the
  bottom panel sometimes disagreed. The conversation line kept the title captured at its creation and never
  refreshed it, while the panel overwrote it on every progress event; both now take the description from each
  event, and both cut long titles the same way (32-character middle ellipsis), so one subagent always renders
  identically in both places.

## 0.8.4 — 2026-12-07

### Added
- **Playwright MCP ships with tessera** — the third built-in server next to exa and parallel-search
  (`npx @playwright/mcp@0.0.86`, tools `browser_*`: navigate, click, fill forms, screenshots), pinned so session
  starts never re-resolve the package. It appears in `config.json` on first run like the others, and
  `"enabled": false` turns it off. Its Chromium is checked at every start and downloaded **once in the
  background** when missing — through the very same package the server uses, so the browser build matches — and
  never repeated while it is installed.

### Changed
- **After a change, the agent offers a live browser check.** The working rules' VERIFY step now says to ask the
  user whether to test a finished web UI or a running server through the playwright MCP tools (instead of
  driving a browser unasked).


## 0.8.3 — 2026-12-07

### Fixed
- **MCP server processes no longer pile up.** A stdio server whose tool listing timed out used to be dropped with
  its child process still alive, and a server that ignores SIGTERM survived every close — one orphan per
  reconnect, which is how a DB MCP server grew the memory until the machine ran out. The client now records the
  child's pid at connect, waits a short grace window after closing, and SIGKILLs a server that stayed; the
  timeout path closes the client too, and a pid that cannot be read says so instead of failing silently.

- **`read` cannot pull a secret or a file outside the project without a yes.** Attachments already refused
  `.env`, key files and outside paths; the read tool was the way around them — including
  `~/.tessera-code/config.json` with the API keys. Reading such a file now asks for permission first (plan mode
  refuses), closing the injected-content path to your keys. Reading past a file's end says so instead of
  returning an empty string, and the readFiles bookkeeping stays bounded in very long sessions.

- **A failed save can no longer lose a turn's conversation.** The session file is written before the undo
  checkpoint metadata, and each save step fails independently with a visible warning instead of one failure
  aborting the rest. A rewind that fails midway still records its safety checkpoint, so the half-restored state
  has an `/undo` to go back to.

- **Bounded resources elsewhere:** a LibreOffice render that runs past its timeout or is interrupted kills the
  whole process tree (Windows' `soffice.bin` helper used to be orphaned), a shell command that will not die
  after being killed resolves with a note instead of hanging the turn, an interrupted turn's tool lines release
  their ids, the remote page's tool map is capped, and the tool-name 64-character cut disambiguates colliding
  MCP tool names instead of silently overwriting one.

- **Config mistakes are reported, not swallowed:** `contextLimit`, `maxSteps` and `notifyAfterSeconds` must be
  numbers (a string like `"auto"` used to become `NaN` and quietly disable auto-compaction), and a config file
  that is valid JSON but not an object fails with a clear message instead of running entirely on defaults.
  Queued remote messages are redacted on the paired screen, `/doctor` says Node 22+ (matching the real
  requirement), update comparisons sort pre-release versions below their release, CI also runs on macOS, the
  README documents both built-in web-search servers, and package-lock's version follows package.json again.


## 0.8.2 — 2026-12-07

### Changed
- **`/serve` sets up the relay by itself when none is configured** (instead of printing the manual
  `serve --relay …` steps): it signs in with your AI Chat account — the saved one from `/account login`, or a
  browser sign-in window when there is none — registers this computer at the account's backend
  (`POST /api/agents/register`, idempotent per daemon key, so re-running updates one row and issues a fresh
  one-time pairing code), stores the relay it returns as `remote.relay`, and starts serving through it with the
  usual QR. The seeded code is accepted by the spawned serve's first link (`serve --pairing-code`, used once,
  then fresh codes again). An expired sign-in says to run `/account login` again; the manual relay setup still
  works.

- **`serve` (and `/serve`'s spawned serve) re-registers itself at startup when an account is saved** — it calls the
  backend registration again (idempotent) and seeds its own pairing table with the fresh one-time code, so restarting
  the machine/serve or a code expiring can no longer leave the chat app holding a dead code ("pairing code invalid or
  expired"). Startup waits at most 10 s for the backend; on failure (offline, expired sign-in) it warns on one line and
  keeps serving with the manual pairing URL path unchanged.

## 0.8.1 — 2026-12-07

### Added
- **`/serve` command in the TUI.** Starts the remote-control serve in the background (detached — it keeps
  running after the TUI closes) and prints the pairing URL as a scannable QR plus the plain link. If serve is
  already running it says so instead of spawning a second one, and without `remote.relay` in config it explains
  the one-time `tessera serve --relay <url> --relay-token <token>` setup rather than starting a local-only
  instance. QR rendering reuses the existing `uqr` dependency (no new runtime deps); relay-mode URLs are
  preferred over local ones with a 300 ms settle so the relay QR is what gets scanned.

## 0.8.0 — 2026-12-07

### Added
- **`tessera serve --relay <url> --relay-token <token>`** — set up relay-mode remote control with a single command.
  The values are validated (both options required, token ≥ 32 chars, https for any non-local host) and persisted to
  `config.json` under `remote.relay` (atomic 0o600 write, same pattern as `tessera auth`), so every later
  `tessera serve` starts in relay mode without touching the config by hand. The serve banner now states the relay
  mode explicitly. `docs/agent-remote-control.md` on the chat app side walks through the pairing flow.

## 0.7.46 — 2026-12-01

### Added
- **Audio and video files can be attached now, not just images.** Drag a `.wav`/`.mp3` or `.mp4`/`.webm`/`.mov`
  into the terminal (or mention it with `@recording.mp3`) and it reaches the model as a media part — images, audio
  and video each gated by the model's own capability (`modalities` on models.dev; for a custom endpoint set
  `"audio": true` / `"video": true` in its `models` entry, alongside `context`/`output`/`images`). The current
  `mimo-v2.6-flash` catalog entry declares image+audio+video. A kind the model cannot read is never sent silently:
  an `@`-mention says so in a note and the turn proceeds, a dragged file keeps the prompt and asks you to switch
  models (same as images did). `read` on an audio/video file points at attaching instead of returning mojibake;
  attachments honor the same secret/outside-project/hook checks as text files (50 MB limit for audio/video).


## 0.7.45 — 2026-12-01

### Added
- **A provider name you make up works now, as a custom endpoint.** A `providers` entry that is not a built-in name
  but carries a `baseURL` is used as an OpenAI-compatible endpoint as-is — key, address and `models` all from the
  same entry (`"tessera": { "apiKey": "…", "baseURL": "https://gw.example/api/llm", "models": ["…"] }` →
  `/model tessera/…`, and it shows in `/providers` and the `/model` argument menu). Custom endpoints are marked
  non-ZDR unless the entry sets `"zdr": true`. A name without a `baseURL` is still ignored, but the warning now
  says how to make it a custom endpoint.


## 0.7.44 — 2026-12-01

### Added
- **The path TAB's candidates show under the input while you cycle.** With two or more matches, one dim line
  lists them (`src/app.ts · src/application.ts`, up to 6 then `· +N`) and the one inserted right now is
  highlighted — it moves with every TAB, instead of the cycle being blind. One candidate shows nothing; the
  `/` and `@` menus keep their own listing; the strip disappears as soon as the prompt is edited or sent.


## 0.7.43 — 2026-12-01

### Changed
- **Path TAB completion now covers `~/` and absolute paths too** (`이거 ~/Docu` + TAB → `~/Documents/`): the
  directory is listed from the real filesystem (`readdir`, directories carry a `/` suffix, hidden entries only
  when the typed prefix starts with a dot, 30 max), and the `~` style is kept in what is inserted. The same rules
  as before apply otherwise — the common prefix first, then cycling, a leading `/` is still a command, and the
  `/`, `@` and `!` menus win. Attachments stay unchanged (an outside-project file is not auto-attached; the read
  tool still asks for permission). `--repl` gets the same completion.


## 0.7.42 — 2026-12-01

### Added
- **Shell-style TAB completion for paths in the input** (`src/to` → `src/tools/`, like claude-code / pi-agent):
  TAB on a path-shaped word extends it to the candidates' common prefix, then cycles through the matches on
  repeated presses — project files only (the same secret/outside-project filters as attachments), strict prefix
  matching (no fuzzy guessing), `./` kept. A leading `/` is still a command, and the `/`, `@` and `!` menus always
  win over this; absolute and `~/` paths are never completed. `--repl` gets the same completion through readline.


## 0.7.41 — 2026-12-01

### Fixed
- **A dead subscription token says so instead of 401-ing every turn in silence.** When a provider's refresh token
  was definitely refused (HTTP 401/403, invalid_grant — rotated out, revoked, expired), the old code swallowed it
  and sent every request with the expired access token, so a ChatGPT sign-in kept failing with `401
  {"detail":"Unauthorized"}` and nothing explained why. `refreshDueProviders` now reports the provider, and the
  turn opens with `OpenAI sign-in expired — run /login to sign in again on this machine`. This bites exactly when
  the same sign-in is synced to several machines: OpenAI's refresh tokens are single-use, so the machine that
  renews first leaves every other copy permanently refused — the last machine to log in or renew is the only one
  that works. The OAuth flows (OpenAI, xAI) now throw on a refused refresh instead of returning nothing.

## 0.7.40 — 2026-12-01

### Changed
- A session's first turn waits for the MCP servers for 800 ms now (was 1.5 s). Both built-ins (exa,
  parallel-search) measure ~750 ms, so the usual case is covered; a slower server just joins from the next prompt
  with the existing note. Typing a prompt right at startup starts the request up to 0.7 s sooner.

## 0.7.39 — 2026-12-01

### Fixed
- **A one-shot run no longer outlives its work by ~13 seconds.** `-p` and `--repl` finished their turn in ~2.5 s and
  then hung around until the API's keep-alive socket closed (the undici pool holds connections for 60 s; a first
  turn's still-streaming title generation made it worse) — measured 16.3 s wall for a 2.5 s job. Both paths now
  close the MCP connections and the connection pool (`app.close()`) and exit; the session is already persisted in
  `run()`'s cleanup (verified: summary and state are on disk before the exit). The TUI path already exited this
  way. One-shot runs measured 16.3 s → 4.2 s.

## 0.7.38 — 2026-12-01

### Changed
- **Documents are read as text first, the whole file in one result.** A PDF's full text arrives at once (one
  `[page n]` block per page) instead of ten rendered pages per call; a spreadsheet's every sheet comes as CSV with
  `[sheet: …]` markers (cells in full, not the printed-page picture); a Word document (docx/doc/odt/rtf/hwp) comes as
  plain text. Reading again with `pages` renders those pages as images — exactly as they look — and that, plus
  slides (pptx and friends), is the only image path left. A scanned document with no text layer is detected and comes
  as page images right away. Long text is cut at 150k characters with a pointer to page images. No new dependency:
  LibreOffice does the extraction (the PDF's pages are imported into Draw and their shapes' text gathered).

- **While a background subagent works, the main turn steps aside.** After handing out background `task` calls the
  agent finishes its turn instead of polling the `tasks` tool and holding the turn open — a step that called nothing
  but `tasks` while everything is still running ends the turn (noted in the conversation), so your next message runs
  at once as its own turn (and can spawn more parallel subagents) instead of queueing behind the wait. Each report
  arrives as its own turn on its own, and reports that land within a few seconds of each other ride one turn
  together instead of waking one each. Session switching cancels a scheduled report turn with the rest.

## 0.7.37 — 2026-11-27

### Changed
- **Auto-compaction is a single summarize-and-restart at 90% of the limit, Codex-style.** The incremental free
  prune that shaved a little off the context at 80% and repeated every few turns is gone — the history now stays
  byte-identical between compactions (the prompt cache holds), and at 90% the older part is summarized in one pass
  and the turn restarts on the small summary. A long tool loop compacts between steps the same way, the limit
  itself is the hard ceiling (95% of the model's window), and the free clear of old tool results remains only on
  the overflow safety net: when the provider answers 400, clearing them is tried before paying for a summary.
  A turn that is being interrupted is never compacted.

- **No more model fallback: every request goes to the one model you chose, and only to it.** The `glm-5.3-flash →
  qwen3.8-flash` chain is gone — an application error (an HTTP status, a provider 400) is reported as-is instead of
  being retried on another model, and once output has started the stream is never re-run. What is kept is the
  same-model transport retry: a stream that dies before its first byte (a dropped connection, a fetch-timeout hang)
  is re-requested once on the same model. A `fallback` key left in an older `config.json` is simply ignored.
  `/doctor` says so (`no fallback`), and the `fallback` warning lines are gone with the chain.

## 0.7.36 — 2026-11-27

### Changed
- Tool results (bash, read, edit, …) indent two spaces instead of the `⎿` marker, in the TUI and in `--repl`.

## 0.7.35 — 2026-11-27

### Fixed
- **The prompt cache stopped going cold turn after turn in long sessions.** The free prune that clears older tool
  results used to rewrite the history's front every turn past 80% of the limit — and a prompt cache is keyed on the
  prefix, so every turn re-read the whole context at full input price (`cached 0%`). The clear is batched now: it
  waits until what it would drop is worth at least 20k tokens (the twelve most recent results always stay intact),
  or until the context reaches the limit itself, where any saving still beats the summarizer. A history that has
  nothing new to clear is left byte-identical — which also stops the `older tool results cleared` notice from
  repeating every turn, and keeps rewind checkpoints aligned (the prune never removes messages, only content).

### Changed
- `/think show` and `/think hide` are saved as the default now (they used to reset on restart), and `/think off`
  works — and saves — on models without a reasoning mode (turning it on is still refused there).

### Fixed (second)
- `/account pull` applies the pulled `providers`/`mcpServers` to the running session at once: the provider registry
  and the cached model clients are refreshed, so pulled keys and oauth tokens work without a restart (the pulled
  `apiKey` already did; `/login` always did it this way).

## 0.7.34 — 2026-11-27

### Changed
- **The encrypted `secrets` payload now holds every secret in `config.json`**, not just providers and mcp: the
  OpenCode Go `apiKey` and the **account's own session tokens** ride along too — so a pulled machine is signed in
  and usable without retyping anything. `hooks` stays the single exception (machine-specific commands). A pull
  reports exactly what it applied (`Changed: model, apiKey, providers, mcpServers, account`), and everything in the
  blob remains AES-256-GCM ciphertext on the server; the passphrase never leaves the machine.

## 0.7.33 — 2026-11-27

### Added
- **`/account push` and `/account pull` now carry the secrets too — encrypted.** `providers` (API keys and
  subscription tokens) and `mcpServers` (headers, env tokens) travel in a `secrets` field as **AES-256-GCM**
  ciphertext; the key is derived from a sync passphrase with scrypt (a fresh salt every push) and the passphrase
  never leaves the machine — the server stores only what it cannot read. The transport was already TLS; this closes
  the storage side. The passphrase is typed into the same masked box as `/auth` (8+ characters, memory only, never
  written to disk or config), a wrong passphrase or a tampered blob fails the GCM tag check and applies nothing,
  and a pull merges per provider/server id so machines keep what only they have. `hooks` (machine commands) and the
  account's own tokens still never leave the machine, and a plaintext `providers` payload from the server is still
  refused. The KeyPrompt hint reads "type or paste it" now, fitting a passphrase as well as a key.

## 0.7.32 — 2026-11-27

### Fixed
- One criterion decides what a paste is: **only a paste transformPaste rewrote** — the collapsed long-paste
  placeholder or dropped image paths, both carrying a marker — becomes a run (colored, one backspace whole).
  A short paste goes in exactly as typed — plain text, a character at a time — and newline/tab normalization on
  the way in (CRLF line endings, tabs) no longer makes it look like a long one: it used to be recorded as a run,
  so a short paste with Windows line endings was removed whole.

## 0.7.31 — 2026-11-27

### Fixed
- **Pasted content never showed its color** (the fix that landed in 0.7.30 never reached the screen): the input
  always receives a `mask` function — the identity on every line but a secret one — and the renderer skipped the
  colors whenever a mask was present at all. It now compares the masked text with the original and hides colors
  only when the line really was rewritten. While at it: a **short paste is plain text again**, exactly like typing
  (no color, deleted a character at a time); only a collapsed long paste (`[Pasted text …]`, yellow) and an image
  (`[Image #1]`, magenta) are marked, and one backspace still removes either whole.

### Changed
- The default `contextLimit` is **350k** tokens (was 500k): requests read half the context on average, so the
  first token arrives sooner — the trade is that history is summarized earlier.
- The free pass that clears old tool results (no model call) now starts at **80% of the limit** instead of only at
  it: the history hovers under the cap instead of being cut at it, and the summary still happens only at the limit
  when the free pass was not enough.
- While the model is being asked for a step, the busy line says what it is reading:
  `Thinking · reading 298k… 12s (esc interrupt · ctrl+enter cut in)`.

## 0.7.30 — 2026-11-27

### Added
- **`/update [version]`** — installs the latest release, or the named one (`v` prefix ok; a downgrade only when
  asked, `Already on …` when it is the current one) — but only while no task is running. After a **successful**
  install the TUI closes the session and reopens it in the new version, resuming the same session: the terminal is
  restored first, then a fresh process takes over with `-r <sessionId>`. A failed install, a source checkout or an
  up-to-date version just reports and stays put.
- **`/account`** — sign in with your AI Chat account (Google, loopback `http://127.0.0.1:38471/callback`, strict
  state check; the backend holds the client secret). `push`/`pull` move a **whitelist of 16 non-secret settings**
  between machines — providers (keys), mcp, hooks and the tokens never leave the machine, `pull` copies
  `config.json` aside first, and the session renews ten minutes before expiry like provider tokens. Without
  signing in, everything works exactly as before. (Backend side: `user_settings` table + `GET/PUT /api/settings`
  in the ai-chat project.)
- The input box colors what you paste, codex style: **pasted text in green**, **image markers (`[Image #1]`) in
  cyan** — and one backspace at the end of a pasted run or marker removes it whole (typing inside a paste turns
  it into ordinary text).

## 0.7.29 — 2026-11-20 — 2026-11-20

### Changed
- The `task`, `tasks` and `tail` tool calls no longer draw a line in the conversation: subagent plumbing stays out
  of the chat and the bottom panel shows its progress, as before. The report-arrival note, the auto-continue note
  and the status line are unchanged.

## 0.7.28 — 2026-11-20

### Fixed
- ChatGPT (Codex) sign-in stored no `accountId` when the token response carried it in neither the body nor the
  id_token, so every call went out without `chatgpt-account-id` and came back `401 {"detail":"Unauthorized"}`. The
  account id is now read from the body, the id_token claim and the access-token claim; a sign-in that still has
  none says so instead of failing later. An automatic renewal also keeps fields the refresh response omits (it
  returns no account id — it used to wipe the stored one).
- The model list fetched after a ChatGPT sign-in no longer offers internal slugs (`codex-*`, visibility `hide`).

## 0.7.27 — 2026-11-20

### Fixed
- Pickers drew a number only for the first nine rows (the digits double as shortcuts) and blanked the rest, so
  row 10 onward lost its number — every row shows one now.
- `/auth` no longer stuffs `/auth <provider> ` into the main input: picking a provider opens its own masked box
  (dots only, enter sends, esc cancels) and continues into the save and that provider's model picker. The OpenCode
  Go key path uses the same box; `--repl` prints a hint instead (it has no hidden input).

## 0.7.26 — 2026-11-20

### Added
- **Subscription sign-in: `/login`.** Pick a provider, the browser does the rest (loopback PKCE), and the tokens
  live in `config.json` — renewed automatically ten minutes before they expire. Four providers: **Anthropic**
  (Claude Pro/Max; Bearer + the oauth beta header), **OpenRouter** (issues a permanent personal key),
  **xAI** (Grok; the registered port 56121, the token drives the Grok CLI proxy), **OpenAI** (ChatGPT/Codex; the
  registered port 1455, the token drives chatgpt.com/backend-api/codex — after sign-in the plan's own model slugs
  are fetched and offered in the model picker). `/logout <provider>` forgets the credentials; both drop the cached
  model clients at once. The system prompt names the model's provider instead of always saying "via OpenCode Go".
- A background subagent's report now wakes the agent on its own when no turn is running (claude-code style): it
  continues the task with the report folded in, instead of waiting for you to ask.

### Changed
- Non-ZDR OpenCode Go models are allowed again — the picker, the fallback chain and `/model` all take them; the
  "not zero-data-retention" warning stays in the UI.

### Fixed
- A turn that hit the provider's context limit (HTTP 400 "too long") died; it now summarizes the history and
  continues instead. The summarizer's own request is capped to the head and tail of the conversation, so
  compaction can no longer overflow the window it is trying to free. A connection that dropped mid-answer no
  longer ends the turn silently.

## 0.7.25 — 2026-11-20

### Fixed
- In the full-screen view a completed tool line could stay a bare `● bash(...) (click to expand)`: the transcript
  cache keyed a tool by id+rev, and both its first painting (running, rev 0) and its completed state resolved to
  rev 0, so the finished output hit the pre-result cache and never appeared. The key now marks whether an output
  exists, so the result always fills the line (older lines that a click or a renderer flip had already repainted
  looked fine — only recent ones were affected).

## 0.7.24 — 2026-11-20

### Added
- **Session retention.** The new `sessionRetentionDays` in `config.json` deletes sessions untouched for that many
  days; `0` (the default) keeps everything forever, so nothing changes until you set it. Applied at startup and
  when `/sessions` is listed — never the current or resumed session, never blocking startup.
- `/sessions` numbers its rows (the current one marked) and `/sessions remove <n>` deletes one.
- The turn summary shows the prompt-cache share of the input (`5.7M in (5.7M cached · 100%)`): a turn that went
  cold shows up in the line instead of being felt as unexplained slowness.
- `/doctor` reports the compaction-quality log (count, average and max reads after each compaction) and how many
  memos the current session holds.

## 0.7.23 — 2026-11-20

### Added
- **Session memory.** `/memo <text>` saves a note to the current session (persisted with the session file, kept
  across history resets, restored on resume), `/memo` lists, `/memo remove <n>` deletes — and saved notes ride
  every prompt of the session. The agent itself can save: when you ask it to remember something ("remember this",
  "메모리에 저장해줘"), it calls the new memo tool, and the note comes back with every later prompt.
- The test suite now runs on GitHub Actions on every push, on Linux and Windows — and it is green on both.

### Fixed
- Windows CI: the runner's 8.3 short cwd refused every @-attachment as outside the project (the symlink-escape
  check compared two path spellings); dragged-path unescaping ate Windows backslashes; skill file lists use
  forward slashes; the update tests no longer spawn a real npm install on the tarball path.

## 0.7.22 — 2026-11-20

### Added
- `/stats` summarizes the compaction-quality log (how many reads followed each compaction, distribution, average,
  the five most recent); `/resume <query>` falls back to a case-insensitive title search when the id prefix does
  not match — one hit resumes, several open a picker.
- A friendlier empty state: one static hint line under the banner on a brand-new session, and an inviting input
  placeholder. No timers: the IME protection is untouched.

### Changed
- Thinking is brief and iterative now: the system prompt asks for short thinking before each action, verified by
  tools, instead of one long deliberation. And in auto mode the agent re-judges the level between steps — an edit
  or a failed tool call raises it to low, a long loop or huge tool output to medium, capped at the configured
  level, escalation only. The conversation shows the switch.

### Fixed
- A model stream that died mid-turn (network drop) failed the turn; transport-level errors now retry the attempt
  once, announced in the conversation. An HTTP error with a body still reports at once.
- The four Windows CI test failures: the runner's 8.3 short cwd made every @-attachment be refused as outside the
  project (symlink-escape check compared two path spellings); dragged-path unescaping ate Windows backslashes;
  skill file lists now use forward slashes; the update tarball path is injectable and the fixtures carry it.

## 0.7.21 — 2026-11-20

### Fixed
- A turn that hit the step limit mid-task no longer ends silently (it read like the agent just stopping): it
  auto-continues up to twice with a fresh 50-step budget and a "continue where it left off" note, announcing each
  continuation in the conversation. When the cap is spent, the summary line says why the turn stopped
  ("step limit (50) reached after 3 × 50 steps — send any prompt to continue"), as does an answer cut at the
  32k output cap ("output limit reached").

## 0.7.20 — 2026-11-20

### Added
- **parallel-search** (`https://search.parallel.ai/mcp`) ships as a second built-in search MCP server next to exa;
  the system prompt says to retry a search there when exa fails, times out or is not connected. A user's own
  config entry wins, `"enabled": false` turns it off.
- **Windows finishing touches**: `/doctor` says which interpreter the bash tool resolved (Git Bash path, or the
  `cmd.exe` fallback with a pointer to Git for Windows); config.json is restricted to its owner with icacls where
  chmod is ignored; the README gains a Windows section (npm install from the release tarball, winget LibreOffice
  and ripgrep, Windows Terminal recommended).
- Compaction quality is logged: a turn that compacted reports how many `read` calls followed, appended to
  `~/.tessera-code/compaction-log.jsonl` — data for tuning the verbatim-tail budget.

### Fixed
- The VS Code copy-on-select check no longer fails on Linux (it looked in the macOS settings folder) — this broke
  the 0.7.18 release build.

## 0.7.19 — 2026-11-20

### Changed
- With subagents on, delegating is the default, not the fallback: the orchestrator is told to hand out anything
  past one or two tool calls in its first response — research, search, every multi-step job — and to send several
  independent jobs together. Working a multi-step job alone is named as the failure mode.

### Added
- Markdown emphasis colors in the answers, Codex-like: headings in the app's cyan, links bright blue and
  underlined, dim rules. Light backgrounds (`COLORFGBG`, best effort) get darker shades of the same hues so the
  colors do not wash out on white.

## 0.7.18 — 2026-11-20

### Added
- The shorter alias `tessera` runs the tool too (both commands are installed; `tessera-code` keeps working).
- **Windows support.** The bash tool and hooks resolve their interpreter once per process: `/bin/bash` on
  macOS/Linux as before; on Windows Git Bash keeps bash semantics (System32's WSL launcher excluded), falling back
  to `cmd.exe`. Process kills use `taskkill /T /F` there, and a spawn failure reports as a result instead of
  crashing. The system prompt names the actual shell, so the model uses Windows syntax when that is what runs.

### Changed
- Windows: `tessera-code update` installs the SHA-verified release tarball through npm (install.sh is bash-only);
  ctrl+g runs the editor through cmd (notepad as the default); /doctor uses `where`, recognizes `clip` and Windows
  Terminal; clipboard image paste reads via PowerShell `Get-Clipboard`; large images shrink through System.Drawing;
  dragged `C:\...` paths attach; `clip.exe` receives UTF-16LE so `/copy` keeps non-ASCII; the grep fallback names
  `winget install BurntSushi.ripgrep.MSVC`; `tildePath`, the tab title, web session labels and @-file grouping
  handle both separators; remote roots warn about drive roots; `powershell`, `reg`, `schtasks`, `setx`, `rundll32`,
  `msiexec` are ungeneralizable permission rules; the LibreOffice hint names winget. MCP stdio servers needed no
  change (their transport spawns through cross-spawn).

## 0.7.17 — 2026-11-20

### Changed
- `/model`, `/mode` and `/think` with enter open the selectbox now (like `/resume`), instead of just printing — pick
  from the same candidates tab completion shows. `/resume` and `/agents` keep their own pickers.

### Added
- ctrl+s in a picker applies the choice and also saves it as the default for new sessions: `/model` saves the model,
  `/think` saves the thinking mode (`thinking`, `thinkingAuto`, `thinkingLevel`) in `~/.tessera-code/config.json`.
  Enter stays session-only. The picker shows the hint: "enter apply · ctrl+s also save as the default · esc cancel".

## 0.7.16 — 2026-11-20

### Changed
- Compaction is claude-code style now: the last ~25% of the history stays verbatim (it always starts at a user
  message, so a tool call is never cut from its result) and only the older part is summarized. Before any summary,
  a free LLM-less pass clears the tool results of older turns (the most recent three stay intact) — often enough
  that no summary is needed. After a compaction, the current heads of recently edited files (up to 5) are
  re-injected, so the model does not spend round trips re-reading what it just wrote.

### Added
- The update check now runs hourly while a session is open (one HEAD request per hour, no API rate limit), not only
  at startup. The info line appears once per version; the bottom bar keeps showing the notice.

## 0.7.15 — 2026-11-20

### Added
- A running tool call is drawn into the conversation as soon as it starts (claude-code style): the dot blinks while
  it executes, and the result fills the same line in place when it arrives — so you can see what the agent is doing
  without waiting for the tool to finish. A turn that ends without the results fixes those lines as (interrupted).

## 0.7.14 — 2026-11-20

### Added
- Inspect a running subagent: `ctrl+b` opens its live tail (recent reasoning, answers and tool calls), `↑↓` switches,
  `esc` closes.
- The session title shows in the terminal tab: the folder until the first turn generates the title, then the title
  (`/rename`, `/resume`, `/fork` and `/new` update it).
- Subagents follow the parent's thinking mode in `/think auto` too: they pick their own level per task under the same
  cap (they used to always think at the cap).
- The `tasks` tool collects the finished reports right away, so the agent can use them in the same turn; uncollected
  ones still arrive with the next prompt, announced by a note.

## 0.7.13 — 2026-11-20

### Fixed
- Korean (and other IME) typing broke mid-composition. The gauges are refreshed only at turn boundaries — the
  once-a-minute idle timer is gone, unchanged values cause no re-render, and subagent progress is coalesced in a
  400ms debounce instead of one redraw per tool call. The idle input is never redrawn by itself any more; the
  trade-off is that the gauges update at the next response, not while idle.

## 0.7.12 — 2026-11-20

### Fixed
- A finished subagent's line in the panel lingered until the turn ended. It now leaves after 5s (report ready) or
  30s (failed or interrupted, so the cause stays readable). The report itself still arrives with the next prompt.

## 0.7.11 — 2026-11-20

### Added
- The 5h/week/month gauges end with the time left until each window resets, e.g. `5h ▕█░░░░░░░░░▏ 5% (2h 15m)`. On Go
  models the server's reset time is used; the local estimate falls back to 5 hours after the window's first spend and
  next Monday 00:00 UTC (the billing period is unknown, so the month gauge shows no reset there).

## 0.7.10 — 2026-11-20

### Added
- The task tool starts a subagent in the background and returns at once, so the main agent keeps working while it
  runs. Reports arrive with the next prompt (a completion notification); the new `tasks` tool lists progress, and
  `wait: true` blocks for the result instead. Background subagents survive `esc` and are stopped when the session is
  replaced (`/clear`, `/resume`, `/fork`).
- Subagent reports are treated as claims: the orchestrator spot-checks the load-bearing parts before passing them on.

### Changed
- The subagent panel stays after the turn ends, so background work remains visible.

## 0.7.9 — 2026-11-20

### Added
- `ctrl+enter` while the agent works: cut in immediately. The running step is cancelled and what you typed goes out
  at once — the turn continues (a running command is killed; steps still count against the turn's step budget).
  `esc` still ends the whole turn.

### Changed
- Subagents and multi-agent now cast the agent as the orchestrator, in the system prompt (right after the working
  rules) and in the `task` tool: past one or two tool calls, work is handed to a subagent by default. Single-agent
  sessions are unchanged.
- The context gauge is restored from the session's last real request size on resume, and the estimator weights
  Hangul/Han/kana per character (Korean histories were under-counted) and drops JSON overhead, so auto-compaction
  triggers accurately on Korean-heavy sessions.

## 0.7.8 — 2026-11-20

### Changed
- The footer is three lines: the path with the context gauge at its right end, the model line, and the Go spend
  gauges (5h/week/month) on their own last line, right-aligned. This also fixes the missing gap between the context
  and 5-hour gauges, and narrow terminals no longer fold the footer.

## 0.7.7 — 2026-11-20

### Changed
- The footer is three lines: path, model, and the usage gauges on their own last line (context, then the Go spend
  windows 5h/week/month). This also fixes the missing gap between the context and 5-hour gauges, and narrow terminals
  no longer fold the footer.

## 0.7.6 — 2026-11-20

### Added
- The bottom bar shows week and month gauges next to the 5-hour one, and every turn (plus once a minute while idle)
  re-checks them. On Go models the gauges show the server's own usage percentages (`/zen/go/v1/usage`), with this
  machine's estimate filling in elsewhere; `/cost` labels the two sources apart.
- A finished turn's timing line (`⏱ … · … · 2026.11.20 5:55 PM`) is stored with the session and shown again when the
  session is resumed, in the TUI and over remote control.
- Subagents and multi-agent: the agent is told to hand multi-step work to a subagent by default. Single-agent sessions
  are unchanged.

### Fixed
- The remote turn summary shows the date and time too.

## 0.7.5 — 2026-11-20

### Added
- The turn summary line at the end of a turn now ends with the local date and time it finished, e.g.
  `⏱ 24m 16s (…) · 5.7M in (5.7M cached) · 9.7k out · $0.0212 · 2026.11.20 12:20 PM`, in the TUI, the REPL,
  print mode and the remote turn-finish summary.

## 0.7.4 — 2026-11-20

### Fixed
- `/think low` (or `medium`/`high`) in auto mode only lowered the auto cap. A level alone now means "always this
  level" and turns auto off; `/think auto low|medium|high` sets the most auto may think.

## 0.7.3 — 2026-11-20

### Changed
- Expanding a tool call (click or `ctrl+o`) now shows its whole command too, with its line breaks (heredocs, long
  `&&` chains), not only its full output. A command that was cut can be expanded even when its output is short.

## 0.7.2 — 2026-11-20

### Fixed
- Answers (mostly with thinking off) no longer start with `[assistant turn failed before producing content]` or a
  similar note. A failed or interrupted turn is remembered as a note from the user instead of the model's own text,
  steps without visible output are left out of the history, and a note the model still writes is removed. Existing
  sessions are cleaned when they are continued.

## 0.7.1 — 2026-11-20

### Changed
- Thinking auto picks a level per prompt instead of just on/off, and `thinkingLevel` is the most it may use:
  `/think auto low|medium|high` sets that cap. Questions and confirmations get no
  thinking, small changes `low`, debugging, building and reviewing `medium`, design, performance, security,
  refactoring and root causes `high`. The status line shows the cap (`auto ≤high`) and each turn's level.

## 0.7.0 — 2026-11-20

### Added
- Remote control (preview): `tessera-code serve` runs sessions headless and serves a web app to drive them from a
  phone (send prompts, interrupt, answer permission prompts, start sessions in allowed folders). With
  `"remote": {"relay": …}` it connects out to your own `tessera-code relay` (e.g. on a VPS) and pairs a phone by QR
  code; everything between phone and computer is end-to-end encrypted, the relay only forwards ciphertext. See
  `docs/remote-control.md`.
- Thinking auto: `/think auto` (or `ctrl+t`, which now cycles on → auto → off, or `"thinkingAuto": true`) skips
  thinking for short plain prompts (questions, confirmations) and keeps it for debugging, building, reviewing, long
  prompts, code or images. The status line shows each turn's choice (`auto: medium` / `auto: fast`).

## 0.6.3 — 2026-11-19

### Fixed
- Text between two single tildes in an answer (Korean ranges such as `1~3줄 … 5~6개`) no longer shows struck through
  with the tildes missing; only `~~text~~` is strikethrough.

## 0.6.2 — 2026-11-18

### Changed
- Faster turns: the system prompt asks the model for fewer tool round trips (lookups and edits batched in one
  response, nothing re-read that is already known, checks run once at the end) and for no narration between tool
  calls. Takes effect in new sessions.

## 0.6.1 — 2026-11-18

### Changed
- Diffs of `edit` sit on a shaded panel across the full width, with stronger added/removed backgrounds, so the
  changed code stands out from the conversation.
- A message cancelled (`esc`) before the model answered anything leaves no trace: it is removed from the conversation
  (on screen and in the model's history) and put back in the input to edit or send again. Once any answer arrived,
  the interrupted turn stays as before.

## 0.6.0 — 2026-11-18

### Added
- Full-screen TUI (default): click a folded tool output, diff or thinking line to expand just that item (click again to
  fold; `ctrl+o` still expands everything), scroll with the wheel or `PgUp`/`PgDn`, and drag over the conversation to
  select and copy it. `"fullscreen": false` in the config keeps the previous view in the terminal's scrollback.
- The release notes shown after an update open expanded.

### Fixed
- Release notes no longer break mid-sentence where the CHANGELOG source wraps a line.

## 0.5.3 — 2026-11-18

### Added
- A provider name tessera does not know under `"providers"` (e.g. `lm-studio` for `lmstudio`) is no longer ignored
  silently: a startup warning names it and the provider probably meant.

### Fixed
- A model listed under `"models"` without `"output"` may use at most a quarter of its window for an answer, so a
  small local window (16k, 32k) keeps room for the input; servers like vLLM rejected the old 32k default there.

## 0.5.2 — 2026-11-18

### Added
- `"models"` under a provider in `~/.tessera-code/config.json` lists models models.dev does not know (fine-tunes,
  models on a self-hosted server), as ids or with `name`, `context`, `output`, `reasoning`, `images`; set values also
  override models.dev's for a listed model.
- The summary after each answer shows the writing speed (`tok/s`, the model's writing time only).

### Changed
- The answer's summary includes subagents' tokens and cost, and an interrupted or failed answer also shows its time
  and usage so far.

## 0.5.1 — 2026-10-21

### Added
- While the agent works, ↑ on an empty input takes back the newest waiting message (queued command or steering
  message) to edit it, or cancel it with ctrl+c.

### Fixed
- Long pastes no longer fill the screen with copies of the input box: they show as `[Pasted text #n +L lines]` and
  are sent in full; a long prompt scrolls inside the box (at most a third of the screen).
- GLM-5.3 (thinking-only) no longer fails compaction, titles or thinking-off turns: it gets the lowest reasoning
  level instead of "none", and other such models are recognized from the same error.

## 0.5.0 — 2026-10-21

### Added
- **Other model providers**: OpenAI, Anthropic (Claude), OpenRouter, Command Code, Google Gemini, xAI, DeepSeek,
  Mistral, Cohere, Groq, Cerebras, Together, Fireworks, DeepInfra, Perplexity, Moonshot, Z.ai, Alibaba, NVIDIA,
  Hugging Face, Baseten, OpenCode Zen, and local Ollama / LM Studio. `/auth <provider> <key>`, then
  `/model <provider>/<model>`; `/providers` and `/models` show what is available. OpenCode Go stays ZDR-only; other
  providers' models are marked non-ZDR with a warning unless declared `"zdr": true` (or local).
- `/mcp reload` re-reads MCP servers from the config and reconnects without restarting the conversation.

## 0.4.3 — 2026-10-21

### Fixed
- Local MCP servers in opencode's form (`"command": ["npx", "-y", "pkg"]`, `"environment"`) now start; before, only
  `"command": "npx", "args": [...]` worked, so such servers (e.g. an MSSQL MCP server) never connected.

## 0.4.2 — 2026-10-16

### Fixed
- Multi-agent: each running subagent now has its own line under the spinner (type, task, current step, time), and
  ones waiting for a free slot say so. Before, one line showed whichever subagent moved last. `-p` prints the steps
  on stderr.

## 0.4.1 — 2026-10-16

### Fixed
- The new-version notice could lag a release by up to a day (the check was cached for 24 h). It now checks at every
  start, in the background, so a new release shows up at the next start.

## 0.4.0 — 2026-10-16

### Added
- **Skills**: folders with a `SKILL.md` (the Claude Code format; `~/.claude/skills` is read too). The agent loads a
  skill when a task fits, `/<name> [task]` runs one directly, `/skills` lists them and `/skill install|new|remove`
  manages them. A project's own skills are used only once the project is trusted.
- **Subagents and multi-agent**, off by default: `/agents subagents` lets the agent delegate self-contained tasks to
  subagents (`explore` read-only or `general`), `/agents multi` runs up to 4 in parallel, `/agents single` turns it
  off. Saved as `"subagents"` / `"multiAgent"` in `config.json`; the bottom bar shows the mode.

### Removed
- The dimmed suggestion from earlier prompts while typing (↑/↓ and ctrl+r still recall them).

## 0.3.4 — 2026-10-16

### Added
- `/prompt` adds your own instructions: `/prompt global <text>` for every project (`~/.tessera-code/TESSERA.md`),
  `/prompt project <text>` for this project (`.tessera/TESSERA.md`); `/prompt` lists them, `/prompt remove g1`
  deletes one. They apply from the next message.
- A notice when a newer release is out (`↑ x.y.z is available`, also in the bottom bar), checked at most once a day;
  `"updateCheck": false` turns it off.

### Changed
- The default working rules are built into the system prompt instead of being copied to
  `~/.tessera-code/TESSERA.md`; an unedited copy from an earlier version is removed, an edited one is kept.
- In `-p` mode, a command that needs a choice says so instead of doing nothing.

## 0.3.3 — 2026-10-16

### Changed
- Shorter answers: the agent leads with the answer and skips headings, tables, repeated summaries and extra code
  variants unless asked (about 30% fewer characters and half the lines on typical questions).
- A slow or unreachable MCP server no longer delays the first answer: a prompt waits at most 1.5 s, each server's
  tools are usable as soon as it connects, and one still connecting joins from the next prompt.
- The default instructions gain a final-inspection rule (requirements, edge cases, regressions checked before
  reporting). Existing `~/.tessera-code/TESSERA.md` files are not changed.

## 0.3.2 — 2026-10-15

### Added
- The agent looks at files as they are: `read` shows images (png, jpg, gif, webp) to the model, and renders
  documents page by page as images — slides (pptx, ppt, key, odp), PDFs, Word (docx, doc, odt, rtf) and Excel
  (xlsx, xls, ods) — so pictures, text drawn over pictures, charts and layout are seen instead of guessed from the
  file's XML. Up to 10 pages per read (`pages: "11-20"` for more). Rendering uses LibreOffice when installed
  (`brew install --cask libreoffice`); without it the agent says it is needed.

### Fixed
- The test suite no longer fails intermittently: each test file has its own temporary home folder.

## 0.3.1 — 2026-10-15

### Added
- `tessera-code update` installs the latest release; `tessera-code update --check` only says whether one is available.
  It runs the new release's `install.sh` after checking it against that release's `SHA256SUMS`, so updates take the
  same verified path as the first install. A source checkout (`npm link`) is told to update with git instead.
  Coming from 0.3.0, run the curl installer once more; from then on `tessera-code update` does it.

## 0.3.0 — 2026-10-14

### Added
- `/auth <key>` registers the OpenCode Go API key: it is verified against OpenCode Go (a rejected key is not saved),
  stored as `"apiKey"` in `~/.tessera-code/config.json` (mode 600) and used at once. While typed it is drawn as dots,
  the transcript shows `sk-…abcd`, and it is never kept in the prompt history. `/auth` alone shows the key in use;
  `tessera-code auth <key>` does the same from the shell.
- The exa web search MCP server (`https://mcp.exa.ai/mcp`) comes with every install, in `config.json`; turn it off
  with `"enabled": false`. MCP entries may use opencode's form (`"type"`, `"enabled"`).
- `/command` documents the bottom bar; the ctx gauge shows the limit, e.g. `38% (500k)`.
- One-line install from GitHub Releases: `curl -fsSL https://raw.githubusercontent.com/BOMONEI/tessera-code-cli/main/install.sh | bash`
  (checks Node 22+, verifies the SHA-256, installs with npm; run again to update).

### Changed
- **The API key now comes only from `config.json`** (or `OPENCODE_API_KEY` for one run). An opencode CLI login is no
  longer picked up: run `/auth <key>` once after updating. A key saved by an earlier `tessera-code auth` is moved
  into `config.json` automatically. Without a key the app starts and points to `/auth`.
- New installs start in `default` permission mode (ask before edits, commands and MCP calls) instead of `bypass`.
- Changing the mode with `shift+tab` or `/mode` saves it to `config.json`, so it applies to every project from then
  on. `--permission-mode` still applies to one run only.
- The default context limit is 500k tokens (was 300k).
- The packaged default instructions (`defaults/TESSERA.md`, copied to `~/.tessera-code/TESSERA.md` on first run) are
  general-purpose now: reply in the user's language, verify, no unsolicited commits, ask when unclear. An existing
  `~/.tessera-code/TESSERA.md` is never replaced.

## 0.2.5 — 2026-10-14

### Changed
- Bottom bar, first line: context and Go 5-hour spend are bar gauges (`ctx ▕███░░░░░░░▏ 38%  5h ▕█░░░░░░░░░▏ 1%`;
  green, yellow from 60%, red from 85%). The session's own cost is no longer shown there (`/cost` has it).
- Bottom bar, second line: just `model · thinking level · mode · mcp n/m`. The key hints that were there moved to
  the new `/command`.
- A turn that outgrows `contextLimit` is no longer compacted mid-task: it finishes, then the history is compacted
  right away (with progress), so the next prompt does not wait for it. Mid-turn compaction remains only near the
  model's real window (90%).

### Added
- `/command`: keyboard shortcuts and what each part of the bottom bar means.

## 0.2.4 — 2026-10-14

### Added
- `dangerous` permission mode: runs everything without asking, including destructive commands (`rm -rf`, `sudo`,
  `git push --force`, …) and edits outside the project or in `.git`/`.tessera`/`~/.tessera-code`. Choose it with
  `/mode dangerous`, `--permission-mode dangerous` or `"permissionMode": "dangerous"`; `shift+tab` never cycles into
  it. The bottom bar shows `⚠ dangerous` in bright red. `bypass` is unchanged.
- Line numbers in diffs (edit approvals, the transcript and `--repl`): removed lines carry their old number, added
  and unchanged lines their new one.
- The bottom bar shows MCP servers as `mcp connected/configured` (yellow while starting, red when one failed);
  `/mcp` lists the details.

### Changed
- The startup card and the conversation no longer list MCP servers.

### Fixed
- `bypass` asked for read-only `find … -exec cat {} +`: `find -exec` is now judged by the command it runs
  (`-exec rm -rf`, `-exec sh -c '…'` and `-delete` still ask).
- The spinner vanished once the answer started streaming, so a turn that went on to run tools looked finished. It
  now stays until the turn ends: `Writing`, `Preparing <tool>` while a tool call is written, `Thinking` between
  steps, `Working` for slash commands.

## 0.2.3 — 2026-10-14

### Fixed
- Stale copies of the input box (and of the startup card) piled up on screen in Ghostty-based terminals such as
  cmux when the pane width changed briefly and came back (e.g. 120 → 121 → 120 columns). Any width change now
  redraws the screen, also when the final width equals the one printed at.
- Long Korean (or other wide-character) input no longer covers the input box's right border when it wraps.
- `/model ` (and other argument menus): picking an entry with the arrows and pressing enter now runs it; enter
  without moving still runs the bare command (e.g. shows the current model).

### Added
- `ctrl+l` clears the screen and redraws the conversation, to recover from a terminal that left stale frames.

## 0.2.2 — 2026-10-14

### Added
- Release notes after an update: the first TUI run shows `✨ Updated to x.y.z (from …) · N changes`; `ctrl+o`
  expands the notes for every version since the one last seen. `/changelog [all|x.y.z]` shows them any time.
  A first install shows nothing; the last seen version is kept in `~/.tessera-code/state.json`.

## 0.2.1 — 2026-10-14

### Fixed
- Code blocks in languages the highlighter does not know (e.g. `mermaid`) flooded the TUI with
  "Could not find the language …" warnings while streaming; they now render as plain text.

## 0.2.0 — 2026-10-14

Changes since the 0.1.0 package (commit e004455).

### Changed (behavior)
- **ctrl+c**: copies the selected prompt text; otherwise clears the prompt. Only on an empty prompt does it interrupt
  the running turn or exit (it used to interrupt/exit right away).
- **Default permission mode comes from `~/.tessera-code/config.json`**. The file created on first run sets `bypass`
  (no approval prompts); set `"permissionMode": "default"` to be asked. Resuming a session restores only plan mode.
- **Thinking level is sent explicitly** (`thinkingLevel`, default `medium`) instead of the provider default, which
  started answering later on OpenCode Go (median 8.2s vs 5.2s).
- Startup card: version on its own row (version · model · cwd), fallback models no longer listed.

### Added
- First run creates `~/.tessera-code/config.json` (model, thinking, thinkingLevel, showThinking, permissionMode)
  and `~/.tessera-code/TESSERA.md` from the packaged `defaults/TESSERA.md`; existing files are never overwritten.
- `permissionMode` setting (`default` / `acceptEdits` or `edit` / `plan` / `bypass`); a project can set it only
  once trusted. `--permission-mode` accepts `edit`.
- `/think low|medium|high` and `/think show|hide`; the TUI streams thinking dimly, then folds it into one line.
- `ctrl+o` expands or folds tool output, diffs and thinking (folded by default).
- Prompt text selection with shift+arrows / shift+home/end; typing or backspace replaces it; cmd+c (kitty super+c)
  copies it.
- "✓ clipboard copied!" notice in the HUD after a copy.
- Compaction progress (estimated percentage) for `/compact` and automatic compaction.
- Response time after each turn (`⏱ total (first token …)`) and a live timer next to the spinner.
- `/doctor` reports whether the terminal copies selections (VS Code copyOnSelection, iTerm2, Ghostty, Terminal.app).
- User prompts on a gray band; diffs with full-width green/red backgrounds.

### Fixed
- `^[[?0u` printed above the startup card (and the card drawn one line off) in terminals that answer the kitty
  keyboard query immediately, such as VS Code.
- Clear messages when Node.js is older than 22 or the project has not been built.
- Review fixes from the performance pass: no double-counted spend, interruptible MCP wait, git status reported as
  unknown on failure, exact session ids preferred over prefixes, atomic index/cache writes.

### Performance
- Bundled build with lazy-loaded UI, markdown and providers (`-v` 0.41s → 0.07s, TUI ready 0.43s → 0.27s).
- Kept-alive connection pool warmed at startup; read-only tools start while the model is still streaming.
