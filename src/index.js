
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
      // Health check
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

      // Telegram test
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

      // All market quotes
      if (path === "/quotes") {
        const quotes = await getQuotes();

        return json({
          status: "success",
          provider: "BiQuote",
          data: quotes,
          received_at: new Date().toISOString()
        });
      }

      // Single market quote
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

      // Candles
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

        const bars = await getCandles(
          symbol,
          interval,
          limit
        );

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
