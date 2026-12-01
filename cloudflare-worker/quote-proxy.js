/**
 * StockManager Cloudflare Worker:
 * 1. Real-time TWSE/TPEX intraday quote proxy (GET / or /api/live-quotes?symbols=2330,0050)
 * 2. Invite-code-protected Cloud Sync backed by Cloudflare KV (GET/PUT /api/sync)
 *
 * Required Worker bindings (configured privately in Cloudflare, never committed to Git):
 * - KV Namespace: STOCK_SYNC_KV
 * - Secret Text:  INVITE_CODES_JSON  (e.g. {"<secret-code>": "shane", "<friend-code>": "friend1"})
 */

function parseFirstValidNumber(...candidates) {
  for (const val of candidates) {
    if (val === null || val === undefined) continue;
    const str = String(val).trim();
    if (!str || str === '-') continue;
    const num = parseFloat(str.split('_')[0]);
    if (!Number.isNaN(num) && num > 0) return num;
  }
  return null;
}

function getCorsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Invite-Code',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Content-Type': 'application/json; charset=utf-8',
  };
}

function authenticateInviteCode(request, env) {
  const code = (request.headers.get('X-Invite-Code') || '').trim();
  if (!code || !env || !env.INVITE_CODES_JSON) return null;
  try {
    const map = JSON.parse(env.INVITE_CODES_JSON);
    if (!map || typeof map !== 'object') return null;
    if (Object.prototype.hasOwnProperty.call(map, code)) {
      const userId = String(map[code] || '').trim();
      if (/^[a-zA-Z0-9._-]{1,40}$/.test(userId)) return userId;
    }
  } catch (err) {
    console.error(JSON.stringify({ event: 'invite_secret_parse_error', error: String(err) }));
  }
  return null;
}

function sanitizeSyncPayload(body) {
  const rawHoldings = Array.isArray(body?.holdings) ? body.holdings : [];
  const holdings = [];
  for (const item of rawHoldings.slice(0, 200)) {
    const symbol = String(item?.symbol || '').trim().toUpperCase().slice(0, 12);
    const buyPrice = Number(item?.buyPrice);
    const shares = Math.floor(Number(item?.shares));
    if (symbol && Number.isFinite(buyPrice) && buyPrice > 0 && Number.isFinite(shares) && shares > 0) {
      const entry = { symbol, buyPrice: Number(buyPrice.toFixed(2)), shares };
      const tp = Number(item?.targetProfitPct);
      if (Number.isFinite(tp) && tp > 0 && tp <= 1000) {
        entry.targetProfitPct = Number(tp.toFixed(1));
      }
      holdings.push(entry);
    }
  }

  const rawWatchlist = Array.isArray(body?.watchlist) ? body.watchlist : [];
  const watchlist = [...new Set(
    rawWatchlist
      .slice(0, 200)
      .map(s => String(s || '').trim().toUpperCase().slice(0, 12))
      .filter(Boolean)
  )];

  const rawRealized = Array.isArray(body?.realizedLogs) ? body.realizedLogs : [];
  const realizedLogs = [];
  const seenLogIds = new Set();
  for (const item of rawRealized.slice(0, 500)) {
    const symbol = String(item?.symbol || '').trim().toUpperCase().slice(0, 12);
    const shares = Math.floor(Number(item?.shares));
    const buyPrice = Number(item?.buyPrice);
    const sellPrice = Number(item?.sellPrice);
    if (!symbol || !Number.isFinite(shares) || shares <= 0 || !Number.isFinite(buyPrice) || buyPrice <= 0 || !Number.isFinite(sellPrice) || sellPrice <= 0) {
      continue;
    }
    const id = String(item?.id || `${symbol}-${shares}-${sellPrice}-${realizedLogs.length}`).trim().slice(0, 64);
    if (seenLogIds.has(id)) continue;
    seenLogIds.add(id);
    const date = String(item?.date || '').trim().slice(0, 20);
    const name = String(item?.name || symbol).trim().slice(0, 40);
    const taxRate = item?.taxRate === 0.001 ? 0.001 : 0.003;
    const gross = sellPrice * shares;
    const fee = Number.isFinite(Number(item?.fee)) && Number(item?.fee) >= 0
      ? Math.round(Number(item.fee))
      : Math.max(1, Math.floor(gross * 0.001425 * 0.3));
    const tax = Number.isFinite(Number(item?.tax)) && Number(item?.tax) >= 0
      ? Math.round(Number(item.tax))
      : Math.floor(gross * taxRate);
    const netProceeds = Number.isFinite(Number(item?.netProceeds))
      ? Number(Number(item.netProceeds).toFixed(2))
      : Number((gross - fee - tax).toFixed(2));
    const realizedPL = Number.isFinite(Number(item?.realizedPL))
      ? Number(Number(item.realizedPL).toFixed(2))
      : Number((netProceeds - (buyPrice * shares)).toFixed(2));
    realizedLogs.push({
      id,
      date,
      symbol,
      name,
      shares,
      buyPrice: Number(buyPrice.toFixed(2)),
      sellPrice: Number(sellPrice.toFixed(2)),
      fee,
      tax,
      taxRate,
      netProceeds,
      realizedPL,
    });
  }

  const theme = body?.theme === 'dark' ? 'dark' : 'light';
  const lang = body?.lang === 'en' ? 'en' : 'zh';
  const username = String(body?.username || '').trim().slice(0, 40);

  return {
    holdings,
    watchlist,
    realizedLogs,
    theme,
    lang,
    username,
    updatedAt: Date.now(),
  };
}

async function handleSync(request, env, corsHeaders) {
  if (!env || !env.STOCK_SYNC_KV) {
    return new Response(JSON.stringify({ ok: false, error: 'SYNC_STORAGE_NOT_CONFIGURED' }), {
      status: 503,
      headers: corsHeaders,
    });
  }

  const userId = authenticateInviteCode(request, env);
  if (!userId) {
    console.warn(JSON.stringify({ event: 'sync_auth_failed', method: request.method }));
    return new Response(JSON.stringify({ ok: false, error: 'INVALID_INVITE_CODE' }), {
      status: 401,
      headers: corsHeaders,
    });
  }

  const kvKey = `user:${userId}`;

  if (request.method === 'GET') {
    const raw = await env.STOCK_SYNC_KV.get(kvKey);
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); } catch { data = null; }
    }
    console.log(JSON.stringify({ event: 'sync_get', userId, hasData: Boolean(data) }));
    return new Response(JSON.stringify({ ok: true, userId, data }), {
      status: 200,
      headers: corsHeaders,
    });
  }

  if (request.method === 'PUT') {
    const text = await request.text();
    if (text.length > 262144) {
      return new Response(JSON.stringify({ ok: false, error: 'PAYLOAD_TOO_LARGE' }), {
        status: 413,
        headers: corsHeaders,
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return new Response(JSON.stringify({ ok: false, error: 'INVALID_JSON' }), {
        status: 400,
        headers: corsHeaders,
      });
    }

    const sanitized = sanitizeSyncPayload(parsed);
    await env.STOCK_SYNC_KV.put(kvKey, JSON.stringify(sanitized));
    console.log(JSON.stringify({
      event: 'sync_put',
      userId,
      holdingsCount: sanitized.holdings.length,
      watchlistCount: sanitized.watchlist.length,
      realizedLogsCount: sanitized.realizedLogs.length,
    }));
    return new Response(JSON.stringify({ ok: true, userId, updatedAt: sanitized.updatedAt }), {
      status: 200,
      headers: corsHeaders,
    });
  }

  return new Response(JSON.stringify({ ok: false, error: 'METHOD_NOT_ALLOWED' }), {
    status: 405,
    headers: corsHeaders,
  });
}

async function handleLiveQuotes(url, corsHeaders) {
  const raw = url.searchParams.get('symbols') || '';
  const symbols = [...new Set(
    raw.split(',')
      .map(s => s.trim().toUpperCase())
      .filter(s => /^[0-9A-Z]{4,6}$/.test(s))
  )].slice(0, 50);

  const quotes = {};
  const chunkSize = 25;
  for (let i = 0; i < symbols.length; i += chunkSize) {
    const chunk = symbols.slice(i, i + chunkSize);
    const exCh = chunk.flatMap(sym => [`tse_${sym}.tw`, `otc_${sym}.tw`]).join('|');
    const misUrl = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0&_=${Date.now()}`;
    try {
      const res = await fetch(misUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': 'https://mis.twse.com.tw/stock/fibest.jsp',
          'Accept': 'application/json, text/plain, */*',
        },
      });
      if (!res.ok) continue;
      const data = await res.json();
      for (const item of (data.msgArray || [])) {
        const sym = String(item.c || '').trim();
        if (!sym) continue;
        const current = parseFirstValidNumber(item.z, item.trade && item.trade.z, item.pz, item.b, item.a, item.y);
        const prevClose = parseFirstValidNumber(item.y) ?? current;
        if (current === null) continue;
        quotes[sym] = {
          current,
          prevClose,
          name: item.n || sym,
          type: item.ex === 'otc' ? 'otc' : 'tse',
          tradeTime: (item.trade && item.trade.t) || item.t || '',
          confidence: 'LIVE (TWSE 即時)',
        };
      }
    } catch (err) {
      console.warn(JSON.stringify({ event: 'twse_mis_error', error: String(err) }));
    }
  }

  const missing = symbols.filter(s => !quotes[s]);
  for (const sym of missing) {
    for (const suffix of ['TW', 'TWO']) {
      try {
        const yRes = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}.${suffix}?interval=1m&range=1d`, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        if (!yRes.ok) continue;
        const yJson = await yRes.json();
        const meta = yJson?.chart?.result?.[0]?.meta;
        if (meta && typeof meta.regularMarketPrice === 'number') {
          quotes[sym] = {
            current: meta.regularMarketPrice,
            prevClose: meta.chartPreviousClose ?? meta.regularMarketPrice,
            name: sym,
            type: suffix === 'TWO' ? 'otc' : 'tse',
            tradeTime: meta.regularMarketTime
              ? new Date(meta.regularMarketTime * 1000).toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false })
              : '',
            confidence: 'LIVE (Yahoo)',
          };
          break;
        }
      } catch (err) {
        console.warn(JSON.stringify({ event: 'yahoo_fallback_error', symbol: sym, error: String(err) }));
      }
    }
  }

  const timestamp = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
  console.log(JSON.stringify({ event: 'live_quotes_served', requested: symbols.length, returned: Object.keys(quotes).length }));
  return new Response(JSON.stringify({ timestamp, source: 'TWSE_MIS', quotes }), {
    status: 200,
    headers: corsHeaders,
  });
}

export default {
  async fetch(request, env) {
    const corsHeaders = getCorsHeaders();
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    if (url.pathname === '/api/sync') {
      return handleSync(request, env, corsHeaders);
    }

    return handleLiveQuotes(url, corsHeaders);
  },
};
