// Mudrex Trading Console — server. Plain Node.js `http`, zero npm
// dependencies, no build step. Run with: node server.js
//
// Serves:
//   GET  /health                     -> liveness check, always 200 (no deps, no auth)
//   GET  /                          -> public/index.html (the whole UI)
//   GET  /api/status                -> connection status
//   POST /api/connect               -> { secret } runtime override
//   GET  /api/wallet?currency=
//   GET  /api/assets?currency=&limit=
//   GET  /api/klines?symbol=&aggregation=&bars=  -> candles for the live chart
//   GET  /api/positions?currency=
//   GET  /api/orders/open?currency=
//   GET  /api/orders/history?currency=
//   GET  /api/positions/history?currency=
//   POST /api/positions/:id/close
//   POST /api/orders/:id/cancel     -> { currency }
//   GET  /api/bots
//   POST /api/bots                  -> create
//   DELETE /api/bots/:id
//   POST /api/bots/:id/start
//   POST /api/bots/:id/stop
//   POST /api/tick                  -> manual tick (from the UI)
//   POST /api/public/tick           -> external cron tick, header x-tick-secret

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const {
  MudrexError,
  getMudrex,
  listBots,
  createBot,
  deleteBot,
  setStatus,
  tickAllRunning,
} = require("./lib");

const PORT = Number(process.env.PORT || 3000);
const INDEX_HTML = fs.readFileSync(path.join(__dirname, "public", "index.html"));

function mask(secret) {
  if (!secret) return null;
  if (secret.length <= 8) return "••••••••";
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string" && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, { "content-type": isJson ? "application/json" : "text/html; charset=utf-8", ...headers });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) req.destroy(); // 1MB guard
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function handleApi(req, res, url) {
  const client = getMudrex();
  const currency = url.searchParams.get("currency") === "USDT" ? "USDT" : "INR";
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]

  try {
    // ---- status / connect ----
    if (parts[1] === "status" && req.method === "GET") {
      if (!client.apiSecret) return send(res, 200, { connected: false, masked: null, error: "MUDREX_API_SECRET not set" });
      try {
        const funds = await client.getFuturesFunds("INR");
        return send(res, 200, {
          connected: true,
          masked: mask(client.apiSecret),
          inrBalance: Number(funds.available_balance ?? funds.balance ?? 0),
        });
      } catch (e) {
        return send(res, 200, { connected: false, masked: mask(client.apiSecret), error: e.message });
      }
    }

    if (parts[1] === "connect" && req.method === "POST") {
      const { secret } = await readJsonBody(req);
      if (!secret || secret.length < 10) return send(res, 400, { ok: false, error: "Secret looks too short" });
      client.setSecret(secret);
      try {
        await client.getFuturesFunds("INR");
        return send(res, 200, { ok: true, masked: mask(secret) });
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message });
      }
    }

    // ---- wallet / market ----
    if (parts[1] === "wallet" && req.method === "GET") {
      const [spot, futures] = await Promise.all([
        client.getSpotFunds(currency).catch((e) => ({ error: e.message })),
        client.getFuturesFunds(currency).catch((e) => ({ error: e.message })),
      ]);
      return send(res, 200, { spot, futures, currency });
    }

    if (parts[1] === "assets" && req.method === "GET") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      return send(res, 200, await client.listFutures({ sort: "popularity", order: "desc", limit, trade_currency: currency }));
    }

    // ---- klines (public, no auth, no trade_currency — always USDT-quoted) ----
    if (parts[1] === "klines" && req.method === "GET") {
      const symbol = (url.searchParams.get("symbol") || "BTCUSDT").toUpperCase();
      const aggregation = url.searchParams.get("aggregation") || "1m";
      const bars = Math.min(1440, Math.max(10, Number(url.searchParams.get("bars")) || 200));
      const barSeconds = { "1m": 60, "5t": 300, "15t": 900, "1h": 3600, "4h": 14400, "1d": 86400 }[aggregation] || 60;
      const endTime = Math.floor(Date.now() / 1000);
      const startTime = endTime - bars * barSeconds;
      // Convert BTCUSDT -> BTC/USDT for the kline endpoint's <base>/<quote> format.
      const asset = symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;
      const data = await client.getKlines(asset, aggregation, startTime, endTime);
      const key = asset.toLowerCase();
      const candles = (data.asset_ticks && data.asset_ticks[key]) || [];
      return send(res, 200, {
        symbol,
        aggregation,
        candles: candles.map(([t, o, h, l, c, v]) => ({ time: t, open: o, high: h, low: l, close: c, volume: v })),
      });
    }

    // ---- positions / orders ----
    if (parts[1] === "positions" && parts[2] === "history" && req.method === "GET") {
      return send(res, 200, await client.getPositionHistory(currency));
    }
    if (parts[1] === "positions" && parts[3] === "close" && req.method === "POST") {
      return send(res, 200, await client.closePosition(parts[2]));
    }
    if (parts[1] === "positions" && req.method === "GET") {
      return send(res, 200, await client.getOpenPositions(currency));
    }

    if (parts[1] === "orders" && parts[2] === "open" && req.method === "GET") {
      return send(res, 200, await client.getOpenOrders(currency));
    }
    if (parts[1] === "orders" && parts[2] === "history" && req.method === "GET") {
      return send(res, 200, await client.getOrderHistory(currency));
    }
    if (parts[1] === "orders" && parts[3] === "cancel" && req.method === "POST") {
      return send(res, 200, await client.cancelOrder(parts[2]));
    }

    // ---- bots ----
    if (parts[1] === "bots" && parts.length === 2 && req.method === "GET") {
      return send(res, 200, listBots());
    }
    if (parts[1] === "bots" && parts.length === 2 && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.symbol || !body.strategy) return send(res, 400, { error: "symbol and strategy are required" });
      return send(res, 200, await createBot(body));
    }
    if (parts[1] === "bots" && parts.length === 3 && req.method === "DELETE") {
      await deleteBot(parts[2]);
      return send(res, 200, { ok: true });
    }
    if (parts[1] === "bots" && parts[3] === "start" && req.method === "POST") {
      return send(res, 200, await setStatus(parts[2], "RUNNING", "Started"));
    }
    if (parts[1] === "bots" && parts[3] === "stop" && req.method === "POST") {
      return send(res, 200, await setStatus(parts[2], "STOPPED", "Stopped"));
    }

    // ---- tick ----
    if (parts[1] === "tick" && req.method === "POST") {
      return send(res, 200, await tickAllRunning());
    }
    if (parts[1] === "public" && parts[2] === "tick" && req.method === "POST") {
      const expected = process.env.TICK_SECRET;
      if (!expected) return send(res, 500, "TICK_SECRET not set");
      if (req.headers["x-tick-secret"] !== expected) return send(res, 401, "unauthorized");
      const result = await tickAllRunning();
      return send(res, 200, { ok: true, ...result, at: new Date().toISOString() });
    }

    // ---- AI preset (Gemini or Groq — the API key is supplied per-request
    // from the browser and is never stored server-side) ----
    if (parts[1] === "ai" && parts[2] === "preset" && req.method === "POST") {
      const body = await readJsonBody(req);
      const { provider, apiKey, model, strategy, symbol, side, risk } = body;
      if (!apiKey) return send(res, 400, { error: "Paste a Gemini or Groq API key first" });
      if (provider !== "gemini" && provider !== "groq") return send(res, 400, { error: "provider must be 'gemini' or 'groq'" });

      const sym = (symbol || "BTCUSDT").toUpperCase();
      const asset = sym.endsWith("USDT") ? `${sym.slice(0, -4)}/USDT` : sym;
      let stats = null;
      try {
        const end = Math.floor(Date.now() / 1000);
        const start = end - 48 * 3600;
        const kl = await client.getKlines(asset, "1h", start, end);
        const candles = (kl.asset_ticks && kl.asset_ticks[asset.toLowerCase()]) || [];
        if (candles.length > 2) {
          const closes = candles.map((c) => c[4]);
          const highs = candles.map((c) => c[2]);
          const lows = candles.map((c) => c[3]);
          const currentPrice = closes[closes.length - 1];
          const rangePct = ((Math.max(...highs) - Math.min(...lows)) / currentPrice) * 100;
          let sumAbs = 0;
          for (let i = 1; i < closes.length; i++) sumAbs += Math.abs((closes[i] - closes[i - 1]) / closes[i - 1]) * 100;
          stats = {
            currentPrice,
            rangePct: +rangePct.toFixed(2),
            avgHourlyMovePct: +(sumAbs / (closes.length - 1)).toFixed(3),
            candleCount: candles.length,
          };
        }
      } catch { /* proceed without stats — the LLM will use general conventions */ }

      const schema = strategy === "GRID"
        ? `{"lowerPrice": number, "upperPrice": number, "gridCount": integer, "amountPerGrid": number, "stopLossPct": number|null, "rationale": string}`
        : `{"baseOrderAmount": number, "safetyOrderAmount": number, "maxSafetyOrders": integer, "priceDeviationPct": number, "takeProfitPct": number, "stopLossPct": number|null, "rationale": string}`;
      const prompt = `You tune parameters for a Mudrex ${strategy} trading bot.
Symbol: ${sym}. Side: ${side || "LONG"}. Risk profile: ${risk || "optimal"}.
${stats ? `Recent market stats over the last ${stats.candleCount} hourly candles: current price ${stats.currentPrice}, 48h high-low range ${stats.rangePct}%, average hourly move ${stats.avgHourlyMovePct}%.` : "No recent market stats available — use general crypto-futures conventions for this symbol."}
Reply with STRICT JSON only (no markdown fences, no commentary before or after) matching exactly this shape:
${schema}
Make "conservative" meaningfully smaller/tighter, "aggressive" meaningfully larger/wider, and "optimal" balanced, relative to each other. Prices should be sensible absolute levels near the current price (for GRID). Amounts should be realistic order sizes (hundreds to low-thousands in the account's currency). "rationale" is one short sentence explaining the choice.`;

      try {
        let text;
        if (provider === "gemini") {
          const mdl = model || "gemini-2.0-flash";
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mdl)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json" } }),
          });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error?.message || `Gemini HTTP ${r.status}`);
          text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
        } else {
          const mdl = model || "llama-3.3-70b-versatile";
          const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({
              model: mdl,
              messages: [
                { role: "system", content: "You output strict JSON only. No markdown fences, no commentary." },
                { role: "user", content: prompt },
              ],
              response_format: { type: "json_object" },
            }),
          });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error?.message || `Groq HTTP ${r.status}`);
          text = j.choices?.[0]?.message?.content || "";
        }
        const cleaned = text.replace(/```json|```/gi, "").trim();
        const preset = JSON.parse(cleaned);
        return send(res, 200, { ok: true, preset, stats });
      } catch (e) {
        return send(res, 502, { error: `AI request failed: ${e.message}` });
      }
    }

    return send(res, 404, { error: "not found" });
  } catch (e) {
    const status = e instanceof MudrexError ? 502 : 500;
    return send(res, status, { error: e.message });
  }
}

const server = http.createServer((req, res) => {
  // Every code path below is wrapped so that a single malformed request
  // (e.g. a health-checker or proxy that sends no/blank Host header, which
  // makes `new URL()` throw synchronously) can NEVER take down the whole
  // process. Previously this callback was `async` with no try/catch, so an
  // uncaught synchronous throw here became an unhandled promise rejection —
  // and on Node 15+ that crashes the entire process by default. That is the
  // exact failure mode behind "deploy succeeds, goes Live, but the app never
  // actually appears": the process starts, answers a request or two, then a
  // single odd request kills it, Render restarts the container, and the
  // visitor is stuck on the platform's "waking up" interstitial forever
  // because the process keeps dying moments after each restart.
  Promise.resolve()
    .then(async () => {
      if (req.url === "/health" || req.url === "/healthz") {
        return send(res, 200, { ok: true, uptime: process.uptime() });
      }
      const hostHeader = req.headers.host || "localhost";
      const url = new URL(req.url, `http://${hostHeader}`);
      if (url.pathname.startsWith("/api/")) return handleApi(req, res, url);
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return send(res, 200, INDEX_HTML, { "cache-control": "no-cache" });
      }
      return send(res, 404, { error: "not found" });
    })
    .catch((e) => {
      console.error("Request handler error:", e);
      try {
        if (!res.headersSent) send(res, 400, { error: "bad request" });
        else res.end();
      } catch {
        /* socket may already be gone — nothing more we can do */
      }
    });
});

// Belt-and-braces: even with the try/catch above, never let an unexpected
// error anywhere in the process bring the whole server down. Log it and
// keep serving — a crashed process is what produces the endless Render
// "waking up" placeholder, so staying up is strictly better than dying.
process.on("uncaughtException", (e) => console.error("uncaughtException:", e));
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", e));

const HOST = "0.0.0.0"; // Render's proxy connects over IPv4 — must bind all interfaces, not just localhost.
server.listen(PORT, HOST, () => {
  console.log(`Mudrex Trading Console listening on ${HOST}:${PORT}`);
});

// Self-ticking: don't rely solely on an external worker.js / cron pinging
// /api/public/tick. If that second service was never deployed, or its
// TICK_URL/TICK_SECRET don't match, bots simply never advance — which looks
// exactly like "the ticker isn't running automatically." Since this process
// itself stays alive continuously on a Render web service, it can just tick
// its own bots on a timer. Running the external worker too is harmless and
// still useful (e.g. if you scale to multiple instances) — tickAllRunning()
// is safe to call concurrently thanks to the write-serialization in lib.js.
const SELF_TICK_MS = Number(process.env.SELF_TICK_MS || 30_000);
if (SELF_TICK_MS > 0) {
  setInterval(() => {
    tickAllRunning().catch((e) => console.error("self-tick error:", e.message));
  }, SELF_TICK_MS);
  console.log(`Self-tick enabled: bots advance every ${SELF_TICK_MS / 1000}s with no external worker needed.`);
}
