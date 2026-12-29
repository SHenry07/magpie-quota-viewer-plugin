#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fetch_magpie_quotas.py — Local read-only Magpie quota snapshot fetcher (Python 3.9+ stdlib only).

Reads the local Magpie quota endpoint (`GET /v1/magpie/quotas` on loopback 127.0.0.1:3425 by default,
or auto-discovers the configured Magpie loopback URL from `~/.mirasim/setting.json` without reading
any keys or secrets), optionally merges model names from `~/.mirasim/magpie-catalog.json`, strips
all non-display fields via a strict allowlist, and atomically writes `_magpie_quotas.json` for
Mira's read-only Magpie Quota Viewer plugin on desktop, web, and phone.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import socket
import ssl
import sys
import tempfile
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.dont_write_bytecode = True

__version__ = "0.1.0"

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

DEFAULT_URL = "http://127.0.0.1:3425"
DEFAULT_KEY_ENV = "MAGPIE_API_KEY"
DEFAULT_OUT = "_magpie_quotas.json"
DEFAULT_CATALOG = Path.home() / ".mirasim" / "magpie-catalog.json"
DEFAULT_MIRA_SETTING = Path.home() / ".mirasim" / "setting.json"
MAX_BODY_BYTES = 512 * 1024
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def _is_loopback(host: str) -> bool:
    h = host.strip().lower().strip("[]")
    return h in LOOPBACK_HOSTS


_SAFE_PATH_RE = re.compile(r"^(/[A-Za-z0-9._-]+)*$")


def _normalize_magpie_base_url(raw_url: str) -> str:
    trimmed = raw_url.strip()
    if not trimmed or len(trimmed) > 512 or any(ch in trimmed for ch in ("%", "\\")):
        return ""
    parsed = urllib.parse.urlsplit(trimmed)
    scheme = (parsed.scheme or "http").lower()
    if scheme not in ("http", "https") or not parsed.netloc:
        return ""
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        return ""
    try:
        port = parsed.port
    except ValueError:
        return ""
    if port is not None and not (1 <= port <= 65535):
        return ""
    path = (parsed.path or "").rstrip("/")
    if path:
        if "%" in path or not _SAFE_PATH_RE.match(path):
            return ""
        if any(seg in ("..", ".") for seg in path.split("/")):
            return ""
    if path.endswith("/v1"):
        path = path[:-3]
    return urllib.parse.urlunsplit((scheme, parsed.netloc, path, "", ""))


def discover_magpie_url_from_mira_setting(setting_path: Path) -> str | None:
    """Read ONLY the configured Magpie loopback baseURL from ~/.mirasim/setting.json (never reads keys/tokens)."""
    if not setting_path.is_file():
        return None
    try:
        raw = json.loads(setting_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None
    models_cfg = raw.get("models") if isinstance(raw, dict) else None
    providers = models_cfg.get("providers") if isinstance(models_cfg, dict) else None
    if not isinstance(providers, dict):
        return None
    for entry in providers.values():
        if not isinstance(entry, dict):
            continue
        origin = str(entry.get("origin") or "").strip().lower()
        live = str(entry.get("live") or "").strip().lower()
        name = str(entry.get("name") or "").strip().lower()
        if origin != "magpie" and live != "magpie" and name != "magpie":
            continue
        for candidate in (
            entry.get("baseURL"),
            (entry.get("wire") or {}).get("anthropicBaseURL") if isinstance(entry.get("wire"), dict) else None,
            (entry.get("wire") or {}).get("openaiBaseURL") if isinstance(entry.get("wire"), dict) else None,
        ):
            if not isinstance(candidate, str) or not candidate.strip():
                continue
            norm = _normalize_magpie_base_url(candidate)
            if not norm:
                continue
            host = urllib.parse.urlsplit(norm).hostname or ""
            if _is_loopback(host):
                return norm
    return None


def _safe_scalar(val: Any) -> Any:
    if val is None or isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return val if (val == val and val not in (float("inf"), float("-inf"))) else None
    if isinstance(val, str):
        return val[:200]
    return None


def _safe_str(val: Any, max_len: int = 160) -> str:
    """Convert only primitive scalars to string; drop dict/list/None so nested secrets never stringify."""
    if isinstance(val, str):
        return val[:max_len]
    if isinstance(val, bool):
        return str(val)[:max_len]
    if isinstance(val, (int, float)):
        if val == val and val not in (float("inf"), float("-inf")):
            return str(val)[:max_len]
    return ""


def sanitize_magpie_items(raw_items: Any) -> list[dict[str, Any]]:
    """Strict allowlist sanitizer: strip email, pin, actions, tokens, and any unknown or nested object fields."""
    if not isinstance(raw_items, list):
        return []
    cleaned: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        wins: list[dict[str, Any]] = []
        raw_wins = item.get("windows")
        if isinstance(raw_wins, list):
            for w in raw_wins:
                if not isinstance(w, dict):
                    continue
                wins.append({
                    "name": _safe_str(w.get("name"), 80),
                    "used": _safe_scalar(w.get("used")),
                    "remaining": _safe_scalar(w.get("remaining")),
                    "limit": _safe_scalar(w.get("limit")),
                    "amount": _safe_scalar(w.get("amount")),
                    "unit": _safe_scalar(w.get("unit")),
                    "display": _safe_scalar(w.get("display")),
                    "resetsAt": _safe_scalar(w.get("resetsAt")),
                })
        provider_id = _safe_str(item.get("provider"), 120).strip()
        display_name = _safe_str(item.get("name"), 120).strip() or provider_id or "Unknown"
        cleaned.append({
            "provider": provider_id,
            "name": display_name,
            "kind": _safe_str(item.get("kind"), 60).strip(),
            "plan": _safe_scalar(item.get("plan")),
            "balance": _safe_scalar(item.get("balance")),
            "readAt": _safe_scalar(item.get("readAt")),
            "until": _safe_scalar(item.get("until")),
            "renew": _safe_scalar(item.get("renew")),
            "lastServedAt": _safe_scalar(item.get("lastServedAt")),
            "last": bool(item.get("last")),
            "windows": wins,
            "models": [],
        })
    return cleaned


def load_catalog_models(catalog_path: Path) -> tuple[dict[str, list[dict[str, str]]], bool]:
    """Read-only load of ~/.mirasim/magpie-catalog.json grouped by provider (case-insensitive)."""
    if not catalog_path.is_file():
        return {}, False
    try:
        raw = json.loads(catalog_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return {}, False
    models = raw.get("models") if isinstance(raw, dict) else None
    if not isinstance(models, list):
        return {}, False
    grouped: dict[str, list[dict[str, str]]] = {}
    seen: dict[str, set[str]] = {}
    for m in models:
        if not isinstance(m, dict):
            continue
        mid = _safe_str(m.get("id"), 120).strip()
        prov = _safe_str(m.get("provider"), 120).strip()
        if not prov and "/" in mid:
            prov = mid.split("/", 1)[0].strip()
        if not prov or not mid:
            continue
        key = prov.casefold()
        disp = (_safe_str(m.get("displayName"), 100).strip() or mid.split("/", 1)[-1])[:100]
        bucket = grouped.setdefault(key, [])
        seen_set = seen.setdefault(key, set())
        if mid not in seen_set:
            seen_set.add(mid)
            bucket.append({"id": mid[:120], "displayName": disp})
    return grouped, True


def attach_catalog_models(
    items: list[dict[str, Any]],
    catalog_by_provider: dict[str, list[dict[str, str]]],
) -> list[dict[str, Any]]:
    for item in items:
        candidates = [
            str(item.get("provider") or "").strip().casefold(),
            str(item.get("name") or "").strip().casefold(),
        ]
        matched: list[dict[str, str]] = []
        for c in candidates:
            if c and c in catalog_by_provider:
                matched = list(catalog_by_provider[c])
                break
        item["models"] = matched
    return items


def read_caller_key(key_env: str, key_file: str | None) -> str:
    if key_file:
        kf = Path(key_file).expanduser()
        if not kf.is_file():
            raise FileNotFoundError(f"Key file not found: {kf}")
        return kf.read_text(encoding="utf-8").strip()
    return os.environ.get(key_env, "").strip()


def fetch_quotas_http(
    base_url: str,
    api_key: str,
    *,
    timeout_sec: float = 5.0,
) -> tuple[list[dict[str, Any]], int]:
    norm_url = _normalize_magpie_base_url(base_url)
    if not norm_url:
        raise ValueError(f"Invalid Magpie URL (rejected port/path/credentials): {base_url!r}")
    parsed = urllib.parse.urlsplit(norm_url)
    scheme = (parsed.scheme or "http").lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"Unsupported URL scheme: {scheme!r}")
    host = parsed.hostname or ""
    if not host:
        raise ValueError("Missing host in Magpie URL")
    if not _is_loopback(host):
        raise ValueError(
            f"Refusing non-loopback host {host!r}. Only local loopback hosts (127.0.0.1, localhost, ::1) are allowed."
        )
    raw_port = parsed.port
    if raw_port is not None and not (1 <= raw_port <= 65535):
        raise ValueError(f"Invalid port in Magpie URL: {raw_port}")
    port = raw_port if raw_port is not None else (443 if scheme == "https" else 80)
    base_path = (parsed.path or "").rstrip("/")
    req_path = f"{base_path}/v1/magpie/quotas"

    headers = {
        "Accept": "application/json",
        "User-Agent": f"MagpieQuotaViewer/{__version__}",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    t0 = time.perf_counter()
    conn: http.client.HTTPConnection
    if scheme == "https":
        ctx = ssl.create_default_context()
        conn = http.client.HTTPSConnection(host, port, timeout=timeout_sec, context=ctx)
    else:
        conn = http.client.HTTPConnection(host, port, timeout=timeout_sec)

    try:
        conn.request("GET", req_path, headers=headers)
        resp = conn.getresponse()
        body = resp.read(MAX_BODY_BYTES + 1)
        status = resp.status
    finally:
        try:
            conn.close()
        except Exception:
            pass

    latency_ms = round((time.perf_counter() - t0) * 1000)
    if len(body) > MAX_BODY_BYTES:
        raise RuntimeError(f"Magpie response exceeded {MAX_BODY_BYTES} bytes limit")
    if status in (401, 403):
        raise RuntimeError(
            f"Magpie rejected authentication (HTTP {status}). "
            "If your Magpie requires a Caller Key on loopback, set MAGPIE_API_KEY or pass --key-file."
        )
    if status != 200:
        raise RuntimeError(f"Magpie returned HTTP {status} for /v1/magpie/quotas")

    try:
        payload = json.loads(body.decode("utf-8", errors="replace"))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Invalid JSON from Magpie: {exc}") from exc

    raw_list: Any = None
    if isinstance(payload, dict) and isinstance(payload.get("data"), list):
        raw_list = payload["data"]
    elif isinstance(payload, list):
        raw_list = payload
    else:
        raise RuntimeError("Unexpected response schema from /v1/magpie/quotas (expected {data: [...]})")

    return sanitize_magpie_items(raw_list), latency_ms


def build_snapshot_document(
    items: list[dict[str, Any]],
    *,
    latency_ms: int,
    catalog_loaded: bool,
    now_ts: int | None = None,
) -> dict[str, Any]:
    ts = int(now_ts if now_ts is not None else time.time())
    iso = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "schemaVersion": "1.0",
        "source": "magpie-local",
        "fetchedAt": iso,
        "fetchedTs": ts,
        "latencyMs": int(latency_ms),
        "catalogMerged": bool(catalog_loaded),
        "providers": items,
    }


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    raw = text.encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Fetch a sanitized, read-only Magpie quota snapshot for Mira's Magpie Quota Viewer plugin."
    )
    parser.add_argument("--version", "-V", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument(
        "--url",
        default=None,
        help="Explicit local Magpie base URL (overrides $MAGPIE_URL, Mira setting.json, and default http://127.0.0.1:3425)",
    )
    parser.add_argument(
        "--mira-setting",
        default=str(DEFAULT_MIRA_SETTING),
        help="Optional Mira setting.json path used only to read configured Magpie URL (default: ~/.mirasim/setting.json)",
    )
    parser.add_argument(
        "--no-mira-setting",
        action="store_true",
        help="Skip reading ~/.mirasim/setting.json for Magpie URL discovery",
    )
    parser.add_argument(
        "--key-env",
        default=DEFAULT_KEY_ENV,
        help=f"Optional environment variable for a read-only Magpie Caller Key (default: {DEFAULT_KEY_ENV}; not needed on default loopback)",
    )
    parser.add_argument(
        "--key-file",
        default=None,
        help="Optional path to a local text file containing only a read-only Caller Key (overrides --key-env)",
    )
    parser.add_argument(
        "--out",
        default=DEFAULT_OUT,
        help=f"Output snapshot JSON path (default: {DEFAULT_OUT})",
    )
    parser.add_argument(
        "--catalog-path",
        default=str(DEFAULT_CATALOG),
        help="Optional local magpie-catalog.json path to attach model tags (default: ~/.mirasim/magpie-catalog.json)",
    )
    parser.add_argument(
        "--no-catalog",
        action="store_true",
        help="Skip reading ~/.mirasim/magpie-catalog.json",
    )
    parser.add_argument(
        "--stdout",
        action="store_true",
        help="Print sanitized snapshot JSON to stdout without writing any file",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=5.0,
        help="HTTP request timeout in seconds (default: 5.0)",
    )
    args = parser.parse_args(argv)

    target_url = (args.url or os.environ.get("MAGPIE_URL") or "").strip()
    if not target_url and not args.no_mira_setting and args.mira_setting:
        discovered = discover_magpie_url_from_mira_setting(
            Path(args.mira_setting).expanduser(),
        )
        if discovered:
            target_url = discovered
    if not target_url:
        target_url = DEFAULT_URL

    try:
        api_key = read_caller_key(args.key_env, args.key_file)
        items, latency_ms = fetch_quotas_http(
            target_url,
            api_key,
            timeout_sec=max(1.0, float(args.timeout)),
        )
    except (OSError, http.client.HTTPException, socket.timeout, TimeoutError, ValueError, RuntimeError) as exc:
        print(f"Error fetching Magpie quotas: {exc}", file=sys.stderr)
        return 1

    catalog_loaded = False
    if not args.no_catalog and args.catalog_path:
        catalog_map, catalog_loaded = load_catalog_models(Path(args.catalog_path).expanduser())
        if catalog_loaded:
            attach_catalog_models(items, catalog_map)

    snapshot = build_snapshot_document(items, latency_ms=latency_ms, catalog_loaded=catalog_loaded)

    if args.stdout:
        sys.stdout.write(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n")
        return 0

    out_path = Path(args.out).expanduser()
    try:
        atomic_write_json(out_path, snapshot)
    except OSError as exc:
        print(f"Error writing snapshot to {out_path}: {exc}", file=sys.stderr)
        return 1

    print(
        f"Updated Magpie quota snapshot: {out_path} "
        f"({len(items)} provider(s), {latency_ms}ms, catalog_merged={catalog_loaded})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
