'use strict';
/*
 * Hunza Rally — authoritative server.
 *
 * Clients only send inputs; the server simulates all 5 cars (humans + bots),
 * decides finishes, awards coins and persists accounts in data.json.
 * Client-sent {t:'state'} / {t:'finish'} messages are ignored (anti-cheat).
 *
 * Protocol (JSON over WebSocket, `t` = message type):
 *   in : join{name,code,token,color,pin?}  ready{ready}  start (host)
 *        input{gas,brake,left,right,nitro}  setColor{color}
 *        weather{weather,tod} (host)  voice{to,data}  again (host)  leave
 *   out: joined{slot,code,token,weather,tod,coins,leaderboard,...}
 *        lobby{host,names,ready,colors}  start{weather,tod,countdownMs,startAt}
 *        snapshot{t:'snapshot',time,cars:[[slot,x,z,a,v,prog,damage,finished]],order,rank}
 *        finished{slot,place,awarded,order,leaderboard}  results{order,awards,leaderboard}
 *        leaderboard{leaderboard}  weather{weather,tod}  voice{from,data}
 *        coins{coins,awarded}  again  error{msg}
 *
 * Voice is signalling relay only (same room, friend/code rooms only, never
 * recorded or logged); the server stamps the sender seat as `from`.
 * Optional TURN from env TURN_URLS (comma-separated), TURN_USERNAME,
 * TURN_CREDENTIAL — sent as `turn` in `joined` for friend rooms only.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const N = 400;                 // track points (same as client)
const LAPS = 3;
const FINISH_PROG = LAPS * N;  // 1200
const SEATS = 5;
const STEP = 1 / 60;           // simulation step (s)
const SNAPSHOT_MS = 50;        // 20 Hz snapshots
const HOLD_MS = 30 * 1000;     // reconnect seat hold
const RACE_TIMEOUT_MS = 10 * 60 * 1000;
const COIN_AWARDS = [100, 70, 50, 35, 25]; // by finishing place 1..5
const DEFAULT_COLORS = [0xe5383b, 0x2a7fff, 0xffc227, 0x2fd07a, 0xb45cff];
// Same control points as the client curve (x,z).
const CONTROL_POINTS = [[0, -260], [170, -230], [290, -90], [230, 40], [300, 190],
  [130, 280], [0, 190], [-160, 270], [-300, 130], [-220, -20], [-280, -180], [-140, -270]];

/* ------------------------------------------------------------------ track */
// Centripetal Catmull-Rom (THREE.CatmullRomCurve3 default), closed loop,
// resampled to N equally spaced points like curve.getSpacedPoints(N).
function catmullRomPoint(cp, seg, u) {
  const n = cp.length;
  const p0 = cp[(seg - 1 + n) % n], p1 = cp[seg % n], p2 = cp[(seg + 1) % n], p3 = cp[(seg + 2) % n];
  const knot = (a, b) => Math.max(1e-4, Math.pow(Math.hypot(b[0] - a[0], b[1] - a[1]), 0.5));
  const t0 = 0, t1 = t0 + knot(p0, p1), t2 = t1 + knot(p1, p2), t3 = t2 + knot(p2, p3);
  const t = t1 + (t2 - t1) * u;
  const lerp = (a, b, s) => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];
  const a1 = lerp(p0, p1, (t - t0) / (t1 - t0));
  const a2 = lerp(p1, p2, (t - t1) / (t2 - t1));
  const a3 = lerp(p2, p3, (t - t2) / (t3 - t2));
  const b1 = lerp(a1, a2, (t - t0) / (t2 - t0));
  const b2 = lerp(a2, a3, (t - t1) / (t3 - t1));
  return lerp(b1, b2, (t - t1) / (t2 - t1));
}
function buildTrack() {
  const dense = [];
  for (let seg = 0; seg < CONTROL_POINTS.length; seg++)
    for (let i = 0; i < 200; i++) dense.push(catmullRomPoint(CONTROL_POINTS, seg, i / 200));
  const cum = [0];
  for (let i = 1; i <= dense.length; i++) {
    const a = dense[i - 1], b = dense[i % dense.length];
    cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const total = cum[cum.length - 1], pts = [];
  let j = 0;
  for (let i = 0; i < N; i++) {
    const d = (total * i) / N;
    while (j < dense.length - 1 && cum[j + 1] < d) j++;
    const a = dense[j % dense.length], b = dense[(j + 1) % dense.length];
    const segLen = Math.max(1e-9, cum[j + 1] - cum[j]), s = (d - cum[j]) / segLen;
    pts.push({ x: a[0] + (b[0] - a[0]) * s, z: a[1] + (b[1] - a[1]) * s });
  }
  return { pts, length: total };
}
const TRACK = buildTrack();
const T = TRACK.pts;
function near(x, z) {
  let best = Infinity, idx = 0;
  for (let k = 0; k < N; k++) {
    const d = (T[k].x - x) ** 2 + (T[k].z - z) ** 2;
    if (d < best) { best = d; idx = k; }
  }
  return [idx, Math.sqrt(best)];
}

/* --------------------------------------------------------------- accounts */
function loadAccounts(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && data.accounts) return data.accounts;
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('data file unreadable, starting empty:', e.message);
  }
  return {};
}
function saveAccounts(file, accounts) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ accounts }, null, 1));
    fs.renameSync(tmp, file);
  } catch (e) { console.error('could not save accounts:', e.message); }
}
// Persistent store: Postgres when DATABASE_URL is set (Render Postgres /
// Neon / Supabase), else local data.json file. WARNING: on Render free web
// service the filesystem is ephemeral — without DATABASE_URL (or a paid
// persistent disk via DATA_FILE) coins/leaderboard reset on restart/redeploy.
function createStore(dataFile, databaseUrl) {
  if (!databaseUrl) {
    console.warn('[hunza] DATABASE_URL not set: using file ' + dataFile +
      ' — on Render this is EPHEMERAL and coins/leaderboard will reset on restart/redeploy.');
    return { kind: 'file', async load() { return loadAccounts(dataFile); },
      save(accounts) { saveAccounts(dataFile, accounts); }, async close() {} };
  }
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: databaseUrl,
    ssl: /localhost|127\.0\.0\.1/.test(databaseUrl) ? false : { rejectUnauthorized: false } });
  let chain = Promise.resolve();
  return { kind: 'postgres',
    async load() {
      await pool.query('CREATE TABLE IF NOT EXISTS hunza_accounts (token TEXT PRIMARY KEY, data JSONB NOT NULL)');
      const r = await pool.query('SELECT token, data FROM hunza_accounts');
      const accounts = {};
      for (const row of r.rows) accounts[row.token] = row.data;
      console.log('[hunza] loaded ' + r.rows.length + ' accounts from Postgres');
      return accounts;
    },
    save(accounts) { // serialized upserts; fire-and-forget with error log
      const entries = Object.entries(accounts);
      chain = chain.then(async () => {
        for (const [token, data] of entries)
          await pool.query('INSERT INTO hunza_accounts(token,data) VALUES($1,$2) ON CONFLICT(token) DO UPDATE SET data=EXCLUDED.data',
            [token, JSON.stringify(data)]);
      }).catch(e => console.error('postgres save failed:', e.message));
      return chain;
    },
    async close() { await chain.catch(() => {}); await pool.end(); } };
}
const pinHash = (token, pin) => crypto.createHash('sha256').update(token + ':' + pin).digest('hex');
function leaderboardOf(accounts) {
  return Object.values(accounts)
    .map(a => ({ name: a.name, coins: a.coins | 0, wins: a.wins | 0 }))
    .sort((a, b) => b.coins - a.coins || b.wins - a.wins || a.name.localeCompare(b.name))
    .slice(0, 10);
}

/* ---------------------------------------------------------------- helpers */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = (v, d) => { const f = 10 ** d; return Math.round(v * f) / f; };
function cleanName(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 12);
  return s || 'Racer';
}
function cleanCode(v) {
  const s = String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return s.length >= 3 ? s : '';
}
function cleanToken(v) {
  const s = String(v == null ? '' : v);
  return /^[A-Za-z0-9_-]{8,128}$/.test(s) ? s : '';
}
function cleanColor(v, fallback) {
  if (Number.isInteger(v) && v >= 0 && v <= 0xffffff) return v;
  if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) return v.toLowerCase();
  if (typeof v === 'string' && /^[a-z]{3,12}$/i.test(v)) return v.toLowerCase();
  return fallback;
}
function cleanWord(v, fallback) {
  const s = String(v == null ? '' : v).toLowerCase();
  return /^[a-z][a-z-]{0,15}$/.test(s) ? s : fallback;
}

/* ------------------------------------------------------------------- game */
function start(options = {}) {
  const port = options.port != null ? options.port : (process.env.PORT || 3000);
  const dataFile = options.dataFile || process.env.DATA_FILE || path.join(__dirname, 'data.json');
  const countdownMs = options.countdownMs != null ? options.countdownMs
    : (parseInt(process.env.COUNTDOWN_MS, 10) || 3500);
  const store = createStore(dataFile, options.databaseUrl != null ? options.databaseUrl : process.env.DATABASE_URL);
  const accounts = {}; // filled by store.load() before listen (below)
  // Optional TURN for voice NAT traversal. Credentials come only from the
  // server environment, are handed to friend-room joiners in `joined`, and
  // are never logged. Without TURN, voice still works when a direct/STUN
  // peer connection succeeds.
  const turnUrls = String(process.env.TURN_URLS || process.env.TURN_URL || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const turnConfig = turnUrls.length ? {
    urls: turnUrls,
    username: process.env.TURN_USERNAME || '',
    credential: process.env.TURN_CREDENTIAL || '',
  } : null;
  const rooms = new Map();
  const save = () => store.save(accounts);

// New version id on every deploy that changes the game, so open apps update themselves.
const FILES = ['index.html', 'car.glb'].map((f) => require('path').join(__dirname, 'public', f));
const VER = FILES.reduce((h, f) => h.update(require('fs').readFileSync(f)), require('crypto').createHash('sha1')).digest('hex').slice(0, 10);
const PAGE = require('fs').readFileSync(FILES[0], 'utf8').replace(/__VER__/g, VER);

  const server = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { /* keep / */ }
    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, rooms: rooms.size, store: store.kind }));
    }
    if (pathname === '/version') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ v: VER }));
    }
    if (pathname === '/car.glb' || pathname === '/models/car.glb') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405,{'Content-Type':'text/plain'}); return res.end('Method not allowed'); }
      const glbPath = path.join(__dirname, 'public', 'car.glb');
      return fs.stat(glbPath, (err, st) => {
        if (err) { res.writeHead(500,{'Content-Type':'text/plain'}); return res.end('car.glb missing'); }
        res.writeHead(200, {'Content-Type':'model/gltf-binary','Content-Length':st.size,'Cache-Control':'public, max-age=86400','X-Content-Type-Options':'nosniff'});
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(glbPath).on('error', () => res.destroy()).pipe(res);
      });
    }
    if (pathname !== '/' && pathname !== '/index.html') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      return res.end('Method not allowed');
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    res.end(PAGE);
  });

  const wss = new WebSocketServer({ server, maxPayload: 65536 }); // room for voice SDP
  const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
  const roomSend = (room, m, skipSlot = -1) =>
    room.seats.forEach((s, i) => { if (s && i !== skipSlot) send(s.ws, m); });
  const broadcastLeaderboard = () => {
    const m = { t: 'leaderboard', leaderboard: leaderboardOf(accounts) };
    rooms.forEach(room => roomSend(room, m));
  };

  function newCar(slot) {
    // Same grid as the client: staggered behind the start line.
    const k = N - 3 - Math.floor(slot / 2) * 3;
    const p = T[k], nxt = T[(k + 1) % N];
    const a = Math.atan2(nxt.x - p.x, nxt.z - p.z);
    const s = slot % 2 ? 3 : -3;
    return {
      slot, x: p.x + Math.cos(a) * s, z: p.z - Math.sin(a) * s, a, v: 0,
      idx: k, prog: k - N, nitro: 100, damage: 0, finished: false,
      awarded: false, awardToken: null, lastDamageAt: 0,
      input: { gas: false, brake: false, left: false, right: false, nitro: false },
    };
  }
  function newRoom(code, open) {
    const room = {
      code, open, seats: Array(SEATS).fill(null),
      cars: Array.from({ length: SEATS }, (_, i) => newCar(i)),
      state: 'lobby', // lobby | countdown | racing | finished
      order: [], awards: {}, weather: 'clear', tod: 'day',
      startAt: 0, raceStartedAt: 0, lastTickAt: 0, acc: 0, lastSnapshotAt: 0,
    };
    rooms.set(code, room);
    return room;
  }
  function hostSlot(room) {
    let i = room.seats.findIndex(s => s && s.ws && s.ws.readyState === 1);
    if (i < 0) i = room.seats.findIndex(Boolean);
    return i;
  }
  function lobbyMsg(room) {
    return {
      t: 'lobby', host: hostSlot(room),
      names: room.seats.map(s => (s ? s.name : null)),
      ready: room.seats.map(s => !!(s && s.ready)),
      colors: room.seats.map((s, i) => (s ? s.color : DEFAULT_COLORS[i])),
    };
  }
  const sendLobby = room => roomSend(room, lobbyMsg(room));
  function rankOf(room) {
    const done = room.order.slice();
    const rest = room.cars.filter(c => !c.finished)
      .sort((a, b) => b.prog - a.prog).map(c => c.slot);
    return done.concat(rest);
  }
  function snapshotMsg(room) {
    return {
      t: 'snapshot', time: Date.now(),
      cars: room.cars.map(c => [c.slot, round(c.x, 2), round(c.z, 2), round(c.a, 3),
        round(c.v, 1), c.prog, Math.round(c.damage), c.finished ? 1 : 0]),
      order: room.order.slice(), rank: rankOf(room),
    };
  }

  /* -------------------------------------------------------------- racing */
  function finishCar(room, car) {
    car.finished = true;
    room.order.push(car.slot);
    const place = room.order.length;
    let awarded = 0;
    if (car.awardToken && !car.awarded) {
      car.awarded = true;
      awarded = COIN_AWARDS[place - 1] || 10;
      const acct = accounts[car.awardToken] ||
        (accounts[car.awardToken] = { name: 'Racer', coins: 0, wins: 0, races: 0 });
      acct.coins = (acct.coins | 0) + awarded;
      acct.races = (acct.races | 0) + 1;
      if (place === 1) acct.wins = (acct.wins | 0) + 1;
      acct.updatedAt = Date.now();
      save();
      const seat = room.seats[car.slot];
      if (seat) send(seat.ws, { t: 'coins', coins: acct.coins, awarded });
    }
    room.awards[car.slot] = awarded;
    roomSend(room, {
      t: 'finished', slot: car.slot, place, awarded,
      order: room.order.slice(), leaderboard: leaderboardOf(accounts),
    });
    broadcastLeaderboard();
    if (room.order.length >= SEATS) endRace(room);
  }
  function endRace(room) {
    room.state = 'finished';
    roomSend(room, snapshotMsg(room));
    roomSend(room, {
      t: 'results', order: room.order.slice(), awards: room.awards,
      leaderboard: leaderboardOf(accounts),
    });
  }
  function stepCar(room, car, dt, now) {
    const seat = room.seats[car.slot];
    const human = seat && seat.ws && seat.ws.readyState === 1 && !car.finished;
    let steer, max = 32, acc = 14;
    const me = human ? car.input : null;
    if (human) {
      const inp = car.input;
      steer = (inp.left ? 1 : 0) - (inp.right ? 1 : 0);
      if (!inp.gas) acc = -10;
      if (inp.nitro && car.nitro > 0) { max = 40; acc = 20; car.nitro = Math.max(0, car.nitro - 30 * dt); }
      else car.nitro = Math.min(100, car.nitro + 6 * dt);
      if (inp.brake) acc = -45;
    } else {
      // Bot (empty seat, disconnected seat, or already finished): chase a
      // point ahead on the track, same idea as the client's bot.
      const q = T[(car.idx + 7) % N];
      let e = Math.atan2(q.x - car.x, q.z - car.z) - car.a;
      e = Math.atan2(Math.sin(e), Math.cos(e));
      steer = clamp(e * 3, -1, 1);
      max = (car.finished ? 18 : 29 + car.slot * 0.8) - Math.abs(e) * 12;
      car.nitro = Math.min(100, car.nitro + 6 * dt);
    }
    let [k, d] = near(car.x, car.z);
    if (d > 8) max *= 0.55;                    // off track
    max *= 1 - car.damage * 0.001;             // damage costs up to 10% top speed
    const slide=me&&steer&&car.v>12&&(me.drift||me.brake);if(slide)acc=me.gas?5:-9;
 car.sl=(car.sl||0)+((slide?steer*.5:0)-(car.sl||0))*Math.min(1,dt*(slide?4:3));
 const rev=me&&me.brake&&!me.gas&&car.v<=.5;
 if(rev)car.v=Math.max(-14,car.v-16*dt);else if(car.v<0)car.v=Math.min(0,car.v+(me&&me.gas?40:14)*dt);
 else{car.v+=car.v>max?-30*dt:acc*dt;car.v=Math.max(0,car.v)}
 car.st=(car.st||0)+(steer-(car.st||0))*Math.min(1,dt*7);
 const grip=room.weather==='snow'?.72:room.weather==='rain'?.85:1;car.a+=car.st*dt*2.1/(1+Math.abs(car.v)/70)*Math.max(-1,Math.min(1,car.v/12))*grip*(slide?1.45:1);
 if(me&&!steer&&car.v>6){const p=T[k],n=T[(k+4)%N],e=Math.atan2(Math.sin(Math.atan2(n.x-p.x,n.z-p.z)-car.a),Math.cos(Math.atan2(n.x-p.x,n.z-p.z)-car.a));if(Math.abs(e)<.7)car.a+=e*Math.min(1,dt*1.6)}
 car.x+=Math.sin(car.a-car.sl)*car.v*dt;car.z+=Math.cos(car.a-car.sl)*car.v*dt;
    [k, d] = near(car.x, car.z);
    if(d>7){const p=T[k],n=T[(k+4)%N],h=Math.atan2(n.x-p.x,n.z-p.z),e=Math.atan2(Math.sin(h-car.a),Math.cos(h-car.a));if(Math.abs(e)<2.2)car.a+=e*Math.min(1,dt*6)}
    if (d > 7) {                              // track edge / barrier
      car.x = T[k].x + (car.x - T[k].x) * 7 / d;
      car.z = T[k].z + (car.z - T[k].z) * 7 / d;
      if (car.v > 15 && now - car.lastDamageAt > 500) {
        car.damage = Math.min(100, car.damage + car.v * 0.003);
        car.lastDamageAt = now;
      }
      car.v *= 0.96;
    }
    for (const o of room.cars) {
      if (o === car) continue;
      const dx = car.x - o.x, dz = car.z - o.z, l = Math.hypot(dx, dz);
      if (l > 0 && l < 2.6) {
        car.x += dx / l * (2.6 - l) * 0.5;
        car.z += dz / l * (2.6 - l) * 0.5;
        if (car.v > 12 && now - car.lastDamageAt > 500) {
          car.damage = Math.min(100, car.damage + 0.05);
          car.lastDamageAt = now;
        }
        car.v *= 0.99;
      }
    }
    let step = k - car.idx;
    if (step < -N / 2) step += N;
    if (step > N / 2) step -= N;
    car.idx = k;
    car.prog += step;
    if (!car.finished && car.prog >= FINISH_PROG) finishCar(room, car);
  }
  function tickRoom(room, now) {
    if (room.state === 'countdown' && now >= room.startAt) {
      room.state = 'racing';
      room.raceStartedAt = now;
      room.lastTickAt = now;
    }
    if (room.state === 'racing') {
      room.acc += Math.min(250, now - room.lastTickAt);
      room.lastTickAt = now;
      while (room.acc >= STEP * 1000 && room.state === 'racing') {
        room.acc -= STEP * 1000;
        for (const car of room.cars) stepCar(room, car, STEP, now);
      }
      if (room.state === 'racing' && now - room.raceStartedAt > RACE_TIMEOUT_MS) {
        // Safety cap: rank the rest by progress; only real finishers got coins.
        for (const slot of rankOf(room)) {
          if (!room.cars[slot].finished) {
            room.cars[slot].finished = true;
            room.order.push(slot);
            room.awards[slot] = room.awards[slot] || 0;
          }
        }
        endRace(room);
      }
    }
    if ((room.state === 'countdown' || room.state === 'racing') &&
        now >= room.lastSnapshotAt) {
      // Advance by the interval (not to `now`) so timer drift does not
      // drag the average below 20 Hz; skip beats missed by a long stall.
      room.lastSnapshotAt += SNAPSHOT_MS;
      if (room.lastSnapshotAt < now - SNAPSHOT_MS) room.lastSnapshotAt = now + SNAPSHOT_MS;
      roomSend(room, snapshotMsg(room));
    }
  }
  const ticker = setInterval(() => {
    const now = Date.now();
    rooms.forEach(room => tickRoom(room, now));
  }, 1000 / 60);
  if (ticker.unref) ticker.unref();

  function resetToLobby(room) {
    room.state = 'lobby';
    room.order = [];
    room.awards = {};
    room.cars = Array.from({ length: SEATS }, (_, i) => newCar(i));
    room.seats.forEach(s => { if (s) s.ready = false; });
  }
  function startRace(room) {
    room.cars = Array.from({ length: SEATS }, (_, i) => newCar(i));
    room.cars.forEach((car, i) => {
      const seat = room.seats[i];
      car.awardToken = seat ? seat.token : null; // coins even if they drop out
    });
    room.order = [];
    room.awards = {};
    room.state = 'countdown';
    room.startAt = Date.now() + countdownMs;
    room.lastTickAt = Date.now();
    room.acc = 0;
    room.lastSnapshotAt = 0;
    roomSend(room, {
      t: 'start', weather: room.weather, tod: room.tod,
      countdownMs, startAt: room.startAt,
    });
    roomSend(room, snapshotMsg(room));
  }

  /* ------------------------------------------------------------ joining */
  function newCode() {
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let code;
    do {
      code = Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
    } while (rooms.has(code));
    return code;
  }
  function releaseSeat(room, slot) {
    const seat = room.seats[slot];
    if (!seat) return;
    if (seat.holdTimer) clearTimeout(seat.holdTimer);
    room.seats[slot] = null;
    if (!room.seats.some(Boolean)) rooms.delete(room.code);
    else sendLobby(room);
  }
  function holdSeat(room, slot) {
    const seat = room.seats[slot];
    if (!seat) return;
    seat.ws = null;
    seat.disconnectedAt = Date.now();
    room.cars[slot].input = { gas: false, brake: false, left: false, right: false, nitro: false };
    if (seat.holdTimer) clearTimeout(seat.holdTimer);
    seat.holdTimer = setTimeout(() => releaseSeat(room, slot), HOLD_MS);
    if (seat.holdTimer.unref) seat.holdTimer.unref();
    sendLobby(room);
  }

  function handleJoin(ws, m) {
    const name = cleanName(m.name);
    let token = cleanToken(m.token);
    const code = cleanCode(m.code);
    const pin = m.pin == null ? '' : String(m.pin).slice(0, 16);

    // Reclaim: same token in the named room (or any room if no code given),
    // whether the old socket is gone (held seat) or still open (refresh).
    let room = null, slot = -1;
    if (token) {
      const candidates = code && rooms.has(code) ? [rooms.get(code)] : [...rooms.values()];
      for (const r of candidates) {
        const i = r.seats.findIndex(s => s && s.token === token);
        if (i >= 0) { room = r; slot = i; break; }
      }
    }
    if (!room) {
      if (code) {
        room = rooms.get(code) || newRoom(code, false);
      } else {
        room = [...rooms.values()].find(r => r.open && r.state === 'lobby' && r.seats.includes(null))
          || newRoom(newCode(), true);
      }
      if (room.state !== 'lobby')
        return send(ws, { t: 'error', msg: 'That room is already racing.' });
      slot = room.seats.indexOf(null);
      if (slot < 0) return send(ws, { t: 'error', msg: 'That room is full.' });
    }

    // Account: token is the identity; optional PIN protects it if set.
    if (!token) token = crypto.randomBytes(16).toString('hex');
    let acct = accounts[token];
    if (acct && acct.pinHash && pinHash(token, pin) !== acct.pinHash)
      return send(ws, { t: 'error', msg: 'Wrong PIN for this account.' });
    if (!acct) acct = accounts[token] = { name, coins: 0, wins: 0, races: 0, createdAt: Date.now() };
    if (pin && !acct.pinHash) acct.pinHash = pinHash(token, pin);
    acct.name = name;
    acct.updatedAt = Date.now();

    let seat = room.seats[slot];
    if (seat && seat.token === token) {
      // Reclaim / replace the previous socket.
      if (seat.holdTimer) clearTimeout(seat.holdTimer);
      const old = seat.ws;
      seat.ws = ws;
      seat.name = name;
      seat.disconnectedAt = 0;
      if (m.color !== undefined) seat.color = cleanColor(m.color, seat.color);
      if (old && old !== ws) { old.seat = null; old.room = null; try { old.close(); } catch { /* gone */ } }
    } else {
      seat = room.seats[slot] = {
        name, token, ready: false, ws, disconnectedAt: 0, holdTimer: null,
        color: cleanColor(m.color, DEFAULT_COLORS[slot]),
      };
    }
    acct.color = seat.color;
    save();
    ws.room = room;
    ws.slot = slot;
    ws.seat = seat;
    send(ws, {
      t: 'joined', slot, code: room.code, token,
      weather: room.weather, tod: room.tod,
      coins: acct.coins | 0, leaderboard: leaderboardOf(accounts),
      host: hostSlot(room), racing: room.state !== 'lobby', state: room.state,
      // Voice (and its TURN config) is for friend/code rooms only,
      // never quick-match open rooms.
      voiceAllowed: !room.open,
      turn: !room.open ? turnConfig : null,
      names: lobbyMsg(room).names, ready: lobbyMsg(room).ready, colors: lobbyMsg(room).colors,
      order: room.order.slice(),
    });
    if (room.state === 'countdown' || room.state === 'racing') send(ws, snapshotMsg(room));
    sendLobby(room);
  }

  wss.on('connection', ws => {
    ws.room = null; ws.slot = -1; ws.seat = null;
    ws.msgWindowStart = Date.now(); ws.msgCount = 0;
    ws.on('error', () => {});
    ws.on('message', data => {
      const now = Date.now();
      if (now - ws.msgWindowStart >= 1000) { ws.msgWindowStart = now; ws.msgCount = 0; }
      if (++ws.msgCount > 240) return; // flood guard; inputs are ~20-60/s
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (!m || typeof m.t !== 'string') return;
      // Payload caps: voice signalling (SDP/ICE) may use up to the 64 KB
      // WebSocket maxPayload; every other message must stay small.
      if (m.t !== 'voice' && data.length > 4096)
        return send(ws, { t: 'error', msg: 'Message too large.' });

      if (m.t === 'join') { if (!ws.room) handleJoin(ws, m); return; }
      const room = ws.room, seat = ws.seat;
      if (!room || !seat || room.seats[ws.slot] !== seat) return;
      const isHost = ws.slot === hostSlot(room);

      switch (m.t) {
        case 'ready':
          seat.ready = !!(m.ready !== undefined ? m.ready : m.value);
          sendLobby(room);
          break;
        case 'setColor':
          seat.color = cleanColor(m.color !== undefined ? m.color : m.value, seat.color);
          if (accounts[seat.token]) { accounts[seat.token].color = seat.color; save(); }
          sendLobby(room);
          break;
        case 'start':
          // Host only. Ready flags are a lobby signal (the client can gate
          // its Start button on them); the server does not block the host.
          if (isHost && room.state === 'lobby') startRace(room);
          break;
        case 'again':
          if (isHost && room.state !== 'countdown' && room.state !== 'racing') {
            resetToLobby(room);
            roomSend(room, { t: 'again' });
            sendLobby(room);
          }
          break;
        case 'input': {
          if (room.state !== 'racing' && room.state !== 'countdown') break;
          const src = (m.input && typeof m.input === 'object') ? m.input : m;
          room.cars[ws.slot].input = {
            gas: !!src.gas, brake: !!src.brake, left: !!src.left,
            right: !!src.right, nitro: !!src.nitro, drift: !!src.drift,
          };
          break;
        }
        case 'weather':
          if (!isHost) break;
          room.weather = cleanWord(m.weather, room.weather);
          room.tod = cleanWord(m.tod, room.tod);
          roomSend(room, { t: 'weather', weather: room.weather, tod: room.tod });
          break;
        case 'voice': {
          // Signalling relay only: same room, friend/code rooms only (not
          // quick match), target seat only, sender seat stamped by the
          // server (any client-sent `from` is discarded). Voice data is
          // never recorded, stored or logged.
          if (room.open) break;
          const to = Number.isInteger(m.to) ? m.to : m.toSlot;
          if (!Number.isInteger(to) || to === ws.slot || to < 0 || to >= SEATS) break;
          const target = room.seats[to];
          if (target && m.data && typeof m.data === 'object')
            send(target.ws, { t: 'voice', from: ws.slot, data: m.data });
          break;
        }
        case 'leave': {
          const slot = ws.slot;
          ws.room = null; ws.seat = null; ws.slot = -1;
          releaseSeat(room, slot);
          break;
        }
        // Anti-cheat: 'state' and 'finish' from clients are deliberately
        // ignored — positions and finishes come only from the simulation.
        default:
          break;
      }
    });
    ws.on('close', () => {
      const room = ws.room, seat = ws.seat;
      ws.room = null; ws.seat = null;
      if (room && seat && seat.ws === ws) holdSeat(room, room.seats.indexOf(seat));
    });
  });

  store.load().then(loaded => Object.assign(accounts, loaded))
    .catch(e => console.error('account load failed, starting empty:', e.message))
    .finally(() => server.listen(port, options.host, () => {
      const addr = server.address();
      console.log('Hunza Rally on http://localhost:' + (addr && addr.port) + ' store=' + store.kind);
    }));

  return {
    server, wss, rooms, accounts, dataFile, store,
    close(cb) {
      clearInterval(ticker);
      rooms.forEach(room => room.seats.forEach(s => { if (s && s.holdTimer) clearTimeout(s.holdTimer); }));
      wss.clients.forEach(c => { try { c.terminate(); } catch { /* gone */ } });
      save();
      wss.close(() => server.close(cb));
    },
  };
}

if (require.main === module) start();

module.exports = { start, TRACK, CONTROL_POINTS, N, LAPS, FINISH_PROG, COIN_AWARDS, leaderboardOf };
