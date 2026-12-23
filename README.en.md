# AnytimeVibe（随码）

[中文 README](README.md) · [Product docs](docs/PRODUCT.md) · [User guide](docs/USER_GUIDE.md)

![GitHub stars](https://img.shields.io/github/stars/demonrain/anytimevibe?style=flat-square)
![License](https://img.shields.io/github/license/demonrain/anytimevibe?style=flat-square)
![Latest tag](https://img.shields.io/github/v/tag/demonrain/anytimevibe?sort=semver&style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-3c873a?style=flat-square)

**Run Codex, Claude Code, Grok Build, Cursor Agent, Google Antigravity, Gemini CLI, or Pi on your own machine—and keep the task moving from your phone. Not a remote desktop. Not a cloud that holds your source or API keys.**

## 35-second overview

<p align="center">
  <img src="docs/media/anytimevibe-promo.gif" alt="AnytimeVibe 35-second product preview" width="100%" />
</p>

<p align="center">
  <a href="docs/media/anytimevibe-promo.webp">WebP poster</a>
  ·
  <a href="docs/media/anytimevibe-promo.mp4">Full MP4 video</a>
  ·
  <a href="https://github.com/demonrain/anytimevibe/releases/latest">Download desktop agent</a>
</p>

<details>
<summary>Play video where supported</summary>

<video src="docs/media/anytimevibe-promo.mp4" poster="docs/media/anytimevibe-promo-poster.jpg" controls width="100%"></video>

</details>

## Try it now

**Demo:** [https://vibe.demonrain.top/](https://vibe.demonrain.top/)

| Step | Action |
| --- | --- |
| 1 | [Download the Windows / macOS Agent](https://github.com/demonrain/anytimevibe/releases/latest), install it, and install and sign in to a coding engine |
| 2 | Open the [demo site](https://vibe.demonrain.top/) or your self-hosted Web PWA, sign in, and enter the pairing code from the agent |
| 3 | Browse and select a folder on the paired computer, create a task with **Codex / Claude Code / Grok Build / Cursor Agent / Google Antigravity / Gemini CLI / Pi**, then follow progress and approve from your phone |

Self-host the relay via [Docker deployment](#docker-deployment). Local development: [docs/LOCAL_DEV.md](docs/LOCAL_DEV.md).

## Three reasons to use it

1. **Task-native remote, not full desktop control** — stream replies, status, approvals, and diffs without babysitting a remote screen.
2. **Engines stay on your PC** — the Agent runs installed CLIs locally; source, keys, and session files never go to the relay as plaintext.
3. **One workbench for seven engines** — each task keeps its engine and native session; filter, hand off, and resume across browsers.

## Why not just SSH, remote desktop, or Tailscale?

| | AnytimeVibe | SSH / terminal | Remote desktop | Tailscale |
| --- | --- | --- | --- | --- |
| Phone UX | Task cards, streaming, approval buttons | Tiny terminal | Full desktop | Connectivity only |
| Code & secrets | Stay local; relay stores encrypted envelopes | Depends on you | Larger GUI attack surface | No task/approval layer |
| Multi-CLI | Codex / Claude / Grok / Cursor / Antigravity / Gemini CLI / Pi in one list | You switch tools | You open windows | N/A |
| Best for | Continue coding tasks away from the desk | Ops & scripts | Full GUI work | Secure networking |

AnytimeVibe does **not** replace SSH or RDP. Use “Handoff to computer” when you need a full native CLI. It fills the gap between leaving your desk and still driving local AI coding agents.

## Screenshots

| Desktop sign-in and six-engine matrix | Mobile sign-in and responsive six-engine matrix |
| --- | --- |
| ![AnytimeVibe desktop sign-in with Codex, Claude, Grok, Cursor, Antigravity, and Pi](docs/media/anytimevibe-desktop-latest.png) | ![AnytimeVibe mobile sign-in with the six supported coding engines](docs/media/anytimevibe-mobile-latest.png) |

## Core workflow

1. Sign in to the Web PWA, choose a paired computer, and browse its folders in “New task” to select a task directory.
2. Choose Codex, Claude Code, Grok Build, Cursor Agent, Google Antigravity, Gemini CLI, or Pi and a matching permission mode. Leave the title blank to derive it from the task description.
3. The Agent starts the selected local CLI and streams stages, replies, and status.
4. For a full terminal, hand off to the provider-native session on the computer.

## Features (summary)

- Multi-user isolation, multi-host pairing, and a web picker for folders on the paired computer.
- Seven engines, streaming output, permission mapping, native session handoff.
- Task list ordered by last activity; filter by engine and view the actual directory and current Git branch.
- Web Push for approvals/completion; multi-browser host-key authorization.
- Client environment detection, install helpers, auto-update.

Boundary: CLI capabilities differ and are mapped into one UX. Folder browsing selects the task location; it does not expose a terminal, remote desktop, or file contents. The Agent must run in a logged-in desktop session with at least one engine installed and signed in. Protected macOS folders require approval on the computer on first access. Older clients keep their directory dropdown until upgraded.

## Supported Coding Engines

| Engine | Local execution | Permission mapping | Sessions and handoff |
| --- | --- | --- | --- |
| Codex | `codex app-server --stdio` | Read Only, Ask for approval, Approve for me, Full Access | Reads Codex threads and hands off with `codex resume` |
| Claude Code | `claude -p --output-format stream-json` | Read-only tools, Accept edits, Bypass permissions | Imports `~/.claude/projects` and hands off with `claude --resume` |
| Grok Build | `grok -p --output-format streaming-json` | Read-only tools, Accept edits, Always approve | Imports Grok sessions and hands off with `grok --resume` |
| Cursor Agent | `agent -p --output-format stream-json --stream-partial-output` | Propose only, Apply changes, Full auto | Binds `--workspace` and hands off with `agent --resume` |
| Antigravity | `agy -p --output-format stream-json` | Sandbox (`--sandbox`), Plan (`--mode plan`), Accept edits (`--mode accept-edits`), Skip permissions (`--dangerously-skip-permissions`) | Imports `~/.gemini/antigravity-cli/brain` and hands off with `agy --conversation <id>` |
| Pi | `pi --mode rpc --approve` | Read-only tools, approval, or full access mapped to Pi tools | Imports `~/.pi/agent/sessions`, resumes with `--session <id>`, and supports native CLI handoff |
| Gemini CLI | `gemini --output-format stream-json` | `plan` / `default` / `auto_edit` / `yolo` | Resumes and hands off with `gemini --resume <id>` |

Install with `npm install -g @google/gemini-cli`, then run `gemini` once on the host to sign in. Headless mode cannot answer interactive approval prompts. The model picker uses local settings and CLI aliases.

On desktop, click a file name or path in a reply to reveal it on the task host. Confirm the computer first. Only remember it for this tab if it is this PC.

The task dialog only enables engines detected as ready on the selected host. Claude, Grok, Cursor, and Antigravity models can be overridden with `CLAUDE_MODEL`, `ANTHROPIC_MODEL`, `GROK_MODEL`, `XAI_MODEL`, `CURSOR_MODEL`, or `AGY_MODEL`/`ANTIGRAVITY_MODEL`; otherwise each CLI keeps its local default (Cursor defaults to Composer 2.5). Cursor and Antigravity also support per-model Effort (thinking depth), and Cursor supports Fast mode where available; override the binary with `CURSOR_COMMAND` / `CURSOR_AGENT_COMMAND` or `AGY_COMMAND`.

## Architecture

```mermaid
flowchart LR
    PWA[Phone / desktop browser PWA] <-->|HTTPS / WSS<br/>encrypted event envelopes| Relay[VPS Relay]
    Relay <-->|outbound WSS<br/>encrypted event envelopes| Agent[Windows / macOS Agent]
    Agent --> Router{Local CLI engine router}
    Router <-->|JSONL stdio| Codex[Codex app-server]
    Router <-->|stream-json| Claude[Claude Code]
    Router <-->|streaming-json| Grok[Grok Build]
    Router <-->|stream-json| Cursor[Cursor Agent]
    Router <-->|stream-json| Antigravity[Google Antigravity]
    Router <-->|JSONL RPC| Pi[Pi Coding Agent]
    Codex --> Workspace[User-selected task directory]
    Claude --> Workspace
    Grok --> Workspace
    Cursor --> Workspace
    Antigravity --> Workspace
    Pi --> Workspace
    Relay --> DB[(PostgreSQL)]
    Relay --> Push[Web Push]
```

## Technology Stack

| Layer | Technology | Responsibility |
| --- | --- | --- |
| Web PWA | React 19, TypeScript, Vite 6, Service Worker, IndexedDB | Authentication, hosts, tasks, conversations, approvals, diffs, and mobile layout |
| Relay | Node.js, Fastify 5, WebSocket, Zod, Argon2id, Web Push | Authentication, isolation, online routing, encrypted event storage, and notifications |
| Database | PostgreSQL 16 | Accounts, sessions, hosts, pairing records, Push subscriptions, and encrypted event metadata |
| Desktop Agent | Electron 36, WebSocket, electron-updater | Tray app, pairing, six-engine detection, local session import, updates, and process management |
| Multi-engine adapters | Codex app-server, Claude stream-json, Grok streaming-json, Cursor stream-json, Antigravity stream-json, Gemini stream-json, Pi RPC | Engine selection, permission mapping, streaming events, session resume, interruption, and native CLI handoff |
| Operations | Docker Compose, Caddy 2.8 | Relay, Web, PostgreSQL, HTTPS, and automatic certificate renewal |

## Security Model

- The Relay does not run any coding engine or read project source, command bodies, conversation bodies, or diffs in plaintext.
- Web and Agent messages are encrypted event envelopes; host sync keys are managed by the browser and Agent.
- Browser keys are stored as IndexedDB `CryptoKey` values. A new browser receives an authorization package from the Agent.
- The Agent uses Electron `safeStorage` to protect local tokens, private keys, and sync keys.
- The Agent validates that each selected task directory exists and resolves its actual path. Task modes and engine capabilities control execution permissions; macOS folder grants still apply.
- Passwords use Argon2id, and both HTTP APIs and WebSockets enforce rate and payload limits.

## Quick Start

Requirements: Node.js 22+, pnpm 10+, and Git. Docker Engine and Docker Compose are required for the production stack. The Agent host needs at least one authenticated engine: Codex CLI `0.144.x` / `0.145.x`, Claude Code CLI, Grok Build CLI, Cursor Agent CLI (`agent` / `cursor-agent`, sign in with `agent login`), Google Antigravity CLI (`agy`), Gemini CLI (`gemini`), or Pi CLI (`pi`, sign in through its normal provider setup).

```bash
git clone https://github.com/demonrain/anytimevibe.git
cd anytimevibe
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## Docker Deployment

1. Prepare a Linux VPS with a public IP, a DNS name, and TCP ports 80 / 443 open.
2. Copy the environment template and replace every secret:

```bash
cp .env.example .env
```

Configure at least `DOMAIN`, `POSTGRES_PASSWORD`, `SETUP_TOKEN`, `COOKIE_SECRET`, `PUBLIC_ORIGIN`, and the VAPID keys. Set `REGISTRATION_ENABLED` to control public registration and `MAX_USERS` to set the user limit.

Generate Web Push keys:

```bash
pnpm --filter @anytimevibe/relay exec web-push generate-vapid-keys
```

Start the production stack:

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f relay
```

Caddy requests HTTPS certificates for `DOMAIN`. Open `PUBLIC_ORIGIN` in a browser and use `SETUP_TOKEN` to initialize the first administrator space. When public registration is enabled, other users can create accounts.

## Build the Desktop Agent

Windows installer:

```bash
pnpm --filter @anytimevibe/agent package:win
```

macOS DMG / ZIP:

```bash
pnpm --filter @anytimevibe/agent package:mac
```

The macOS package must be built on macOS or GitHub Actions `macos-latest`. Installers are currently unsigned, so Windows may show SmartScreen and macOS may require confirmation in Privacy & Security.

Client download links and update feeds are configured with `WINDOWS_CLIENT_URL`, `MAC_CLIENT_URL`, and `UPDATE_FEED_URL`. See [docs/UPDATE_FEED.md](docs/UPDATE_FEED.md) for the update flow.

## Documentation

- [Product documentation](docs/PRODUCT.md): goals, architecture, data model, and security design.
- [User guide](docs/USER_GUIDE.md): deployment, initialization, pairing, task operations, and troubleshooting.
- [Admin guide](docs/ADMIN.md): multi-user administration and operational boundaries.
- [Capacity assessment](docs/CAPACITY.md): server sizing by registered users and concurrent connections.
- [Update feed](docs/UPDATE_FEED.md): background desktop updates and restart-to-install behavior.

## Star History

<a href="https://www.star-history.com/?repos=demonrain%2Fanytimevibe&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=demonrain/anytimevibe&type=date&theme=dark&legend=top-left&sealed_token=r6dBJtMY8KMBwqyKA-zCxx131eL7QND6pUwcK3Sd0ghYr9_cmozQzGTE-WufadS5wnicAdz80SxVlJr87JYN6_xwkc60dmWBrdEwuaKCwgm2srBWTOsreQ" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=demonrain/anytimevibe&type=date&legend=top-left&sealed_token=r6dBJtMY8KMBwqyKA-zCxx131eL7QND6pUwcK3Sd0ghYr9_cmozQzGTE-WufadS5wnicAdz80SxVlJr87JYN6_xwkc60dmWBrdEwuaKCwgm2srBWTOsreQ" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=demonrain/anytimevibe&type=date&legend=top-left&sealed_token=r6dBJtMY8KMBwqyKA-zCxx131eL7QND6pUwcK3Sd0ghYr9_cmozQzGTE-WufadS5wnicAdz80SxVlJr87JYN6_xwkc60dmWBrdEwuaKCwgm2srBWTOsreQ" />
 </picture>
</a>

See the live repository statistics at [github.com/demonrain/anytimevibe](https://github.com/demonrain/anytimevibe).

## License

This project is released under the [MIT License](LICENSE). Code, documentation, and examples may be used, modified, and redistributed with the copyright notice preserved. Do not imply official endorsement when redistributing the brand name, icon, or promotional assets.

## Contributing

Issues, documentation improvements, and pull requests are welcome. Changes involving encryption, permission boundaries, task execution, or update feeds should include tests and a security impact note.

```bash
pnpm typecheck
pnpm test
pnpm build
```
