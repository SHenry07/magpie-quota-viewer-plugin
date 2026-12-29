# Magpie Quota Viewer (Unofficial)

> Community Mira plugin, not affiliated with Magpie.  
> [中文说明 (README.zh-CN.md)](README.zh-CN.md)

Check your computer's local Magpie quotas, window progress bars, and reset countdowns from Mira on **desktop, web, and phone**.

Because Mira already connects your phone back to your computer's space and starts local plugin services on demand, you do not need to expose Magpie on your LAN, touch firewall rules, or set up a reverse proxy just to check remaining quotas from your phone.

## What It Includes

- **Quota App Panel (desktop, web, and phone)**
  - Refreshes automatically on open and whenever you tap **Refresh** (`space.service.call("magpie", "get_quotas", {})`), usually returning in ~20 ms without calling an LLM.
  - Includes an optional **60s auto-refresh** toggle (pauses while hidden), a sidebar status badge (`space.ui.status`), `#1`/`#2` labels for multiple accounts under the same provider, last-served timestamps, and local `space.storage` caching.
  - Still usable when Magpie is off or no local service is available: load sample data to preview the layout, paste sanitized JSON directly, or fill a prompt for your agent to run the bundled script.
- **Snapshot File Viewer (`_magpie_quotas.json`, `magpie_quotas.json`)**
  - Shows total/healthy/low (`<25%`)/exhausted counts, status filters, multi-window progress bars, reset countdowns, and model tags, with the same live refresh button in the toolbar.
- **Optional Bundled Skill (`/magpie-quota-viewer`)**
  - Includes a Python 3.9+ stdlib script (`fetch_magpie_quotas.py`) if you want to write `_magpie_quotas.json` into a workspace from the CLI or a scheduled task.

## Permissions & Local Program Details

### 1. Plugin UI Pages (`pro.mira/ui/*.html`)
- Requests only `artifact:read` to view `_magpie_quotas.json` and `magpie_quotas.json`.
- Contains no external URLs or CDNs, no `<form>`, `<input>`, `<textarea>`, or `<select>` controls, and never asks for or stores a Caller Key.

### 2. Local Read-Only Service (`.mcp.json` + `pro.mira/service/magpie-quota-mcp.mjs`)
Mira sandboxes plugin pages, so they cannot call `127.0.0.1:3425` directly. To let desktop, web, and phone refresh local Magpie quotas directly without spending LLM tokens on shell commands, the plugin declares one small, zero-dependency Node.js stdio MCP service:
- **On-demand lifecycle**: Started by Mira when needed and stopped after 60 seconds idle. No OS background daemon, and no `npx`/`uvx` package downloads.
- **Single read-only tool**: Exposes only `get_quotas` (`writes: false`, `readOnlyHint: true`, `destructiveHint: false`).
- **Loopback only**: Reads only the configured Magpie loopback URL from `~/.mirasim/setting.json` (never keys or tokens; defaults to `127.0.0.1:3425`) and rejects all non-loopback hosts (`127.0.0.1`, `localhost`, `::1` only).
- **No disk writes, no child processes**: Sends only `GET /v1/magpie/quotas` (no key required on default loopback; if you enabled loopback auth, it reads `MAGPIE_API_KEY` from the environment and only sends it to the configured same-origin endpoint). Optionally reads `~/.mirasim/magpie-catalog.json` to attach model names, and strips `email`, `pin`, `actions`, `token`, and unknown fields by allowlist before returning JSON.

### 3. Optional Python Script (`skills/magpie-quota-viewer/scripts/fetch_magpie_quotas.py`)
Runs only when explicitly invoked by you, your agent, or a scheduled task you set up. It is also loopback-only (`127.0.0.1`, `localhost`, `::1`) with standard TLS verification and the same allowlist filtering. Supports `--url`, `--mira-setting`, `--no-mira-setting`, `--catalog-path`, `--no-catalog`, `--key-env`, `--key-file`, `--out`, `--stdout`, and `--timeout`.

## Getting Started

1. Install the plugin in Mira (requires Mira `>=0.0.924` on a local host with `node` 18+ on `PATH`; for local testing run `mirasim-publish plugin dev`).
2. Make sure Magpie is running on your computer.
3. Open **Magpie Quota Viewer** on desktop, web, or phone. It fetches fresh data right away, and you can tap **Refresh** anytime.

## License

MIT
