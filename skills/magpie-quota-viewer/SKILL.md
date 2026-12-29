---
name: magpie-quota-viewer
description: Fetch a sanitized, read-only snapshot of local Magpie provider and model quotas (`_magpie_quotas.json`) or guide one-tap live refresh via the plugin's local read-only service on desktop, web, and phone. Use when the user asks to refresh Magpie quotas, check remaining Magpie model limits from Mira or phone, or set up a scheduled refresh for Magpie quota snapshots.
---

# Magpie Quota Viewer (Unofficial)

Read-only workflow for checking local Magpie provider and model quotas in Mira on desktop, web, and phone.

> **Easiest option**: Open the **Magpie Quota Viewer** app panel in Mira and tap **Refresh** (`space.service.call("magpie", "get_quotas", {})`). It queries local Magpie directly in ~20 ms through `pro.mira/service/magpie-quota-mcp.mjs` without calling an LLM. Use the Python script below when you specifically want a `_magpie_quotas.json` file in the workspace or a scheduled refresh task.

## Security & Privacy Rules

1. **Loopback only, no key by default**: Local Magpie `GET /v1/magpie/quotas` on loopback works without an API key. Both the Node.js service and `scripts/fetch_magpie_quotas.py` check explicit URL overrides / `MAGPIE_URL`, then optionally read only the configured Magpie loopback URL (never keys or tokens) from `~/.mirasim/setting.json`, and fall back to `127.0.0.1:3425`. All non-loopback hosts are refused.
2. **Keep optional Caller Keys out of snapshots**: If a user enabled auth on loopback, read the key only from an environment variable (`MAGPIE_API_KEY` or `--key-env`) or a private local key file (`--key-file`). Never pass keys as CLI arguments, print them, or write them into `_magpie_quotas.json`.
3. **Allowlist filtering**: Strip `email`, `pin`, `actions`, tokens, and all unknown fields before returning or writing JSON.

## 1. Write a Snapshot File Once (Optional CLI)

Run from the active workspace root:

```bash
python scripts/fetch_magpie_quotas.py --out _magpie_quotas.json
```

Useful flags:
- `--url http://127.0.0.1:3425` — override the local Magpie loopback URL (or set `MAGPIE_URL`);
- `--mira-setting ~/.mirasim/setting.json` / `--no-mira-setting` — change or skip reading the Magpie URL from Mira's `setting.json`;
- `--catalog-path ~/.mirasim/magpie-catalog.json` / `--no-catalog` — change or skip attaching model tags per provider;
- `--key-env MAGPIE_API_KEY` / `--key-file <path>` — only needed when loopback auth is enabled;
- `--stdout` — print the sanitized JSON without writing any file;
- `--timeout 5.0` — HTTP timeout in seconds.

If Magpie returns HTTP `401` or `403`, remind the user to create a read-only Caller Key in Magpie and provide it via `MAGPIE_API_KEY` or `--key-file`. Never ask the user to paste a key into the plugin HTML page.

## 2. Optional Scheduled Refresh

If the user wants `_magpie_quotas.json` updated automatically in the workspace, create a recurring scheduled task (for example every 15 minutes):

```bash
python <skill_dir>/scripts/fetch_magpie_quotas.py --out <workspace>/_magpie_quotas.json
```
