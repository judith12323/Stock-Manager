/**
 * StokeManager - AI Stock Analysis Script
 * No external dependencies.
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const SIGNALS_FILE = path.join(__dirname, 'docs', 'signals.json');

const WATCH_CATEGORIES = {
    '權值與AI': ['2330', '2317', '2454', '2382', '3231', '2376', '2357', '2308', '2324', '3293'],
    '重電傳產': ['1503', '1513', '1514', '1519', '2603', '2609', '2615', '1504', '2618', '2610'],
    '熱門ETF': ['0050', '0056', '00878', '00919', '00929', '00713', '00915', '00918', '006208', '00922'],
    '設備強勢': ['3131', '3583', '6187', '3443', '6643', '2360', '6805', '5443', '3551', '3680']
};
const symbolToCategory = {};
for (const [cat, symbols] of Object.entries(WATCH_CATEGORIES)) {
    for (const sym of symbols) {
        symbolToCategory[sym] = cat;
    }
}
const WATCH_SYMBOLS = Object.keys(symbolToCategory);

/**
 * Fetch historical data from Yahoo Finance
 */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function fetchHistory(symbol, retries = 1) {
    const host = Math.random() > 0.5 ? 'query1.finance.yahoo.com' : 'query2.finance.yahoo.com';
    const pathUrl = `/v8/finance/chart/${symbol}.TW?interval=1d&range=60d`;
    
    return new Promise((resolve) => {
        const options = {
            hostname: host,
            path: pathUrl,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
            }
        };

        const req = https.get(options, (res) => {
            if (res.statusCode === 429) {
                if (retries > 0) {
                    console.warn(`429 Too Many Requests for ${symbol}. Retrying in 2s...`);
                    setTimeout(() => {
                        fetchHistory(symbol, retries - 1).then(resolve);
                    }, 2000);
                } else {
                    console.error(`Rate limit exceeded for ${symbol}. Skipping.`);
                    resolve(null);
                }
                return;
            }
            if (res.statusCode !== 200 && res.statusCode !== 429) {
                console.warn(`Status code ${res.statusCode} for ${symbol}. Skipping.`);
                resolve(null);
                return;
            }

            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    if (!json.chart || !json.chart.result || !json.chart.result[0]) {
                        throw new Error('Invalid JSON structure');
                    }
                    const result = json.chart.result[0];
                    const quotes = result.indicators.quote[0];
                    const timestamps = result.timestamp;
                    
                    if (!timestamps || !quotes.close) {
                         throw new Error('Missing data points');
                    }

                    const history = timestamps.map((t, i) => ({
                        date: new Date(t * 1000).toISOString().split('T')[0],
                        close: quotes.close[i],
                        volume: quotes.volume[i],
                        high: quotes.high[i],
                        low: quotes.low[i]
                    })).filter(h => h.close !== null);
                    
                    resolve({ symbol, history, name: result.meta.symbol });
                } catch (e) {
                    console.warn(`Fetch failed for ${symbol}: ${e.message}. Skipping.`);
                    resolve(null);
                }
            });
        });
        
        req.on('error', (e) => {
            console.warn(`Connection error for ${symbol}: ${e.message}. Skipping.`);
            resolve(null);
        });
    });
}

/**
 * Technical Indicators - Strict Bullish Filter
 */
function calculateIndicators(history) {
    if (history.length < 25) return { isBullish: false };

    const closes = history.map(h => h.close);
    const volumes = history.map(h => h.volume);
    const len = closes.length;
    
    // MAs
    const sma5 = closes.slice(-5).reduce((a, b) => a + b, 0) / 5;
    const sma10 = closes.slice(-10).reduce((a, b) => a + b, 0) / 10;
    const sma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const prevSma20 = closes.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
    
    // Volume Analysis (Compare today to avg of previous 5 days)
    const lastVol = volumes[len - 1];
    const prev5VolAvg = volumes.slice(-6, -1).reduce((a, b) => a + b, 0) / 5;
    
    // Simple RSI (14)
    let gains = 0, losses = 0;
    for (let i = len - 14; i < len; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gains += diff;
        else losses -= diff;
    }
    const rsi = 100 - (100 / (1 + (gains / 14) / (losses / 14 || 1)));

    const price = closes[len - 1];

    // --- Scoring System ---
    let score = 0;
    let reason = [];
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
    let typeDesc = score >= 80 ? '趨勢多頭' : '回測支撐觀察';

    return {
        price,
        sma5,
        sma10,
        sma20,
        rsi,
        volMultiplier: lastVol / prev5VolAvg,
        score,
        typeDesc,
        isBullish
    };
}

/**
 * AI Analysis via Gemini
 */
async function getAIAnalysis(symbol, indicators) {
    if (!GEMINI_API_KEY) {
        return {
            reason: "均線多頭且帶量突破",
            entry_zone: `${indicators.price.toFixed(2)} 附近`,
            stop_loss: `${indicators.sma20.toFixed(2)}`,
            risk_warning: "預設警語：請注意追高風險"
        };
    }

    const prompt = {
        contents: [{
            parts: [{
                text: `你是一位在台股管理資金的冷血量化交易風控官。你的首要任務是保住本金、降低最大回撤（Max Drawdown），絕不為了湊數而硬推股票。寧可空手觀望，也絕不推薦籌碼凌亂、量能萎縮或跌破關鍵支撐的標的。

請分析 ${symbol}：目前價格 ${indicators.price.toFixed(2)}，綜合評分 ${indicators.score} 分(${indicators.typeDesc})。請嚴格根據這些技術面數據，以客觀、冷靜的繁體中文，給出具體的交易計畫。必須回傳純 JSON 格式（不要加上 \`\`\`json 等 Markdown 標記，直接輸出 JSON 物件）：
{
  "reason": "直接點出均線多頭排列與量能支撐依據，禁止使用情緒化或過度樂觀的煽動字眼。",
  "entry_zone": "給予貼近 5 日線或 10 日線的合理回測觀察區間，禁止建議追高。",
  "stop_loss": "給出明確的防守價格（例如跌破 20 日月線或近期關鍵支撐即嚴格停損）。",
  "risk_warning": "一句話點出該檔目前最大的潛在風險（例如「乖離率偏大，切忌追高」或「量能尚未放大，須防假突破」）。"
}`
            }]
        }]
    };

    return new Promise((resolve) => {
        const defaultFallback = {
            reason: "分析結果解析失敗",
            entry_zone: "N/A",
            stop_loss: "N/A",
            risk_warning: "N/A"
        };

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
                            resolve(parsed);
                        } catch(e) {
                            resolve(defaultFallback);
                        }
                    } else {
                        resolve(defaultFallback);
                    }
                } catch (e) {
                    resolve(defaultFallback);
                }
            });
        });
        req.on('error', () => resolve(defaultFallback));
        req.write(JSON.stringify(prompt));
        req.end();
    });
}

// --- Multi-Source Fetching ---
async function fetchDailyOfficial() {
    const info = {};
    try {
        const twse = await new Promise((resolve) => {
            https.get('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL', res => {
                let data = ''; res.on('data', c => data+=c);
                res.on('end', () => {
                    try { resolve(JSON.parse(data)); } catch(e) { resolve(null); }
                });
            }).on('error', () => resolve(null));
        });
        if (twse && Array.isArray(twse)) {
            for (const row of twse) {
                let p = parseFloat(row.ClosingPrice);
                if (isNaN(p)) p = null;
                info[row.Code] = { price: p, name: row.Name, type: 'tse' };
            }
        }
    } catch(e) {}
    try {
        const tpex = await new Promise((resolve) => {
            https.get('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes', res => {
                let data = ''; res.on('data', c => data+=c);
                res.on('end', () => {
                    try { resolve(JSON.parse(data)); } catch(e) { resolve(null); }
                });
            }).on('error', () => resolve(null));
        });
        if (tpex && Array.isArray(tpex)) {
            for (const row of tpex) {
                let p = parseFloat(row.Close);
                if (isNaN(p)) p = null;
                info[row.SecuritiesCompanyCode] = { price: p, name: row.CompanyName, type: 'otc' };
            }
        }
    } catch(e) {}
    return info;
}

async function fetchGoogleFinance(symbol) {
    const fetchEx = (ex) => new Promise((resolve) => {
        const url = `https://www.google.com/finance/quote/${symbol}:${ex}`;
        const options = {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
            }
        };
        https.get(url, options, (res) => {
            if (res.statusCode !== 200) {
                resolve(null);
                return;
            }
            let data = '';
            res.on('data', c => data+=c);
            res.on('end', () => {
                let current = null;
                let prevClose = null;
                
                const lastPriceMatch = data.match(/data-last-price="([^"]+)"/);
                if (lastPriceMatch) current = parseFloat(lastPriceMatch[1].replace(/,/g, ''));
                
                const prevCloseMatch = data.match(/data-previous-close="([^"]+)"/);
                if (prevCloseMatch) prevClose = parseFloat(prevCloseMatch[1].replace(/,/g, ''));
                
                // Fallback to JSON payload if data attributes are missing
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
        }).on('error', () => resolve(null));
    });
    
    let res = await fetchEx('TPE');
    if (!res) res = await fetchEx('TPEX');
    return res;
}

/**
 * Main Runner
 */
async function run() {
    console.log('--- STARTING STRICT STOCK ANALYSIS ---');
    const allSignals = [];
    const quotes = {};
    
    console.log('Fetching official daily quotes...');
    const dailyOfficial = await fetchDailyOfficial();
    
    for (const sym of WATCH_SYMBOLS) {
        try {
            console.log(`Processing ${sym}...`);
            
            // Source 3: Yahoo History
            const data = await fetchHistory(sym);
            let yahooPrice = null;
            let prevClose = null;
            if (data && data.history.length >= 1) {
                yahooPrice = data.history[data.history.length - 1].close;
                if (data.history.length >= 2) {
                    prevClose = data.history[data.history.length - 2].close;
                }
            }
            
            // Source 1: Official
            const offInfo = dailyOfficial[sym] || {};
            const officialPrice = offInfo.price || null;
            
            // Source 4: Google Finance
            const gfData = await fetchGoogleFinance(sym);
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
            
            let stockName = offInfo.name || (data ? data.name : sym);
            // Fallback for prevClose if yahoo failed and GF failed
            if (finalPrevClose === null) {
                finalPrevClose = finalPrice; 
            }
            
            let stockType = offInfo.type || (gfData && gfData.ex === 'TPEX' ? 'otc' : 'tse');
            
            quotes[sym] = {
                current: finalPrice,
                prevClose: finalPrevClose,
                name: stockName,
                confidence: confidence,
                type: stockType
            };
            
            if (sym === '2330' || sym === '0050') {
                console.log(`[Validation ${sym}] GF: ${gfPrice}, Official: ${officialPrice} -> Final: ${finalPrice} (${confidence})`);
            }
            
            if (data && data.history.length >= 25) {
                const len = data.history.length;
                const indicators = calculateIndicators(data.history);
                // Patch the price for indicator score calculation using our validated price
                const historyClone = [...data.history];
                historyClone[len - 1].close = finalPrice;
                const validatedIndicators = calculateIndicators(historyClone);
                
                if (validatedIndicators.isBullish) {
                    allSignals.push({ sym, indicators: validatedIndicators, name: stockName });
                }
            }
            
            await sleep(500 + Math.random() * 500);
        } catch (e) {
            console.error(`Error processing ${sym}:`, e);
        }
    }

    const finalSignals = [];
    const catKeys = Object.keys(WATCH_CATEGORIES);
    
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
                analysis: '該分類所有標的均低於 60 分（跌破月線等），建議觀望',
                timestamp: new Date().toISOString()
            });
        } else {
            for (const s of catSignals) {
                console.log(`[!] Setup found for ${s.sym}! Score: ${s.indicators.score}. Fetching AI analysis...`);
                const analysis = await getAIAnalysis(s.sym, s.indicators);
                finalSignals.push({
                    category: cat,
                    symbol: s.sym,
                    name: s.name, 
                    type: s.indicators.typeDesc,
                    analysis: analysis,
                    timestamp: new Date().toISOString()
                });
            }
        }
    }

    const output = {
        timestamp: new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }),
        signals: finalSignals,
        quotes: quotes
    };

    const docsDir = path.join(__dirname, 'docs');
    if (!fs.existsSync(docsDir)) {
        fs.mkdirSync(docsDir);
    }

    fs.writeFileSync(SIGNALS_FILE, JSON.stringify(output, null, 2));
    console.log(`--- ANALYSIS COMPLETE. ${finalSignals.length} SIGNALS FOUND. SAVED TO ${SIGNALS_FILE} ---`);
    process.exit(0);
}

run();