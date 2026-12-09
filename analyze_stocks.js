/**
 * StockManager - AI Stock Analysis & Plain-Text Rule Tag Engine
 * Features:
 * - Multi-source price verification (Google Finance, TWSE/TPEX Official, Yahoo Finance)
 * - Official valuation (PE, PB, ROE, Dividend Yield) from TWSE/TPEX OpenAPI
 * - Institutional investors buy/sell (三大法人買賣超) from TWSE T86 + TPEX Official + FinMind 5-day history
 * - Quarterly EPS & Gross Margin (毛利率) from FinMind Financial Statements
 * - 5-year cash dividend history from Yahoo Finance
 * - Plain-Text Rule Tags (白話文規則標籤, StockDigger style) for every tracked stock/ETF
 * - Strict "低基期潛力股觀察" watchlist (ROE > 12%, PE < 22, MA20 bias 0%~6%, Vol 1.1~2.0x)
 * - Zero external npm dependencies
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const FINMIND_TOKEN = process.env.FINMIND_TOKEN || '';
const SIGNALS_FILE = path.join(__dirname, 'docs', 'signals.json');
const TW_SYMBOLS_FILE = path.join(__dirname, 'docs', 'tw_symbols.json');

const WATCH_CATEGORIES = {
    '權值與AI': ['2330', '2317', '2454', '2382', '3231', '2376', '2357', '2308', '2324', '3293'],
    '重電傳產': ['1503', '1513', '1514', '1519', '2603', '2609', '2615', '1504', '2618', '2610'],
    '熱門ETF': ['0050', '0056', '00878', '00919', '00929', '00713', '00915', '00918', '006208', '00922'],
    '設備強勢': ['3131', '3583', '6187', '3443', '6643', '2360', '6805', '5443', '3551', '3680'],
    '記憶體面板': ['2408', '2344', '2337', '8299', '3260', '2409', '3481', '3034'],
    '散熱PCB': ['3017', '3324', '3653', '2383', '2368', '6274', '3037', '3189'],
    '網通光通訊': ['2345', '5388', '6285', '3363', '3450', '4979', '6442', '2412'],
    '金融生技': ['2881', '2882', '2891', '2884', '2886', '2892', '6446', '6472']
};

// 中小型與高獲利成長型潛力股候選池（供「低基期潛力股觀察」嚴格篩選）
const DARK_HORSE_POOL = ['2383', '3017', '3533', '6274', '8069', '3293', '2368', '3661', '5274', '6669'];

const LOW_BASE_CATEGORY = '低基期潛力股觀察';

const symbolToCategory = {};
for (const [cat, symbols] of Object.entries(WATCH_CATEGORIES)) {
    for (const sym of symbols) {
        symbolToCategory[sym] = cat;
    }
}
for (const sym of DARK_HORSE_POOL) {
    if (!symbolToCategory[sym]) {
        symbolToCategory[sym] = '潛力候選池';
    }
}
const WATCH_SYMBOLS = Object.keys(symbolToCategory);

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function isEtfSymbol(symbol) {
    return symbolToCategory[symbol] === '熱門ETF' || symbol.startsWith('00');
}

function parseIntComma(val) {
    if (val === null || val === undefined) return 0;
    const n = parseInt(String(val).replace(/,/g, '').trim(), 10);
    return isNaN(n) ? 0 : n;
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
 * Generic HTTPS Plain-Text GET helper with timeout (silent fail)
 */
function httpsGetText(url, headers = {}, timeoutMs = 8000) {
    return new Promise((resolve) => {
        const req = https.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/plain, text/markdown, text/html, */*',
                ...headers
            }
        }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                resolve({ statusCode: res.statusCode, text: null });
                return;
            }
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => resolve({ statusCode: 200, text: body }));
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy();
            resolve({ statusCode: 0, text: null });
        });

        req.on('error', () => resolve({ statusCode: 0, text: null }));
    });
}

/**
 * Full-Market Taiwan Stock Industry Taxonomy (GEMINI.md §5)
 * Covers all TWSE / TPEx industries (Semiconductors, Memory, Panel, Cooling, PCB/CCL,
 * Networking/Optical, Passive Components, ODM/Server, Power Grid, Shipping/Aviation,
 * Finance, Biotech, Materials/Traditional, Auto/Machinery, Consumer/Domestic, ETF/Macro)
 */
const INDUSTRY_THEMES = {
    semiconductor_ai: {
        label: '半導體／AI 晶片與先進封裝',
        keywords: ['半導體', 'AI 伺服器', 'AI伺服器', '先進封裝', 'CoWoS', '算力', '晶圓代工', 'GPU', 'ASIC', 'AI 晶片', 'AI晶片', '先進製程', 'IC設計', 'IC 設計', '半導體設備', '探針卡', '先進封測', '晶圓']
    },
    memory: {
        label: '記憶體（DRAM／NAND／HBM）',
        keywords: ['記憶體', 'DRAM', 'NAND', 'Flash', 'HBM', 'DDR5', 'DDR4', '快閃記憶體', '記憶體報價', '記憶體模組', '利基型記憶體', 'SSD']
    },
    panel_opto: {
        label: '面板與光電',
        keywords: ['面板', 'LCD', 'OLED', 'Micro LED', 'Mini LED', '電視面板', 'TV面板', '面板報價', '驅動IC', '偏光板', '車用面板', '光電']
    },
    cooling: {
        label: '散熱與液冷',
        keywords: ['散熱', '液冷', '水冷', '氣冷', '均熱片', '熱管', '冷板', 'CDU', '快接頭', 'AI 散熱', 'AI散熱']
    },
    pcb_ccl: {
        label: 'PCB／銅箔基板／載板',
        keywords: ['PCB', '載板', 'ABF', 'BT載板', '銅箔基板', 'CCL', '印刷電路板', 'HDI', '銅箔', '玻纖布', '高階板']
    },
    networking_optical: {
        label: '網通與光通訊',
        keywords: ['網通', '光通訊', 'CPO', '矽光子', '光收發模組', '800G', '1.6T', 'Wi-Fi 7', 'WiFi 7', '低軌衛星', '交換器', '基地台', '5G']
    },
    passive_comp: {
        label: '被動元件與電子零組件',
        keywords: ['被動元件', 'MLCC', '電感', '電阻', '電容', '鉭質電容', '連接器', '電源供應器', '機殼', '軸承', '電子零組件']
    },
    odm_server: {
        label: 'AI 伺服器代工與電腦週邊',
        keywords: ['伺服器代工', 'GB200', 'GB300', 'B200', 'AI 伺服器', 'AI伺服器', 'AI PC', 'AIPC', '筆電', '工業電腦', 'IPC', '機櫃', '組裝廠']
    },
    power_grid: {
        label: '重電／電網與儲能',
        keywords: ['重電', '電網', 'AI 電力', 'AI電力', '電力需求', '變壓器', '配電', '能源基礎建設', '核電', '電力設備', '儲能', '資料中心用電', '強韌電網', '綠能']
    },
    shipping_aviation: {
        label: '航運與航空',
        keywords: ['航運', '運價', '貨櫃', '海運', '航空', '塞港', '紅海', '散裝', 'SCFI', 'BDI', '貨運', '客運']
    },
    finance: {
        label: '金融與壽險',
        keywords: ['金融', '金控', '銀行', '壽險', '證券', '利差', '放款', '財富管理', '手續費收入', '壽險匯兌']
    },
    biotech: {
        label: '生技醫療與製藥',
        keywords: ['生技', '新藥', '製藥', 'CDMO', '醫材', '臨床', '藥證', 'FDA', '授權金', '學名藥', '生技醫療']
    },
    materials_trad: {
        label: '傳產原物料（鋼鐵／塑化／水泥／紡織）',
        keywords: ['鋼鐵', '鋼價', '塑化', '石化', '油價', '水泥', '紡織', '成衣', '製鞋', '造紙', '原物料', '銅價', '不鏽鋼', '橡膠', '化工']
    },
    auto_machinery: {
        label: '汽車／工具機與機器人',
        keywords: ['電動車', '車用', '汽車', '工具機', '自動化', '機器人', '人形機器人', '航太', '軍工', '無人機', '自行車']
    },
    consumer_domestic: {
        label: '內需消費／營建／觀光',
        keywords: ['食品', '營建', '房市', '建案', '觀光', '餐飲', '飯店', '百貨', '零售', '內需', '居家生活', '運動休閒']
    },
    etf_macro: {
        label: '市值／高股息 ETF 與景氣循環',
        keywords: ['高股息', '市值型', '景氣燈號', '景氣循環', '庫存回補', 'AI 需求', 'AI需求', '降息', '外資回補']
    }
};

// Official TWSE / TPEx industry code names & theme mapping (36 official codes)
const TWSE_INDUSTRY_CODE_NAME = {
    '01': '水泥工業', '02': '食品工業', '03': '塑膠工業', '04': '紡織纖維',
    '05': '電機機械', '06': '電器電纜', '08': '玻璃陶瓷', '09': '造紙工業',
    '10': '鋼鐵工業', '11': '橡膠工業', '12': '汽車工業', '13': '電子工業',
    '14': '建材營造業', '15': '航運業', '16': '觀光餐旅', '17': '金融保險業',
    '18': '貿易百貨業', '19': '綜合', '20': '其他業', '21': '化學工業',
    '22': '生技醫療業', '23': '油電燃氣業', '24': '半導體業', '25': '電腦及週邊設備業',
    '26': '光電業', '27': '通信網路業', '28': '電子零組件業', '29': '電子通路業',
    '30': '資訊服務業', '31': '其他電子業', '32': '文化創意業', '33': '農業科技業',
    '35': '綠能環保', '36': '數位雲端', '37': '運動休閒', '38': '居家生活'
};

const TWSE_INDUSTRY_CODE_TO_THEME = {
    '01': 'materials_trad', '02': 'consumer_domestic', '03': 'materials_trad', '04': 'materials_trad',
    '05': 'auto_machinery', '06': 'power_grid', '08': 'materials_trad', '09': 'materials_trad',
    '10': 'materials_trad', '11': 'materials_trad', '12': 'auto_machinery', '13': 'semiconductor_ai',
    '14': 'consumer_domestic', '15': 'shipping_aviation', '16': 'consumer_domestic', '17': 'finance',
    '18': 'consumer_domestic', '19': 'consumer_domestic', '20': 'consumer_domestic', '21': 'materials_trad',
    '22': 'biotech', '23': 'materials_trad', '24': 'semiconductor_ai', '25': 'odm_server',
    '26': 'panel_opto', '27': 'networking_optical', '28': 'passive_comp', '29': 'semiconductor_ai',
    '30': 'semiconductor_ai', '31': 'semiconductor_ai', '32': 'consumer_domestic', '33': 'consumer_domestic',
    '35': 'power_grid', '36': 'semiconductor_ai', '37': 'consumer_domestic', '38': 'consumer_domestic'
};

// High-precision sub-sector overrides for major Taiwan stocks whose sub-industry is finer than broad TWSE code
const SUBSECTOR_SYMBOL_OVERRIDES = {
    // Memory (DRAM / NAND / Flash / Modules)
    '2408': 'memory', '2344': 'memory', '2337': 'memory', '8299': 'memory', '3260': 'memory',
    '4967': 'memory', '8271': 'memory', '5289': 'memory', '2451': 'memory', '3006': 'memory', '6531': 'memory',
    // Panel & Opto
    '2409': 'panel_opto', '3481': 'panel_opto', '6116': 'panel_opto', '3034': 'panel_opto', '8069': 'panel_opto',
    // Cooling / Liquid Cooling
    '3017': 'cooling', '3324': 'cooling', '3653': 'cooling', '6805': 'cooling', '2421': 'cooling',
    '3483': 'cooling', '6230': 'cooling', '8996': 'cooling',
    // PCB / CCL / ABF Substrates
    '2383': 'pcb_ccl', '2368': 'pcb_ccl', '6274': 'pcb_ccl', '3037': 'pcb_ccl', '3189': 'pcb_ccl',
    '8046': 'pcb_ccl', '2313': 'pcb_ccl', '4958': 'pcb_ccl', '6191': 'pcb_ccl', '5469': 'pcb_ccl', '8358': 'pcb_ccl', '1815': 'pcb_ccl',
    // Networking / Optical / CPO
    '2345': 'networking_optical', '5388': 'networking_optical', '3363': 'networking_optical',
    '3450': 'networking_optical', '4979': 'networking_optical', '6442': 'networking_optical',
    '3163': 'networking_optical', '4908': 'networking_optical', '6285': 'networking_optical', '3596': 'networking_optical', '2412': 'networking_optical',
    // Finance & Biotech leaders
    '2881': 'finance', '2882': 'finance', '2891': 'finance', '2884': 'finance', '2886': 'finance', '2892': 'finance',
    '6446': 'biotech', '6472': 'biotech',
    // Passive Components & Electronic Components
    '2327': 'passive_comp', '2492': 'passive_comp', '2456': 'passive_comp', '6173': 'passive_comp',
    '2308': 'passive_comp', '3533': 'passive_comp', '3023': 'passive_comp',
    // ODM / AI Server Assembly
    '2317': 'odm_server', '2382': 'odm_server', '3231': 'odm_server', '6669': 'odm_server',
    '2376': 'odm_server', '2357': 'odm_server', '2324': 'odm_server', '2356': 'odm_server', '4938': 'odm_server',
    // Power Grid / Heavy Electrical / Energy
    '1503': 'power_grid', '1504': 'power_grid', '1513': 'power_grid', '1514': 'power_grid', '1519': 'power_grid',
    '1605': 'power_grid', '1609': 'power_grid', '6806': 'power_grid', '9958': 'power_grid',
    // Shipping / Aviation
    '2603': 'shipping_aviation', '2609': 'shipping_aviation', '2615': 'shipping_aviation',
    '2618': 'shipping_aviation', '2610': 'shipping_aviation', '2606': 'shipping_aviation',
    // Market-cap tech ETFs
    '0050': 'semiconductor_ai', '006208': 'semiconductor_ai', '00922': 'semiconductor_ai'
};

const GOOAYE_POSITIVE_TERMS = [
    '需求回溫', '需求強', '需求仍', '需求很好', '需求不墜', '需求持續', '需求爆發', '需求看增', '需求不錯',
    '訂單滿', '訂單能見度高', '能見度高', '能見度', '拉貨', '庫存回補', '庫存回溫', '庫存去化完成', '庫存去化', '庫存見底',
    '順風循環', '順風', '供不應求', '產能滿載', '報價回溫', '報價上漲', '基本面強', '支撐', '上修', '成長', '受惠', '強勁', '看旺', '正向', '回溫', '轉強'
];

const GOOAYE_CAUTION_TERMS = [
    '需求轉弱', '需求不如預期', '需求下滑', '庫存過高', '砍單', '下修',
    '雜音', '過熱', '泡沫', '利多出盡', '衰退', '風險高', '逆風'
];

// Financial News RSS anti-noise & substantive-signal filters (GEMINI.md §5)
const NEWS_NOISE_TERMS = [
    '漲停', '亮燈', '飆股', '飆漲', '飆翻', '明牌', '喊買', '喊進', '主力點名', '主力偷買',
    '目標價喊', '分析師', '名師', '盤中快訊', '盤中焦點', '熱門股', '概念股嗨', '搶反彈',
    '爆大量', '狂飆', '噴出', '看這檔', '這幾檔', '大戶偷買', '題材點火', '強攻漲停'
];

const NEWS_FUNDAMENTAL_TERMS = [
    '法說', '展望', '報價', '漲價', '合約價', '現貨價', '產能', '稼動率', '庫存', '去化',
    '拉貨', '訂單', '能見度', '資本支出', '出貨', '需求', '毛利率', '市況', '景氣', '回溫',
    '供不應求', '擴產', '放量', '成長', '上修', '營收', '獲利', '接單'
];

const NEWS_POSITIVE_TERMS = [
    '回溫', '成長', '看旺', '強勁', '供不應求', '漲價', '上揚', '走揚', '拉貨', '去化完成',
    '見底', '滿載', '能見度高', '上修', '暢旺', '受惠', '擴大', '增溫', '正向', '轉強', '穩健', '優於預期', '創高'
];

const NEWS_CAUTION_TERMS = [
    '衰退', '下滑', '砍單', '下修', '庫存過高', '需求疲軟', '報價下跌', '走跌', '承壓', '萎縮', '保守', '修正', '逆風', '不如預期'
];

function decodeXmlEntities(str) {
    return String(str || '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

function parseRssItems(xmlText, sourceName) {
    if (!xmlText || typeof xmlText !== 'string') return [];
    const items = [];
    const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    let match;
    while ((match = itemRegex.exec(xmlText)) !== null) {
        const block = match[1];
        const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const descMatch = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
        const title = decodeXmlEntities(titleMatch ? titleMatch[1] : '');
        const desc = decodeXmlEntities(descMatch ? descMatch[1] : '');
        if (title) {
            items.push({ source: sourceName, title, text: `${title}。${desc}` });
        }
    }
    return items;
}

/**
 * Fetch official TWSE + TPEx company industry directory (for all listed & OTC Taiwan stocks)
 */
async function fetchOfficialIndustryDirectory() {
    const dir = {};
    try {
        const [twseRes, tpexRes] = await Promise.all([
            httpsGetJson('https://openapi.twse.com.tw/v1/opendata/t187ap03_L', {}, 8000),
            httpsGetJson('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O', {}, 8000)
        ]);

        if (twseRes.data && Array.isArray(twseRes.data)) {
            for (const row of twseRes.data) {
                const code = String(row['公司代號'] || '').trim().toUpperCase();
                const indCode = String(row['產業別'] || '').trim().padStart(2, '0');
                const shortName = String(row['公司簡稱'] || '').trim();
                if (!code || !indCode) continue;
                const themeKey = SUBSECTOR_SYMBOL_OVERRIDES[code] || TWSE_INDUSTRY_CODE_TO_THEME[indCode] || null;
                if (themeKey) {
                    dir[code] = {
                        name: shortName || null,
                        themeKey,
                        industryCode: indCode,
                        industryName: TWSE_INDUSTRY_CODE_NAME[indCode] || INDUSTRY_THEMES[themeKey].label
                    };
                }
            }
        }

        if (tpexRes.data && Array.isArray(tpexRes.data)) {
            for (const row of tpexRes.data) {
                const code = String(row.SecuritiesCompanyCode || row['公司代號'] || '').trim().toUpperCase();
                const rawInd = String(row.SecuritiesIndustryCode || row['產業別'] || '').trim();
                const shortName = String(row.CompanyAbbreviation || row.CompanyName || row['公司簡稱'] || '').trim();
                const indCode = /^\d+$/.test(rawInd) ? rawInd.padStart(2, '0') : '';
                if (!code) continue;
                const themeKey = SUBSECTOR_SYMBOL_OVERRIDES[code] || (indCode ? TWSE_INDUSTRY_CODE_TO_THEME[indCode] : null);
                if (themeKey) {
                    dir[code] = {
                        name: shortName || null,
                        themeKey,
                        industryCode: indCode || null,
                        industryName: (indCode && TWSE_INDUSTRY_CODE_NAME[indCode]) || INDUSTRY_THEMES[themeKey].label
                    };
                }
            }
        }
        console.log(`Loaded official TWSE/TPEx industry directory for ${Object.keys(dir).length} stocks.`);
    } catch (err) {
        // Silent fallback to curated overrides & category defaults
    }
    return dir;
}

function getSectorThemeForSymbol(symbol, industryDir = null) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return null;
    if (SUBSECTOR_SYMBOL_OVERRIDES[sym]) return SUBSECTOR_SYMBOL_OVERRIDES[sym];
    if (industryDir && industryDir[sym] && industryDir[sym].themeKey) return industryDir[sym].themeKey;
    if (isEtfSymbol(sym)) return 'etf_macro';

    const cat = symbolToCategory[sym];
    if (cat === '權值與AI' || cat === '設備強勢' || cat === '潛力候選池') return 'semiconductor_ai';
    if (cat === '重電傳產') return 'power_grid';
    return null;
}

/**
 * Fetch Public Financial News RSS / APIs across ALL Taiwan Stock Industries (GEMINI.md §5)
 * Sources: MoneyDJ Industry RSS, Anue (鉅亨網) TW Stock API, UDN Money RSS, Yahoo TW Market RSS
 * Strictly filters out hype/limit-up chatter and retains only substantive fundamental industry signals.
 */
async function fetchFinancialNewsWindVane() {
    try {
        const [mdjStockRes, mdjIndRes, anueRes, udnRes, yahooRes] = await Promise.all([
            httpsGetText('https://www.moneydj.com/KMDJ/RssCenter.aspx?svc=NR&fno=1&arg=MB010000', {}, 8000),
            httpsGetText('https://www.moneydj.com/KMDJ/RssCenter.aspx?svc=NR&fno=1&arg=MB070100', {}, 8000),
            httpsGetJson('https://api.cnyes.com/media/api/v1/newslist/category/tw_stock?page=1&limit=40', {}, 8000),
            httpsGetText('https://money.udn.com/rssfeed/news/1001/5591/5612?ch=money', {}, 8000),
            httpsGetText('https://tw.stock.yahoo.com/rss?category=tw-market', {}, 8000)
        ]);

        const articles = [];
        const activeSources = new Set();

        const mdjItems = [
            ...parseRssItems(mdjStockRes.text, 'MoneyDJ'),
            ...parseRssItems(mdjIndRes.text, 'MoneyDJ')
        ];
        if (mdjItems.length > 0) {
            activeSources.add('MoneyDJ');
            articles.push(...mdjItems);
        }

        const anueRaw = anueRes.data && anueRes.data.items && Array.isArray(anueRes.data.items.data)
            ? anueRes.data.items.data
            : (anueRes.data && Array.isArray(anueRes.data.data) ? anueRes.data.data : []);
        if (anueRaw.length > 0) {
            activeSources.add('鉅亨網');
            for (const item of anueRaw) {
                const title = decodeXmlEntities(item.title || '');
                const summary = decodeXmlEntities(item.summary || '');
                if (title) {
                    articles.push({ source: '鉅亨網', title, text: `${title}。${summary}` });
                }
            }
        }

        const udnItems = parseRssItems(udnRes.text, '經濟日報');
        if (udnItems.length > 0) {
            activeSources.add('經濟日報');
            articles.push(...udnItems);
        }

        const yahooItems = parseRssItems(yahooRes.text, 'Yahoo財經');
        if (yahooItems.length > 0) {
            activeSources.add('Yahoo財經');
            articles.push(...yahooItems);
        }

        if (articles.length === 0) return null;

        // Deduplicate by title and apply strict anti-noise + fundamental-only filter
        const seenTitles = new Set();
        const substantiveArticles = [];
        for (const art of articles) {
            if (!art.title || seenTitles.has(art.title)) continue;
            seenTitles.add(art.title);
            if (NEWS_NOISE_TERMS.some(w => art.title.includes(w))) continue;
            if (!NEWS_FUNDAMENTAL_TERMS.some(w => art.text.includes(w))) continue;
            substantiveArticles.push(art);
        }

        const themeSignals = {};
        for (const [themeKey, cfg] of Object.entries(INDUSTRY_THEMES)) {
            let positiveHits = 0;
            let cautionHits = 0;
            const matchedKeywordsSet = new Set();
            const matchedSourcesSet = new Set();
            const headlines = [];

            for (const art of substantiveArticles) {
                const lowerText = art.text.toLowerCase();
                const hitKeywords = cfg.keywords.filter(kw => lowerText.includes(kw.toLowerCase()));
                if (hitKeywords.length === 0) continue;

                const hasCaution = NEWS_CAUTION_TERMS.some(w => art.text.includes(w));
                const hasPositive = NEWS_POSITIVE_TERMS.some(w => art.text.includes(w));

                if (hasPositive && !hasCaution) {
                    positiveHits++;
                    hitKeywords.forEach(kw => matchedKeywordsSet.add(kw));
                    matchedSourcesSet.add(art.source);
                    if (headlines.length < 2) headlines.push(art.title);
                } else if (hasCaution && !hasPositive) {
                    cautionHits++;
                    hitKeywords.forEach(kw => matchedKeywordsSet.add(kw));
                    matchedSourcesSet.add(art.source);
                    if (headlines.length < 2) headlines.push(art.title);
                }
            }

            if (positiveHits >= 1 && positiveHits >= cautionHits) {
                const matchedKeywords = [...matchedKeywordsSet].slice(0, 3);
                const sources = [...matchedSourcesSet];
                const kwText = matchedKeywords.length > 0 ? matchedKeywords.join('／') : cfg.label;
                const srcText = sources.length > 0 ? `（${sources.join('、')}）` : '';
                themeSignals[themeKey] = {
                    themeKey,
                    label: cfg.label,
                    sentiment: 'positive',
                    sources,
                    matchedKeywords,
                    headlines,
                    positiveHits,
                    cautionHits,
                    note: `產業報導參考：近期財經報導${srcText}指出 ${kwText} 需求、報價或訂單展望回溫。`
                };
            } else if (cautionHits >= 2 && cautionHits > positiveHits) {
                const matchedKeywords = [...matchedKeywordsSet].slice(0, 3);
                const sources = [...matchedSourcesSet];
                const kwText = matchedKeywords.length > 0 ? matchedKeywords.join('／') : cfg.label;
                const srcText = sources.length > 0 ? `（${sources.join('、')}）` : '';
                themeSignals[themeKey] = {
                    themeKey,
                    label: cfg.label,
                    sentiment: 'caution',
                    sources,
                    matchedKeywords,
                    headlines,
                    positiveHits,
                    cautionHits,
                    note: `產業報導提醒：近期財經報導${srcText}留意 ${kwText} 報價或需求仍有調整壓力。`
                };
            }
        }

        const activeThemes = Object.keys(themeSignals);
        console.log(`Loaded financial news wind-vane from [${[...activeSources].join(', ')}] (${substantiveArticles.length}/${articles.length} substantive articles); matched industries: ${activeThemes.length > 0 ? activeThemes.join(', ') : 'none'}.`);
        return {
            sources: [...activeSources],
            articleCount: substantiveArticles.length,
            themes: themeSignals
        };
    } catch (err) {
        // Silent skip per GEMINI.md §4 fallback rule
        return null;
    }
}

/**
 * Sector Wind-Vane Reference from Gooaye Transcript Archive (https://whatmkreallysaid.com/)
 * Strictly follows GEMINI.md §5:
 * - Scans ALL Taiwan stock industry themes (not limited to 4 categories)
 * - Only extracts supply-chain demand & inventory-cycle signals (never single-stock tips)
 * - Silent skip on network failure, timeout, or no clear positive sector signal
 */
async function fetchGooayeSectorWindVane() {
    try {
        const indexRes = await httpsGetJson('https://whatmkreallysaid.com/episodes.json', {}, 8000);
        if (!indexRes.data || !Array.isArray(indexRes.data) || indexRes.data.length === 0) {
            return null;
        }

        const latestEps = [...indexRes.data]
            .filter(ep => ep && ep.filename)
            .sort((a, b) => (Number(b.number) || 0) - (Number(a.number) || 0))
            .slice(0, 3);

        if (latestEps.length === 0) return null;

        const transcripts = await Promise.all(latestEps.map(async (ep) => {
            const epTag = ep.number ? `EP${ep.number}` : (ep.display_title || ep.title || '');
            const url = `https://whatmkreallysaid.com/episodes/${encodeURIComponent(ep.filename)}`;
            const mdRes = await httpsGetText(url, {}, 8000);
            const fallbackText = [ep.title, ep.description, ep.summary].filter(Boolean).join('。');
            return {
                epTag,
                date: ep.date || '',
                text: (mdRes.text && mdRes.text.length > 100) ? mdRes.text : fallbackText
            };
        }));

        const themeSignals = {};
        for (const [themeKey, cfg] of Object.entries(INDUSTRY_THEMES)) {
            let positiveHits = 0;
            let cautionHits = 0;
            const matchedKeywordsSet = new Set();
            const matchedEpsSet = new Set();

            for (const item of transcripts) {
                if (!item.text) continue;
                const sentences = item.text.split(/[。！？!\?\n]+/);
                for (const rawSent of sentences) {
                    const sent = rawSent.trim();
                    if (sent.length < 6) continue;
                    const hitKeywords = cfg.keywords.filter(kw => sent.toLowerCase().includes(kw.toLowerCase()));
                    if (hitKeywords.length === 0) continue;

                    const hasCaution = GOOAYE_CAUTION_TERMS.some(w => sent.includes(w));
                    const hasPositive = GOOAYE_POSITIVE_TERMS.some(w => sent.includes(w));

                    if (hasCaution) {
                        cautionHits++;
                    } else if (hasPositive) {
                        positiveHits++;
                        hitKeywords.forEach(kw => matchedKeywordsSet.add(kw));
                        if (item.epTag) matchedEpsSet.add(item.epTag);
                    }
                }
            }

            if (positiveHits >= 2 && positiveHits > cautionHits) {
                const matchedKeywords = [...matchedKeywordsSet].slice(0, 3);
                const matchedEpisodes = [...matchedEpsSet];
                const epText = matchedEpisodes.length > 0 ? `（${matchedEpisodes.join('、')}）` : '';
                const kwText = matchedKeywords.length > 0 ? matchedKeywords.join('／') : cfg.label;
                themeSignals[themeKey] = {
                    themeKey,
                    label: cfg.label,
                    matchedEpisodes,
                    matchedKeywords,
                    positiveHits,
                    cautionHits,
                    scoreBonus: 5,
                    note: `產業風向參考：近期股癌節目${epText}提及 ${kwText} 需求回溫或庫存／訂單具順風支撐。`
                };
            }
        }

        const checkedEpisodes = transcripts.map(t => ({ ep: t.epTag, date: t.date }));
        const activeThemes = Object.keys(themeSignals);
        console.log(`Loaded Gooaye transcript wind-vane (${checkedEpisodes.map(e => e.ep).join(', ')}); positive themes: ${activeThemes.length > 0 ? activeThemes.join(', ') : 'none'}.`);
        return {
            source: 'https://whatmkreallysaid.com/',
            checkedEpisodes,
            themes: themeSignals
        };
    } catch (err) {
        // Silent skip per user spec & GEMINI.md §4 fallback rule
        return null;
    }
}

function getSymbolWindVane(symbol, industryDir, gooayeWindVane, newsWindVane) {
    const themeKey = getSectorThemeForSymbol(symbol, industryDir);
    if (!themeKey) return null;

    const gooaye = (gooayeWindVane && gooayeWindVane.themes && gooayeWindVane.themes[themeKey]) || null;
    const news = (newsWindVane && newsWindVane.themes && newsWindVane.themes[themeKey]) || null;
    const indInfo = (industryDir && industryDir[symbol]) || null;
    const industryName = (indInfo && indInfo.industryName) || (INDUSTRY_THEMES[themeKey] && INDUSTRY_THEMES[themeKey].label) || null;

    if (!gooaye && !news) {
        return {
            themeKey,
            industryName,
            gooaye: null,
            news: null,
            isGooayeTailwind: false,
            scoreBonus: 0,
            note: ''
        };
    }

    const notes = [];
    if (gooaye && gooaye.note) notes.push(gooaye.note);
    if (news && news.note) notes.push(news.note);

    const newsBonus = (news && news.sentiment === 'positive') ? 3 : 0;
    const gooayeBonus = gooaye ? (Number(gooaye.scoreBonus) || 5) : 0;

    return {
        themeKey,
        industryName,
        gooaye,
        news,
        isGooayeTailwind: Boolean(gooaye),
        matchedEpisodes: gooaye ? gooaye.matchedEpisodes : [],
        matchedKeywords: gooaye ? gooaye.matchedKeywords : (news ? news.matchedKeywords : []),
        scoreBonus: gooayeBonus + newsBonus,
        note: notes.join(' ')
    };
}

/**
 * Fetch latest official Institutional Investors Buy/Sell (三大法人買賣超)
 * Sources:
 * - TWSE: https://www.twse.com.tw/rwd/zh/fund/T86?response=json&selectType=ALLBUT0999
 * - TPEX: https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=YYYY/MM/DD&response=json
 */
async function fetchOfficialInstitutionalDaily() {
    const map = {};

    // 1. TWSE T86 (Listed stocks & ETFs)
    const twseRes = await httpsGetJson(
        'https://www.twse.com.tw/rwd/zh/fund/T86?response=json&selectType=ALLBUT0999',
        {},
        8000
    );
    if (twseRes.data && twseRes.data.stat === 'OK' && Array.isArray(twseRes.data.data)) {
        const fields = twseRes.data.fields || [];
        const codeIdx = 0;
        const foreignIdx = fields.findIndex(f => f.includes('外陸資買賣超股數') && !f.includes('外資自營商')) >= 0
            ? fields.findIndex(f => f.includes('外陸資買賣超股數') && !f.includes('外資自營商'))
            : 4;
        const trustIdx = fields.findIndex(f => f.includes('投信買賣超股數')) >= 0
            ? fields.findIndex(f => f.includes('投信買賣超股數'))
            : 10;
        const dealerIdx = fields.findIndex(f => f.includes('自營商買賣超股數') && !f.includes('自行') && !f.includes('避險')) >= 0
            ? fields.findIndex(f => f.includes('自營商買賣超股數') && !f.includes('自行') && !f.includes('避險'))
            : 11;

        for (const row of twseRes.data.data) {
            const code = String(row[codeIdx] || '').trim();
            if (!code) continue;
            map[code] = {
                foreignLatestNet: Math.round(parseIntComma(row[foreignIdx]) / 1000),
                trustLatestNet: Math.round(parseIntComma(row[trustIdx]) / 1000),
                dealerLatestNet: Math.round(parseIntComma(row[dealerIdx]) / 1000),
                source: 'TWSE_T86'
            };
        }
        console.log(`Loaded TWSE T86 official institutional data (${Object.keys(map).length} symbols).`);
    } else {
        console.log('TWSE T86 unavailable from current network; will use FinMind institutional data for TSE symbols.');
    }

    // 2. TPEX Official Institutional Daily Trade (try last 5 calendar days to hit latest trading day)
    let tpexLoaded = 0;
    for (let offset = 0; offset < 5; offset++) {
        const d = new Date(Date.now() - offset * 24 * 3600 * 1000);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const tpexUrl = `https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=${yyyy}/${mm}/${dd}&response=json`;
        const tpexRes = await httpsGetJson(tpexUrl, {}, 8000);
        const rows = tpexRes.data && tpexRes.data.tables && tpexRes.data.tables[0] && tpexRes.data.tables[0].data;
        if (Array.isArray(rows) && rows.length > 0) {
            for (const row of rows) {
                const code = String(row[0] || '').trim();
                if (!code) continue;
                // TPEX columns: [10]=外資及陸資合計買賣超股數, [13]=投信買賣超股數, [22]=自營商合計買賣超股數
                map[code] = {
                    foreignLatestNet: Math.round(parseIntComma(row[10]) / 1000),
                    trustLatestNet: Math.round(parseIntComma(row[13]) / 1000),
                    dealerLatestNet: Math.round(parseIntComma(row[22]) / 1000),
                    source: `TPEX_${yyyy}${mm}${dd}`
                };
                tpexLoaded++;
            }
            console.log(`Loaded TPEX official institutional data for ${yyyy}/${mm}/${dd} (${tpexLoaded} symbols).`);
            break;
        }
    }

    return map;
}

/**
 * Fetch historical OHLCV data from Yahoo Finance (supports .TW and .TWO)
 */
async function fetchHistory(symbol, marketType = 'tse', retries = 1) {
    const primarySuffix = marketType === 'otc' ? 'TWO' : 'TW';
    const fallbackSuffix = marketType === 'otc' ? 'TW' : 'TWO';

    const fetchBySuffix = async (suffix, retryCount) => {
        const host = Math.random() > 0.5 ? 'query1.finance.yahoo.com' : 'query2.finance.yahoo.com';
        const url = `https://${host}/v8/finance/chart/${symbol}.${suffix}?interval=1d&range=1y`;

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
 * Fetch 5-year cash dividend history from Yahoo Finance chart events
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
 * Fetch 5-day Institutional Investors Buy/Sell via FinMind and merge with official TWSE/TPEX latest day
 */
async function fetchInstitutional(symbol, officialDaily = null) {
    const startDt = new Date(Date.now() - 21 * 24 * 3600 * 1000);
    const startDate = startDt.toISOString().split('T')[0];
    let url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${symbol}&start_date=${startDate}`;
    if (FINMIND_TOKEN) url += `&token=${FINMIND_TOKEN}`;

    const res = await httpsGetJson(url);
    if (!res.data || res.data.status !== 200 || !Array.isArray(res.data.data) || res.data.data.length === 0) {
        if (officialDaily) {
            return {
                daysCount: 1,
                latestDate: null,
                foreignBuyDays: officialDaily.foreignLatestNet > 0 ? 1 : 0,
                foreignNet5d: officialDaily.foreignLatestNet,
                foreignLatestNet: officialDaily.foreignLatestNet,
                trustBuyDays: officialDaily.trustLatestNet > 0 ? 1 : 0,
                trustNet5d: officialDaily.trustLatestNet,
                trustLatestNet: officialDaily.trustLatestNet,
                dealerNet5d: officialDaily.dealerLatestNet
            };
        }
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
    const recent10 = dates.slice(-10);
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

    let foreignNet10d = 0;
    let trustNet10d = 0;
    for (const dt of recent10) {
        const d = byDate[dt];
        foreignNet10d += d.foreign;
        trustNet10d += d.trust;
    }

    const latestDay = byDate[recent5[recent5.length - 1]];
    const fmForeignLatest = Math.round(latestDay.foreign / 1000);
    const fmTrustLatest = Math.round(latestDay.trust / 1000);
    const f10 = Math.round(foreignNet10d / 1000);
    const t10 = Math.round(trustNet10d / 1000);
    let instiAligned = 'mixed';
    if (f10 > 0 && t10 > 0) instiAligned = 'buy';
    else if (f10 < 0 && t10 < 0) instiAligned = 'sell';

    return {
        daysCount: recent5.length,
        daysCount10d: recent10.length,
        latestDate: recent5[recent5.length - 1],
        foreignBuyDays,
        foreignNet5d: Math.round(foreignNet5d / 1000),
        foreignNet10d: f10,
        foreignLatestNet: officialDaily ? officialDaily.foreignLatestNet : fmForeignLatest,
        trustBuyDays,
        trustNet5d: Math.round(trustNet5d / 1000),
        trustNet10d: t10,
        trustLatestNet: officialDaily ? officialDaily.trustLatestNet : fmTrustLatest,
        dealerNet5d: Math.round(dealerNet5d / 1000),
        instiAligned
    };
}

/**
 * Fetch Monthly Revenue YoY (近 3 個月單月營收年增率) via FinMind (GEMINI.md §2.3)
 */
async function fetchMonthlyRevenueYoY(symbol) {
    if (isEtfSymbol(symbol)) return null;
    try {
        const startDt = new Date(Date.now() - 560 * 24 * 3600 * 1000); // ~18 months to compute 3 months YoY
        const startDate = startDt.toISOString().split('T')[0];
        let url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMonthRevenue&data_id=${symbol}&start_date=${startDate}`;
        if (FINMIND_TOKEN) url += `&token=${FINMIND_TOKEN}`;

        const res = await httpsGetJson(url, {}, 10000);
        if (!res.data || res.data.status !== 200 || !Array.isArray(res.data.data) || res.data.data.length === 0) {
            return null;
        }

        const byYM = {};
        for (const r of res.data.data) {
            const y = Number(r.revenue_year);
            const m = Number(r.revenue_month);
            const rev = Number(r.revenue);
            if (y > 2000 && m >= 1 && m <= 12 && rev > 0) {
                const key = `${y}-${String(m).padStart(2, '0')}`;
                byYM[key] = { year: y, month: m, revenue: rev };
            }
        }

        const sortedKeys = Object.keys(byYM).sort();
        const yoyList = [];
        for (const key of sortedKeys) {
            const cur = byYM[key];
            const prevKey = `${cur.year - 1}-${String(cur.month).padStart(2, '0')}`;
            const prev = byYM[prevKey];
            if (prev && prev.revenue > 0) {
                const yoy = Number((((cur.revenue - prev.revenue) / prev.revenue) * 100).toFixed(1));
                yoyList.push({ month: key, yoy });
            }
        }

        if (yoyList.length === 0) return null;
        const recent3 = yoyList.slice(-3);
        const latest = recent3[recent3.length - 1].yoy;
        const prev = recent3.length >= 2 ? recent3[recent3.length - 2].yoy : null;
        const avg3 = Number((recent3.reduce((s, x) => s + x.yoy, 0) / recent3.length).toFixed(1));

        let trend = 'steady';
        if (latest < 0 && avg3 < 0) {
            trend = 'declining';
        } else if (latest >= 10 && (prev === null || latest >= prev)) {
            trend = 'accelerating';
        } else if (prev !== null && latest < prev - 3) {
            trend = 'slowing';
        } else if (latest > 0) {
            trend = 'steady';
        } else {
            trend = 'declining';
        }

        return {
            latestMonth: recent3[recent3.length - 1].month,
            revYoYLatest: latest,
            revYoYAvg3m: avg3,
            revYoY3m: recent3,
            revTrend: trend
        };
    } catch (e) {
        return null;
    }
}

/**
 * Fetch 5-year PE Band (5 年本益比位階：偏低 / 合理 / 偏高) via FinMind TaiwanStockPER
 */
async function fetchPeBand5Y(symbol, currentPe = null) {
    if (isEtfSymbol(symbol) || !currentPe || currentPe <= 0) return null;
    try {
        const startDt = new Date(Date.now() - 5 * 365 * 24 * 3600 * 1000);
        const startDate = startDt.toISOString().split('T')[0];
        let url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPER&data_id=${symbol}&start_date=${startDate}`;
        if (FINMIND_TOKEN) url += `&token=${FINMIND_TOKEN}`;

        const res = await httpsGetJson(url, {}, 10000);
        if (!res.data || res.data.status !== 200 || !Array.isArray(res.data.data) || res.data.data.length < 20) {
            return null;
        }
        const validPes = res.data.data
            .map(r => Number(r.PER))
            .filter(v => Number.isFinite(v) && v > 0 && v < 150)
            .sort((a, b) => a - b);
        if (validPes.length < 20) return null;

        const q = (p) => validPes[Math.min(validPes.length - 1, Math.max(0, Math.floor(validPes.length * p)))];
        const pe5yLow = Number(q(0.25).toFixed(1));
        const pe5yMid = Number(q(0.50).toFixed(1));
        const pe5yHigh = Number(q(0.75).toFixed(1));

        let peBand = 'fair';
        if (currentPe <= pe5yLow) peBand = 'low';
        else if (currentPe >= pe5yHigh) peBand = 'high';

        return { peBand, pe5yLow, pe5yMid, pe5yHigh };
    } catch (e) {
        return null;
    }
}

/**
 * Fetch Quarterly Financial Statements (EPS + Gross Margin 毛利率) via FinMind
 */
async function fetchFinancialStatements(symbol) {
    if (isEtfSymbol(symbol)) return null;
    const startDt = new Date(Date.now() - 800 * 24 * 3600 * 1000); // ~8 quarters
    const startDate = startDt.toISOString().split('T')[0];
    let url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockFinancialStatements&data_id=${symbol}&start_date=${startDate}`;
    if (FINMIND_TOKEN) url += `&token=${FINMIND_TOKEN}`;

    const res = await httpsGetJson(url);
    if (!res.data || res.data.status !== 200 || !Array.isArray(res.data.data)) {
        return null;
    }

    const rows = res.data.data;

    // 1. Quarterly EPS
    const epsRows = rows
        .filter(r => r.type === 'EPS' && r.value !== null && r.value !== undefined)
        .sort((a, b) => a.date.localeCompare(b.date));

    let latestEps = null;
    let prevEps = null;
    let ttmEps = null;
    let prevTtmEps = null;
    let turnaround = false;

    if (epsRows.length > 0) {
        latestEps = Number(epsRows[epsRows.length - 1].value);
        if (epsRows.length >= 2) {
            prevEps = Number(epsRows[epsRows.length - 2].value);
        }
        if (epsRows.length >= 4) {
            ttmEps = Number(epsRows.slice(-4).reduce((s, r) => s + Number(r.value), 0).toFixed(2));
        }
        if (epsRows.length >= 8) {
            prevTtmEps = Number(epsRows.slice(-8, -4).reduce((s, r) => s + Number(r.value), 0).toFixed(2));
        }
        // 最新一季單季 EPS > 0 且上一季 EPS <= 0，或近四季累計由虧轉正
        turnaround = (prevEps !== null && latestEps > 0 && prevEps <= 0) ||
            (prevTtmEps !== null && ttmEps !== null && prevTtmEps <= 0 && ttmEps > 0);
    }

    // 2. Latest Quarter Gross Margin (毛利率 = GrossProfit / Revenue * 100)
    const revRows = rows.filter(r => r.type === 'Revenue' && r.value > 0);
    const gpRows = rows.filter(r => r.type === 'GrossProfit' && r.value !== null && r.value !== undefined);
    let grossMargin = null;
    if (revRows.length > 0 && gpRows.length > 0) {
        const gpByDate = {};
        for (const r of gpRows) gpByDate[r.date] = Number(r.value);
        const sortedRev = revRows.sort((a, b) => a.date.localeCompare(b.date));
        for (let i = sortedRev.length - 1; i >= 0; i--) {
            const dt = sortedRev[i].date;
            if (gpByDate[dt] !== undefined) {
                grossMargin = Number(((gpByDate[dt] / Number(sortedRev[i].value)) * 100).toFixed(2));
                break;
            }
        }
    }

    return {
        latestDate: epsRows.length > 0 ? epsRows[epsRows.length - 1].date : null,
        latestEps,
        prevEps,
        ttmEps,
        grossMargin,
        turnaround
    };
}

/**
 * Fetch Free Cash Flow (自由現金流 = 營業活動現金流 - 資本支出) via FinMind
 */
async function fetchCashFlow(symbol) {
    if (isEtfSymbol(symbol)) return null;
    const startDt = new Date(Date.now() - 400 * 24 * 3600 * 1000);
    const startDate = startDt.toISOString().split('T')[0];
    let url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockCashFlowsStatement&data_id=${symbol}&start_date=${startDate}`;
    if (FINMIND_TOKEN) url += `&token=${FINMIND_TOKEN}`;

    const res = await httpsGetJson(url);
    if (!res.data || res.data.status !== 200 || !Array.isArray(res.data.data) || res.data.data.length === 0) {
        return null;
    }

    const rows = res.data.data;
    const dates = [...new Set(rows.map(r => r.date))].sort();
    for (let i = dates.length - 1; i >= 0; i--) {
        const dt = dates[i];
        const dayRows = rows.filter(r => r.date === dt);
        const ocfRow = dayRows.find(r =>
            r.type === 'CashFlowsFromOperatingActivities' ||
            r.type === 'NetCashInflowFromOperatingActivities'
        );
        if (!ocfRow) continue;
        const capexRow = dayRows.find(r =>
            r.type === 'PropertyAndPlantAndEquipment' ||
            (r.origin_name && r.origin_name.includes('取得不動產'))
        );
        const ocf = Number(ocfRow.value) || 0;
        const capex = capexRow ? Math.abs(Number(capexRow.value) || 0) : 0;
        const fcf = ocf - capex;
        return {
            date: dt,
            ocfBillion: Number((ocf / 1e8).toFixed(2)),
            capexBillion: Number((capex / 1e8).toFixed(2)),
            fcfBillion: Number((fcf / 1e8).toFixed(2))
        };
    }
    return null;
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
function getIsoWeekKey(dateStr) {
    const dt = new Date(`${dateStr}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) return null;
    const dayNum = dt.getUTCDay() || 7;
    dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((dt - yearStart) / 86400000) + 1) / 7);
    return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Aggregate daily OHLCV into weekly closes and compute 20-week MA trend (偏多 / 盤整 / 偏空 / 資料不足)
 */
function calculateWeeklyTrend(history) {
    if (!Array.isArray(history) || history.length === 0) {
        return { weeklyTrend: '資料不足', weeklyMa20: null, weeklyBias20: null, weeksCount: 0 };
    }
    const weeklyMap = new Map();
    for (const bar of history) {
        if (!bar || !bar.date || !Number.isFinite(Number(bar.close)) || Number(bar.close) <= 0) continue;
        const wk = getIsoWeekKey(bar.date);
        if (!wk) continue;
        weeklyMap.set(wk, Number(bar.close));
    }
    const weeklyCloses = Array.from(weeklyMap.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(entry => entry[1]);
    const weeksCount = weeklyCloses.length;
    if (weeksCount < 20) {
        return { weeklyTrend: '資料不足', weeklyMa20: null, weeklyBias20: null, weeksCount };
    }

    const weeklyMa20 = weeklyCloses.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const prevWeeklyMa20 = weeksCount >= 21
        ? weeklyCloses.slice(-21, -1).reduce((a, b) => a + b, 0) / 20
        : null;
    const latestClose = weeklyCloses[weeksCount - 1];
    const weeklyBias20 = weeklyMa20 > 0 ? ((latestClose - weeklyMa20) / weeklyMa20) * 100 : null;

    let weeklyTrend = '盤整';
    if (weeklyBias20 !== null) {
        if (weeklyBias20 > 2 || (weeklyBias20 > 0.5 && prevWeeklyMa20 !== null && weeklyMa20 > prevWeeklyMa20)) {
            weeklyTrend = '偏多';
        } else if (weeklyBias20 < -2 || (weeklyBias20 < -0.5 && prevWeeklyMa20 !== null && weeklyMa20 < prevWeeklyMa20)) {
            weeklyTrend = '偏空';
        }
    }

    return {
        weeklyTrend,
        weeklyMa20: Number(weeklyMa20.toFixed(2)),
        weeklyBias20: weeklyBias20 !== null ? Number(weeklyBias20.toFixed(2)) : null,
        weeksCount
    };
}

/**
 * Compute objective Trade Idea / Risk-Reward plan from OHLCV history & MA20:
 * - entryRange: MA20 ± 2%
 * - invalidationPrice: MA20 - 2%
 * - targetPrice: recent 60D swing high or MA20 + 8% (more reasonable upside reference)
 * - rrRatio: (targetPrice - price) / (price - invalidationPrice), or 'N/A' when denominator <= 0 or insufficient data
 */
function calculateTradePlan(history, indicators) {
    if (!indicators || !Number.isFinite(indicators.price) || indicators.price <= 0 || !Number.isFinite(indicators.sma20) || indicators.sma20 <= 0) {
        return {
            entryRange: 'N/A',
            invalidationPrice: null,
            targetPrice: null,
            rrRatio: 'N/A'
        };
    }

    const price = Number(indicators.price);
    const sma20 = Number(indicators.sma20);
    const entryLow = Number((sma20 * 0.98).toFixed(2));
    const entryHigh = Number((sma20 * 1.02).toFixed(2));
    const entryRange = `${entryLow.toFixed(2)} ~ ${entryHigh.toFixed(2)}`;
    const invalidationPrice = entryLow;

    const ma20Plus8 = Number((sma20 * 1.08).toFixed(2));
    let high60 = null;
    if (Array.isArray(history) && history.length > 0) {
        const recent60 = history.slice(-60);
        let maxVal = 0;
        for (const bar of recent60) {
            const candidate = Number(bar && bar.high !== null && bar.high !== undefined ? bar.high : (bar ? bar.close : 0));
            if (Number.isFinite(candidate) && candidate > maxVal) {
                maxVal = candidate;
            }
        }
        if (maxVal > 0) high60 = Number(maxVal.toFixed(2));
    }

    let targetPrice = ma20Plus8;
    if (high60 !== null && high60 > price && ma20Plus8 > price) {
        targetPrice = high60 <= price * 1.35 ? Math.max(high60, ma20Plus8) : ma20Plus8;
    } else if (high60 !== null && high60 > price) {
        targetPrice = high60;
    } else if (ma20Plus8 > price) {
        targetPrice = ma20Plus8;
    } else {
        targetPrice = high60 !== null ? Math.max(high60, ma20Plus8) : ma20Plus8;
    }
    targetPrice = Number(targetPrice.toFixed(2));

    const risk = price - invalidationPrice;
    const reward = targetPrice - price;
    const rrRatio = (risk > 0 && reward > 0 && Number.isFinite(reward / risk))
        ? Number((reward / risk).toFixed(2))
        : 'N/A';

    return {
        entryRange,
        invalidationPrice,
        targetPrice,
        rrRatio
    };
}

function calculateIndicators(history) {
    if (!history || history.length < 25) return { isBullish: false };

    const closes = history.map(h => h.close);
    const volumes = history.map(h => Number(h.volume) || 0);
    const len = closes.length;

    const sma5 = closes.slice(-5).reduce((a, b) => a + b, 0) / 5;
    const sma10 = closes.slice(-10).reduce((a, b) => a + b, 0) / 10;
    const sma20 = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const prevSma20 = closes.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
    const sma60 = len >= 60 ? closes.slice(-60).reduce((a, b) => a + b, 0) / 60 : null;

    let lastVol = volumes[len - 1];
    let prev5Slice = volumes.slice(-6, -1);
    if (lastVol === 0 && len >= 7 && volumes[len - 2] > 0) {
        lastVol = volumes[len - 2];
        prev5Slice = volumes.slice(-7, -2);
    }
    const prev5VolAvg = prev5Slice.reduce((a, b) => a + b, 0) / 5;
    const volMultiplier = prev5VolAvg > 0 ? lastVol / prev5VolAvg : 0;

    let gains = 0, losses = 0;
    for (let i = len - 14; i < len; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff >= 0) gains += diff;
        else losses -= diff;
    }
    const rsi = 100 - (100 / (1 + (gains / 14) / (losses / 14 || 1)));

    const price = closes[len - 1];
    const bias20 = sma20 > 0 ? ((price - sma20) / sma20) * 100 : null;
    const bias60 = (sma60 && sma60 > 0) ? ((price - sma60) / sma60) * 100 : null;

    let score = 0;
    if (price > sma20) score += 35;
    if (sma5 > sma10 || price > sma5) score += 25;
    if (lastVol > (0.85 * prev5VolAvg)) score += 20;
    if (rsi >= 45 && rsi <= 80) score += 20;

    const isBullish = score >= 60;
    const typeDesc = score >= 80 ? '趨勢多頭' : '回測支撐觀察';

    return {
        price,
        sma5,
        sma10,
        sma20,
        sma60,
        prevSma20,
        bias20: bias20 !== null ? Number(bias20.toFixed(2)) : null,
        bias60: bias60 !== null ? Number(bias60.toFixed(2)) : null,
        rsi: Number(rsi.toFixed(1)),
        volMultiplier: Number(volMultiplier.toFixed(2)),
        score,
        typeDesc,
        isBullish
    };
}

/**
 * Daily Holding Status & Plain-Language Action Advice (GEMINI.md §2)
 * Uses MA20/MA60 bias + 3-month revenue YoY momentum + 10-day institutional alignment
 */
function generateDailyAdvice(symbol, indicators, valuation, insti, revInfo, windVane = null) {
    const etf = isEtfSymbol(symbol);
    const bias20 = indicators && indicators.bias20 !== null ? indicators.bias20 : null;
    const bias60 = indicators && indicators.bias60 !== null ? indicators.bias60 : null;
    const revYoY = revInfo && revInfo.revYoYLatest !== null ? revInfo.revYoYLatest : null;
    const revTrend = revInfo ? revInfo.revTrend : null;
    const instiAligned = insti ? insti.instiAligned : null;
    const isFundamentalSolid = etf
        ? true
        : (revYoY !== null ? revYoY >= 0 : (valuation && valuation.roe !== null ? valuation.roe >= 10 : true));

    // Classify strictly into GEMINI.md's 3 trend states
    let trendClass = '漲多修正找支撐';
    if ((revTrend === 'declining' && (bias20 === null || bias20 < 0)) || (instiAligned === 'sell' && bias20 !== null && bias20 < -3)) {
        trendClass = '基本面轉弱／利多出盡';
    } else if (bias20 !== null && bias20 >= 0 && (etf || revTrend === 'accelerating' || revTrend === 'steady' || instiAligned === 'buy')) {
        trendClass = '基本面轉強的起漲期';
    } else if (bias20 !== null && bias20 < 0 && isFundamentalSolid) {
        trendClass = '漲多修正找支撐';
    }

    const revText = !etf && revYoY !== null
        ? `近月營收年增 ${revYoY >= 0 ? '+' : ''}${revYoY}%`
        : (etf && valuation && valuation.yield ? `殖利率約 ${valuation.yield}%` : '基本面維持穩健');

    // Auxiliary reference note & bonus from Gooaye transcript + Financial News RSS (never apply positive bias to weak/declining stocks)
    const canAttachWindVane = Boolean(windVane && windVane.note && trendClass !== '基本面轉弱／利多出盡');
    const windSuffix = canAttachWindVane ? ` ${windVane.note}` : '';
    const windBonus = canAttachWindVane ? (Number(windVane.scoreBonus) || 0) : 0;
    const cautionNewsSuffix = (windVane && windVane.news && windVane.news.sentiment === 'caution' && windVane.news.note)
        ? ` ${windVane.news.note}`
        : '';

    // 1. Short-term overheated
    if (bias20 !== null && bias20 > 10) {
        return {
            badge: '短線過熱／留意分批停利',
            light: 'yellow',
            trendClass,
            windVaneBonus: windBonus,
            summary: `現價高於月線 ${bias20.toFixed(1)}% 乖離偏大，${revText}，建議避免追高並評估分批鎖利。${windSuffix}`
        };
    }

    // 2. Weak fundamentals / broken trend (strictly ignore podcast optimism when fundamentals break)
    if (trendClass === '基本面轉弱／利多出盡' || (bias60 !== null && bias60 < -5 && !isFundamentalSolid)) {
        const maNote = bias60 !== null && bias60 < 0
            ? `跌破季線 ${Math.abs(bias60).toFixed(1)}%`
            : (bias20 !== null && bias20 < 0 ? `位於月線下方 ${Math.abs(bias20).toFixed(1)}%` : '均線轉弱');
        return {
            badge: '動能轉弱／嚴守紀律',
            light: 'red',
            trendClass: '基本面轉弱／利多出盡',
            windVaneBonus: 0,
            summary: `${maNote}且${!etf && revYoY !== null ? `營收年增 ${revYoY}%` : '籌碼偏空'}，建議先觀望並檢視部位風險。${cautionNewsSuffix}`
        };
    }

    // 3. Pullback near MA60 support with solid fundamentals (low-base / staged add zone)
    if (bias60 !== null && bias60 >= -3 && bias60 <= 4 && (bias20 === null || bias20 <= 2) && isFundamentalSolid) {
        return {
            badge: '低檔觀察／可分批加碼',
            light: 'green',
            trendClass: '漲多修正找支撐',
            windVaneBonus: windBonus,
            summary: `回測季線支撐（季線乖離 ${bias60 >= 0 ? '+' : ''}${bias60.toFixed(1)}%）且${revText}，可採零股分批觀察切入。${windSuffix}`
        };
    }

    // 4. Healthy uptrend above MA20
    if (bias20 !== null && bias20 >= 0 && bias20 <= 10) {
        const instiNote = instiAligned === 'buy' ? '且外資與投信同步偏多' : '';
        return {
            badge: '趨勢偏多／建議續抱',
            light: 'green',
            trendClass,
            windVaneBonus: windBonus,
            summary: `站穩月線（月線乖離 +${bias20.toFixed(1)}%），${revText}${instiNote}，趨勢健康可依紀律續抱。${windSuffix}`
        };
    }

    // 5. Mild pullback below MA20 but fundamentals intact
    const maDesc = bias20 !== null ? `目前在月線下方 ${Math.abs(bias20).toFixed(1)}% 整理` : '均線區間整理中';
    return {
        badge: '回測支撐／耐心觀察',
        light: 'yellow',
        trendClass: '漲多修正找支撐',
        windVaneBonus: windBonus,
        summary: `${maDesc}，${revText}，建議等待量縮止穩或站回月線再動作。${windSuffix}`
    };
}

/**
 * Plain-Text Rule Translation Engine (白話文規則翻譯引擎，參考股票挖土機)
 * Rules:
 * [個股]
 * - 長期現金分紅：近 5 年皆有配發現金股利 (divYears >= 5)
 * - 近一季由虧轉盈：最新一季單季 EPS > 0 且上一季 EPS <= 0（或近四季獲利大幅成長轉正）
 * - 高獲利護城河：ROE >= 15% 且毛利率 >= 30%
 * - 外資最近常常買：近 5 日外資累積買超為正，或最近交易日外資大幅買超 (>= 500 張)
 * - 投信近期布局：最近交易日投信呈現買超 (> 0)
 * - 短中期均線多頭：收盤價 > 5日線 > 10日線 > 20日線
 * - 低基期帶量轉強：剛站上 20 日月線（0% <= 乖離率 < 6%）且量比 > 1.1 倍
 * [ETF]
 * - 穩健配息標竿：連續穩定配息紀錄 (divYears >= 3 或配息次數 >= 4)
 * - 殖利率逾 6%：近一年現金配息殖利率 >= 6%
 * - 多頭趨勢中：收盤價站上月線且短均/月線呈多頭支撐
 * - 同時套用三大法人與均線動能標籤（外資最近常常買、投信近期布局、短中期均線多頭、低基期帶量轉強）
 */
function generatePlainTextTags(symbol, indicators, valuation, insti, finInfo, divInfo, windVane = null, isDynamicOtherDarkHorse = false) {
    const tags = [];
    const etf = isEtfSymbol(symbol);
    const price = indicators ? indicators.price : null;

    if (etf) {
        const etfYield = (divInfo && divInfo.ttmDiv > 0 && price > 0)
            ? Number(((divInfo.ttmDiv / price) * 100).toFixed(2))
            : null;

        if (divInfo && (divInfo.divYears >= 3 || divInfo.divCount >= 4)) {
            tags.push('穩健配息標竿');
        }
        if (etfYield !== null && etfYield >= 6) {
            tags.push('殖利率逾 6%');
        }
        if (indicators && indicators.price > indicators.sma20 && (indicators.sma5 >= indicators.sma10 || indicators.sma20 >= indicators.prevSma20)) {
            tags.push('多頭趨勢中');
        }
    } else {
        // 1. 長期現金分紅：近 5 年皆有配發現金股利
        if (divInfo && divInfo.divYears >= 5) {
            tags.push('長期現金分紅');
        }
        // 2. 近一季由虧轉盈：最新一季 EPS > 0 且上一季 EPS <= 0（或近四季轉正）
        if (finInfo && finInfo.turnaround) {
            tags.push('近一季由虧轉盈');
        }
        // 3. 高獲利護城河：ROE >= 15% 且毛利率 >= 30%
        if (valuation && valuation.roe !== null && valuation.roe >= 15 && finInfo && finInfo.grossMargin !== null && finInfo.grossMargin >= 30) {
            tags.push('高獲利護城河');
        }
    }

    // 4. 外資最近常常買：近 5 日外資累積買超為正，或最近交易日外資大幅買超 (>= 500 張)
    if (insti && (insti.foreignNet5d > 0 || insti.foreignLatestNet >= 500)) {
        tags.push('外資最近常常買');
    }

    // 5. 投信近期布局：最近交易日投信呈現買超
    if (insti && insti.trustLatestNet > 0) {
        tags.push('投信近期布局');
    }

    // 6. 短中期均線多頭：收盤價 > 5日線 > 10日線 > 20日線
    if (indicators && indicators.price > indicators.sma5 && indicators.sma5 > indicators.sma10 && indicators.sma10 > indicators.sma20) {
        tags.push('短中期均線多頭');
    }

    // 7. 低基期帶量轉強：剛站上 20 日月線（乖離率 < 6%）且量比 > 1.1 倍
    // 若已處於多頭趨勢（短中期均線多頭 / 多頭趨勢中 / 趨勢多頭），不再同時標記跌深反彈避免語意衝突
    const isBullishTrend = tags.includes('短中期均線多頭') ||
        tags.includes('多頭趨勢中') ||
        (indicators && indicators.typeDesc === '趨勢多頭');
    if (!isBullishTrend && indicators && indicators.price >= indicators.sma20 && indicators.bias20 !== null && indicators.bias20 >= 0 && indicators.bias20 < 6 && indicators.volMultiplier > 1.1) {
        tags.push('低基期帶量轉強');
    }

    // 8. 股癌看好產業：近期股癌節目逐字稿提及所屬產業／供應鏈處於需求回溫、庫存去化或訂單順風循環
    if (windVane && windVane.isGooayeTailwind) {
        tags.push('股癌看好產業');
    }

    // 9. 其他產業黑馬：全台股兩階段海選撈出之非固定分類高 ROE／合理 PE／法人買超且站上月線個股
    if (isDynamicOtherDarkHorse && indicators && indicators.price >= indicators.sma20) {
        tags.push('其他產業黑馬');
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
    const { name = symbol, valuation = null, finInfo = null, cashFlowInfo = null, insti = null, tags = [], isLowBase = false, windVane = null } = context;

    const buildFallback = () => {
        const rawLow = Math.min(indicators.sma5, indicators.sma10);
        const rawHigh = Math.max(indicators.sma5, indicators.sma10);
        const entryLow = Math.max(indicators.sma20, rawLow);
        const entryHigh = Math.max(entryLow, rawHigh, Number(((indicators.sma20 + indicators.price) / 2).toFixed(2)));
        const slLow = (indicators.sma20 * 0.97).toFixed(2);
        const slHigh = (indicators.sma20 * 0.98).toFixed(2);
        const parts = [];
        if (isLowBase && valuation) {
            const fcfText = (cashFlowInfo && cashFlowInfo.fcfBillion !== null) ? `、自由現金流 ${cashFlowInfo.fcfBillion} 億` : '';
            const gmText = (finInfo && finInfo.grossMargin !== null) ? `、毛利率 ${finInfo.grossMargin}%` : '';
            parts.push(`基本面與 ROE 依據：ROE ${valuation.roe}% (>12%)、本益比 ${valuation.pe} 倍 (<22倍)${gmText}${fcfText}`);
        }
        parts.push(`技術面依據：參考價 ${indicators.price.toFixed(2)} 站上月線 ${indicators.sma20.toFixed(2)}（乖離 ${indicators.bias20}%），成交量為 5 日均量 ${indicators.volMultiplier} 倍`);
        if (!isLowBase && finInfo && finInfo.grossMargin !== null) {
            parts.push(`最新季毛利率 ${finInfo.grossMargin}%`);
        }
        if (insti) {
            parts.push(`近5日外資 ${insti.foreignNet5d >= 0 ? '+' : ''}${insti.foreignNet5d}張 / 近日投信 ${insti.trustLatestNet >= 0 ? '+' : ''}${insti.trustLatestNet}張`);
        }
        if (tags.length > 0) {
            parts.push(`具備【${tags.join('、')}】特徵`);
        }
        if (windVane && windVane.note) {
            parts.push(windVane.note.replace(/。$/, ''));
        }

        let riskMsg = '請嚴守月線防守紀律，切忌於乖離擴大時追高';
        if (indicators.bias20 > 8) {
            riskMsg = `月線正乖離達 ${indicators.bias20}% 偏大，切忌追高，須防獲利了結回吐`;
        } else if (indicators.volMultiplier < 1.0) {
            riskMsg = `量能僅為5日均量 ${indicators.volMultiplier} 倍，動能偏弱須防假突破`;
        } else if (indicators.rsi > 75) {
            riskMsg = `RSI 達 ${indicators.rsi} 進入短線過熱區，嚴禁重倉追價`;
        } else if (isLowBase) {
            riskMsg = `低基期放量轉強仍須防假突破，若有效跌破月線下方 2%~3%（${slLow}）或量能急縮，必須果斷執行停損`;
        }

        return {
            reason: parts.join('；') + '。',
            entry_zone: `${entryLow.toFixed(2)} ~ ${entryHigh.toFixed(2)}（貼近月線/短均回測觀察區間）`,
            stop_loss: isLowBase
                ? `${slLow} ~ ${slHigh}（嚴格設在 20 日月線 ${indicators.sma20.toFixed(2)} 下方 2%~3%）`
                : `${indicators.sma20.toFixed(2)}（跌破 20 日月線嚴格停損）`,
            risk_warning: riskMsg
        };
    };

    if (!GEMINI_API_KEY) {
        return buildFallback();
    }

    const fcfSummary = (cashFlowInfo && cashFlowInfo.fcfBillion !== null) ? `${cashFlowInfo.fcfBillion} 億元` : 'N/A';
    const fundSummary = valuation
        ? `本益比(PE): ${valuation.pe ?? 'N/A'} 倍、股價淨值比(PB): ${valuation.pb ?? 'N/A'}、推估 ROE: ${valuation.roe ?? 'N/A'}%、毛利率: ${finInfo?.grossMargin ?? 'N/A'}%、自由現金流(FCF): ${fcfSummary}、殖利率: ${valuation.yield ?? 'N/A'}%`
        : 'ETF或無本益比資料';
    const instiSummary = insti
        ? `近5日外資累積 ${insti.foreignNet5d} 張（近日 ${insti.foreignLatestNet} 張）、近日投信 ${insti.trustLatestNet} 張`
        : '無近期法人資料';
    const sl2 = (indicators.sma20 * 0.98).toFixed(2);
    const sl3 = (indicators.sma20 * 0.97).toFixed(2);
    const specialNote = isLowBase
        ? `【特別分類：低基期潛力股觀察】此標的嚴格通過「ROE > 12%、本益比 < 22 倍、站上月線乖離 0%~6%、成交量為 5 日均量 1.1~2.0 倍」四大防雷條件。你的 reason 必須同時給出「技術面與 ROE 基本面雙重依據」，且 stop_loss 必須嚴格設在月線（${indicators.sma20.toFixed(2)}）下方 2%~3%（約 ${sl3} ~ ${sl2}）。`
        : '';

    const windLine = (windVane && windVane.note)
        ? `\n- 輔助參考（僅供產業供應鏈景氣參考，禁止視為單一個股買進明牌）：${windVane.note}`
        : '';

    const prompt = {
        contents: [{
            parts: [{
                text: `請以客觀嚴謹的量化風控原則分析台股標的。首要原則是保住本金、降低最大回撤（Max Drawdown），絕不為了湊數而硬推股票，也不需要在回覆中提及任何角色稱謂。寧可空手觀望，也絕不推薦籌碼凌亂、量能萎縮或跌破關鍵支撐的標的。
${specialNote}
請分析 ${symbol} (${name})：
- 目前價格：${indicators.price.toFixed(2)}
- 均線：5日線 ${indicators.sma5.toFixed(2)} / 10日線 ${indicators.sma10.toFixed(2)} / 20日月線 ${indicators.sma20.toFixed(2)}（月線乖離率 ${indicators.bias20}%）
- 量比（今日/5日均量）：${indicators.volMultiplier} 倍、RSI(14)：${indicators.rsi}、綜合技術評分：${indicators.score} 分 (${indicators.typeDesc})
- 基本面：${fundSummary}
- 籌碼面：${instiSummary}
- 系統白話標籤：${tags.join('、') || '無'}${windLine}

請嚴格根據這些數據，以客觀、冷靜的繁體中文，給出具體的交易計畫。必須回傳純 JSON 格式（不要加上 \`\`\`json 等 Markdown 標記，直接輸出 JSON 物件）：
{
  "reason": "${isLowBase ? '同時給出技術面（月線乖離與放量結構）與 ROE / 基本面雙重依據，禁止情緒化煽動字眼。' : '直接點出均線、量能、基本面或法人支撐依據，禁止使用情緒化或過度樂觀的煽動字眼。'}",
  "entry_zone": "給予貼近月線或 5/10 日線的合理回測觀察區間，禁止建議追高。",
  "stop_loss": "${isLowBase ? `嚴格設在月線下方 2%~3%（${sl3} ~ ${sl2}）作為鐵血防守停損價。` : '給出明確的防守價格（例如跌破 20 日月線或近期關鍵支撐即嚴格停損）。'}",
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
            const code = String(row.Code || '').trim().toUpperCase();
            if (!code) continue;
            let p = parseFloat(String(row.ClosingPrice || '').replace(/,/g, ''));
            if (isNaN(p)) p = null;
            let chg = parseFloat(String(row.Change || '').replace(/,/g, ''));
            if (isNaN(chg)) chg = 0;
            const prev = (p !== null && p - chg > 0) ? (p - chg) : null;
            const changePct = (prev && prev > 0) ? Number(((chg / prev) * 100).toFixed(2)) : null;
            const volume = parseIntComma(row.TradeVolume);
            const tradeValue = parseIntComma(row.TradeValue);
            info[code] = { price: p, prevClose: prev, change: chg, changePct, volume, tradeValue, name: row.Name, type: 'tse' };
        }
    }

    if (tpexRes.data && Array.isArray(tpexRes.data)) {
        for (const row of tpexRes.data) {
            const code = String(row.SecuritiesCompanyCode || '').trim().toUpperCase();
            if (!code) continue;
            let p = parseFloat(String(row.Close || '').replace(/,/g, ''));
            if (isNaN(p)) p = null;
            let chg = parseFloat(String(row.Change || '').replace(/,/g, ''));
            if (isNaN(chg)) chg = 0;
            const prev = (p !== null && p - chg > 0) ? (p - chg) : null;
            const changePct = (prev && prev > 0) ? Number(((chg / prev) * 100).toFixed(2)) : null;
            const volume = parseIntComma(row.TradingShares);
            const tradeValue = parseIntComma(row.TransactionAmount);
            info[code] = { price: p, prevClose: prev, change: chg, changePct, volume, tradeValue, name: row.CompanyName, type: 'otc' };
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

    const exchanges = preferredType === 'otc' ? ['TWO', 'TPEX', 'TPE'] : ['TPE', 'TWO'];
    for (const ex of exchanges) {
        const res = await fetchEx(ex);
        if (res) return res;
    }
    return null;
}

/**
 * Fetch real-time intraday quotes directly from TWSE/TPEX official MIS API
 */
async function fetchTwseMisQuotes(symbols) {
    const map = {};
    const parseValid = (...vals) => {
        for (const v of vals) {
            if (v === null || v === undefined) continue;
            const s = String(v).trim();
            if (!s || s === '-') continue;
            const n = parseFloat(s.split('_')[0]);
            if (!isNaN(n) && n > 0) return n;
        }
        return null;
    };

    const chunkSize = 25;
    for (let i = 0; i < symbols.length; i += chunkSize) {
        const chunk = symbols.slice(i, i + chunkSize);
        const exCh = chunk.flatMap(sym => [`tse_${sym}.tw`, `otc_${sym}.tw`]).join('|');
        const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exCh)}&json=1&delay=0&_=${Date.now()}`;
        const res = await httpsGetJson(url, {
            'Referer': 'https://mis.twse.com.tw/stock/fibest.jsp'
        }, 10000);
        const rows = res.data && Array.isArray(res.data.msgArray) ? res.data.msgArray : [];
        for (const item of rows) {
            const sym = String(item.c || '').trim();
            if (!sym) continue;
            // Only accept actual traded/closing price (z / trade.z / pz); never fall back to bid (b), ask (a), or yesterday's close (y)
            const current = parseValid(item.z, item.trade && item.trade.z, item.pz);
            const prevClose = parseValid(item.y);
            if (current !== null) {
                map[sym] = {
                    current,
                    prevClose: prevClose !== null ? prevClose : current,
                    name: item.n || sym,
                    type: item.ex === 'otc' ? 'otc' : 'tse',
                    tradeTime: (item.trade && item.trade.t) || item.t || '',
                    tradeDate: item.d || ''
                };
            }
        }
        await sleep(300);
    }
    console.log(`Loaded TWSE/TPEX MIS real-time intraday quotes (${Object.keys(map).length} symbols).`);
    return map;
}

/**
 * Stage 1 Full-Market Funnel Discovery (in-memory, 0 extra API calls)
 * Screens all ~1,800+ TWSE & TPEx listed stocks using already-fetched official tables:
 * - Standard 4-digit non-ETF stock (excludes WATCH_SYMBOLS)
 * - Estimated ROE > 15%
 * - P/E between 8 and 20
 * - Latest session foreign OR domestic trust net buy > 300 lots (張)
 * Ranked by ROE + institutional buying intensity -> returns Top 15 candidates for Stage 2 deep check.
 */
function discoverStage1DarkHorseCandidates(dailyOfficial, officialValuation, officialInstiMap, limit = 15) {
    const presetSet = new Set(WATCH_SYMBOLS);
    const candidates = [];

    for (const [rawCode, val] of Object.entries(officialValuation || {})) {
        const sym = String(rawCode || '').trim().toUpperCase();
        if (!/^[1-9]\d{3}$/.test(sym)) continue;
        if (isEtfSymbol(sym) || presetSet.has(sym)) continue;

        const offInfo = dailyOfficial && dailyOfficial[sym];
        if (!offInfo || offInfo.price === null || offInfo.price <= 0) continue;

        if (!val || val.roe === null || val.roe <= 15) continue;
        if (val.pe === null || val.pe < 8 || val.pe > 20) continue;

        const insti = officialInstiMap && officialInstiMap[sym];
        if (!insti) continue;
        const foreignNet = Number(insti.foreignLatestNet) || 0;
        const trustNet = Number(insti.trustLatestNet) || 0;
        if (foreignNet <= 300 && trustNet <= 300) continue;

        const instiBuyStrength = Math.max(0, foreignNet) + Math.max(0, trustNet) * 1.5;
        const stage1Score = val.roe * 2 + Math.min(80, Math.log10(instiBuyStrength + 1) * 20);
        candidates.push({
            sym,
            name: offInfo.name || sym,
            roe: val.roe,
            pe: val.pe,
            foreignLatestNet: foreignNet,
            trustLatestNet: trustNet,
            stage1Score
        });
    }

    candidates.sort((a, b) => b.stage1Score - a.stage1Score);
    return candidates.slice(0, limit);
}

/**
 * Discover Top 2 Daily Hottest Official TWSE/TPEx Industries (in-memory, 0 extra API calls)
 * Uses official STOCK_DAY_ALL + tpex_mainboard_quotes + official industry directory:
 * - Aggregates trade value (成交金額) & average daily change % per official industry
 * - Picks Top 2 hottest mainstream industries and extracts top volume/turnover leader candidates
 *   (to be verified against MA20 in Stage 2 -> 2 MA20-standing leaders per industry, 3~4 total)
 */
function discoverDailyHotSectors(dailyOfficial, industryDir, topSectorCount = 2, candidatesPerSector = 4) {
    const groups = {};
    for (const [rawCode, off] of Object.entries(dailyOfficial || {})) {
        const sym = String(rawCode || '').trim().toUpperCase();
        if (!/^[1-9]\d{3}$/.test(sym) || isEtfSymbol(sym)) continue;
        if (!off || off.price === null || off.price <= 0) continue;

        const dirInfo = industryDir && industryDir[sym];
        const indName = dirInfo && dirInfo.industryName ? String(dirInfo.industryName).trim() : null;
        if (!indName || indName === '其他業' || indName === '綜合') continue;

        if (!groups[indName]) {
            groups[indName] = { industryName: indName, stocks: [], totalTradeValue: 0, changeSum: 0, changeCount: 0, upCount: 0 };
        }
        const g = groups[indName];
        const tv = Number(off.tradeValue) || 0;
        const vol = Number(off.volume) || 0;
        g.totalTradeValue += tv;
        if (off.changePct !== null && Number.isFinite(off.changePct) && Math.abs(off.changePct) <= 10.5) {
            g.changeSum += off.changePct;
            g.changeCount++;
            if (off.changePct > 0) g.upCount++;
        }
        g.stocks.push({ sym, name: off.name || sym, price: off.price, changePct: off.changePct, volume: vol, tradeValue: tv });
    }

    const stats = Object.values(groups)
        .filter(g => g.stocks.length >= 6 && g.changeCount >= 5 && g.totalTradeValue > 0)
        .map(g => {
            const avgChangePct = Number((g.changeSum / g.changeCount).toFixed(2));
            const totalTradeValueBillion = Number((g.totalTradeValue / 1e8).toFixed(2));
            const upRatio = g.upCount / g.changeCount;
            // Composite heat score: balances capital concentration (trade value) with strong daily gain & breadth
            const capitalScore = Math.log10(Math.max(1, totalTradeValueBillion) + 1) * 18;
            const gainScore = avgChangePct * 14;
            const breadthScore = upRatio * 20;
            const heatScore = capitalScore + gainScore + breadthScore;
            const leaderCandidates = [...g.stocks]
                .sort((a, b) => (b.volume - a.volume) || (b.tradeValue - a.tradeValue))
                .slice(0, candidatesPerSector);
            return {
                industryName: g.industryName,
                stockCount: g.stocks.length,
                avgChangePct,
                totalTradeValueBillion,
                upRatio: Number((upRatio * 100).toFixed(1)),
                heatScore,
                leaderCandidates
            };
        });

    stats.sort((a, b) => b.heatScore - a.heatScore);
    const topSectors = stats.slice(0, topSectorCount);
    const candidateSymbols = [];
    for (const sec of topSectors) {
        for (const c of sec.leaderCandidates) {
            if (!candidateSymbols.includes(c.sym)) candidateSymbols.push(c.sym);
        }
    }
    return { topSectors, candidateSymbols };
}

/**
 * Build lightweight full-market { symbol: ChineseName } dictionary from official TWSE/TPEx tables
 */
function buildTwSymbolNamesDictionary(dailyOfficial, industryDir, quotes) {
    const map = {};
    for (const [code, info] of Object.entries(industryDir || {})) {
        const clean = String(code || '').trim().toUpperCase();
        const nm = info && info.name ? String(info.name).trim() : '';
        if (clean && nm && nm !== clean) map[clean] = nm;
    }
    for (const [code, info] of Object.entries(dailyOfficial || {})) {
        const clean = String(code || '').trim().toUpperCase();
        const nm = info && info.name ? String(info.name).trim() : '';
        if (clean && nm && nm !== clean) map[clean] = nm;
    }
    for (const [code, q] of Object.entries(quotes || {})) {
        const clean = String(code || '').trim().toUpperCase();
        const nm = q && q.name ? String(q.name).trim() : '';
        if (clean && nm && nm !== clean && !map[clean]) map[clean] = nm;
    }
    return map;
}

/**
 * Main Runner
 */
async function run() {
    console.log('--- STARTING STOCK ANALYSIS & PLAIN-TEXT RULE TAG ENGINE ---');
    const allSignals = [];
    const lowBaseCandidates = [];
    const quotes = {};

    console.log('Fetching live MIS quotes, official quotes, valuation, TWSE/TPEX institutional data, official industry directory, financial news RSS, and Gooaye transcripts...');
    const [misQuotes, dailyOfficial, officialValuation, officialInstiMap, industryDir, newsWindVane, gooayeWindVane] = await Promise.all([
        fetchTwseMisQuotes(WATCH_SYMBOLS),
        fetchDailyOfficial(),
        fetchOfficialValuation(),
        fetchOfficialInstitutionalDaily(),
        fetchOfficialIndustryDirectory(),
        fetchFinancialNewsWindVane(),
        fetchGooayeSectorWindVane()
    ]);

    // Stage 1: Full-market instant in-memory dark-horse screening (Top 15 dynamic candidates)
    const stage1Discovered = discoverStage1DarkHorseCandidates(dailyOfficial, officialValuation, officialInstiMap, 15);
    const dynamicDarkHorseSymbols = stage1Discovered.map(c => c.sym);
    const dynamicDarkHorseSet = new Set(dynamicDarkHorseSymbols);
    const activeDarkHorseSet = new Set([...DARK_HORSE_POOL, ...dynamicDarkHorseSymbols]);
    if (stage1Discovered.length > 0) {
        console.log(`Stage-1 full-market funnel discovered ${stage1Discovered.length} dynamic dark-horse candidates: ${stage1Discovered.map(c => `${c.sym}(${c.name} ROE:${c.roe}% PE:${c.pe})`).join(', ')}`);
    } else {
        console.log('Stage-1 full-market funnel discovered 0 extra candidates matching ROE>15%, PE 8~20, insti>300 lots.');
    }

    // Daily Hottest Official Industries Discovery (Top 2 industries + top 4 volume leaders each for MA20 check)
    const dailyHotSectors = discoverDailyHotSectors(dailyOfficial, industryDir, 2, 4);
    if (dailyHotSectors.topSectors.length > 0) {
        console.log(`Daily Top-2 hottest official industries: ${dailyHotSectors.topSectors.map(s => `${s.industryName} (avg ${s.avgChangePct >= 0 ? '+' : ''}${s.avgChangePct}%, ${s.totalTradeValueBillion}億)`).join(' | ')}`);
    }

    const extraSymbols = [...new Set([...dynamicDarkHorseSymbols, ...dailyHotSectors.candidateSymbols])]
        .filter(sym => !WATCH_SYMBOLS.includes(sym));
    if (extraSymbols.length > 0) {
        const extraMis = await fetchTwseMisQuotes(extraSymbols);
        Object.assign(misQuotes, extraMis);
    }

    const allTargetSymbols = [...new Set([...WATCH_SYMBOLS, ...extraSymbols])];
    const processedMap = {};

    for (const sym of allTargetSymbols) {
        try {
            const misInfo = misQuotes[sym] || null;
            const offInfo = dailyOfficial[sym] || {};
            const valuation = officialValuation[sym] || null;
            const preferredType = (misInfo && misInfo.type) || offInfo.type || (valuation ? valuation.type : 'tse');
            const officialInsti = officialInstiMap[sym] || null;

            const needCashFlow = activeDarkHorseSet.has(sym) ||
                (valuation && valuation.roe !== null && valuation.roe > 12 && valuation.pe !== null && valuation.pe > 0 && valuation.pe < 22);

            const [data, gfData, insti, finInfo, cashFlowInfo, revInfo, peBandInfo] = await Promise.all([
                fetchHistory(sym, preferredType),
                fetchGoogleFinance(sym, preferredType),
                fetchInstitutional(sym, officialInsti),
                fetchFinancialStatements(sym),
                needCashFlow ? fetchCashFlow(sym) : Promise.resolve(null),
                fetchMonthlyRevenueYoY(sym),
                fetchPeBand5Y(sym, valuation ? valuation.pe : null)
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
            let finalPrevClose = (misInfo && misInfo.prevClose !== null)
                ? misInfo.prevClose
                : (gfPrevClose !== null ? gfPrevClose : prevClose);

            if (misInfo && misInfo.current !== null) {
                finalPrice = misInfo.current;
                confidence = 'HIGH (TWSE/TPEX 官方即時)';
            } else if (gfPrice !== null) {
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

            const stockName = (misInfo && misInfo.name) || offInfo.name || (data ? data.name : sym);
            if (finalPrevClose === null) {
                finalPrevClose = finalPrice;
            }

            const stockType = (misInfo && misInfo.type) || offInfo.type || (gfData && gfData.ex === 'TPEX' ? 'otc' : 'tse');

            let validatedIndicators = null;
            let weeklyInfo = { weeklyTrend: '資料不足', weeklyMa20: null, weeklyBias20: null, weeksCount: 0 };
            let tradePlan = { entryRange: 'N/A', invalidationPrice: null, targetPrice: null, rrRatio: 'N/A' };
            if (data && data.history.length >= 25) {
                const historyClone = data.history.map(h => ({ ...h }));
                historyClone[historyClone.length - 1].close = finalPrice;
                validatedIndicators = calculateIndicators(historyClone);
                weeklyInfo = calculateWeeklyTrend(historyClone);
                tradePlan = calculateTradePlan(historyClone, validatedIndicators);
            } else if (data && data.history.length > 0) {
                weeklyInfo = calculateWeeklyTrend(data.history);
            }

            const symWindVane = getSymbolWindVane(sym, industryDir, gooayeWindVane, newsWindVane);
            const isDynamicOtherDarkHorse = dynamicDarkHorseSet.has(sym) && !symbolToCategory[sym];

            const tags = generatePlainTextTags(sym, validatedIndicators, valuation, insti, finInfo, divInfo, symWindVane, isDynamicOtherDarkHorse);

            const etfYield = (isEtfSymbol(sym) && divInfo && divInfo.ttmDiv > 0 && finalPrice > 0)
                ? Number(((divInfo.ttmDiv / finalPrice) * 100).toFixed(2))
                : null;

            const metrics = {
                pe: valuation ? valuation.pe : null,
                pb: valuation ? valuation.pb : null,
                roe: valuation ? valuation.roe : null,
                grossMargin: finInfo ? finInfo.grossMargin : null,
                fcfBillion: cashFlowInfo ? cashFlowInfo.fcfBillion : null,
                fcfDate: cashFlowInfo ? cashFlowInfo.date : null,
                yield: valuation ? valuation.yield : etfYield,
                ma20: validatedIndicators && validatedIndicators.sma20 ? Number(validatedIndicators.sma20.toFixed(2)) : null,
                ma60: validatedIndicators && validatedIndicators.sma60 ? Number(validatedIndicators.sma60.toFixed(2)) : null,
                weeklyMa20: weeklyInfo.weeklyMa20,
                weeklyBias20: weeklyInfo.weeklyBias20,
                weeklyTrend: weeklyInfo.weeklyTrend,
                bias20: validatedIndicators ? validatedIndicators.bias20 : null,
                bias60: validatedIndicators ? validatedIndicators.bias60 : null,
                volMultiplier: validatedIndicators ? validatedIndicators.volMultiplier : null,
                latestEps: finInfo ? finInfo.latestEps : null,
                prevEps: finInfo ? finInfo.prevEps : null,
                revYoYLatest: revInfo ? revInfo.revYoYLatest : null,
                revYoYAvg3m: revInfo ? revInfo.revYoYAvg3m : null,
                revYoY3m: revInfo ? revInfo.revYoY3m : null,
                revTrend: revInfo ? revInfo.revTrend : null,
                foreignNet5d: insti ? insti.foreignNet5d : null,
                foreignNet10d: insti ? insti.foreignNet10d : null,
                foreignLatestNet: insti ? insti.foreignLatestNet : null,
                trustLatestNet: insti ? insti.trustLatestNet : null,
                trustNet5d: insti ? insti.trustNet5d : null,
                trustNet10d: insti ? insti.trustNet10d : null,
                instiAligned: insti ? insti.instiAligned : null,
                peBand: peBandInfo ? peBandInfo.peBand : null,
                pe5yLow: peBandInfo ? peBandInfo.pe5yLow : null,
                pe5yMid: peBandInfo ? peBandInfo.pe5yMid : null,
                pe5yHigh: peBandInfo ? peBandInfo.pe5yHigh : null,
                industryTheme: symWindVane ? symWindVane.themeKey : null,
                industryName: symWindVane ? symWindVane.industryName : null,
                windVane: (symWindVane && symWindVane.gooaye) ? {
                    matchedEpisodes: symWindVane.gooaye.matchedEpisodes,
                    matchedKeywords: symWindVane.gooaye.matchedKeywords,
                    scoreBonus: symWindVane.gooaye.scoreBonus,
                    note: symWindVane.gooaye.note
                } : null,
                newsWindVane: (symWindVane && symWindVane.news) ? {
                    sentiment: symWindVane.news.sentiment,
                    sources: symWindVane.news.sources,
                    matchedKeywords: symWindVane.news.matchedKeywords,
                    note: symWindVane.news.note
                } : null,
                divYears: divInfo ? divInfo.divYears : 0
            };

            const dailyAdvice = generateDailyAdvice(sym, validatedIndicators, valuation, insti, revInfo, symWindVane);

            const officialIndustryLabel = (industryDir && industryDir[sym] && industryDir[sym].industryName)
                || (symWindVane && symWindVane.industryName)
                || '其他產業黑馬';
            const quickEntryZone = validatedIndicators
                ? (() => {
                    const rawLow = Math.min(validatedIndicators.sma5, validatedIndicators.sma10);
                    const rawHigh = Math.max(validatedIndicators.sma5, validatedIndicators.sma10);
                    const eLow = Math.max(validatedIndicators.sma20, rawLow);
                    const eHigh = Math.max(eLow, rawHigh, Number(((validatedIndicators.sma20 + validatedIndicators.price) / 2).toFixed(2)));
                    return `${eLow.toFixed(2)} ~ ${eHigh.toFixed(2)}`;
                })()
                : null;

            const peRatioVal = (metrics.pe !== null && metrics.pe !== undefined && Number.isFinite(Number(metrics.pe)) && Number(metrics.pe) > 0)
                ? Number(Number(metrics.pe).toFixed(2))
                : null;
            const dividendYieldVal = (metrics.yield !== null && metrics.yield !== undefined && Number.isFinite(Number(metrics.yield)) && Number(metrics.yield) >= 0)
                ? Number(Number(metrics.yield).toFixed(2))
                : null;

            quotes[sym] = {
                current: finalPrice,
                prevClose: finalPrevClose,
                name: stockName,
                category: symbolToCategory[sym] || officialIndustryLabel,
                industryName: officialIndustryLabel,
                confidence: confidence,
                type: stockType,
                tags: tags,
                peRatio: peRatioVal,
                dividendYield: dividendYieldVal,
                entry_zone: quickEntryZone,
                entryRange: tradePlan.entryRange,
                invalidationPrice: tradePlan.invalidationPrice,
                targetPrice: tradePlan.targetPrice,
                rrRatio: tradePlan.rrRatio,
                weeklyTrend: weeklyInfo.weeklyTrend,
                metrics: metrics,
                dailyAdvice: dailyAdvice
            };

            processedMap[sym] = {
                sym,
                price: finalPrice,
                stockType,
                indicators: validatedIndicators,
                name: stockName,
                valuation,
                finInfo,
                cashFlowInfo,
                insti,
                tags,
                peRatio: peRatioVal,
                dividendYield: dividendYieldVal,
                metrics,
                tradePlan,
                weeklyTrend: weeklyInfo.weeklyTrend,
                windVane: symWindVane
            };

            const fcfLog = metrics.fcfBillion !== null ? ` FCF=${metrics.fcfBillion}億` : '';
            console.log(
                `[${sym} ${stockName}] 價=${finalPrice} | PE=${metrics.pe ?? '-'} ROE=${metrics.roe ?? '-'}% 毛利=${metrics.grossMargin ?? '-'}%${fcfLog} 乖離=${metrics.bias20 ?? '-'}% 量比=${metrics.volMultiplier ?? '-'}x | tags: ${tags.length > 0 ? tags.map(t => `[${t}]`).join(' ') : '(無)'}`
            );

            if (validatedIndicators && validatedIndicators.isBullish && symbolToCategory[sym]) {
                const effectiveScore = validatedIndicators.score + (symWindVane ? symWindVane.scoreBonus : 0);
                allSignals.push({
                    sym,
                    indicators: { ...validatedIndicators, score: effectiveScore },
                    name: stockName,
                    valuation,
                    finInfo,
                    cashFlowInfo,
                    insti,
                    tags,
                    peRatio: peRatioVal,
                    dividendYield: dividendYieldVal,
                    metrics,
                    tradePlan,
                    weeklyTrend: weeklyInfo.weeklyTrend,
                    windVane: symWindVane
                });
            }

            if (checkLowBaseHighRoe(sym, validatedIndicators, valuation)) {
                const revBonus = (revInfo && revInfo.revYoYLatest !== null)
                    ? (revInfo.revYoYLatest >= 15 ? 12 : (revInfo.revYoYLatest > 0 ? 6 : (revInfo.revYoYLatest < -10 ? -8 : 0)))
                    : 0;
                const revAccelBonus = (revInfo && revInfo.revTrend === 'accelerating') ? 5 : 0;
                const compositeStrength =
                    validatedIndicators.score +
                    (valuation.roe || 0) +
                    (finInfo && finInfo.grossMargin >= 30 ? 15 : 0) +
                    (cashFlowInfo && cashFlowInfo.fcfBillion > 0 ? 10 : 0) +
                    (insti && insti.foreignNet5d > 0 ? 5 : 0) +
                    (insti && insti.trustLatestNet > 0 ? 5 : 0) +
                    revBonus +
                    revAccelBonus +
                    (symWindVane ? symWindVane.scoreBonus : 0);
                lowBaseCandidates.push({
                    sym,
                    price: finalPrice,
                    stockType,
                    indicators: validatedIndicators,
                    name: stockName,
                    valuation,
                    finInfo,
                    cashFlowInfo,
                    insti,
                    tags,
                    peRatio: peRatioVal,
                    dividendYield: dividendYieldVal,
                    metrics,
                    tradePlan,
                    weeklyTrend: weeklyInfo.weeklyTrend,
                    windVane: symWindVane,
                    isDynamicDiscovery: !symbolToCategory[sym],
                    compositeStrength
                });
            }

            await sleep(260 + Math.random() * 200);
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
                const analysis = await getAIAnalysis(s.sym, s.indicators, {
                    name: s.name,
                    valuation: s.valuation,
                    finInfo: s.finInfo,
                    insti: s.insti,
                    tags: s.tags,
                    isLowBase: false,
                    windVane: s.windVane
                });
                finalSignals.push({
                    category: cat,
                    symbol: s.sym,
                    name: s.name,
                    type: s.indicators.typeDesc,
                    tags: s.tags,
                    peRatio: s.peRatio,
                    dividendYield: s.dividendYield,
                    entryRange: s.tradePlan.entryRange,
                    invalidationPrice: s.tradePlan.invalidationPrice,
                    targetPrice: s.tradePlan.targetPrice,
                    rrRatio: s.tradePlan.rrRatio,
                    weeklyTrend: s.weeklyTrend,
                    metrics: s.metrics,
                    analysis: analysis,
                    timestamp: new Date().toISOString()
                });
            }
        }
    }

    // 2. Strict "低基期潛力股觀察" (dark_horse_watchlist, Top 2-3 best stocks from static + full-market Stage-1 funnel)
    const selectedLowBase = lowBaseCandidates
        .sort((a, b) => b.compositeStrength - a.compositeStrength)
        .slice(0, 3);

    const darkHorseWatchlist = [];
    for (const s of selectedLowBase) {
        const analysis = await getAIAnalysis(s.sym, s.indicators, {
            name: s.name,
            valuation: s.valuation,
            finInfo: s.finInfo,
            cashFlowInfo: s.cashFlowInfo,
            insti: s.insti,
            tags: s.tags,
            isLowBase: true,
            windVane: s.windVane
        });
        darkHorseWatchlist.push({
            category: LOW_BASE_CATEGORY,
            symbol: s.sym,
            name: s.name,
            current: s.price,
            marketType: s.stockType,
            type: '低基期高ROE轉強',
            tags: s.tags,
            peRatio: s.peRatio,
            dividendYield: s.dividendYield,
            entryRange: s.tradePlan.entryRange,
            invalidationPrice: s.tradePlan.invalidationPrice,
            targetPrice: s.tradePlan.targetPrice,
            rrRatio: s.tradePlan.rrRatio,
            weeklyTrend: s.weeklyTrend,
            buffett: {
                roe: s.metrics.roe,
                pe: s.metrics.pe,
                grossMargin: s.metrics.grossMargin,
                fcfBillion: s.metrics.fcfBillion,
                fcfDate: s.metrics.fcfDate
            },
            metrics: s.metrics,
            analysis: analysis,
            timestamp: new Date().toISOString()
        });
    }

    // 3. Daily Top-2 Hottest Official Industries Leaders (2 MA20-standing volume leaders per industry, 3~4 total)
    const hotSectorLeaders = [];
    const seenHotSyms = new Set();
    for (const sec of dailyHotSectors.topSectors) {
        let pickedForSec = 0;
        for (const cand of sec.leaderCandidates) {
            if (pickedForSec >= 2) break;
            if (seenHotSyms.has(cand.sym)) continue;
            const info = processedMap[cand.sym];
            if (!info || !info.indicators) continue;
            if (info.indicators.price < info.indicators.sma20) continue;

            const analysis = await getAIAnalysis(info.sym, info.indicators, {
                name: info.name,
                valuation: info.valuation,
                finInfo: info.finInfo,
                cashFlowInfo: info.cashFlowInfo,
                insti: info.insti,
                tags: info.tags,
                isLowBase: false,
                windVane: info.windVane
            });
            hotSectorLeaders.push({
                category: `熱門產業｜${sec.industryName}`,
                hotIndustryName: sec.industryName,
                symbol: info.sym,
                name: info.name,
                current: info.price,
                marketType: info.stockType,
                type: '熱門產業領頭股',
                tags: info.tags,
                peRatio: info.peRatio,
                dividendYield: info.dividendYield,
                entryRange: info.tradePlan.entryRange,
                invalidationPrice: info.tradePlan.invalidationPrice,
                targetPrice: info.tradePlan.targetPrice,
                rrRatio: info.tradePlan.rrRatio,
                weeklyTrend: info.weeklyTrend,
                metrics: info.metrics,
                analysis: analysis,
                timestamp: new Date().toISOString()
            });
            seenHotSyms.add(cand.sym);
            pickedForSec++;
        }
    }

    const hotSectorsOutput = {
        summaryText: dailyHotSectors.topSectors.length > 0
            ? `今日資金聚焦熱門產業：${dailyHotSectors.topSectors.map(s => `${s.industryName}（平均 ${s.avgChangePct >= 0 ? '+' : ''}${s.avgChangePct.toFixed(2)}%）`).join('、')}`
            : '',
        topSectors: dailyHotSectors.topSectors.map(s => ({
            industryName: s.industryName,
            avgChangePct: s.avgChangePct,
            totalTradeValueBillion: s.totalTradeValueBillion,
            stockCount: s.stockCount,
            upRatio: s.upRatio
        })),
        leaders: hotSectorLeaders
    };

    const tagCounts = {};
    for (const q of Object.values(quotes)) {
        for (const t of (q.tags || [])) {
            tagCounts[t] = (tagCounts[t] || 0) + 1;
        }
    }

    // Build full-market industry wind-vane map for frontend arbitrary-symbol Stock Health Check
    const combinedThemes = {};
    for (const [themeKey, cfg] of Object.entries(INDUSTRY_THEMES)) {
        const gSig = (gooayeWindVane && gooayeWindVane.themes && gooayeWindVane.themes[themeKey]) || null;
        const nSig = (newsWindVane && newsWindVane.themes && newsWindVane.themes[themeKey]) || null;
        if (gSig || nSig) {
            combinedThemes[themeKey] = {
                label: cfg.label,
                gooaye: gSig ? {
                    matchedEpisodes: gSig.matchedEpisodes,
                    matchedKeywords: gSig.matchedKeywords,
                    scoreBonus: gSig.scoreBonus,
                    note: gSig.note
                } : null,
                news: nSig ? {
                    sentiment: nSig.sentiment,
                    sources: nSig.sources,
                    matchedKeywords: nSig.matchedKeywords,
                    note: nSig.note
                } : null
            };
        }
    }

    const compactSymbolThemes = {};
    for (const [sym, info] of Object.entries(industryDir || {})) {
        if (info && info.themeKey) compactSymbolThemes[sym] = info.themeKey;
    }
    for (const [sym, themeKey] of Object.entries(SUBSECTOR_SYMBOL_OVERRIDES)) {
        compactSymbolThemes[sym] = themeKey;
    }

    const industryWindVane = {
        newsSources: newsWindVane ? newsWindVane.sources : [],
        gooayeEpisodes: gooayeWindVane ? gooayeWindVane.checkedEpisodes : [],
        themes: combinedThemes,
        symbolThemes: compactSymbolThemes
    };

    const output = {
        timestamp: new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }),
        podcast_wind_vane: gooayeWindVane || null,
        industry_wind_vane: industryWindVane,
        hot_sectors: hotSectorsOutput,
        availableTags: Object.entries(tagCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([tag, count]) => ({ tag, count })),
        dark_horse_watchlist: darkHorseWatchlist,
        signals: finalSignals,
        quotes: quotes
    };

    const docsDir = path.join(__dirname, 'docs');
    if (!fs.existsSync(docsDir)) {
        fs.mkdirSync(docsDir);
    }

    const twSymbolNames = buildTwSymbolNamesDictionary(dailyOfficial, industryDir, quotes);
    fs.writeFileSync(TW_SYMBOLS_FILE, JSON.stringify(twSymbolNames));
    console.log(`Saved full-market Chinese symbol dictionary (${Object.keys(twSymbolNames).length} symbols) to ${TW_SYMBOLS_FILE}`);

    fs.writeFileSync(SIGNALS_FILE, JSON.stringify(output, null, 2));

    // --- Verification Summary Output ---
    console.log('\n================ 白話文標籤核對摘要 ================');
    for (const checkSym of ['2330', '0050']) {
        const q = quotes[checkSym];
        if (q) {
            console.log(`★ ${checkSym} ${q.name} (現價 ${q.current}): ${q.tags.length > 0 ? q.tags.map(t => `[${t}]`).join(' ') : '(無)'}`);
            console.log(`   指標: ROE=${q.metrics.roe ?? '-'}% | 毛利率=${q.metrics.grossMargin ?? '-'}% | 殖利率=${q.metrics.yield ?? '-'}% | 配息年數=${q.metrics.divYears}年 | 乖離=${q.metrics.bias20 ?? '-'}% | 量比=${q.metrics.volMultiplier ?? '-'}x | 外資5日=${q.metrics.foreignNet5d ?? '-'}張 | 投信近日=${q.metrics.trustLatestNet ?? '-'}張`);
        }
    }

    console.log('\n================ 低基期潛力股觀察 (dark_horse_watchlist) ================');
    console.log('候選池巴菲特體檢與量價狀態：');
    for (const sym of DARK_HORSE_POOL) {
        const q = quotes[sym];
        if (!q) continue;
        const m = q.metrics;
        const passRoe = m.roe !== null && m.roe > 12;
        const passPe = m.pe !== null && m.pe > 0 && m.pe < 22;
        const passBias = m.bias20 !== null && m.bias20 >= 0 && m.bias20 <= 6;
        const passVol = m.volMultiplier !== null && m.volMultiplier >= 1.1 && m.volMultiplier <= 2.0;
        const flag = (passRoe && passPe && passBias && passVol) ? '✅ PASS' : '❌ SKIP';
        console.log(`  ${flag} [${sym} ${q.name}] 價=${q.current} | ROE=${m.roe ?? '-'}% PE=${m.pe ?? '-'} 毛利=${m.grossMargin ?? '-'}% FCF=${m.fcfBillion ?? '-'}億 | 乖離=${m.bias20 ?? '-'}% 量比=${m.volMultiplier ?? '-'}x | tags: ${q.tags.map(t => `[${t}]`).join(' ')}`);
    }
    if (darkHorseWatchlist.length === 0) {
        console.log('=> 篩選結果：[] （今日無符合低基期與 ROE 門檻之潛力標的，建議空手觀望）');
    } else {
        console.log(`=> 篩選結果（共 ${darkHorseWatchlist.length} 檔入選）：`);
        for (const dh of darkHorseWatchlist) {
            console.log(`  ★ [${dh.symbol} ${dh.name}] 現價=${dh.current} | ROE=${dh.buffett.roe}% PE=${dh.buffett.pe} 毛利=${dh.buffett.grossMargin ?? '-'}% FCF=${dh.buffett.fcfBillion ?? '-'}億 | tags: ${dh.tags.map(t => `[${t}]`).join(' ')}`);
            console.log(`     觀察區間: ${dh.analysis.entry_zone} | 嚴格停損: ${dh.analysis.stop_loss}`);
            console.log(`     雙重依據: ${dh.analysis.reason}`);
        }
    }

    console.log('\n★ AI 趨勢選股推薦清單白話文 tags：');
    for (const sig of finalSignals) {
        if (sig.symbol) {
            console.log(`  - [${sig.category}] ${sig.symbol} ${sig.name} (${sig.type}): ${sig.tags.length > 0 ? sig.tags.map(t => `[${t}]`).join(' ') : '(無)'}`);
        } else {
            console.log(`  - [${sig.category}] ${sig.type}: ${sig.analysis.reason}`);
        }
    }
    console.log(`\n--- ANALYSIS COMPLETE. ${finalSignals.length} SIGNALS & ${darkHorseWatchlist.length} DARK-HORSE FOUND. SAVED TO ${SIGNALS_FILE} ---`);
    process.exit(0);
}

run();
