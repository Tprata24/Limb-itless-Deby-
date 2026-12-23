// Race server for Limb-itless Derby. Each room is one Durable Object that runs the race and decides the winner.
import { DurableObject } from 'cloudflare:workers';
import page from './index.html';

const HZ = 60, SEND_MS = 50, MAX = 4, AWAY_MS = 60000, IDLE_MS = 600000, TAKEOVER_MS = 3000, COUNTDOWN = 3.2;
const LEVELS = [[5.5, .78, 0, .14], [7.3, .84, 0, .08], [9.2, .72, 1, .04]]; // rival taps per second, nerve, extra steadiness, missed jumps
const BOTS = [['No-Arms Andy', [2, 2, 0, 0]], ['No-Legs Larry', [0, 0, 2, 2]]];
const num = (v, max, d) => Number.isInteger(v) && v >= 0 && v <= max ? v : d;
const look = m => ({
  name: String(m.name ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 16) || 'Jockey',
  limbs: [0, 1, 2, 3].map(i => num(m.limbs?.[i], 2, 0)), silk: num(m.silk, 5, 0), coat: num(m.coat, 4, 0)
});
const round = v => Math.round(v * 1e5) / 1e5;

export default {
  async fetch(req, env) {
    const url = new URL(req.url), m = url.pathname.match(/^\/room\/([A-HJ-NP-Z2-9]{6})$/);
    if (m) {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('This address is for the game itself.', { status: 426 });
      return env.ROOM.get(env.ROOM.idFromName(m[1])).fetch(req);
    }
    if (url.pathname.startsWith('/music/') && env.ASSETS) return env.ASSETS.fetch(new Request(new URL(url.pathname.slice(6), url), req)); // songs live in the music folder
    if (url.pathname !== '/' && url.pathname !== '/index.html') return new Response('Not found', { status: 404 });
    return new Response(page.replace("const SERVER = ''", () => `const SERVER = ${JSON.stringify(url.origin)}`), { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-cache' } });
  }
};

export class Room extends DurableObject {
  players = []; level = 1; fill = true; hard = false; race = null; timer = null; active = Date.now(); sweep = null;

  async fetch() {
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    const c = { ws, p: null, n: 0, sec: 0 };
    ws.addEventListener('message', e => { try { this.message(c, e.data); } catch (err) { if (!(err instanceof SyntaxError)) console.error(err); } });
    const gone = () => this.gone(c);
    ws.addEventListener('close', gone); ws.addEventListener('error', gone);
    this.sweep ??= setInterval(() => this.clean(), 5000);
    return new Response(null, { status: 101, webSocket: client });
  }

  send(p, m) { try { p.ws?.send(typeof m === 'string' ? m : JSON.stringify(m)); } catch {} }
  all(m) { const s = JSON.stringify(m); this.players.forEach(p => this.send(p, s)); }
  live() { return this.players.filter(p => p.ws); }

  message(c, data) {
    if (typeof data !== 'string' || data.length > 600) return;
    const sec = Date.now() / 1000 | 0; if (sec !== c.sec) { c.sec = sec; c.n = 0; }
    if (++c.n > 80) return c.ws.close(4003, 'Too many messages');
    if (data[0] === 'p') return c.ws.send(data); // ping
    if (data[0] === 'x' || data[0] === 'h') return this.tapIn(c.p, data);
    const m = JSON.parse(data), p = c.p; if (!m || typeof m !== 'object') return; this.active = Date.now();
    if (m.t === 'join') return this.join(c, m);
    if (!p) return;
    if (m.t === 'leave') { this.players = this.players.filter(q => q !== p); this.gone(c); c.p = null; c.ws.close(1000); return this.lobby(); }
    if (m.t === 'ready' && !this.inRace(p)) p.ready = !!m.v;
    if (p === this.host()) { if ('level' in m) this.level = num(m.level, 2, 1); if ('fill' in m) this.fill = !!m.fill; if ('hard' in m) this.hard = !!m.hard; }
    this.lobby(); this.maybeStart();
  }
  host() { return this.live()[0] ?? this.players[0]; }
  inRace(p) { return !!this.race && this.race.seats.some(s => s.p === p); }

  join(c, m) {
    const id = String(m.id ?? ''); if (id.length < 16 || id.length > 64) return;
    if (m.strict && !this.players.length) return c.ws.close(4005, 'No such room'); // typed a code nobody is using
    let p = this.players.find(q => q.id === id);
    if (!p) {
      if (this.players.length >= MAX) { const away = this.players.find(q => !q.ws && !this.inRace(q)); if (away) this.players = this.players.filter(q => q !== away); }
      if (this.players.length >= MAX) { c.ws.send('{"t":"full"}'); return c.ws.close(4004, 'Room full'); }
      p = { id, ws: null, ready: false, left: 0 }; this.players.push(p);
    } else if (p.ws && p.ws !== c.ws) { const old = p.ws; p.ws = null; try { old.close(4001, 'Opened somewhere else'); } catch {} }
    if (c.p && c.p !== p) return;
    c.p = p; p.ws = c.ws; p.left = 0; p.look = look(m);
    const i = this.race?.seats.findIndex(s => s.p === p) ?? -1;
    if (i >= 0) this.send(p, this.startMsg(i)); // back after a dropped connection: carry on riding
    this.lobby(); this.maybeStart();
  }
  gone(c) {
    const p = c.p; if (!p || p.ws !== c.ws) return;
    p.ws = null; p.left = Date.now(); if (!this.inRace(p)) p.ready = false;
    this.lobby(); this.maybeStart();
  }
  clean() {
    const now = Date.now(), n = this.players.length;
    this.players = this.players.filter(p => p.ws || now - p.left < AWAY_MS || this.inRace(p));
    if (n !== this.players.length) this.lobby();
    if (now - this.active > IDLE_MS && !this.race) this.live().forEach(p => p.ws.close(4002, 'Room idle'));
    if (!this.players.length && !this.race) { clearInterval(this.sweep); this.sweep = null; }
  }
  lobby() {
    const h = this.host();
    const list = this.players.map(p => ({ ...p.look, ready: p.ready, on: !!p.ws, host: p === h }));
    this.players.forEach((p, i) => this.send(p, { t: 'lobby', you: i, level: this.level, fill: this.fill, hard: this.hard, racing: !!this.race, players: list }));
  }

  maybeStart() {
    const live = this.live(); if (this.race || live.length < 2 || !live.every(p => p.ready)) return;
    const T = this.hard ? BRUTAL : TRACK;
    const seats = live.map(p => ({ p, who: p.look, r: newRider(p.look.limbs, 0, T), q: [], ack: 0, bot: null }));
    const L = LEVELS[this.level], rnd = Math.random;
    const mk = () => newBot(L[0] * (.9 + .2 * rnd()), L[1] + .22 * rnd(), rnd, L[3] * (this.hard ? 2.2 : 1));
    if (this.fill) for (let i = 0; seats.length < MAX; i++) { const [name, limbs] = BOTS[i]; seats.push({ p: null, who: { name, limbs, silk: 0, coat: 0 }, r: newRider(limbs, L[2], T), bot: mk(), q: [], ack: 0 }); }
    // give every rider a different silk so the horses are easy to tell apart
    const used = new Set(); seats.forEach((s, i) => { let k = s.who.silk; while (used.has(k)) k = (k + 1) % 6; used.add(k); s.who = { ...s.who, silk: k, coat: s.p ? s.who.coat : (seats[0].who.coat + i) % 5 }; });
    live.forEach(p => p.ready = false);
    this.race = { seats, tick: -Math.round(COUNTDOWN * HZ), t0: Date.now() + COUNTDOWN * 1000, first: 0, mk, hard: this.hard };
    seats.forEach((s, i) => s.p && this.send(s.p, this.startMsg(i)));
    this.lobby(); this.timer = setInterval(() => this.run(), SEND_MS);
  }
  startMsg(i) { const R = this.race; return { t: 'start', hard: R.hard, you: i, tick: R.tick, seq: R.seats[i].ack + R.seats[i].q.length, who: R.seats.map(s => ({ ...s.who, bot: !s.p })) }; }

  tapIn(p, data) { // "x<tick>,<count>" is a tap, "h…" a jump target hit: the moment it happened on the player's own clock
    const R = this.race, s = R?.seats.find(s => s.p === p); if (!s) return;
    const [k, n] = data.slice(1).split(',').map(Number); if (!Number.isInteger(k) || !Number.isInteger(n)) return;
    this.active = Date.now();
    if (s.q.length < 40) s.q.push([Math.min(R.tick + 30, Math.max(R.tick - 30, k)), n, data[0]]);
  }
  run() {
    const R = this.race; if (!R) return;
    const target = Math.min(R.tick + 600, Math.floor((Date.now() - R.t0) * HZ / 1000));
    while (R.tick < target) {
      const k = ++R.tick, t = k / HZ;
      for (const s of R.seats) {
        const away = s.p && !s.p.ws && Date.now() - s.p.left > TAKEOVER_MS;
        if (k > 0) { const b = s.p ? (away ? (s.sub ??= R.mk()) : null) : s.bot; if (b && !s.r.time) botTap(b, s.r, t); step(s.r, t); }
        while (s.q.length && s.q[0][0] <= k) { const [at, n, kind] = s.q.shift(); s.ack = n; if (at > 0) (kind === 'h' ? hop : tap)(s.r, at / HZ); }
      }
      const people = R.seats.filter(s => s.p), done = people.filter(s => s.r.time);
      if (done.length && !R.first) R.first = t;
      if (people.every(s => s.r.time || !s.p.ws) || (R.first && t > R.first + 30) || t > 120) return this.finish();
    }
    this.all2(R, { t: 's', k: R.tick, a: R.seats.map(s => s.ack), r: R.seats.map(s => pack(s.r)) });
  }
  all2(R, m) { const str = JSON.stringify(m); R.seats.forEach(s => s.p && this.send(s.p, str)); }
  finish() {
    const R = this.race; clearInterval(this.timer);
    let t = R.tick / HZ; const end = t + 60, auto = R.seats.filter(s => !s.r.time && (!s.p || !s.p.ws)); // play computer riders to the line
    while (t < end && auto.some(s => !s.r.time)) { t += 1 / HZ; for (const s of auto) if (!s.r.time) { botTap(s.bot ?? (s.sub ??= R.mk()), s.r, t); step(s.r, t); } }
    this.all2(R, { t: 'end', res: R.seats.map(s => ({ time: round(s.r.time), falls: s.r.falls, taps: s.r.taps, bad: s.r.bad })) });
    this.race = null; this.active = Date.now(); this.lobby(); this.maybeStart();
  }
}
const pack = r => [r.x, r.v, r.drive, r.wob, r.stam, r.down, r.falls, r.taps, r.last, r.next, r.time, r.fellAt, r.jumpAt, r.hop, r.hit, r.bad].map(round);

// ---- Race rules: identical to the copy inside index.html ----
// limbs = [left arm, right arm, left leg, right leg]; 0 whole, 1 hand/foot gone, 2 all gone
const RULES = {
  dt: 1 / 60, maxTapRate: 14,
  base: { speed: 50, stability: 32, endurance: 70 },
  cut: {
    arm: [[0, 0, 0], [2, -1, -2], [7, -2.3, -4]],
    leg: [[0, 0, 0], [3, -1.5, -2], [12, -3.7, -6]]
  },
  torsoBonus: { speed: 4, endurance: 8 }, // only when all four limbs are gone
  oneArmBonus: { speed: -1, stability: 1.57 }, // one arm left, no legs: steady up to 6.2 taps a second, a touch slower
  topBase: 18, topPer: .12, drivePerTap: .16, driveDecay: 1.2, driveCap: 1.15, accel: 2.2,
  wobK: 5.6, wobC: 34, wobDecay: .6,
  stamK: .8, stamRest: .025, tired: .5,
  downTime: 2, downPerTap: .1, armHelp: .2
};
// The normal track, and the brutal one: twice the jumps, with smaller targets that close sooner.
const TRACK = { length: 520, jumps: [135, 255, 375], quick: 1, size: 1 };
const BRUTAL = { length: 520, jumps: [80, 148, 216, 284, 352, 420], quick: .62, size: .68 };
function statsOf(l) {
  const s = [RULES.base.speed, RULES.base.stability, RULES.base.endurance];
  l.forEach((c, i) => RULES.cut[i < 2 ? 'arm' : 'leg'][c].forEach((d, k) => s[k] += d));
  if (l.every(c => c === 2)) { s[0] += RULES.torsoBonus.speed; s[2] += RULES.torsoBonus.endurance; }
  if (l[2] === 2 && l[3] === 2 && (l[0] === 2) !== (l[1] === 2)) { s[0] += RULES.oneArmBonus.speed; s[1] += RULES.oneArmBonus.stability; }
  return { speed: s[0], stability: s[1], endurance: s[2] };
}
// steady = extra stability, used only for Legend rivals
function newRider(limbs, steady = 0, track = TRACK) {
  const s = statsOf(limbs); s.stability += steady;
  return { limbs, s, track, hop: 0, hit: 0, bad: 0, x: 0, v: 0, drive: 0, wob: 0, stam: 1, down: 0, falls: 0, taps: 0, last: -9, next: 0, time: 0, fellAt: -9, jumpAt: -9 };
}
// Back on the horse. The timer must land on exactly 0, or the rider counts as fallen for the rest of the race.
// A jump right in front of a standing horse is walked around, since there would be no time to react.
function mount(r) {
  r.down = r.hop = r.hit = 0;
  if (r.track.jumps[r.next] - r.x < 9) r.next++;
}
function tap(r, t) {
  if (r.time || t - r.last < 1 / RULES.maxTapRate) return false;
  r.last = t; r.taps++;
  if (r.down > 0) { r.down -= RULES.downPerTap; if (r.down <= 0) mount(r); return true; }
  r.drive = Math.min(RULES.driveCap, r.drive + RULES.drivePerTap * (r.stam > .02 ? 1 : RULES.tired));
  r.stam = Math.max(0, r.stam - RULES.stamK / (r.s.endurance + 20));
  r.wob += RULES.wobK / (r.s.stability + RULES.wobC);
  return true;
}
// Every jump opens a target. Hit it before it closes or the rider falls. Stability buys time and a bigger target.
const hopTime = r => (.8 + r.s.stability * .018) * r.track.quick, hopSize = r => (38 + r.s.stability * .7) * r.track.size;
function hop(r, t) {
  if (r.time || r.down > 0 || !r.hop || r.hit || t > r.hop) return false;
  r.hit = 1; return true;
}
function finish(r, t) {
  if (r.x < r.track.length) return false;
  r.time = t - Math.min(RULES.dt, (r.x - r.track.length) / Math.max(1, r.v)); r.down = 0;
  return true;
}
function step(r, t) {
  if (r.time) { r.v *= .985; r.x += r.v * RULES.dt; r.wob *= .97; return; }
  const dt = RULES.dt;
  if (r.down > 0) {
    r.down -= dt; r.v *= .93; r.drive = 0; r.wob = .15; r.x += r.v * dt;
    if (finish(r, t)) return; // tumbling over the line still counts
    r.hop = r.hit = 0; if (r.x >= r.track.jumps[r.next]) r.next++; // slid past a jump
    r.stam = Math.min(1, r.stam + RULES.stamRest * dt);
    if (r.down <= 0) mount(r);
    return;
  }
  r.drive *= Math.exp(-RULES.driveDecay * dt);
  r.wob = Math.max(0, r.wob - RULES.wobDecay * dt);
  r.stam = Math.min(1, r.stam + RULES.stamRest * dt);
  const top = RULES.topBase + RULES.topPer * r.s.speed;
  r.v += (top * r.drive - r.v) * RULES.accel * dt;
  r.x += r.v * dt;
  if (finish(r, t)) return;
  const j = r.track.jumps[r.next];
  if (j && !r.hop && (j - r.x) / Math.max(6, r.v) < hopTime(r) + .15) { r.hop = t + hopTime(r); r.hit = 0; }
  if (j && r.x >= j) { if (r.hit) r.jumpAt = t; else { r.wob = 1; r.bad++; } r.next++; r.hop = r.hit = 0; }
  if (r.wob >= 1) {
    r.falls++; r.fellAt = t;
    r.down = RULES.downTime + RULES.armHelp * (r.limbs[0] + r.limbs[1]) / 2;
  }
}
// Computer rider: taps at its own pace and eases off when it thinks it's about to fall.
// miss = how often it misses a jump target
function newBot(rate, nerve, rnd, miss = .08) { return { rate, nerve, rnd, miss, saw: -1, at: 0, next: rnd() * .3, seen: [] }; }
function botTap(b, r, t) {
  b.seen.push(r.wob); if (b.seen.length > 14) b.seen.shift(); // reacts about 1/4 s late
  if (r.hop && b.saw !== r.next) { b.saw = r.next; b.at = b.rnd() < b.miss ? 0 : r.hop - hopTime(r) * (.2 + .5 * b.rnd()); }
  if (b.at && t >= b.at) { hop(r, t); b.at = 0; }
  if (t < b.next) return;
  b.next = t + (1 / b.rate) * (.65 + .7 * b.rnd());
  if (r.down > 0) { tap(r, t); return; }
  const left = (r.track.length - r.x) / Math.max(4, r.v);
  const limit = left < 1.2 ? 1.1 : b.nerve + (b.rnd() - .5) * .3;
  if (b.seen[0] < limit) tap(r, t);
}
function rng(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
// ---- end of race rules ----
