const BASE_URL = "https://biquote.io/api";

const MARKETS = ["BTCUSD", "XAUUSD", "USTEC", "US30"];
const TIMEFRAMES = ["1m", "2m", "3m", "5m", "10m", "15m"];
const NATIVE_INTERVALS = ["1m", "5m", "15m"];

const MAX_QUOTE_AGE_SECONDS = 15;
const MAX_SPREAD_TO_ATR = 0.15;

const HISTORY_TTL_SECONDS = 30 * 24 * 60 * 60;
const DUPLICATE_TTL_SECONDS = 24 * 60 * 60;

const ACTIVE_SETUP_TTL_SECONDS = 6 * 60 * 60;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store"
    }
  });

function validNumber(value) {
  return Number.isFinite(Number(value));
}

function intervalMilliseconds(interval) {
  return Number(interval.replace("m", "")) * 60 * 1000;
}

async function getQuotes() {
  const url = new URL(`${BASE_URL}/latest`);

  for (const symbol of MARKETS) {
    url.searchParams.append("symbols", symbol);
  }

  const response = await fetch(url);
  const body = await response.text();

  if (!response.ok) {
    throw new Error(`Quote API HTTP ${response.status}: ${body}`);
  }

  return JSON.parse(body);
}

async function getRawCandles(symbol, interval, limit) {
  const url = new URL(`${BASE_URL}/${symbol}/ohlc`);

  url.searchParams.set("interval", interval);
  url.searchParams.set("limit", String(limit));

  const response = await fetch(url);
  const body = await response.text();

  if (!response.ok) {
    throw new Error(`Candle API HTTP ${response.status}: ${body}`);
  }

  const data = JSON.parse(body);

  if (!Array.isArray(data.bars)) {
    throw new Error("Invalid candle response: bars missing");
  }

  return data.bars;
}

function aggregateCandles(bars, minutes) {
  const duration = minutes * 60 * 1000;

  const closed = bars
    .filter(bar => bar.isOpen === false)
    .sort((a, b) =>
      new Date(a.openTime).getTime() -
      new Date(b.openTime).getTime()
    );

  const groups = new Map();

  for (const bar of closed) {
    const time = new Date(bar.openTime).getTime();
    const bucket = Math.floor(time / duration) * duration;

    if (!groups.has(bucket)) {
      groups.set(bucket, []);
    }

    groups.get(bucket).push(bar);
  }

  const result = [];

  for (const [bucket, group] of groups) {
    if (group.length !== minutes) continue;

    const times = group.map(bar =>
      new Date(bar.openTime).getTime()
    );

    let complete = true;

    for (let i = 0; i < minutes; i++) {
      if (times[i] !== bucket + i * 60000) {
        complete = false;
        break;
      }
    }

    if (!complete) continue;

    result.push({
      openTime: new Date(bucket).toISOString(),
      open: Number(group[0].open),
      high: Math.max(...group.map(bar => Number(bar.high))),
      low: Math.min(...group.map(bar => Number(bar.low))),
      close: Number(group[group.length - 1].close),

      volume: group.reduce(
        (sum, bar) => sum + Number(bar.volume || 0), 0
      ),

      tickVolume: group.reduce(
        (sum, bar) => sum + Number(bar.tickVolume || 0), 0
      ),

      isOpen: false
    });
  }

  return result.reverse();
}

async function getCandles(symbol, interval, limit) {
  if (NATIVE_INTERVALS.includes(interval)) {
    return getRawCandles(symbol, interval, limit);
  }

  const minutes = Number(interval.replace("m", ""));

  if (![2, 3, 10].includes(minutes)) {
    throw new Error("Unsupported timeframe");
  }

  const required = Math.min(limit * minutes + minutes, 1000);

  const oneMinuteBars = await getRawCandles(
    symbol,
    "1m",
    required
  );

  return aggregateCandles(oneMinuteBars, minutes)
    .slice(0, limit);
}
function calculateEMA(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let ema = values
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
  }

  return ema;
}

function calculateRSI(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];

    gains += Math.max(change, 0);
    losses += Math.max(-change, 0);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) + Math.max(change, 0)) / period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) {
    return avgGain === 0 ? 50 : 100;
  }

  const rs = avgGain / avgLoss;

  return 100 - (100 / (1 + rs));
}

function calculateATR(bars, period = 14) {
  if (bars.length <= period) return null;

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

  let atr = ranges
    .slice(0, period)
    .reduce((sum, value) => sum + value, 0) / period;

  for (let i = period; i < ranges.length; i++) {
    atr = (atr * (period - 1) + ranges[i]) / period;
  }

  return atr;
}

function calculateVWAP(bars, period = 50) {
  const recent = bars.slice(-period);

  let totalVolume = 0;
  let weightedPrice = 0;

  for (const bar of recent) {
    const volume = Number(bar.tickVolume || 0);

    const typicalPrice =
      (bar.high + bar.low + bar.close) / 3;

    if (volume > 0) {
      weightedPrice += typicalPrice * volume;
      totalVolume += volume;
    }
  }

  if (totalVolume === 0) return null;

  return weightedPrice / totalVolume;
}

function prepareClosedCandles(bars) {
  return bars
    .filter(bar =>
      bar.isOpen === false &&
      validNumber(bar.open) &&
      validNumber(bar.high) &&
      validNumber(bar.low) &&
      validNumber(bar.close) &&
      Number.isFinite(new Date(bar.openTime).getTime())
    )
    .map(bar => ({
      ...bar,
      open: Number(bar.open),
      high: Number(bar.high),
      low: Number(bar.low),
      close: Number(bar.close),
      tickVolume: Number(bar.tickVolume || 0)
    }))
    .sort((a, b) =>
      new Date(a.openTime).getTime() -
      new Date(b.openTime).getTime()
    );
}

function analyzeFrame(bars, interval) {
  const closed = prepareClosedCandles(bars);

  if (closed.length < 60) {
    return {
      status: "insufficient_data",
      interval,
      availableCandles: closed.length,
      message: "At least 60 closed candles are required."
    };
  }

  const closes = closed.map(bar => bar.close);

  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const rsi = calculateRSI(closes, 14);
  const atr = calculateATR(closed, 14);
  const vwap = calculateVWAP(closed, 50);

  const last = closed[closed.length - 1];
  const previous = closed[closed.length - 2];

  if (
    ema20 === null ||
    ema50 === null ||
    rsi === null ||
    atr === null ||
    !Number.isFinite(atr) ||
    atr <= 0
  ) {
    return {
      status: "insufficient_data",
      interval,
      message: "Indicator calculation unavailable."
    };
  }

  let trend = "NEUTRAL";

  if (vwap !== null) {
    if (ema20 > ema50 && last.close > vwap) {
      trend = "BULLISH";
    } else if (ema20 < ema50 && last.close < vwap) {
      trend = "BEARISH";
    }
  }

  const bullishCandle =
    last.close > last.open &&
    last.close > previous.close;

  const bearishCandle =
    last.close < last.open &&
    last.close < previous.close;

  let direction = "NONE";
  let reason = "Entry conditions did not match.";

  if (trend === "BULLISH" && rsi >= 50 && rsi <= 70 &&
      bullishCandle) {
    direction = "BUY";
    reason = "Bullish trend and candle confirmation.";
  } else if (
    trend === "BEARISH" &&
    rsi >= 30 &&
    rsi <= 50 &&
    bearishCandle
  ) {
    direction = "SELL";
    reason = "Bearish trend and candle confirmation.";
  }

  return {
    status: "success",
    interval,
    trend,
    direction,
    reason,

    indicators: {
      ema20,
      ema50,
      rsi,
      atr,
      vwapProxy: vwap
    },

    candle: {
      openTime: last.openTime,
      open: last.open,
      high: last.high,
      low: last.low,
      close: last.close,
      isOpen: false
    },

    candlesUsed: closed.length
  };
}

function getTrendBias(frame) {
  if (!frame || frame.status !== "success") {
    return "NEUTRAL";
  }

  return frame.trend || "NEUTRAL";
}

function getAlignedDirection(trend15m, setup5m, entry3m) {
  if (
    trend15m === "BULLISH" &&
    setup5m.direction === "BUY" &&
    entry3m.direction === "BUY"
  ) {
    return "BUY";
  }

  if (
    trend15m === "BEARISH" &&
    setup5m.direction === "SELL" &&
    entry3m.direction === "SELL"
  ) {
    return "SELL";
  }

  return "NO TRADE";
}

function validateQuote(quote, atr) {
  if (!quote || quote.stale === true) {
    return {
      valid: false,
      reason: "Quote missing or stale."
    };
  }

  const bid = Number(quote.bid);
  const ask = Number(quote.ask);

  if (
    !Number.isFinite(bid) ||
    !Number.isFinite(ask) ||
    bid <= 0 ||
    ask < bid
  ) {
    return {
      valid: false,
      reason: "Invalid bid/ask quote."
    };
  }

  const quoteTime = quote.timestamp
    ? new Date(quote.timestamp).getTime()
    : null;

  if (quoteTime !== null && Number.isFinite(quoteTime)) {
    const ageSeconds = (Date.now() - quoteTime) / 1000;

    if (ageSeconds < -5 || ageSeconds > MAX_QUOTE_AGE_SECONDS) {
      return {
        valid: false,
        reason: "Quote is outside the allowed freshness window."
      };
    }
  }

  const spread = ask - bid;

  if (
    !Number.isFinite(atr) ||
    atr <= 0 ||
    spread / atr > MAX_SPREAD_TO_ATR
  ) {
    return {
      valid: false,
      reason: "Spread is too high compared with ATR."
    };
  }

  return {
    valid: true,
    bid,
    ask,
    spread,
    spreadToATR: spread / atr
  };
}

function validateLatestCandle(frame, interval) {
  if (
    !frame ||
    frame.status !== "success" ||
    !frame.candle ||
    frame.candle.isOpen !== false
  ) {
    return {
      valid: false,
      reason: `${interval} candle is missing or not closed.`
    };
  }

  const candleTime = new Date(
    frame.candle.openTime
  ).getTime();

  if (!Number.isFinite(candleTime)) {
    return {
      valid: false,
      reason: `${interval} candle timestamp is invalid.`
    };
  }

  const age = Date.now() - candleTime;
  const allowedAge = intervalMilliseconds(interval) * 2;

  if (age < -5000 || age > allowedAge) {
    return {
      valid: false,
      reason: `${interval} candle is too old or from the future.`
    };
  }

  return {
    valid: true,
    ageMilliseconds: age
  };
}

function calculatePremiumScore(
  direction,
  trendFrame,
  setupFrame,
  entryFrame,
  quoteCheck
) {
  if (
    direction !== "BUY" &&
    direction !== "SELL"
  ) {
    return {
      score: 0,
      grade: "C",
      reasons: ["Multi-timeframe direction is not aligned."]
    };
  }

  let score = 0;
  const reasons = [];

  const expectedTrend =
    direction === "BUY" ? "BULLISH" : "BEARISH";

  if (trendFrame.trend === expectedTrend) {
    score += 30;
    reasons.push("15m trend aligned: +30");
  }

  if (setupFrame.direction === direction) {
    score += 25;
    reasons.push("5m setup confirmed: +25");
  }

  if (entryFrame.direction === direction) {
    score += 25;
    reasons.push("3m entry confirmed: +25");
  }

  const rsi = entryFrame.indicators.rsi;

  if (
    direction === "BUY" &&
    rsi >= 52 &&
    rsi <= 68
  ) {
    score += 10;
    reasons.push("3m RSI momentum healthy: +10");
  } else if (
    direction === "SELL" &&
    rsi >= 32 &&
    rsi <= 48
  ) {
    score += 10;
    reasons.push("3m RSI momentum healthy: +10");
  }

  if (
    entryFrame.candle &&
    entryFrame.candle.high > entryFrame.candle.low
  ) {
    const body = Math.abs(
      entryFrame.candle.close - entryFrame.candle.open
    );

    const range =
      entryFrame.candle.high - entryFrame.candle.low;

    if (body / range >= 0.55) {
      score += 5;
      reasons.push("Strong confirmation candle: +5");
    }
  }

  if (
    quoteCheck.valid &&
    quoteCheck.spreadToATR <= 0.08
  ) {
    score += 5;
    reasons.push("Low spread relative to ATR: +5");
  }

  let grade = "C";

  if (score >= 85) {
    grade = "A";
  } else if (score >= 70) {
    grade = "B";
  }

  return {
    score,
    grade,
    reasons
  };
}

function createTradePlan(
  direction,
  quoteCheck,
  atr
) {
  if (
    !quoteCheck.valid ||
    !Number.isFinite(atr) ||
    atr <= 0
  ) {
    return null;
  }

  const entry = direction === "BUY"
    ? quoteCheck.ask
    : quoteCheck.bid;

  const riskDistance = atr * 1.5;

  const stopLoss = direction === "BUY"
    ? entry - riskDistance
    : entry + riskDistance;

  const tp1 = direction === "BUY"
    ? entry + riskDistance * 1.5
    : entry - riskDistance * 1.5;

  const tp2 = direction === "BUY"
    ? entry + riskDistance * 2
    : entry - riskDistance * 2;

  return {
    direction,
    entry,
    stopLoss,
    tp1,
    tp2,
    riskDistance,
    riskRewardTP1: 1.5,
    riskRewardTP2: 2,
    atr,
    createdAt: new Date().toISOString()
  };
}

async function analyzePremiumMarket(symbol, quotes) {
  const quote = Array.isArray(quotes)
    ? quotes.find(item => item.symbol === symbol)
    : quotes?.[symbol] || quotes?.data?.find(
        item => item.symbol === symbol
      );

  if (!quote) {
    return {
      symbol,
      status: "rejected",
      reason: "Market quote not found."
    };
  }

  const [bars15m, bars5m, bars3m] = await Promise.all([
    getCandles(symbol, "15m", 120),
    getCandles(symbol, "5m", 120),
    getCandles(symbol, "3m", 120)
  ]);

  const trendFrame = analyzeFrame(bars15m, "15m");
  const setupFrame = analyzeFrame(bars5m, "5m");
  const entryFrame = analyzeFrame(bars3m, "3m");

  const candleChecks = [
    validateLatestCandle(trendFrame, "15m"),
    validateLatestCandle(setupFrame, "5m"),
    validateLatestCandle(entryFrame, "3m")
  ];

  const failedCandle = candleChecks.find(
    check => !check.valid
  );

  if (failedCandle) {
    return {
      symbol,
      status: "rejected",
      reason: failedCandle.reason
    };
  }

  const direction = getAlignedDirection(
    getTrendBias(trendFrame),
    setupFrame,
    entryFrame
  );

  const quoteCheck = validateQuote(
    quote,
    entryFrame.indicators?.atr
  );

  if (!quoteCheck.valid) {
    return {
      symbol,
      status: "rejected",
      direction,
      reason: quoteCheck.reason
    };
  }

  if (direction === "NO TRADE") {
    return {
      symbol,
      status: "no_trade",
      reason: "15m, 5m and 3m directions are not aligned.",
      trend15m: trendFrame.trend,
      setup5m: setupFrame.direction,
      entry3m: entryFrame.direction
    };
  }

  const scoring = calculatePremiumScore(
    direction,
    trendFrame,
    setupFrame,
    entryFrame,
    quoteCheck
  );

  const plan = createTradePlan(
    direction,
    quoteCheck,
    entryFrame.indicators.atr
  );

  return {
    symbol,
    status: "success",
    direction,
    grade: scoring.grade,
    score: scoring.score,
    scoreType: "Rule-based confluence score, not win probability.",
    reasons: scoring.reasons,

    trend15m: trendFrame.trend,
    setup5m: setupFrame.direction,
    entry3m: entryFrame.direction,

    quote: {
      bid: quoteCheck.bid,
      ask: quoteCheck.ask,
      spread: quoteCheck.spread,
      spreadToATR: quoteCheck.spreadToATR
    },

    plan,

    analyzedAt: new Date().toISOString()
  };
}

const ACTIVE_SETUP_PREFIX = "premium:active:";
const PAPER_HISTORY_KEY = "premium:paper:history";

async function readKV(key) {
  if (!globalThis.TRADING_STORAGE) {
    throw new Error("TRADING_STORAGE KV binding is missing.");
  }

  const value = await TRADING_STORAGE.get(key);

  if (!value) return null;

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function writeKV(key, value, ttl = HISTORY_TTL_SECONDS) {
  if (!globalThis.TRADING_STORAGE) {
    throw new Error("TRADING_STORAGE KV binding is missing.");
  }

  await TRADING_STORAGE.put(
    key,
    JSON.stringify(value),
    { expirationTtl: Math.max(60, ttl) }
  );
}

async function getActiveSetup(symbol) {
  return await readKV(
    `${ACTIVE_SETUP_PREFIX}${symbol}`
  );
}

async function saveActiveSetup(setup) {
  await writeKV(
    `${ACTIVE_SETUP_PREFIX}${setup.symbol}`,
    setup,
    ACTIVE_SETUP_TTL_SECONDS
  );
}

async function deleteActiveSetup(symbol) {
  if (!globalThis.TRADING_STORAGE) {
    throw new Error("TRADING_STORAGE KV binding is missing.");
  }

  await TRADING_STORAGE.delete(
    `${ACTIVE_SETUP_PREFIX}${symbol}`
  );
}

async function getPaperHistory() {
  const history = await readKV(PAPER_HISTORY_KEY);

  return Array.isArray(history) ? history : [];
}

async function addPaperHistory(record) {
  const history = await getPaperHistory();

  history.unshift(record);

  await writeKV(
    PAPER_HISTORY_KEY,
    history.slice(0, 500),
    HISTORY_TTL_SECONDS
  );
}

function makeSetupId(symbol) {
  return `${symbol}-${Date.now()}`;
}

function createPaperSetup(signal) {
  return {
    id: makeSetupId(signal.symbol),
    symbol: signal.symbol,
    direction: signal.direction,
    grade: signal.grade,
    score: signal.score,

    entry: signal.plan.entry,
    stopLoss: signal.plan.stopLoss,
    tp1: signal.plan.tp1,
    tp2: signal.plan.tp2,

    riskDistance: signal.plan.riskDistance,
    riskRewardTP1: signal.plan.riskRewardTP1,
    riskRewardTP2: signal.plan.riskRewardTP2,

    status: "ACTIVE",
    tp1Hit: false,

    createdAt: new Date().toISOString(),
    expiresAt: new Date(
      Date.now() + ACTIVE_SETUP_TTL_SECONDS * 1000
    ).toISOString(),

    lastCheckedAt: null
  };
}

function checkPaperSetup(setup, quote) {
  const bid = Number(quote?.bid);
  const ask = Number(quote?.ask);

  if (
    !Number.isFinite(bid) ||
    !Number.isFinite(ask) ||
    bid <= 0 ||
    ask < bid ||
    quote?.stale === true
  ) {
    return {
      status: "WAIT",
      reason: "Invalid or stale quote; setup not evaluated."
    };
  }

  const now = Date.now();
  const expiry = new Date(setup.expiresAt).getTime();

  if (!Number.isFinite(expiry) || now >= expiry) {
    return {
      status: "EXPIRED",
      reason: "Maximum monitoring duration reached."
    };
  }

  // Use executable-side quote for conservative paper tracking.
  const exitPrice = setup.direction === "BUY"
    ? bid
    : ask;

  if (setup.direction === "BUY") {
    if (exitPrice <= setup.stopLoss) {
      return {
        status: "SL",
        exitPrice,
        reason: "Stop loss reached."
      };
    }

    if (exitPrice >= setup.tp2) {
      return {
        status: "TP2",
        exitPrice,
        reason: "Target 2 reached."
      };
    }

    if (!setup.tp1Hit && exitPrice >= setup.tp1) {
      return {
        status: "TP1",
        exitPrice,
        reason: "Target 1 reached; continue monitoring."
      };
    }
  } else if (setup.direction === "SELL") {
    if (exitPrice >= setup.stopLoss) {
      return {
        status: "SL",
        exitPrice,
        reason: "Stop loss reached."
      };
    }

    if (exitPrice <= setup.tp2) {
      return {
        status: "TP2",
        exitPrice,
        reason: "Target 2 reached."
      };
    }

    if (!setup.tp1Hit && exitPrice <= setup.tp1) {
      return {
        status: "TP1",
        exitPrice,
        reason: "Target 1 reached; continue monitoring."
      };
    }
  }

  return {
    status: "ACTIVE",
    exitPrice,
    reason: "Setup remains active."
  };
}

async function closePaperSetup(setup, outcome) {
  const closed = {
    ...setup,
    status: outcome.status,
    exitPrice: outcome.exitPrice ?? null,
    closeReason: outcome.reason,
    closedAt: new Date().toISOString()
  };

  await addPaperHistory(closed);
  await deleteActiveSetup(setup.symbol);

  return closed;
}

async function monitorActiveSetup(symbol, quote) {
  const setup = await getActiveSetup(symbol);

  if (!setup) {
    return {
      symbol,
      status: "NO_ACTIVE_SETUP"
    };
  }

  const outcome = checkPaperSetup(setup, quote);

  if (outcome.status === "WAIT") {
    return {
      symbol,
      status: "WAIT",
      reason: outcome.reason
    };
  }

  if (outcome.status === "TP1") {
    setup.tp1Hit = true;
    setup.tp1HitAt = new Date().toISOString();
    setup.lastCheckedAt = new Date().toISOString();

    await saveActiveSetup(setup);

    return {
      symbol,
      status: "TP1_HIT",
      reason: outcome.reason,
      setup
    };
  }

  if (
    outcome.status === "SL" ||
    outcome.status === "TP2" ||
    outcome.status === "EXPIRED"
  ) {
    const closed = await closePaperSetup(
      setup,
      outcome
    );

    return {
      symbol,
      status: "CLOSED",
      outcome: closed.status,
      reason: outcome.reason,
      setup: closed
    };
  }

  setup.lastCheckedAt = new Date().toISOString();

  await saveActiveSetup(setup);

  return {
    symbol,
    status: "ACTIVE",
    reason: outcome.reason,
    setup
  };
}

async function registerPremiumSignal(signal) {
  if (
    !signal ||
    signal.status !== "success" ||
    signal.grade !== "A" ||
    signal.score < 85 ||
    !signal.plan
  ) {
    return {
      accepted: false,
      reason: "Only valid A-grade Premium signals are accepted."
    };
  }

  const existing = await getActiveSetup(signal.symbol);

  if (existing) {
    return {
      accepted: false,
      reason: "An active setup already exists for this market.",
      activeSetupId: existing.id
    };
  }

  const setup = createPaperSetup(signal);

  await saveActiveSetup(setup);

  await addPaperHistory({
    ...setup,
    status: "OPENED",
    eventAt: new Date().toISOString()
  });

  return {
    accepted: true,
    setup
  };
}

async function getActiveSetups() {
  const results = [];

  for (const symbol of MARKETS) {
    const setup = await getActiveSetup(symbol);

    if (setup) {
      results.push(setup);
    }
  }

  return results;
}

async function getPaperSummary() {
  const history = await getPaperHistory();
  const active = await getActiveSetups();

  const closed = history.filter(item =>
    ["SL", "TP2", "EXPIRED"].includes(item.status)
  );

  const tp1Events = history.filter(item =>
    item.status === "OPENED" && item.tp1Hit === true
  );

  const tp2 = closed.filter(item => item.status === "TP2").length;
  const sl = closed.filter(item => item.status === "SL").length;
  const expired = closed.filter(item => item.status === "EXPIRED").length;

  return {
    mode: "PAPER MONITORING ONLY",
    activeSetups: active.length,
    active,
    totalClosed: closed.length,
    tp2,
    sl,
    expired,
    tp1Events: tp1Events.length,
    note: "Paper outcomes are simulated from observed quotes, not real executed trades."
  };
}

function extractQuoteList(response) {
  if (Array.isArray(response)) return response;
  if (Array.isArray(response?.data)) return response.data;
  if (Array.isArray(response?.quotes)) return response.quotes;
  if (Array.isArray(response?.results)) return response.results;

  if (response && typeof response === "object") {
    return Object.entries(response)
      .filter(([, value]) =>
        value &&
        typeof value === "object" &&
        value.bid !== undefined &&
        value.ask !== undefined
      )
      .map(([symbol, value]) => ({
        symbol,
        ...value
      }));
  }

  return [];
}

function formatPrice(value) {
  return Number(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 5
  });
}

async function sendTelegram(env, message) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    throw new Error("Telegram bot token or chat ID is missing.");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        disable_web_page_preview: true
      })
    }
  );

  const result = await response.json();

  if (!response.ok || result.ok !== true) {
    throw new Error(
      `Telegram delivery failed: ${JSON.stringify(result)}`
    );
  }

  return result;
}

function formatPremiumAlert(signal, setup) {
  const directionIcon =
    signal.direction === "BUY" ? "🟢" : "🔴";

  return [
    "🚨 PREMIUM TRADING SIGNAL",
    "",
    `${directionIcon} ${signal.direction} — ${signal.symbol}`,
    "⭐ Grade: A / PREMIUM",
    `📊 Confluence Score: ${signal.score}/100`,
    "",
    "📍 PAPER ENTRY PLAN",
    `Entry: ${formatPrice(setup.entry)}`,
    `Stop Loss: ${formatPrice(setup.stopLoss)}`,
    `Target 1: ${formatPrice(setup.tp1)}`,
    `Target 2: ${formatPrice(setup.tp2)}`,
    "",
    "⏱️ Analysis: 15m Trend + 5m Setup + 3m Confirmation",
    "📐 Risk/Reward: TP1 1:1.5 | TP2 1:2",
    "⌛ Maximum monitoring: 6 hours",
    "",
    "⚠️ Paper monitoring only. No real order placed.",
    "Score is confluence, not win probability."
  ].join("\n");
}

function formatOutcomeAlert(result) {
  const setup = result.setup;

  const names = {
    TP1_HIT: "🎯 TARGET 1 REACHED",
    CLOSED: result.outcome === "TP2"
      ? "🏆 TARGET 2 REACHED"
      : result.outcome === "SL"
        ? "🛑 STOP LOSS REACHED"
        : "⌛ SETUP EXPIRED"
  };

  return [
    names[result.status] || "📊 PAPER SETUP UPDATE",
    "",
    `${setup.symbol} — ${setup.direction}`,
    `Entry: ${formatPrice(setup.entry)}`,
    `SL: ${formatPrice(setup.stopLoss)}`,
    `TP1: ${formatPrice(setup.tp1)}`,
    `TP2: ${formatPrice(setup.tp2)}`,
    result.exitPrice !== undefined
      ? `Observed exit quote: ${formatPrice(result.exitPrice)}`
      : "",
    "",
    result.reason || "",
    "Paper monitoring only."
  ].filter(Boolean).join("\n");
}

async function isDuplicatePremiumSignal(signal) {
  const candleTime =
    signal.entryCandleTime ||
    signal.analyzedAt;

  const key = [
    "premium:dedupe",
    signal.symbol,
    signal.direction,
    encodeURIComponent(candleTime)
  ].join(":");

  const existing = await readKV(key);

  if (existing) return true;

  await writeKV(
    key,
    {
      symbol: signal.symbol,
      direction: signal.direction,
      candleTime,
      recordedAt: new Date().toISOString()
    },
    DUPLICATE_TTL_SECONDS
  );

  return false;
}

async function processPremiumMarket(symbol, quote, env) {
  const active = await getActiveSetup(symbol);

  if (active) {
    const monitorResult = await monitorActiveSetup(
      symbol,
      quote
    );

    if (
      monitorResult.status === "TP1_HIT" ||
      monitorResult.status === "CLOSED"
    ) {
      await sendTelegram(
        env,
        formatOutcomeAlert(monitorResult)
      );
    }

    return {
      symbol,
      status: "ACTIVE_SETUP_MONITORED",
      monitor: monitorResult
    };
  }

  const signal = await analyzePremiumMarket(
    symbol,
    [quote]
  );

  if (
    signal.status !== "success" ||
    signal.grade !== "A" ||
    signal.score < 85
  ) {
    return {
      symbol,
      status: signal.status,
      grade: signal.grade || null,
      score: signal.score || 0,
      reason: signal.reason || "No A-grade Premium setup."
    };
  }

  signal.entryCandleTime =
    signal.entry3mCandleTime ||
    signal.analyzedAt;

  const duplicate = await isDuplicatePremiumSignal(signal);

  if (duplicate) {
    return {
      symbol,
      status: "DUPLICATE",
      reason: "This signal was already processed."
    };
  }

  const registration = await registerPremiumSignal(signal);

  if (!registration.accepted) {
    return {
      symbol,
      status: "NOT_REGISTERED",
      reason: registration.reason
    };
  }

  await sendTelegram(
    env,
    formatPremiumAlert(signal, registration.setup)
  );

  return {
    symbol,
    status: "PREMIUM_ALERT_SENT",
    direction: signal.direction,
    grade: signal.grade,
    score: signal.score,
    setupId: registration.setup.id
  };
}

async function runPremiumScan(env) {
  if (!env.TRADING_STORAGE) {
    throw new Error("TRADING_STORAGE KV binding is missing.");
  }

  // Part 4 storage helpers use this Worker binding.
  globalThis.TRADING_STORAGE = env.TRADING_STORAGE;

  const startedAt = new Date().toISOString();
  const results = [];
  const errors = [];

  try {
    const rawQuotes = await getQuotes();
    const quoteList = extractQuoteList(rawQuotes);

    for (const symbol of MARKETS) {
      const quote = quoteList.find(
        item => item.symbol === symbol
      );

      if (!quote) {
        results.push({
          symbol,
          status: "REJECTED",
          reason: "Quote missing from provider response."
        });
        continue;
      }

      try {
        const result = await processPremiumMarket(
          symbol,
          quote,
          env
        );

        results.push(result);
      } catch (error) {
        errors.push({
          symbol,
          message: error.message
        });

        results.push({
          symbol,
          status: "ERROR",
          message: error.message
        });
      }
    }

    const summary = {
      status: "completed",
      mode: "PAPER MONITORING ONLY",
      startedAt,
      completedAt: new Date().toISOString(),
      checked: results.length,
      premiumAlerts: results.filter(
        item => item.status === "PREMIUM_ALERT_SENT"
      ).length,
      activeMonitored: results.filter(
        item => item.status === "ACTIVE_SETUP_MONITORED"
      ).length,
      rejected: results.filter(
        item => item.status === "REJECTED" ||
                item.status === "no_trade" ||
                item.status === "rejected"
      ).length,
      errors,
      results
    };

    await writeKV(
      "premium:scan:last",
      summary,
      HISTORY_TTL_SECONDS
    );

    return summary;
  } catch (error) {
    const failure = {
      status: "failed",
      startedAt,
      completedAt: new Date().toISOString(),
      message: error.message,
      results,
      errors
    };

    await writeKV(
      "premium:scan:last",
      failure,
      HISTORY_TTL_SECONDS
    );

    throw error;
  }
}

async function getPremiumScanStatus(env) {
  globalThis.TRADING_STORAGE = env.TRADING_STORAGE;

  return await readKV("premium:scan:last") || {
    status: "not_started",
    message: "No Premium scan has completed yet."
  };
}

async function runLockedPremiumScan(env) {
  globalThis.TRADING_STORAGE = env.TRADING_STORAGE;

  const lockKey = "premium:scan:lock";
  const existingLock = await readKV(lockKey);

  if (existingLock) {
    return {
      status: "skipped",
      reason: "Another scan is already running.",
      lock: existingLock
    };
  }

  const lock = {
    id: crypto.randomUUID(),
    startedAt: new Date().toISOString()
  };

  await writeKV(lockKey, lock, 60);

  try {
    return await runPremiumScan(env);
  } finally {
    const currentLock = await readKV(lockKey);

    if (currentLock?.id === lock.id) {
      await deleteActiveScanLock(lockKey);
    }
  }
}

async function deleteActiveScanLock(key) {
  await TRADING_STORAGE.delete(key);
}

function getRequestedSymbol(url) {
  const symbol = (url.searchParams.get("symbol") || "")
    .toUpperCase();

  return MARKETS.includes(symbol) ? symbol : null;
}

function getRequestedInterval(url) {
  const interval = url.searchParams.get("interval") || "5m";

  return TIMEFRAMES.includes(interval) ? interval : null;
}

async function handleWorkerRequest(request, env) {
  globalThis.TRADING_STORAGE = env.TRADING_STORAGE;

  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      }
    });
  }

  if (path === "/") {
    return json({
      name: "Premium Trading Monitor",
      version: "6.0",
      status: "online",
      mode: "Paper monitoring only",
      markets: MARKETS,
      analysisTimeframes: ["15m", "5m", "3m"],
      alertPolicy: "A-grade signals only",
      maximumSetupDuration: "6 hours",
      endpoints: [
        "/health",
        "/quotes",
        "/quote?symbol=BTCUSD",
        "/candles?symbol=BTCUSD&interval=5m",
        "/analysis?symbol=BTCUSD",
        "/validate?symbol=BTCUSD",
        "/scan",
        "/scan-status",
        "/active",
        "/paper-summary",
        "/history",
        "/test-telegram"
      ]
    });
  }

  if (path === "/health") {
    return json({
      status: "healthy",
      worker: "automation01",
      mode: "PAPER MONITORING ONLY",
      kvConnected: Boolean(env.TRADING_STORAGE),
      telegramConfigured: Boolean(
        env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
      ),
      markets: MARKETS,
      serverTime: new Date().toISOString()
    });
  }

  if (path === "/quotes") {
    const raw = await getQuotes();

    return json({
      status: "success",
      quotes: extractQuoteList(raw),
      serverTime: new Date().toISOString()
    });
  }

  if (path === "/quote") {
    const symbol = getRequestedSymbol(url);

    if (!symbol) {
      return json({
        status: "error",
        message: "Valid symbol required: BTCUSD, XAUUSD, USTEC, US30."
      }, 400);
    }

    const raw = await getQuotes();
    const quote = extractQuoteList(raw).find(
      item => item.symbol === symbol
    );

    if (!quote) {
      return json({
        status: "error",
        message: "Quote not found."
      }, 404);
    }

    return json({
      status: "success",
      quote
    });
  }

  if (path === "/candles") {
    const symbol = getRequestedSymbol(url);
    const interval = getRequestedInterval(url);

    if (!symbol || !interval) {
      return json({
        status: "error",
        message: "Valid symbol and interval required.",
        symbols: MARKETS,
        intervals: TIMEFRAMES
      }, 400);
    }

    const bars = await getCandles(symbol, interval, 120);

    return json({
      status: "success",
      symbol,
      interval,
      count: bars.length,
      bars
    });
  }

  if (path === "/analysis" || path === "/validate") {
    const symbol = getRequestedSymbol(url);

    if (!symbol) {
      return json({
        status: "error",
        message: "Valid symbol required."
      }, 400);
    }

    const raw = await getQuotes();
    const quote = extractQuoteList(raw).find(
      item => item.symbol === symbol
    );

    if (!quote) {
      return json({
        status: "error",
        message: "Quote not found."
      }, 404);
    }

    const analysis = await analyzePremiumMarket(
      symbol,
      [quote]
    );

    return json(analysis);
  }

  if (path === "/scan") {
    const result = await runLockedPremiumScan(env);
    return json(result);
  }

  if (path === "/scan-status") {
    const status = await getPremiumScanStatus(env);
    return json(status);
  }

  if (path === "/active") {
    const active = await getActiveSetups();

    return json({
      status: "success",
      count: active.length,
      active
    });
  }

  if (path === "/paper-summary") {
    return json(await getPaperSummary());
  }

  if (path === "/history") {
    const requestedLimit = Number(
      url.searchParams.get("limit") || 50
    );

    const limit = Math.min(
      500,
      Math.max(1, Number.isFinite(requestedLimit)
        ? Math.floor(requestedLimit)
        : 50)
    );

    const history = await getPaperHistory();

    return json({
      status: "success",
      count: Math.min(history.length, limit),
      totalStored: history.length,
      history: history.slice(0, limit)
    });
  }

  if (path === "/test-telegram") {
    const result = await sendTelegram(
      env,
      "✅ Premium Trading Monitor connected successfully!\nTelegram alerts are working.\nMode: Paper monitoring only."
    );

    return json({
      status: "success",
      message: "Telegram test message sent.",
      telegram: result.ok
    });
  }

  return json({
    status: "error",
    message: "Endpoint not found.",
    availableEndpoints: [
      "/",
      "/health",
      "/quotes",
      "/quote",
      "/candles",
      "/analysis",
      "/validate",
      "/scan",
      "/scan-status",
      "/active",
      "/paper-summary",
      "/history",
      "/test-telegram"
    ]
  }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handleWorkerRequest(request, env);
    } catch (error) {
      return json({
        status: "error",
        message: error.message,
        time: new Date().toISOString()
      }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    globalThis.TRADING_STORAGE = env.TRADING_STORAGE;

    try {
      const result = await runLockedPremiumScan(env);

      await writeKV(
        "premium:cron:last",
        {
          status: result.status,
          startedAt: result.startedAt || null,
          completedAt: new Date().toISOString(),
          premiumAlerts: result.premiumAlerts || 0,
          checked: result.checked || 0
        },
        HISTORY_TTL_SECONDS
      );
    } catch (error) {
      await writeKV(
        "premium:cron:last",
        {
          status: "error",
          message: error.message,
          time: new Date().toISOString()
        },
        HISTORY_TTL_SECONDS
      );
    }
  }
};
