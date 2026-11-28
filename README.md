<p align="center">
  <img src="https://img.coly.cc/obs-img/2025/10/a3a76006fd9279cc3559b6854f9335fc.png" width="600" alt="piscord">
</p>

<h1 align="center">Piscord</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/piscord"><img src="https://img.shields.io/npm/v/piscord" alt="npm version"></a>
  <img src="https://img.shields.io/npm/l/piscord" alt="license">
  <img src="https://img.shields.io/node/v/piscord" alt="node version">
  <img src="https://img.shields.io/badge/platform-linux%20%7C%20macos%20%7C%20windows-blue" alt="platform">
</p>

A lightweight Discord gateway for [pi coding agent](https://github.com/badlogic/pi-mono). SQLite-backed queue, per-channel session isolation, crash recovery, abort support. One command to set up, runs as a daemon, never drops a message.

**Current version: 1.5.3** (see [Changelog](./CHANGELOG.md) for details)

```bash
npm install -g piscord
piscord setup                 # interactive wizard -- walks you through everything
```

That's it. The setup wizard checks prerequisites, asks for your Discord bot token, lets you pick a channel policy, and optionally installs + starts a background service. Your bot is live in under a minute.

## Prerequisites

- **Node.js** ≥ 20
- **Linux, macOS, or Windows**
- **[pi](https://github.com/badlogic/pi-mono)** ≥ 0.74.0 installed and on `PATH`, with login completed (`~/.pi/agent/auth.json`)
- **Discord bot token** — [create one here](https://discord.com/developers/applications)
  - Enable **Message Content Intent** under Privileged Gateway Intents
  - Bot permissions: `Send Messages`, `Read Message History`, `View Channels`, `Attach Files`

## Features

- **Bridges to your existing `pi`** — shells out to the `pi` binary and reuses your login + model access
- **Per-channel sessions** — each Discord channel gets its own persistent conversation history
- **Per-channel working directories** — optionally override `PI_CWD` for specific channels without changing the global default
- **Channel access policy** — `open` (all channels), `open-trigger` (all channels, @mention required), or `allowlist` (manual registration only)
- **SQLite message queue** — survives crashes, auto-recovers stuck messages
- **Concurrency control** — per-channel serial processing + configurable global limit
- **DM auto-registration** — direct messages work out of the box
- **Discord slash commands** — `/pi status`, `/pi model`, `/pi thinking`, `/pi disable-thinking-tool-status`, `/pi new`, `/pi stop`
- **Abort command** — `/pi stop` terminates the running task and clears queued messages
- **Attachment relay** — Discord file uploads are downloaded and passed to `pi` via `@file`
- **Message and file sending** — `piscord send` lets pi send plain text, files, or both to any Discord channel
- **Scheduled tasks** — cron or one-time tasks that trigger pi sessions on schedule
- **Archive auto-cleanup** — archived sessions are cleaned up after a configurable retention period
- **Cross-platform** — runs on Linux, macOS, and Windows with platform-aware defaults
- **Typing indicators** — shows "bot is typing" while `pi` processes
- **Message splitting** — handles Discord's 2000-character limit automatically
- **Rich blocks as images** — tables, display math and mermaid diagrams (none of which Discord renders) are posted as high-resolution images exactly where they stand in the streamed reply; inline `$…$` math becomes Unicode
- **Places on a map you can move** — when a reply names places to go, pi lists them in a ```map block and Discord gets a map picture (numbered pins, the place in front on a card) with buttons that move it: the place before or after, zoom, pan, every place again, and a link to the live map on the web, where fingers drag and pinch it
- **Live web page** — each reply is mirrored onto a page that renders it with piweb's Markdown renderer while it streams, linked after the reply
- **Daemon management** — systemd on Linux, launchd on macOS
- **Platform-aware paths** — XDG on Linux, `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows

## 🏛️ Software Architecture

Piscord is architected as an event-driven gateway that bridges Discord's real-time WebSocket protocol to host-native agent execution environments without sandboxing, ensuring full access to GPUs, ROCm compute, local file systems, and systemd daemons.

```mermaid
graph TB
    subgraph Discord ["Discord Platform"]
        Client["Discord Client (Mobile / Desktop)"]
        GatewayAPI["Discord Gateway & WebSocket API"]
        Client <--> GatewayAPI
    end

    subgraph PiscordDaemon ["Piscord Gateway Daemon (systemd --user)"]
        ClientMgr["Discord Client Manager (src/discord/client.ts)<br/>• Slash Commands (/pi, /kv)<br/>• Fast Mention Interceptor (@pi /kv)<br/>• Channel Policies & Typing State"]
        MsgQueue["SQLite Message Queue (src/agent/queue.ts)<br/>• Per-channel Serial Queue<br/>• Concurrency Gate & Crash Recovery"]
        ExtRunner["Extension Runner (src/agent/extension-runner.ts)<br/>• Dynamic Pi Extension Discovery<br/>• Transient RPC Session Manager<br/>• Fast Text & Slash Command Formatter"]
        Scheduler["Task Scheduler (src/agent/scheduler.ts)<br/>• Cron & One-Time Triggers"]
        Relay["Message & File Relay (src/agent/relay.ts)"]

        GatewayAPI <--> ClientMgr
        ClientMgr -->|Enqueue User Message| MsgQueue
        ClientMgr -->|Direct Extension Command| ExtRunner
        Scheduler -->|Inject Scheduled Turn| MsgQueue
    end

    subgraph Storage ["Persistence Layer (SQLite & Filesystem)"]
        DB[("gateway.db (SQLite WAL)<br/>channels, message_queue, tasks")]
        SessionDirs[("Per-channel Session Storage<br/>~/.local/share/piscord-gateway/sessions/")]
        MsgQueue --- DB
    end

    subgraph PiSubsystem ["Pi Coding Agent & Inference Subsystem"]
        PiAgent["Pi Coding Agent (@earendil-works/pi-coding-agent)<br/>CLI / JSON & RPC Modes"]
        KvManager["pi-kv-cache-manager Extension<br/>(~/.pi/agent/extensions/pi-kv-cache-manager)"]
        LruEngine["LRU Quota Engine<br/>• 30 Session Snapshots<br/>• 40 GB Storage Budget"]
        LlamaServer["llama-server (AMD ROCm 7.x / GFX1151)<br/>Port 8001 | 520k Context Window"]
        SlotCache[("~/.cache/llama-slots/<br/>base_system_prompt.bin<br/>session_*.bin + *.meta.json")]

        MsgQueue -->|Spawn pi --continue| PiAgent
        ExtRunner -->|Ephemeral RPC| PiAgent
        PiAgent --> KvManager
        KvManager --> LruEngine
        KvManager -->|REST slot actions| LlamaServer
        LruEngine --> SlotCache
    end
```

---

## 🔄 Detailed Workflows

### 1. Extension Command Workflow (`/kv status` & `@pi /kv ...`)

Extension commands bypass the message queue and LLM generation loop entirely, executing against an ephemeral RPC process to give instant status updates:

```mermaid
sequenceDiagram
    autonumber
    actor User as User (Discord)
    participant Disc as Discord Gateway
    participant Bot as piscord (client.ts)
    participant Ext as Extension Runner (extension-runner.ts)
    participant Pi as Pi Agent (Ephemeral RPC)
    participant Kv as pi-kv-cache-manager
    participant Llama as llama-server (:8001)

    User->>Disc: Sends /kv status (or @pi /kv status)
    Disc->>Bot: InteractionCreate (Slash) or MessageCreate (Text)
    Bot->>Disc: Defer reply (thinking indicator)
    Bot->>Ext: runExtensionCommand(channel, "kv", ["status"])
    Ext->>Pi: Spawn ephemeral `pi --mode rpc`
    Pi->>Kv: Load extensions & register slash commands
    Ext->>Pi: RPC Request: execute_command("/kv status")
    
    Note over Kv,Llama: Query State & Disk Cache
    Kv->>Llama: GET /slots/0 (query active slot status)
    Kv->>Kv: Scan ~/.cache/llama-slots/*.meta.json (LRU count & usage)
    Kv-->>Pi: Return formatted Markdown status table
    Pi-->>Ext: Return RPC result
    Ext-->>Bot: Clean markdown table
    Bot->>Disc: Edit reply / Post message with status table
    Disc-->>User: Display status in Discord channel
```

### 2. Message Turn Processing with Golden Base KV Restore & Checkpointing

```mermaid
sequenceDiagram
    autonumber
    actor User as User (Discord)
    participant Disc as Discord Gateway
    participant Bot as piscord (queue.ts)
    participant Pi as Pi Agent (Child Process)
    participant Kv as pi-kv-cache-manager
    participant Llama as llama-server (:8001)

    User->>Disc: @pi Run unit tests and fix errors
    Disc->>Bot: MessageCreate
    Bot->>Bot: Enqueue into SQLite message_queue
    Bot->>Pi: Spawn `pi --session-dir <dir> --continue`
    
    Note over Pi,Llama: Golden Base Cache Check
    Kv->>Kv: Compute SHA-256 of ctx.getSystemPrompt()
    alt Cache Hit (base_system_prompt.meta.json matches)
        Kv->>Llama: POST /slots/0?action=restore&filename=base_system_prompt.bin
        Llama-->>Kv: 28k tokens restored into Slot 0 in ~50ms
    else Cache Miss / Skills Changed
        Kv->>Llama: Warm System Prompt & Tools
        Kv->>Llama: POST /slots/0?action=save&filename=base_system_prompt.bin
    end

    Note over Pi,Llama: Prompt Evaluation & Streaming
    Pi->>Llama: Evaluate user message (delta tokens only)
    Llama-->>Pi: Stream response tokens
    Pi-->>Bot: Stream stdout chunks
    Bot->>Disc: Update Discord message with streamed response

    Note over Pi,Kv: Checkpoint on Turn Completion
    Pi->>Kv: Hook: turn_end
    alt Context > minTokensThreshold (3,000 tokens)
        Kv->>Llama: POST /slots/0?action=save&filename=session_<id>.bin
        Llama-->>Kv: Slot snapshot saved to NVMe
        Kv->>Kv: Enforce LRU Quota (Max 30 sessions, 40GB limit)
    end
```

---

## How It Works

The gateway **does not embed or replace `pi`**. It finds and runs your installed `pi`:

1. **Binary discovery** — uses `PI_BIN` config or finds `pi` in `PATH`
2. **Auth reuse** — `pi` reads its own `~/.pi/agent/auth.json` when invoked
3. **Model catalog** — the gateway imports the pi SDK to populate slash command autocomplete
4. **Invocation** — each message is processed as `pi --session-dir <dir> --continue -p <message>`
5. **Extension Bridge** — dynamic slash commands (`/kv`) are discovered and routed through ephemeral RPC sessions

## Channel Policy

During setup you pick one of three policies. This controls how the bot interacts with server channels:

| Policy         | Behavior                                                               |
| -------------- | ---------------------------------------------------------------------- |
| `open`         | All guild channels auto-register on first message. No @mention needed. |
| `open-trigger` | All guild channels auto-register, but only respond when @mentioned.    |
| `allowlist`    | Only manually registered channels are active.                          |

- DMs always auto-register when `AUTO_REGISTER_DMS=true` (the default).
- Use `EXCLUDED_CHANNELS` to block specific channels from auto-registration in `open` / `open-trigger` mode.

If you chose `allowlist`, register channels manually:

```bash
piscord register 123456789012345678 "my-server #general" --no-trigger
piscord register 123456789012345678 "my-server #general" --cwd /srv/repos/app
```

Re-running `piscord register` with `--cwd` updates that channel's working directory override. If no override is set, the gateway uses the global `PI_CWD`.

## Slash Commands

The gateway registers a global `/pi` command on Discord:

| Subcommand                         | Description                                                         |
| ---------------------------------- | ------------------------------------------------------------------- |
| `/pi status`                       | Show model, thinking, working directory, session info, token usage  |
| `/pi model`                        | Set the channel's model (autocomplete from pi's available models)   |
| `/pi reset-model`                  | Clear the channel's model override                                  |
| `/pi thinking`                     | Set thinking level: off / minimal / low / medium / high / xhigh     |
| `/pi disable-thinking-tool-status` | Hide thinking, tool calls, and tool results for the current session |
| `/pi new`                          | Start a fresh session and show thinking/tool status again           |
| `/pi stop`                         | Abort the current task and clear queued messages                    |
| `/pi clear`                        | Delete queued messages without aborting current task                |
| `/pi cwd`                          | Set working directory override for this channel                     |
| `/pi reset-cwd`                    | Reset channel to gateway default working directory                  |
| `/pi gpt-usage`                    | Show ChatGPT/Codex subscription rate-limit usage (Taiwan time)      |
| `/pi agy-usage`                    | Show Antigravity (Gemini) quota usage                               |
| `/pi kv`                           | Manage llama.cpp KV cache snapshots (action: status/save/restore/prune/base-update/help) |

> **Note:** Configuration updates (`/pi model`, `/pi reset-model`, `/pi thinking`, `/pi cwd`, `/pi reset-cwd`) immediately retire any idle warm RPC process for the channel, ensuring subsequent prompts take effect with the new parameters.

### KV Cache & Extension Slash Commands

The gateway provides first-class support for llama.cpp KV cache management via both Discord slash commands and direct message triggers:

| Command              | Description                                                          |
| -------------------- | -------------------------------------------------------------------- |
| `/kv status`         | Show KV cache snapshot table, active session tokens, and slot status |
| `/kv save [name]`    | Save current session KV cache snapshot (optional custom name)        |
| `/kv restore [name]` | Restore session or named snapshot                                    |
| `/kv prune`          | Enforce LRU session count and storage quotas                         |
| `/kv base-update`    | Re-evaluate and cache Golden Base System Prompt                      |
| `/kv help`           | Show KV cache manager help and usage                                 |

> **Note:** In Discord text channels or DMs, sending `@pi /kv status` (or `/kv status` in DMs) is intercepted and answered immediately by the extension runner without entering the message queue or consuming LLM generation turns.

## Tools for Pi

The gateway exposes two capabilities through its CLI that **pi itself can invoke**. You don't type these commands in your terminal — you just tell pi in Discord, and it handles the rest.

For example, you can say to pi:

> _"Create a daily task at 9am UTC that generates a summary report"_
> _"Send me report.pdf with a message saying here you go"_
> _"Set a one-time reminder for the 2pm meeting today"_

pi will run the appropriate `piscord task` or `piscord send` command behind the scenes.

### Scheduled tasks

pi can schedule cron-based or one-time prompts through the gateway's scheduler. Tasks are injected into the normal message queue, so they use the channel's configured model, thinking level, and working directory.

Under the hood, pi runs commands like:

```bash
piscord task add \
  --name "daily-report" \
  --schedule "0 9 * * *" \
  --channel dc:123456789 \
  --prompt "Generate today's summary report"

piscord task add \
  --name "meeting-reminder" \
  --schedule "2026-04-05T14:00:00Z" \
  --channel dc:123456789 \
  --prompt "Remind Colin about the 2pm meeting" \
  --once
```

The `--schedule` value uses standard 5-field cron syntax (`minute hour day month weekday`). For one-time tasks, add `--once` and pass an ISO 8601 datetime.

**Task management** — also available via pi:

```bash
piscord task list              # List all tasks
piscord task disable <id>      # Pause
piscord task enable <id>       # Resume
piscord task remove <id>       # Delete
```

### Rich replies: images in place and a live web page

Discord renders neither GFM tables, LaTeX nor mermaid. With `LIVE_PAGE_PUBLIC_URL` set, the gateway runs a small page server (`LIVE_PAGE_HOST:LIVE_PAGE_PORT`) and:

1. **Mirrors the reply** onto `/r/<id>`, rendered with piweb's LobeHub Streamdown island (per-character fade, KaTeX, highlight.js, mermaid) and updated over Server-Sent Events as pi writes. The assets are served from piweb's `public/` directory (`LIVE_PAGE_ASSETS_DIR`), not vendored. Pages use 128-bit random ids, `noindex`, a strict CSP, and are kept for `LIVE_PAGE_RETENTION_DAYS`.
2. **Posts blocks as images in place** (`LIVE_RICH_IMAGES`). While a block is still being written Discord shows `⏳ 表格生成中…`; once something after it proves it ended, a warm headless Chrome tab on the server's `/snap` page renders it (~0.1–0.7 s at `LIVE_SNAPSHOT_SCALE`× pixel density; a tab whose renderer was killed, e.g. by earlyoom under memory pressure, is replaced by a fresh one instead of timing out) and the image is attached to the message holding the text before it. The text after the block opens a new message, so the image lands exactly where it stood. A block that cannot be rendered is posted as Markdown instead.
3. **Posts pictures in place** too: pi's `[[image: /path]]` outbox markers and Markdown images (`![alt](https://…)` from pages it read, or `![alt](/local/path)`) are attached where they stand instead of at the end of the reply; a run of images goes up as one gallery message (up to 10). Web images are downloaded by the gateway (http/https only, `image/*` responses within `MAX_ATTACHMENT_BYTES`, never addresses on this machine, a private network or the tailnet); one that cannot be fetched falls back to its bare link so Discord can still try a preview. `[[file:]]` / `[[video:]]` markers are still attached at the end. The web page serves the local pictures its reply names, so they show in place there as well.
4. **Posts places as a map you can move.** Pi is asked (through piweb's `pi-extensions/piweb-reply-format.ts`, beside `LIVE_PAGE_ASSETS_DIR`, with the guidance in `PIWEB_REPLY_GUIDANCE`; `src/agent/reply-format.ts`) to end a reply that names physical places with a ```map block, one `name | address` per line. The block goes up as a message of its own: the places as numbered Google Maps links, a 640×400 picture drawn by piweb's `place-map.js` (`placeMapStill`) on the `/snap` tab (places looked up with OpenStreetMap's Photon and Nominatim, map from OpenFreeMap, WebGL in software: Chrome runs with SwiftShader, not the GPU), and two rows of buttons: ◀ ▶ (the place before or after comes to the middle), － ＋ (zoom), 全部 (every place again), ← ↑ ↓ → (pan a third of the picture), and 🗺️ 互動地圖, a link to `/m/<id>`, piweb's full-screen live map (drag, pinch, swipe the cards). A press draws the next picture into the same message (~0.3–0.5 s; the first, with the lookups, ~2 s). What each map shows is kept in `place-maps/` beside the live pages, for `LIVE_PAGE_RETENTION_DAYS`, so its buttons work after a restart. With no place found, the links alone go up.
5. **Rewrites inline math** (`$(1+r)^n$` → `(1+r)ⁿ`); what cannot be expressed in Unicode stays as `code`. Code spans, fenced code and money (`$5 and $10`) are left alone.
6. **Links the page** after the reply when it contained a table, math, a diagram, or more than 2000 characters (`LIVE_PAGE_MODE=auto`), or after every reply (`always`). The link suppresses Discord's embed, which would only ever show a stale snapshot.

The page server must be reachable from the public internet for Discord users to open links — for example behind a Tailscale Funnel or reverse proxy pointing at `LIVE_PAGE_PORT`. `LIVE_PAGE_HOST` takes several comma-separated addresses (e.g. loopback plus a docker bridge a proxy container forwards from).

### Sending messages and files to Discord

pi can send plain text messages, files, or both to any Discord channel using the gateway's built-in relay.

When you ask pi to send something, it runs commands like:

```bash
piscord send --channel dc:123456789 --text "hello"
piscord send --channel dc:123456789 --file /path/to/report.pdf --text "Here's the report"
piscord send --channel dc:123456789 --file chart.png --file data.csv
```

- `--text` works on its own
- Up to 10 files per message (Discord limit)
- Respects `MAX_ATTACHMENT_BYTES` per file
- Works independently — no running gateway daemon required

## Daemon Management

The setup wizard offers to install a background service automatically. You can also manage it manually:

```bash
piscord daemon install   # Generate + enable service
piscord daemon start     # Start
piscord daemon status    # Check status
piscord daemon logs      # Tail log output
piscord daemon stop      # Stop
piscord daemon uninstall # Remove the service
```

- **Linux** — uses a systemd user service
- **macOS** — uses a launchd user agent
- **Windows** — daemon management is not yet supported; run `piscord start` in a terminal or use Task Scheduler manually

> **Headless Linux servers**: enable user lingering so the service runs without an active login session:
>
> ```bash
> sudo loginctl enable-linger $USER
> ```

## Configuration Reference

Config file location depends on your OS (see Data Locations). On Linux: `~/.config/pi-discord-gateway/config.env`

Most users won't need to edit this file directly — `piscord setup` generates it for you. If you do want to tweak advanced settings, you can edit the file manually, or ask your pi to configure it for you. Run `piscord status` to see the config path on your system.

| Variable                     | Default                         | Description                                                                |
| ---------------------------- | ------------------------------- | -------------------------------------------------------------------------- |
| `DISCORD_BOT_TOKEN`          | _(required)_                    | Discord bot token                                                          |
| `PI_BIN`                     | `pi`                            | Path to pi binary                                                          |
| `PI_MODEL`                   | _(none)_                        | Default model override                                                     |
| `PI_THINKING`                | _(none)_                        | Default thinking level                                                     |
| `PI_CWD`                     | `$HOME`                         | Default working directory for pi; can be overridden per registered channel |
| `PI_EXTRA_FLAGS`             | _(none)_                        | Extra flags passed to pi                                                   |
| `TRIGGER_NAME`               | `pi`                            | Bot trigger name for @mentions                                             |
| `CHANNEL_POLICY`             | `open`                          | Channel access: `open`, `open-trigger`, or `allowlist`                     |
| `EXCLUDED_CHANNELS`          | _(none)_                        | Comma-separated channel IDs to exclude from auto-registration              |
| `MAX_CONCURRENCY`            | `3`                             | Max parallel pi invocations                                                |
| `MAX_SCHEDULED_CONCURRENCY`  | `1`                             | Max scheduled tasks enqueued per tick                                      |
| `POLL_INTERVAL_MS`           | `1000`                          | Queue poll interval (ms)                                                   |
| `SHUTDOWN_TIMEOUT_MS`        | `15000`                         | Graceful shutdown timeout (ms)                                             |
| `AUTO_REGISTER_DMS`          | `true`                          | Auto-register DM channels                                                  |
| `ARCHIVE_RETENTION_DAYS`     | `30`                            | Days to keep archived sessions (0 = never clean)                           |
| `MAX_ATTACHMENT_BYTES`       | `10485760`                      | Max size per attachment (Discord default: 10 MiB; 0 = no limit)            |
| `MAX_TOTAL_ATTACHMENT_BYTES` | `52428800`                      | Max combined attachment size (0 = no limit)                                |
| `SESSIONS_DIR`               | _(platform default)_/sessions   | Session storage directory (see Data Locations)                             |
| `DB_PATH`                    | _(platform default)_/gateway.db | SQLite database path (see Data Locations)                                  |
| `LOG_LEVEL`                  | `info`                          | Log level: debug/info/warn/error                                           |
| `STREAM_PARTIAL_TEXT`        | `true`                          | Stream the reply by editing one Discord message as it is written           |
| `LIVE_PAGE_PUBLIC_URL`       | _(none)_                        | Public base URL of the live page server; enables rich replies when set     |
| `LIVE_PAGE_ENABLED`          | `true` if the URL is set        | Turn the live page server off without removing the URL                     |
| `LIVE_PAGE_HOST`             | `127.0.0.1`                     | Listen address(es), comma-separated                                        |
| `LIVE_PAGE_PORT`             | `8792`                          | Listen port                                                                |
| `LIVE_PAGE_MODE`             | `auto`                          | `auto`: link replies with tables/math/diagrams/>2000 chars; `always`       |
| `LIVE_PAGE_ASSETS_DIR`       | `~/src/piweb/public`            | piweb `public/` dir providing `lobehub-rich.js`, `markdown.js`, `app.css`, `vendor/` |
| `LIVE_PAGE_DIR`              | _(platform default)_/live-pages | Where finished pages are stored                                            |
| `LIVE_PAGE_RETENTION_DAYS`   | `7`                             | Days to keep pages (0 = forever)                                           |
| `LIVE_RICH_IMAGES`           | `true`                          | Post tables / display math / mermaid / pictures as images in place         |
| `LIVE_SNAPSHOT_SCALE`        | `3`                             | Device pixel ratio of those images                                         |
| `LIVE_SNAPSHOT_CHROME`       | `/usr/bin/google-chrome`        | Chrome/Chromium binary used to render them                                 |

After changing config, restart the service: `piscord daemon stop && piscord daemon start`

## CLI Reference

```
piscord setup [token]                         Interactive setup wizard
piscord start                                 Start gateway (foreground)
piscord status                                Show diagnostics

piscord channels                              List registered channels
piscord register <id> <name> [options]        Register a channel
piscord unregister <id>                       Unregister a channel

piscord send --channel <jid> [--text <msg>] [--file <path> ...]

piscord task add --name <n> --schedule <cron|iso> --channel <jid> --prompt <text> [--once]
piscord task list | remove <id> | enable <id> | disable <id>

piscord archive list                          List archived sessions
piscord archive cleanup [--dry-run]           Clean up expired archived sessions

piscord daemon install | uninstall | start | stop | status | logs

piscord help                                  Show help
```

### Register options

| Flag              | Effect                                        |
| ----------------- | --------------------------------------------- |
| `--no-trigger`    | Respond to all messages (not just @mentions)  |
| `--main`          | Mark as main channel (implies `--no-trigger`) |
| `--folder <name>` | Custom session folder name                    |
| `--cwd <path>`    | Override `PI_CWD` for this channel only       |

## Data Locations

Paths are platform-aware. Defaults by OS:

| Item     | Linux                                       | macOS                                                      | Windows                                     |
| -------- | ------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| Config   | `~/.config/pi-discord-gateway/config.env`   | `~/Library/Application Support/piscord-gateway/config.env` | `%APPDATA%\piscord-gateway\config.env`      |
| Database | `~/.local/share/piscord-gateway/gateway.db` | `~/Library/Application Support/piscord-gateway/gateway.db` | `%LOCALAPPDATA%\piscord-gateway\gateway.db` |
| Sessions | `~/.local/share/piscord-gateway/sessions/`  | `~/Library/Application Support/piscord-gateway/sessions/`  | `%LOCALAPPDATA%\piscord-gateway\sessions\`  |
| pi auth  | `~/.pi/agent/auth.json`                     | `~/.pi/agent/auth.json`                                    | `~/.pi/agent/auth.json`                     |

## Alternative Installation

### npx (quick trial, no global install)

```bash
npx piscord@latest setup
```

### From source

```bash
git clone https://github.com/Crokily/pi-discord-gateway.git
cd pi-discord-gateway
npm install && npm run build
node dist/cli/index.js setup
```

## Troubleshooting

<details>
<summary><strong>pi not found in PATH</strong></summary>

`piscord status` shows "Pi binary: not found".

- Check `pi --version` works in the same shell
- Set `PI_BIN=/full/path/to/pi` in config.env
- Restart: `piscord daemon stop && piscord daemon start`
</details>

<details>
<summary><strong>Missing auth.json</strong></summary>

`piscord status` shows "Pi auth: missing".

- Run `pi` and complete the login flow
- Confirm `~/.pi/agent/auth.json` exists for the same user running the gateway
</details>

<details>
<summary><strong>Daemon service won't start</strong></summary>

- `piscord daemon status` — check for errors
- `piscord daemon logs` — see log output
- **Linux**: for headless servers, run `sudo loginctl enable-linger $USER`
- **macOS**: check `~/Library/Logs/piscord-gateway/` for launchd output
</details>

<details>
<summary><strong>Bot is online but doesn't respond</strong></summary>

- `open` policy: check `EXCLUDED_CHANNELS` doesn't include your channel
- `allowlist` policy: run `piscord channels` — at least one channel must be registered
- For trigger-only channels: mention the bot by name or use `@TriggerName`
- DMs auto-register when `AUTO_REGISTER_DMS=true`
</details>

## Development

```bash
npm install
npm run dev          # Start with tsx (no build needed)
npm run build        # Compile TypeScript
npm test             # Run Vitest suite
```

## Security

- Protect `config.env` — it contains your Discord bot token
- Anyone who can message a registered channel can spend your pi usage
- Review attachment size limits before exposing the bot
- Run the service as a normal user, not root

## License

MIT

## Version History

| Version | Date       | Changes                                                    |
| ------- | ---------- | ---------------------------------------------------------- |
| 1.5.3   | 2026-05-19 | Fix ESM peer-dep check, cross-platform test fixes          |
| 1.5.1   | 2026-05-15 | Startup check for legacy `@mariozechner/pi-ai` package     |
| 1.5.0   | 2026-05-15 | Cross-platform support (macOS, Windows), launchd, new deps |
| 1.4.3   | 2026-05-03 | Compatibility with older pi-ai thinking APIs               |
| 1.4.2   | 2026-04-06 | Fixed default XDG data directory mismatch                  |
| 1.4.1   | 2026-04-06 | Fixed text-only sends via piscord send                     |
| 1.4.0   | 2026-04-06 | Added per-channel working directories                      |
| 1.3.0   | 2026-04-04 | Improved setup UX, faster install                          |
| 1.2.0   | 2026-04-04 | Added channel policy, abort, scheduler, send-file          |
| 1.1.0   | 2026-03-31 | Renamed package to piscord                                 |
| 1.0.0   | 2026-03-28 | Initial release                                            |

See [Changelog](./CHANGELOG.md) for full details.

## Acknowledgments

- Architecture inspired by [NanoClaw](https://github.com/qwibitai/nanoclaw)
- Built for [pi-mono](https://github.com/badlogic/pi-mono) by [@badlogic](https://github.com/badlogic)
