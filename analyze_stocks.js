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
        return `進場觀察區間: ${indicators.price.toFixed(2)} 附近 | 停損防守價: ${indicators.sma20.toFixed(2)} | 短線動能理由: 均線多頭且帶量突破`;
    }

    const prompt = {
        contents: [{
            parts: [{
                text: `你是一位專業的台股操盤手。請分析 ${symbol}：目前價格 ${indicators.price.toFixed(2)}，綜合評分 ${indicators.score} 分(${indicators.typeDesc})。請嚴格根據這些技術面數據，給出具體的交易計畫，必須包含以下三點（請用純文字，不要用Markdown符號，直接條列）：1. 進場觀察區間：(給出具體價格區間) 2. 停損防守價：(給出具體跌破撤退價格) 3. 短線動能理由：(20字內簡述)。`
            }]
        }]
    };

    return new Promise((resolve) => {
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
                        resolve(json.candidates[0].content.parts[0].text.trim());
                    } else {
                        resolve('分析結果解析失敗。');
                    }
                } catch (e) {
                    resolve('分析獲取失敗。');
                }
            });
        });
        req.on('error', () => resolve('API 連線失敗。'));
        req.write(JSON.stringify(prompt));
        req.end();
    });
}

/**
 * Main Runner
 */
async function run() {
    console.log('--- STARTING STRICT STOCK ANALYSIS ---');
    const allSignals = [];
    const quotes = {};
    
    for (const sym of WATCH_SYMBOLS) {
        try {
            console.log(`Processing ${sym}...`);
            const data = await fetchHistory(sym);
            
            if (!data) {
                console.log(`Skipping ${sym} due to fetch error.`);
            } else {
                const len = data.history.length;
                if (len >= 2) {
                    quotes[sym] = {
                        current: data.history[len - 1].close,
                        prevClose: data.history[len - 2].close
                    };
                }
                const indicators = calculateIndicators(data.history);
                
                if (indicators.isBullish) {
                    allSignals.push({ sym, indicators });
                }
            }
            
            // Random delay between 0.5s and 1.0s to avoid rate limiting
            await sleep(500 + Math.random() * 500);
        } catch (e) {
            console.error(`Error processing ${sym}:`, e);
        }
    }

    const finalSignals = [];
    const catKeys = Object.keys(WATCH_CATEGORIES);
    
    for (const cat of catKeys) {
        // Filter and sort by score descending
        const catSignals = allSignals
            .filter(s => symbolToCategory[s.sym] === cat)
            .sort((a, b) => b.indicators.score - a.indicators.score)
            .slice(0, 3); // Top 3
            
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
                    name: s.sym, 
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

    // Ensure docs directory exists
    const docsDir = path.join(__dirname, 'docs');
    if (!fs.existsSync(docsDir)) {
        fs.mkdirSync(docsDir);
    }

    fs.writeFileSync(SIGNALS_FILE, JSON.stringify(output, null, 2));
    console.log(`--- ANALYSIS COMPLETE. ${finalSignals.length} SIGNALS FOUND. SAVED TO ${SIGNALS_FILE} ---`);
    process.exit(0);
}

run();