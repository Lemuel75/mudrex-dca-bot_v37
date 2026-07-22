# Mudrex Trading Console

A Mudrex Futures dashboard with DCA/Grid bots, live INR/USDT trading,
positions, orders, and P&L history.

**Stack: plain Node.js + one HTML file. Zero npm dependencies, no build
step, no framework.** The whole app is 6 files:

```
server.js         Node http server + JSON API (no Express, no framework)
lib.js            Mudrex API client + bot engine
public/index.html Entire frontend — HTML, CSS, JS in one file
worker.js         Optional second tick pinger — no longer required, see below
package.json      Metadata only — dependencies: {}
Dockerfile        Trivial, no build step
```

This used to be a React + TanStack Start + Vite + Tailwind + Radix/shadcn
app with 100+ files and a Cloudflare-Workers-flavored build pipeline. None
of that was doing anything a plain server + one HTML page couldn't: the UI
is a handful of polling tables, a form, and a couple of buttons. Dropping
the framework means:

- `npm install` is instant (there's nothing to install)
- no build step — edit `public/index.html` and refresh
- no CSS ever fails to load, because there's no separate CSS file to 404 —
  it's inlined in the page
- runs identically everywhere: Render, Railway, a Raspberry Pi, `node server.js`
  on your laptop

## Run locally

```
node server.js
```

Opens on `http://localhost:3000`. Set `MUDREX_API_SECRET` as an env var, or
paste it into the "Connect to Mudrex" box in the UI (runtime-only, not
persisted — the env var is the source of truth across restarts).

## Deploying

Create **two services** from the same repo/image:

1. **Web** — runs the dashboard + `/api/public/tick` endpoint.
   Start command: `node server.js`.
   Env: `MUDREX_API_SECRET`, `TICK_SECRET`.
2. **Worker** — pings the tick endpoint every 30s so bots advance with no
   browser open.
   Start command: `node worker.js`.
   Env: `TICK_URL` (e.g. `https://<your-web-service>/api/public/tick`) and
   `TICK_SECRET` (must match the web service's value).

### Render

"New > Blueprint", pointing at `render.yaml` — defines both services, a
persistent disk for bot state, and marks the secrets for you to fill in
from the dashboard.

### Railway

Create a project from the repo — Railway auto-detects the `Dockerfile` via
`railway.json`. Add a second service from the same repo for the worker and
override its start command to `node worker.js`.

### Without Docker

Both platforms also support a native Node runtime directly — since there's
no build step, just set the start command to `node server.js` (or
`node worker.js` for the worker). No build command needed at all.

## Bot state

**The web service now ticks its own bots automatically every 30s** (see
`SELF_TICK_MS` below) — you do **not** need to deploy `worker.js` or set up
`TICK_URL`/`TICK_SECRET` just to get bots running. That second service is
only useful if you later scale to multiple instances and want ticks to keep
firing from an independent process. Set `SELF_TICK_MS=0` to disable the
built-in ticker if you'd rather rely solely on an external one.

Bots and their logs persist to `./data/bots.json` (falls back to
`/tmp/mudrex-bots/bots.json` if `./data` isn't writable). Attach a
persistent volume/disk at `./data` (Render Disks, Railway Volumes) for
durable state across deploys.

## API

All under `/api`:

| Route | Method | Notes |
|---|---|---|
| `/status` | GET | connection status |
| `/connect` | POST | `{ secret }` runtime override |
| `/wallet?currency=` | GET | spot + futures balances |
| `/assets?currency=&limit=` | GET | market list |
| `/positions?currency=` | GET | open positions |
| `/positions/:id/close` | POST | close a position |
| `/positions/history?currency=` | GET | closed positions |
| `/orders/open?currency=` | GET | open orders |
| `/orders/:id/cancel` | POST | `{ currency }` |
| `/orders/history?currency=` | GET | order history |
| `/bots` | GET / POST | list / create |
| `/bots/:id` | DELETE | delete |
| `/bots/:id/start` `/bots/:id/stop` | POST | |
| `/tick` | POST | manual tick from the UI |
| `/public/tick` | POST | header `x-tick-secret`, called by `worker.js` |
