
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
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            chat_id: env.TELEGRAM_CHAT_ID,
            text: "✅ Trading Automation connected successfully! Telegram alerts are working."
          })
        }
      );

      const result = await response.json();
      return Response.json(result);
    }

    return Response.json({
      status: "online",
      project: "Trading Automation",
      markets: ["BTC", "XAUUSD", "USTECH", "US30"],
      timeframes: ["1m", "2m", "3m", "5m", "10m", "15m"]
    });
  }
};
