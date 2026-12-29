#!/usr/bin/env node
/**
 * magpie-quota-mcp.mjs — Zero-dependency read-only MCP stdio service for Magpie Quota Viewer.
 *
 * Strictly read-only, zero disk writes, zero child processes, loopback-only (127.0.0.1 / localhost / ::1).
 * Exposes a single read-only tool `get_quotas` for Mira's `space.service.call("magpie", "get_quotas", {})`
 * so desktop, web, and phone surfaces can refresh local Magpie quotas in one tap without burning agent tokens.
 * JSON-RPC responses are correlated by `id` and may complete out of arrival order (bounded concurrency, no HOL blocking).
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SERVICE_VERSION = '0.1.0';
export const DEFAULT_URL = 'http://127.0.0.1:3425';
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_RPC_BUFFER_BYTES = 1024 * 1024;
export const MAX_PROVIDERS = 200;
export const MAX_WINDOWS_PER_PROVIDER = 20;
export const MAX_MODELS_PER_PROVIDER = 100;
export const MAX_IN_FLIGHT_REQUESTS = 16;
export const DEFAULT_TIMEOUT_MS = 5000;
export const MAX_TIMEOUT_MS = 15000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const ALLOWED_TOOL_ARG_KEYS = new Set(['url', 'includeCatalog', 'timeoutMs']);
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const SAFE_PATH_RE = /^(\/[A-Za-z0-9._-]+)*$/;

function safeText(val, maxLen = 160) {
  if (typeof val === 'string') return val.slice(0, maxLen);
  if (typeof val === 'number') return Number.isFinite(val) ? String(val).slice(0, maxLen) : '';
  if (typeof val === 'boolean') return String(val);
  return '';
}

export function isLoopbackHost(host) {
  const h = safeText(host, 256).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK_HOSTS.has(h);
}

export function normalizeLoopbackBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 512) return null;
  const trimmed = rawUrl.trim();
  if (/[\x00-\x1f\x7f%\\]/.test(trimmed)) return null;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, ''))) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (!isLoopbackHost(parsed.hostname)) return null;
  if (parsed.port) {
    const pnum = Number(parsed.port);
    if (!Number.isInteger(pnum) || pnum < 1 || pnum > 65535) return null;
  }
  let pathname = (parsed.pathname || '').replace(/\/+$/, '');
  if (pathname) {
    // Reject any percent-encoded characters (such as %2f / %5c / %2e) or traversal segments
    if (pathname.includes('%') || !SAFE_PATH_RE.test(pathname)) return null;
    if (pathname.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  }
  if (pathname.endsWith('/v1')) {
    pathname = pathname.slice(0, -3);
  }
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const portPart = parsed.port ? `:${parsed.port}` : '';
  const hostPart = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost;
  return `${proto}//${hostPart}${portPart}${pathname}`;
}

/**
 * Read ONLY the configured Magpie loopback URL from ~/.mirasim/setting.json.
 * Never reads, logs, or forwards any key/token/secret fields.
 */
export function discoverMagpieLoopbackUrl(settingPath = path.join(os.homedir(), '.mirasim', 'setting.json')) {
  try {
    if (!fs.existsSync(settingPath)) return null;
    const raw = JSON.parse(fs.readFileSync(settingPath, 'utf8'));
    const providers = raw && typeof raw === 'object' && raw.models && typeof raw.models === 'object'
      ? raw.models.providers
      : null;
    if (!providers || typeof providers !== 'object') return null;

    for (const entry of Object.values(providers)) {
      if (!entry || typeof entry !== 'object') continue;
      const origin = safeText(entry.origin, 60).trim().toLowerCase();
      const live = safeText(entry.live, 60).trim().toLowerCase();
      const name = safeText(entry.name, 60).trim().toLowerCase();
      if (origin !== 'magpie' && live !== 'magpie' && name !== 'magpie') continue;

      const wire = entry.wire && typeof entry.wire === 'object' ? entry.wire : null;
      const candidates = [
        entry.baseURL,
        wire ? wire.anthropicBaseURL : null,
        wire ? wire.openaiBaseURL : null,
      ];
      for (const cand of candidates) {
        const norm = normalizeLoopbackBaseUrl(cand);
        if (norm) return norm;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function safeScalar(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') return val.slice(0, 200);
  return null;
}

/**
 * Strict allowlist sanitizer: strips email, pin, actions, tokens, keys, and any unknown fields.
 */
export function sanitizeMagpieItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const cleaned = [];
  for (const item of rawItems) {
    if (cleaned.length >= MAX_PROVIDERS) break;
    if (!item || typeof item !== 'object') continue;
    const wins = [];
    if (Array.isArray(item.windows)) {
      for (const w of item.windows) {
        if (wins.length >= MAX_WINDOWS_PER_PROVIDER) break;
        if (!w || typeof w !== 'object') continue;
        wins.push({
          name: safeText(w.name, 80),
          used: safeScalar(w.used),
          remaining: safeScalar(w.remaining),
          limit: safeScalar(w.limit),
          amount: safeScalar(w.amount),
          unit: safeScalar(w.unit),
          display: safeScalar(w.display),
          resetsAt: safeScalar(w.resetsAt),
        });
      }
    }
    const providerId = safeText(item.provider, 120).trim();
    const displayName = safeText(item.name, 120).trim() || providerId || 'Unknown';
    cleaned.push({
      provider: providerId,
      name: displayName,
      kind: safeText(item.kind, 60).trim(),
      plan: safeScalar(item.plan),
      balance: safeScalar(item.balance),
      readAt: safeScalar(item.readAt),
      until: safeScalar(item.until),
      renew: safeScalar(item.renew),
      lastServedAt: safeScalar(item.lastServedAt),
      last: Boolean(item.last),
      windows: wins,
      models: [],
    });
  }
  return cleaned;
}

export function loadCatalogModels(catalogPath = path.join(os.homedir(), '.mirasim', 'magpie-catalog.json')) {
  const grouped = new Map();
  const seen = new Map();
  try {
    if (!fs.existsSync(catalogPath)) return { grouped, loaded: false };
    const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const models = raw && typeof raw === 'object' && Array.isArray(raw.models) ? raw.models : null;
    if (!models) return { grouped, loaded: false };

    for (const m of models) {
      if (!m || typeof m !== 'object') continue;
      const mid = safeText(m.id, 120).trim();
      let prov = safeText(m.provider, 120).trim();
      if (!prov && mid.includes('/')) {
        prov = mid.split('/', 1)[0].trim();
      }
      if (!prov || !mid) continue;
      const key = prov.toLowerCase();
      const slashIdx = mid.indexOf('/');
      const fallbackDisp = slashIdx >= 0 ? mid.slice(slashIdx + 1) : mid;
      const disp = (safeText(m.displayName, 100).trim() || fallbackDisp).slice(0, 100);
      if (!grouped.has(key)) {
        grouped.set(key, []);
        seen.set(key, new Set());
      }
      const seenSet = seen.get(key);
      if (!seenSet.has(mid) && grouped.get(key).length < MAX_MODELS_PER_PROVIDER) {
        seenSet.add(mid);
        grouped.get(key).push({ id: mid.slice(0, 120), displayName: disp });
      }
    }
    return { grouped, loaded: true };
  } catch {
    return { grouped: new Map(), loaded: false };
  }
}

export function attachCatalogModels(items, grouped) {
  for (const item of items) {
    const cands = [
      String(item.provider || '').trim().toLowerCase(),
      String(item.name || '').trim().toLowerCase(),
    ];
    let matched = [];
    for (const c of cands) {
      if (c && grouped.has(c)) {
        matched = grouped.get(c).slice();
        break;
      }
    }
    item.models = matched;
  }
  return items;
}

export function fetchLoopbackQuotas(baseUrl, options = {}) {
  const normBase = normalizeLoopbackBaseUrl(baseUrl);
  if (!normBase) {
    return Promise.reject(
      new Error('Refused non-loopback or invalid Magpie URL. Only loopback hosts (127.0.0.1, localhost, ::1) are allowed.')
    );
  }
  const timeoutMs = Math.max(500, Math.min(MAX_TIMEOUT_MS, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
  const target = new URL(`${normBase}/v1/magpie/quotas`);
  const mod = target.protocol === 'https:' ? https : http;

  const headers = {
    Accept: 'application/json',
    'User-Agent': `MagpieQuotaViewerMCP/${SERVICE_VERSION}`,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let settled = false;
    let deadlineTimer = null;
    const done = (err, res) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (err) reject(err);
      else resolve(res);
    };

    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          try {
            totalBytes += chunk.length;
            if (totalBytes > MAX_BODY_BYTES) {
              req.destroy();
              done(new Error(`Magpie response exceeded ${MAX_BODY_BYTES} bytes limit`));
              return;
            }
            chunks.push(chunk);
          } catch (err) {
            done(err);
          }
        });
        res.on('end', () => {
          try {
            const latencyMs = Math.max(0, Date.now() - t0);
            const status = res.statusCode || 0;
            if (status === 401 || status === 403) {
              done(new Error(`Magpie rejected authentication (HTTP ${status}). Set MAGPIE_API_KEY if loopback auth is enabled.`));
              return;
            }
            if (status !== 200) {
              done(new Error(`Magpie returned HTTP ${status} for /v1/magpie/quotas`));
              return;
            }
            let payload;
            try {
              payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              done(new Error('Invalid JSON response from local Magpie endpoint'));
              return;
            }
            const rawList = Array.isArray(payload)
              ? payload
              : (payload && typeof payload === 'object' && Array.isArray(payload.data) ? payload.data : null);
            if (!rawList) {
              done(new Error('Unexpected response schema from /v1/magpie/quotas (expected {data: [...]})'));
              return;
            }
            done(null, { items: sanitizeMagpieItems(rawList), latencyMs });
          } catch (err) {
            done(err instanceof Error ? err : new Error(safeText(err, 200) || 'Failed to parse Magpie response'));
          }
        });
        res.on('error', (err) => done(err));
      }
    );

    // Total wall-clock deadline (guards against slow-drip responses; unref avoids blocking graceful EOF exit)
    deadlineTimer = setTimeout(() => {
      req.destroy();
      done(new Error(`Magpie loopback request exceeded total timeout of ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof deadlineTimer.unref === 'function') {
      deadlineTimer.unref();
    }

    req.on('timeout', () => {
      req.destroy();
      done(new Error(`Magpie loopback request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      done(new Error(`Cannot reach local Magpie at ${normBase}: ${err.message}`));
    });
    req.end();
  });
}

export function validateGetQuotasArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new TypeError('Tool arguments must be a JSON object.');
  }
  const validated = {};
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_TOOL_ARG_KEYS.has(key)) {
      throw new TypeError(`Unexpected argument not declared in schema: ${safeText(key, 80)}`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(rawArgs, 'url') && rawArgs.url !== undefined) {
    if (typeof rawArgs.url !== 'string' || !rawArgs.url.trim()) {
      throw new TypeError('Argument "url" must be a non-empty loopback URL string.');
    }
    const norm = normalizeLoopbackBaseUrl(rawArgs.url);
    if (!norm) {
      throw new Error('Invalid or non-loopback url argument. Only 127.0.0.1 / localhost / ::1 are permitted.');
    }
    validated.url = norm;
  }
  if (Object.prototype.hasOwnProperty.call(rawArgs, 'includeCatalog') && rawArgs.includeCatalog !== undefined) {
    if (typeof rawArgs.includeCatalog !== 'boolean') {
      throw new TypeError('Argument "includeCatalog" must be a boolean.');
    }
    validated.includeCatalog = rawArgs.includeCatalog;
  }
  if (Object.prototype.hasOwnProperty.call(rawArgs, 'timeoutMs') && rawArgs.timeoutMs !== undefined) {
    if (typeof rawArgs.timeoutMs !== 'number' || !Number.isFinite(rawArgs.timeoutMs)) {
      throw new TypeError('Argument "timeoutMs" must be a finite number.');
    }
    if (rawArgs.timeoutMs < 500 || rawArgs.timeoutMs > MAX_TIMEOUT_MS) {
      throw new TypeError(`Argument "timeoutMs" must be between 500 and ${MAX_TIMEOUT_MS}.`);
    }
    validated.timeoutMs = rawArgs.timeoutMs;
  }
  return validated;
}

export async function getQuotasSnapshot(args = {}, env = process.env, internalPaths = null) {
  const input = validateGetQuotasArgs(args);
  const overrides = internalPaths && typeof internalPaths === 'object' ? internalPaths : {};
  const settingPath = typeof overrides.miraSettingPath === 'string' && overrides.miraSettingPath.trim()
    ? overrides.miraSettingPath.trim()
    : path.join(os.homedir(), '.mirasim', 'setting.json');

  let configuredBase = null;
  if (typeof env.MAGPIE_URL === 'string' && env.MAGPIE_URL.trim()) {
    configuredBase = normalizeLoopbackBaseUrl(env.MAGPIE_URL);
    if (!configuredBase && !input.url) {
      throw new Error('Invalid or non-loopback MAGPIE_URL environment variable.');
    }
  } else {
    configuredBase = discoverMagpieLoopbackUrl(settingPath) || DEFAULT_URL;
  }

  const baseUrl = input.url || configuredBase;
  // Never forward MAGPIE_API_KEY to a caller-overridden loopback origin that differs from the configured origin
  const sameOriginAsConfigured = Boolean(
    configuredBase && new URL(baseUrl).origin === new URL(configuredBase).origin
  );
  const apiKey = sameOriginAsConfigured && typeof env.MAGPIE_API_KEY === 'string'
    ? env.MAGPIE_API_KEY.trim()
    : '';
  const { items, latencyMs } = await fetchLoopbackQuotas(baseUrl, {
    timeoutMs: input.timeoutMs || DEFAULT_TIMEOUT_MS,
    apiKey,
  });

  let catalogMerged = false;
  if (input.includeCatalog !== false) {
    const catPath = typeof overrides.catalogPath === 'string' && overrides.catalogPath.trim()
      ? overrides.catalogPath.trim()
      : path.join(os.homedir(), '.mirasim', 'magpie-catalog.json');
    const { grouped, loaded } = loadCatalogModels(catPath);
    if (loaded) {
      attachCatalogModels(items, grouped);
      catalogMerged = true;
    }
  }

  const nowMs = Date.now();
  return {
    schemaVersion: '1.0',
    source: 'magpie-local-service',
    fetchedAt: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    fetchedTs: Math.floor(nowMs / 1000),
    latencyMs,
    catalogMerged,
    providers: items,
  };
}

const TOOL_DEFINITION = {
  name: 'get_quotas',
  title: 'Read local Magpie quotas',
  description: 'Read-only query to local loopback Magpie (/v1/magpie/quotas), merged with ~/.mirasim/magpie-catalog.json and allowlist-sanitized.',
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Optional loopback Magpie base URL override (127.0.0.1 / localhost / ::1 only).',
      },
      includeCatalog: {
        type: 'boolean',
        description: 'Whether to merge model display names from ~/.mirasim/magpie-catalog.json (default true).',
      },
      timeoutMs: {
        type: 'number',
        description: 'Request timeout in milliseconds (500-15000, default 5000).',
      },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request: expected JSON object' },
    };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const id = hasId ? msg.id : null;
  const method = msg.method;
  if (typeof method !== 'string' || !method) {
    return hasId
      ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: method must be a non-empty string' } }
      : null;
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : {};

  if (method === 'initialize') {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2024-11-05';
    return hasId
      ? {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: 'magpie-quota-mcp',
              version: SERVICE_VERSION,
            },
          },
        }
      : null;
  }

  if (method === 'ping') {
    return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
  }

  if (method === 'tools/list') {
    return hasId
      ? {
          jsonrpc: '2.0',
          id,
          result: { tools: [TOOL_DEFINITION] },
        }
      : null;
  }

  if (method === 'tools/call') {
    if (!hasId) return null;
    if (msg.params !== undefined && (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params))) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: expected object' },
      };
    }
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (toolName !== 'get_quotas') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown or unauthorized tool: ${safeText(toolName, 80)}` },
      };
    }
    let validatedArgs;
    try {
      validatedArgs = validateGetQuotasArgs(params.arguments);
    } catch (err) {
      if (err instanceof TypeError) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: err.message },
        };
      }
      const errObj = { ok: false, error: err && err.message ? err.message : safeText(err, 200) };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(errObj) }],
          structuredContent: errObj,
          isError: true,
        },
      };
    }
    try {
      const snapshot = await getQuotasSnapshot(validatedArgs);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(snapshot) }],
          structuredContent: snapshot,
          isError: false,
        },
      };
    } catch (err) {
      const errObj = { ok: false, error: err && err.message ? err.message : safeText(err, 200) };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(errObj) }],
          structuredContent: errObj,
          isError: true,
        },
      };
    }
  }

  if (!hasId) return null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${safeText(method, 80)}` },
  };
}

export function startStdioServer(input = process.stdin, output = process.stdout) {
  let buf = Buffer.alloc(0);
  let outputClosed = false;
  let inFlight = 0;
  const waitQueue = [];
  if (typeof output.on === 'function') {
    output.on('error', () => { outputClosed = true; });
  }

  function writeMessage(obj, reqFraming = 'ndjson') {
    if (outputClosed) return;
    try {
      const body = JSON.stringify(obj);
      if (reqFraming === 'lsp') {
        const payload = Buffer.from(body, 'utf8');
        output.write(`Content-Length: ${payload.length}\r\n\r\n`);
        output.write(payload);
      } else {
        output.write(`${body}\n`);
      }
    } catch {
      outputClosed = true;
    }
  }

  // Bounded concurrent dispatch (max MAX_IN_FLIGHT_REQUESTS) without head-of-line blocking:
  // JSON-RPC responses are matched by `id` and may complete out of arrival order.
  async function dispatchRaw(rawStr, reqFraming) {
    let parsed;
    try {
      parsed = JSON.parse(rawStr);
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      }, reqFraming);
      return;
    }
    try {
      const resp = await handleJsonRpcMessage(parsed);
      if (resp) writeMessage(resp, reqFraming);
    } catch (err) {
      writeMessage({
        jsonrpc: '2.0',
        id: parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'id') ? parsed.id : null,
        error: { code: -32603, message: `Internal error: ${err && err.message ? safeText(err.message, 200) : safeText(err, 200)}` },
      }, reqFraming);
    }
  }

  function scheduleDispatch(rawStr, reqFraming) {
    const run = () => {
      inFlight++;
      dispatchRaw(rawStr, reqFraming).finally(() => {
        inFlight--;
        if (waitQueue.length > 0) {
          const next = waitQueue.shift();
          next();
        }
      });
    };
    if (inFlight < MAX_IN_FLIGHT_REQUESTS) run();
    else waitQueue.push(run);
  }

  function drainBuffer() {
    while (buf.length > 0) {
      if (buf.length > MAX_RPC_BUFFER_BYTES) {
        buf = Buffer.alloc(0);
        writeMessage({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `Request frame exceeded ${MAX_RPC_BUFFER_BYTES} bytes limit` },
        }, 'ndjson');
        break;
      }
      // Skip leading CR/LF whitespace between frames
      let start = 0;
      while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
      if (start > 0) buf = buf.subarray(start);
      if (buf.length === 0) break;

      // Detect Content-Length framed message
      const headPreview = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii');
      if (/^Content-Length:/i.test(headPreview)) {
        const sepIdx = buf.indexOf('\r\n\r\n');
        const altSepIdx = sepIdx === -1 ? buf.indexOf('\n\n') : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : altSepIdx;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) break;
        const headerText = buf.subarray(0, headerEnd).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!m) {
          buf = buf.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = parseInt(m[1], 10);
        if (!Number.isSafeInteger(contentLen) || contentLen <= 0 || contentLen > MAX_RPC_BUFFER_BYTES) {
          buf = Buffer.alloc(0);
          writeMessage({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Content-Length header' },
          }, 'lsp');
          break;
        }
        const bodyStart = headerEnd + sepLen;
        if (buf.length < bodyStart + contentLen) break;
        const bodyStr = buf.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        buf = buf.subarray(bodyStart + contentLen);
        scheduleDispatch(bodyStr, 'lsp');
        continue;
      }

      // Standard MCP stdio newline-delimited JSON
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) break;
      const line = buf.subarray(0, nlIdx).toString('utf8').trim();
      buf = buf.subarray(nlIdx + 1);
      if (!line) continue;
      scheduleDispatch(line, 'ndjson');
    }
  }

  input.on('data', (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    drainBuffer();
  });
  input.on('end', () => {
    const tail = buf.toString('utf8').trim();
    if (tail) {
      buf = Buffer.alloc(0);
      scheduleDispatch(tail, 'ndjson');
    }
  });
}

const isDirectRun = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
);
if (isDirectRun) {
  startStdioServer();
}
