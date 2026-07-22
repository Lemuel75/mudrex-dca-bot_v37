// Standalone tick worker. Pings the web service's /api/public/tick every
// 30s so bots keep advancing even with no browser open. Zero dependencies.
//
// Env vars:
//   TICK_URL    e.g. https://your-app.onrender.com/api/public/tick
//   TICK_SECRET must match the web service's TICK_SECRET
//   INTERVAL_MS optional, default 30000

const TICK_URL = process.env.TICK_URL;
const TICK_SECRET = process.env.TICK_SECRET;
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 30_000);

if (!TICK_URL || !TICK_SECRET) {
  console.error("worker.js: TICK_URL and TICK_SECRET env vars are required");
  process.exit(1);
}

async function tick() {
  try {
    const res = await fetch(TICK_URL, { method: "POST", headers: { "x-tick-secret": TICK_SECRET } });
    const body = await res.text();
    console.log(`[${new Date().toISOString()}] ${res.status} ${body}`);
  } catch (e) {
    console.error(`[${new Date().toISOString()}] tick failed: ${e.message}`);
  }
}

tick();
setInterval(tick, INTERVAL_MS);
