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
const MAX_PROVIDER_CANDLES = 500;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });

function validNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function intervalMilliseconds(interval) {
  const match = /^(\d+)(m|h)$/.exec(interval || "");
  if (!match) return null;

  const amount = Number(match[1]);
  return amount * (match[2] === "m" ? 60000 : 3600000);
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }

  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

async function fetchJson(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: "application/json" }
    });

    if (!response.ok) {
      throw new Error(`Provider HTTP ${response.status}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function getQuotes() {
  const url = new URL(`${BASE_URL}/latest`);

  for (const symbol of MARKETS) {
    url.searchParams.append("symbols", symbol);
  }

  return await fetchJson(url.toString());
}

async function getQuote(symbol) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  const url = new URL(`${BASE_URL}/latest`);
  url.searchParams.set("symbols", symbol);

  const data = await fetchJson(url.toString());

  const candidates = [
    data?.[symbol],
    data?.data?.[symbol],
    data?.quote,
    data?.data?.quote,
    data?.data?.[0],
    data?.quotes?.[0],
    data?.results?.[0],
    ...(Array.isArray(data?.quotes) ? data.quotes : []),
    ...(Array.isArray(data?.results) ? data.results : []),
    ...(Array.isArray(data?.data) ? data.data : [])
  ].filter(Boolean);

  const quote = candidates.find(
    item => item.symbol === symbol
  );

  if (!quote) {
    throw new Error(`Quote not found: ${symbol}`);
  }

  return quote;
}

function extractRawBars(data) {
  if (Array.isArray(data)) return data;

  const candidates = [
    data?.bars,
    data?.candles,
    data?.data?.bars,
    data?.data?.candles,
    data?.data,
    data?.results
  ];

  return candidates.find(Array.isArray) || [];
}

function normalizeCandle(item) {
  if (!item || typeof item !== "object") return null;

  if (item.isOpen === true) return null;

  const timestamp = parseTimestamp(
    item.openTime ?? item.time ?? item.timestamp ?? item.date
  );

  const open = validNumber(item.open);
  const high = validNumber(item.high);
  const low = validNumber(item.low);
  const close = validNumber(item.close);

  if (
    timestamp === null ||
    open === null ||
    high === null ||
    low === null ||
    close === null ||
    high < low ||
    high < Math.max(open, close) ||
    low > Math.min(open, close)
  ) {
    return null;
  }

  return {
    openTime: new Date(timestamp).toISOString(),
    timestamp,
    open,
    high,
    low,
    close,
    volume: validNumber(item.volume) ?? 0,
    tickVolume: validNumber(item.tickVolume) ?? 0,
    isOpen: false
  };
}

async function getRawCandles(symbol, interval, limit = 200) {
  if (!MARKETS.includes(symbol)) {
    throw new Error(`Unsupported symbol: ${symbol}`);
  }

  const safeLimit = Math.max(
    100,
    Math.min(Number(limit) || 200, MAX_PROVIDER_CANDLES)
  );

  const url = new URL(`${BASE_URL}/${symbol}/ohlc`);
  url.searchParams.set("interval", interval);
  url.searchParams.set("limit", String(safeLimit));

  const data = await fetchJson(url.toString());
  const bars = extractRawBars(data);

  const candles = bars
    .map(normalizeCandle)
    .filter(Boolean)
    .sort((a, b) => a.timestamp - b.timestamp);

  const unique = [];
  let previousTimestamp = null;

  for (const candle of candles) {
    if (candle.timestamp === previousTimestamp) continue;

    unique.push(candle);
    previousTimestamp = candle.timestamp;
  }

  return unique.slice(-safeLimit);
}

function aggregateCandles(candles, targetInterval) {
  const intervalMs = intervalMilliseconds(targetInterval);

  if (!intervalMs || intervalMs % 60000 !== 0) {
    throw new Error(`Invalid aggregation interval: ${targetInterval}`);
  }

  const requiredBars = intervalMs / 60000;
  const groups = new Map();

  for (const candle of candles) {
    const bucket = Math.floor(candle.timestamp / intervalMs) * intervalMs;

    if (!groups.has(bucket)) {
      groups.set(bucket, []);
    }

    groups.get(bucket).push(candle);
  }

  const aggregated = [];

  for (const [bucket, group] of groups.entries()) {
    group.sort((a, b) => a.timestamp - b.timestamp);

    if (group.length !== requiredBars) continue;

    let complete = true;

    for (let i = 0; i < group.length; i++) {
      if (group[i].timestamp !== bucket + i * 60000) {
        complete = false;
        break;
      }
    }

    if (!complete) continue;
    if (bucket + intervalMs > Date.now()) continue;

    const first = group[0];
    const last = group[group.length - 1];

    aggregated.push({
      openTime: new Date(bucket).toISOString(),
      timestamp: bucket,
      open: first.open,
      high: Math.max(...group.map(c => c.high)),
      low: Math.min(...group.map(c => c.low)),
      close: last.close,
      volume: group.reduce((sum, c) => sum + c.volume, 0),
      tickVolume: group.reduce((sum, c) => sum + c.tickVolume, 0),
      isOpen: false
    });
  }

  return aggregated.sort((a, b) => a.timestamp - b.timestamp);
}

async function getCandles(symbol, interval, limit = 200) {
  if (!TIMEFRAMES.includes(interval)) {
    throw new Error(`Unsupported timeframe: ${interval}`);
  }

  const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 500));

  if (NATIVE_INTERVALS.includes(interval)) {
    return await getRawCandles(symbol, interval, safeLimit);
  }

  const minutes = intervalMilliseconds(interval) / 60000;
  const requiredOneMinuteBars = Math.min(
    MAX_PROVIDER_CANDLES,
    Math.max(100, safeLimit * minutes)
  );

  const oneMinuteCandles = await getRawCandles(
    symbol,
    "1m",
    requiredOneMinuteBars
  );

  return aggregateCandles(oneMinuteCandles, interval).slice(-safeLimit);
}

function prepareClosedCandles(candles, interval) {
  const duration = intervalMilliseconds(interval);

  if (!duration || !Array.isArray(candles)) return [];

  const now = Date.now();

  return candles
    .filter(candle => {
      return (
        candle &&
        Number.isFinite(candle.timestamp) &&
        candle.timestamp + duration <= now &&
        candle.isOpen !== true
      );
    })
    .sort((a, b) => a.timestamp - b.timestamp);
}

function calculateEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;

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

  if (averageLoss === 0) return 100;

  const relativeStrength = averageGain / averageLoss;

  return 100 - (100 / (1 + relativeStrength));
}

function calculateATR(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length <= period) return null;

  const trueRanges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    trueRanges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  if (trueRanges.length < period) return null;

  let atr = trueRanges
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < trueRanges.length; i++) {
    atr = ((atr * (period - 1)) + trueRanges[i]) / period;
  }

  return atr;
}

function calculateVWAP(candles) {
  if (!Array.isArray(candles) || candles.length === 0) return null;

  let totalPriceVolume = 0;
  let totalVolume = 0;
  let usedTickVolume = false;

  for (const candle of candles) {
    const typicalPrice =
      (candle.high + candle.low + candle.close) / 3;

    let volume = validNumber(candle.volume) || 0;

    if (volume <= 0) {
      volume = validNumber(candle.tickVolume) || 0;
      if (volume > 0) usedTickVolume = true;
    }

    if (volume <= 0) volume = 1;

    totalPriceVolume += typicalPrice * volume;
    totalVolume += volume;
  }

  if (totalVolume <= 0) return null;

  return {
    value: totalPriceVolume / totalVolume,
    method: usedTickVolume ? "tick-volume-weighted" : "volume-weighted"
  };
}

function analyzeFrame(rawCandles, interval) {
  const candles = prepareClosedCandles(rawCandles, interval);

  if (candles.length < MIN_CANDLES) {
    return {
      status: "INSUFFICIENT_DATA",
      interval,
      candleCount: candles.length,
      requiredCandles: MIN_CANDLES
    };
  }

  const closes = candles.map(c => c.close);

  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const rsi14 = calculateRSI(closes, 14);
  const atr14 = calculateATR(candles, 14);
  const vwapResult = calculateVWAP(candles);

  const candle = candles[candles.length - 1];

  if (
    ema20 === null ||
    ema50 === null ||
    rsi14 === null ||
    atr14 === null ||
    !vwapResult
  ) {
    return {
      status: "INDICATOR_ERROR",
      interval,
      candleCount: candles.length
    };
  }

  let trend = "NEUTRAL";

  if (ema20 > ema50 && candle.close > vwapResult.value) {
    trend = "BUY";
  } else if (ema20 < ema50 && candle.close < vwapResult.value) {
    trend = "SELL";
  }

  return {
    status: "success",
    interval,
    candleCount: candles.length,
    candle,
    ema20,
    ema50,
    rsi14,
    atr14,
    vwap: vwapResult.value,
    vwapMethod: vwapResult.method,
    trend,
    candleDirection:
      candle.close > candle.open
        ? "BUY"
        : candle.close < candle.open
          ? "SELL"
          : "NEUTRAL"
  };
}

function validateQuoteFreshness(quote) {
  if (!quote) {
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

  if (
    quote.marketState &&
    String(quote.marketState).toLowerCase() !== "open"
  ) {
    return { valid: false, reason: "MARKET_CLOSED" };
  }

  const timestamp = parseTimestamp(
    quote.timestamp || quote.lastQuoteAt
  );

  if (timestamp === null) {
    return { valid: false, reason: "QUOTE_TIMESTAMP_MISSING" };
  }

  const actualAgeSeconds = (Date.now() - timestamp) / 1000;
  const reportedAge = validNumber(quote.quoteAgeSeconds);

  if (
    actualAgeSeconds < -5 ||
    actualAgeSeconds > MAX_QUOTE_AGE_SECONDS
  ) {
    return { valid: false, reason: "QUOTE_TOO_OLD" };
  }

  if (
    reportedAge !== null &&
    (reportedAge < 0 || reportedAge > MAX_QUOTE_AGE_SECONDS)
  ) {
    return { valid: false, reason: "REPORTED_QUOTE_TOO_OLD" };
  }

  return {
    valid: true,
    bid,
    ask,
    spread: ask - bid,
    ageSeconds: Math.max(0, actualAgeSeconds)
  };
}

function validateQuote(quote, atr) {
  const freshness = validateQuoteFreshness(quote);

  if (!freshness.valid) return freshness;

  if (!Number.isFinite(atr) || atr <= 0) {
    return { valid: false, reason: "INVALID_ATR" };
  }

  const spreadToAtr = freshness.spread / atr;

  if (spreadToAtr > MAX_SPREAD_TO_ATR) {
    return {
      valid: false,
      reason: "SPREAD_TOO_HIGH",
      spreadToAtr
    };
  }

  return {
    ...freshness,
    spreadToAtr
  };
}

function validateLatestCandle(frame, interval) {
  if (!frame || frame.status !== "success" || !frame.candle) {
    return { valid: false, reason: "FRAME_NOT_READY" };
  }

  const duration = intervalMilliseconds(interval);
  const candleTime = frame.candle.timestamp;

  if (!duration || !Number.isFinite(candleTime)) {
    return { valid: false, reason: "INVALID_CANDLE_TIME" };
  }

  const candleCloseTime = candleTime + duration;
  const ageSeconds = (Date.now() - candleCloseTime) / 1000;

  if (ageSeconds < -2 || ageSeconds > (duration / 1000) * 2) {
    return {
      valid: false,
      reason: "CANDLE_TOO_OLD",
      ageSeconds
    };
  }

  return { valid: true, ageSeconds };
}

function getAlignedDirection(frame15m, frame5m, frame3m) {
  if (
    !frame15m ||
    !frame5m ||
    !frame3m ||
    frame15m.status !== "success" ||
    frame5m.status !== "success" ||
    frame3m.status !== "success"
  ) {
    return {
      valid: false,
      reason: "TIMEFRAME_DATA_INCOMPLETE"
    };
  }

  const directions = [
    frame15m.trend,
    frame5m.trend,
    frame3m.trend
  ];

  if (
    directions.some(direction => direction !== "BUY" && direction !== "SELL")
  ) {
    return {
      valid: false,
      reason: "NO_CLEAR_TREND"
    };
  }

  if (!directions.every(direction => direction === directions[0])) {
    return {
      valid: false,
      reason: "TIMEFRAME_MISMATCH"
    };
  }

  if (frame3m.candleDirection !== directions[0]) {
    return {
      valid: false,
      reason: "ENTRY_CANDLE_MISMATCH"
    };
  }

  return {
    valid: true,
    direction: directions[0]
  };
}

function calculatePremiumScore(
  frame15m,
  frame5m,
  frame3m,
  direction,
  spreadToAtr
) {
  let score = 0;
  const reasons = [];

  if (frame15m.trend === direction) {
    score += 30;
    reasons.push("15M trend aligned");
  }

  if (frame5m.trend === direction) {
    score += 25;
    reasons.push("5M setup aligned");
  }

  if (
    frame3m.trend === direction &&
    frame3m.candleDirection === direction
  ) {
    score += 25;
    reasons.push("3M entry confirmation");
  }

  const rsi = frame3m.rsi14;

  if (
    direction === "BUY" &&
    rsi >= 50 &&
    rsi <= 68
  ) {
    score += 10;
    reasons.push("RSI bullish range");
  } else if (
    direction === "SELL" &&
    rsi >= 32 &&
    rsi <= 50
  ) {
    score += 10;
    reasons.push("RSI bearish range");
  }

  const candle = frame3m.candle;
  const candleRange = candle.high - candle.low;
  const candleBody = Math.abs(candle.close - candle.open);

  const bodyRatio = candleRange > 0
    ? candleBody / candleRange
    : 0;

  if (bodyRatio >= 0.55) {
    score += 5;
    reasons.push("Strong entry candle body");
  }

  if (spreadToAtr <= 0.10) {
    score += 5;
    reasons.push("Low spread relative to ATR");
  }

  const grade =
    score >= 85 ? "A" :
    score >= 70 ? "B" :
    "C";

  return {
    score,
    grade,
    reasons,
    bodyRatio
  };
}

function createTradePlan(direction, quote, atr) {
  if (
    !Number.isFinite(atr) ||
    atr <= 0
  ) {
    throw new Error("Cannot create trade plan with invalid ATR");
  }

  const entry = direction === "BUY"
    ? quote.ask
    : quote.bid;

  const riskDistance = atr * 1.5;

  const stopLoss = direction === "BUY"
    ? entry - riskDistance
    : entry + riskDistance;

  const takeProfit1 = direction === "BUY"
    ? entry + riskDistance * 1.5
    : entry - riskDistance * 1.5;

  const takeProfit2 = direction === "BUY"
    ? entry + riskDistance * 2
    : entry - riskDistance * 2;

  return {
    entry,
    stopLoss,
    takeProfit1,
    takeProfit2,
    atr,
    riskDistance,
    rewardRisk1: 1.5,
    rewardRisk2: 2
  };
}

async function analyzePremiumMarket(symbol, quote) {
  const [candles15m, candles5m, candles3m] = await Promise.all([
    getCandles(symbol, "15m", 200),
    getCandles(symbol, "5m", 200),
    getCandles(symbol, "3m", 200)
  ]);

  const frame15m = analyzeFrame(candles15m, "15m");
  const frame5m = analyzeFrame(candles5m, "5m");
  const frame3m = analyzeFrame(candles3m, "3m");

  for (const frame of [frame15m, frame5m, frame3m]) {
    if (frame.status !== "success") {
      return {
        status: "NO_TRADE",
        symbol,
        reason: frame.status,
        details: {
          interval: frame.interval,
          candleCount: frame.candleCount,
          requiredCandles: frame.requiredCandles
        }
      };
    }
  }

  const candleChecks = [
    validateLatestCandle(frame15m, "15m"),
    validateLatestCandle(frame5m, "5m"),
    validateLatestCandle(frame3m, "3m")
  ];

  const failedCandleCheck = candleChecks.find(check => !check.valid);

  if (failedCandleCheck) {
    return {
      status: "NO_TRADE",
      symbol,
      reason: failedCandleCheck.reason
    };
  }

  const alignment = getAlignedDirection(
    frame15m,
    frame5m,
    frame3m
  );

  if (!alignment.valid) {
    return {
      status: "NO_TRADE",
      symbol,
      reason: alignment.reason
    };
  }

  const direction = alignment.direction;

  const quoteCheck = validateQuote(quote, frame3m.atr14);

  if (!quoteCheck.valid) {
    return {
      status: "NO_TRADE",
      symbol,
      reason: quoteCheck.reason
    };
  }

  const scoring = calculatePremiumScore(
    frame15m,
    frame5m,
    frame3m,
    direction,
    quoteCheck.spreadToAtr
  );

  const tradePlan = createTradePlan(
    direction,
    quoteCheck,
    frame3m.atr14
  );

  return {
    status: "ANALYZED",
    symbol,
    direction,
    score: scoring.score,
    grade: scoring.grade,
    reasons: scoring.reasons,
    entry3mCandleTime: frame3m.candle.openTime,
    indicators: {
      ema20: frame3m.ema20,
      ema50: frame3m.ema50,
      rsi14: frame3m.rsi14,
      atr14: frame3m.atr14,
      vwap: frame3m.vwap,
      vwapMethod: frame3m.vwapMethod,
      spreadToAtr: quoteCheck.spreadToAtr
    },
    tradePlan
  };
}

const ACTIVE_SETUP_PREFIX = "premium:active:";
const PAPER_HISTORY_KEY = "premium:paper:history";

async function getActiveSetup(kv, symbol) {
  const raw = await kv.get(`${ACTIVE_SETUP_PREFIX}${symbol}`);

  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveActiveSetup(kv, setup) {
  await kv.put(
    `${ACTIVE_SETUP_PREFIX}${setup.symbol}`,
    JSON.stringify(setup),
    { expirationTtl: ACTIVE_SETUP_TTL_SECONDS }
  );
}

async function deleteActiveSetup(kv, symbol) {
  await kv.delete(`${ACTIVE_SETUP_PREFIX}${symbol}`);
}

async function getPaperHistory(kv) {
  const raw = await kv.get(PAPER_HISTORY_KEY);

  if (!raw) return [];

  try {
    const history = JSON.parse(raw);
    return Array.isArray(history) ? history : [];
  } catch {
    return [];
  }
}

async function addPaperHistory(kv, event) {
  const history = await getPaperHistory(kv);

  history.push({
    ...event,
    recordedAt: new Date().toISOString()
  });

  await kv.put(
    PAPER_HISTORY_KEY,
    JSON.stringify(history.slice(-500)),
    { expirationTtl: HISTORY_TTL_SECONDS }
  );
}

async function createPaperSetup(kv, analysis) {
  const now = Date.now();
  const plan = analysis.tradePlan;

  const setup = {
    id: `${analysis.symbol}-${now}`,
    symbol: analysis.symbol,
    direction: analysis.direction,
    score: analysis.score,
    grade: analysis.grade,

    entry: plan.entry,
    stopLoss: plan.stopLoss,
    takeProfit1: plan.takeProfit1,
    takeProfit2: plan.takeProfit2,

    atr: plan.atr,
    riskDistance: plan.riskDistance,

    entry3mCandleTime: analysis.entry3mCandleTime,

    status: "OPEN",
    tp1Hit: false,

    openedAt: new Date(now).toISOString(),
    expiresAt: now + ACTIVE_SETUP_TTL_SECONDS * 1000
  };

  await saveActiveSetup(kv, setup);

  await addPaperHistory(kv, {
    event: "OPENED",
    ...setup
  });

  return setup;
}

async function closePaperSetup(kv, setup, reason, exitPrice) {
  const closedAt = Date.now();

  const validExitPrice =
    typeof exitPrice === "number" &&
    Number.isFinite(exitPrice)
      ? exitPrice
      : null;

  const updated = {
    ...setup,
    status: "CLOSED",
    closeReason: reason,
    exitPrice: validExitPrice,
    closedAt: new Date(closedAt).toISOString()
  };

  if (validExitPrice !== null) {
    const pnlDistance = setup.direction === "BUY"
      ? validExitPrice - setup.entry
      : setup.entry - validExitPrice;

    updated.resultDistance = pnlDistance;
    updated.resultR = setup.riskDistance > 0
      ? pnlDistance / setup.riskDistance
      : null;
  } else {
    updated.resultDistance = null;
    updated.resultR = null;
  }

  await addPaperHistory(kv, {
    event: "CLOSED",
    ...updated
  });

  await deleteActiveSetup(kv, setup.symbol);

  return updated;
}

async function recordTP1(kv, setup) {
  const updated = {
    ...setup,
    tp1Hit: true,
    tp1HitAt: new Date().toISOString()
  };

  await saveActiveSetup(kv, updated);

  await addPaperHistory(kv, {
    event: "TP1",
    id: setup.id,
    symbol: setup.symbol,
    direction: setup.direction,
    entry: setup.entry,
    takeProfit1: setup.takeProfit1
  });

  return updated;
}

async function checkPaperSetup(kv, setup, quote) {
  if (!setup || setup.status !== "OPEN") {
    return {
      status: "NO_ACTIVE_SETUP"
    };
  }

  // Expiry is checked before quote freshness.
  if (Date.now() >= setup.expiresAt) {
    const freshness = validateQuoteFreshness(quote);

    const expiryPrice = freshness.valid
      ? (setup.direction === "BUY"
          ? freshness.bid
          : freshness.ask)
      : null;

    const closed = await closePaperSetup(
      kv,
      setup,
      "EXPIRED",
      expiryPrice
    );

    return {
      status: "CLOSED",
      reason: "EXPIRED",
      exitPriceAvailable: expiryPrice !== null,
      setup: closed
    };
  }

  const freshness = validateQuoteFreshness(quote);

  if (!freshness.valid) {
    return {
      status: "MONITORING_PAUSED",
      reason: freshness.reason,
      symbol: setup.symbol
    };
  }

  const currentPrice = setup.direction === "BUY"
    ? freshness.bid
    : freshness.ask;

  const stopHit = setup.direction === "BUY"
    ? currentPrice <= setup.stopLoss
    : currentPrice >= setup.stopLoss;

  const tp1HitNow = setup.direction === "BUY"
    ? currentPrice >= setup.takeProfit1
    : currentPrice <= setup.takeProfit1;

  const tp2Hit = setup.direction === "BUY"
    ? currentPrice >= setup.takeProfit2
    : currentPrice <= setup.takeProfit2;

  // Conservative priority: SL first if price crosses multiple levels.
  if (stopHit) {
    const closed = await closePaperSetup(
      kv,
      setup,
      "SL",
      setup.stopLoss
    );

    return {
      status: "CLOSED",
      reason: "SL",
      setup: closed
    };
  }

  let currentSetup = setup;
  let tp1Recorded = false;

  if (!currentSetup.tp1Hit && (tp1HitNow || tp2Hit)) {
    currentSetup = await recordTP1(kv, currentSetup);
    tp1Recorded = true;
  }

  if (tp2Hit) {
    const closed = await closePaperSetup(
      kv,
      currentSetup,
      "TP2",
      setup.takeProfit2
    );

    return {
      status: "CLOSED",
      reason: "TP2",
      tp1Recorded,
      setup: closed
    };
  }

  if (tp1Recorded) {
    return {
      status: "TP1_HIT",
      setup: currentSetup
    };
  }

  await saveActiveSetup(kv, currentSetup);

  return {
    status: "MONITORING",
    symbol: setup.symbol,
    currentPrice,
    setup: currentSetup
  };
}

async function getPaperSummary(kv) {
  const history = await getPaperHistory(kv);

  const summary = {
    historyEvents: history.length,
    opened: 0,
    tp1: 0,
    tp2: 0,
    sl: 0,
    expired: 0,
    closed: 0
  };

  for (const event of history) {
    if (event.event === "OPENED") summary.opened++;
    if (event.event === "TP1") summary.tp1++;

    if (event.event === "CLOSED") {
      summary.closed++;

      if (event.closeReason === "TP2") summary.tp2++;
      if (event.closeReason === "SL") summary.sl++;
      if (event.closeReason === "EXPIRED") summary.expired++;
    }
  }

  return summary;
}

// ================================
// PART 5/6
// TELEGRAM + PREMIUM SCAN ENGINE
// ================================

function extractQuoteList(payload) {
  if (!payload) return [];

  if (Array.isArray(payload)) return payload;

  if (Array.isArray(payload.quotes)) return payload.quotes;
  if (Array.isArray(payload.results)) return payload.results;
  if (Array.isArray(payload.data)) return payload.data;

  if (payload.data && Array.isArray(payload.data.quotes)) {
    return payload.data.quotes;
  }

  if (payload.quote) return [payload.quote];

  // Support object-map responses:
  // { BTCUSD: {...}, XAUUSD: {...} }
  const source = payload.data && !Array.isArray(payload.data)
    ? payload.data
    : payload;

  if (source && typeof source === "object") {
    const mapped = MARKETS
      .filter(symbol => source[symbol])
      .map(symbol => ({
        symbol,
        ...source[symbol]
      }));

    if (mapped.length) return mapped;
  }

  return [];
}

function normalizeQuoteList(payload) {
  return extractQuoteList(payload)
    .map(item => {
      if (!item || typeof item !== "object") return null;

      const symbol = String(
        item.symbol || item.instrument || item.ticker || ""
      ).toUpperCase();

      if (!MARKETS.includes(symbol)) return null;

      return {
        ...item,
        symbol
      };
    })
    .filter(Boolean);
}

async function sendTelegram(env, message) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return {
      success: false,
      error: "Telegram credentials missing"
    };
  }

  const url =
    "https://api.telegram.org/bot" +
    env.TELEGRAM_BOT_TOKEN +
    "/sendMessage";

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text: message,
        disable_web_page_preview: true
      })
    });

    const result = await response.json();

    if (!response.ok || !result.ok) {
      return {
        success: false,
        error: result.description || "Telegram API failed"
      };
    }

    return {
      success: true
    };

  } catch (error) {
    return {
      success: false,
      error: String(error.message || error)
    };
  }
}

function formatPremiumAlert(analysis, setup) {
  const direction = setup.direction;

  return [
    "🚨 PREMIUM A-GRADE SETUP",
    "",
    (direction === "BUY" ? "🟢 BUY" : "🔴 SELL"),
    "📊 Market: " + setup.symbol,
    "⏱ Timeframe: 3m",
    "⭐ Grade: " + setup.grade,
    "🎯 Score: " + setup.score + "/100",
    "",
    "Entry: " + setup.entry,
    "Stop Loss: " + setup.stopLoss,
    "Target 1: " + setup.takeProfit1,
    "Target 2: " + setup.takeProfit2,
    "",
    "Risk Distance: " + setup.riskDistance,
    "Risk/Reward: 1:1.5 and 1:2",
    "",
    "📌 Mode: PAPER MONITORING ONLY",
    "⚠️ Signal is not guaranteed.",
    "Confirm price and risk before any manual trade."
  ].join("\n");
}

function formatOutcomeAlert(setup, event) {
  const lines = [
    "📢 PAPER TRADE UPDATE",
    "",
    "Market: " + setup.symbol,
    "Direction: " + setup.direction,
    "Entry: " + setup.entry,
    "Event: " + event
  ];

  if (setup.exitPrice !== undefined) {
    lines.push("Exit: " + setup.exitPrice);
  }

  if (setup.resultR !== undefined) {
    lines.push("Result: " + setup.resultR + "R");
  }

  lines.push("");
  lines.push("Mode: PAPER ONLY");

  return lines.join("\n");
}

function duplicateSignalKey(analysis) {
  const candleTime = analysis.entry3mCandleTime || "unknown";

  // Direction intentionally excluded.
  // This prevents BUY/SELL repeat alerts on the same candle.
  return "premium:duplicate:" +
    analysis.symbol + ":" +
    candleTime;
}

async function processPremiumMarket(env, symbol, quote) {
  const kv = env.TRADING_STORAGE;

  if (!kv) {
    return {
      symbol,
      status: "ERROR",
      reason: "TRADING_STORAGE KV binding missing"
    };
  }

  // First manage any existing paper setup.
  const active = await getActiveSetup(kv, symbol);

  if (active) {
    const outcome = await checkPaperSetup(kv, active, quote);

    if (outcome.status === "TP1_HIT") {
      const alert = await sendTelegram(
        env,
        formatOutcomeAlert(outcome.setup, "TARGET 1 HIT")
      );

      return {
        symbol,
        status: "ACTIVE",
        event: "TP1_HIT",
        telegram: alert.success ? "SENT" : "FAILED"
      };
    }

    if (outcome.status === "CLOSED") {
      const alert = await sendTelegram(
        env,
        formatOutcomeAlert(
          outcome.setup,
          outcome.setup.closeReason || "CLOSED"
        )
      );

      return {
        symbol,
        status: "CLOSED",
        event: outcome.setup.closeReason,
        telegram: alert.success ? "SENT" : "FAILED"
      };
    }

    return {
      symbol,
      status: "ACTIVE",
      event: outcome.status || "MONITORING"
    };
  }

  // No active setup: analyze market.
  const analysis = await analyzePremiumMarket(symbol, quote);

  if (!analysis || analysis.status !== "ANALYZED") {
    return {
      symbol,
      status: "NO_TRADE",
      reason: analysis?.reason || "Analysis unavailable"
    };
  }

  // Only A-grade setups can create paper alerts.
  if (analysis.grade !== "A" || analysis.score < 85) {
    return {
      symbol,
      status: "FILTERED",
      grade: analysis.grade,
      score: analysis.score,
      reason: "A-grade threshold not reached"
    };
  }

  const duplicateKey = duplicateSignalKey(analysis);
  const alreadySent = await kv.get(duplicateKey);

  if (alreadySent) {
    return {
      symbol,
      status: "DUPLICATE_BLOCKED",
      score: analysis.score
    };
  }

  // Create paper setup before Telegram.
  // This avoids creating repeated setups if Telegram fails.
  const setup = await createPaperSetup(kv, analysis);

  if (!setup) {
    return {
      symbol,
      status: "SETUP_NOT_CREATED"
    };
  }

  // Mark this candle as processed.
  await kv.put(
    duplicateKey,
    "processed",
    { expirationTtl: DUPLICATE_TTL_SECONDS }
  );

  const telegram = await sendTelegram(
    env,
    formatPremiumAlert(analysis, setup)
  );

  return {
    symbol,
    status: "NEW_PAPER_SETUP",
    grade: analysis.grade,
    score: analysis.score,
    direction: analysis.direction,
    telegram: telegram.success ? "SENT" : "FAILED",
    telegramError: telegram.success ? undefined : telegram.error
  };
}

async function runPremiumScan(env) {
  const startedAt = new Date().toISOString();

  const result = {
    status: "completed",
    startedAt,
    completedAt: null,
    checked: 0,
    markets: [],
    errors: []
  };

  try {
    const rawQuotes = await getQuotes();
    const quotes = normalizeQuoteList(rawQuotes);

    for (const symbol of MARKETS) {
      result.checked++;

      const quote = quotes.find(q => q.symbol === symbol);

      if (!quote) {
        result.markets.push({
          symbol,
          status: "QUOTE_MISSING"
        });
        continue;
      }

      try {
        const marketResult = await processPremiumMarket(
          env,
          symbol,
          quote
        );

        result.markets.push(marketResult);

      } catch (error) {
        result.errors.push({
          symbol,
          error: String(error.message || error)
        });

        result.markets.push({
          symbol,
          status: "ERROR",
          reason: String(error.message || error)
        });
      }
    }

  } catch (error) {
    result.status = "failed";
    result.errors.push({
      error: String(error.message || error)
    });
  }

  result.completedAt = new Date().toISOString();

  if (env.TRADING_STORAGE) {
    await env.TRADING_STORAGE.put(
      "premium:scan:last",
      JSON.stringify(result),
      { expirationTtl: 7 * 24 * 60 * 60 }
    );
  }

  return result;
}

async function getPremiumScanStatus(env) {
  if (!env.TRADING_STORAGE) {
    return {
      status: "error",
      reason: "TRADING_STORAGE KV binding missing"
    };
  }

  const saved = await env.TRADING_STORAGE.get(
    "premium:scan:last",
    "json"
  );

  return saved || {
    status: "waiting",
    message: "No scan has completed yet"
  };
}

// ================================
// END PART 5/6
// ================================

// ================================
// PART 6/6
// API ROUTES + ADMIN + CRON
// ================================

const SCAN_LOCK_KEY = "premium:scan:lock";
const SCAN_LOCK_SECONDS = 50;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function isAdminAuthorized(request, env) {
  const secret = env.ADMIN_SECRET;

  if (!secret) return false;

  const authorization = request.headers.get("Authorization") || "";

  return authorization === "Bearer " + secret;
}

async function runLockedPremiumScan(env) {
  const kv = env.TRADING_STORAGE;

  if (!kv) {
    return {
      status: "error",
      reason: "TRADING_STORAGE KV binding missing"
    };
  }

  // Best-effort lock. Cloudflare KV is not transactional.
  const existingLock = await kv.get(SCAN_LOCK_KEY);

  if (existingLock) {
    return {
      status: "skipped",
      reason: "Another scan appears to be running"
    };
  }

  const lockId = crypto.randomUUID();

  await kv.put(
    SCAN_LOCK_KEY,
    lockId,
    { expirationTtl: SCAN_LOCK_SECONDS }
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
  const method = request.method;

  if (path === "/" || path === "/health") {
    return jsonResponse({
      status: "online",
      worker: "automation01",
      mode: "Paper monitoring only",
      markets: MARKETS,
      timeframes: TIMEFRAMES,
      trading: "Disabled",
      timestamp: new Date().toISOString()
    });
  }

  if (path === "/quotes" && method === "GET") {
    const quotes = await getQuotes();
    return jsonResponse(quotes);
  }

  if (path === "/quote" && method === "GET") {
    const symbol = String(
      url.searchParams.get("symbol") || ""
    ).toUpperCase();

    if (!MARKETS.includes(symbol)) {
      return jsonResponse({
        status: "error",
        message: "Invalid symbol",
        allowed: MARKETS
      }, 400);
    }

    return jsonResponse(await getQuote(symbol));
  }

  if (path === "/candles" && method === "GET") {
    const symbol = String(
      url.searchParams.get("symbol") || ""
    ).toUpperCase();

    const interval = String(
      url.searchParams.get("interval") || "1m"
    );

    const limit = Math.min(
      500,
      Math.max(1, Number(url.searchParams.get("limit")) || 100)
    );

    if (!MARKETS.includes(symbol)) {
      return jsonResponse({
        status: "error",
        message: "Invalid symbol"
      }, 400);
    }

    if (!TIMEFRAMES.includes(interval)) {
      return jsonResponse({
        status: "error",
        message: "Invalid interval",
        allowed: TIMEFRAMES
      }, 400);
    }

    const candles = await getCandles(symbol, interval, limit);

    return jsonResponse({
      status: "success",
      symbol,
      interval,
      count: candles.length,
      candles
    });
  }

  if (path === "/analysis" && method === "GET") {
    const symbol = String(
      url.searchParams.get("symbol") || ""
    ).toUpperCase();

    if (!MARKETS.includes(symbol)) {
      return jsonResponse({
        status: "error",
        message: "Invalid symbol"
      }, 400);
    }

    const quote = await getQuote(symbol);
    const analysis = await analyzePremiumMarket(symbol, quote);

    return jsonResponse(analysis);
  }

  // All remaining routes require admin authentication.
  const protectedRoutes = [
    "/scan",
    "/scan-status",
    "/active",
    "/paper-summary",
    "/history",
    "/test-telegram"
  ];

  if (protectedRoutes.includes(path)) {
    if (!isAdminAuthorized(request, env)) {
      return jsonResponse({
        status: "unauthorized",
        message: "Valid ADMIN_SECRET is required"
      }, 401);
    }
  }

  if (path === "/scan" && method === "POST") {
    const result = await runLockedPremiumScan(env);
    return jsonResponse(result);
  }

  if (path === "/scan-status" && method === "GET") {
    return jsonResponse(await getPremiumScanStatus(env));
  }

  if (path === "/active" && method === "GET") {
    if (!env.TRADING_STORAGE) {
      return jsonResponse({
        status: "error",
        message: "TRADING_STORAGE binding missing"
      }, 500);
    }

    const active = {};

    for (const symbol of MARKETS) {
      active[symbol] = await getActiveSetup(
        env.TRADING_STORAGE,
        symbol
      );
    }

    return jsonResponse(active);
  }

  if (path === "/paper-summary" && method === "GET") {
    return jsonResponse(
      await getPaperSummary(env.TRADING_STORAGE)
    );
  }

  if (path === "/history" && method === "GET") {
    return jsonResponse(
      await getPaperHistory(env.TRADING_STORAGE)
    );
  }

  if (path === "/test-telegram" && method === "GET") {
    const result = await sendTelegram(
      env,
      "✅ Trading Automation connected successfully!\nTelegram alerts are working."
    );

    return jsonResponse(result, result.success ? 200 : 500);
  }

  return jsonResponse({
    status: "not_found",
    path
  }, 404);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleWorkerRequest(request, env);

    } catch (error) {
      return jsonResponse({
        status: "error",
        message: String(error.message || error),
        timestamp: new Date().toISOString()
      }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runLockedPremiumScan(env)
    );
  }
};

// ================================
// END PART 6/6
// ================================
