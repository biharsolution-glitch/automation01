
const BASE_URL = "https://biquote.io/api";

const MARKETS = ["BTCUSD", "XAUUSD", "USTEC", "US30"];
const TIMEFRAMES = ["1m", "2m", "3m", "5m", "10m", "15m"];
const NATIVE_INTERVALS = ["1m", "5m", "15m"];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store"
    }
  });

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
      open: group[0].open,
      high: Math.max(...group.map(bar => bar.high)),
      low: Math.min(...group.map(bar => bar.low)),
      close: group[group.length - 1].close,
      volume: group.reduce(
        (sum, bar) => sum + (bar.volume || 0), 0
      ),
      tickVolume: group.reduce(
        (sum, bar) => sum + (bar.tickVolume || 0), 0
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

// EMA calculation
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

// RSI using Wilder smoothing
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

// ATR using Wilder smoothing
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

// Tick-volume-weighted VWAP proxy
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
      Number.isFinite(Number(bar.close)) &&
      Number.isFinite(Number(bar.high)) &&
      Number.isFinite(Number(bar.low)) &&
      Number.isFinite(Number(bar.open))
    )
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

  const closes = closed.map(bar => Number(bar.close));

  const ema20 = calculateEMA(closes, 20);
  const ema50 = calculateEMA(closes, 50);
  const rsi = calculateRSI(closes, 14);
  const atr = calculateATR(closed, 14);
  const vwap = calculateVWAP(closed, 50);

  const last = closed[closed.length - 1];
  const previous = closed[closed.length - 2];

  const entry = Number(last.close);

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
  const risk = stopDistance;

  const stopLoss = signal === "BUY"
    ? entry - stopDistance
    : entry + stopDistance;

  const target15 = signal === "BUY"
    ? entry + risk * 1.5
    : entry - risk * 1.5;

  const target2 = signal === "BUY"
    ? entry + risk * 2
    : entry - risk * 2;

  result.tradePlan = {
    entry,
    stopLoss,
    target1_RR_1_5: target15,
    target2_RR_2: target2,
    riskDistance: risk,
    stopMethod: "ATR x 1.5",
    note: "Indicative analysis levels, not guaranteed execution prices."
  };

  return result;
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

    try {
      if (path === "/" || path === "/health") {
        return json({
          status: "online",
          project: "Trading Automation",
          provider: "BiQuote",
          markets: MARKETS,
          timeframes: TIMEFRAMES,
          mode: "Market monitoring only",
          trading: "Disabled"
        });
      }

      if (path === "/test-telegram") {
        if (!env.TELEGRAM_BOT_TOKEN ||
            !env.TELEGRAM_CHAT_ID) {
          return json({
            status: "error",
            message: "Telegram credentials missing"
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

        return json(await response.json());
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
          data: quotes[symbol] || null
        });
      }

      // Phase 2: Analysis endpoint
      if (path === "/analysis") {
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
          "/quotes",
          "/quote?symbol=XAUUSD",
          "/candles?symbol=XAUUSD&interval=1m&limit=50",
          "/analysis?symbol=XAUUSD&interval=5m",
          "/test-telegram"
        ]
      }, 404);

    } catch (error) {
      return json({
        status: "error",
        message: "Market data request failed",
        details: error.message,
        time: new Date().toISOString()
      }, 502);
    }
  }
};
