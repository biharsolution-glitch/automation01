// ============================================
// PART 1/3
// PROVIDER + KV CANDLE ARCHIVE + INDICATORS
// ============================================

const BASE_URL = "https://biquote.io/api";
const MARKETS = ["BTCUSD", "XAUUSD", "USTEC", "US30"];
const TIMEFRAMES = ["1m", "2m", "3m", "5m", "10m", "15m"];
const NATIVE_INTERVALS = ["1m", "5m", "15m"];

const MAX_QUOTE_AGE_SECONDS = 30;
const MAX_SPREAD_TO_ATR = 0.15;

const HISTORY_TTL_SECONDS = 60 * 60 * 24 * 30;
const DUPLICATE_TTL_SECONDS = 60 * 60 * 24;
const ACTIVE_SETUP_TTL_SECONDS = 60 * 60 * 24 * 7;

const MIN_CANDLES = 100;
const MAX_PROVIDER_CANDLES = 500;
const ANALYSIS_CANDLE_LIMIT = 200;

const ARCHIVE_FETCH_LIMIT = 300;
const ARCHIVE_MAX_BARS = 700;
const CANDLE_ARCHIVE_PREFIX = "premium:candles:1m:";

const REQUEST_TIMEOUT_MS = 12000;

// ============================================
// D1 STORAGE (KV jaisa interface)
// Binding name: DB
// ============================================

let schemaReady = false;

function createD1Store(db) {
  return {
    async get(key) {
      const row = await db.prepare(
        "SELECT v FROM kv WHERE k = ? AND (exp IS NULL OR exp > ?)"
      ).bind(key, Date.now()).first();
      return row ? row.v : null;
    },

    async put(key, value, options = {}) {
      const exp = options.expirationTtl
        ? Date.now() + options.expirationTtl * 1000
        : null;
      await db.prepare(
        "INSERT INTO kv (k, v, exp) VALUES (?, ?, ?) " +
        "ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp"
      ).bind(key, value, exp).run();
    },

    async delete(key) {
      await db.prepare("DELETE FROM kv WHERE k = ?").bind(key).run();
    },

    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const { results } = await db.prepare(
        "SELECT k FROM kv WHERE k >= ? AND k < ? AND k > ? " +
        "AND (exp IS NULL OR exp > ?) ORDER BY k LIMIT ?"
      ).bind(prefix, prefix + "\uffff", cursor || "", Date.now(), limit + 1).all();
      const page = results.slice(0, limit);
      const complete = results.length <= limit;
      return {
        keys: page.map((row) => ({ name: row.k })),
        list_complete: complete,
        cursor: complete ? undefined : page[page.length - 1].k
      };
    },

    // Atomic lock: ek time par sirf ek scan.
    async acquireLock(key, owner, ttlSeconds) {
      const now = Date.now();
      const result = await db.prepare(
        "INSERT INTO kv (k, v, exp) VALUES (?, ?, ?) " +
        "ON CONFLICT(k) DO UPDATE SET v = excluded.v, exp = excluded.exp " +
        "WHERE kv.exp <= ?"
      ).bind(key, owner, now + ttlSeconds * 1000, now).run();
      return result.meta.changes === 1;
    },

    async getPrefix(prefix) {
      const { results } = await db.prepare(
        "SELECT k, v FROM kv WHERE k >= ? AND k < ? AND (exp IS NULL OR exp > ?)"
      ).bind(prefix, prefix + "\uffff", Date.now()).all();
      return new Map(results.map((row) => [row.k, row.v]));
    },

    async cleanup() {
      await db.prepare("DELETE FROM kv WHERE exp <= ?").bind(Date.now()).run();
    }
  };
}

async function withStorage(env) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  signalMode = SIGNAL_MODES[env.SIGNAL_MODE] || SIGNAL_MODES.balanced;

  if (!schemaReady) {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)"
    ).run();
    schemaReady = true;
  }

  return {
    ...env,
    LEGACY_KV: env.TRADING_STORAGE,
    TRADING_STORAGE: createD1Store(env.DB),
    candleCache: new Map(),
    providerCache: new Map(),
    historyCache: {}
  };
}

// Purane KV se history aur active trades D1 mein copy (ek baar).
async function migrateFromKV(env) {
  if (!env.LEGACY_KV) return { status: "no_kv_binding" };

  let copied = 0;
  const keys = ["premium:paper:history"];
  const active = await env.LEGACY_KV.list({ prefix: "premium:active:" });
  keys.push(...active.keys.map((key) => key.name));

  for (const key of keys) {
    const value = await env.LEGACY_KV.get(key);
    if (value === null || (await env.TRADING_STORAGE.get(key)) !== null) continue;
    await env.TRADING_STORAGE.put(key, value, {
      expirationTtl: 60 * 60 * 24 * 30
    });
    copied++;
  }

  return { status: "success", copied };
}

// ============================================
// BASIC HELPERS
// ============================================

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function validNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function intervalMilliseconds(interval) {
  const match = String(interval).match(/^(\d+)m$/);
  if (!match) throw new Error(`Invalid timeframe: ${interval}`);
  return Number(match[1]) * 60000;
}

function parseTimestamp(value) {
  if (value === null || value === undefined) return null;

  if (typeof value === "number") {
    return value < 1000000000000 ? value * 1000 : value;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function fetchJson(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`BiQuote HTTP ${response.status}: ${response.statusText}`);
    }

    return await response.json();
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("BiQuote request timeout");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// ============================================
// QUOTE ENGINE
// ============================================

function extractQuoteList(data) {
  if (!data || typeof data !== "object") return [];

  if (Array.isArray(data.quotes)) return data.quotes;

  if (data.quotes && typeof data.quotes === "object") {
    return Object.values(data.quotes);
  }

  if (Array.isArray(data.data)) return data.data;

  if (data.data && typeof data.data === "object") {
    if (Array.isArray(data.data.quotes)) return data.data.quotes;

    if (data.data.quotes && typeof data.data.quotes === "object") {
      return Object.values(data.data.quotes);
    }

    return Object.values(data.data);
  }

  if (data.quote && typeof data.quote === "object") {
    return [data.quote];
  }

  return Object.entries(data)
    .filter(([key, value]) =>
      MARKETS.includes(key.toUpperCase()) &&
      value &&
      typeof value === "object"
    )
    .map(([key, value]) => ({
      ...value,
      symbol: value.symbol || key
    }));
}

function normalizeQuoteList(data) {
  return extractQuoteList(data).map((item) => ({
    symbol: String(item.symbol || "").toUpperCase(),
    bid: validNumber(item.bid),
    ask: validNumber(item.ask),
    last: validNumber(item.last ?? item.price ?? item.close),
    timestamp: parseTimestamp(
      item.timestamp ?? item.time ?? item.updatedAt ?? item.updated_at
    ),
    source: item.source || null,
    exchange: item.exchange || null,
    marketState: item.marketState || item.market_state || null,
    stale: item.stale === true
  })).filter((item) =>
    item.symbol && item.bid !== null && item.ask !== null
  );
}

async function getQuotes() {
  const url = new URL(`${BASE_URL}/latest`);

  for (const symbol of MARKETS) {
    url.searchParams.append("symbols", symbol);
  }

  const normalized = normalizeQuoteList(await fetchJson(url.toString()));
  const result = {};

  for (const quote of normalized) {
    result[quote.symbol] = quote;
  }

  return result;
}

async function getQuote(symbol) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  const url = new URL(`${BASE_URL}/latest`);
  url.searchParams.set("symbols", symbol);

  const list = normalizeQuoteList(await fetchJson(url.toString()));
  const quote = list.find((item) => item.symbol === symbol);

  if (!quote) throw new Error(`Quote not found for ${symbol}`);
  return quote;
}

// ============================================
// CANDLE NORMALIZATION
// ============================================

function extractRawBars(data) {
  if (Array.isArray(data?.bars)) return data.bars;
  if (Array.isArray(data?.data?.bars)) return data.data.bars;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

function normalizeCandle(bar) {
  if (!bar || typeof bar !== "object") return null;

  const open = validNumber(bar.open ?? bar.o);
  const high = validNumber(bar.high ?? bar.h);
  const low = validNumber(bar.low ?? bar.l);
  const close = validNumber(bar.close ?? bar.c);

  const openTime = parseTimestamp(
    bar.openTime ?? bar.open_time ?? bar.time ?? bar.timestamp ?? bar.t
  );

  const closeTime = parseTimestamp(
    bar.closeTime ?? bar.close_time ?? bar.endTime ?? bar.end_time
  );

  if (
    open === null || high === null || low === null ||
    close === null || openTime === null
  ) {
    return null;
  }

  if (
    high < Math.max(open, close, low) ||
    low > Math.min(open, close, high)
  ) {
    return null;
  }

  return {
    openTime,
    closeTime,
    open,
    high,
    low,
    close,
    volume: validNumber(bar.volume ?? bar.v) ?? 0,
    tickVolume: validNumber(bar.tickVolume ?? bar.tick_volume) ?? 0,
    isOpen: bar.isOpen === true || bar.is_open === true
  };
}

// ============================================
// RAW CANDLE FETCH
// ============================================

async function getRawCandles(
  symbol,
  interval,
  limit = ANALYSIS_CANDLE_LIMIT
) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  if (!TIMEFRAMES.includes(interval)) {
    throw new Error(`Unsupported timeframe: ${interval}`);
  }

  const safeLimit = Math.max(
    1,
    Math.min(MAX_PROVIDER_CANDLES, Number(limit) || ANALYSIS_CANDLE_LIMIT)
  );

  const url = new URL(`${BASE_URL}/${symbol}/ohlc`);
  url.searchParams.set("interval", interval);
  url.searchParams.set("limit", String(safeLimit));

  const data = await fetchJson(url.toString());

  const bars = extractRawBars(data)
    .map(normalizeCandle)
    .filter(Boolean)
    .sort((a, b) => a.openTime - b.openTime);

  if (bars.length === 0) {
    throw new Error(`No valid candles returned for ${symbol} ${interval}`);
  }

  return bars;
}

// ============================================
// CLOSED CANDLE FILTER
// ============================================

function prepareClosedCandles(bars, timeframe) {
  const duration = intervalMilliseconds(timeframe);
  const now = Date.now();

  return bars
    .filter((bar) => {
      if (!bar || bar.isOpen === true) return false;

      const endTime = bar.closeTime || bar.openTime + duration;
      return endTime <= now;
    })
    .slice()
    .sort((a, b) => a.openTime - b.openTime);
}

// ============================================
// KV 1-MINUTE HISTORY ARCHIVE
// ============================================

function candleArchiveKey(symbol) {
  return `${CANDLE_ARCHIVE_PREFIX}${symbol}`;
}

async function readCandleArchive(env, symbol) {
  if (env.candleCache?.has(symbol)) return env.candleCache.get(symbol);
  const bars = await loadCandleArchive(env, symbol);
  env.candleCache?.set(symbol, bars);
  return bars;
}

async function loadCandleArchive(env, symbol) {
  const raw = await env.TRADING_STORAGE.get(candleArchiveKey(symbol));

  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map(normalizeCandle).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

async function collectOneMinuteHistory(env, symbol) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  const oldBars = await readCandleArchive(env, symbol);
  const last = oldBars[oldBars.length - 1]?.openTime || 0;
  // Archive bhara aur taaza ho to sirf 30 candles lao.
  const upToDate = oldBars.length >= 600 && Date.now() - last < 20 * 60000;

  const providerBars = await getRawCandles(
    symbol,
    "1m",
    upToDate ? 30 : MAX_PROVIDER_CANDLES
  );

  const newClosedBars = prepareClosedCandles(providerBars, "1m");
  const merged = new Map();

  for (const bar of oldBars) {
    merged.set(bar.openTime, bar);
  }

  for (const bar of newClosedBars) {
    merged.set(bar.openTime, bar);
  }

  const archived = Array.from(merged.values())
    .sort((a, b) => a.openTime - b.openTime)
    .slice(-ARCHIVE_MAX_BARS);

  await env.TRADING_STORAGE.put(
    candleArchiveKey(symbol),
    JSON.stringify(archived),
    { expirationTtl: HISTORY_TTL_SECONDS }
  );
  env.candleCache?.set(symbol, archived);

  const oldTimestamps = new Set(oldBars.map((bar) => bar.openTime));
  const newlyArchived = newClosedBars.filter(
    (bar) => !oldTimestamps.has(bar.openTime)
  ).length;

  return {
    symbol,
    fetched: providerBars.length,
    newlyClosed: newClosedBars.length,
    newlyArchived,
    archived: archived.length,
    oldestTime: archived[0]?.openTime || null,
    newestTime: archived[archived.length - 1]?.openTime || null
  };
}

// ============================================
// CANDLE AGGREGATION
// ============================================

function aggregateCandles(bars, minutes) {
  const duration = minutes * 60000;

  const sorted = bars
    .filter((bar) => bar && bar.isOpen === false)
    .slice()
    .sort((a, b) => a.openTime - b.openTime);

  const buckets = new Map();

  for (const bar of sorted) {
    const bucketStart = Math.floor(bar.openTime / duration) * duration;

    if (!buckets.has(bucketStart)) buckets.set(bucketStart, []);
    buckets.get(bucketStart).push(bar);
  }

  const result = [];

  for (const [bucketStart, group] of buckets.entries()) {
    group.sort((a, b) => a.openTime - b.openTime);

    if (group.length !== minutes) continue;

    let contiguous = true;

    for (let i = 1; i < group.length; i++) {
      if (group[i].openTime - group[i - 1].openTime !== 60000) {
        contiguous = false;
        break;
      }
    }

    if (!contiguous) continue;

    const first = group[0];
    const last = group[group.length - 1];
    const closeTime = bucketStart + duration;

    if (closeTime > Date.now()) continue;

    result.push({
      openTime: bucketStart,
      closeTime,
      open: first.open,
      high: Math.max(...group.map((bar) => bar.high)),
      low: Math.min(...group.map((bar) => bar.low)),
      close: last.close,
      volume: group.reduce((sum, bar) => sum + bar.volume, 0),
      tickVolume: group.reduce((sum, bar) => sum + bar.tickVolume, 0),
      isOpen: false
    });
  }

  return result.sort((a, b) => a.openTime - b.openTime);
}

// ============================================
// CANDLE REQUEST ENGINE WITH KV FALLBACK
// ============================================

async function getCandles(
  symbol,
  timeframe,
  limit = ANALYSIS_CANDLE_LIMIT,
  env
) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  if (!TIMEFRAMES.includes(timeframe)) {
    throw new Error(`Unsupported timeframe: ${timeframe}`);
  }

  if (!env?.TRADING_STORAGE) {
    throw new Error("TRADING_STORAGE KV binding is missing");
  }

  const safeLimit = Math.max(
    1,
    Math.min(ARCHIVE_MAX_BARS, Number(limit) || ANALYSIS_CANDLE_LIMIT)
  );

  // Native 5m/15m: try BiQuote first.
  if (timeframe === "5m" || timeframe === "15m") {
    try {
      // 15m ke 400 candle SMC ke 1H trend ke liye.
      const size = timeframe === "15m" && smcEnabled(env, "SMC")
        ? 400
        : Math.min(safeLimit, MAX_PROVIDER_CANDLES);
      const key = `${symbol}:${timeframe}:${size}`;
      let providerBars = env.providerCache?.get(key);

      if (!providerBars) {
        providerBars = await getRawCandles(symbol, timeframe, size);
        env.providerCache?.set(key, providerBars);
      }

      const closed = prepareClosedCandles(providerBars, timeframe);

      if (closed.length > 0) return closed.slice(-safeLimit);
    } catch (error) {
      // Continue to KV fallback below.
    }
  }

  // Archive purana ho tabhi refresh karo.
  let oneMinuteBars = await readCandleArchive(env, symbol);
  const newest = oneMinuteBars[oneMinuteBars.length - 1]?.openTime || 0;

  if (Date.now() - newest > 120000) {
    try {
      await collectOneMinuteHistory(env, symbol);
      oneMinuteBars = await readCandleArchive(env, symbol);
    } catch (error) {
      // Existing archive remains available.
    }
  }

  if (oneMinuteBars.length === 0) {
    throw new Error(
      `No provider candles or archived candles available for ${symbol} ${timeframe}`
    );
  }

  const minutes = Number(timeframe.replace("m", ""));
  const aggregated = aggregateCandles(oneMinuteBars, minutes);

  if (aggregated.length === 0) {
    throw new Error(
      `Insufficient contiguous archived candles for ${symbol} ${timeframe}`
    );
  }

  return aggregated.slice(-safeLimit);
}

// ============================================
// INDICATORS
// ============================================

function calculateEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let ema = values.slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
  }

  return Number.isFinite(ema) ? ema : null;
}

function calculateRSI(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    averageGain = ((averageGain * (period - 1)) + gain) / period;
    averageLoss = ((averageLoss * (period - 1)) + loss) / period;
  }

  if (averageGain === 0 && averageLoss === 0) return 50;
  if (averageLoss === 0) return 100;

  const rs = averageGain / averageLoss;
  return 100 - (100 / (1 + rs));
}

function calculateATR(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < bars.length; i++) {
    const current = bars[i];
    const previous = bars[i - 1];

    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    ));
  }

  if (ranges.length < period) return null;

  let atr = ranges.slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < ranges.length; i++) {
    atr = ((atr * (period - 1)) + ranges[i]) / period;
  }

  return Number.isFinite(atr) ? atr : null;
}

function calculateVWAP(bars, period = 50) {
  if (!Array.isArray(bars) || bars.length === 0) return null;

  const selected = bars.slice(-period);
  let totalVolume = 0;
  let totalValue = 0;

  for (const bar of selected) {
    const typicalPrice = (bar.high + bar.low + bar.close) / 3;
    const volume = bar.volume > 0 ? bar.volume : bar.tickVolume;

    if (volume > 0) {
      totalValue += typicalPrice * volume;
      totalVolume += volume;
    }
  }

  return totalVolume > 0 ? totalValue / totalVolume : null;
}

function analyzeFrame(bars) {
  if (!Array.isArray(bars) || bars.length < MIN_CANDLES) {
    return {
      status: "insufficient_data",
      candleCount: bars?.length || 0,
      requiredCandles: MIN_CANDLES
    };
  }

  const closes = bars.map((bar) => bar.close);
  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const rsi = calculateRSI(closes, 14);
  const atr = calculateATR(bars, 14);
  const vwap = calculateVWAP(bars, 50);

  const latest = bars[bars.length - 1];
  const previous = bars[bars.length - 2];

  if (ema20 === null || ema50 === null || rsi === null || atr === null) {
    return { status: "indicator_error", candleCount: bars.length };
  }

  let trend = "SIDEWAYS";
  if (ema20 > ema50) trend = "BULLISH";
  else if (ema20 < ema50) trend = "BEARISH";

  let candleDirection = "NEUTRAL";
  if (latest.close > latest.open) candleDirection = "BUY";
  else if (latest.close < latest.open) candleDirection = "SELL";

  return {
    status: "success",
    candleCount: bars.length,
    ema20,
    ema50,
    rsi,
    atr,
    vwap,
    trend,
    candleDirection,
    latestClose: latest.close,
    latestOpen: latest.open,
    latestHigh: latest.high,
    latestLow: latest.low,
    previousClose: previous.close,
    candleTime: latest.openTime,
    candleCloseTime: latest.closeTime
  };
}
// ============================================
// PART 2/3
// PREMIUM SIGNAL ENGINE + PAPER TRADING
// ============================================

const PREMIUM_MIN_SCORE = 90;
const MIN_BODY_RATIO = 0.60;

const BUY_RSI_MIN = 52;
const BUY_RSI_MAX = 67;
const SELL_RSI_MIN = 33;
const SELL_RSI_MAX = 48;

const MIN_ATR_PERCENT = 0.00005;
const MAX_ATR_PERCENT = 0.025;

const ACTIVE_SETUP_PREFIX = "premium:active:";
const PAPER_HISTORY_KEY = "premium:paper:history";
const DUPLICATE_PREFIX = "premium:duplicate:";

const MAX_PAPER_HISTORY = 500;
const MAX_SETUP_AGE_MINUTES = 240;

// ============================================
// QUOTE VALIDATION
// ============================================

function validateQuoteFreshness(quote) {
  if (!quote) return { valid: false, reason: "QUOTE_MISSING" };

  if (
    !validNumber(quote.bid) ||
    !validNumber(quote.ask) ||
    quote.bid <= 0 ||
    quote.ask <= 0 ||
    quote.ask < quote.bid
  ) {
    return { valid: false, reason: "INVALID_BID_ASK" };
  }

  if (quote.stale === true) {
    return { valid: false, reason: "STALE_QUOTE" };
  }

  if (
    quote.marketState &&
    String(quote.marketState).toLowerCase() !== "open"
  ) {
    return { valid: false, reason: "MARKET_NOT_OPEN" };
  }

  if (!quote.timestamp) {
    return { valid: false, reason: "QUOTE_TIMESTAMP_MISSING" };
  }

  const ageSeconds = (Date.now() - quote.timestamp) / 1000;

  if (ageSeconds < -5 || ageSeconds > MAX_QUOTE_AGE_SECONDS) {
    return {
      valid: false,
      reason: "QUOTE_TOO_OLD",
      ageSeconds
    };
  }

  return { valid: true, ageSeconds };
}

function validateQuote(quote, atr) {
  const freshness = validateQuoteFreshness(quote);
  if (!freshness.valid) return freshness;

  if (!Number.isFinite(atr) || atr <= 0) {
    return { valid: false, reason: "INVALID_ATR" };
  }

  const spread = quote.ask - quote.bid;
  const midPrice = (quote.ask + quote.bid) / 2;
  const spreadToATR = spread / atr;
  const atrPercent = atr / midPrice;

  if (spreadToATR > MAX_SPREAD_TO_ATR) {
    return {
      valid: false,
      reason: "SPREAD_TOO_HIGH",
      spread,
      spreadToATR
    };
  }

  if (
    atrPercent < MIN_ATR_PERCENT ||
    atrPercent > MAX_ATR_PERCENT
  ) {
    return {
      valid: false,
      reason: "ATR_OUT_OF_RANGE",
      atrPercent
    };
  }

  return {
    valid: true,
    spread,
    spreadToATR,
    atrPercent,
    ageSeconds: freshness.ageSeconds
  };
}

// ============================================
// CANDLE QUALITY
// ============================================

// SIGNAL_MODE variable: "balanced" (default) ya "strict"
const SIGNAL_MODES = {
  balanced: { body: 0.50, close: 0.65, buy: [50, 70], sell: [30, 50] },
  strict: { body: 0.60, close: 0.75, buy: [52, 67], sell: [33, 48] }
};

let signalMode = SIGNAL_MODES.balanced;

function getCandleQuality(analysis) {
  if (!analysis || analysis.status !== "success") {
    return { valid: false, reason: "ANALYSIS_NOT_READY" };
  }

  const range = analysis.latestHigh - analysis.latestLow;

  if (range <= 0) {
    return { valid: false, reason: "INVALID_CANDLE_RANGE" };
  }

  const body = Math.abs(analysis.latestClose - analysis.latestOpen);
  const bodyRatio = body / range;
  const closePosition = (analysis.latestClose - analysis.latestLow) / range;
  const direction = analysis.candleDirection;

  if (direction !== "BUY" && direction !== "SELL") {
    return { valid: false, reason: "NEUTRAL_CANDLE" };
  }

  if (bodyRatio < signalMode.body) {
    return {
      valid: false,
      reason: "WEAK_CANDLE_BODY",
      bodyRatio
    };
  }

  if (direction === "BUY" && closePosition < signalMode.close) {
    return {
      valid: false,
      reason: "BUY_CLOSE_NOT_STRONG",
      closePosition
    };
  }

  if (direction === "SELL" && closePosition > 1 - signalMode.close) {
    return {
      valid: false,
      reason: "SELL_CLOSE_NOT_STRONG",
      closePosition
    };
  }

  return {
    valid: true,
    direction,
    bodyRatio,
    closePosition
  };
}

// ============================================
// MULTI-TIMEFRAME ALIGNMENT
// ============================================

function getAlignedDirection(analyses) {
  const required = ["15m", "5m", "3m"];

  for (const timeframe of required) {
    if (
      !analyses[timeframe] ||
      analyses[timeframe].status !== "success"
    ) {
      return {
        valid: false,
        reason: `MISSING_${timeframe}_DATA`
      };
    }
  }

  const directions = required.map((timeframe) => {
    const trend = analyses[timeframe].trend;

    if (trend === "BULLISH") return "BUY";
    if (trend === "BEARISH") return "SELL";
    return "NEUTRAL";
  });

  if (directions.some((direction) => direction === "NEUTRAL")) {
    return { valid: false, reason: "SIDEWAYS_TREND" };
  }

  if (!directions.every((direction) => direction === directions[0])) {
    return { valid: false, reason: "TIMEFRAME_MISMATCH" };
  }

  const direction = directions[0];

  if (analyses["3m"].candleDirection !== direction) {
    return { valid: false, reason: "ENTRY_CANDLE_MISMATCH" };
  }

  return { valid: true, direction };
}

// ============================================
// PREMIUM SCORE
// ============================================

function calculatePremiumScore(
  analyses,
  candleQuality,
  quoteCheck,
  direction
) {
  let score = 0;
  const reasons = [];

  const expectedTrend = direction === "BUY" ? "BULLISH" : "BEARISH";

  if (analyses["15m"].trend === expectedTrend) {
    score += 25;
    reasons.push("15M_TREND_ALIGNED");
  }

  if (analyses["5m"].trend === expectedTrend) {
    score += 25;
    reasons.push("5M_TREND_ALIGNED");
  }

  if (analyses["3m"].trend === expectedTrend) {
    score += 20;
    reasons.push("3M_TREND_ALIGNED");
  }

  const rsi = analyses["3m"].rsi;

  if (direction === "BUY" && rsi >= signalMode.buy[0] && rsi <= signalMode.buy[1]) {
    score += 10;
    reasons.push("BUY_RSI_CONFIRMED");
  }

  if (direction === "SELL" && rsi >= signalMode.sell[0] && rsi <= signalMode.sell[1]) {
    score += 10;
    reasons.push("SELL_RSI_CONFIRMED");
  }

  if (candleQuality.bodyRatio >= signalMode.body) {
    score += 10;
    reasons.push("STRONG_ENTRY_CANDLE");
  }

  if (
    direction === "BUY" &&
    candleQuality.closePosition >= 0.75
  ) {
    score += 5;
    reasons.push("STRONG_BUY_CLOSE");
  }

  if (
    direction === "SELL" &&
    candleQuality.closePosition <= 0.25
  ) {
    score += 5;
    reasons.push("STRONG_SELL_CLOSE");
  }

  if (quoteCheck.spreadToATR <= 0.10) {
    score += 5;
    reasons.push("LOW_SPREAD");
  }

  return {
    score,
    reasons,
    grade: score >= PREMIUM_MIN_SCORE ? "A+" : "NO_TRADE"
  };
}

// ============================================
// TRADE PLAN
// ============================================

function createTradePlan(symbol, direction, quote, atr, score) {
  const entry = direction === "BUY" ? quote.ask : quote.bid;
  const riskDistance = atr * 1.5;

  if (
    !Number.isFinite(entry) ||
    !Number.isFinite(riskDistance) ||
    entry <= 0 ||
    riskDistance <= 0
  ) {
    throw new Error("Invalid trade plan values");
  }

  const stopLoss = direction === "BUY"
    ? entry - riskDistance
    : entry + riskDistance;

  const target1 = direction === "BUY"
    ? entry + riskDistance * 1.5
    : entry - riskDistance * 1.5;

  const target2 = direction === "BUY"
    ? entry + riskDistance * 2
    : entry - riskDistance * 2;

  return {
    symbol,
    direction,
    entry,
    stopLoss,
    target1,
    target2,
    riskDistance,
    riskReward1: 1.5,
    riskReward2: 2,
    atr,
    score,
    createdAt: new Date().toISOString()
  };
}

// ============================================
// PREMIUM MARKET ANALYSIS
// ============================================

async function analyzePremiumMarket(symbol, quote, env) {
  try {
    const timeframes = ["15m", "5m", "3m"];

    const candleResults = await Promise.all(
      timeframes.map(async (timeframe) => {
        const rawBars = await getCandles(
          symbol,
          timeframe,
          ANALYSIS_CANDLE_LIMIT,
          env
        );

        const closedBars = prepareClosedCandles(rawBars, timeframe);

        return {
          timeframe,
          bars: closedBars,
          analysis: analyzeFrame(closedBars)
        };
      })
    );

    const analyses = {};

    for (const result of candleResults) {
      analyses[result.timeframe] = result.analysis;
    }

    for (const timeframe of timeframes) {
      if (analyses[timeframe].status !== "success") {
        return {
          status: "NO_TRADE",
          symbol,
          reason: `${timeframe}_ANALYSIS_FAILED`,
          details: analyses[timeframe].status,
          candleCount: analyses[timeframe].candleCount,
          analysis: analyses
        };
      }
    }

    // Purani candles par naya signal nahi.
    const maxDelayMs = { "15m": 900000, "5m": 300000, "3m": 120000 };

    for (const timeframe of timeframes) {
      const item = analyses[timeframe];
      const end = item.candleCloseTime ||
        item.candleTime + intervalMilliseconds(timeframe);

      if (Date.now() - end > maxDelayMs[timeframe]) {
        return {
          status: "NO_TRADE",
          symbol,
          reason: `${timeframe}_CANDLE_STALE`,
          analysis: analyses
        };
      }
    }

    const alignment = getAlignedDirection(analyses);

    if (!alignment.valid) {
      return {
        status: "NO_TRADE",
        symbol,
        reason: alignment.reason,
        analysis: analyses
      };
    }

    const direction = alignment.direction;
    const entryAnalysis = analyses["3m"];

    const quoteCheck = validateQuote(quote, entryAnalysis.atr);

    if (!quoteCheck.valid) {
      return {
        status: "NO_TRADE",
        symbol,
        reason: quoteCheck.reason,
        quoteCheck,
        analysis: analyses
      };
    }

    const candleQuality = getCandleQuality(entryAnalysis);

    if (!candleQuality.valid) {
      return {
        status: "NO_TRADE",
        symbol,
        reason: candleQuality.reason,
        candleQuality,
        analysis: analyses
      };
    }

    const rsi = entryAnalysis.rsi;
    const rsiOk = direction === "BUY"
      ? rsi >= signalMode.buy[0] && rsi <= signalMode.buy[1]
      : rsi >= signalMode.sell[0] && rsi <= signalMode.sell[1];

    if (!rsiOk) {
      return {
        status: "NO_TRADE",
        symbol,
        reason: "RSI_OUT_OF_RANGE",
        rsi,
        analysis: analyses
      };
    }

    // VWAP: BUY sirf upar, SELL sirf neeche.
    const { latestClose, vwap, ema20, atr } = entryAnalysis;

    if (
      vwap !== null &&
      (direction === "BUY" ? latestClose <= vwap : latestClose >= vwap)
    ) {
      return { status: "NO_TRADE", symbol, reason: "WRONG_SIDE_OF_VWAP", analysis: analyses };
    }

    // Bahut door bhaag chuke price ka peecha nahi.
    if (Math.abs(latestClose - ema20) > MAX_EMA_DISTANCE_ATR * atr) {
      return { status: "NO_TRADE", symbol, reason: "OVEREXTENDED", analysis: analyses };
    }

    const scoreResult = calculatePremiumScore(
      analyses,
      candleQuality,
      quoteCheck,
      direction
    );

    if (scoreResult.score < PREMIUM_MIN_SCORE) {
      return {
        status: "NO_TRADE",
        symbol,
        reason: "SCORE_BELOW_A_PLUS",
        score: scoreResult.score,
        analysis: analyses
      };
    }

    const plan = createTradePlan(
      symbol,
      direction,
      quote,
      entryAnalysis.atr,
      scoreResult.score
    );

    return {
      status: "SIGNAL",
      symbol,
      direction,
      grade: "A+",
      score: scoreResult.score,
      reasons: scoreResult.reasons,
      plan,
      quoteCheck,
      candleQuality,
      analysis: analyses
    };
  } catch (error) {
    return {
      status: "ERROR",
      symbol,
      reason: error.message
    };
  }
}

// ============================================
// KV STORAGE HELPERS
// ============================================

function activeSetupKey(symbol, strategy) {
  return `${ACTIVE_SETUP_PREFIX}${symbol}${strategy === "SMC" ? ":SMC" : ""}`;
}

async function getActiveSetup(env, symbol, strategy) {
  const key = activeSetupKey(symbol, strategy);
  const value = env.activeCache
    ? env.activeCache.get(key)
    : await env.TRADING_STORAGE.get(key);
  return value ? JSON.parse(value) : null;
}

async function saveActiveSetup(env, setup) {
  await env.TRADING_STORAGE.put(
    activeSetupKey(setup.symbol, setup.strategy),
    JSON.stringify(setup),
    { expirationTtl: ACTIVE_SETUP_TTL_SECONDS }
  );
}

async function deleteActiveSetup(env, symbol, strategy) {
  await env.TRADING_STORAGE.delete(activeSetupKey(symbol, strategy));
}

async function getPaperHistory(env) {
  if (!env.historyCache) return loadPaperHistory(env);
  if (!env.historyCache.items) {
    env.historyCache.items = await loadPaperHistory(env);
  }
  return [...env.historyCache.items];
}

async function loadPaperHistory(env) {
  const value = await env.TRADING_STORAGE.get(PAPER_HISTORY_KEY);

  if (!value) return [];

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function addPaperHistory(env, item) {
  const history = await getPaperHistory(env);
  history.unshift(item);

  const trimmed = history.slice(0, MAX_PAPER_HISTORY);

  await env.TRADING_STORAGE.put(
    PAPER_HISTORY_KEY,
    JSON.stringify(trimmed),
    { expirationTtl: HISTORY_TTL_SECONDS }
  );
  if (env.historyCache) env.historyCache.items = trimmed;

  return trimmed;
}

// ============================================
// PAPER SETUP CREATION
// ============================================

function createPaperSetup(signal) {
  const now = new Date().toISOString();

  return {
    id: crypto.randomUUID(),
    symbol: signal.symbol,
    direction: signal.direction,
    grade: signal.grade,
    score: signal.score,
    entry: signal.plan.entry,
    stopLoss: signal.plan.stopLoss,
    target1: signal.plan.target1,
    target2: signal.plan.target2,
    atr: signal.plan.atr,
    spread: signal.quoteCheck.spread,
    riskDistance: signal.plan.riskDistance,
    status: "ACTIVE",
    tp1Hit: false,
    alertStatus: "PENDING",
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    result: null,
    exitPrice: null
  };
}

// ============================================
// PAPER SETUP CLOSE
// TP1 par 50% book, baaki 50% ka SL entry par.
// ============================================

function calculateR(setup, exitPrice) {
  const risk = setup.riskDistance || Math.abs(setup.entry - setup.stopLoss);
  const side = setup.direction === "BUY" ? 1 : -1;
  const exitR = (exitPrice - setup.entry) * side / risk;
  const tp1R = (setup.target1 - setup.entry) * side / risk;
  const total = setup.tp1Hit ? 0.5 * tp1R + 0.5 * exitR : exitR;
  return Number(total.toFixed(2));
}

async function closePaperSetup(env, setup, result, exitPrice, reason) {
  const now = new Date().toISOString();
  const rMultiple = calculateR(setup, exitPrice);

  const closed = {
    ...setup,
    status: "CLOSED",
    result: result ||
      (rMultiple > 0 ? "WIN" : rMultiple < 0 ? "LOSS" : "BREAKEVEN"),
    rMultiple,
    exitPrice,
    closeReason: reason,
    updatedAt: now,
    closedAt: now
  };

  const history = await getPaperHistory(env);
  if (!history.some((item) => item.id === closed.id)) {
    await addPaperHistory(env, closed);
  }
  await deleteActiveSetup(env, setup.symbol, setup.strategy);

  return closed;
}

// ============================================
// PAPER SETUP MONITORING
// Har 1m candle ka high/low + live quote.
// ============================================

async function checkPaperSetup(env, setup, quote) {
  if (!setup || setup.status !== "ACTIVE") {
    return { action: "NONE", setup };
  }

  const isBuy = setup.direction === "BUY";
  const createdAt = Date.parse(setup.createdAt);
  const expiresAt = createdAt + (setup.maxAgeMinutes || MAX_SETUP_AGE_MINUTES) * 60000;
  const state = { ...setup };
  let tp1Now = false;

  // Ek price range check karta hai. SL hamesha pehle (conservative).
  const evaluate = (open, high, low) => {
    const stop = state.tp1Hit ? state.entry : state.stopLoss;

    if (isBuy ? low <= stop : high >= stop) {
      return {
        price: isBuy ? Math.min(open, stop) : Math.max(open, stop),
        reason: state.tp1Hit ? "BREAKEVEN_AFTER_TP1" : "STOP_LOSS"
      };
    }

    if (!state.tp1Hit && (isBuy ? high >= state.target1 : low <= state.target1)) {
      state.tp1Hit = true;
      state.tp1HitAt = new Date().toISOString();
      tp1Now = true;
    }

    if (isBuy ? high >= state.target2 : low <= state.target2) {
      return { price: state.target2, reason: "TARGET_2" };
    }

    return null;
  };

  const finish = async (price, reason, result = null) => ({
    action: "CLOSED",
    tp1Now,
    setup: await closePaperSetup(env, state, result, price, reason)
  });

  // Candle price ko bid maana hai; SELL exit ke liye spread jodte hain.
  const spread = isBuy ? 0 : (setup.spread || 0);
  const bars = (await readCandleArchive(env, setup.symbol)).filter((bar) =>
    bar.openTime >= createdAt &&
    bar.openTime < expiresAt &&
    bar.openTime > (setup.lastBarTime || 0)
  );

  for (const bar of bars) {
    const hit = evaluate(bar.open + spread, bar.high + spread, bar.low + spread);
    state.lastBarTime = bar.openTime;
    state.lastPrice = bar.close + spread;
    if (hit) return finish(hit.price, hit.reason);
  }

  const freshness = validateQuoteFreshness(quote);
  const price = freshness.valid ? (isBuy ? quote.bid : quote.ask) : null;

  // Expiry quote stale hone par bhi chalegi.
  if (Date.now() >= expiresAt) {
    return finish(
      price ?? state.lastPrice ?? state.entry, "MAX_SETUP_AGE", "EXPIRED"
    );
  }

  if (price !== null) {
    state.lastPrice = price;
    const hit = evaluate(price, price, price);
    if (hit) return finish(hit.price, hit.reason);
  }

  if (tp1Now || Date.now() - Date.parse(setup.updatedAt || setup.createdAt) > 600000) {
    state.updatedAt = new Date().toISOString();
    await saveActiveSetup(env, state);
  }

  return {
    action: tp1Now ? "TP1" : "WAIT",
    tp1Now,
    reason: freshness.valid ? null : freshness.reason,
    setup: state
  };
}

// ============================================
// PAPER SUMMARY
// ============================================

async function getPaperSummary(env) {
  const history = await getPaperHistory(env);

  const activeKeys = await env.TRADING_STORAGE.list({
    prefix: ACTIVE_SETUP_PREFIX
  });

  const completed = history.filter((item) => item.status === "CLOSED");
  const wins = completed.filter((item) => item.result === "WIN").length;
  const losses = completed.filter((item) => item.result === "LOSS").length;
  const expired = completed.filter((item) => item.result === "EXPIRED").length;

  const rated = completed.filter((item) => Number.isFinite(item.rMultiple));
  const totalR = rated.reduce((sum, item) => sum + item.rMultiple, 0);
  const base = wins + losses;
  const winRate = base > 0
    ? Number((wins / base * 100).toFixed(2))
    : 0;

  return {
    mode: "PAPER_MONITORING_ONLY",
    activeSetups: activeKeys.keys.length,
    totalClosed: completed.length,
    wins,
    losses,
    expired,
    winRate,
    totalR: Number(totalR.toFixed(2)),
    averageR: rated.length ? Number((totalR / rated.length).toFixed(2)) : 0,
    note: "Paper results are simulated monitoring outcomes, not guaranteed live trading results."
  };
}
// ============================================
// PART 3/3
// TELEGRAM + PREMIUM SCANNER + API + CRON
// ============================================

const TELEGRAM_QUEUE_PREFIX = "telegram:queue:";
const TELEGRAM_QUEUE_TTL_SECONDS = 60 * 60 * 24 * 7;

const TELEGRAM_MAX_ATTEMPTS = 5;
const TELEGRAM_BATCH_LIMIT = 5;

const SCAN_LOCK_KEY = "premium:scan:lock";
const SCAN_LOCK_TTL_SECONDS = 120;
const LAST_SCAN_KEY = "premium:last_scan";

// ============================================
// TELEGRAM SENDER
// ============================================

async function sendTelegram(env, message) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    throw new Error("Telegram credentials are missing");
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  const response = await fetchJsonTelegram(url, {
    chat_id: chatId,
    text: message,
    parse_mode: "HTML",
    disable_web_page_preview: true
  });

  if (!response.ok) {
    throw new Error(response.description || "Telegram send failed");
  }

  return response;
}

async function fetchJsonTelegram(url, payload) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(
        data?.description || `Telegram HTTP ${response.status}`
      );
    }

    return data;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("Telegram request timeout");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// ============================================
// TELEGRAM MESSAGE FORMATTING
// ============================================

function formatPrice(value) {
  return Number.isFinite(value) ? value.toFixed(2) : "N/A";
}

function formatPremiumAlert(setup) {
  const emoji = setup.direction === "BUY" ? "🟢" : "🔴";

  return [
    "<b>TRADING AUTOMATION</b>   |   <code>A+ SIGNAL</code>",
    `${emoji} <b>${setup.direction} — ${setup.symbol}</b>`,
    "",
    `Entry:        <code>${formatPrice(setup.entry)}</code>`,
    `Stop Loss:    <code>${formatPrice(setup.stopLoss)}</code>`,
    `Target 1:     <code>${formatPrice(setup.target1)}</code>`,
    `Target 2:     <code>${formatPrice(setup.target2)}</code>`,
    `Risk/Reward:  <b>1:2</b> (TP1: 1:1.5)`,
    `Score:        <b>${setup.score}/100</b>`,
    "",
    "🧪 Mode: PAPER MONITORING ONLY",
    `🕒 ${setup.createdAt}`
  ].join("\n");
}

function formatOutcomeAlert(setup, action) {
  if (action === "TP1") {
    return [
      "🎯 <b>TARGET 1 HIT</b>",
      "",
      `${setup.symbol} — ${setup.direction}`,
      `Entry: <code>${formatPrice(setup.entry)}</code>`,
      `Target 1: <code>${formatPrice(setup.target1)}</code>`,
      "50% book. Baaki 50% ka Stop Loss ab Entry par.",
      "🧪 Paper monitoring only."
    ].join("\n");
  }

  const emoji = setup.result === "WIN"
    ? "✅"
    : setup.result === "LOSS"
      ? "❌"
      : "⌛";

  return [
    `${emoji} <b>PAPER SETUP CLOSED</b>`,
    "",
    `${setup.symbol} — ${setup.direction}`,
    `Result: <b>${setup.result}</b> (${setup.rMultiple}R)`,
    `Reason: ${setup.closeReason || "N/A"}`,
    `Entry: <code>${formatPrice(setup.entry)}</code>`,
    `Exit: <code>${formatPrice(setup.exitPrice)}</code>`,
    `Stop Loss: <code>${formatPrice(setup.stopLoss)}</code>`,
    `Target 1: <code>${formatPrice(setup.target1)}</code>`,
    `Target 2: <code>${formatPrice(setup.target2)}</code>`,
    "",
    "🧪 Paper monitoring only."
  ].join("\n");
}

// ============================================
// TELEGRAM QUEUE
// ============================================

// Optional stableId makes retries reuse the same queue key.
async function enqueueTelegram(env, message, stableId = null) {
  const id = stableId || crypto.randomUUID();
  const key = `${TELEGRAM_QUEUE_PREFIX}${id}`;

  // Existing queue item means this alert is already queued.
  const existing = await env.TRADING_STORAGE.get(key);

  if (existing) {
    return {
      id,
      alreadyQueued: true
    };
  }

  const item = {
    id,
    message,
    attempts: 0,
    nextAttemptAt: Date.now(),
    createdAt: new Date().toISOString()
  };

  await env.TRADING_STORAGE.put(
    key,
    JSON.stringify(item),
    { expirationTtl: TELEGRAM_QUEUE_TTL_SECONDS }
  );

  return item;
}

async function flushTelegramQueue(env) {
  let sent = 0;
  let failed = 0;
  let discarded = 0;
  let checked = 0;

  let cursor;
  let pages = 0;

  try {
    while (checked < TELEGRAM_BATCH_LIMIT && pages < 5) {
      const result = await env.TRADING_STORAGE.list({
        prefix: TELEGRAM_QUEUE_PREFIX,
        limit: 100,
        cursor
      });

      pages++;

      for (const key of result.keys) {
        if (checked >= TELEGRAM_BATCH_LIMIT) break;

        checked++;

        const raw = await env.TRADING_STORAGE.get(key.name);
        if (!raw) continue;

        let item;

        try {
          item = JSON.parse(raw);
        } catch {
          await env.TRADING_STORAGE.delete(key.name);
          discarded++;
          continue;
        }

        if (
          item.nextAttemptAt &&
          item.nextAttemptAt > Date.now()
        ) {
          continue;
        }

        try {
          await sendTelegram(env, item.message);
          await env.TRADING_STORAGE.delete(key.name);
          sent++;
        } catch (error) {
          item.attempts = (item.attempts || 0) + 1;
          item.lastError = error.message;
          item.lastAttemptAt = new Date().toISOString();

          if (item.attempts >= TELEGRAM_MAX_ATTEMPTS) {
            await env.TRADING_STORAGE.delete(key.name);
            discarded++;
            continue;
          }

          const delayMs = Math.min(
            30 * 60 * 1000,
            30000 * Math.pow(2, item.attempts - 1)
          );

          item.nextAttemptAt = Date.now() + delayMs;

          await env.TRADING_STORAGE.put(
            key.name,
            JSON.stringify(item),
            { expirationTtl: TELEGRAM_QUEUE_TTL_SECONDS }
          );

          failed++;
        }
      }

      if (result.list_complete || !result.cursor) break;
      cursor = result.cursor;
    }

    return { status: "completed", checked, sent, failed, discarded };
  } catch (error) {
    return {
      status: "error",
      checked,
      sent,
      failed,
      discarded,
      error: error.message
    };
  }
}

// ============================================
// DUPLICATE SIGNAL PROTECTION
// ============================================

function duplicateSignalKey(symbol, candleTime) {
  return `${DUPLICATE_PREFIX}${symbol}:${candleTime}`;
}

async function hasDuplicateSignal(env, symbol, candleTime) {
  return (
    await env.TRADING_STORAGE.get(
      duplicateSignalKey(symbol, candleTime)
    )
  ) !== null;
}

async function saveDuplicateSignal(env, symbol, candleTime) {
  await env.TRADING_STORAGE.put(
    duplicateSignalKey(symbol, candleTime),
    new Date().toISOString(),
    { expirationTtl: DUPLICATE_TTL_SECONDS }
  );
}

// ============================================
// PENDING SIGNAL ALERT RECOVERY
// ============================================

async function recoverPendingSignalAlert(env, setup) {
  if (!setup || setup.alertStatus !== "PENDING") {
    return false;
  }

  // Stable queue ID prevents a second queue entry on retry.
  await enqueueTelegram(
    env,
    setup.strategy === "SMC" ? formatSmcAlert(setup) : formatPremiumAlert(setup),
    `signal-${setup.id}`
  );

  const updated = {
    ...setup,
    alertStatus: "QUEUED",
    alertQueuedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  await saveActiveSetup(env, updated);
  return true;
}

// ============================================
// RISK + TIME + NEWS FILTER (IST)
// ============================================

// Sabse liquid ghante, New York time mein (DST apne aap).
// SESSION_FILTER = "off" se band kar sakte hain.
const SESSIONS = {
  BTCUSD: ["08:00", "17:00"],
  XAUUSD: ["03:00", "12:00"],
  USTEC: ["09:35", "15:30"],
  US30: ["09:35", "15:30"]
};
const newYorkClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});

function inSession(env, symbol, now = Date.now()) {
  if (env.SESSION_FILTER === "off") return true;
  const time = newYorkClock.format(now);
  const [start, end] = SESSIONS[symbol];
  return time >= start && time < end;
}

const LOSS_COOLDOWN_MINUTES = 30;
const MAX_EMA_DISTANCE_ATR = 2;

const MAX_DAILY_LOSS_R = 3;
const MAX_LOSS_STREAK = 3;
const NEWS_WINDOW_MINUTES = 30;

function istDay(value) {
  return new Date(new Date(value).getTime() + 19800000)
    .toISOString().slice(0, 10);
}

// Optional variables:
// NO_TRADE_HOURS = "2,3,4"   (IST ke ghante)
// NEWS_TIMES = "2027-01-08 19:00, 2027-01-13 19:00"   (IST)
async function getBlockReason(env, symbol, strategy = "A") {
  const now = Date.now();
  const hour = new Date(now + 19800000).getUTCHours();
  const blocked = String(env.NO_TRADE_HOURS || "")
    .split(",").filter((item) => item.trim() !== "").map(Number);

  if (blocked.includes(hour)) return "BLOCKED_HOUR";

  for (const item of String(env.NEWS_TIMES || "").split(",")) {
    const time = Date.parse(item.trim().replace(" ", "T") + ":00+05:30");
    if (Math.abs(now - time) <= NEWS_WINDOW_MINUTES * 60000) {
      return "NEWS_WINDOW";
    }
  }

  const history = (await getPaperHistory(env))
    .filter((item) => (item.strategy || "A") === strategy);

  // Loss ke turant baad usi market mein dobara entry nahi.
  const lastTrade = history.find((item) => item.symbol === symbol);
  if (
    lastTrade && lastTrade.rMultiple < 0 &&
    now - Date.parse(lastTrade.closedAt) < LOSS_COOLDOWN_MINUTES * 60000
  ) {
    return "LOSS_COOLDOWN";
  }

  const today = history.filter(
    (item) => item.closedAt && istDay(item.closedAt) === istDay(now)
  );

  const totalR = today.reduce((sum, item) => sum + (item.rMultiple || 0), 0);
  if (totalR <= -MAX_DAILY_LOSS_R) return "DAILY_LOSS_LIMIT";

  // History mein sabse naya trade pehle hota hai.
  const recent = today.slice(0, MAX_LOSS_STREAK);
  if (
    recent.length === MAX_LOSS_STREAK &&
    recent.every((item) => item.rMultiple < 0)
  ) {
    return "LOSS_STREAK_PAUSE";
  }

  return null;
}

// ============================================
// DASHBOARD
// ============================================

async function dashboardPage(env) {
  const summary = await getPaperSummary(env);
  const history = await getPaperHistory(env);
  const active = await getAllActiveSetups(env);
  const block = await getBlockReason(env);
  const blockB = await getBlockReason(env, undefined, "SMC");
  const scan = await getPremiumScanStatus(env);

  const table = (head, rows) =>
    `<table><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr>` +
    rows.map((row) =>
      `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`
    ).join("") + "</table>";

  const byMarket = MARKETS.map((symbol) => {
    const items = history.filter((item) => item.symbol === symbol);
    const total = items.reduce((sum, item) => sum + (item.rMultiple || 0), 0);
    return [symbol, items.length, total.toFixed(2)];
  });

  // Drawdown: peak se sabse badi giravat (R mein).
  let equity = 0, peak = 0, drawdown = 0;
  for (const item of [...history].reverse()) {
    equity += item.rMultiple || 0;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak - equity);
  }

  const html = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>Paper Dashboard</title>
<style>body{font-family:sans-serif;margin:16px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:4px;font-size:13px}</style>
<h2>Paper Dashboard</h2>
<p>Signals A: <b>${block || "ON"}</b> | B: <b>${blockB || "ON"}</b><br>Last scan: ${scan.completedAt || scan.time || "-"}</p>
<p>Trades: ${summary.totalClosed} | Win rate: ${summary.winRate}% | Total: ${summary.totalR}R | Max drawdown: ${drawdown.toFixed(2)}R</p>
<h3>A vs B (sirf R wale naye trades)</h3>${table(["Setup", "Trades", "Win", "R", "Drawdown"], [strategyStats(history, "SMC"), strategyStats(history, "A")])}
<h3>Market wise</h3>${table(["Market", "Trades", "R"], byMarket)}
<h3>Active</h3>${table(["Market", "Side", "Entry"], active.map((s) => [`${s.symbol} ${s.strategy || "A"}`, s.direction, formatPrice(s.entry)]))}
<h3>Last 20</h3>${table(["Market", "Side", "Result", "R"], history.slice(0, 20).map((s) => [`${s.symbol} ${s.strategy || "A"}`, s.direction, s.result, s.rMultiple ?? "-"]))}`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

// ============================================
// SETUP B: SMC (Smart Money Concepts)
// 1H bias > 5m liquidity sweep > BOS > Order Block
// retest > 1m CISD. Sirf closed candles.
// ============================================

const SMC_MIN_SCORE = 90;
const SMC_MIN_RR = 2.5;
const SMC_MAX_RR = 6;
const SMC_MAX_AGE_MINUTES = 480;

function smcEnabled(env, strategy) {
  const mode = String(env.STRATEGY || "both").toUpperCase();
  return mode === "BOTH" || mode === strategy;
}

// SELL ko BUY jaisa dekhne ke liye chart ulta karte hain.
function flipBars(bars) {
  return bars.map((bar) => ({
    openTime: bar.openTime,
    open: -bar.open,
    high: -bar.low,
    low: -bar.high,
    close: -bar.close
  }));
}

function toHourly(bars) {
  const hours = new Map();

  for (const bar of bars) {
    const key = Math.floor(bar.openTime / 3600000) * 3600000;
    if (!hours.has(key)) hours.set(key, []);
    hours.get(key).push(bar);
  }

  return [...hours.entries()]
    .filter(([, group]) => group.length === 4)
    .map(([openTime, group]) => ({
      openTime,
      open: group[0].open,
      high: Math.max(...group.map((bar) => bar.high)),
      low: Math.min(...group.map((bar) => bar.low)),
      close: group[3].close
    }));
}

// Swing tabhi pakka jab dono taraf 2 candle ban chuki hon (no repaint).
function findSwings(bars) {
  const highs = [];
  const lows = [];

  for (let i = 2; i < bars.length - 2; i++) {
    const left = [bars[i - 2], bars[i - 1]];
    const right = [bars[i + 1], bars[i + 2]];
    const { high, low } = bars[i];

    if (left.every((bar) => high > bar.high) && right.every((bar) => high >= bar.high)) {
      highs.push({ index: i, price: high });
    }
    if (left.every((bar) => low < bar.low) && right.every((bar) => low <= bar.low)) {
      lows.push({ index: i, price: low });
    }
  }

  return { highs, lows };
}

// Aakhri structure break candle CLOSE se: UP ya DOWN.
function structureBias(bars) {
  const { highs, lows } = findSwings(bars);
  let h = 0, l = 0, high = null, low = null, bias = null;

  for (let i = 0; i < bars.length; i++) {
    while (h < highs.length && highs[h].index + 2 < i) high = highs[h++].price;
    while (l < lows.length && lows[l].index + 2 < i) low = lows[l++].price;
    if (high !== null && bars[i].close > high) bias = "UP";
    if (low !== null && bars[i].close < low) bias = "DOWN";
  }

  return bias;
}

function bodyRatio(bar) {
  return Math.abs(bar.close - bar.open) / Math.max(bar.high - bar.low, 1e-9);
}

// Hamesha BUY ki nazar se. SELL ke liye flipped data aata hai.
function detectLongSetup(h1, m5, m1, quote) {
  if (structureBias(h1) !== "UP") return { stage: 1, reason: "HTF_NOT_ALIGNED" };

  const swings = findSwings(m5);
  const atr = calculateATR(m5.slice(-60));
  const spread = quote.ask - quote.bid;
  let best = { stage: 2, reason: "NO_LIQUIDITY_SWEEP" };
  const fail = (stage, reason) => {
    if (stage > best.stage) best = { stage, reason };
  };

  for (let s = m5.length - 2; s >= Math.max(5, m5.length - 72); s--) {
    const swept = swings.lows.filter((p) => p.index + 2 < s).pop();
    if (!swept || !(m5[s].low < swept.price && m5[s].close > swept.price)) continue;
    if (m5.slice(swept.index + 1, s).some((bar) => bar.close < swept.price)) continue;

    const ref = swings.highs
      .filter((p) => p.index + 2 < s && p.price > m5[s].close).pop();
    if (!ref) continue;

    let b = -1;
    for (let i = s + 1; i <= Math.min(s + 18, m5.length - 1); i++) {
      if (m5[i].close > ref.price && bodyRatio(m5[i]) >= 0.5) { b = i; break; }
    }
    if (b < 0) { fail(3, "NO_BOS"); continue; }

    let o = -1;
    for (let i = b - 1; i >= s; i--) {
      if (m5[i].close < m5[i].open) { o = i; break; }
    }
    if (o < 0) { fail(4, "NO_ORDER_BLOCK"); continue; }

    const zone = {
      time: m5[o].openTime,
      low: Math.min(...m5.slice(s, o + 1).map((bar) => bar.low)),
      high: m5[o].high
    };

    if (m5.slice(b + 1).some((bar) => bar.close < zone.low)) {
      fail(4, "ZONE_BROKEN");
      continue;
    }

    // Retest: BOS ke baad price zone mein wapas aaye (pehli baar).
    const after = m1.filter((bar) => bar.openTime >= m5[b].openTime + 300000);
    const touch = after.findIndex((bar) => bar.low <= zone.high);
    if (touch < 0) { fail(5, "WAITING_FOR_RETEST"); continue; }
    if (after.length - touch > 30) { fail(5, "RETEST_OLD"); continue; }

    // CISD: retest ke girte candles ke open ke upar fresh close.
    const last = after.length - 1;
    let low = touch;
    for (let i = touch; i < last; i++) {
      if (after[i].low < after[low].low) low = i;
    }
    let run = low;
    while (run >= 0 && after[run].close >= after[run].open) run--;
    while (run > 0 && after[run - 1].close < after[run - 1].open) run--;

    const now = after[last];
    const level = run >= 0 ? after[run].open : null;
    const confirmed = level !== null && last > low &&
      now.close > level && after[last - 1].close <= level;

    if (!confirmed) { fail(6, "WAITING_FOR_CISD"); continue; }
    if (now.close > zone.high + atr * 1.5) { fail(6, "PRICE_TOO_FAR"); continue; }

    const entry = quote.ask;
    const stop = zone.low - atr * 0.1;
    const risk = entry - stop;

    if (risk <= spread * 3 || risk > atr * 4) { fail(7, "BAD_STOP_SIZE"); continue; }

    // Target: upar ki bachi hui liquidity (purane swing high).
    const untouched = (bars, list) => list.filter((p) =>
      !bars.slice(p.index + 1).some((bar) => bar.high > p.price)
    ).map((p) => p.price);

    const liquidity = [
      ...untouched(m5, swings.highs),
      ...untouched(h1, findSwings(h1).highs)
    ].filter((price) => price - entry >= risk * SMC_MIN_RR).sort((x, y) => x - y)[0];

    if (liquidity === undefined) { fail(7, "NO_TARGET_2_5R"); continue; }

    const fvg = m5.slice(s, b + 1).some(
      (bar, i, leg) => i >= 2 && bar.low > leg[i - 2].high
    );
    const strong = bodyRatio(m5[b]) >= 0.7;
    const score = 90 + (fvg ? 5 : 0) + (strong ? 5 : 0);

    return {
      stage: 8,
      entry,
      stop,
      risk,
      target1: entry + risk * 2,
      target2: Math.min(liquidity, entry + risk * SMC_MAX_RR),
      atr,
      score,
      fvg,
      zone,
      sweptPrice: swept.price,
      bosPrice: ref.price,
      cisdPrice: level
    };
  }

  return best;
}

async function analyzeSmcMarket(env, symbol, quote) {
  const m5 = await getCandles(symbol, "5m", 200, env);
  const m15 = await getCandles(symbol, "15m", 400, env);
  const m1 = (await readCandleArchive(env, symbol)).slice(-240);
  const h1 = toHourly(m15);

  if (h1.length < 30 || m5.length < 60 || m1.length < 30) {
    return { status: "NO_TRADE", reason: "SMC_NOT_ENOUGH_DATA" };
  }

  const age = (bar, minutes) => Date.now() - (bar.openTime + minutes * 60000);
  if (age(m1[m1.length - 1], 1) > 120000 || age(m5[m5.length - 1], 5) > 300000) {
    return { status: "NO_TRADE", reason: "SMC_CANDLE_STALE" };
  }

  if (!validateQuoteFreshness(quote).valid) {
    return { status: "NO_TRADE", reason: "STALE_QUOTE" };
  }

  const long = detectLongSetup(h1, m5, m1, quote);
  const short = detectLongSetup(
    flipBars(h1), flipBars(m5), flipBars(m1),
    { bid: -quote.ask, ask: -quote.bid }
  );
  const isBuy = long.stage >= short.stage;
  const found = isBuy ? long : short;

  if (found.stage < 8 || found.score < SMC_MIN_SCORE) {
    return { status: "NO_TRADE", reason: found.reason };
  }

  const sign = isBuy ? 1 : -1;
  const spread = quote.ask - quote.bid;
  // SELL ka SL ask par lagta hai, isliye spread jodte hain.
  const extra = isBuy ? 0 : spread;
  const risk = found.risk + extra;

  return {
    status: "SIGNAL",
    setup: {
      strategy: "SMC",
      id: crypto.randomUUID(),
      symbol,
      direction: isBuy ? "BUY" : "SELL",
      grade: found.score === 100 ? "STRONG" : "GOOD",
      score: found.score,
      entry: found.entry * sign,
      stopLoss: found.stop * sign + extra,
      target1: found.entry * sign + sign * risk * 2,
      target2: found.target2 * sign,
      riskDistance: risk,
      atr: found.atr,
      spread,
      zoneLow: Math.min(found.zone.low * sign, found.zone.high * sign),
      zoneHigh: Math.max(found.zone.low * sign, found.zone.high * sign),
      zoneTime: found.zone.time,
      sweptPrice: found.sweptPrice * sign,
      bosPrice: found.bosPrice * sign,
      cisdPrice: found.cisdPrice * sign,
      fvg: found.fvg,
      maxAgeMinutes: SMC_MAX_AGE_MINUTES,
      status: "ACTIVE",
      tp1Hit: false,
      alertStatus: "PENDING",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      closedAt: null,
      result: null,
      exitPrice: null
    }
  };
}

function formatSmcAlert(setup) {
  const buy = setup.direction === "BUY";
  const rr = Math.abs(setup.target2 - setup.entry) / setup.riskDistance;

  return [
    "⭐ <b>MAIN SETUP B (SMC)</b>   |   <code>PAPER</code>",
    `${buy ? "🟢" : "🔴"} <b>${setup.direction} — ${setup.symbol}</b>`,
    "",
    `Entry:     <code>${formatPrice(setup.entry)}</code>`,
    `Stop Loss: <code>${formatPrice(setup.stopLoss)}</code>`,
    `Target 1:  <code>${formatPrice(setup.target1)}</code> (2R)`,
    `Target 2:  <code>${formatPrice(setup.target2)}</code> (${rr.toFixed(1)}R)`,
    `Score:     <b>${setup.score}/100 (${setup.grade})</b>`,
    "",
    `1H trend: ${buy ? "UP" : "DOWN"}`,
    `Liquidity sweep: ${formatPrice(setup.sweptPrice)}`,
    `5m BOS: ${formatPrice(setup.bosPrice)}`,
    `Order Block: ${formatPrice(setup.zoneLow)} - ${formatPrice(setup.zoneHigh)}`,
    `FVG: ${setup.fvg ? "Yes" : "No"}`,
    `1m CISD: ${formatPrice(setup.cisdPrice)}`,
    "",
    `🕒 ${setup.createdAt}`
  ].join("\n");
}

async function processSmcMarket(env, symbol, quote) {
  const tag = { symbol, strategy: "SMC" };

  try {
    const active = await getActiveSetup(env, symbol, "SMC");

    if (active) {
      return { ...tag, ...(await monitorActiveSetup(env, active, quote)) };
    }

    if (!smcEnabled(env, "SMC")) return { ...tag, status: "OFF" };

    // B har ghante chalta hai. SMC_SESSION = "on" se time filter lagega.
    const blockReason = env.SMC_SESSION === "on" && !inSession(env, symbol)
      ? "OUTSIDE_SESSION"
      : await getBlockReason(env, symbol, "SMC");

    if (blockReason) return { ...tag, status: "NO_TRADE", reason: blockReason };

    const signal = await analyzeSmcMarket(env, symbol, quote);
    if (signal.status !== "SIGNAL") return { ...tag, ...signal };

    const zoneKey = `SMC:${signal.setup.direction}:${signal.setup.zoneTime}`;
    if (await hasDuplicateSignal(env, symbol, zoneKey)) {
      return { ...tag, status: "DUPLICATE_BLOCKED" };
    }

    await saveActiveSetup(env, signal.setup);
    await saveDuplicateSignal(env, symbol, zoneKey);
    await recoverPendingSignalAlert(env, signal.setup);

    return { ...tag, status: "NEW_SMC_SETUP", direction: signal.setup.direction };
  } catch (error) {
    return { ...tag, status: "ERROR", error: error.message };
  }
}

async function monitorActiveSetup(env, activeSetup, quote) {
  if (activeSetup.alertStatus === "PENDING") {
    await recoverPendingSignalAlert(env, activeSetup);
    activeSetup.alertStatus = "QUEUED";
  }

  const outcome = await checkPaperSetup(env, activeSetup, quote);
  const label = activeSetup.strategy === "SMC" ? "<b>[SETUP B]</b>\n" : "";

  if (outcome.tp1Now) {
    await enqueueTelegram(env, label + formatOutcomeAlert(outcome.setup, "TP1"),
      `outcome-${outcome.setup.id}-1`);
  }

  if (outcome.action === "CLOSED") {
    await enqueueTelegram(env, label + formatOutcomeAlert(outcome.setup, "CLOSED"),
      `outcome-${outcome.setup.id}-2`);
  }

  return {
    status: "ACTIVE_SETUP_MONITORED",
    action: outcome.action,
    reason: outcome.reason || null
  };
}

function strategyStats(history, strategy) {
  const items = history.filter((item) =>
    (item.strategy || "A") === strategy && Number.isFinite(item.rMultiple)
  );
  let equity = 0, peak = 0, drawdown = 0, wins = 0;

  for (const item of [...items].reverse()) {
    equity += item.rMultiple;
    if (item.rMultiple > 0) wins++;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak - equity);
  }

  return [
    strategy === "A" ? "A (trend)" : "B (SMC, main)",
    items.length,
    items.length ? `${(wins / items.length * 100).toFixed(0)}%` : "-",
    equity.toFixed(2),
    drawdown.toFixed(2)
  ];
}

// ============================================
// PROCESS ONE MARKET
// ============================================

async function processPremiumMarket(env, symbol, quote) {
  try {
    const activeSetup = await getActiveSetup(env, symbol);

    if (activeSetup) {
      return { symbol, ...(await monitorActiveSetup(env, activeSetup, quote)) };
    }

    if (!smcEnabled(env, "A")) return { symbol, status: "OFF" };

    const blockReason = !inSession(env, symbol)
      ? "OUTSIDE_SESSION"
      : await getBlockReason(env, symbol);

    if (blockReason) {
      return { symbol, status: "NO_TRADE", reason: blockReason };
    }

    const signal = await analyzePremiumMarket(symbol, quote, env);

    if (signal.status !== "SIGNAL") {
      return {
        symbol,
        status: signal.status,
        reason: signal.reason || "NO_SIGNAL",
        score: signal.score || null,
        candleCount: signal.analysis?.["3m"]?.candleCount ?? null
      };
    }

    const candleTime = signal.analysis["3m"].candleTime;

    if (!candleTime) {
      return {
        symbol,
        status: "NO_TRADE",
        reason: "ENTRY_CANDLE_TIME_MISSING"
      };
    }

    if (await hasDuplicateSignal(env, symbol, candleTime)) {
      return {
        symbol,
        status: "DUPLICATE_BLOCKED",
        candleTime
      };
    }

    const setup = createPaperSetup(signal);

    // Save setup as PENDING before trying to queue Telegram.
    await saveActiveSetup(env, setup);
    await saveDuplicateSignal(env, symbol, candleTime);

    // If this fails, the next scan will recover the PENDING alert.
    await recoverPendingSignalAlert(env, setup);

    return {
      symbol,
      status: "NEW_A_PLUS_SETUP",
      direction: setup.direction,
      score: setup.score,
      setupId: setup.id,
      alertStatus: "QUEUED"
    };
  } catch (error) {
    return {
      symbol,
      status: "ERROR",
      error: error.message
    };
  }
}

// ============================================
// PREMIUM SCAN ENGINE
// ============================================

async function runPremiumScan(env) {
  const startedAt = new Date().toISOString();
  const results = [];

  let quoteData = {};
  let quoteError = null;

  const initialQueue = await flushTelegramQueue(env);
  env.activeCache = await env.TRADING_STORAGE.getPrefix(ACTIVE_SETUP_PREFIX);

  // Refresh M1 archive for every market.
  const archiveResults = [];

  for (const symbol of MARKETS) {
    try {
      archiveResults.push(
        await collectOneMinuteHistory(env, symbol)
      );
    } catch (error) {
      archiveResults.push({
        symbol,
        status: "archive_error",
        error: error.message
      });
    }
  }

  try {
    quoteData = await getQuotes();
  } catch (error) {
    quoteError = error.message;
  }

  if (!quoteError) {
    for (const symbol of MARKETS) {
      const quote = quoteData[symbol];

      if (!quote) {
        results.push({
          symbol,
          status: "ERROR",
          error: "QUOTE_NOT_AVAILABLE"
        });
        continue;
      }

      results.push(await processSmcMarket(env, symbol, quote));
      results.push(await processPremiumMarket(env, symbol, quote));
    }
  }

  const finalQueue = await flushTelegramQueue(env);

  const summary = {
    status: quoteError ? "partial_error" : "completed",
    mode: "PAPER_MONITORING_ONLY",
    trading: "DISABLED",
    startedAt,
    completedAt: new Date().toISOString(),
    marketsChecked: quoteError ? 0 : MARKETS.length,
    quoteError,
    candleArchive: archiveResults,
    results,
    telegram: {
      initial: initialQueue,
      final: finalQueue
    }
  };

  await env.TRADING_STORAGE.put(
    LAST_SCAN_KEY,
    JSON.stringify(summary),
    { expirationTtl: 60 * 60 * 24 * 7 }
  );

  return summary;
}

// ============================================
// SCAN STATUS
// ============================================

async function getPremiumScanStatus(env) {
  const value = await env.TRADING_STORAGE.get(LAST_SCAN_KEY);

  if (!value) {
    return {
      status: "no_scan_yet",
      scheduler: "Cloudflare Cron",
      expectedFrequency: "Every minute",
      timezone: "UTC",
      trading: "Disabled",
      mode: "Paper monitoring only"
    };
  }

  try {
    return JSON.parse(value);
  } catch {
    return {
      status: "error",
      reason: "INVALID_SCAN_STATUS_DATA"
    };
  }
}

// ============================================
// ACTIVE SETUPS
// ============================================

async function getAllActiveSetups(env) {
  const result = await env.TRADING_STORAGE.list({
    prefix: ACTIVE_SETUP_PREFIX,
    limit: 100
  });

  const setups = [];

  for (const key of result.keys) {
    const value = await env.TRADING_STORAGE.get(key.name);
    if (!value) continue;

    try {
      setups.push(JSON.parse(value));
    } catch {
      // Ignore malformed setup.
    }
  }

  return setups;
}

// ============================================
// ADMIN AUTHENTICATION
// ============================================

function isAdminAuthorized(request, env) {
  const secret = env.ADMIN_SECRET;
  if (!secret) return false;

  const authorization = request.headers.get("Authorization") || "";
  if (authorization === `Bearer ${secret}`) return true;

  // Browser login: username kuch bhi, password = ADMIN_SECRET.
  if (authorization.startsWith("Basic ")) {
    try {
      const decoded = atob(authorization.slice(6));
      return decoded.slice(decoded.indexOf(":") + 1) === secret;
    } catch {
      return false;
    }
  }

  return false;
}

function unauthorizedResponse() {
  const response = json({ status: "error", message: "Unauthorized" }, 401);
  response.headers.set("WWW-Authenticate", 'Basic realm="Trading"');
  return response;
}

// ============================================
// SCAN LOCK
// ============================================

async function runLockedPremiumScan(env) {
  const lockId = crypto.randomUUID();

  try {
    const locked = await env.TRADING_STORAGE.acquireLock(
      SCAN_LOCK_KEY, lockId, SCAN_LOCK_TTL_SECONDS
    );

    if (!locked) {
      return { status: "skipped", reason: "SCAN_ALREADY_RUNNING" };
    }

    return await runPremiumScan(env);
  } finally {
    const current = await env.TRADING_STORAGE.get(SCAN_LOCK_KEY);

    if (current === lockId) {
      await env.TRADING_STORAGE.delete(SCAN_LOCK_KEY);
    }
  }
}

// ============================================
// API ROUTES
// ============================================

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  const protectedRoutes = [
    "/candles", "/analysis", "/scan", "/scan-status", "/active",
    "/paper-summary", "/history", "/test-telegram",
    "/telegram-queue", "/candle-history", "/migrate", "/dashboard"
  ];

  if (protectedRoutes.includes(path) && !isAdminAuthorized(request, env)) {
    return unauthorizedResponse();
  }

  if (path === "/dashboard" && method === "GET") {
    return dashboardPage(env);
  }

  if (path === "/migrate" && method === "GET") {
    return json(await migrateFromKV(env));
  }

  // PUBLIC ROUTES

  if (path === "/" && method === "GET") {
    return json({
      name: "Trading Automation",
      status: "online",
      mode: "PAPER_MONITORING_ONLY",
      trading: "DISABLED",
      markets: MARKETS,
      timeframes: TIMEFRAMES
    });
  }

  if (path === "/health" && method === "GET") {
    return json({
      status: "success",
      worker: "automation01",
      provider: "BiQuote",
      markets: MARKETS,
      mode: "Paper monitoring only",
      trading: "Disabled",
      time: new Date().toISOString()
    });
  }

  if (path === "/quotes" && method === "GET") {
    try {
      return json({
        status: "success",
        quotes: await getQuotes()
      });
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 502);
    }
  }

  if (path === "/quote" && method === "GET") {
    const symbol = (
      url.searchParams.get("symbol") || ""
    ).toUpperCase();

    try {
      return json({
        status: "success",
        quote: await getQuote(symbol)
      });
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 400);
    }
  }

  if (path === "/candles" && method === "GET") {
    const symbol = (
      url.searchParams.get("symbol") || ""
    ).toUpperCase();

    const timeframe = url.searchParams.get("timeframe") || "5m";
    const limit = Number(
      url.searchParams.get("limit") || ANALYSIS_CANDLE_LIMIT
    );

    try {
      const candles = await getCandles(
        symbol,
        timeframe,
        limit,
        env
      );

      const closed = prepareClosedCandles(candles, timeframe);

      return json({
        status: "success",
        symbol,
        timeframe,
        count: closed.length,
        candles: closed
      });
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 400);
    }
  }

  if (path === "/analysis" && method === "GET") {
    const symbol = (
      url.searchParams.get("symbol") || ""
    ).toUpperCase();

    if (!MARKETS.includes(symbol)) {
      return json({
        status: "error",
        message: "Unsupported symbol"
      }, 400);
    }

    try {
      const timeframes = ["15m", "5m", "3m"];
      const output = {};

      for (const timeframe of timeframes) {
        const candles = await getCandles(
          symbol,
          timeframe,
          ANALYSIS_CANDLE_LIMIT,
          env
        );

        const closed = prepareClosedCandles(candles, timeframe);
        output[timeframe] = analyzeFrame(closed);
      }

      return json({
        status: "success",
        symbol,
        analysis: output
      });
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 502);
    }
  }

  // PROTECTED ROUTES

  if (path === "/scan" && method === "POST") {
    try {
      return json(await runLockedPremiumScan(env));
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 500);
    }
  }

  if (path === "/scan-status" && method === "GET") {
    return json(await getPremiumScanStatus(env));
  }

  if (path === "/active" && method === "GET") {
    return json({
      status: "success",
      activeSetups: await getAllActiveSetups(env)
    });
  }

  if (path === "/paper-summary" && method === "GET") {
    return json(await getPaperSummary(env));
  }

  if (path === "/history" && method === "GET") {
    return json({
      status: "success",
      history: await getPaperHistory(env)
    });
  }

  if (path === "/candle-history" && method === "GET") {
    const symbol = (
      url.searchParams.get("symbol") || ""
    ).toUpperCase();

    if (!MARKETS.includes(symbol)) {
      return json({
        status: "error",
        message: "Unsupported symbol"
      }, 400);
    }

    try {
      const candles = await readCandleArchive(env, symbol);

      return json({
        status: "success",
        symbol,
        timeframe: "1m",
        archivedCandles: candles.length,
        oldestTime: candles[0]?.openTime || null,
        newestTime: candles[candles.length - 1]?.openTime || null,
        estimatedComplete3mCandles: aggregateCandles(candles, 3).length
      });
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 500);
    }
  }

  if (path === "/test-telegram" && method === "GET") {
    try {
      await sendTelegram(
        env,
        "✅ <b>Trading Automation connected successfully!</b>\nTelegram alerts are working.\nMode: Paper monitoring only."
      );

      return json({
        status: "success",
        message: "Telegram test message sent"
      });
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 502);
    }
  }

  if (path === "/telegram-queue" && method === "GET") {
    const result = await env.TRADING_STORAGE.list({
      prefix: TELEGRAM_QUEUE_PREFIX,
      limit: 100
    });

    const items = [];

    for (const key of result.keys) {
      const value = await env.TRADING_STORAGE.get(key.name);
      if (!value) continue;

      try {
        const item = JSON.parse(value);

        items.push({
          id: item.id,
          attempts: item.attempts,
          nextAttemptAt: item.nextAttemptAt,
          createdAt: item.createdAt,
          lastError: item.lastError || null
        });
      } catch {
        // Ignore malformed queue entry.
      }
    }

    return json({
      status: "success",
      count: items.length,
      items
    });
  }

  return json({
    status: "error",
    message: "Route not found",
    path
  }, 404);
}

// ============================================
// CLOUDFLARE WORKER EXPORT
// ============================================

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, await withStorage(env));
    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const store = await withStorage(env);

      try {
        await runLockedPremiumScan(store);

        // Ghante mein ek baar expired data saaf.
        if (new Date().getUTCMinutes() === 0) {
          await store.TRADING_STORAGE.cleanup();
        }
      } catch (error) {
        await store.TRADING_STORAGE.put(
          LAST_SCAN_KEY,
          JSON.stringify({
            status: "error",
            message: error.message,
            time: new Date().toISOString()
          }),
          { expirationTtl: 60 * 60 * 24 * 7 }
        );
      }
    })());
  }
};
