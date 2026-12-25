const BASE_URL = "https://biquote.io/api";

const MARKETS = ["BTCUSD", "XAUUSD", "USTEC", "US30"];
const TIMEFRAMES = ["1m", "2m", "3m", "5m", "10m", "15m"];
const NATIVE_INTERVALS = ["1m", "5m", "15m"];

const MAX_QUOTE_AGE_SECONDS = 15;
const MAX_SPREAD_TO_ATR = 0.15;
const HISTORY_TTL_SECONDS = 30 * 24 * 60 * 60;
const DUPLICATE_TTL_SECONDS = 24 * 60 * 60;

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

    if (!groups.has(bucket)) groups.set(bucket, []);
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

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;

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

function analyzeMarket(bars) {
  const closed = bars
    .filter(bar =>
      bar.isOpen === false &&
      validNumber(bar.close) &&
      validNumber(bar.high) &&
      validNumber(bar.low) &&
      validNumber(bar.open) &&
      Number.isFinite(new Date(bar.openTime).getTime())
    )
    .map(bar => ({
      ...bar,
      open: Number(bar.open),
      high: Number(bar.high),
      low: Number(bar.low),
      close: Number(bar.close)
    }))
    .sort((a, b) =>
      new Date(a.openTime).getTime() -
      new Date(b.openTime).getTime()
    );

  if (closed.length < 60) {
    return {
      status: "insufficient_data",
      message: "At least 60 closed candles are required.",
      availableCandles: closed.length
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

  const entry = last.close;

  if (
    ema20 === null || ema50 === null ||
    rsi === null || atr === null ||
    !Number.isFinite(atr) || atr <= 0
  ) {
    return {
      status: "insufficient_data",
      message: "Indicator calculation unavailable."
    };
  }

  let signal = "NO TRADE";
  let reason = "All entry conditions did not match.";

  const bullishTrend = ema20 > ema50;
  const bearishTrend = ema20 < ema50;

  const bullishCandle =
    last.close > last.open &&
    last.close > previous.close;

  const bearishCandle =
    last.close < last.open &&
    last.close < previous.close;

  if (vwap === null) {
    reason = "Tick volume unavailable; VWAP confirmation missing.";
  } else if (
    bullishTrend &&
    entry > vwap &&
    rsi >= 52 && rsi <= 68 &&
    bullishCandle
  ) {
    signal = "BUY";
    reason = "Bullish trend, RSI, VWAP and candle confirmation passed.";
  } else if (
    bearishTrend &&
    entry < vwap &&
    rsi >= 32 && rsi <= 48 &&
    bearishCandle
  ) {
    signal = "SELL";
    reason = "Bearish trend, RSI, VWAP and candle confirmation passed.";
  }

  const result = {
    status: "success",
    signal,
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

  if (signal === "NO TRADE") return result;

  const stopDistance = atr * 1.5;

  result.tradePlan = {
    entry,
    stopLoss: signal === "BUY"
      ? entry - stopDistance
      : entry + stopDistance,
    target1_RR_1_5: signal === "BUY"
      ? entry + stopDistance * 1.5
      : entry - stopDistance * 1.5,
    target2_RR_2: signal === "BUY"
      ? entry + stopDistance * 2
      : entry - stopDistance * 2,
    riskDistance: stopDistance,
    stopMethod: "ATR x 1.5",
    note: "Indicative candle-close levels, not guaranteed execution prices."
  };

  return result;
}

// Check whether the current quote is usable for validation.
function validateQuote(quote, atr) {
  if (!quote || !validNumber(quote.bid) || !validNumber(quote.ask)) {
    return {
      passed: false,
      reason: "Bid/Ask quote missing or invalid."
    };
  }

  const bid = Number(quote.bid);
  const ask = Number(quote.ask);

  if (bid <= 0 || ask <= 0 || ask < bid) {
    return {
      passed: false,
      reason: "Invalid Bid/Ask values."
    };
  }

  if (quote.stale === true) {
    return {
      passed: false,
      reason: "Provider marked the quote as stale."
    };
  }

  const quoteAge = Number(quote.quoteAgeSeconds);

  if (
    !Number.isFinite(quoteAge) ||
    quoteAge < 0 ||
    quoteAge > MAX_QUOTE_AGE_SECONDS
  ) {
    return {
      passed: false,
      reason: `Quote age is missing or exceeds ${MAX_QUOTE_AGE_SECONDS} seconds.`
    };
  }

  const spread = ask - bid;
  const spreadToATR = spread / atr;

  if (spreadToATR > MAX_SPREAD_TO_ATR) {
    return {
      passed: false,
      reason: "Spread is too large compared with ATR.",
      bid,
      ask,
      spread,
      quoteAgeSeconds: quoteAge,
      spreadToATR
    };
  }

  return {
    passed: true,
    bid,
    ask,
    spread,
    quoteAgeSeconds: quoteAge,
    spreadToATR
  };
}

// Check that the latest candle has actually closed and is recent.
function validateCandle(candle, interval) {
  const openTime = new Date(candle.openTime).getTime();

  if (!Number.isFinite(openTime)) {
    return {
      passed: false,
      reason: "Candle timestamp is invalid."
    };
  }

  if (candle.isOpen !== false) {
    return {
      passed: false,
      reason: "Latest candle is not confirmed closed."
    };
  }

  const duration = intervalMilliseconds(interval);
  const closeTime = openTime + duration;
  const ageSeconds = (Date.now() - closeTime) / 1000;

  if (ageSeconds < 0) {
    return {
      passed: false,
      reason: "Candle close time is in the future."
    };
  }

  if (ageSeconds > (duration / 1000) * 3) {
    return {
      passed: false,
      reason: "Latest closed candle is too old."
    };
  }

  return {
    passed: true,
    candleCloseTime: new Date(closeTime).toISOString(),
    candleAgeSeconds: ageSeconds
  };
}

async function saveValidatedSignal(env, record) {
  if (!env.TRADING_STORAGE) {
    return {
      saved: false,
      duplicate: false,
      reason: "KV binding TRADING_STORAGE is missing."
    };
  }

  const candlePart = encodeURIComponent(record.candle.openTime);
  const duplicateKey =
    `signal:${record.symbol}:${record.interval}:${candlePart}:${record.signal}`;

  const existing = await env.TRADING_STORAGE.get(duplicateKey);

  if (existing) {
    return {
      saved: false,
      duplicate: true,
      reason: "This signal was already recorded for this candle."
    };
  }

  // KV is eventually consistent; this is duplicate protection,
  // not an atomic lock against simultaneous requests.
  await env.TRADING_STORAGE.put(
    duplicateKey,
    JSON.stringify({
      symbol: record.symbol,
      interval: record.interval,
      signal: record.signal,
      candleOpenTime: record.candle.openTime
    }),
    { expirationTtl: DUPLICATE_TTL_SECONDS }
  );

  const historyKey =
    `history:${String(Date.now()).padStart(13, "0")}:${crypto.randomUUID()}`;

  await env.TRADING_STORAGE.put(
    historyKey,
    JSON.stringify(record),
    { expirationTtl: HISTORY_TTL_SECONDS }
  );

  return {
    saved: true,
    duplicate: false,
    historyKey
  };
}

async function readHistory(env, requestedLimit) {
  if (!env.TRADING_STORAGE) {
    throw new Error("KV binding TRADING_STORAGE is missing.");
  }

  const limit = Math.max(1, Math.min(requestedLimit, 100));

  const listing = await env.TRADING_STORAGE.list({
    prefix: "history:",
    limit
  });

  const records = await Promise.all(
    listing.keys.map(async item => {
      const value = await env.TRADING_STORAGE.get(item.name);

      if (!value) return null;

      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    })
  );

  return {
    count: records.filter(Boolean).length,
    records: records
      .filter(Boolean)
      .sort((a, b) =>
        new Date(b.recordedAt).getTime() -
        new Date(a.recordedAt).getTime()
      ),
    listMayBeIncomplete: listing.list_complete === false
  };
}

async function validateMarket(env, symbol, interval, quotesOverride = null) {
  const [quotes, bars] = await Promise.all([
    quotesOverride ? Promise.resolve(quotesOverride) : getQuotes(),
    getCandles(symbol, interval, 100)
  ]);

  const analysis = analyzeMarket(bars);

  if (analysis.status !== "success") {
    return {
      status: "insufficient_data",
      symbol,
      interval,
      analysis
    };
  }

  const quote = quotes[symbol] || null;

  const quoteCheck = validateQuote(
    quote,
    analysis.indicators.atr
  );

  const candleCheck = validateCandle(
    analysis.candle,
    interval
  );

  const checksPassed =
    quoteCheck.passed && candleCheck.passed;

  let finalSignal = analysis.signal;
  let reason = analysis.reason;

  if (!quoteCheck.passed) {
    finalSignal = "NO TRADE";
    reason = quoteCheck.reason;
  } else if (!candleCheck.passed) {
    finalSignal = "NO TRADE";
    reason = candleCheck.reason;
  }

  const result = {
    status: "success",
    symbol,
    interval,
    provider: "BiQuote",
    signal: finalSignal,
    originalAnalysisSignal: analysis.signal,
    reason,
    validation: {
      passed: checksPassed,
      quote: quoteCheck,
      candle: candleCheck,
      rules: {
        maxQuoteAgeSeconds: MAX_QUOTE_AGE_SECONDS,
        maxSpreadToATR: MAX_SPREAD_TO_ATR
      }
    },
    indicators: analysis.indicators,
    candle: analysis.candle,
    candlesUsed: analysis.candlesUsed,
    received_at: new Date().toISOString(),
    trading: "Disabled",
    automaticAlerts: "Scheduled Cron scan only"
  };

  if (finalSignal === "BUY" || finalSignal === "SELL") {
    // Indicative entry uses the executable side of the quote.
    const entry = finalSignal === "BUY"
      ? quoteCheck.ask
      : quoteCheck.bid;

    const stopDistance = analysis.indicators.atr * 1.5;

    const stopLoss = finalSignal === "BUY"
      ? entry - stopDistance
      : entry + stopDistance;

    const target1 = finalSignal === "BUY"
      ? entry + stopDistance * 1.5
      : entry - stopDistance * 1.5;

    const target2 = finalSignal === "BUY"
      ? entry + stopDistance * 2
      : entry - stopDistance * 2;

    result.tradePlan = {
      entry,
      stopLoss,
      target1_RR_1_5: target1,
      target2_RR_2: target2,
      riskDistance: stopDistance,
      entrySide: finalSignal === "BUY" ? "Ask" : "Bid",
      stopMethod: "ATR x 1.5",
      note: "Indicative quote-based levels; slippage and execution may differ."
    };

    const record = {
      symbol,
      interval,
      signal: finalSignal,
      reason,
      candle: analysis.candle,
      indicators: analysis.indicators,
      quote: {
        bid: quoteCheck.bid,
        ask: quoteCheck.ask,
        spread: quoteCheck.spread,
        quoteAgeSeconds: quoteCheck.quoteAgeSeconds
      },
      tradePlan: result.tradePlan,
      recordedAt: new Date().toISOString(),
      mode: "Paper monitoring only"
    };

    result.storage = await saveValidatedSignal(env, record);
  }

  return result;
}

const TELEGRAM_API = "https://api.telegram.org";
const SCAN_STATUS_KEY = "scheduler:last";
const SCAN_LOCK_KEY = "scheduler:lock";
const SCAN_LOCK_SECONDS = 55;

// Return only timeframes whose candle boundary has just arrived (UTC).
function getDueTimeframes(date = new Date()) {
  const minute = date.getUTCMinutes();
  return TIMEFRAMES.filter(interval => {
    const minutes = Number(interval.replace("m", ""));
    return minute % minutes === 0;
  });
}

function formatTelegramAlert(record) {
  const plan = record.tradePlan || {};
  const quote = record.quote || {};
  const indicators = record.indicators || {};
  const direction = record.signal === "BUY" ? "🟢 BUY" : "🔴 SELL";

  return [
    "🚨 TRADING AUTOMATION — NEW VALIDATED SIGNAL",
    "",
    `${direction} | ${record.symbol} | ${record.interval}`,
    `Entry: ${Number(plan.entry).toFixed(5)}`,
    `Stop Loss: ${Number(plan.stopLoss).toFixed(5)}`,
    `Target 1 (RR 1:1.5): ${Number(plan.target1_RR_1_5).toFixed(5)}`,
    `Target 2 (RR 1:2): ${Number(plan.target2_RR_2).toFixed(5)}`,
    "",
    `Bid / Ask: ${quote.bid} / ${quote.ask}`,
    `Spread: ${quote.spread}`,
    `RSI: ${Number(indicators.rsi).toFixed(2)}`,
    `EMA 20 / 50: ${Number(indicators.ema20).toFixed(5)} / ${Number(indicators.ema50).toFixed(5)}`,
    `ATR: ${Number(indicators.atr).toFixed(5)}`,
    `Candle close: ${record.candle?.openTime || "N/A"}`,
    "",
    "Mode: PAPER MONITORING ONLY",
    "No order was placed. Levels are indicative; execution/slippage may differ.",
    "Validate manually before considering any trade."
  ].join("\n");
}

async function sendTelegramAlert(env, record) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return {
      sent: false,
      reason: "Telegram bot token or chat ID is missing."
    };
  }

  const response = await fetch(
    `${TELEGRAM_API}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text: formatTelegramAlert(record),
        disable_web_page_preview: true
      })
    }
  );

  let result;
  try {
    result = await response.json();
  } catch {
    result = null;
  }

  if (!response.ok || !result?.ok) {
    return {
      sent: false,
      reason: result?.description || `Telegram HTTP ${response.status}`
    };
  }

  return {
    sent: true,
    messageId: result.result?.message_id ?? null
  };
}

async function writeScanStatus(env, status) {
  if (!env.TRADING_STORAGE) return;
  await env.TRADING_STORAGE.put(
    SCAN_STATUS_KEY,
    JSON.stringify(status),
    { expirationTtl: 7 * 24 * 60 * 60 }
  );
}

async function runScheduledScan(env, scheduledTime = Date.now()) {
  const startedAt = new Date(scheduledTime);
  const status = {
    status: "running",
    startedAt: startedAt.toISOString(),
    timezone: "UTC",
    dueTimeframes: getDueTimeframes(startedAt),
    checked: 0,
    signals: 0,
    alertsSent: 0,
    duplicates: 0,
    rejected: 0,
    errors: []
  };

  if (!env.TRADING_STORAGE) {
    status.status = "error";
    status.errors.push("TRADING_STORAGE KV binding is missing.");
    return status;
  }

  // KV locks are best-effort only because Cloudflare KV is eventually consistent.
  const existingLock = await env.TRADING_STORAGE.get(SCAN_LOCK_KEY);
  if (existingLock) {
    status.status = "skipped";
    status.reason = "A recent scheduled scan appears to be running.";
    return status;
  }

  await env.TRADING_STORAGE.put(
    SCAN_LOCK_KEY,
    startedAt.toISOString(),
    { expirationTtl: SCAN_LOCK_SECONDS }
  );

  try {
    const quotes = await getQuotes();

    for (const interval of status.dueTimeframes) {
      for (const symbol of MARKETS) {
        status.checked += 1;

        try {
          const result = await validateMarket(env, symbol, interval, quotes);

          if (result.status !== "success") {
            status.rejected += 1;
            status.errors.push({
              symbol,
              interval,
              reason: result.analysis?.message || "Insufficient market data."
            });
            continue;
          }

          if (result.signal !== "BUY" && result.signal !== "SELL") {
            status.rejected += 1;
            continue;
          }

          if (!result.validation?.passed) {
            status.rejected += 1;
            continue;
          }

          if (result.storage?.duplicate) {
            status.duplicates += 1;
            continue;
          }

          if (!result.storage?.saved) {
            status.rejected += 1;
            status.errors.push({
              symbol,
              interval,
              reason: result.storage?.reason || "Signal could not be saved; alert suppressed."
            });
            continue;
          }

          status.signals += 1;

          const record = {
            symbol,
            interval,
            signal: result.signal,
            reason: result.reason,
            candle: result.candle,
            indicators: result.indicators,
            quote: {
              bid: result.validation.quote.bid,
              ask: result.validation.quote.ask,
              spread: result.validation.quote.spread,
              quoteAgeSeconds: result.validation.quote.quoteAgeSeconds
            },
            tradePlan: result.tradePlan,
            recordedAt: result.received_at,
            mode: "Paper monitoring only"
          };

          const alert = await sendTelegramAlert(env, record);

          if (alert.sent) {
            status.alertsSent += 1;
          } else {
            status.errors.push({
              symbol,
              interval,
              reason: `Signal saved but Telegram alert failed: ${alert.reason}`
            });
          }
        } catch (error) {
          status.rejected += 1;
          status.errors.push({
            symbol,
            interval,
            reason: error?.message || String(error)
          });
        }
      }
    }

    status.status = status.errors.length > 0 ? "completed_with_warnings" : "completed";
    status.finishedAt = new Date().toISOString();
    await writeScanStatus(env, status);
    return status;
  } catch (error) {
    status.status = "error";
    status.finishedAt = new Date().toISOString();
    status.errors.push(error?.message || String(error));
    await writeScanStatus(env, status);
    return status;
  } finally {
    await env.TRADING_STORAGE.delete(SCAN_LOCK_KEY).catch(() => {});
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (request.method !== "GET") {
      return json({
        status: "error",
        message: "Only GET requests are supported."
      }, 405);
    }

    try {
      if (path === "/" || path === "/health") {
        return json({
          status: "online",
          project: "Trading Automation",
          provider: "BiQuote",
          markets: MARKETS,
          timeframes: TIMEFRAMES,
          kvConfigured: Boolean(env.TRADING_STORAGE),
          mode: "Market monitoring only",
          trading: "Disabled",
          automaticAlerts: "Scheduled Cron scan only"
        });
      }

      if (path === "/kv-test") {
        if (!env.TRADING_STORAGE) {
          return json({
            status: "error",
            message: "TRADING_STORAGE KV binding is missing."
          }, 500);
        }

        const testKey = `kv-test:${crypto.randomUUID()}`;
        const testValue = `Trading Automation KV test ${Date.now()}`;

        await env.TRADING_STORAGE.put(
          testKey,
          testValue,
          { expirationTtl: 60 }
        );

        const readValue = await env.TRADING_STORAGE.get(testKey);
        await env.TRADING_STORAGE.delete(testKey);

        if (readValue !== testValue) {
          return json({
            status: "error",
            message: "KV write/read verification failed."
          }, 500);
        }

        return json({
          status: "success",
          message: "KV Storage write, read and delete test passed.",
          binding: "TRADING_STORAGE"
        });
      }

      if (path === "/test-telegram") {
        if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
          return json({
            status: "error",
            message: "Telegram credentials missing."
          }, 500);
        }

        const response = await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              chat_id: env.TELEGRAM_CHAT_ID,
              text: "Trading Automation connected successfully! Telegram alerts are working."
            })
          }
        );

        const result = await response.json();

        return json(result, response.ok ? 200 : 502);
      }

      if (path === "/quotes") {
        const quotes = await getQuotes();

        return json({
          status: "success",
          provider: "BiQuote",
          data: quotes,
          received_at: new Date().toISOString()
        });
      }

      if (path === "/quote") {
        const symbol = url.searchParams.get("symbol");

        if (!MARKETS.includes(symbol)) {
          return json({
            status: "error",
            message: "Invalid market symbol",
            allowed: MARKETS
          }, 400);
        }

        const quotes = await getQuotes();

        return json({
          status: "success",
          data: quotes[symbol] || null,
          received_at: new Date().toISOString()
        });
      }

      if (path === "/analysis" || path === "/validate") {
        const symbol = url.searchParams.get("symbol") || "XAUUSD";
        const interval = url.searchParams.get("interval") || "5m";

        if (!MARKETS.includes(symbol)) {
          return json({
            status: "error",
            message: "Invalid market symbol",
            allowed: MARKETS
          }, 400);
        }

        if (!TIMEFRAMES.includes(interval)) {
          return json({
            status: "error",
            message: "Invalid timeframe",
            allowed: TIMEFRAMES
          }, 400);
        }

        if (path === "/analysis") {
          const bars = await getCandles(symbol, interval, 100);
          const analysis = analyzeMarket(bars);

          return json({
            symbol,
            interval,
            provider: "BiQuote",
            analysis,
            received_at: new Date().toISOString(),
            trading: "Disabled"
          });
        }

        const result = await validateMarket(env, symbol, interval);
        return json(result);
      }

      if (path === "/scan-status") {
        if (!env.TRADING_STORAGE) {
          return json({
            status: "error",
            message: "TRADING_STORAGE KV binding is missing."
          }, 500);
        }

        const lastScan = await env.TRADING_STORAGE.get(SCAN_STATUS_KEY);
        return json({
          status: "success",
          scheduler: "Cloudflare Cron",
          expectedFrequency: "Every minute",
          timezone: "UTC",
          lastScan: lastScan ? JSON.parse(lastScan) : null,
          trading: "Disabled",
          mode: "Paper monitoring only"
        });
      }

      if (path === "/history") {
        const requestedLimit = Number(
          url.searchParams.get("limit") || 20
        );

        const limit = Number.isFinite(requestedLimit)
          ? Math.max(1, Math.min(requestedLimit, 100))
          : 20;

        const history = await readHistory(env, limit);

        return json({
          status: "success",
          provider: "BiQuote",
          ...history,
          note: "Stored validated signals only. This is not a verified win/loss record."
        });
      }

      if (path === "/candles") {
        const symbol = url.searchParams.get("symbol") || "XAUUSD";
        const interval = url.searchParams.get("interval") || "1m";

        const requestedLimit = Number(
          url.searchParams.get("limit") || 100
        );

        const limit = Math.max(
          5,
          Math.min(
            Number.isFinite(requestedLimit) ? requestedLimit : 100,
            100
          )
        );

        if (!MARKETS.includes(symbol)) {
          return json({
            status: "error",
            message: "Invalid market symbol",
            allowed: MARKETS
          }, 400);
        }

        if (!TIMEFRAMES.includes(interval)) {
          return json({
            status: "error",
            message: "Invalid timeframe",
            allowed: TIMEFRAMES
          }, 400);
        }

        const bars = await getCandles(symbol, interval, limit);

        return json({
          status: "success",
          symbol,
          interval,
          count: bars.length,
          bars,
          provider: "BiQuote",
          received_at: new Date().toISOString()
        });
      }

      return json({
        status: "error",
        message: "Endpoint not found",
        available: [
          "/health",
          "/kv-test",
          "/quotes",
          "/quote?symbol=XAUUSD",
          "/candles?symbol=XAUUSD&interval=1m&limit=50",
          "/analysis?symbol=XAUUSD&interval=5m",
          "/validate?symbol=XAUUSD&interval=5m",
          "/history?limit=20",
          "/scan-status",
          "/test-telegram"
        ]
      }, 404);

    } catch (error) {
      return json({
        status: "error",
        message: "Request failed",
        details: error.message,
        time: new Date().toISOString()
      }, 502);
    }
  },

  async scheduled(controller, env, ctx) {
    const task = runScheduledScan(env, controller?.scheduledTime || Date.now());
    if (ctx?.waitUntil) {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  }
};
