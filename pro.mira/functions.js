// Sandboxed read-only Magpie quota parser & summary generator.
// Self-contained ES module: zero imports, zero network access, strict allowlist sanitization.

function toNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const cleaned = v.trim().replace(/^[$¥€£]+/, '').replace(/,/g, '').replace(/%$/, '');
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function safeStr(v, maxLen) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.slice(0, maxLen || 160);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function round1(n) {
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function computeWindowMetrics(rawWin) {
  const w = rawWin && typeof rawWin === 'object' ? rawWin : {};
  const name = safeStr(w.name || 'Quota', 80);
  const used = toNum(w.used);
  const remaining = toNum(w.remaining);
  const limit = toNum(w.limit);
  const amount = toNum(w.amount);
  const unit = safeStr(w.unit, 32);
  const display = safeStr(w.display, 120);
  const resetsAt = safeStr(w.resetsAt, 64) || null;

  // Magpie `/v1/magpie/quotas` reports `used` and `remaining` as percentages (0..100, summing to ~100),
  // while `amount` (used count) and `limit` (total count) are raw credit/token counts when available.
  let remainPct = null;
  if (
    remaining !== null &&
    used !== null &&
    remaining >= 0 &&
    remaining <= 100 &&
    used >= 0 &&
    used <= 100 &&
    Math.abs((remaining + used) - 100) <= 2.5
  ) {
    remainPct = round1(remaining);
  } else if (limit === null && remaining !== null && remaining >= 0 && remaining <= 100) {
    remainPct = round1(remaining);
  } else if (limit === null && used !== null && used >= 0 && used <= 100) {
    remainPct = round1(100 - used);
  } else if (amount !== null && limit !== null && limit > 0) {
    remainPct = round1(((limit - amount) / limit) * 100);
  } else if (remaining !== null && limit !== null && limit > 0) {
    remainPct = round1((remaining / limit) * 100);
  } else if (used !== null && limit !== null && limit > 0) {
    remainPct = round1(((limit - used) / limit) * 100);
  } else if (remaining !== null && used !== null && (remaining + used) > 0) {
    remainPct = round1((remaining / (remaining + used)) * 100);
  } else if (remaining !== null && remaining <= 0) {
    remainPct = 0;
  }

  let status = 'ok';
  if (remainPct !== null) {
    if (remainPct <= 0) status = 'exhausted';
    else if (remainPct < 25) status = 'low';
  }

  return {
    name,
    used,
    remaining,
    limit,
    amount,
    unit,
    display,
    resetsAt,
    remainPct,
    status,
  };
}

function sanitizeProvider(rawItem) {
  const item = rawItem && typeof rawItem === 'object' ? rawItem : {};
  const provider = safeStr(item.provider, 120).trim();
  const name = safeStr(item.name || provider || 'Unknown', 120).trim();
  const kind = safeStr(item.kind, 60).trim();
  const plan = safeStr(item.plan, 80).trim() || null;
  const balance = item.balance !== undefined && item.balance !== null && (typeof item.balance === 'number' || typeof item.balance === 'string')
    ? item.balance
    : null;
  const readAt = safeStr(item.readAt, 64) || null;
  const until = safeStr(item.until, 64) || null;
  const renew = safeStr(item.renew, 64) || null;
  const lastServedAt = safeStr(item.lastServedAt, 64) || null;
  const last = Boolean(item.last);

  const rawWindows = Array.isArray(item.windows) ? item.windows : [];
  const windows = [];
  for (let i = 0; i < rawWindows.length; i++) {
    if (rawWindows[i] && typeof rawWindows[i] === 'object') {
      windows.push(computeWindowMetrics(rawWindows[i]));
    }
  }

  const rawModels = Array.isArray(item.models) ? item.models : [];
  const models = [];
  for (let j = 0; j < rawModels.length; j++) {
    const m = rawModels[j];
    if (typeof m === 'string' && m.trim()) {
      models.push({ id: m.trim().slice(0, 120), displayName: m.trim().slice(0, 100) });
    } else if (m && typeof m === 'object') {
      const mid = safeStr(m.id, 120).trim();
      const dname = safeStr(m.displayName || mid, 100).trim();
      if (mid || dname) models.push({ id: mid || dname, displayName: dname || mid });
    }
  }

  let minRemainPct = null;
  let status = 'ok';
  for (let k = 0; k < windows.length; k++) {
    const p = windows[k].remainPct;
    if (p !== null && (minRemainPct === null || p < minRemainPct)) {
      minRemainPct = p;
    }
  }
  const balNum = toNum(balance);
  if (minRemainPct !== null) {
    if (minRemainPct <= 0) status = 'exhausted';
    else if (minRemainPct < 25) status = 'low';
  } else if (balNum !== null && balNum <= 0) {
    status = 'exhausted';
  }

  return {
    provider,
    name,
    kind,
    plan,
    balance,
    readAt,
    until,
    renew,
    lastServedAt,
    last,
    windows,
    models,
    minRemainPct,
    status,
  };
}

export function analyzeQuotasText(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) {
    return {
      ok: false,
      error: 'Empty snapshot',
      providers: [],
      stats: { total: 0, ok: 0, low: 0, exhausted: 0, modelCount: 0 },
      message: 'Magpie 额度快照为空，请先运行抓取脚本生成 _magpie_quotas.json',
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(txt);
  } catch (err) {
    return {
      ok: false,
      error: 'Invalid JSON',
      providers: [],
      stats: { total: 0, ok: 0, low: 0, exhausted: 0, modelCount: 0 },
      message: 'Magpie 额度快照 JSON 解析失败',
    };
  }

  if (parsed && !Array.isArray(parsed) && typeof parsed === 'object' && parsed.ok === false && parsed.error) {
    return {
      ok: false,
      error: safeStr(parsed.error, 200) || 'Snapshot error',
      providers: [],
      stats: { total: 0, ok: 0, low: 0, exhausted: 0, modelCount: 0 },
      message: `Magpie 额度获取失败：${safeStr(parsed.error, 200)}`,
    };
  }

  let rawList = null;
  let fetchedAt = null;
  let fetchedTs = null;
  let latencyMs = null;
  let catalogMerged = false;

  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.providers)) rawList = parsed.providers;
    else if (Array.isArray(parsed.data)) rawList = parsed.data;
    else if (Array.isArray(parsed.items)) rawList = parsed.items;
    fetchedAt = safeStr(parsed.fetchedAt || parsed.fetched_at, 64) || null;
    fetchedTs = toNum(parsed.fetchedTs !== undefined ? parsed.fetchedTs : parsed.fetched_ts);
    latencyMs = toNum(parsed.latencyMs !== undefined ? parsed.latencyMs : parsed.latency_ms);
    catalogMerged = Boolean(parsed.catalogMerged);
  }

  if (!Array.isArray(rawList)) {
    return {
      ok: false,
      error: 'Missing providers/data array',
      providers: [],
      stats: { total: 0, ok: 0, low: 0, exhausted: 0, modelCount: 0 },
      message: '未在 JSON 中找到 providers 或 data 数组',
    };
  }

  const providers = [];
  let okCount = 0;
  let lowCount = 0;
  let exhaustedCount = 0;
  let modelCount = 0;

  for (let i = 0; i < rawList.length; i++) {
    if (!rawList[i] || typeof rawList[i] !== 'object') continue;
    const p = sanitizeProvider(rawList[i]);
    providers.push(p);
    if (p.status === 'exhausted') exhaustedCount++;
    else if (p.status === 'low') lowCount++;
    else okCount++;
    modelCount += p.models.length;
  }

  const rank = { exhausted: 0, low: 1, ok: 2 };
  providers.sort(function (a, b) {
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    const pa = a.minRemainPct === null ? 999 : a.minRemainPct;
    const pb = b.minRemainPct === null ? 999 : b.minRemainPct;
    if (pa !== pb) return pa - pb;
    if (a.last !== b.last) return a.last ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const stats = {
    total: providers.length,
    ok: okCount,
    low: lowCount,
    exhausted: exhaustedCount,
    modelCount,
  };

  const parts = [`共 ${stats.total} 个 Magpie 渠道`];
  if (stats.exhausted > 0) parts.push(`耗尽 ${stats.exhausted}`);
  if (stats.low > 0) parts.push(`偏紧 ${stats.low}`);
  parts.push(`正常 ${stats.ok}`);
  if (stats.modelCount > 0) parts.push(`关联 ${stats.modelCount} 个模型`);

  return {
    ok: true,
    fetchedAt,
    fetchedTs,
    latencyMs,
    catalogMerged,
    providers,
    stats,
    message: `[Magpie 额度快照] ${parts.join(' · ')}`,
  };
}

export async function summarizeQuotas(args, ctx) {
  if (!args || !args.handle || !ctx || !ctx.artifact) {
    return { message: '未收到有效快照文件句柄' };
  }
  const file = await ctx.artifact.text(args.handle);
  const text = (file && file.text) || '';
  return analyzeQuotasText(text);
}

export async function pingToggleRaw() {
  return { message: '已发送 Magpie 额度看板视图/源码切换指令' };
}
