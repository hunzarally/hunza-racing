# Hunza Rally — server deploy

Authoritative Node server: clients send inputs only, the server simulates
all 5 cars (humans + bots), decides finishes, awards coins and keeps the
leaderboard. `public/index.html` is served as-is; the game and the
WebSocket share one port.

## Run

```sh
npm install
npm start            # node server.js
node test-server.js  # integration test (temp data file, ephemeral port)
```

Open `http://localhost:3000`. The client connects back to the same host
(`ws://` locally, `wss://` when the page is served over HTTPS).

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP + WebSocket port (hosts like Render/Railway/Fly set this). |
| `DATABASE_URL` | — | **Production persistence (recommended):** Postgres URL (Render Postgres via `render.yaml`, or Neon/Supabase free). Accounts in `hunza_accounts` table; survives restart/redeploy. |
| `DATA_FILE` | `./data.json` | Fallback file persistence when `DATABASE_URL` unset. ⚠ Render free filesystem is ephemeral — coins/leaderboard reset on restart/redeploy. Server logs a warning. |
| `COUNTDOWN_MS` | `3500` | Delay between host `start` and cars moving (matches the client countdown). |
| `TURN_URLS` | — | Optional voice TURN, comma-separated, e.g. `turn:turn.example.com:3478,turns:turn.example.com:5349`. |
| `TURN_USERNAME` | — | TURN username. |
| `TURN_CREDENTIAL` | — | TURN credential/password. |

## Deploy notes

- **One instance only.** Rooms and races live in memory; do not run
  multiple replicas behind a load balancer or players in the "same" room
  land on different servers. One small instance is plenty (60 Hz sim of
  5 cars per room, 20 Hz snapshots).
- **HTTPS/WSS:** put it behind the platform's HTTPS (Render, Railway, Fly,
  or a VPS with Caddy/nginx). Browsers require `wss://` from an HTTPS page;
  the client already picks `wss://` automatically on HTTPS. Voice
  (WebRTC/`getUserMedia`) also requires a secure context.
- **Persistence:** set `DATABASE_URL` (Postgres) in production — see
  `render.yaml` Blueprint (web + database, env wired automatically).
  Without it the server falls back to `data.json` file + startup warning;
  on Render free tier that file is wiped on restart/redeploy.
  Verify after deploy: `GET /health` → `{"ok":true,"store":"postgres"}`.
- **APK:** WebView wrapper must load the deployed HTTPS URL (not bundled
  HTML) with `RECORD_AUDIO` permission — see `APK.md`.
- No build step. Node ≥ 18, dependencies `ws` + `pg`.

## Voice + TURN cost note

Voice is peer-to-peer WebRTC; this server only relays signalling
(`{t:'voice',to,data}` → `{t:'voice',from,data}`, sender seat stamped by
the server) inside **friend/code rooms only** — never in quick-match open
rooms, and voice is **never recorded, stored or logged**.

Most peer connections succeed directly or via free public STUN. When both
players are behind strict NATs, media must be relayed through a TURN
server, and **TURN bandwidth is the one real running cost**: relayed
audio is roughly 30–60 kbps per direction per player, so a 5-player
full-mesh call through TURN can mean ~0.5–1.5 Mbps of relay traffic and
roughly 0.25–0.7 GB per hour of racing. Options:

- **No TURN (default):** free; voice just fails to connect for some
  strict-NAT pairs.
- **Self-host coturn** on a small VPS: fixed monthly cost, you pay for
  its bandwidth; credentials via `TURN_*` env vars above.
- **Hosted TURN** (e.g. Twilio, Metered, Cloudflare Calls): per-GB
  pricing, no server to run; watch usage if voice gets popular.

TURN credentials from the env vars are sent to friend-room players in the
`joined` message (`turn:{urls,username,credential}`, or `null` when not
configured / in quick match). Anyone who joins a friend room can read
them, so use TURN credentials you can rotate, and prefer a TURN service
that supports short-lived credentials if abuse ever appears.

## Protocol summary

Client → server (JSON, `t` = type; non-voice messages ≤ 4 KB, voice
signalling ≤ 64 KB):

- `join{name,code,token,color,pin?}` — no `code` = quick match (open
  room); a `code` creates/joins a friend room. `token` is the account
  identity (server issues one if absent — client should store it);
  optional `pin` is set on first use and required afterwards.
  Joining mid-race only works to reclaim your own seat (see reconnect).
- `ready{ready}`, `setColor{color}` (number `0xRRGGBB` or `"#rrggbb"`).
- `start`, `again`, `weather{weather,tod}` — host only (lowest connected
  seat). Ready flags are a lobby signal; the server does not block the
  host from starting, so gate the Start button in the client if wanted.
- `input{gas,brake,left,right,nitro}` — booleans; the latest input is
  held until replaced. This is the *only* way to move your car.
- `voice{to,data}` — signalling relay, friend rooms only (above).
- `leave` — release your seat immediately.

Server → client:

- `joined{slot,code,token,weather,tod,coins,leaderboard,host,racing,voiceAllowed,turn,...}`
- `lobby{host,names,ready,colors}` — arrays of 5, `null` name = empty seat.
- `start{weather,tod,countdownMs,startAt}`, then 20 Hz
  `snapshot{t:'snapshot',time,cars:[[slot,x,z,a,v,prog,damage,finished]],order,rank}`
  (`finished` is 0/1, `order` = finish order so far, `rank` = current
  standings, all 5 cars always present — empty seats are bots).
- `finished{slot,place,awarded,order,leaderboard}` per finisher,
  `results{order,awards,leaderboard}` when all 5 are done,
  `coins{coins,awarded}` to the player who just earned coins,
  `leaderboard{leaderboard}` broadcast on every award (top 10).
- `weather{weather,tod}`, `voice{from,data}`, `again`, `error{msg}`.

## Rules the server enforces

- **Anti-cheat:** client `state`/`finish` messages are ignored; positions,
  progress and finishes come only from the server simulation (same 12
  control points as the client, centripetal Catmull-Rom, 400 spaced
  points, 3 laps, finish at `prog >= 1200`). Track/physics are an
  approximation of the client's (2D, no elevation), so the client should
  render from snapshots with interpolation rather than simulating locally.
- **Coins** are server-awarded by place (100/70/50/35/25), persisted in
  `data.json` under the player's token, and survive restarts. Bots earn
  nothing. A player who drops out mid-race still gets coins if their
  (bot-driven) car finishes.
- **Reconnect:** a disconnected seat is held 30 s. Rejoin with the same
  `token` + room `code` to reclaim the same slot mid-race; the car is
  bot-driven meanwhile. After 30 s the seat is released.
- **Damage** accrues from barrier/car impacts (0–100) and costs up to
  10% top speed.
- Race safety cap: after 10 minutes unfinished cars are ranked by
  progress (coins only for real finishers).
