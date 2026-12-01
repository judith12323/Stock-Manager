/**
 * StockManager - AI Stock Analysis Script
 * Features:
 * - Multi-source price verification (Google Finance, TWSE/TPEX Official, Yahoo Finance)
 * - Official valuation (PE, PB, ROE, Dividend Yield) from TWSE/TPEX OpenAPI
 * - Institutional investor flow (三大法人買賣超) & Quarterly EPS from FinMind
 * - 5-year dividend payout history from Yahoo Finance
 * - Plain-text rule tags (白話文規則標籤) for every tracked stock/ETF
 * - Strict "低基期潛力股觀察" watchlist (ROE > 12%, PE < 22, MA20 bias 0%~6%, Vol 1.1~2.0x)
 * - Zero external npm dependencies
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const FINMIND_TOKEN = process.env.FINMIND_TOKEN || '';
const SIGNALS_FILE = path.join(__dirname, 'docs', 'signals.json');

const WATCH_CATEGORIES = {
    '權值與AI': ['2330', '2317', '2454', '2382', '3231', '2376', '2357', '2308', '2324', '3293'],
    '重電傳產': ['1503', '1513', '1514', '1519', '2603', '2609', '2615', '1504', '2618', '2610'],
    '熱門ETF': ['0050', '0056', '00878', '00919', '00929', '00713', '00915', '00918', '006208', '00922'],
    '設備強勢': ['3131', '3583', '6187', '3443', '6643', '2360', '6805', '5443', '3551', '3680']
};

const LOW_BASE_CATEGORY = '低基期潛力股觀察';

const symbolToCategory = {};
for (const [cat, symbols] of Object.entries(WATCH_CATEGORIES)) {
    for (const sym of symbols) {
        symbolToCategory[sym] = cat;
    }
}
const WATCH_SYMBOLS = Object.keys(symbolToCategory);

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function isEtfSymbol(symbol) {
    return symbolToCategory[symbol] === '熱門ETF' || symbol.startsWith('00');
}

/**
 * Generic HTTPS JSON GET helper with timeout
 */
function httpsGetJson(url, headers = {}, timeoutMs = 12000) {
    return new Promise((resolve) => {
        const req = https.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'application/json, text/plain, */*',
                ...headers
            }
        }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                resolve({ statusCode: res.statusCode, data: null });
                return;
            }
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    resolve({ statusCode: 200, data: JSON.parse(body) });
                } catch (e) {
                    resolve({ statusCode: 200, data: null });
                }
            });
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy();
            resolve({ statusCode: 0, data: null });
        });

        req.on('error', () => resolve({ statusCode: 0, data: null }));
    });
}

/**
 * Fetch historical OHLCV data from Yahoo Finance (supports .TW and .TWO)
 */
async function fetchHistory(symbol, marketType = 'tse', retries = 1) {
    const primarySuffix = marketType === 'otc' ? 'TWO' : 'TW';
    const fallbackSuffix = marketType === 'otc' ? 'TW' : 'TWO';

    const fetchBySuffix = async (suffix, retryCount) => {
        const host = Math.random() > 0.5 ? 'query1.finance.yahoo.com' : 'query2.finance.yahoo.com';
        const url = `https://${host}/v8/finance/chart/${symbol}.${suffix}?interval=1d&range=60d`;

        const res = await httpsGetJson(url);
        if (res.statusCode === 429 && retryCount > 0) {
            console.warn(`429 Too Many Requests for ${symbol}.${suffix}. Retrying in 2s...`);
            await sleep(2000);
            return fetchBySuffix(suffix, retryCount - 1);
        }
        if (!res.data || !res.data.chart || !res.data.chart.result || !res.data.chart.result[0]) {
            return null;
        }
        const result = res.data.chart.result[0];
        const quotes = result.indicators && result.indicators.quote && result.indicators.quote[0];
        const timestamps = result.timestamp;
        if (!timestamps || !quotes || !quotes.close) return null;

        const history = timestamps.map((t, i) => ({
            date: new Date(t * 1000).toISOString().split('T')[0],
            close: quotes.close[i],
            volume: quotes.volume ? quotes.volume[i] : 0,
            high: quotes.high ? quotes.high[i] : null,
            low: quotes.low ? quotes.low[i] : null
        })).filter(h => h.close !== null && h.close !== undefined);

        if (history.length === 0) return null;
        return { symbol, history, name: result.meta.symbol, suffix };
    };

    let res = await fetchBySuffix(primarySuffix, retries);
    if (!res) {
        res = await fetchBySuffix(fallbackSuffix, 0);
    }
    return res;
}

/**
 * Fetch 5-year dividend history from Yahoo Finance chart events
 */
async function fetchDividendHistory(symbol, suffix = 'TW') {
    const host = Math.random() > 0.5 ? 'query1.finance.yahoo.com' : 'query2.finance.yahoo.com';
    const url = `https://${host}/v8/finance/chart/${symbol}.${suffix}?range=5y&interval=1mo&events=div`;
    const res = await httpsGetJson(url);
    if (!res.data || !res.data.chart || !res.data.chart.result || !res.data.chart.result[0]) {
        return { divYears: 0, divCount: 0, ttmDiv: 0 };
    }
    const events = res.data.chart.result[0].events;
    if (!events || !events.dividends) {
        return { divYears: 0, divCount: 0, ttmDiv: 0 };
    }

    const divs = Object.values(events.dividends).filter(d => d && d.amount > 0);
    const nowSec = Date.now() / 1000;
    const oneYearAgoSec = nowSec - 365 * 24 * 3600;
    const yearsSet = new Set();
    let ttmDiv = 0;

    for (const d of divs) {
        const dt = new Date(d.date * 1000);
        yearsSet.add(dt.getUTCFullYear());
        if (d.date >= oneYearAgoSec) {
            ttmDiv += Number(d.amount) || 0;
        }
    }

    return {
        divYears: yearsSet.size,
        divCount: divs.length,
        ttmDiv: Number(ttmDiv.toFixed(4))
    };
}

/**
 * Fetch recent institutional investors buy/sell (三大法人買賣超) via FinMind
 */
async function fetchInstitutional(symbol) {
    const startDt = new Date(Date.now() - 21 * 24 * 3600 * 1000);
    const startDate = startDt.toISOString().split('T')[0];
    let url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${symbol}&start_date=${startDate}`;
    if (FINMIND_TOKEN) url += `&token=${FINMIND_TOKEN}`;

    const res = await httpsGetJson(url);
    if (!res.data || res.data.status !== 200 || !Array.isArray(res.data.data) || res.data.data.length === 0) {
        return null;
    }

    const byDate = {};
    for (const row of res.data.data) {
        const dt = row.date;
        if (!byDate[dt]) byDate[dt] = { foreign: 0, trust: 0, dealer: 0 };
        const net = (Number(row.buy) || 0) - (Number(row.sell) || 0);
        if (row.name === 'Foreign_Investor') {
            byDate[dt].foreign += net;
        } else if (row.name === 'Investment_Trust') {
            byDate[dt].trust += net;
        } else if (row.name === 'Dealer_self' || row.name === 'Dealer_Hedging') {
            byDate[dt].dealer += net;
        }
    }

    const dates = Object.keys(byDate).sort();
    const recent5 = dates.slice(-5);
    if (recent5.length === 0) return null;

    let foreignBuyDays = 0;
    let foreignNet5d = 0;
    let trustBuyDays = 0;
    let trustNet5d = 0;
    let dealerNet5d = 0;

    for (const dt of recent5) {
        const d = byDate[dt];
        if (d.foreign > 0) foreignBuyDays++;
        foreignNet5d += d.foreign;
        if (d.trust > 0) trustBuyDays++;
        trustNet5d += d.trust;
        dealerNet5d += d.dealer;
    }

    return {
        daysCount: recent5.length,
        latestDate: recent5[recent5.length - 1],
        foreignBuyDays,
        foreignNet5d: Math.round(foreignNet5d / 1000), // 張 (lots)
        trustBuyDays,
        trustNet5d: Math.round(trustNet5d / 1000),     // 張 (lots)
        dealerNet5d: Math.round(dealerNet5d / 1000)    // 張 (lots)
    };
}

/**
 * Fetch quarterly EPS via FinMind for turnaround & earnings growth checks
 */
async function fetchQuarterlyEps(symbol) {
    if (isEtfSymbol(symbol)) return null;
    const startDt = new Date(Date.now() - 550 * 24 * 3600 * 1000);
    const startDate = startDt.toISOString().split('T')[0];
    let url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockFinancialStatements&data_id=${symbol}&start_date=${startDate}`;
    if (FINMIND_TOKEN) url += `&token=${FINMIND_TOKEN}`;

    const res = await httpsGetJson(url);
    if (!res.data || res.data.status !== 200 || !Array.isArray(res.data.data)) {
        return null;
    }

    const epsRows = res.data.data
        .filter(r => r.type === 'EPS' && r.value !== null && r.value !== undefined)
        .sort((a, b) => a.date.localeCompare(b.date));

    if (epsRows.length === 0) return null;

    const latest = epsRows[epsRows.length - 1];
    const prev = epsRows.length >= 2 ? epsRows[epsRows.length - 2] : null;
    const last4 = epsRows.slice(-4);
    const ttmEps = last4.length === 4
        ? Number(last4.reduce((sum, r) => sum + Number(r.value), 0).toFixed(2))
        : null;

    return {
        latestDate: latest.date,
        latestEps: Number(latest.value),
        prevEps: prev ? Number(prev.value) : null,
        ttmEps,
        turnaround: prev ? (Number(prev.value) < 0 && Number(latest.value) > 0) : false
    };
}

/**
 * Official Valuation Data (PE, PB, Dividend Yield, Derived ROE) from TWSE & TPEX OpenAPI
 */
async function fetchOfficialValuation() {
    const map = {};
    const [twseRes, tpexRes] = await Promise.all([
        httpsGetJson('https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL'),
        httpsGetJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis')
    ]);

    if (twseRes.data && Array.isArray(twseRes.data)) {
        for (const r of twseRes.data) {
            const pe = parseFloat(r.PEratio);
            const pb = parseFloat(r.PBratio);
            const divYield = parseFloat(r.DividendYield);
            const validPe = !isNaN(pe) && pe > 0 ? pe : null;
            const validPb = !isNaN(pb) && pb > 0 ? pb : null;
            const validYield = !isNaN(divYield) && divYield >= 0 ? divYield : null;
            const roe = (validPe && validPb) ? Number(((validPb / validPe) * 100).toFixed(2)) : null;
            map[r.Code] = { pe: validPe, pb: validPb, yield: validYield, roe, type: 'tse' };
        }
    }

    if (tpexRes.data && Array.isArray(tpexRes.data)) {
        for (const r of tpexRes.data) {
            const pe = parseFloat(r.PriceEarningRatio);
            const pb = parseFloat(r.PriceBookRatio);
            const divYield = parseFloat(r.YieldRatio);
            const validPe = !isNaN(pe) && pe > 0 ? pe : null;
            const validPb = !isNaN(pb) && pb > 0 ? pb : null;
            const validYield = !isNaN(divYield) && divYield >= 0 ? divYield : null;
            const roe = (validPe && validPb) ? Number(((validPb / validPe) * 100).toFixed(2)) : null;
            map[r.SecuritiesCompanyCode] = { pe: validPe, pb: validPb, yield: validYield, roe, type: 'otc' };
        }
    }

    return map;
}

/**
 * Technical Indicators - Bullish Filter & Bias / Volume Metrics
 */
function calculateIndicators(history) {
    if (!history || history.length < 25) return { isBullish: false };

    const closes = history.map(h => h.close);
    const volumes = history.map(h => Number(h.volume) || 0);
    const len = closes.length;

    // MAs
    const sma5 = closes.slice(-5).reduce((a, b) => a + b, 0) / 5;
    const sma10 = closes.slice(-10).reduce((a, b) => a + b, 0) / 10;
    const sma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const prevSma20 = closes.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;

    // Volume Analysis (Compare latest trading bar to avg of previous 5 days)
    let lastVol = volumes[len - 1];
    let prev5Slice = volumes.slice(-6, -1);
    if (lastVol === 0 && len >= 7 && volumes[len - 2] > 0) {
        lastVol = volumes[len - 2];
        prev5Slice = volumes.slice(-7, -2);
    }
    const prev5VolAvg = prev5Slice.reduce((a, b) => a + b, 0) / 5;
    const volMultiplier = prev5VolAvg > 0 ? lastVol / prev5VolAvg : 0;

    // Simple RSI (14)
    let gains = 0, losses = 0;
    for (let i = len - 14; i < len; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gains += diff;
        else losses -= diff;
    }
    const rsi = 100 - (100 / (1 + (gains / 14) / (losses / 14 || 1)));

    const price = closes[len - 1];
    const bias20 = sma20 > 0 ? ((price - sma20) / sma20) * 100 : null;

    // --- Scoring System ---
    let score = 0;
    const reason = [];
    if (price > sma20) {
        score += 35;
        reason.push('站穩月線');
    }
    if (sma5 > sma10 || price > sma5) {
        score += 25;
        reason.push('短均強勢');
    }
    if (lastVol > (0.85 * prev5VolAvg)) {
        score += 20;
        reason.push('量能健康');
    }
    if (rsi >= 45 && rsi <= 80) {
        score += 20;
        reason.push('RSI適中');
    }

    const isBullish = score >= 60;
    const typeDesc = score >= 80 ? '趨勢多頭' : '回測支撐觀察';

    return {
        price,
        sma5,
        sma10,
        sma20,
        prevSma20,
        bias20: bias20 !== null ? Number(bias20.toFixed(2)) : null,
        rsi: Number(rsi.toFixed(1)),
        volMultiplier: Number(volMultiplier.toFixed(2)),
        score,
        typeDesc,
        isBullish
    };
}

/**
 * Generate Plain-Text Rule Tags (白話文規則標籤，參考股票挖土機風格)
 */
function generatePlainTextTags(symbol, indicators, valuation, insti, epsInfo, divInfo) {
    const tags = [];
    const etf = isEtfSymbol(symbol);
    const price = indicators ? indicators.price : null;

    if (etf) {
        // ETF-specific tags
        const etfYield = (divInfo && divInfo.ttmDiv > 0 && price > 0)
            ? Number(((divInfo.ttmDiv / price) * 100).toFixed(2))
            : null;

        if ((divInfo && (divInfo.divYears >= 3 || divInfo.divCount >= 4)) || (etfYield && etfYield >= 4)) {
            tags.push('穩健配息標竿');
        }
        if (etfYield && etfYield >= 5.5) {
            tags.push('高息現金流');
        }
        if (indicators && indicators.price > indicators.sma20 && (indicators.sma5 >= indicators.sma10 || indicators.sma20 >= indicators.prevSma20)) {
            tags.push('多頭趨勢中');
        }
        if (indicators && indicators.price > indicators.sma5 && indicators.sma5 > indicators.sma10 && indicators.sma10 > indicators.sma20) {
            tags.push('短中期均線多頭');
        }
        if (insti && insti.foreignBuyDays >= 3 && insti.foreignNet5d > 0) {
            tags.push('外資最近常常買');
        }
        if (insti && insti.trustBuyDays >= 2 && insti.trustNet5d > 0) {
            tags.push('投信近期布局');
        }
        if (indicators && indicators.bias20 !== null && indicators.bias20 >= 0 && indicators.bias20 <= 6 && indicators.volMultiplier >= 1.1 && indicators.volMultiplier <= 2.0) {
            tags.push('低基期帶量轉強');
        }
    } else {
        // Individual stock tags
        if (divInfo && divInfo.divYears >= 4) {
            tags.push('長期現金分紅');
        }
        if (valuation && valuation.yield !== null && valuation.yield >= 4.5) {
            tags.push('高殖利率');
        }
        if (epsInfo && epsInfo.turnaround) {
            tags.push('近一季由虧轉盈');
        } else if (epsInfo && epsInfo.latestEps > 0 && epsInfo.prevEps !== null && epsInfo.prevEps > 0 && epsInfo.latestEps >= epsInfo.prevEps * 1.15) {
            tags.push('EPS 獲利成長');
        }
        if (valuation && valuation.roe !== null && valuation.roe >= 15) {
            tags.push('高獲利護城河');
        }
        if (insti && insti.foreignBuyDays >= 3 && insti.foreignNet5d > 0) {
            tags.push('外資最近常常買');
        }
        if (insti && insti.trustBuyDays >= 2 && insti.trustNet5d > 0) {
            tags.push('投信近期布局');
        }
        if (indicators && indicators.price > indicators.sma5 && indicators.sma5 > indicators.sma10 && indicators.sma10 > indicators.sma20) {
            tags.push('短中期均線多頭');
        }
        if (indicators && indicators.bias20 !== null && indicators.bias20 >= 0 && indicators.bias20 <= 6 && indicators.volMultiplier >= 1.1 && indicators.volMultiplier <= 2.0) {
            tags.push('低基期帶量轉強');
        }
    }

    return [...new Set(tags)];
}

/**
 * Strict Low-Base High-ROE Potential Stock Filter (低基期潛力股觀察)
 * Rules:
 * - Individual stock (non-ETF)
 * - ROE > 12%
 * - PE > 0 && PE < 22
 * - Close >= MA20 AND MA20 bias in [0%, 6%]
 * - Volume is 1.1x ~ 2.0x of 5-day average volume
 */
function checkLowBaseHighRoe(symbol, indicators, valuation) {
    if (isEtfSymbol(symbol)) return false;
    if (!indicators || !valuation) return false;
    if (valuation.roe === null || valuation.roe <= 12) return false;
    if (valuation.pe === null || valuation.pe <= 0 || valuation.pe >= 22) return false;
    if (indicators.bias20 === null || indicators.price < indicators.sma20) return false;
    if (indicators.bias20 < 0 || indicators.bias20 > 6) return false;
    if (indicators.volMultiplier < 1.1 || indicators.volMultiplier > 2.0) return false;
    return true;
}

/**
 * AI Analysis via Gemini (Cold-blooded Quantitative Risk Manager)
 */
async function getAIAnalysis(symbol, indicators, context = {}) {
    const { name = symbol, valuation = null, insti = null, tags = [], isLowBase = false } = context;

    const buildFallback = () => {
        const rawLow = Math.min(indicators.sma5, indicators.sma10);
        const rawHigh = Math.max(indicators.sma5, indicators.sma10);
        const entryLow = Math.max(indicators.sma20, rawLow);
        const entryHigh = Math.max(entryLow, rawHigh, Number(((indicators.sma20 + indicators.price) / 2).toFixed(2)));
        const parts = [];
        if (isLowBase && valuation) {
            parts.push(`符合低基期高獲利嚴格濾網：ROE ${valuation.roe}% (>12%)、本益比 ${valuation.pe} 倍 (<22倍)`);
        }
        parts.push(`收盤 ${indicators.price.toFixed(2)} 站上月線 ${indicators.sma20.toFixed(2)}（乖離 ${indicators.bias20}%），量比 ${indicators.volMultiplier} 倍`);
        if (insti && (insti.foreignNet5d > 0 || insti.trustNet5d > 0)) {
            parts.push(`近5日外資 ${insti.foreignNet5d >= 0 ? '+' : ''}${insti.foreignNet5d}張 / 投信 ${insti.trustNet5d >= 0 ? '+' : ''}${insti.trustNet5d}張`);
        }
        if (tags.length > 0) {
            parts.push(`具備【${tags.slice(0, 3).join('、')}】特徵`);
        }

        let riskMsg = '請嚴守月線防守紀律，切忌於乖離擴大時追高';
        if (indicators.bias20 > 8) {
            riskMsg = `月線正乖離達 ${indicators.bias20}% 偏大，切忌追高，須防獲利了結回吐`;
        } else if (indicators.volMultiplier < 1.0) {
            riskMsg = `量能僅為5日均量 ${indicators.volMultiplier} 倍，動能偏弱須防假突破`;
        } else if (indicators.rsi > 75) {
            riskMsg = `RSI 達 ${indicators.rsi} 進入短線過熱區，嚴禁重倉追價`;
        } else if (isLowBase) {
            riskMsg = `雖處低基期帶量轉強區間，若跌破月線 ${indicators.sma20.toFixed(2)} 或量縮失守則視為轉強失敗，須果斷停損`;
        }

        return {
            reason: parts.join('；') + '。',
            entry_zone: `${entryLow.toFixed(2)} ~ ${entryHigh.toFixed(2)}（貼近 5/10 日線回測區間）`,
            stop_loss: `${indicators.sma20.toFixed(2)}（跌破 20 日月線嚴格停損）`,
            risk_warning: riskMsg
        };
    };

    if (!GEMINI_API_KEY) {
        return buildFallback();
    }

    const fundSummary = valuation
        ? `本益比(PE): ${valuation.pe ?? 'N/A'} 倍、股價淨值比(PB): ${valuation.pb ?? 'N/A'}、推估 ROE: ${valuation.roe ?? 'N/A'}%、殖利率: ${valuation.yield ?? 'N/A'}%`
        : 'ETF或無本益比資料';
    const instiSummary = insti
        ? `近5日外資淨買賣超 ${insti.foreignNet5d} 張（買超 ${insti.foreignBuyDays} 天）、投信淨買賣超 ${insti.trustNet5d} 張（買超 ${insti.trustBuyDays} 天）`
        : '無近期法人資料';
    const specialNote = isLowBase
        ? '【特別分類：低基期潛力股觀察】此標的通過「ROE > 12%、本益比 < 22 倍、站上月線乖離 0%~6%、量比 1.1~2.0 倍」嚴格量化初篩，請同時從估值安全邊際、量價結構與法人籌碼評估其風險報酬比。'
        : '';

    const prompt = {
        contents: [{
            parts: [{
                text: `你是一位在台股管理資金的冷血量化交易風控官。你的首要任務是保住本金、降低最大回撤（Max Drawdown），絕不為了湊數而硬推股票。寧可空手觀望，也絕不推薦籌碼凌亂、量能萎縮或跌破關鍵支撐的標的。
${specialNote}
請分析 ${symbol} (${name})：
- 目前價格：${indicators.price.toFixed(2)}
- 均線：5日線 ${indicators.sma5.toFixed(2)} / 10日線 ${indicators.sma10.toFixed(2)} / 20日月線 ${indicators.sma20.toFixed(2)}（月線乖離率 ${indicators.bias20}%）
- 量比（今日/5日均量）：${indicators.volMultiplier} 倍、RSI(14)：${indicators.rsi}、綜合技術評分：${indicators.score} 分 (${indicators.typeDesc})
- 基本面：${fundSummary}
- 籌碼面：${instiSummary}
- 系統白話標籤：${tags.join('、') || '無'}

請嚴格根據這些數據，以客觀、冷靜的繁體中文，給出具體的交易計畫。必須回傳純 JSON 格式（不要加上 \`\`\`json 等 Markdown 標記，直接輸出 JSON 物件）：
{
  "reason": "直接點出均線、量能、基本面或法人支撐依據，禁止使用情緒化或過度樂觀的煽動字眼。",
  "entry_zone": "給予貼近 5 日線或 10 日線的合理回測觀察區間，禁止建議追高。",
  "stop_loss": "給出明確的防守價格（例如跌破 20 日月線或近期關鍵支撐即嚴格停損）。",
  "risk_warning": "一句話點出該檔目前最大的潛在風險（例如「乖離率偏大，切忌追高」或「量能尚未放大，須防假突破」）。"
}`
            }]
        }]
    };

    return new Promise((resolve) => {
        const fallback = buildFallback();
        const options = {
            hostname: 'generativelanguage.googleapis.com',
            path: `/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_API_KEY}`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        };

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    if (json.candidates && json.candidates[0]) {
                        const text = json.candidates[0].content.parts[0].text.trim();
                        const cleanText = text.replace(/```json/g, '').replace(/```/g, '').trim();
                        try {
                            const parsed = JSON.parse(cleanText);
                            if (parsed && parsed.reason) {
                                resolve(parsed);
                                return;
                            }
                        } catch (e) {}
                    }
                    resolve(fallback);
                } catch (e) {
                    resolve(fallback);
                }
            });
        });
        req.setTimeout(15000, () => {
            req.destroy();
            resolve(fallback);
        });
        req.on('error', () => resolve(fallback));
        req.write(JSON.stringify(prompt));
        req.end();
    });
}

// --- Multi-Source Price Fetching ---
async function fetchDailyOfficial() {
    const info = {};
    const [twseRes, tpexRes] = await Promise.all([
        httpsGetJson('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL'),
        httpsGetJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes')
    ]);

    if (twseRes.data && Array.isArray(twseRes.data)) {
        for (const row of twseRes.data) {
            let p = parseFloat(row.ClosingPrice);
            if (isNaN(p)) p = null;
            info[row.Code] = { price: p, name: row.Name, type: 'tse' };
        }
    }

    if (tpexRes.data && Array.isArray(tpexRes.data)) {
        for (const row of tpexRes.data) {
            let p = parseFloat(row.Close);
            if (isNaN(p)) p = null;
            info[row.SecuritiesCompanyCode] = { price: p, name: row.CompanyName, type: 'otc' };
        }
    }

    return info;
}

async function fetchGoogleFinance(symbol, preferredType = 'tse') {
    const fetchEx = (ex) => new Promise((resolve) => {
        const url = `https://www.google.com/finance/quote/${symbol}:${ex}`;
        const options = {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
            }
        };
        const req = https.get(url, options, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                resolve(null);
                return;
            }
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                let current = null;
                let prevClose = null;

                const lastPriceMatch = data.match(/data-last-price="([^"]+)"/);
                if (lastPriceMatch) current = parseFloat(lastPriceMatch[1].replace(/,/g, ''));

                const prevCloseMatch = data.match(/data-previous-close="([^"]+)"/);
                if (prevCloseMatch) prevClose = parseFloat(prevCloseMatch[1].replace(/,/g, ''));

                if (current === null) {
                    const jsonMatch = data.match(/([0-9.]+),([0-9.]+),([0-9.]+),([0-9.]+),([0-9.]+),([0-9.]+),[0-9]+,"[A-Z]{3}"/);
                    if (jsonMatch) {
                        current = parseFloat(jsonMatch[1]);
                        prevClose = parseFloat(jsonMatch[2]);
                    }
                }

                if (current !== null && !isNaN(current)) resolve({ current, prevClose, ex });
                else resolve(null);
            });
        });
        req.setTimeout(10000, () => {
            req.destroy();
            resolve(null);
        });
        req.on('error', () => resolve(null));
    });

    const firstEx = preferredType === 'otc' ? 'TPEX' : 'TPE';
    const secondEx = preferredType === 'otc' ? 'TPE' : 'TPEX';
    let res = await fetchEx(firstEx);
    if (!res) res = await fetchEx(secondEx);
    return res;
}

/**
 * Main Runner
 */
async function run() {
    console.log('--- STARTING STRICT STOCK ANALYSIS (V2: TAGS + LOW-BASE WATCHLIST) ---');
    const allSignals = [];
    const lowBaseCandidates = [];
    const quotes = {};

    console.log('Fetching official daily quotes & valuation (PE/PB/ROE/Yield)...');
    const [dailyOfficial, officialValuation] = await Promise.all([
        fetchDailyOfficial(),
        fetchOfficialValuation()
    ]);

    for (const sym of WATCH_SYMBOLS) {
        try {
            const offInfo = dailyOfficial[sym] || {};
            const valuation = officialValuation[sym] || null;
            const preferredType = offInfo.type || (valuation ? valuation.type : 'tse');

            // Fetch Yahoo history, Google Finance quote, FinMind Institutional & EPS in parallel
            const [data, gfData, insti, epsInfo] = await Promise.all([
                fetchHistory(sym, preferredType),
                fetchGoogleFinance(sym, preferredType),
                fetchInstitutional(sym),
                fetchQuarterlyEps(sym)
            ]);

            const suffix = data ? data.suffix : (preferredType === 'otc' ? 'TWO' : 'TW');
            const divInfo = await fetchDividendHistory(sym, suffix);

            let yahooPrice = null;
            let prevClose = null;
            if (data && data.history.length >= 1) {
                yahooPrice = data.history[data.history.length - 1].close;
                if (data.history.length >= 2) {
                    prevClose = data.history[data.history.length - 2].close;
                }
            }

            const officialPrice = offInfo.price || null;
            const gfPrice = gfData ? gfData.current : null;
            const gfPrevClose = gfData ? gfData.prevClose : null;

            let finalPrice = null;
            let confidence = 'NONE';
            let finalPrevClose = gfPrevClose !== null ? gfPrevClose : prevClose;

            if (gfPrice !== null) {
                if (officialPrice !== null) {
                    const diff = Math.abs(gfPrice - officialPrice) / officialPrice;
                    if (diff < 0.01) {
                        finalPrice = gfPrice;
                        confidence = 'HIGH (Google Finance 已驗證)';
                    } else {
                        finalPrice = gfPrice;
                        confidence = 'MEDIUM (Google Finance 誤差較大)';
                    }
                } else {
                    finalPrice = gfPrice;
                    confidence = 'MEDIUM (單一 Google Finance)';
                }
            } else if (officialPrice !== null) {
                finalPrice = officialPrice;
                confidence = 'MEDIUM (單一官方源)';
            } else if (yahooPrice !== null) {
                finalPrice = yahooPrice;
                confidence = 'LOW (單一 Yahoo)';
            }

            if (finalPrice === null) {
                console.log(`Skipping ${sym}: All sources failed to fetch valid price.`);
                continue;
            }

            const stockName = offInfo.name || (data ? data.name : sym);
            if (finalPrevClose === null) {
                finalPrevClose = finalPrice;
            }

            const stockType = offInfo.type || (gfData && gfData.ex === 'TPEX' ? 'otc' : 'tse');

            let validatedIndicators = null;
            if (data && data.history.length >= 25) {
                const historyClone = data.history.map(h => ({ ...h }));
                historyClone[historyClone.length - 1].close = finalPrice;
                validatedIndicators = calculateIndicators(historyClone);
            }

            const tags = generatePlainTextTags(sym, validatedIndicators, valuation, insti, epsInfo, divInfo);

            // Compute ETF trailing yield if available
            const etfYield = (isEtfSymbol(sym) && divInfo && divInfo.ttmDiv > 0 && finalPrice > 0)
                ? Number(((divInfo.ttmDiv / finalPrice) * 100).toFixed(2))
                : null;

            const metrics = {
                pe: valuation ? valuation.pe : null,
                pb: valuation ? valuation.pb : null,
                roe: valuation ? valuation.roe : null,
                yield: valuation ? valuation.yield : etfYield,
                bias20: validatedIndicators ? validatedIndicators.bias20 : null,
                volMultiplier: validatedIndicators ? validatedIndicators.volMultiplier : null,
                latestEps: epsInfo ? epsInfo.latestEps : null,
                foreignNet5d: insti ? insti.foreignNet5d : null,
                trustNet5d: insti ? insti.trustNet5d : null,
                divYears: divInfo ? divInfo.divYears : 0
            };

            quotes[sym] = {
                current: finalPrice,
                prevClose: finalPrevClose,
                name: stockName,
                category: symbolToCategory[sym],
                confidence: confidence,
                type: stockType,
                tags: tags,
                metrics: metrics
            };

            console.log(
                `[${sym} ${stockName}] 價=${finalPrice} | PE=${metrics.pe ?? '-'} ROE=${metrics.roe ?? '-'}% 乖離=${metrics.bias20 ?? '-'}% 量比=${metrics.volMultiplier ?? '-'}x | 標籤: ${tags.length > 0 ? tags.join('、') : '(無)'}`
            );

            if (validatedIndicators && validatedIndicators.isBullish) {
                allSignals.push({
                    sym,
                    indicators: validatedIndicators,
                    name: stockName,
                    valuation,
                    insti,
                    tags,
                    metrics
                });
            }

            if (checkLowBaseHighRoe(sym, validatedIndicators, valuation)) {
                lowBaseCandidates.push({
                    sym,
                    indicators: validatedIndicators,
                    name: stockName,
                    valuation,
                    insti,
                    tags,
                    metrics
                });
            }

            await sleep(300 + Math.random() * 250);
        } catch (e) {
            console.error(`Error processing ${sym}:`, e.message);
        }
    }

    const finalSignals = [];
    const catKeys = Object.keys(WATCH_CATEGORIES);

    // 1. Standard 4 Categories (Top 3 each)
    for (const cat of catKeys) {
        const catSignals = allSignals
            .filter(s => symbolToCategory[s.sym] === cat)
            .sort((a, b) => b.indicators.score - a.indicators.score)
            .slice(0, 3);

        if (catSignals.length === 0) {
            finalSignals.push({
                category: cat,
                symbol: '',
                name: '',
                type: '無符合標的',
                tags: [],
                analysis: {
                    reason: '該分類所有標的均低於 60 分（跌破月線等），建議觀望',
                    entry_zone: '暫不建議進場',
                    stop_loss: 'N/A',
                    risk_warning: '趨勢偏弱，切勿逆勢接刀'
                },
                timestamp: new Date().toISOString()
            });
        } else {
            for (const s of catSignals) {
                console.log(`[!] Setup found for ${s.sym} (${cat})! Score: ${s.indicators.score}. Fetching AI analysis...`);
                const analysis = await getAIAnalysis(s.sym, s.indicators, {
                    name: s.name,
                    valuation: s.valuation,
                    insti: s.insti,
                    tags: s.tags,
                    isLowBase: false
                });
                finalSignals.push({
                    category: cat,
                    symbol: s.sym,
                    name: s.name,
                    type: s.indicators.typeDesc,
                    tags: s.tags,
                    metrics: s.metrics,
                    analysis: analysis,
                    timestamp: new Date().toISOString()
                });
            }
        }
    }

    // 2. Strict "低基期潛力股觀察" Category (Top 2 max)
    const selectedLowBase = lowBaseCandidates
        .sort((a, b) => (b.valuation.roe - a.valuation.roe) || (b.indicators.score - a.indicators.score))
        .slice(0, 2);

    console.log(`\n=== [${LOW_BASE_CATEGORY}] 篩選結果: 共 ${lowBaseCandidates.length} 檔符合，精選前 ${selectedLowBase.length} 檔 ===`);
    if (selectedLowBase.length === 0) {
        console.log('  -> 無符合嚴格條件標的，建議觀望。');
        finalSignals.push({
            category: LOW_BASE_CATEGORY,
            symbol: '',
            name: '',
            type: '建議觀望',
            tags: [],
            analysis: {
                reason: '目前無同時符合「ROE > 12%、本益比 < 22 倍、站上月線乖離 0%~6%、成交量為 5 日均量 1.1~2.0 倍」嚴格條件之個股，冷血量化風控官建議空手觀望。',
                entry_zone: '建議觀望，等待符合條件之低基期轉強訊號',
                stop_loss: 'N/A',
                risk_warning: '寧可空手觀望，絕不為了湊數而硬推高乖離或低效率標的'
            },
            timestamp: new Date().toISOString()
        });
    } else {
        for (const s of selectedLowBase) {
            console.log(`  -> 入選: ${s.sym} ${s.name} | ROE=${s.valuation.roe}% PE=${s.valuation.pe} 乖離=${s.indicators.bias20}% 量比=${s.indicators.volMultiplier}x | 標籤: ${s.tags.join('、')}`);
            const analysis = await getAIAnalysis(s.sym, s.indicators, {
                name: s.name,
                valuation: s.valuation,
                insti: s.insti,
                tags: s.tags,
                isLowBase: true
            });
            finalSignals.push({
                category: LOW_BASE_CATEGORY,
                symbol: s.sym,
                name: s.name,
                type: '低基期高ROE轉強',
                tags: s.tags,
                metrics: s.metrics,
                analysis: analysis,
                timestamp: new Date().toISOString()
            });
        }
    }

    // Collect all unique tags present across quotes & signals for frontend filter bar
    const tagCounts = {};
    for (const q of Object.values(quotes)) {
        for (const t of (q.tags || [])) {
            tagCounts[t] = (tagCounts[t] || 0) + 1;
        }
    }

    const output = {
        timestamp: new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }),
        availableTags: Object.entries(tagCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([tag, count]) => ({ tag, count })),
        signals: finalSignals,
        quotes: quotes
    };

    const docsDir = path.join(__dirname, 'docs');
    if (!fs.existsSync(docsDir)) {
        fs.mkdirSync(docsDir);
    }

    fs.writeFileSync(SIGNALS_FILE, JSON.stringify(output, null, 2));
    console.log(`\n--- ANALYSIS COMPLETE. ${finalSignals.length} SIGNALS FOUND. SAVED TO ${SIGNALS_FILE} ---`);
    process.exit(0);
}

run();
