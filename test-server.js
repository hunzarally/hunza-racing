'use strict';
/* Integration test: node test-server.js
 * Boots the real server on an ephemeral port with a temp data file and a
 * short countdown, then drives it with real WebSocket clients. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');
const { start, FINISH_PROG } = require('./server');

const sleep = ms => new Promise(r => setTimeout(r, ms));

class Client {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.msgs = [];
    this.waiters = [];
    this.ws.on('message', d => {
      const m = JSON.parse(d);
      this.msgs.push(m);
      this.waiters = this.waiters.filter(w => !w(m));
    });
  }
  open() { return new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej); }); }
  send(m) { this.ws.send(JSON.stringify(m)); }
  // Resolve with the first message (already seen or future) matching pred.
  wait(pred, label, timeoutMs = 8000) {
    const seen = this.msgs.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('timeout waiting for ' + label)), timeoutMs);
      this.waiters.push(m => {
        if (pred(m)) { clearTimeout(timer); res(m); return true; }
        return false;
      });
    });
  }
  // Like wait(), but only messages arriving from now on.
  waitNext(pred, label, timeoutMs = 8000) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('timeout waiting for ' + label)), timeoutMs);
      this.waiters.push(m => {
        if (pred(m)) { clearTimeout(timer); res(m); return true; }
        return false;
      });
    });
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
}

async function main() {
  const dataFile = path.join(os.tmpdir(), 'hunza-test-' + process.pid + '.json');
  try { fs.unlinkSync(dataFile); } catch { /* fresh */ }
  let game = start({ port: 0, host: '127.0.0.1', dataFile, countdownMs: 100 });
  await new Promise(r => game.server.once('listening', r));
  const port = game.server.address().port;
  const url = 'ws://127.0.0.1:' + port;
  console.log('test server on', url, 'data', dataFile);

  // Static page still served.
  const html = await new Promise((res, rej) => {
    http.get('http://127.0.0.1:' + port + '/', r => {
      let body = '';
      r.on('data', c => { body += c; });
      r.on('end', () => res({ status: r.statusCode, body }));
    }).on('error', rej);
  });
  assert.strictEqual(html.status, 200);
  assert.ok(html.body.includes('Hunza Rally'), 'index.html served');
  console.log('ok static index.html');

  const a = new Client(url); await a.open();
  const b = new Client(url); await b.open();

  // Join: host creates a friend room, second player joins by code.
  a.send({ t: 'join', name: 'Ali', code: 'TEST', color: '#ff0000' });
  const ja = await a.wait(m => m.t === 'joined', 'a joined');
  assert.strictEqual(ja.slot, 0);
  assert.strictEqual(ja.code, 'TEST');
  assert.ok(ja.token && ja.token.length >= 16, 'server issued a token');
  assert.strictEqual(ja.weather, 'clear');
  assert.ok(ja.tod, 'tod present');
  assert.strictEqual(ja.coins, 0);
  assert.ok(Array.isArray(ja.leaderboard), 'leaderboard in joined');

  b.send({ t: 'join', name: 'Bibi', code: 'TEST' });
  const jb = await b.wait(m => m.t === 'joined', 'b joined');
  assert.strictEqual(jb.slot, 1);
  const lobby = await a.wait(m => m.t === 'lobby' && m.names[1] === 'Bibi', 'lobby with both');
  assert.strictEqual(lobby.host, 0);
  assert.strictEqual(lobby.names.length, 5);
  assert.strictEqual(lobby.ready.length, 5);
  assert.strictEqual(lobby.colors[0], '#ff0000');
  console.log('ok join + lobby');

  // setColor shows up in the lobby.
  b.send({ t: 'setColor', color: '#00ff00' });
  const lobby2 = await a.waitNext(m => m.t === 'lobby' && m.colors[1] === '#00ff00', 'color lobby');
  assert.strictEqual(lobby2.colors[1], '#00ff00');
  console.log('ok setColor');

  // Weather: non-host ignored, host broadcast to everyone.
  b.send({ t: 'weather', weather: 'snow', tod: 'night' });
  await sleep(200);
  assert.ok(!a.msgs.some(m => m.t === 'weather'), 'non-host weather ignored');
  a.send({ t: 'weather', weather: 'snow', tod: 'sunset' });
  const wxA = await a.wait(m => m.t === 'weather', 'host weather a');
  const wxB = await b.wait(m => m.t === 'weather', 'host weather b');
  assert.strictEqual(wxA.weather, 'snow'); assert.strictEqual(wxA.tod, 'sunset');
  assert.strictEqual(wxB.weather, 'snow');
  console.log('ok weather host-only + broadcast');

  // Voice signaling relay (friend room). Server stamps the sender seat;
  // a spoofed client `from` is discarded. No TURN env here -> turn null.
  assert.strictEqual(ja.voiceAllowed, true);
  assert.strictEqual(ja.turn, null);
  a.send({ t: 'voice', to: 1, from: 4, data: { kind: 'offer', sdp: 'fake-sdp' } });
  const voice = await b.wait(m => m.t === 'voice', 'voice relay');
  assert.strictEqual(voice.from, 0, 'server sets sender seat');
  assert.strictEqual(voice.data.sdp, 'fake-sdp');
  console.log('ok voice relay, sender seat stamped');

  // Non-voice messages are capped small (voice alone may reach 64 KB).
  a.send({ t: 'input', gas: true, pad: 'x'.repeat(5000) });
  const tooBig = await a.waitNext(m => m.t === 'error' && /too large/i.test(m.msg),
    'oversized non-voice refused');
  assert.ok(tooBig);
  console.log('ok oversized non-voice message refused');

  // Ready, then non-host start is ignored, host start works.
  a.send({ t: 'ready', ready: true });
  b.send({ t: 'ready', ready: true });
  await a.waitNext(m => m.t === 'lobby' && m.ready[0] && m.ready[1], 'both ready');
  b.send({ t: 'start' });
  await sleep(200);
  assert.ok(!a.msgs.some(m => m.t === 'start'), 'non-host start ignored');
  a.send({ t: 'start' });
  const startMsg = await b.wait(m => m.t === 'start', 'start broadcast');
  assert.strictEqual(startMsg.weather, 'snow');
  const snap0 = await a.wait(m => m.t === 'snapshot', 'first snapshot');
  assert.strictEqual(snap0.cars.length, 5, 'snapshot has 5 cars');
  assert.strictEqual(snap0.cars[0].length, 8, 'car tuple [slot,x,z,a,v,prog,damage,finished]');
  console.log('ok ready + host-only start + snapshot shape');

  // Inputs move cars (humans and bots); snapshots keep coming at ~20 Hz.
  a.send({ t: 'input', gas: true, brake: false, left: false, right: false, nitro: false });
  b.send({ t: 'input', gas: true, brake: false, left: false, right: false, nitro: true });
  const moved = await a.waitNext(
    m => m.t === 'snapshot' && m.cars[0][5] > snap0.cars[0][5] + 2 && m.cars[0][4] > 5,
    'car 0 moving', 10000);
  assert.ok(Math.hypot(moved.cars[0][1] - snap0.cars[0][1],
    moved.cars[0][2] - snap0.cars[0][2]) > 1, 'car 0 position changed');
  assert.ok(moved.cars[4][5] > snap0.cars[4][5], 'bot car 4 also moves');
  assert.ok(Array.isArray(moved.order) && Array.isArray(moved.rank));
  console.log('ok input-driven movement, bots move, prog', snap0.cars[0][5], '->', moved.cars[0][5]);

  // Anti-cheat: forged state / finish from a client change nothing.
  const before = a.msgs.filter(m => m.t === 'snapshot').pop();
  a.send({ t: 'state', cars: [[0, 9999, 9999, 0, 999, 9999]] });
  a.send({ t: 'finish', slot: 0 });
  const after = await a.waitNext(m => m.t === 'snapshot' && m.time > before.time + 150,
    'snapshot after forged state');
  assert.ok(Math.abs(after.cars[0][1]) < 1000 && Math.abs(after.cars[0][2]) < 1000,
    'forged position ignored');
  assert.ok(after.cars[0][5] < before.cars[0][5] + 50, 'forged prog ignored');
  assert.strictEqual(after.cars[0][7], 0, 'forged finish ignored');
  assert.ok(!a.msgs.some(m => m.t === 'results'), 'no results from forged finish');
  console.log('ok anti-cheat: state/finish ignored');

  // A stranger cannot join mid-race; the disconnected seat is held and
  // reclaimed with token+code at the same slot.
  const stranger = new Client(url); await stranger.open();
  stranger.send({ t: 'join', name: 'Late', code: 'TEST' });
  const err = await stranger.wait(m => m.t === 'error', 'mid-race join refused');
  assert.ok(/racing/i.test(err.msg));
  stranger.close();

  b.close();
  await sleep(300);
  const b2 = new Client(url); await b2.open();
  b2.send({ t: 'join', name: 'Bibi', code: 'TEST', token: jb.token });
  const jb2 = await b2.wait(m => m.t === 'joined', 'b rejoined');
  assert.strictEqual(jb2.slot, 1, 'reclaimed same slot mid-race');
  assert.strictEqual(jb2.racing, true);
  assert.strictEqual(jb2.weather, 'snow', 'weather restored on reconnect');
  const snapRe = await b2.wait(m => m.t === 'snapshot', 'snapshot after reconnect');
  assert.strictEqual(snapRe.cars.length, 5);
  console.log('ok reconnect reclaim (seat held, same slot)');

  // Finish + coins: driving 3 full laps in a test would take ~2 minutes,
  // so nudge car 0's server-side prog to just before the line (unit-ish)
  // and let the real simulation cross it, finish and award coins.
  const room = game.rooms.get('TEST');
  assert.ok(room, 'room exists server-side');
  room.cars[0].prog = FINISH_PROG - 1;
  room.cars[0].v = 40;
  a.send({ t: 'input', gas: true, brake: false, left: false, right: false, nitro: false });
  const fin = await a.waitNext(m => m.t === 'finished' && m.slot === 0, 'server finish', 10000);
  assert.strictEqual(fin.place, 1);
  assert.ok(fin.awarded > 0, 'coins awarded by server: ' + fin.awarded);
  assert.deepStrictEqual(fin.order, [0]);
  const coinsMsg = await a.wait(m => m.t === 'coins', 'coins message');
  assert.strictEqual(coinsMsg.coins, fin.awarded);
  const lb = await b2.waitNext(m => m.t === 'leaderboard' &&
    m.leaderboard.some(e => e.name === 'Ali' && e.coins === fin.awarded),
    'leaderboard broadcast');
  assert.ok(lb.leaderboard.length >= 1);
  const snapFin = await a.waitNext(m => m.t === 'snapshot' && m.cars[0][7] === 1,
    'snapshot finished flag');
  assert.deepStrictEqual(snapFin.order, [0]);
  console.log('ok server finish prog>=' + FINISH_PROG + ', coins +' + fin.awarded + ', leaderboard');

  // Coins persisted in data.json under the token.
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.strictEqual(saved.accounts[ja.token].coins, fin.awarded);
  assert.strictEqual(saved.accounts[ja.token].wins, 1);
  console.log('ok coins persisted to data.json');

  // Quick-match (open) rooms: voice is not relayed and no TURN is offered.
  const q1 = new Client(url); await q1.open();
  const q2 = new Client(url); await q2.open();
  q1.send({ t: 'join', name: 'Quick1' });
  const jq1 = await q1.wait(m => m.t === 'joined', 'quick1 joined');
  q2.send({ t: 'join', name: 'Quick2', code: '' });
  const jq2 = await q2.wait(m => m.t === 'joined', 'quick2 joined');
  assert.strictEqual(jq1.code, jq2.code, 'quick match shares an open room');
  assert.strictEqual(jq1.voiceAllowed, false);
  assert.strictEqual(jq1.turn, null);
  q1.send({ t: 'voice', to: jq2.slot, data: { kind: 'offer', sdp: 'nope' } });
  await sleep(300);
  assert.ok(!q2.msgs.some(m => m.t === 'voice'), 'voice blocked in quick match');
  q1.close(); q2.close();
  console.log('ok voice friend-rooms only (quick match blocked)');

  a.close(); b2.close();
  await new Promise(r => game.close(r));

  // Restart with the same data file: balance and leaderboard survive,
  // a wrong PIN is refused while the right one joins, and TURN config
  // from the environment is sent in `joined` for a friend room.
  process.env.TURN_URLS = 'turn:turn.example.com:3478,turns:turn.example.com:5349';
  process.env.TURN_USERNAME = 'hunza-user';
  process.env.TURN_CREDENTIAL = 'test-credential';
  game = start({ port: 0, host: '127.0.0.1', dataFile, countdownMs: 100 });
  await new Promise(r => game.server.once('listening', r));
  const url2 = 'ws://127.0.0.1:' + game.server.address().port;
  const c = new Client(url2); await c.open();
  c.send({ t: 'join', name: 'Ali', code: 'NEW1', token: ja.token, pin: '1234' });
  const jc = await c.wait(m => m.t === 'joined', 'rejoin after restart');
  assert.strictEqual(jc.coins, fin.awarded, 'coins survive restart');
  assert.deepStrictEqual(jc.turn, {
    urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
    username: 'hunza-user', credential: 'test-credential',
  }, 'TURN config from env in joined');
  delete process.env.TURN_URLS;
  delete process.env.TURN_USERNAME;
  delete process.env.TURN_CREDENTIAL;
  assert.ok(jc.leaderboard.some(e => e.name === 'Ali' && e.coins === fin.awarded));
  const d = new Client(url2); await d.open();
  d.send({ t: 'join', name: 'Ali', code: 'NEW2', token: ja.token, pin: '9999' });
  const pinErr = await d.wait(m => m.t === 'error', 'wrong pin refused');
  assert.ok(/PIN/i.test(pinErr.msg));
  console.log('ok persistence across restart + PIN check');

  c.close(); d.close();
  await new Promise(r => game.close(r));
  try { fs.unlinkSync(dataFile); } catch { /* already gone */ }
  console.log('\nALL TESTS PASSED');
}

main().then(() => process.exit(0), e => {
  console.error('\nTEST FAILED:', e && e.stack || e);
  process.exit(1);
});
