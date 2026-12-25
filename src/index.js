// ============================================
// PART 1/3
// DATA PROVIDER + CANDLE ENGINE + INDICATORS
// ============================================

const BASE_URL = "https://biquote.io/api";

const MARKETS = ["BTCUSD", "XAUUSD", "USTEC", "US30"];

const TIMEFRAMES = ["1m", "2m", "3m", "5m", "10m", "15m"];

const NATIVE_INTERVALS = ["1m", "5m", "15m"];

const MAX_QUOTE_AGE_SECONDS = 30;
const MAX_SPREAD_TO_ATR = 0.15;

const HISTORY_TTL_SECONDS = 60 * 60 * 24 * 30;
const DUPLICATE_TTL_SECONDS = 60 * 60 * 24;
const ACTIVE_SETUP_TTL_SECONDS = 60 * 60 * 6;

const MIN_CANDLES = 100;
const MAX_PROVIDER_CANDLES = 500;
const ANALYSIS_CANDLE_LIMIT = 200;

const REQUEST_TIMEOUT_MS = 12000;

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

  if (!match) {
    throw new Error(`Invalid timeframe: ${interval}`);
  }

  return Number(match[1]) * 60 * 1000;
}

function parseTimestamp(value) {
  if (value === null || value === undefined) {
    return null;
  }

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
      headers: {
        "Accept": "application/json"
      },
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(
        `BiQuote HTTP ${response.status}: ${response.statusText}`
      );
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
  if (!data || typeof data !== "object") {
    return [];
  }

  if (Array.isArray(data.quotes)) {
    return data.quotes;
  }

  if (data.quotes && typeof data.quotes === "object") {
    return Object.values(data.quotes);
  }

  if (Array.isArray(data.data)) {
    return data.data;
  }

  if (data.data && typeof data.data === "object") {
    if (Array.isArray(data.data.quotes)) {
      return data.data.quotes;
    }

    if (data.data.quotes && typeof data.data.quotes === "object") {
      return Object.values(data.data.quotes);
    }

    return Object.values(data.data);
  }

  if (data.quote && typeof data.quote === "object") {
    return [data.quote];
  }

  // BiQuote direct format: { BTCUSD: {...}, XAUUSD: {...} }
  const directQuotes = Object.entries(data)
    .filter(([key, value]) =>
      MARKETS.includes(key.toUpperCase()) &&
      value &&
      typeof value === "object"
    )
    .map(([key, value]) => ({
      ...value,
      symbol: value.symbol || key
    }));

  return directQuotes;
}

function normalizeQuoteList(data) {
  const list = extractQuoteList(data);

  return list.map((item) => {
    const bid = validNumber(item.bid);
    const ask = validNumber(item.ask);

    const last = validNumber(
      item.last ?? item.price ?? item.close
    );

    const timestamp = parseTimestamp(
      item.timestamp ??
      item.time ??
      item.updatedAt ??
      item.updated_at
    );

    return {
      symbol: String(item.symbol || "").toUpperCase(),
      bid,
      ask,
      last,
      timestamp,
      source: item.source || null,
      exchange: item.exchange || null,
      marketState: item.marketState || item.market_state || null,
      stale: item.stale === true
    };
  }).filter((item) =>
    item.symbol &&
    item.bid !== null &&
    item.ask !== null
  );
}

async function getQuotes() {
  const url = new URL(`${BASE_URL}/latest`);

  for (const symbol of MARKETS) {
    url.searchParams.append("symbols", symbol);
  }

  const data = await fetchJson(url.toString());
  const normalized = normalizeQuoteList(data);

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

  const data = await fetchJson(url.toString());

  const normalizedList = normalizeQuoteList(data);

  const quote = normalizedList.find(
    (item) => item.symbol === symbol
  );

  if (!quote) {
    throw new Error(`Quote not found for ${symbol}`);
  }

  return quote;
}

// ============================================
// CANDLE NORMALIZATION
// ============================================

function extractRawBars(data) {
  if (Array.isArray(data?.bars)) {
    return data.bars;
  }

  if (Array.isArray(data?.data?.bars)) {
    return data.data.bars;
  }

  if (Array.isArray(data?.data)) {
    return data.data;
  }

  return [];
}

function normalizeCandle(bar) {
  if (!bar || typeof bar !== "object") {
    return null;
  }

  const open = validNumber(bar.open ?? bar.o);
  const high = validNumber(bar.high ?? bar.h);
  const low = validNumber(bar.low ?? bar.l);
  const close = validNumber(bar.close ?? bar.c);

  const openTime = parseTimestamp(
    bar.openTime ??
    bar.open_time ??
    bar.time ??
    bar.timestamp ??
    bar.t
  );

  const closeTime = parseTimestamp(
    bar.closeTime ??
    bar.close_time ??
    bar.endTime ??
    bar.end_time
  );

  if (
    open === null ||
    high === null ||
    low === null ||
    close === null ||
    openTime === null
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
    tickVolume: validNumber(
      bar.tickVolume ?? bar.tick_volume
    ) ?? 0,
    isOpen: bar.isOpen === true || bar.is_open === true
  };
}

// ============================================
// RAW CANDLE FETCH
// ============================================

async function getRawCandles(symbol, interval, limit = ANALYSIS_CANDLE_LIMIT) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  if (!TIMEFRAMES.includes(interval)) {
    throw new Error(`Unsupported timeframe: ${interval}`);
  }

  const safeLimit = Math.max(
    MIN_CANDLES,
    Math.min(MAX_PROVIDER_CANDLES, Number(limit) || ANALYSIS_CANDLE_LIMIT)
  );

  const url = new URL(`${BASE_URL}/${symbol}/ohlc`);

  url.searchParams.set("interval", interval);
  url.searchParams.set("limit", String(safeLimit));

  const data = await fetchJson(url.toString());

  const rawBars = extractRawBars(data);

  const bars = rawBars
    .map(normalizeCandle)
    .filter(Boolean)
    .sort((a, b) => a.openTime - b.openTime);

  if (bars.length === 0) {
    throw new Error(
      `No valid candles returned for ${symbol} ${interval}`
    );
  }

  return bars;
}

// ============================================
// CANDLE AGGREGATION
// ============================================

function aggregateCandles(bars, minutes) {
  const duration = minutes * 60 * 1000;

  const sorted = bars
    .filter((bar) => bar && bar.isOpen === false)
    .slice()
    .sort((a, b) => a.openTime - b.openTime);

  if (sorted.length === 0) {
    return [];
  }

  const buckets = new Map();

  for (const bar of sorted) {
    const bucketStart =
      Math.floor(bar.openTime / duration) * duration;

    if (!buckets.has(bucketStart)) {
      buckets.set(bucketStart, []);
    }

    buckets.get(bucketStart).push(bar);
  }

  const result = [];

  for (const [bucketStart, group] of buckets.entries()) {
    group.sort((a, b) => a.openTime - b.openTime);

    // A complete candle needs every 1-minute bar.
    if (group.length !== minutes) {
      continue;
    }

    let contiguous = true;

    for (let i = 1; i < group.length; i++) {
      if (
        group[i].openTime - group[i - 1].openTime !== 60000
      ) {
        contiguous = false;
        break;
      }
    }

    if (!contiguous) {
      continue;
    }

    const first = group[0];
    const last = group[group.length - 1];

    result.push({
      openTime: bucketStart,
      closeTime: bucketStart + duration,
      open: first.open,
      high: Math.max(...group.map((bar) => bar.high)),
      low: Math.min(...group.map((bar) => bar.low)),
      close: last.close,
      volume: group.reduce(
        (sum, bar) => sum + bar.volume,
        0
      ),
      tickVolume: group.reduce(
        (sum, bar) => sum + bar.tickVolume,
        0
      ),
      isOpen: false
    });
  }

  return result.sort((a, b) => a.openTime - b.openTime);
}

// ============================================
// CANDLE REQUEST ENGINE
// ============================================

async function getCandles(
  symbol,
  timeframe,
  limit = ANALYSIS_CANDLE_LIMIT
) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  if (!TIMEFRAMES.includes(timeframe)) {
    throw new Error(`Unsupported timeframe: ${timeframe}`);
  }

  const safeLimit = Math.max(
    MIN_CANDLES,
    Math.min(MAX_PROVIDER_CANDLES, Number(limit) || ANALYSIS_CANDLE_LIMIT)
  );

  if (
    NATIVE_INTERVALS.includes(timeframe) &&
    timeframe !== "3m"
  ) {
    return await getRawCandles(
      symbol,
      timeframe,
      safeLimit
    );
  }

  const minutes = Number(timeframe.replace("m", ""));

  // Request as many 1-minute bars as the provider permits.
  // Synthetic 10-minute history may be shorter than 100 candles.
  const requiredOneMinuteBars = Math.min(
    MAX_PROVIDER_CANDLES,
    Math.max(200, safeLimit * minutes + minutes * 3)
  );

  const oneMinuteBars = await getRawCandles(
    symbol,
    "1m",
    requiredOneMinuteBars
  );

  const aggregated = aggregateCandles(
    oneMinuteBars,
    minutes
  );

  if (aggregated.length === 0) {
    throw new Error(
      `Unable to build ${timeframe} candles for ${symbol}`
    );
  }

  return aggregated.slice(-safeLimit);
}

// ============================================
// CLOSED CANDLE FILTER
// ============================================

function prepareClosedCandles(bars, timeframe) {
  const duration = intervalMilliseconds(timeframe);
  const now = Date.now();

  return bars
    .filter((bar) => {
      if (!bar || bar.isOpen === true) {
        return false;
      }

      const endTime = bar.closeTime || bar.openTime + duration;

      return endTime <= now;
    })
    .slice()
    .sort((a, b) => a.openTime - b.openTime);
}

// ============================================
// INDICATORS
// ============================================

function calculateEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return null;
  }

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
  }

  return Number.isFinite(ema) ? ema : null;
}

function calculateRSI(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) {
      gains += change;
    } else {
      losses += Math.abs(change);
    }
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    averageGain =
      ((averageGain * (period - 1)) + gain) / period;

    averageLoss =
      ((averageLoss * (period - 1)) + loss) / period;
  }

  // Flat market: RSI is neutral.
  if (averageGain === 0 && averageLoss === 0) {
    return 50;
  }

  if (averageLoss === 0) {
    return 100;
  }

  const rs = averageGain / averageLoss;

  return 100 - (100 / (1 + rs));
}

function calculateATR(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length <= period) {
    return null;
  }

  const trueRanges = [];

  for (let i = 1; i < bars.length; i++) {
    const current = bars[i];
    const previous = bars[i - 1];

    const range1 = current.high - current.low;
    const range2 = Math.abs(current.high - previous.close);
    const range3 = Math.abs(current.low - previous.close);

    trueRanges.push(
      Math.max(range1, range2, range3)
    );
  }

  if (trueRanges.length < period) {
    return null;
  }

  let atr = trueRanges
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < trueRanges.length; i++) {
    atr =
      ((atr * (period - 1)) + trueRanges[i]) / period;
  }

  return Number.isFinite(atr) ? atr : null;
}

function calculateVWAP(bars, period = 50) {
  if (!Array.isArray(bars) || bars.length === 0) {
    return null;
  }

  const selected = bars.slice(-period);

  let totalVolume = 0;
  let totalValue = 0;

  for (const bar of selected) {
    const typicalPrice =
      (bar.high + bar.low + bar.close) / 3;

    const volume =
      bar.volume > 0 ? bar.volume : bar.tickVolume;

    if (volume > 0) {
      totalValue += typicalPrice * volume;
      totalVolume += volume;
    }
  }

  if (totalVolume <= 0) {
    return null;
  }

  return totalValue / totalVolume;
}

// ============================================
// MARKET ANALYSIS
// ============================================

function analyzeFrame(bars) {
  if (!Array.isArray(bars) || bars.length < MIN_CANDLES) {
    return {
      status: "insufficient_data",
      candleCount: bars?.length || 0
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

  if (
    ema20 === null ||
    ema50 === null ||
    rsi === null ||
    atr === null
  ) {
    return {
      status: "indicator_error",
      candleCount: bars.length
    };
  }

  let trend = "SIDEWAYS";

  if (ema20 > ema50) {
    trend = "BULLISH";
  } else if (ema20 < ema50) {
    trend = "BEARISH";
  }

  let candleDirection = "NEUTRAL";

  if (latest.close > latest.open) {
    candleDirection = "BUY";
  } else if (latest.close < latest.open) {
    candleDirection = "SELL";
  }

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
  if (!quote) {
    return {
      valid: false,
      reason: "QUOTE_MISSING"
    };
  }

  if (
    !validNumber(quote.bid) ||
    !validNumber(quote.ask) ||
    quote.bid <= 0 ||
    quote.ask <= 0 ||
    quote.ask < quote.bid
  ) {
    return {
      valid: false,
      reason: "INVALID_BID_ASK"
    };
  }

  if (quote.stale === true) {
    return {
      valid: false,
      reason: "STALE_QUOTE"
    };
  }

  if (
    quote.marketState &&
    String(quote.marketState).toLowerCase() !== "open"
  ) {
    return {
      valid: false,
      reason: "MARKET_NOT_OPEN"
    };
  }

  if (!quote.timestamp) {
    return {
      valid: false,
      reason: "QUOTE_TIMESTAMP_MISSING"
    };
  }

  const ageSeconds =
    (Date.now() - quote.timestamp) / 1000;

  if (
    ageSeconds < -5 ||
    ageSeconds > MAX_QUOTE_AGE_SECONDS
  ) {
    return {
      valid: false,
      reason: "QUOTE_TOO_OLD",
      ageSeconds
    };
  }

  return {
    valid: true,
    ageSeconds
  };
}

function validateQuote(quote, atr) {
  const freshness = validateQuoteFreshness(quote);

  if (!freshness.valid) {
    return freshness;
  }

  if (!Number.isFinite(atr) || atr <= 0) {
    return {
      valid: false,
      reason: "INVALID_ATR"
    };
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

function getCandleQuality(analysis) {
  if (!analysis || analysis.status !== "success") {
    return {
      valid: false,
      reason: "ANALYSIS_NOT_READY"
    };
  }

  const range =
    analysis.latestHigh - analysis.latestLow;

  if (range <= 0) {
    return {
      valid: false,
      reason: "INVALID_CANDLE_RANGE"
    };
  }

  const body = Math.abs(
    analysis.latestClose - analysis.latestOpen
  );

  const bodyRatio = body / range;

  const closePosition =
    (analysis.latestClose - analysis.latestLow) / range;

  const direction = analysis.candleDirection;

  if (
    direction !== "BUY" &&
    direction !== "SELL"
  ) {
    return {
      valid: false,
      reason: "NEUTRAL_CANDLE"
    };
  }

  if (bodyRatio < MIN_BODY_RATIO) {
    return {
      valid: false,
      reason: "WEAK_CANDLE_BODY",
      bodyRatio
    };
  }

  if (
    direction === "BUY" &&
    closePosition < 0.75
  ) {
    return {
      valid: false,
      reason: "BUY_CLOSE_NOT_STRONG",
      closePosition
    };
  }

  if (
    direction === "SELL" &&
    closePosition > 0.25
  ) {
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
    const frame = analyses[timeframe];

    if (frame.trend === "BULLISH") {
      return "BUY";
    }

    if (frame.trend === "BEARISH") {
      return "SELL";
    }

    return "NEUTRAL";
  });

  if (
    directions.some((direction) => direction === "NEUTRAL")
  ) {
    return {
      valid: false,
      reason: "SIDEWAYS_TREND"
    };
  }

  if (!directions.every((direction) => direction === directions[0])) {
    return {
      valid: false,
      reason: "TIMEFRAME_MISMATCH"
    };
  }

  const direction = directions[0];

  if (
    analyses["3m"].candleDirection !== direction
  ) {
    return {
      valid: false,
      reason: "ENTRY_CANDLE_MISMATCH"
    };
  }

  return {
    valid: true,
    direction
  };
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

  if (analyses["15m"].trend ===
      (direction === "BUY" ? "BULLISH" : "BEARISH")) {
    score += 25;
    reasons.push("15M_TREND_ALIGNED");
  }

  if (analyses["5m"].trend ===
      (direction === "BUY" ? "BULLISH" : "BEARISH")) {
    score += 25;
    reasons.push("5M_TREND_ALIGNED");
  }

  if (analyses["3m"].trend ===
      (direction === "BUY" ? "BULLISH" : "BEARISH")) {
    score += 20;
    reasons.push("3M_TREND_ALIGNED");
  }

  const rsi = analyses["3m"].rsi;

  if (
    direction === "BUY" &&
    rsi >= BUY_RSI_MIN &&
    rsi <= BUY_RSI_MAX
  ) {
    score += 10;
    reasons.push("BUY_RSI_CONFIRMED");
  }

  if (
    direction === "SELL" &&
    rsi >= SELL_RSI_MIN &&
    rsi <= SELL_RSI_MAX
  ) {
    score += 10;
    reasons.push("SELL_RSI_CONFIRMED");
  }

  if (candleQuality.bodyRatio >= 0.60) {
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

function createTradePlan(
  symbol,
  direction,
  quote,
  atr,
  score
) {
  const entry =
    direction === "BUY"
      ? quote.ask
      : quote.bid;

  const riskDistance = atr * 1.5;

  if (
    !Number.isFinite(entry) ||
    !Number.isFinite(riskDistance) ||
    entry <= 0 ||
    riskDistance <= 0
  ) {
    throw new Error("Invalid trade plan values");
  }

  const stopLoss =
    direction === "BUY"
      ? entry - riskDistance
      : entry + riskDistance;

  const target1 =
    direction === "BUY"
      ? entry + riskDistance * 1.5
      : entry - riskDistance * 1.5;

  const target2 =
    direction === "BUY"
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

async function analyzePremiumMarket(symbol, quote) {
  try {
    const timeframes = ["15m", "5m", "3m"];

    const candleResults = await Promise.all(
      timeframes.map(async (timeframe) => {
        const rawBars = await getCandles(
          symbol,
          timeframe,
          ANALYSIS_CANDLE_LIMIT
        );

        const closedBars = prepareClosedCandles(
          rawBars,
          timeframe
        );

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

    const quoteCheck = validateQuote(
      quote,
      entryAnalysis.atr
    );

    if (!quoteCheck.valid) {
      return {
        status: "NO_TRADE",
        symbol,
        reason: quoteCheck.reason,
        quoteCheck,
        analysis: analyses
      };
    }

    const candleQuality = getCandleQuality(
      entryAnalysis
    );

    if (!candleQuality.valid) {
      return {
        status: "NO_TRADE",
        symbol,
        reason: candleQuality.reason,
        candleQuality,
        analysis: analyses
      };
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

async function getActiveSetup(env, symbol) {
  const key = `${ACTIVE_SETUP_PREFIX}${symbol}`;

  const value = await env.TRADING_STORAGE.get(key);

  return value ? JSON.parse(value) : null;
}

async function saveActiveSetup(env, setup) {
  const key = `${ACTIVE_SETUP_PREFIX}${setup.symbol}`;

  await env.TRADING_STORAGE.put(
    key,
    JSON.stringify(setup),
    {
      expirationTtl: ACTIVE_SETUP_TTL_SECONDS
    }
  );
}

async function deleteActiveSetup(env, symbol) {
  const key = `${ACTIVE_SETUP_PREFIX}${symbol}`;

  await env.TRADING_STORAGE.delete(key);
}

async function getPaperHistory(env) {
  const value = await env.TRADING_STORAGE.get(
    PAPER_HISTORY_KEY
  );

  if (!value) {
    return [];
  }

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
    {
      expirationTtl: HISTORY_TTL_SECONDS
    }
  );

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
    riskDistance: signal.plan.riskDistance,

    status: "ACTIVE",
    tp1Hit: false,

    createdAt: now,
    updatedAt: now,
    closedAt: null,

    result: null,
    exitPrice: null
  };
}

// ============================================
// PAPER SETUP CLOSE
// ============================================

async function closePaperSetup(
  env,
  setup,
  result,
  exitPrice,
  reason
) {
  const closed = {
    ...setup,
    status: "CLOSED",
    result,
    exitPrice,
    closeReason: reason,
    updatedAt: new Date().toISOString(),
    closedAt: new Date().toISOString()
  };

  await deleteActiveSetup(env, setup.symbol);

  await addPaperHistory(env, closed);

  return closed;
}

// ============================================
// TP1 RECORDING
// ============================================

async function recordTP1(env, setup, currentPrice) {
  const updated = {
    ...setup,
    tp1Hit: true,
    tp1HitAt: new Date().toISOString(),
    tp1Price: currentPrice,
    updatedAt: new Date().toISOString()
  };

  await saveActiveSetup(env, updated);

  return updated;
}

// ============================================
// PAPER SETUP MONITORING
// ============================================

async function checkPaperSetup(env, setup, quote) {
  if (!setup || setup.status !== "ACTIVE") {
    return {
      action: "NONE",
      setup
    };
  }

  const freshness = validateQuoteFreshness(quote);

  if (!freshness.valid) {
    return {
      action: "WAIT",
      reason: freshness.reason,
      setup
    };
  }

  const currentPrice =
    setup.direction === "BUY"
      ? quote.bid
      : quote.ask;

  const ageMinutes =
    (Date.now() - Date.parse(setup.createdAt)) / 60000;

  if (ageMinutes >= MAX_SETUP_AGE_MINUTES) {
    const closed = await closePaperSetup(
      env,
      setup,
      "EXPIRED",
      currentPrice,
      "MAX_SETUP_AGE"
    );

    return {
      action: "CLOSED",
      result: "EXPIRED",
      setup: closed
    };
  }

  // Stop-loss is checked before targets.
  if (
    setup.direction === "BUY" &&
    currentPrice <= setup.stopLoss
  ) {
    const closed = await closePaperSetup(
      env,
      setup,
      "LOSS",
      currentPrice,
      "STOP_LOSS"
    );

    return {
      action: "CLOSED",
      result: "LOSS",
      setup: closed
    };
  }

  if (
    setup.direction === "SELL" &&
    currentPrice >= setup.stopLoss
  ) {
    const closed = await closePaperSetup(
      env,
      setup,
      "LOSS",
      currentPrice,
      "STOP_LOSS"
    );

    return {
      action: "CLOSED",
      result: "LOSS",
      setup: closed
    };
  }

  // TP2 is checked before TP1.
  if (
    setup.direction === "BUY" &&
    currentPrice >= setup.target2
  ) {
    const closed = await closePaperSetup(
      env,
      setup,
      "WIN",
      currentPrice,
      "TARGET_2"
    );

    return {
      action: "CLOSED",
      result: "WIN",
      setup: closed
    };
  }

  if (
    setup.direction === "SELL" &&
    currentPrice <= setup.target2
  ) {
    const closed = await closePaperSetup(
      env,
      setup,
      "WIN",
      currentPrice,
      "TARGET_2"
    );

    return {
      action: "CLOSED",
      result: "WIN",
      setup: closed
    };
  }

  // TP1 is recorded only once.
  if (
    !setup.tp1Hit &&
    (
      (
        setup.direction === "BUY" &&
        currentPrice >= setup.target1
      ) ||
      (
        setup.direction === "SELL" &&
        currentPrice <= setup.target1
      )
    )
  ) {
    const updated = await recordTP1(
      env,
      setup,
      currentPrice
    );

    return {
      action: "TP1",
      setup: updated
    };
  }

  return {
    action: "WAIT",
    setup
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

  const activeCount = activeKeys.keys.length;

  const completed = history.filter(
    (item) => item.status === "CLOSED"
  );

  const wins = completed.filter(
    (item) => item.result === "WIN"
  ).length;

  const losses = completed.filter(
    (item) => item.result === "LOSS"
  ).length;

  const expired = completed.filter(
    (item) => item.result === "EXPIRED"
  ).length;

  const winRateBase = wins + losses;

  const winRate = winRateBase > 0
    ? Number((wins / winRateBase * 100).toFixed(2))
    : 0;

  return {
    mode: "PAPER_MONITORING_ONLY",
    activeSetups: activeCount,
    totalClosed: completed.length,
    wins,
    losses,
    expired,
    winRate,
    note: "Paper results are simulated monitoring outcomes, not guaranteed live trading results."
  };
}

// ============================================
// PART 3/3
// TELEGRAM + RETRY QUEUE + PREMIUM SCANNER
// API ROUTES + ADMIN AUTH + CRON
// ============================================

const TELEGRAM_QUEUE_PREFIX = "telegram:queue:";
const TELEGRAM_QUEUE_TTL_SECONDS = 60 * 60 * 24 * 7;

const TELEGRAM_MAX_ATTEMPTS = 5;
const TELEGRAM_BATCH_LIMIT = 100;

const SCAN_LOCK_KEY = "premium:scan:lock";
const SCAN_LOCK_TTL_SECONDS = 55;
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

  const url =
    `https://api.telegram.org/bot${token}/sendMessage`;

  const response = await fetchJsonTelegram(url, {
    chat_id: chatId,
    text: message,
    parse_mode: "HTML",
    disable_web_page_preview: true
  });

  if (!response.ok) {
    throw new Error(
      response.description || "Telegram send failed"
    );
  }

  return response;
}

async function fetchJsonTelegram(url, payload) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    10000
  );

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(
        data?.description ||
        `Telegram HTTP ${response.status}`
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

function formatPremiumAlert(setup) {
  const directionEmoji =
    setup.direction === "BUY" ? "🟢" : "🔴";

  return [
    "🚨 <b>PREMIUM A+ TRADING SIGNAL</b>",
    "",
    `${directionEmoji} <b>${setup.direction}</b> — ${setup.symbol}`,
    "⭐ Grade: <b>A+</b>",
    `📊 Score: <b>${setup.score}/100</b>`,
    "",
    `🎯 Entry: <code>${setup.entry}</code>`,
    `🛑 Stop Loss: <code>${setup.stopLoss}</code>`,
    `🥇 Target 1: <code>${setup.target1}</code>`,
    `🥈 Target 2: <code>${setup.target2}</code>`,
    "",
    `📐 Risk distance: ${setup.riskDistance}`,
    "⚖️ Risk/Reward: 1:1.5 and 1:2",
    "",
    "🧪 Mode: PAPER MONITORING ONLY",
    "⚠️ Signal is not a guarantee of profit.",
    `🕒 ${setup.createdAt}`
  ].join("\n");
}

function formatOutcomeAlert(setup, action) {
  if (action === "TP1") {
    return [
      "🎯 <b>TARGET 1 HIT</b>",
      "",
      `${setup.symbol} — ${setup.direction}`,
      `Entry: <code>${setup.entry}</code>`,
      `Target 1: <code>${setup.target1}</code>`,
      "Paper setup remains active for Target 2 or Stop Loss.",
      "🧪 Paper monitoring only."
    ].join("\n");
  }

  const emoji =
    setup.result === "WIN" ? "✅" :
    setup.result === "LOSS" ? "❌" : "⌛";

  return [
    `${emoji} <b>PAPER SETUP CLOSED</b>`,
    "",
    `${setup.symbol} — ${setup.direction}`,
    `Result: <b>${setup.result}</b>`,
    `Reason: ${setup.closeReason || "N/A"}`,
    `Entry: <code>${setup.entry}</code>`,
    `Exit: <code>${setup.exitPrice}</code>`,
    `Stop Loss: <code>${setup.stopLoss}</code>`,
    `Target 1: <code>${setup.target1}</code>`,
    `Target 2: <code>${setup.target2}</code>`,
    "",
    "🧪 Paper monitoring only."
  ].join("\n");
}

// ============================================
// TELEGRAM QUEUE
// ============================================

async function enqueueTelegram(env, message) {
  const id = crypto.randomUUID();

  const item = {
    id,
    message,
    attempts: 0,
    nextAttemptAt: Date.now(),
    createdAt: new Date().toISOString()
  };

  await env.TRADING_STORAGE.put(
    `${TELEGRAM_QUEUE_PREFIX}${id}`,
    JSON.stringify(item),
    {
      expirationTtl: TELEGRAM_QUEUE_TTL_SECONDS
    }
  );

  return item;
}

async function flushTelegramQueue(env) {
  let sent = 0;
  let failed = 0;
  let discarded = 0;
  let checked = 0;

  let cursor = undefined;
  let pages = 0;

  try {
    while (
      checked < TELEGRAM_BATCH_LIMIT &&
      pages < 5
    ) {
      const result = await env.TRADING_STORAGE.list({
        prefix: TELEGRAM_QUEUE_PREFIX,
        limit: 100,
        cursor
      });

      pages++;

      for (const key of result.keys) {
        if (checked >= TELEGRAM_BATCH_LIMIT) {
          break;
        }

        checked++;

        const raw = await env.TRADING_STORAGE.get(key.name);

        if (!raw) {
          continue;
        }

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

          // Exponential retry delay, capped at 30 minutes.
          const delayMs = Math.min(
            30 * 60 * 1000,
            30000 * Math.pow(2, item.attempts - 1)
          );

          item.nextAttemptAt = Date.now() + delayMs;

          await env.TRADING_STORAGE.put(
            key.name,
            JSON.stringify(item),
            {
              expirationTtl: TELEGRAM_QUEUE_TTL_SECONDS
            }
          );

          failed++;
        }
      }

      if (result.list_complete || !result.cursor) {
        break;
      }

      cursor = result.cursor;
    }

    return {
      status: "completed",
      checked,
      sent,
      failed,
      discarded
    };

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
  const key = duplicateSignalKey(symbol, candleTime);

  const value = await env.TRADING_STORAGE.get(key);

  return value !== null;
}

async function saveDuplicateSignal(env, symbol, candleTime) {
  const key = duplicateSignalKey(symbol, candleTime);

  await env.TRADING_STORAGE.put(
    key,
    new Date().toISOString(),
    {
      expirationTtl: DUPLICATE_TTL_SECONDS
    }
  );
}

// ============================================
// PROCESS ONE MARKET
// ============================================

async function processPremiumMarket(env, symbol, quote) {
  try {
    // Always monitor an existing setup first.
    const activeSetup = await getActiveSetup(env, symbol);

    if (activeSetup) {
      const outcome = await checkPaperSetup(
        env,
        activeSetup,
        quote
      );

      if (outcome.action === "TP1") {
        await enqueueTelegram(
          env,
          formatOutcomeAlert(outcome.setup, "TP1")
        );
      }

      if (outcome.action === "CLOSED") {
        await enqueueTelegram(
          env,
          formatOutcomeAlert(outcome.setup, "CLOSED")
        );
      }

      return {
        symbol,
        status: "ACTIVE_SETUP_MONITORED",
        action: outcome.action,
        reason: outcome.reason || null
      };
    }

    const signal = await analyzePremiumMarket(
      symbol,
      quote
    );

    if (signal.status !== "SIGNAL") {
      return {
        symbol,
        status: signal.status,
        reason: signal.reason || "NO_SIGNAL",
        score: signal.score || null
      };
    }

    const candleTime =
      signal.analysis["3m"].candleTime;

    if (!candleTime) {
      return {
        symbol,
        status: "NO_TRADE",
        reason: "ENTRY_CANDLE_TIME_MISSING"
      };
    }

    const duplicate = await hasDuplicateSignal(
      env,
      symbol,
      candleTime
    );

    if (duplicate) {
      return {
        symbol,
        status: "DUPLICATE_BLOCKED",
        candleTime
      };
    }

    const setup = createPaperSetup(signal);

    await saveActiveSetup(env, setup);

    await saveDuplicateSignal(
      env,
      symbol,
      candleTime
    );

    await enqueueTelegram(
      env,
      formatPremiumAlert(setup)
    );

    return {
      symbol,
      status: "NEW_A_PLUS_SETUP",
      direction: setup.direction,
      score: setup.score,
      setupId: setup.id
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

      const result = await processPremiumMarket(
        env,
        symbol,
        quote
      );

      results.push(result);
    }
  }

  const finalQueue = await flushTelegramQueue(env);

  const summary = {
    status: quoteError ? "partial_error" : "completed",
    mode: "PAPER_MONITORING_ONLY",
    trading: "DISABLED",
    startedAt,
    completedAt: new Date().toISOString(),
    marketsChecked: results.length,
    quoteError,
    results,
    telegram: {
      initial: initialQueue,
      final: finalQueue
    }
  };

  await env.TRADING_STORAGE.put(
    LAST_SCAN_KEY,
    JSON.stringify(summary),
    {
      expirationTtl: 60 * 60 * 24 * 7
    }
  );

  return summary;
}

// ============================================
// SCAN STATUS
// ============================================

async function getPremiumScanStatus(env) {
  const value = await env.TRADING_STORAGE.get(
    LAST_SCAN_KEY
  );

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

    if (!value) {
      continue;
    }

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

  if (!secret) {
    return false;
  }

  const authorization =
    request.headers.get("Authorization") || "";

  return authorization === `Bearer ${secret}`;
}

function unauthorizedResponse() {
  return json({
    status: "error",
    message: "Unauthorized"
  }, 401);
}

// ============================================
// SCAN LOCK
// ============================================

async function runLockedPremiumScan(env) {
  const lockId = crypto.randomUUID();

  try {
    const existing = await env.TRADING_STORAGE.get(
      SCAN_LOCK_KEY
    );

    if (existing) {
      return {
        status: "skipped",
        reason: "SCAN_ALREADY_RUNNING"
      };
    }

    await env.TRADING_STORAGE.put(
      SCAN_LOCK_KEY,
      lockId,
      {
        expirationTtl: SCAN_LOCK_TTL_SECONDS
      }
    );

    // KV locks are best-effort, not atomic.
    // A rare overlapping scan is still possible.
    return await runPremiumScan(env);

  } finally {
    const current = await env.TRADING_STORAGE.get(
      SCAN_LOCK_KEY
    );

    if (current === lockId) {
      await env.TRADING_STORAGE.delete(
        SCAN_LOCK_KEY
      );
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

  // ------------------------------------------
  // PUBLIC ROUTES
  // ------------------------------------------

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

    const timeframe =
      url.searchParams.get("timeframe") || "5m";

    const limit = Number(
      url.searchParams.get("limit") || ANALYSIS_CANDLE_LIMIT
    );

    try {
      const candles = await getCandles(
        symbol,
        timeframe,
        limit
      );

      const closed = prepareClosedCandles(
        candles,
        timeframe
      );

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
          ANALYSIS_CANDLE_LIMIT
        );

        const closed = prepareClosedCandles(
          candles,
          timeframe
        );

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

  // ------------------------------------------
  // PROTECTED ROUTES
  // ------------------------------------------

  const protectedRoutes = [
    "/scan",
    "/scan-status",
    "/active",
    "/paper-summary",
    "/history",
    "/test-telegram",
    "/telegram-queue"
  ];

  if (protectedRoutes.includes(path)) {
    if (!isAdminAuthorized(request, env)) {
      return unauthorizedResponse();
    }
  }

  if (path === "/scan" && method === "POST") {
    try {
      const result = await runLockedPremiumScan(env);

      return json(result);

    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 500);
    }
  }

  if (path === "/scan-status" && method === "GET") {
    return json(
      await getPremiumScanStatus(env)
    );
  }

  if (path === "/active" && method === "GET") {
    return json({
      status: "success",
      activeSetups: await getAllActiveSetups(env)
    });
  }

  if (path === "/paper-summary" && method === "GET") {
    return json(
      await getPaperSummary(env)
    );
  }

  if (path === "/history" && method === "GET") {
    return json({
      status: "success",
      history: await getPaperHistory(env)
    });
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

      if (!value) {
        continue;
      }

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
      return await handleRequest(request, env);

    } catch (error) {
      return json({
        status: "error",
        message: error.message
      }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runLockedPremiumScan(env).catch(async (error) => {
        const failure = {
          status: "error",
          message: error.message,
          time: new Date().toISOString()
        };

        await env.TRADING_STORAGE.put(
          LAST_SCAN_KEY,
          JSON.stringify(failure),
          {
            expirationTtl: 60 * 60 * 24 * 7
          }
        );
      })
    );
  }
};
