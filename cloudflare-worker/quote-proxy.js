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

function parseOptionalFeeRatePct(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 10) return null;
  return Number(n.toFixed(4));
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
      const hasBuyFee = item?.buyFee !== undefined && item?.buyFee !== null && item?.buyFee !== '';
      const buyFee = Number(item?.buyFee);
      if (hasBuyFee && Number.isFinite(buyFee) && buyFee >= 0 && buyFee <= 100000000) {
        entry.buyFee = Math.round(buyFee);
      }
      const buyFeeRate = parseOptionalFeeRatePct(item?.buyFeeRate);
      if (buyFeeRate !== null) {
        entry.buyFeeRate = buyFeeRate;
      }
      const hasTotalCost = item?.totalCost !== undefined && item?.totalCost !== null && item?.totalCost !== '';
      const totalCost = Number(item?.totalCost);
      if (hasTotalCost && Number.isFinite(totalCost) && totalCost > 0) {
        entry.totalCost = Number(totalCost.toFixed(2));
      }
      const tp = Number(item?.targetProfitPct);
      if (Number.isFinite(tp) && tp > 0 && tp <= 1000) {
        entry.targetProfitPct = Number(tp.toFixed(1));
      }
      const reason = String(item?.reason || '').trim().slice(0, 120);
      if (reason) entry.reason = reason;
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
    const rawGross = sellPrice * shares;
    const grossProceeds = Number.isFinite(Number(item?.grossProceeds)) && Number(item?.grossProceeds) > 0
      ? Number(Number(item.grossProceeds).toFixed(2))
      : Number(rawGross.toFixed(2));
    const buyFeeRate = parseOptionalFeeRatePct(item?.buyFeeRate);
    const sellFeeRate = parseOptionalFeeRatePct(item?.sellFeeRate);
    const rawSellFee = item?.sellFee !== undefined ? item.sellFee : item?.fee;
    const fee = (rawSellFee !== undefined && rawSellFee !== null && rawSellFee !== '' && Number.isFinite(Number(rawSellFee)) && Number(rawSellFee) >= 0)
      ? Math.round(Number(rawSellFee))
      : Math.max(1, Math.floor(grossProceeds * 0.001425 * 0.28 + 1e-9));
    const buyFee = (item?.buyFee !== undefined && item?.buyFee !== null && item?.buyFee !== '' && Number.isFinite(Number(item?.buyFee)) && Number(item.buyFee) >= 0)
      ? Math.round(Number(item.buyFee))
      : 0;
    const tax = (item?.tax !== undefined && item?.tax !== null && item?.tax !== '' && Number.isFinite(Number(item?.tax)) && Number(item.tax) >= 0)
      ? Math.round(Number(item.tax))
      : Math.floor(grossProceeds * taxRate + 1e-9);
    const costBasis = Number.isFinite(Number(item?.costBasis)) && Number(item?.costBasis) > 0
      ? Number(Number(item.costBasis).toFixed(2))
      : Number((buyPrice * shares).toFixed(2));
    const netProceeds = Number.isFinite(Number(item?.netProceeds))
      ? Number(Number(item.netProceeds).toFixed(2))
      : Number((grossProceeds - fee - tax).toFixed(2));
    const realizedPL = Number.isFinite(Number(item?.realizedPL))
      ? Number(Number(item.realizedPL).toFixed(2))
      : Number((netProceeds - costBasis).toFixed(2));
    const totalTradeCost = buyFee + fee + tax;
    const logEntry = {
      id,
      date,
      symbol,
      name,
      shares,
      buyPrice: Number(buyPrice.toFixed(2)),
      sellPrice: Number(sellPrice.toFixed(2)),
      grossProceeds,
      buyFee,
      fee,
      sellFee: fee,
      tax,
      taxRate,
      totalTradeCost,
      costBasis,
      netProceeds,
      realizedPL,
      reason: String(item?.reason || '').trim().slice(0, 120),
    };
    if (buyFeeRate !== null) logEntry.buyFeeRate = buyFeeRate;
    if (sellFeeRate !== null) logEntry.sellFeeRate = sellFeeRate;
    realizedLogs.push(logEntry);
  }

  const rawTradeLogs = Array.isArray(body?.tradeLogs) ? body.tradeLogs : [];
  const tradeLogs = [];
  const seenTradeIds = new Set();
  for (const item of rawTradeLogs.slice(0, 200)) {
    const symbol = String(item?.symbol || '').trim().toUpperCase().slice(0, 12);
    const shares = Math.floor(Number(item?.shares));
    const price = Number(item?.price);
    if (!symbol || !Number.isFinite(shares) || shares <= 0 || !Number.isFinite(price) || price <= 0) continue;
    const action = item?.action === 'sell' ? 'sell' : 'buy';
    const date = String(item?.date || '').trim().slice(0, 20);
    const id = String(item?.id || `${date}-${action}-${symbol}-${shares}-${price}-${tradeLogs.length}`).trim().slice(0, 64);
    if (seenTradeIds.has(id)) continue;
    seenTradeIds.add(id);
    tradeLogs.push({
      id,
      date,
      action,
      symbol,
      name: String(item?.name || symbol).trim().slice(0, 40),
      shares,
      price: Number(price.toFixed(2)),
      costBasis: Number.isFinite(Number(item?.costBasis)) ? Number(Number(item.costBasis).toFixed(2)) : Number((price * shares).toFixed(2)),
      netProceeds: Number.isFinite(Number(item?.netProceeds)) ? Number(Number(item.netProceeds).toFixed(2)) : null,
      realizedPL: Number.isFinite(Number(item?.realizedPL)) ? Number(Number(item.realizedPL).toFixed(2)) : null,
      buyFee: Number.isFinite(Number(item?.buyFee)) && Number(item.buyFee) >= 0 ? Math.round(Number(item.buyFee)) : 0,
      sellFee: Number.isFinite(Number(item?.sellFee)) && Number(item.sellFee) >= 0 ? Math.round(Number(item.sellFee)) : 0,
      tax: Number.isFinite(Number(item?.tax)) && Number(item.tax) >= 0 ? Math.round(Number(item.tax)) : 0,
      reason: String(item?.reason || '').trim().slice(0, 120),
    });
  }

  const rawResearchEvents = Array.isArray(body?.researchEvents) ? body.researchEvents : [];
  const researchEvents = [];
  const seenEventIds = new Set();
  for (const item of rawResearchEvents.slice(0, 150)) {
    const date = String(item?.date || '').trim().slice(0, 10);
    const symbol = String(item?.symbol || '').trim().toUpperCase().slice(0, 12);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !symbol) continue;
    const type = String(item?.type || '其他').trim().slice(0, 20) || '其他';
    const note = String(item?.note || '').trim().slice(0, 120);
    const id = String(item?.id || `${date}-${symbol}-${type}-${researchEvents.length}`).trim().slice(0, 64);
    if (seenEventIds.has(id)) continue;
    seenEventIds.add(id);
    researchEvents.push({ id, date, symbol, type, note });
  }

  const feeRatePct = parseOptionalFeeRatePct(body?.feeRatePct);
  const cashReserve = (body?.cashReserve !== undefined && Number.isFinite(Number(body?.cashReserve)) && Number(body.cashReserve) >= 0)
    ? Math.round(Number(body.cashReserve))
    : 0;
  const theme = body?.theme === 'dark' ? 'dark' : 'light';
  const lang = body?.lang === 'en' ? 'en' : 'zh';
  const username = String(body?.username || '').trim().slice(0, 40);

  const result = {
    holdings,
    watchlist,
    realizedLogs,
    tradeLogs,
    researchEvents,
    cashReserve,
    theme,
    lang,
    username,
    updatedAt: Date.now(),
  };
  if (feeRatePct !== null) result.feeRatePct = feeRatePct;
  return result;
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
        // Only accept actual traded/closing price (z / trade.z / pz); if "-", fall through to Yahoo chart close instead of bid/ask/yesterday's close
        const current = parseFirstValidNumber(item.z, item.trade && item.trade.z, item.pz);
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

async function fetchJsonSafe(url, headers = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function handleHealthCheck(url, corsHeaders) {
  const sym = String(url.searchParams.get('symbol') || '').trim().toUpperCase();
  if (!/^[0-9A-Z]{4,6}$/.test(sym)) {
    return new Response(JSON.stringify({ ok: false, error: 'INVALID_SYMBOL' }), {
      status: 400,
      headers: corsHeaders,
    });
  }

  const isEtf = /^00\d{2,4}[A-Z]?$/i.test(sym);
  const now = Date.now();
  const revStart = new Date(now - 560 * 24 * 3600 * 1000).toISOString().split('T')[0];
  const instiStart = new Date(now - 25 * 24 * 3600 * 1000).toISOString().split('T')[0];
  const perStart = new Date(now - 5 * 365 * 24 * 3600 * 1000).toISOString().split('T')[0];

  const misUrl = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(`tse_${sym}.tw|otc_${sym}.tw`)}&json=1&delay=0&_=${now}`;
  const misHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Referer': 'https://mis.twse.com.tw/stock/fibest.jsp',
    'Accept': 'application/json, text/plain, */*',
  };

  const fetchYahoo120d = async () => {
    for (const suffix of ['TW', 'TWO']) {
      const yData = await fetchJsonSafe(
        `https://query1.finance.yahoo.com/v8/finance/chart/${sym}.${suffix}?interval=1d&range=120d`,
        { 'User-Agent': 'Mozilla/5.0' },
        8000
      );
      const result = yData?.chart?.result?.[0];
      const q = result?.indicators?.quote?.[0];
      const ts = result?.timestamp;
      if (Array.isArray(ts) && q && Array.isArray(q.close)) {
        const rows = ts.map((t, i) => ({
          close: q.close[i],
          volume: q.volume ? Number(q.volume[i]) || 0 : 0,
        })).filter(r => r.close !== null && r.close !== undefined && r.close > 0);
        if (rows.length > 0) {
          return {
            rows,
            type: suffix === 'TWO' ? 'otc' : 'tse',
            meta: result.meta || {},
          };
        }
      }
    }
    return null;
  };

  const [misData, yahooData, revData, instiData, perData] = await Promise.all([
    fetchJsonSafe(misUrl, misHeaders, 7000),
    fetchYahoo120d(),
    isEtf ? Promise.resolve(null) : fetchJsonSafe(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMonthRevenue&data_id=${sym}&start_date=${revStart}`, {}, 8000),
    fetchJsonSafe(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${sym}&start_date=${instiStart}`, {}, 8000),
    isEtf ? Promise.resolve(null) : fetchJsonSafe(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPER&data_id=${sym}&start_date=${perStart}`, {}, 8000),
  ]);

  // 1. Live price & basic info
  let current = null;
  let prevClose = null;
  let name = sym;
  let marketType = yahooData ? yahooData.type : 'tse';

  const misRows = Array.isArray(misData?.msgArray) ? misData.msgArray : [];
  for (const item of misRows) {
    if (String(item.c || '').trim().toUpperCase() !== sym) continue;
    // Only accept actual traded/closing price from MIS; otherwise fall through to Yahoo 120d close
    const p = parseFirstValidNumber(item.z, item.trade && item.trade.z, item.pz);
    const y = parseFirstValidNumber(item.y);
    if (p !== null) {
      current = p;
      prevClose = y ?? p;
      name = item.n || sym;
      marketType = item.ex === 'otc' ? 'otc' : 'tse';
      break;
    }
  }

  if (current === null && yahooData && yahooData.rows.length > 0) {
    const rows = yahooData.rows;
    current = Number(yahooData.meta?.regularMarketPrice || rows[rows.length - 1].close);
    prevClose = Number(yahooData.meta?.chartPreviousClose || (rows.length >= 2 ? rows[rows.length - 2].close : current));
    name = yahooData.meta?.shortName || yahooData.meta?.longName || sym;
  }

  if (current === null) {
    return new Response(JSON.stringify({ ok: false, error: 'SYMBOL_NOT_FOUND' }), {
      status: 404,
      headers: corsHeaders,
    });
  }

  // 2. Technical indicators (MA5, MA20, MA60, bias20, bias60, volMultiplier)
  let ma5 = null;
  let ma20 = null;
  let ma60 = null;
  let bias20 = null;
  let bias60 = null;
  let volMultiplier = null;

  if (yahooData && yahooData.rows.length >= 20) {
    const closes = yahooData.rows.map(r => r.close);
    closes[closes.length - 1] = current;
    const vols = yahooData.rows.map(r => r.volume);
    const len = closes.length;
    ma5 = Number((closes.slice(-5).reduce((a, b) => a + b, 0) / 5).toFixed(2));
    ma20 = Number((closes.slice(-20).reduce((a, b) => a + b, 0) / 20).toFixed(2));
    if (len >= 60) {
      ma60 = Number((closes.slice(-60).reduce((a, b) => a + b, 0) / 60).toFixed(2));
    }
    if (ma20 > 0) bias20 = Number((((current - ma20) / ma20) * 100).toFixed(2));
    if (ma60 && ma60 > 0) bias60 = Number((((current - ma60) / ma60) * 100).toFixed(2));

    let lastVol = vols[len - 1];
    let prev5 = vols.slice(-6, -1);
    if (lastVol === 0 && len >= 7 && vols[len - 2] > 0) {
      lastVol = vols[len - 2];
      prev5 = vols.slice(-7, -2);
    }
    const avg5 = prev5.reduce((a, b) => a + b, 0) / Math.max(1, prev5.length);
    if (avg5 > 0) volMultiplier = Number((lastVol / avg5).toFixed(2));
  }

  // 3. Monthly Revenue YoY (3 months)
  let revYoYLatest = null;
  let revYoYAvg3m = null;
  let revYoY3m = [];
  let revTrend = null;

  if (revData?.status === 200 && Array.isArray(revData.data) && revData.data.length > 0) {
    const byYM = {};
    for (const r of revData.data) {
      const y = Number(r.revenue_year);
      const m = Number(r.revenue_month);
      const rev = Number(r.revenue);
      if (y > 2000 && m >= 1 && m <= 12 && rev > 0) {
        byYM[`${y}-${String(m).padStart(2, '0')}`] = { y, m, rev };
      }
    }
    const keys = Object.keys(byYM).sort();
    const yoyList = [];
    for (const k of keys) {
      const cur = byYM[k];
      const prev = byYM[`${cur.y - 1}-${String(cur.m).padStart(2, '0')}`];
      if (prev && prev.rev > 0) {
        yoyList.push({ month: k, yoy: Number((((cur.rev - prev.rev) / prev.rev) * 100).toFixed(1)) });
      }
    }
    if (yoyList.length > 0) {
      revYoY3m = yoyList.slice(-3);
      revYoYLatest = revYoY3m[revYoY3m.length - 1].yoy;
      const prevYoy = revYoY3m.length >= 2 ? revYoY3m[revYoY3m.length - 2].yoy : null;
      revYoYAvg3m = Number((revYoY3m.reduce((s, x) => s + x.yoy, 0) / revYoY3m.length).toFixed(1));
      if (revYoYLatest < 0 && revYoYAvg3m < 0) revTrend = 'declining';
      else if (revYoYLatest >= 10 && (prevYoy === null || revYoYLatest >= prevYoy)) revTrend = 'accelerating';
      else if (prevYoy !== null && revYoYLatest < prevYoy - 3) revTrend = 'slowing';
      else if (revYoYLatest > 0) revTrend = 'steady';
      else revTrend = 'declining';
    }
  }

  // 4. 10-day Institutional Flow
  let foreignNet10d = null;
  let trustNet10d = null;
  let instiAligned = null;

  if (instiData?.status === 200 && Array.isArray(instiData.data) && instiData.data.length > 0) {
    const byDate = {};
    for (const row of instiData.data) {
      const dt = row.date;
      if (!byDate[dt]) byDate[dt] = { foreign: 0, trust: 0 };
      const net = (Number(row.buy) || 0) - (Number(row.sell) || 0);
      if (row.name === 'Foreign_Investor') byDate[dt].foreign += net;
      else if (row.name === 'Investment_Trust') byDate[dt].trust += net;
    }
    const recent10 = Object.keys(byDate).sort().slice(-10);
    if (recent10.length > 0) {
      let fSum = 0;
      let tSum = 0;
      for (const dt of recent10) {
        fSum += byDate[dt].foreign;
        tSum += byDate[dt].trust;
      }
      foreignNet10d = Math.round(fSum / 1000);
      trustNet10d = Math.round(tSum / 1000);
      if (foreignNet10d > 0 && trustNet10d > 0) instiAligned = 'buy';
      else if (foreignNet10d < 0 && trustNet10d < 0) instiAligned = 'sell';
      else instiAligned = 'mixed';
    }
  }

  // 5. 5-year PE Band & Valuation (PE, PB, Yield, ROE)
  let pe = null;
  let pb = null;
  let divYield = null;
  let roe = null;
  let peBand = null;
  let pe5yLow = null;
  let pe5yMid = null;
  let pe5yHigh = null;

  if (perData?.status === 200 && Array.isArray(perData.data) && perData.data.length > 0) {
    const latestPer = perData.data[perData.data.length - 1];
    const pVal = Number(latestPer.PER);
    const pbVal = Number(latestPer.PBR);
    const yVal = Number(latestPer.dividend_yield);
    if (Number.isFinite(pVal) && pVal > 0) pe = Number(pVal.toFixed(2));
    if (Number.isFinite(pbVal) && pbVal > 0) pb = Number(pbVal.toFixed(2));
    if (Number.isFinite(yVal) && yVal >= 0) divYield = Number(yVal.toFixed(2));
    if (pe && pb) roe = Number(((pb / pe) * 100).toFixed(2));

    const validPes = perData.data
      .map(r => Number(r.PER))
      .filter(v => Number.isFinite(v) && v > 0 && v < 150)
      .sort((a, b) => a - b);
    if (pe && validPes.length >= 20) {
      const q = (p) => validPes[Math.min(validPes.length - 1, Math.max(0, Math.floor(validPes.length * p)))];
      pe5yLow = Number(q(0.25).toFixed(1));
      pe5yMid = Number(q(0.50).toFixed(1));
      pe5yHigh = Number(q(0.75).toFixed(1));
      if (pe <= pe5yLow) peBand = 'low';
      else if (pe >= pe5yHigh) peBand = 'high';
      else peBand = 'fair';
    }
  }

  const timestamp = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
  console.log(JSON.stringify({ event: 'health_check_served', symbol: sym, marketType, hasMa60: Boolean(ma60), hasRev: revYoY3m.length > 0 }));

  return new Response(JSON.stringify({
    ok: true,
    timestamp,
    symbol: sym,
    name,
    type: marketType,
    isEtf,
    current,
    prevClose,
    metrics: {
      ma5,
      ma20,
      ma60,
      bias20,
      bias60,
      volMultiplier,
      pe,
      pb,
      roe,
      yield: divYield,
      peBand,
      pe5yLow,
      pe5yMid,
      pe5yHigh,
      revYoYLatest,
      revYoYAvg3m,
      revYoY3m,
      revTrend,
      foreignNet10d,
      trustNet10d,
      instiAligned,
    },
  }), {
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
    if (url.pathname === '/api/health-check') {
      return handleHealthCheck(url, corsHeaders);
    }

    return handleLiveQuotes(url, corsHeaders);
  },
};
