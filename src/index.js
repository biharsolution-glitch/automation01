
const BASE_URL = "https://biquote.io/api";

const MARKETS = ["BTCUSD", "XAUUSD", "USTEC", "US30"];

const TIMEFRAMES = ["1m", "2m", "3m", "5m", "10m", "15m"];

const NATIVE_INTERVALS = ["1m", "5m", "15m"];

const MAX_QUOTE_AGE_SECONDS = 15;
const MAX_SPREAD_TO_ATR = 0.15;

const HISTORY_TTL_SECONDS = 30 * 24 * 60 * 60;
const DUPLICATE_TTL_SECONDS = 24 * 60 * 60;
const ACTIVE_SETUP_TTL_SECONDS = 6 * 60 * 60;

const MIN_CANDLES = 100;

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function validNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function intervalMilliseconds(interval) {
  const match = /^(\d+)(m|h)$/.exec(interval);

  if (!match) return null;

  const amount = Number(match[1]);

  return match[2] === "m"
    ? amount * 60 * 1000
    : amount * 60 * 60 * 1000;
}

function parseTimestamp(value) {
  if (typeof value !== "string" || !value) return null;

  const parsed = Date.parse(value);

  return Number.isFinite(parsed) ? parsed : null;
}

async function getQuotes() {
  const url = new URL(`${BASE_URL}/latest`);

  for (const symbol of MARKETS) {
    url.searchParams.append("symbols", symbol);
  }

  const response = await fetch(url.toString(), {
    headers: { accept: "application/json" }
  });

  if (!response.ok) {
    throw new Error(`BiQuote quotes HTTP ${response.status}`);
  }

  return await response.json();
}

async function getQuote(symbol) {
  if (!MARKETS.includes(symbol)) {
    throw new Error("Unsupported market");
  }

  const response = await fetch(
    `${BASE_URL}/latest?symbols=${encodeURIComponent(symbol)}`,
    { headers: { accept: "application/json" } }
  );

  if (!response.ok) {
    throw new Error(`BiQuote quote HTTP ${response.status}`);
  }

  const data = await response.json();

  const quote = Array.isArray(data)
    ? data.find(item => item.symbol === symbol)
    : data.quote ||
      data.data?.quote ||
      data.data?.[0] ||
      data.quotes?.[0] ||
      data.results?.[0];

  if (!quote || quote.symbol !== symbol) {
    throw new Error(`Quote unavailable for ${symbol}`);
  }

  return quote;
}

async function getRawCandles(symbol, interval, limit = 200) {
  if (!MARKETS.includes(symbol)) {
    throw new Error("Unsupported market");
  }

  const allowed = ["1m", "5m", "15m"];

  if (!allowed.includes(interval)) {
    throw new Error("Unsupported native interval");
  }

  const url =
    `${BASE_URL}/${encodeURIComponent(symbol)}/ohlc` +
    `?interval=${encodeURIComponent(interval)}` +
    `&limit=${Math.min(Math.max(Number(limit) || 200, 100), 500)}`;

  const response = await fetch(url, {
    headers: { accept: "application/json" }
  });

  if (!response.ok) {
    throw new Error(`BiQuote candles HTTP ${response.status}`);
  }

  const data = await response.json();

  const candles = Array.isArray(data)
    ? data
    : data.candles || data.data || data.results || [];

  if (!Array.isArray(candles)) {
    throw new Error(`Invalid candle data for ${symbol}`);
  }

  return candles;
}

function normalizeCandle(candle) {
  const time =
    candle.openTime ||
    candle.time ||
    candle.timestamp ||
    candle.date;

  const openTime = parseTimestamp(time);

  const open = validNumber(candle.open);
  const high = validNumber(candle.high);
  const low = validNumber(candle.low);
  const close = validNumber(candle.close);

  if (
    openTime === null ||
    open === null ||
    high === null ||
    low === null ||
    close === null ||
    high < low
  ) {
    return null;
  }

  return {
    openTime,
    open,
    high,
    low,
    close,
    volume: validNumber(candle.volume) ?? 0
  };
}

async function getCandles(symbol, interval, limit = 200) {
  if (!TIMEFRAMES.includes(interval)) {
    throw new Error("Unsupported timeframe");
  }

  if (NATIVE_INTERVALS.includes(interval)) {
    const raw = await getRawCandles(symbol, interval, limit);

    return raw
      .map(normalizeCandle)
      .filter(Boolean)
      .sort((a, b) => b.openTime - a.openTime)
      .slice(0, limit);
  }

  const oneMinute = await getRawCandles(
    symbol,
    "1m",
    Math.min(limit * 10, 500)
  );

  const normalized = oneMinute
    .map(normalizeCandle)
    .filter(Boolean)
    .sort((a, b) => a.openTime - b.openTime);

  return aggregateCandles(normalized, interval, limit);
}

function aggregateCandles(candles, interval, limit = 200) {
  const duration = intervalMilliseconds(interval);

  if (!duration || !candles.length) return [];

  const groups = new Map();

  for (const candle of candles) {
    const bucket = Math.floor(candle.openTime / duration) * duration;

    if (!groups.has(bucket)) {
      groups.set(bucket, []);
    }

    groups.get(bucket).push(candle);
  }

  const now = Date.now();
  const result = [];

  for (const [bucket, bars] of groups.entries()) {
    bars.sort((a, b) => a.openTime - b.openTime);

    // Ignore incomplete candles.
    if (bucket + duration > now) continue;

    // Every one-minute candle must be present.
    const expectedCount = duration / 60000;

    if (bars.length !== expectedCount) continue;

    let complete = true;

    for (let i = 0; i < bars.length; i++) {
      if (bars[i].openTime !== bucket + i * 60000) {
        complete = false;
        break;
      }
    }

    if (!complete) continue;

    result.push({
      openTime: bucket,
      open: bars[0].open,
      high: Math.max(...bars.map(bar => bar.high)),
      low: Math.min(...bars.map(bar => bar.low)),
      close: bars[bars.length - 1].close,
      volume: bars.reduce((sum, bar) => sum + bar.volume, 0)
    });
  }

  return result
    .sort((a, b) => b.openTime - a.openTime)
    .slice(0, limit);
}

function calculateEMA(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = values[i] * multiplier + ema * (1 - multiplier);
  }

  return ema;
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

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

    averageGain =
      (averageGain * (period - 1) + gain) / period;

    averageLoss =
      (averageLoss * (period - 1) + loss) / period;
  }

  if (averageLoss === 0) return 100;

  const relativeStrength = averageGain / averageLoss;

  return 100 - 100 / (1 + relativeStrength);
}

function calculateATR(candles, period = 14) {
  if (candles.length <= period) return null;

  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const range = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close)
    );

    trueRanges.push(range);
  }

  if (trueRanges.length < period) return null;

  let atr =
    trueRanges.slice(0, period).reduce((sum, value) => sum + value, 0) /
    period;

  for (let i = period; i < trueRanges.length; i++) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
  }

  return atr;
}

function calculateVWAP(candles) {
  if (!candles.length) return null;

  let totalVolume = 0;
  let totalPriceVolume = 0;

  for (const candle of candles) {
    const typicalPrice =
      (candle.high + candle.low + candle.close) / 3;

    const volume = candle.volume > 0 ? candle.volume : 1;

    totalPriceVolume += typicalPrice * volume;
    totalVolume += volume;
  }

  if (totalVolume <= 0) return null;

  return totalPriceVolume / totalVolume;
}

function prepareClosedCandles(candles, interval) {
  const duration = intervalMilliseconds(interval);

  if (!duration) return [];

  const now = Date.now();

  return candles
    .filter(candle => candle.openTime + duration <= now)
    .sort((a, b) => a.openTime - b.openTime);
}

function analyzeFrame(candles, interval) {
  const closed = prepareClosedCandles(candles, interval);

  if (closed.length < MIN_CANDLES) {
    return {
      valid: false,
      reason: "INSUFFICIENT_CANDLES",
      count: closed.length
    };
  }

  const closes = closed.map(candle => candle.close);

  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const rsi = calculateRSI(closes, 14);
  const atr = calculateATR(closed, 14);
  const vwap = calculateVWAP(closed);

  const latest = closed[closed.length - 1];

  if (
    ema20 === null ||
    ema50 === null ||
    rsi === null ||
    atr === null ||
    vwap === null ||
    atr <= 0
  ) {
    return {
      valid: false,
      reason: "INDICATOR_CALCULATION_FAILED"
    };
  }

  let trend = "NEUTRAL";

  if (ema20 > ema50 && latest.close > vwap) {
    trend = "BUY";
  } else if (ema20 < ema50 && latest.close < vwap) {
    trend = "SELL";
  }

  let candleDirection = "NEUTRAL";

  if (latest.close > latest.open) {
    candleDirection = "BUY";
  } else if (latest.close < latest.open) {
    candleDirection = "SELL";
  }

  const candleRange = latest.high - latest.low;

  const candleBody =
    candleRange > 0
      ? Math.abs(latest.close - latest.open) / candleRange
      : 0;

  return {
    valid: true,
    interval,
    count: closed.length,
    candle: latest,
    ema20,
    ema50,
    rsi,
    atr,
    vwap,
    trend,
    candleDirection,
    candleBody
  };
}

function getTrendBias(frame) {
  if (!frame || !frame.valid) return "NEUTRAL";

  if (frame.trend === "BUY") return "BUY";
  if (frame.trend === "SELL") return "SELL";

  return "NEUTRAL";
}

function getAlignedDirection(frame15m, frame5m, frame3m) {
  const bias15m = getTrendBias(frame15m);
  const bias5m = getTrendBias(frame5m);
  const bias3m = getTrendBias(frame3m);

  if (
    bias15m === "BUY" &&
    bias5m === "BUY" &&
    bias3m === "BUY" &&
    frame3m.candleDirection === "BUY"
  ) {
    return "BUY";
  }

  if (
    bias15m === "SELL" &&
    bias5m === "SELL" &&
    bias3m === "SELL" &&
    frame3m.candleDirection === "SELL"
  ) {
    return "SELL";
  }

  return null;
}

function validateQuote(quote, atr) {
  if (!quote || typeof quote !== "object") {
    return { valid: false, reason: "QUOTE_MISSING" };
  }

  const bid = validNumber(quote.bid);
  const ask = validNumber(quote.ask);

  if (bid === null || ask === null || bid <= 0 || ask <= 0) {
    return { valid: false, reason: "INVALID_BID_ASK" };
  }

  if (ask < bid) {
    return { valid: false, reason: "INVALID_SPREAD" };
  }

  if (quote.stale === true) {
    return { valid: false, reason: "STALE_QUOTE" };
  }

  if (quote.marketState && quote.marketState.toLowerCase() !== "open") {
    return { valid: false, reason: "MARKET_CLOSED" };
  }

  const timestamp = parseTimestamp(quote.timestamp);

  if (timestamp === null) {
    return { valid: false, reason: "QUOTE_TIMESTAMP_MISSING" };
  }

  const ageFromTimestamp = (Date.now() - timestamp) / 1000;
  const reportedAge = validNumber(quote.quoteAgeSeconds);

  if (
    ageFromTimestamp < -5 ||
    ageFromTimestamp > MAX_QUOTE_AGE_SECONDS
  ) {
    return { valid: false, reason: "QUOTE_TOO_OLD" };
  }

  if (
    reportedAge === null ||
    reportedAge < 0 ||
    reportedAge > MAX_QUOTE_AGE_SECONDS
  ) {
    return { valid: false, reason: "QUOTE_AGE_INVALID" };
  }

  const spread = ask - bid;

  if (atr === null || atr <= 0) {
    return { valid: false, reason: "ATR_INVALID" };
  }

  if (spread / atr > MAX_SPREAD_TO_ATR) {
    return { valid: false, reason: "SPREAD_TOO_HIGH" };
  }

  return {
    valid: true,
    bid,
    ask,
    spread,
    ageSeconds: Math.max(ageFromTimestamp, reportedAge)
  };
}

function validateLatestCandle(frame, interval) {
  if (!frame || !frame.valid || !frame.candle) {
    return { valid: false, reason: "FRAME_INVALID" };
  }

  const duration = intervalMilliseconds(interval);
  const age = (Date.now() - frame.candle.openTime) / 1000;

  if (!duration || age < 0) {
    return { valid: false, reason: "CANDLE_TIME_INVALID" };
  }

  // Candle must be closed and reasonably recent.
  if (age > duration / 1000 * 2) {
    return { valid: false, reason: "CANDLE_TOO_OLD" };
  }

  return { valid: true, ageSeconds: age };
}

function calculatePremiumScore(
  frame15m,
  frame5m,
  frame3m,
  direction,
  quoteValidation
) {
  let score = 0;
  const reasons = [];

  if (frame15m.trend === direction) {
    score += 30;
    reasons.push("15M TREND ALIGNED");
  }

  if (frame5m.trend === direction) {
    score += 25;
    reasons.push("5M TREND ALIGNED");
  }

  if (
    frame3m.trend === direction &&
    frame3m.candleDirection === direction
  ) {
    score += 25;
    reasons.push("3M ENTRY CONFIRMED");
  }

  if (
    direction === "BUY" &&
    frame3m.rsi >= 50 &&
    frame3m.rsi <= 68
  ) {
    score += 10;
    reasons.push("RSI CONFIRMED");
  } else if (
    direction === "SELL" &&
    frame3m.rsi >= 32 &&
    frame3m.rsi <= 50
  ) {
    score += 10;
    reasons.push("RSI CONFIRMED");
  }

  if (frame3m.candleBody >= 0.60) {
    score += 5;
    reasons.push("STRONG CANDLE BODY");
  }

  if (
    quoteValidation.valid &&
    quoteValidation.spread / frame3m.atr <= 0.10
  ) {
    score += 5;
    reasons.push("LOW SPREAD");
  }

  const grade = score >= 85
    ? "A"
    : score >= 70
      ? "B"
      : "C";

  return {
    score,
    grade,
    reasons
  };
}

function createTradePlan(direction, quote, atr) {
  const bid = validNumber(quote.bid);
  const ask = validNumber(quote.ask);

  if (
    bid === null ||
    ask === null ||
    atr === null ||
    atr <= 0
  ) {
    return null;
  }

  const entry = direction === "BUY" ? ask : bid;

  const riskDistance = atr * 1.5;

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
    direction,
    entry,
    stopLoss,
    target1,
    target2,
    riskDistance,
    rewardRisk1: 1.5,
    rewardRisk2: 2,
    atr
  };
}

async function analyzePremiumMarket(symbol, quote) {
  if (!MARKETS.includes(symbol)) {
    return {
      valid: false,
      reason: "UNSUPPORTED_MARKET"
    };
  }

  try {
    const [
      candles15m,
      candles5m,
      candles3m
    ] = await Promise.all([
      getCandles(symbol, "15m", 200),
      getCandles(symbol, "5m", 200),
      getCandles(symbol, "3m", 200)
    ]);

    const frame15m = analyzeFrame(candles15m, "15m");
    const frame5m = analyzeFrame(candles5m, "5m");
    const frame3m = analyzeFrame(candles3m, "3m");

    if (!frame15m.valid || !frame5m.valid || !frame3m.valid) {
      return {
        valid: false,
        reason: "INSUFFICIENT_OR_INVALID_FRAMES",
        frames: {
          "15m": frame15m.reason || "OK",
          "5m": frame5m.reason || "OK",
          "3m": frame3m.reason || "OK"
        }
      };
    }

    const candleChecks = [
      validateLatestCandle(frame15m, "15m"),
      validateLatestCandle(frame5m, "5m"),
      validateLatestCandle(frame3m, "3m")
    ];

    if (candleChecks.some(check => !check.valid)) {
      return {
        valid: false,
        reason: "CANDLE_VALIDATION_FAILED",
        checks: candleChecks
      };
    }

    const direction = getAlignedDirection(
      frame15m,
      frame5m,
      frame3m
    );

    if (!direction) {
      return {
        valid: false,
        reason: "TIMEFRAME_NOT_ALIGNED"
      };
    }

    const quoteValidation = validateQuote(
      quote,
      frame3m.atr
    );

    if (!quoteValidation.valid) {
      return {
        valid: false,
        reason: quoteValidation.reason
      };
    }

    const score = calculatePremiumScore(
      frame15m,
      frame5m,
      frame3m,
      direction,
      quoteValidation
    );

    const plan = createTradePlan(
      direction,
      quote,
      frame3m.atr
    );

    if (!plan) {
      return {
        valid: false,
        reason: "TRADE_PLAN_FAILED"
      };
    }

    return {
      valid: true,
      symbol,
      direction,
      score: score.score,
      grade: score.grade,
      reasons: score.reasons,
      plan,
      quote: quoteValidation,
      indicators: {
        "15m": {
          ema20: frame15m.ema20,
          ema50: frame15m.ema50,
          rsi: frame15m.rsi,
          vwap: frame15m.vwap
        },
        "5m": {
          ema20: frame5m.ema20,
          ema50: frame5m.ema50,
          rsi: frame5m.rsi,
          vwap: frame5m.vwap
        },
        "3m": {
          ema20: frame3m.ema20,
          ema50: frame3m.ema50,
          rsi: frame3m.rsi,
          atr: frame3m.atr,
          vwap: frame3m.vwap
        }
      },
      entry3mCandleTime: frame3m.candle.openTime,
      analyzedAt: new Date().toISOString()
    };

  } catch (error) {
    return {
      valid: false,
      reason: "ANALYSIS_ERROR",
      message: error.message
    };
  }
}

const ACTIVE_SETUP_PREFIX = "premium:active:";
const PAPER_HISTORY_KEY = "premium:paper:history";

function requireKV(kv) {
  if (
    !kv ||
    typeof kv.get !== "function" ||
    typeof kv.put !== "function" ||
    typeof kv.delete !== "function"
  ) {
    throw new Error("TRADING_STORAGE KV binding is missing");
  }
}

async function readKV(kv, key, fallback = null) {
  requireKV(kv);

  const value = await kv.get(key);

  if (value === null || value === undefined) {
    return fallback;
  }

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

async function writeKV(kv, key, value, ttlSeconds = null) {
  requireKV(kv);

  const options = {};

  if (Number.isFinite(ttlSeconds) && ttlSeconds >= 60) {
    options.expirationTtl = Math.floor(ttlSeconds);
  }

  await kv.put(key, JSON.stringify(value), options);
}

async function deleteKV(kv, key) {
  requireKV(kv);
  await kv.delete(key);
}

function activeSetupKey(symbol) {
  return `${ACTIVE_SETUP_PREFIX}${symbol}`;
}

async function getActiveSetup(kv, symbol) {
  return await readKV(kv, activeSetupKey(symbol), null);
}

async function saveActiveSetup(kv, setup) {
  await writeKV(
    kv,
    activeSetupKey(setup.symbol),
    setup,
    ACTIVE_SETUP_TTL_SECONDS
  );
}

async function deleteActiveSetup(kv, symbol) {
  await deleteKV(kv, activeSetupKey(symbol));
}

async function getPaperHistory(kv) {
  const history = await readKV(kv, PAPER_HISTORY_KEY, []);
  return Array.isArray(history) ? history : [];
}

async function addPaperHistory(kv, event) {
  const history = await getPaperHistory(kv);

  history.unshift({
    ...event,
    recordedAt: new Date().toISOString()
  });

  // Keep the most recent 500 events.
  const trimmed = history.slice(0, 500);

  await writeKV(
    kv,
    PAPER_HISTORY_KEY,
    trimmed,
    HISTORY_TTL_SECONDS
  );

  return trimmed;
}

async function createPaperSetup(kv, signal) {
  requireKV(kv);

  if (!signal || !signal.valid || signal.grade !== "A") {
    throw new Error("Only valid A-grade signals can create paper setups");
  }

  const existing = await getActiveSetup(kv, signal.symbol);

  if (existing) {
    return {
      created: false,
      reason: "ACTIVE_SETUP_EXISTS",
      setup: existing
    };
  }

  const now = new Date().toISOString();

  const setup = {
    id: `${signal.symbol}-${signal.entry3mCandleTime}`,
    symbol: signal.symbol,
    direction: signal.direction,
    grade: signal.grade,
    score: signal.score,

    entry: signal.plan.entry,
    stopLoss: signal.plan.stopLoss,
    target1: signal.plan.target1,
    target2: signal.plan.target2,

    riskDistance: signal.plan.riskDistance,
    rewardRisk1: signal.plan.rewardRisk1,
    rewardRisk2: signal.plan.rewardRisk2,

    entry3mCandleTime: signal.entry3mCandleTime,

    status: "OPEN",
    tp1Hit: false,

    openedAt: now,
    expiresAt: Date.now() + ACTIVE_SETUP_TTL_SECONDS * 1000,

    exitPrice: null,
    closedAt: null,
    closeReason: null
  };

  await saveActiveSetup(kv, setup);

  await addPaperHistory(kv, {
    eventId: `${setup.id}-OPENED`,
    status: "OPENED",
    symbol: setup.symbol,
    direction: setup.direction,
    entry: setup.entry,
    stopLoss: setup.stopLoss,
    target1: setup.target1,
    target2: setup.target2,
    score: setup.score,
    grade: setup.grade
  });

  return {
    created: true,
    setup
  };
}

async function closePaperSetup(kv, setup, exitPrice, reason) {
  const closed = {
    ...setup,
    status: "CLOSED",
    exitPrice,
    closedAt: new Date().toISOString(),
    closeReason: reason
  };

  await addPaperHistory(kv, {
    eventId: `${setup.id}-CLOSED`,
    status: "CLOSED",
    symbol: setup.symbol,
    direction: setup.direction,
    entry: setup.entry,
    exitPrice,
    closeReason: reason,
    score: setup.score,
    grade: setup.grade,
    tp1Hit: setup.tp1Hit
  });

  await deleteActiveSetup(kv, setup.symbol);

  return {
    status: "CLOSED",
    setup: closed,
    reason
  };
}

async function checkPaperSetup(kv, setup, quote) {
  if (!setup || setup.status !== "OPEN") {
    return { status: "NO_ACTIVE_SETUP" };
  }

  const bid = validNumber(quote?.bid);
  const ask = validNumber(quote?.ask);

  if (
    bid === null ||
    ask === null ||
    bid <= 0 ||
    ask < bid ||
    quote?.stale === true
  ) {
    return {
      status: "QUOTE_INVALID",
      setup
    };
  }

  if (
    quote?.marketState &&
    String(quote.marketState).toLowerCase() !== "open"
  ) {
    return {
      status: "MARKET_CLOSED",
      setup
    };
  }

  // Use the executable side of the quote for paper exits.
  const exitPrice = setup.direction === "BUY" ? bid : ask;

  // Expired setups are closed at the current executable quote.
  if (Date.now() >= setup.expiresAt) {
    return await closePaperSetup(
      kv,
      setup,
      exitPrice,
      "EXPIRED_6H"
    );
  }

  const stopHit = setup.direction === "BUY"
    ? exitPrice <= setup.stopLoss
    : exitPrice >= setup.stopLoss;

  const target2Hit = setup.direction === "BUY"
    ? exitPrice >= setup.target2
    : exitPrice <= setup.target2;

  const target1Hit = setup.direction === "BUY"
    ? exitPrice >= setup.target1
    : exitPrice <= setup.target1;

  // Conservative handling if the current price crosses multiple levels.
  if (stopHit) {
    return await closePaperSetup(
      kv,
      setup,
      exitPrice,
      "STOP_LOSS"
    );
  }

  if (target2Hit) {
    return await closePaperSetup(
      kv,
      setup,
      exitPrice,
      "TARGET_2"
    );
  }

  if (target1Hit && !setup.tp1Hit) {
    const updated = {
      ...setup,
      tp1Hit: true,
      tp1HitAt: new Date().toISOString(),
      tp1ExitPrice: exitPrice
    };

    await saveActiveSetup(kv, updated);

    await addPaperHistory(kv, {
      eventId: `${setup.id}-TP1`,
      status: "TP1",
      symbol: setup.symbol,
      direction: setup.direction,
      entry: setup.entry,
      exitPrice,
      score: setup.score,
      grade: setup.grade
    });

    return {
      status: "TP1_HIT",
      setup: updated,
      exitPrice
    };
  }

  // Refresh the active setup's TTL while it is being monitored.
  await saveActiveSetup(kv, setup);

  return {
    status: "OPEN",
    setup
  };
}

async function monitorActiveSetup(kv, symbol, quote) {
  const setup = await getActiveSetup(kv, symbol);

  if (!setup) {
    return { status: "NO_ACTIVE_SETUP" };
  }

  return await checkPaperSetup(kv, setup, quote);
}

async function registerPremiumSignal(kv, signal) {
  return await createPaperSetup(kv, signal);
}

async function getActiveSetups(kv) {
  const results = [];

  for (const symbol of MARKETS) {
    const setup = await getActiveSetup(kv, symbol);

    if (setup) {
      results.push(setup);
    }
  }

  return results;
}

async function getPaperSummary(kv) {
  const history = await getPaperHistory(kv);
  const active = await getActiveSetups(kv);

  const opened = history.filter(
    item => item.status === "OPENED"
  ).length;

  const tp1 = history.filter(
    item => item.status === "TP1"
  ).length;

  const closed = history.filter(
    item => item.status === "CLOSED"
  );

  const stopLoss = closed.filter(
    item => item.closeReason === "STOP_LOSS"
  ).length;

  const target2 = closed.filter(
    item => item.closeReason === "TARGET_2"
  ).length;

  const expired = closed.filter(
    item => item.closeReason === "EXPIRED_6H"
  ).length;

  return {
    status: "success",
    mode: "PAPER_MONITORING_ONLY",
    activeSetups: active.length,
    totalOpened: opened,
    tp1Hits: tp1,
    totalClosed: closed.length,
    stopLossHits: stopLoss,
    target2Hits: target2,
    expiredSetups: expired,
    historyRecords: history.length
  };
}

function extractQuoteList(data) {
  if (Array.isArray(data)) return data;

  if (Array.isArray(data?.quotes)) return data.quotes;
  if (Array.isArray(data?.results)) return data.results;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.data?.quotes)) return data.data.quotes;

  if (data?.quote) return [data.quote];

  if (data && typeof data === "object") {
    const values = Object.values(data);

    if (values.every(item =>
      item &&
      typeof item === "object" &&
      "bid" in item &&
      "ask" in item
    )) {
      return values;
    }
  }

  return [];
}

async function sendTelegram(env, message) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    throw new Error("Telegram configuration missing");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json"
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        disable_web_page_preview: true
      })
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error(
      `Telegram send failed: ${result.description || response.status}`
    );
  }

  return result;
}

function formatPremiumAlert(signal, setup) {
  const plan = signal.plan;

  return [
    "🚨 PREMIUM TRADING SIGNAL",
    "",
    `🟢 ${signal.direction} | ${signal.symbol}`,
    `⭐ Grade: ${signal.grade}`,
    `📊 Confluence Score: ${signal.score}/100`,
    "",
    `Entry: ${plan.entry}`,
    `Stop Loss: ${plan.stopLoss}`,
    `Target 1: ${plan.target1}`,
    `Target 2: ${plan.target2}`,
    "",
    `Risk/Reward: 1:${plan.rewardRisk2}`,
    `3m Candle: ${new Date(signal.entry3mCandleTime).toISOString()}`,
    "",
    "Reasons:",
    ...signal.reasons.map(reason => `• ${reason}`),
    "",
    `Paper Setup ID: ${setup.id}`,
    "Mode: PAPER MONITORING ONLY",
    "No real order has been placed."
  ].join("\n");
}

function formatOutcomeAlert(result) {
  const setup = result.setup || {};
  const symbol = setup.symbol || "UNKNOWN";

  if (result.status === "TP1_HIT") {
    return [
      "🎯 PAPER TRADE UPDATE",
      "",
      `${symbol} ${setup.direction || ""}`,
      "✅ TARGET 1 HIT",
      `Exit Price: ${result.exitPrice ?? setup.tp1ExitPrice ?? "N/A"}`,
      "Monitoring continues for Target 2 or Stop Loss."
    ].join("\n");
  }

  if (result.status === "CLOSED") {
    return [
      "📌 PAPER TRADE CLOSED",
      "",
      `${symbol} ${setup.direction || ""}`,
      `Reason: ${result.reason || setup.closeReason || "CLOSED"}`,
      `Entry: ${setup.entry ?? "N/A"}`,
      `Exit: ${setup.exitPrice ?? "N/A"}`,
      `TP1 Hit: ${setup.tp1Hit ? "YES" : "NO"}`,
      "Mode: PAPER MONITORING ONLY"
    ].join("\n");
  }

  return null;
}

function duplicateSignalKey(signal) {
  if (!signal.entry3mCandleTime) {
    throw new Error("Entry candle timestamp missing");
  }

  return [
    "premium:duplicate",
    signal.symbol,
    signal.direction,
    signal.entry3mCandleTime
  ].join(":");
}

async function isDuplicatePremiumSignal(kv, signal) {
  const key = duplicateSignalKey(signal);
  const existing = await kv.get(key);

  return Boolean(existing);
}

async function markPremiumSignalSent(kv, signal) {
  const key = duplicateSignalKey(signal);

  await kv.put(
    key,
    new Date().toISOString(),
    { expirationTtl: DUPLICATE_TTL_SECONDS }
  );
}

async function processPremiumMarket(env, symbol, quote) {
  const kv = env.TRADING_STORAGE;

  requireKV(kv);

  const active = await getActiveSetup(kv, symbol);

  if (active) {
    const result = await monitorActiveSetup(kv, symbol, quote);

    if (
      result.status === "TP1_HIT" ||
      result.status === "CLOSED"
    ) {
      const message = formatOutcomeAlert(result);

      if (message) {
        await sendTelegram(env, message);
      }
    }

    return {
      symbol,
      action: result.status,
      activeSetup: result.setup || active
    };
  }

  const signal = await analyzePremiumMarket(symbol, quote);

  if (!signal.valid) {
    return {
      symbol,
      action: "NO_SIGNAL",
      reason: signal.reason
    };
  }

  if (signal.grade !== "A" || signal.score < 85) {
    return {
      symbol,
      action: "FILTERED",
      grade: signal.grade,
      score: signal.score
    };
  }

  if (await isDuplicatePremiumSignal(kv, signal)) {
    return {
      symbol,
      action: "DUPLICATE_BLOCKED",
      candleTime: signal.entry3mCandleTime
    };
  }

  const registration = await registerPremiumSignal(kv, signal);

  if (!registration.created) {
    return {
      symbol,
      action: registration.reason
    };
  }

  try {
    await sendTelegram(
      env,
      formatPremiumAlert(signal, registration.setup)
    );

    await markPremiumSignalSent(kv, signal);

    return {
      symbol,
      action: "PREMIUM_ALERT_SENT",
      score: signal.score,
      grade: signal.grade,
      setupId: registration.setup.id
    };
  } catch (error) {
    // Keep the setup active to prevent repeated alerts.
    return {
      symbol,
      action: "TELEGRAM_FAILED",
      setupId: registration.setup.id,
      error: error.message
    };
  }
}

async function runPremiumScan(env) {
  const kv = env.TRADING_STORAGE;

  requireKV(kv);

  const startedAt = new Date().toISOString();

  const rawQuotes = await getQuotes();
  const quotes = extractQuoteList(rawQuotes);

  const quoteMap = new Map(
    quotes.map(quote => [quote.symbol, quote])
  );

  const results = [];

  for (const symbol of MARKETS) {
    try {
      const quote = quoteMap.get(symbol);

      if (!quote) {
        results.push({
          symbol,
          action: "QUOTE_MISSING"
        });

        continue;
      }

      const result = await processPremiumMarket(
        env,
        symbol,
        quote
      );

      results.push(result);

    } catch (error) {
      results.push({
        symbol,
        action: "ERROR",
        error: error.message
      });
    }
  }

  const summary = {
    status: "completed",
    mode: "PAPER_MONITORING_ONLY",
    startedAt,
    completedAt: new Date().toISOString(),
    checked: MARKETS.length,
    results
  };

  await writeKV(
    kv,
    "premium:scan:last",
    summary,
    7 * 24 * 60 * 60
  );

  return summary;
}

async function getPremiumScanStatus(kv) {
  return await readKV(
    kv,
    "premium:scan:last",
    {
      status: "not_started",
      mode: "PAPER_MONITORING_ONLY"
    }
  );
}

const SCAN_LOCK_KEY = "premium:scan:lock";

function isAdminAuthorized(request, env) {
  const secret = env.ADMIN_SECRET;

  if (!secret) return false;

  const authorization = request.headers.get("authorization");

  return authorization === `Bearer ${secret}`;
}

async function runLockedPremiumScan(env) {
  const kv = env.TRADING_STORAGE;

  requireKV(kv);

  const existingLock = await kv.get(SCAN_LOCK_KEY);

  if (existingLock) {
    return {
      status: "skipped",
      reason: "SCAN_ALREADY_RUNNING"
    };
  }

  const lockId =
    `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  await kv.put(
    SCAN_LOCK_KEY,
    lockId,
    { expirationTtl: 90 }
  );

  try {
    return await runPremiumScan(env);
  } finally {
    const currentLock = await kv.get(SCAN_LOCK_KEY);

    if (currentLock === lockId) {
      await kv.delete(SCAN_LOCK_KEY);
    }
  }
}

async function handleWorkerRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  const kv = env.TRADING_STORAGE;

  if (path === "/" || path === "/health") {
    return json({
      status: "success",
      worker: "automation01",
      system: "Premium Trading Monitor",
      mode: "PAPER_MONITORING_ONLY",
      markets: MARKETS,
      timeframes: TIMEFRAMES,
      scheduler: "Cloudflare Cron",
      trading: "Disabled"
    });
  }

  if (path === "/quotes" && method === "GET") {
    const data = await getQuotes();

    return json({
      status: "success",
      quotes: extractQuoteList(data)
    });
  }

  if (path === "/quote" && method === "GET") {
    const symbol = url.searchParams.get("symbol");

    if (!symbol) {
      return json({
        status: "error",
        message: "symbol parameter required"
      }, 400);
    }

    const quote = await getQuote(symbol);

    return json({
      status: "success",
      quote
    });
  }

  if (path === "/candles" && method === "GET") {
    const symbol = url.searchParams.get("symbol");
    const interval = url.searchParams.get("interval") || "5m";

    if (!symbol || !MARKETS.includes(symbol)) {
      return json({
        status: "error",
        message: "Valid symbol parameter required"
      }, 400);
    }

    if (!TIMEFRAMES.includes(interval)) {
      return json({
        status: "error",
        message: "Unsupported interval"
      }, 400);
    }

    const candles = await getCandles(symbol, interval, 200);

    return json({
      status: "success",
      symbol,
      interval,
      count: candles.length,
      candles
    });
  }

  if (
    (path === "/analysis" || path === "/validate") &&
    method === "GET"
  ) {
    const symbol = url.searchParams.get("symbol");

    if (!symbol || !MARKETS.includes(symbol)) {
      return json({
        status: "error",
        message: "Valid symbol parameter required"
      }, 400);
    }

    const quote = await getQuote(symbol);
    const analysis = await analyzePremiumMarket(symbol, quote);

    return json({
      status: "success",
      symbol,
      analysis
    });
  }

  // Private endpoints require ADMIN_SECRET.
  const privatePaths = [
    "/scan",
    "/scan-status",
    "/active",
    "/paper-summary",
    "/history",
    "/test-telegram"
  ];

  if (privatePaths.includes(path)) {
    if (!isAdminAuthorized(request, env)) {
      return json({
        status: "error",
        message: "Unauthorized"
      }, 401);
    }
  }

  if (path === "/scan" && method === "POST") {
    const result = await runLockedPremiumScan(env);

    return json(result);
  }

  if (path === "/scan-status" && method === "GET") {
    return json(await getPremiumScanStatus(kv));
  }

  if (path === "/active" && method === "GET") {
    return json({
      status: "success",
      activeSetups: await getActiveSetups(kv)
    });
  }

  if (path === "/paper-summary" && method === "GET") {
    return json(await getPaperSummary(kv));
  }

  if (path === "/history" && method === "GET") {
    return json({
      status: "success",
      history: await getPaperHistory(kv)
    });
  }

  if (path === "/test-telegram" && method === "POST") {
    await sendTelegram(
      env,
      "✅ Trading Automation connected successfully! Telegram alerts are working."
    );

    return json({
      status: "success",
      message: "Telegram test sent"
    });
  }

  return json({
    status: "error",
    message: "Endpoint not found"
  }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handleWorkerRequest(request, env);
    } catch (error) {
      return json({
        status: "error",
        message: error.message || "Internal server error"
      }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runLockedPremiumScan(env)
        .then(async result => {
          await writeKV(
            env.TRADING_STORAGE,
            "premium:cron:last",
            {
              status: "completed",
              scheduledTime: new Date(
                controller.scheduledTime
              ).toISOString(),
              result
            },
            7 * 24 * 60 * 60
          );
        })
        .catch(async error => {
          await writeKV(
            env.TRADING_STORAGE,
            "premium:cron:last",
            {
              status: "error",
              message: error.message,
              time: new Date().toISOString()
            },
            7 * 24 * 60 * 60
          );
        })
    );
  }
};
