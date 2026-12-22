export default {
  async fetch(request, env, ctx) {
    return Response.json({
      status: "online",
      project: "Trading Automation",
      markets: ["BTC", "XAUUSD", "USTECH", "US30"],
      timeframes: ["1m", "2m", "3m", "5m", "10m", "15m"],
      message: "Worker deployed successfully"
    });
  }
};
