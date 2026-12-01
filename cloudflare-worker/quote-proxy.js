/**
 * StockManager Live Intraday Quote Proxy (Cloudflare Worker)
 * Enables real-time TWSE/TPEX intraday quotes on GitHub Pages & local preview.
 * Usage: GET https://<worker>.<subdomain>.workers.dev/api/live-quotes?symbols=2330,0050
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

export default {
  async fetch(request) {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Content-Type': 'application/json; charset=utf-8',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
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

    // Yahoo Finance fallback for any symbols missing from TWSE MIS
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
  },
};
