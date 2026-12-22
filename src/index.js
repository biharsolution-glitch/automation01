
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Telegram connection test
    if (url.pathname === "/test-telegram") {
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
        return Response.json({
          status: "error",
          message: "Telegram credentials missing"
        }, { status: 500 });
      }

      try {
        const response = await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              chat_id: env.TELEGRAM_CHAT_ID,
              text: "✅ Trading Automation connected successfully! Telegram alerts are working."
            })
          }
        );

        return Response.json(await response.json());
      } catch (error) {
        return Response.json({
          status: "error",
          message: "Telegram connection failed",
          details: error.message
        }, { status: 502 });
      }
    }

    // BTC live price test
    if (url.pathname === "/btc-price") {
      try {
        const response = await fetch(
          "https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT"
        );

        const responseText = await response.text();

        if (!response.ok) {
          return Response.json({
            status: "error",
            message: "BTC data provider unavailable",
            upstream_status: response.status,
            details: responseText
          }, { status: 502 });
        }

        const data = JSON.parse(responseText);

        return Response.json({
          status: "success",
          market: "BTCUSDT",
          price: Number(data.price),
          source: "Binance Spot",
          updated_at: new Date().toISOString()
        });
      } catch (error) {
        return Response.json({
          status: "error",
          message: "BTC price fetch failed",
          details: error.message
        }, { status: 502 });
      }
    }

    // Worker health check
    return Response.json({
      status: "online",
      project: "Trading Automation",
      markets: ["BTC", "XAUUSD", "USTECH", "US30"],
      timeframes: ["1m", "2m", "3m", "5m", "10m", "15m"],
      telegram: "configured"
    });
  }
};
