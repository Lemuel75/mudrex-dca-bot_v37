// Mudrex API client + DCA/Grid bot engine. Pure Node.js, zero dependencies.
//
// Per https://docs.trade.mudrex.com/docs/authentication-rate-limits.md,
// Mudrex uses ONE header: `X-Authentication: <api_secret>`. There is no
// separate API key + secret pair.

const { randomUUID } = require("node:crypto");
const { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } = require("node:fs");
const { join } = require("node:path");

const BASE = "https://trade.mudrex.com/fapi/v1";

class MudrexError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = "MudrexError";
    this.code = code;
    this.status = status;
  }
}

class MudrexClient {
  constructor(apiSecret) {
    this.apiSecret = apiSecret || "";
  }

  setSecret(secret) {
    this.apiSecret = secret;
  }

  async _request(method, path, { query, body, auth = true } = {}) {
    let url = `${BASE}${path}`;
    if (query && Object.keys(query).length) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== false) qs.set(k, v === true ? "" : String(v));
      }
      const str = qs.toString();
      if (str) url += `?${str}`;
    }
    const headers = {};
    if (auth) {
      if (!this.apiSecret) throw new MudrexError("MUDREX_API_SECRET is not configured", "NO_AUTH", 0);
      headers["X-Authentication"] = this.apiSecret;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res;
    try {
      res = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new MudrexError(`Network error: ${e.message}`, "NETWORK", 0);
    }
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new MudrexError(`Non-JSON response (${res.status}): ${text.slice(0, 200)}`, "PARSE", res.status);
    }
    if (!res.ok || json.success === false) {
      const err = (json.errors && json.errors[0]) || {};
      throw new MudrexError(err.text || json.message || `HTTP ${res.status}`, err.code || res.status, res.status);
    }
    return json.data;
  }

  // Wallet
  getSpotFunds(currency = "INR") {
    return this._request("GET", "/wallet/funds", { query: { currency } });
  }
  getFuturesFunds(tradeCurrency = "INR") {
    return this._request("GET", "/futures/funds", { query: { trade_currency: tradeCurrency } });
  }

  // Assets / market
  listFutures(query = {}) {
    return this._request("GET", "/futures", { query });
  }
  getAsset(symbol, tradeCurrency = "INR") {
    return this._request("GET", `/futures/${encodeURIComponent(symbol)}`, {
      query: { is_symbol: true, trade_currency: tradeCurrency },
    });
  }

  // Public market data — historical + latest klines. No auth required.
  // `assets` is a comma-separated list in <BASE>/<QUOTE> form, e.g. "BTC/USDT".
  getKlines(assets, aggregation = "1m", startTime, endTime) {
    return this._request("GET", "/price/kline", {
      auth: false,
      query: { assets, aggregation, start_time: startTime, end_time: endTime },
    });
  }

  // Orders
  createOrder(symbol, payload) {
    return this._request("POST", `/futures/${encodeURIComponent(symbol)}/order`, {
      query: { is_symbol: true },
      body: payload,
    });
  }
  getOpenOrders(tradeCurrency = "INR", limit = 100) {
    return this._request("GET", "/futures/orders", { query: { limit, trade_currency: tradeCurrency } });
  }
  cancelOrder(orderId) {
    return this._request("DELETE", `/futures/orders/${orderId}`);
  }
  getOrderHistory(tradeCurrency = "INR", limit = 50) {
    return this._request("GET", "/futures/orders/history", { query: { limit, trade_currency: tradeCurrency } });
  }

  // Positions
  getOpenPositions(tradeCurrency = "INR") {
    return this._request("GET", "/futures/positions", { query: { trade_currency: tradeCurrency } });
  }
  closePosition(positionId) {
    return this._request("POST", `/futures/positions/${positionId}/close`);
  }
  getPositionHistory(tradeCurrency = "INR", limit = 50) {
    return this._request("GET", "/futures/positions/history", { query: { limit, trade_currency: tradeCurrency } });
  }
}

// Shared server-side singleton. Reads MUDREX_API_SECRET lazily.
let _client = null;
function getMudrex() {
  if (!_client) _client = new MudrexClient(process.env.MUDREX_API_SECRET || "");
  else if (!_client.apiSecret) _client.apiSecret = process.env.MUDREX_API_SECRET || "";
  return _client;
}

// ---------------------------------------------------------------------------
// Bot engine — persists bot configs + logs to ./data/bots.json (or
// /tmp/mudrex-bots/bots.json if ./data isn't writable, e.g. some serverless
// previews). Tick loop is driven externally by either POST /api/public/tick
// or the standalone worker.js script.
//
// Persistence is made robust against the classic "bots flicker every 30s"
// symptom: that happens when one request reads bots.json while another is
// mid-write (worker.js ticks on a timer, the UI can tick manually, and two
// ticks can overlap on a slow network) — a half-written file fails to parse
// and briefly looks like "no bots". Two things fix it:
//   1. Writes are atomic: we write to a temp file and rename() over the
//      real one. rename() is a single atomic filesystem operation, so a
//      concurrent read either sees the whole old file or the whole new
//      file — never a half-written one.
//   2. All read-modify-write bot operations are serialized through an
//      in-process queue, so two ticks (or a tick + a UI action) can never
//      interleave and clobber each other's changes.
// ---------------------------------------------------------------------------

const MAX_LOGS = 300;
const MAX_FILLS = 100;

function dataDir() {
  for (const dir of [join(process.cwd(), "data"), "/tmp/mudrex-bots"]) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ".writable"), "1");
      return dir;
    } catch {
      /* try next */
    }
  }
  return "/tmp";
}
const STATE_FILE = join(dataDir(), "bots.json");
const TMP_FILE = `${STATE_FILE}.tmp`;

// In-memory fallback of the last successfully parsed state. If a read ever
// fails (corrupt/missing file), we serve this instead of silently returning
// an empty list — that's what made the UI look like bots were vanishing.
let lastGood = null;

function readAll() {
  if (!existsSync(STATE_FILE)) return lastGood ?? [];
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    lastGood = parsed;
    return parsed;
  } catch {
    return lastGood ?? [];
  }
}
function writeAll(bots) {
  // Atomic write: write to a temp file, then rename() over the target.
  writeFileSync(TMP_FILE, JSON.stringify(bots, null, 2));
  renameSync(TMP_FILE, STATE_FILE);
  lastGood = bots;
}

// Simple async mutex so concurrent ticks/UI actions never interleave.
let _queue = Promise.resolve();
function withLock(fn) {
  const run = _queue.then(fn, fn);
  _queue = run.catch(() => {});
  return run;
}

function log(bot, level, message) {
  bot.logs.push({ ts: new Date().toISOString(), level, message });
  if (bot.logs.length > MAX_LOGS) bot.logs.splice(0, bot.logs.length - MAX_LOGS);
}
function fill(bot, entry) {
  bot.fills = bot.fills || [];
  bot.fills.push({ ts: new Date().toISOString(), ...entry });
  if (bot.fills.length > MAX_FILLS) bot.fills.splice(0, bot.fills.length - MAX_FILLS);
}

function listBots() {
  return readAll();
}

function defaultOptions(input) {
  const o = input.options || {};
  const num = (v) => (v != null && v !== "" ? Number(v) : null);
  return {
    stopLossPct: num(o.stopLossPct), // per-cycle stop loss (Customize parameters)
    cooldownSec: Number(o.cooldownSec) || 0,
    maxActiveCycles: Number(o.maxActiveCycles) || 1,
    totalTakeProfitPct: num(o.totalTakeProfitPct), // bot-level "Total Take Profit" — stops the whole bot
    totalStopLossPct: num(o.totalStopLossPct), // bot-level "Total Stop Loss" — stops the whole bot
  };
}

function createBot(input) {
  return withLock(() => {
    const bots = readAll();
    const bot = {
      id: randomUUID(),
      name: input.name || `${input.strategy || "DCA"} ${input.symbol || ""}`.trim(),
      createdAt: new Date().toISOString(),
      status: "STOPPED",
      mode: input.mode === "LIVE" ? "LIVE" : "PAPER",
      strategy: input.strategy === "GRID" ? "GRID" : "DCA",
      symbol: (input.symbol || "").toUpperCase(),
      side: input.side || "LONG",
      tradeCurrency: input.tradeCurrency || "INR",
      leverage: Number(input.leverage) || 1,
      dca: input.dca,
      grid: input.grid,
      options: defaultOptions(input),
      state: {
        filledSafetyOrders: 0,
        entryPrice: null,
        quantity: 0,
        orderIds: [],
        gridLevels: null,
        cooldownUntil: null,
        cyclesCompleted: 0,
        realizedPnl: 0,
        realizedPnlAbs: 0,
        lastPrice: null,
      },
      logs: [],
      fills: [],
    };
    log(bot, "info", `Bot created (${bot.mode} mode)`);
    bots.push(bot);
    writeAll(bots);
    return bot;
  });
}

function deleteBot(id) {
  return withLock(() => {
    writeAll(readAll().filter((b) => b.id !== id));
    return { ok: true };
  });
}

function setStatus(id, status, message) {
  return withLock(() => {
    const bots = readAll();
    const bot = bots.find((b) => b.id === id);
    if (!bot) throw new Error("Bot not found");
    bot.status = status;
    if (message) log(bot, status === "ERROR" ? "error" : "info", message);
    writeAll(bots);
    return bot;
  });
}

function resetCycle(bot) {
  bot.state.filledSafetyOrders = 0;
  bot.state.entryPrice = null;
  bot.state.quantity = 0;
  bot.state.orderIds = [];
  bot.state.cooldownUntil = bot.options.cooldownSec
    ? Date.now() + bot.options.cooldownSec * 1000
    : null;
}

async function placeOrder(client, bot, side, qty, price) {
  if (bot.mode === "LIVE") {
    // Confirmed against Mudrex's own "Create new order" docs:
    //   - order_price IS required, even for a MARKET trigger_type — it's
    //     validated against the asset's permissible LONG/SHORT price range.
    //     This was missing entirely before, which would have failed right
    //     after the trigger_type fix with a new "order_price required" error.
    //   - order_type is direction (LONG/SHORT); trigger_type is execution
    //     style (MARKET here, since bots always want immediate execution).
    const order = await client.createOrder(bot.symbol, {
      leverage: String(bot.leverage),
      quantity: String(qty.toFixed(6)),
      order_price: String(price),
      order_type: side,
      trigger_type: "MARKET",
      trade_currency: bot.tradeCurrency,
    });
    const orderId = order.id || order.order_id;
    bot.state.orderIds.push(orderId);
    fill(bot, { side, qty, price, mode: "LIVE", orderId });
    return orderId;
  }
  fill(bot, { side, qty, price, mode: "PAPER", orderId: null });
  return null;
}

// Paper-mode bots should never need a connected Mudrex account just to see
// a price — that was the actual cause of "not even 1 order is placed": every
// tick called the authenticated `getAsset`, which throws NO_AUTH until the
// user pastes a secret, silently killing every paper-mode tick. Live-mode
// bots still use the authenticated price (it's already required to place
// the real order), but paper bots now read the public, no-auth kline feed.
async function getPublicPrice(client, symbol) {
  const asset = symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol;
  const end = Math.floor(Date.now() / 1000);
  const start = end - 10 * 60; // last 10 minutes of 1m candles
  const data = await client.getKlines(asset, "1m", start, end);
  const candles = (data.asset_ticks && data.asset_ticks[asset.toLowerCase()]) || [];
  if (!candles.length) throw new MudrexError(`No public price data for ${symbol}`, "NO_PRICE", 404);
  return Number(candles[candles.length - 1][4]); // last candle's close
}
// LIVE orders must land on an exact multiple of the asset's `quantity_step`
// (its lot size) and clear `min_contract` / `min_notional_value`, or Mudrex
// rejects the order with "quantity not a multiple of the quantity step" —
// exactly what happened. `getAsset` (already called for the LIVE price)
// returns all three, so we fetch it once per tick and reuse it for both.
async function getMarketInfo(bot, client) {
  if (bot.mode === "LIVE") {
    const asset = await client.getAsset(bot.symbol, bot.tradeCurrency);
    return {
      price: Number(asset.price),
      quantityStep: Number(asset.quantity_step) || null,
      minContract: Number(asset.min_contract) || null,
      minNotional: Number(asset.min_notional_value) || null,
    };
  }
  return { price: await getPublicPrice(client, bot.symbol), quantityStep: null, minContract: null, minNotional: null };
}
function roundToStep(qty, step) {
  if (!step || step <= 0) return qty;
  const decimals = (String(step).split(".")[1] || "").length;
  return Number((Math.round(qty / step) * step).toFixed(decimals));
}
// Adjusts a theoretical (amount / price) quantity to something Mudrex will
// actually accept: rounded to the lot size, bumped up to the exchange
// minimum contract size, and bumped up again if it falls below the minimum
// notional value. Paper-mode bots have no exchange metadata to check against
// (and don't need any, since nothing is actually submitted) so this is a
// no-op there.
function adjustQuantity(qty, price, market) {
  if (!market.quantityStep) return qty;
  let q = roundToStep(qty, market.quantityStep);
  if (market.minContract && q < market.minContract) q = roundToStep(market.minContract, market.quantityStep) || market.minContract;
  if (market.minNotional && q * price < market.minNotional) {
    q = roundToStep(market.minNotional / price, market.quantityStep) || market.quantityStep;
    if (market.minContract && q < market.minContract) q = market.minContract;
  }
  return q;
}

async function tickDca(bot) {
  if (!bot.dca) return;
  const client = getMudrex();
  const market = await getMarketInfo(bot, client);
  const price = market.price;
  bot.state.lastTick = new Date().toISOString();
  bot.state.lastPrice = price;

  if (bot.state.cooldownUntil && Date.now() < bot.state.cooldownUntil) {
    log(bot, "info", `Cooling down (${Math.ceil((bot.state.cooldownUntil - Date.now()) / 1000)}s left)`);
    return;
  }

  if (bot.state.entryPrice === null) {
    const qty = adjustQuantity(bot.dca.baseOrderAmount / price, price, market);
    const orderId = await placeOrder(client, bot, bot.side, qty, price);
    bot.state.entryPrice = price;
    bot.state.quantity = qty;
    log(bot, "info", `${bot.mode} BASE ${bot.side} ${qty.toFixed(6)} @ ${price} (${bot.tradeCurrency})${orderId ? ` order ${orderId}` : ""}`);
    return;
  }

  const deviation = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? -1 : 1);

  // Stop loss: force-close the whole cycle on an adverse move past the threshold.
  if (bot.options.stopLossPct && deviation <= -bot.options.stopLossPct) {
    const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
    await placeOrder(client, bot, closeSide, bot.state.quantity, price);
    const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
    const pnlAbs = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
    bot.state.cyclesCompleted++;
    bot.state.realizedPnl += pnlPct;
    bot.state.realizedPnlAbs += pnlAbs;
    log(bot, "error", `${bot.mode} STOP LOSS hit ${pnlPct.toFixed(2)}% (${pnlAbs >= 0 ? "+" : ""}${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — cycle closed`);
    resetCycle(bot);
    return;
  }

  const nextSo = bot.state.filledSafetyOrders + 1;
  if (nextSo <= bot.dca.maxSafetyOrders) {
    const trigger = bot.dca.priceDeviationPct * Math.pow(bot.dca.stepScale, nextSo - 1) * nextSo;
    if (deviation >= trigger) {
      const amount = bot.dca.safetyOrderAmount * Math.pow(bot.dca.volumeScale, nextSo - 1);
      const qty = adjustQuantity(amount / price, price, market);
      const orderId = await placeOrder(client, bot, bot.side, qty, price);
      const newTotal = bot.state.quantity + qty;
      bot.state.entryPrice = (bot.state.entryPrice * bot.state.quantity + price * qty) / newTotal;
      bot.state.quantity = newTotal;
      bot.state.filledSafetyOrders = nextSo;
      log(bot, "info", `${bot.mode} SO#${nextSo} ${qty.toFixed(6)} @ ${price} avg=${bot.state.entryPrice.toFixed(4)}${orderId ? ` order ${orderId}` : ""}`);
    }
  }

  const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
  if (pnlPct >= bot.dca.takeProfitPct && bot.state.quantity > 0) {
    const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
    await placeOrder(client, bot, closeSide, bot.state.quantity, price);
    const pnlAbs = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
    bot.state.cyclesCompleted++;
    bot.state.realizedPnl += pnlPct;
    bot.state.realizedPnlAbs += pnlAbs;
    log(bot, "info", `${bot.mode} TAKE PROFIT hit +${pnlPct.toFixed(2)}% (+${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — cycle reset`);
    resetCycle(bot);
  }
}

function buildGridLevels(grid) {
  const { lowerPrice, upperPrice, gridCount } = grid;
  const step = (upperPrice - lowerPrice) / gridCount;
  const levels = [];
  for (let i = 0; i <= gridCount; i++) {
    levels.push({ price: lowerPrice + step * i, filled: false });
  }
  return levels;
}

async function tickGrid(bot) {
  if (!bot.grid) return;
  const client = getMudrex();
  const market = await getMarketInfo(bot, client);
  const price = market.price;
  bot.state.lastTick = new Date().toISOString();
  bot.state.lastPrice = price;

  if (!bot.state.gridLevels) {
    bot.state.gridLevels = buildGridLevels(bot.grid);
    log(bot, "info", `Grid initialized: ${bot.state.gridLevels.length} levels between ${bot.grid.lowerPrice} and ${bot.grid.upperPrice}`);
  }

  if (price < bot.grid.lowerPrice || price > bot.grid.upperPrice) {
    log(bot, "info", `Price ${price} outside grid range — waiting`);
    return;
  }

  // Per-cycle stop loss: force-close the whole grid position on an adverse move.
  if (bot.options.stopLossPct && bot.state.entryPrice) {
    const deviation = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? -1 : 1);
    if (deviation >= bot.options.stopLossPct) {
      const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
      await placeOrder(client, bot, closeSide, bot.state.quantity, price);
      const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
      const pnlAbs = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
      bot.state.cyclesCompleted++;
      bot.state.realizedPnl += pnlPct;
      bot.state.realizedPnlAbs += pnlAbs;
      log(bot, "error", `${bot.mode} GRID STOP LOSS hit ${pnlPct.toFixed(2)}% (${pnlAbs >= 0 ? "+" : ""}${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — grid reset`);
      bot.state.gridLevels = buildGridLevels(bot.grid);
      bot.state.quantity = 0;
      bot.state.entryPrice = null;
      bot.state.orderIds = [];
      return;
    }
  }

  let filledThisTick = 0;
  for (const level of bot.state.gridLevels) {
    if (level.filled) continue;
    const crossed = bot.side === "LONG" ? price <= level.price : price >= level.price;
    if (!crossed) continue;
    const qtyPerLevel = adjustQuantity(bot.grid.amountPerGrid / level.price, level.price, market);
    const orderId = await placeOrder(client, bot, bot.side, qtyPerLevel, level.price);
    level.filled = true;
    const newTotal = bot.state.quantity + qtyPerLevel;
    bot.state.entryPrice = bot.state.entryPrice === null
      ? level.price
      : (bot.state.entryPrice * bot.state.quantity + level.price * qtyPerLevel) / newTotal;
    bot.state.quantity = newTotal;
    bot.state.orderIds.push(orderId);
    filledThisTick++;
    log(bot, "info", `${bot.mode} GRID fill @ ${level.price.toFixed(4)} qty ${qtyPerLevel.toFixed(6)}${orderId ? ` order ${orderId}` : ""}`);
  }
  if (!filledThisTick) log(bot, "info", `GRID scan price=${price} range=${bot.grid.lowerPrice}-${bot.grid.upperPrice}`);

  const allFilled = bot.state.gridLevels.every((l) => l.filled);
  const takeProfitHit = bot.side === "LONG" ? price >= bot.grid.upperPrice : price <= bot.grid.lowerPrice;
  if (allFilled && takeProfitHit && bot.state.quantity > 0) {
    const closeSide = bot.side === "LONG" ? "SHORT" : "LONG";
    await placeOrder(client, bot, closeSide, bot.state.quantity, price);
    const pnlPct = ((price - bot.state.entryPrice) / bot.state.entryPrice) * 100 * (bot.side === "LONG" ? 1 : -1);
    const pnlAbs = bot.state.quantity * (price - bot.state.entryPrice) * (bot.side === "LONG" ? 1 : -1);
    bot.state.cyclesCompleted++;
    bot.state.realizedPnl += pnlPct;
    bot.state.realizedPnlAbs += pnlAbs;
    log(bot, "info", `${bot.mode} GRID cycle closed +${pnlPct.toFixed(2)}% (+${pnlAbs.toFixed(2)} ${bot.tradeCurrency}) — resetting levels`);
    bot.state.gridLevels = buildGridLevels(bot.grid);
    bot.state.quantity = 0;
    bot.state.entryPrice = null;
    bot.state.orderIds = [];
  }
}

async function tickAllRunning() {
  return withLock(async () => {
    const bots = readAll();
    let ticked = 0;
    let errors = 0;
    for (const bot of bots) {
      if (bot.status !== "RUNNING") continue;
      bot.options = bot.options || defaultOptions({});
      try {
        if (bot.strategy === "DCA") await tickDca(bot);
        else await tickGrid(bot);
        bot.state.lastError = null;
        ticked++;

        // Bot-level "Total Take Profit" / "Total Stop Loss" — distinct from
        // the per-cycle take-profit/stop-loss above: these stop the bot
        // entirely once cumulative realized PnL crosses the threshold.
        if (bot.options.totalTakeProfitPct && bot.state.realizedPnl >= bot.options.totalTakeProfitPct) {
          bot.status = "STOPPED";
          log(bot, "info", `Total take profit reached (+${bot.state.realizedPnl.toFixed(2)}%) — bot stopped`);
        } else if (bot.options.totalStopLossPct && bot.state.realizedPnl <= -bot.options.totalStopLossPct) {
          bot.status = "STOPPED";
          log(bot, "error", `Total stop loss reached (${bot.state.realizedPnl.toFixed(2)}%) — bot stopped`);
        }
      } catch (e) {
        errors++;
        bot.state.lastError = e.message;
        log(bot, "error", `tick failed: ${e instanceof MudrexError ? `${e.code} ${e.message}` : e.message}`);
      }
    }
    writeAll(bots);
    return { ticked, errors, at: new Date().toISOString() };
  });
}

module.exports = {
  MudrexError,
  MudrexClient,
  getMudrex,
  listBots,
  createBot,
  deleteBot,
  setStatus,
  tickAllRunning,
};
