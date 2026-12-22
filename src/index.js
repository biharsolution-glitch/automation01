
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/test-telegram") {
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
        return Response.json({
          status: "error",
          message: "Telegram credentials missing"
        }, { status: 500 });
      }

      const response = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: env.TELEGRAM_CHAT_ID,
            text: "✅ Trading Automation connected successfully!"
          })
        }
      );

      return Response.json(await response.json());
    }

    if (url.pathname === "/btc-price") {
      const response = await fetch(
        "https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT"
      );

      if (!response.ok) {
        return Response.json({
          status: "error",
          message: "BTC data provider unavailable"
        }, { status: 502 });
      }

      const data = await response.json();

      return Response.json({
        status: "success",
        market: "BTCUSDT",
        price: Number(data.price),
        source: "Binance Spot",
        updated_at: new Date().toISOString()
      });
    }

    return Response.json({
      status: "online",
      project: "Trading Automation",
      markets: ["BTC", "XAUUSD", "USTECH", "US30"],
      timeframes: ["1m", "2m", "3m", "5m", "10m", "15m"]
    });
  }
};
