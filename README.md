<div align="center">

![BlindFill banner](./assets/banner.jpg)

# BlindFill

**Zero-Knowledge Blind Forms for AI Coding Agents**

**English** · [简体中文](./README_ZH.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933.svg)](https://nodejs.org/)
[![Protocol: MCP](https://img.shields.io/badge/Protocol-MCP%20%2B%20MCP%20Apps-38BDF8.svg)](https://modelcontextprotocol.io/)
[![Co-Created with Antigravity](https://img.shields.io/badge/Co--Created%20with-Antigravity-6366F1.svg)](https://antigravity.google/)

*Let AI coding agents request API keys, tokens, emails, and private configs through a sleek local form — without ever seeing a single byte of plaintext.*

</div>

---

## Why BlindFill?

When collaborating with AI coding agents (**Antigravity**, **Claude Code**, **Codex CLI**, etc.), handling API keys and private configuration always forces an awkward choice:

- **Paste secrets into chat** → leaks plaintext into LLM context, conversation history, and cloud logs.
- **Manually hunt down and edit `.env` / JSON / YAML files** → breaks flow, invites typos, and still risks the agent running `read_file(".env")` or `cat .env` later.

**BlindFill** physically separates **"Agent requests fields"** from **"User enters secrets"**:

1. The agent calls `blindfill_request_form` with only **field names, types, descriptions, and target file path**.
2. You fill out a masked, native-feeling form (inline inside Antigravity via MCP Apps, or via an ephemeral `127.0.0.1` one-time web form for Claude Code / Codex / CLI).
3. Secrets go directly to disk (`0600`, auto-`.gitignore`) and optionally macOS Keychain — the agent receives only a sanitized summary of **which key names were saved**.

---

## Architecture

```mermaid
flowchart TB
  subgraph Agents["AI Coding Agents"]
    AGY["Antigravity\n(MCP App Inline / Sidebar UI)"]
    OTHER["Claude Code / Codex CLI /\nOther MCP Clients"]
  end

  subgraph Core["BlindFill Local Core (Node.js + TypeScript)"]
    MCP["MCP Server\n(Model Tools + App-Only Tools)"]
    WEB["Ephemeral Web Bridge\n127.0.0.1:random + 256-bit Token"]
    WRITER["Atomic Multi-Format Writer\n.env / JSON / YAML / Template\n0600 + Auto .gitignore"]
    KC["macOS Keychain Reuse\n(com.blindfill.secrets)"]
    GUARD["PreToolUse Guard Hook\nBalanced / Lightweight Mode"]
    CFG["~/.config/blindfill/config.json"]
  end

  AGY -->|"1. request_form (schema only)"| MCP
  MCP -->|"2a. Render sandboxed iframe"| UI1["MCP App Form UI"]
  UI1 -->|"3a. app_submit_form\n(visibility: app, bypasses LLM)"| MCP
  UI1 -.->|"4a. Sanitized key names only"| AGY

  OTHER -->|"1. request_form (schema only)"| MCP
  MCP -->|"2b. Open one-time localhost form"| WEB
  WEB -->|"3b. POST /api/submit (CSRF Token)"| WRITER
  WEB -.->|"4b. Close port + return key names"| OTHER

  MCP --> WRITER
  WRITER --> KC
  WRITER --> CFG
  GUARD --> CFG
```

### Security Boundaries

| Layer | Protection |
| :--- | :--- |
| **Input Isolation** | Antigravity uses MCP App `visibility: ["app"]` tools (invisible to the model and excluded from context); other agents use a `127.0.0.1`-only ephemeral server with a 256-bit random token, strict `Host`/`Origin` checks, and immediate shutdown on submit/cancel. |
| **Safe Persistence** | Atomic temp-file write + `0600` permissions + automatic idempotent `.gitignore` registration. Existing secrets are **never echoed back** to the UI or model (`已配置 / already set` badge only; leave blank to keep existing value). |
| **Switchable Guard Hook** | **Balanced mode (default)** blocks `read_file` / `Read` / `Grep` on protected files and blocks shell secret dumps (`cat .env`, `printenv`, `env`, `python -c os.environ`, etc.) while allowing `*.example` templates and normal dev commands (`npm test`, `pytest`). **Lightweight mode** disables read blocking when desired. |
| **Anti-Downgrade Lock** | The model cannot switch from `balanced` to `lightweight` or edit `~/.config/blindfill/config.json` — mode changes are only allowed from the UI or your own terminal CLI. |

---

## Core Features & MCP Tools

### Versatile Form Fields & File Formats
- **7 Field Types**: `secret` (password mask + visibility toggle), `text`, `email`, `url`, `textarea` (multi-line keys/PEM/notes), `select`, `boolean`.
- **4 Target Formats**:
  - `dotenv` (`.env`, `.env.local`): preserves existing comments, ordering, and unmodified keys with safe quoting.
  - `json`: dot-path deep merge (e.g., `smtp.password`, `user.email`).
  - `yaml`: comment-preserving merge via `yaml` `parseDocument`.
  - `template`: substitutes `{{KEY}}` placeholders from a safe template file (e.g., `config.example.yaml`) into the real target file.
- **macOS Keychain Reuse**: Opt-in checkbox to store frequently used keys in macOS Keychain (`com.blindfill.secrets`). Next time, click **Reuse from Keychain** — the server resolves and writes the value directly without even passing plaintext to the browser.

### MCP Tools Exposed

| Tool | Visibility | Description |
| :--- | :--- | :--- |
| `blindfill_request_form` | `model`, `app` | Request a blind-fill form for one or more sensitive fields. |
| `blindfill_open_vault` | `model`, `app` | Open the BlindFill Vault in Antigravity's side pane (`+` menu) or global sidebar. |
| `blindfill_check_keys` | `model` | Check whether specific keys are `set` or `missing` in a target file (zero plaintext). |
| `blindfill_get_status` | `model` | Read current protection mode (`balanced` / `lightweight`) and protected file paths. |
| `app_submit_form` | `app` only | Submit form entries directly from the isolated UI to disk/Keychain (hidden from LLM). |
| `app_set_mode` | `app` only | Toggle protection mode directly from the UI header. |
| `app_vault_ops` | `app` only | Inspect key names, delete Keychain entries, and manage protected files in Vault view. |

---

## Quick Start

### Option 1: Send to Your AI Agent (Recommended)

Copy and paste this prompt directly to **Antigravity**, **Claude Code**, or **Codex**:

```text
Please install and set up BlindFill from https://github.com/Lappio/blindfill on my machine:
1. Clone the repo to ~/Projects/blindfill (or update it if it already exists), then run `npm install && npm run build && npm test` to verify everything passes.
2. Run `node dist/cli.mjs setup all --dry-run` first and show me which local agent configs (Antigravity, Claude Code, Codex) will be updated.
3. Ask me to confirm which agent(s) to integrate, then run the matching `node dist/cli.mjs setup <target>` command (existing configs are backed up automatically) and verify with `blindfill status`.
```

### Option 2: Manual Install

#### Requirements
- **Node.js 20+** (tested on Node 24)
- **macOS** (Keychain reuse uses `/usr/bin/security`; core `.env`/JSON/YAML/template blind-fill & Web Bridge work on any POSIX OS)

#### Clone, Build & Verify

```bash
git clone https://github.com/Lappio/blindfill.git
cd blindfill
npm install
npm run build
npm test
```

#### One-Command Multi-Agent Setup

Preview what will be configured first (`--dry-run`), then install:

```bash
node dist/cli.mjs setup all --dry-run
node dist/cli.mjs setup all
```

`setup all` safely creates `.bak.blindfill-*` backups before merging existing user configs and links the `blindfill` CLI to `~/.local/bin/blindfill`.

---

## Client Integration

| Client | Command | What Gets Installed |
| :--- | :--- | :--- |
| **Antigravity** | `blindfill setup antigravity` | Full plugin at `~/.gemini/config/plugins/blindfill/` (`plugin.json`, `mcp_config.json` in `--mode=mcp-app`, `hooks.json`, `rules/AGENTS.md`, `skills/blindfill/SKILL.md`) |
| **Claude Code** | `blindfill setup claude-code` | `mcpServers.blindfill` (`--mode=web`) in `~/.claude.json`, `PreToolUse` guard hook in `~/.claude/settings.json`, rule block in `~/.claude/CLAUDE.md` |
| **Codex CLI** | `blindfill setup codex` | `[mcp_servers.blindfill]` (`--mode=web`) in `~/.codex/config.toml`, rule block in `~/.codex/AGENTS.md` |

### Standalone CLI Usage

```bash
# Open a one-time blind-fill form directly from your terminal
blindfill fill --target .env --fields OPENAI_API_KEY,DATABASE_URL --title "Project Secrets"

# Switch protection mode anytime
blindfill mode balanced
blindfill mode lightweight

# Check current mode, Keychain key names (no values), and integration status
blindfill status
```

---

## Troubleshooting

- **Agent says it is blocked from reading `.env`**: That means **Balanced mode** is working as intended. The agent should call `blindfill_check_keys` to verify key presence, or you can switch to Lightweight mode via the form header toggle or `blindfill mode lightweight`.
- **Antigravity doesn't show the inline form after editing code**: Rebuild with `npm run build` and refresh/restart the `blindfill_blindfill` server from Antigravity's **MCP Servers** settings.
- **Browser didn't auto-open in Web mode**: Copy the printed `http://127.0.0.1:<port>/fill/<token>` URL into your local browser; the session remains active until submitted, cancelled, or timed out (default 300s).

---

## Development & Testing

```bash
npm run typecheck   # TypeScript strict check
npm run build       # Bundles MCP server, CLI, Guard Hook, and single-file UI HTML
npm test            # Runs 18 unit & integration tests (isolated temp dirs + mock Keychain)
```

### Project Structure

```text
blindfill/
├── assets/banner.jpg       # Repository hero banner
├── scripts/build.mjs       # esbuild bundler (ESM bundles + single-file CSP-safe HTML UI)
├── src/
│   ├── core/               # Schema, config store, macOS Keychain wrapper, atomic writer
│   ├── server/             # MCP Server (mcp-app / web / auto) & ephemeral localhost Web Bridge
│   ├── ui/                 # Unified dual-runtime form & vault UI (MCP App + Web Bridge)
│   ├── hook/               # Cross-agent PreToolUse Guard Hook (Antigravity & Claude Code)
│   └── cli/                # blindfill CLI & multi-agent setup installer
└── tests/                  # Isolated node:test suite (writer, web-bridge, guard-hook, mcp-server)
```

---

## Co-Creation & Credits

Built collaboratively by **Lappio** and **Antigravity**.

## License

Released under the [MIT License](./LICENSE).
