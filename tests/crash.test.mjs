// Tests del juego propio "Crash" multijugador (ronda global + SSE + provably fair).
// Solo node:test + node:assert + fetch nativo; sin dependencias externas.
//
//   node --test tests/crash.test.mjs
//
// Los servidores de prueba usan timings cortos por env (CRASH_WAIT_MS, CRASH_CRASHED_MS,
// CRASH_GROWTH_K, CRASH_BOTS=0): la suite no espera los 7 s reales de WAITING.
// Hooks solo con CRASH_TEST_HOOKS=1: CRASH_TEST_FORCE_CRASH y CRASH_TEST_FAIL_WIN.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  crashPoint,
  validateBet,
  payoutForCashout,
  theoreticalCrashRtp,
  simulateCrashRtp,
  generateSeed,
  seedHash,
  verifySeedHash,
  crashPointFromSeed,
  MIN_BET_CENTS,
  MAX_BET_CENTS,
} from '../src/crash.mjs';
import { mulberry32 } from '../src/own-game.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-crash-multi-'));

const moneyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
});
const fmtMoney = (cents) => moneyFmt.format(cents / 100);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

// Timings de test por defecto (rápidos). Cada test puede pisarlos con env.
const FAST_ENV = {
  CRASH_WAIT_MS: '700',
  CRASH_CRASHED_MS: '300',
  CRASH_GROWTH_K: '1.5',
  CRASH_BOTS: '0',
};

async function startServer({ dbPath, env = {} }) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const childEnv = {
    ...process.env,
    OWN_GAME_RTP: '',
    OWN_GAME_TEST_HOOKS: '0',
    OWN_GAME_TEST_FAIL_WIN: '',
    OWN_GAME_TEST_FORCE_REELS: '',
    OWN_GAME_WALLET_BASE_URL: '',
    RULETA_TEST_HOOKS: '0',
    RULETA_TEST_FAIL_WIN: '',
    RULETA_TEST_FORCE_NUMBER: '',
    CRASH_TEST_HOOKS: '0',
    CRASH_TEST_FAIL_WIN: '',
    CRASH_TEST_FORCE_CRASH: '',
    ...FAST_ENV,
    ...env,
    PORT: String(port),
    CASINO_DB: dbPath,
  };
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => {
    logs += d.toString();
  });
  proc.stderr.on('data', (d) => {
    logs += d.toString();
  });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`El server salió antes de tiempo:\n${logs}`);
    try {
      const res = await fetch(`${baseUrl}/login`);
      if (res.status === 200) {
        return {
          proc,
          baseUrl,
          dbPath,
          getLogs: () => logs,
          stop: () =>
            new Promise((resolve) => {
              // En Windows/POSIX un proceso matado puede tener exitCode null y signalCode seteado.
              if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
              proc.once('exit', () => resolve());
              proc.kill();
            }),
        };
      }
    } catch {
      /* todavía arrancando */
    }
    await sleep(100);
  }
  throw new Error(`El server no levantó a tiempo:\n${logs}`);
}

function readDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function cookieFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const raw = list.find((c) => c.startsWith('demo_session='));
  if (raw) return raw.split(';')[0];
  const single = res.headers.get('set-cookie') || '';
  return single.startsWith('demo_session=') ? single.split(';')[0] : '';
}

async function request(baseUrl, pathname, { method = 'GET', cookie = '', form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let payload;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  return { res, text, cookie: cookieFrom(res) };
}

const login = (baseUrl, email, password) => request(baseUrl, '/login', { method: 'POST', form: { email, password } });

async function getJson(baseUrl, pathname, cookie = '') {
  const res = await fetch(`${baseUrl}${pathname}`, {
    headers: { accept: 'application/json', ...(cookie ? { cookie } : {}) },
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    /* queda null */
  }
  return { res, status: res.status, payload, text };
}

async function postJson(baseUrl, pathname, cookie, body, { raw = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers,
    body: raw ? body : JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    /* queda null */
  }
  return { res, status: res.status, payload, text };
}

const crashBet = (baseUrl, cookie, body) => postJson(baseUrl, '/api/crash/bet', cookie, body);
const crashCashout = (baseUrl, cookie) => postJson(baseUrl, '/api/crash/cashout', cookie, {});

/* ---------- Helpers de la ronda global ---------- */

async function getState(baseUrl, cookie) {
  const r = await getJson(baseUrl, '/api/crash/state', cookie);
  assert.equal(r.status, 200, r.text);
  return r.payload;
}

async function waitPhase(baseUrl, cookie, phases, { minRemainMs = 0, timeoutMs = 10000, where = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const st = await getState(baseUrl, cookie);
    last = st;
    if (phases.includes(st.phase)) {
      const remain = Number(st.phaseEndsAt) - Date.now();
      if (st.phase !== 'waiting' || remain >= minRemainMs) {
        if (!where || where(st)) return st;
      }
    }
    await sleep(15);
  }
  throw new Error(
    `timeout esperando fase ${phases.join('/')} (minRemain ${minRemainMs}); último estado: ${JSON.stringify(last && { phase: last.phase, roundId: last.roundId, remain: last.phaseEndsAt - Date.now() })}`,
  );
}

// Apuesta en WAITING reintentando si la ventana se cerró justo antes del POST.
async function placeBetInWaiting(baseUrl, cookie, body, { retries = 4, minRemainMs = 260 } = {}) {
  for (let attempt = 0; attempt < retries; attempt++) {
    await waitPhase(baseUrl, cookie, ['waiting'], { minRemainMs });
    const r = await crashBet(baseUrl, cookie, body);
    if (r.status === 200) return r;
    if (r.status === 409 && r.payload?.error?.code === 'BETTING_CLOSED') continue;
    return r;
  }
  throw new Error('no se pudo apostar en WAITING tras varios intentos');
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 20, label = 'condición' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout esperando ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

// SSE: abre el stream y va parseando eventos en segundo plano.
async function openSse(baseUrl, cookie) {
  const ctrl = new AbortController();
  const res = await fetch(`${baseUrl}/api/crash/stream`, {
    headers: { cookie, accept: 'text/event-stream' },
    signal: ctrl.signal,
  });
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  (async () => {
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const rawBlock = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = 'message';
          const dataLines = [];
          for (const line of rawBlock.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length) {
            let data = null;
            try {
              data = JSON.parse(dataLines.join('\n'));
            } catch {
              /* deja null */
            }
            events.push({ event, data, raw: rawBlock });
          }
        }
      }
    } catch {
      /* stream abortado al cerrar */
    }
  })();
  return {
    res,
    events,
    close: () => {
      try {
        ctrl.abort();
      } catch {}
    },
  };
}

async function waitEvent(sse, predicate, { timeoutMs = 9000, from = 0, label = 'evento SSE' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let i = from;
  while (Date.now() < deadline) {
    while (i < sse.events.length) {
      const e = sse.events[i++];
      if (predicate(e)) return e;
    }
    await sleep(12);
  }
  throw new Error(
    `timeout esperando ${label}; eventos vistos: ${sse.events.map((e) => e.event).join(', ')}`,
  );
}

/* ---------- Helpers de DB / ledger ---------- */

function snapshot(dbPath, userId) {
  return readDb(dbPath, (db) => {
    const w = db.prepare('SELECT real_cents, bonus_cents FROM wallets WHERE user_id = ?').get(userId);
    const real = Number(w?.real_cents || 0);
    const bonus = Number(w?.bonus_cents || 0);
    const ledgerReal = Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
             FROM ledger_lines WHERE account_id = ?`,
        )
        .get(`user:${userId}:real`).s,
    );
    const ledgerBonus = Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
             FROM ledger_lines WHERE account_id = ?`,
        )
        .get(`user:${userId}:bonus`).s,
    );
    return {
      real,
      bonus,
      total: real + bonus,
      ledgerReal,
      ledgerBonus,
      ledgerTotal: ledgerReal + ledgerBonus,
      entries: Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get().n),
      lines: Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_lines').get().n),
      walletBets: Number(db.prepare('SELECT COUNT(*) AS n FROM bets').get().n),
      globalSum: Number(
        db
          .prepare(
            `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
               FROM ledger_lines`,
          )
          .get().s,
      ),
    };
  });
}

function assertLedgerHealthy(dbPath) {
  return readDb(dbPath, (db) => {
    const globalSum = Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
             FROM ledger_lines`,
        )
        .get().s,
    );
    assert.equal(globalSum, 0, 'SUM(saldos de todas las cuentas) tiene que ser 0');
    const unbalanced = db
      .prepare(
        `SELECT e.entry_group AS g, COUNT(*) AS lines,
                COALESCE(SUM(CASE WHEN l.direction = 'debit' THEN l.amount_cents END), 0) AS debits,
                COALESCE(SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents END), 0) AS credits
           FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
          GROUP BY e.entry_group
         HAVING lines < 2 OR debits <> credits`,
      )
      .all();
    assert.equal(unbalanced.length, 0, `asientos desbalanceados: ${JSON.stringify(unbalanced)}`);
    const users = db
      .prepare(
        `SELECT u.id,
                COALESCE(w.real_cents, 0) AS cache_real,
                COALESCE(w.bonus_cents, 0) AS cache_bonus,
                COALESCE((SELECT SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents ELSE -l.amount_cents END)
                            FROM ledger_lines l WHERE l.account_id = 'user:' || u.id || ':real'), 0) AS ledger_real,
                COALESCE((SELECT SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents ELSE -l.amount_cents END)
                            FROM ledger_lines l WHERE l.account_id = 'user:' || u.id || ':bonus'), 0) AS ledger_bonus
           FROM users u LEFT JOIN wallets w ON w.user_id = u.id`,
      )
      .all();
    for (const u of users) {
      assert.equal(Number(u.cache_real), Number(u.ledger_real), `caché real != ledger del usuario ${u.id}`);
      assert.equal(Number(u.cache_bonus), Number(u.ledger_bonus), `caché bonus != ledger del usuario ${u.id}`);
    }
    return { globalSum, usersChecked: users.length };
  });
}

function crashLedgerKinds(dbPath) {
  return readDb(dbPath, (db) =>
    db
      .prepare(
        `SELECT e.id, e.kind, e.ref, b.kind AS wallet_kind, b.amount_cents, b.status, b.game, b.round_id
           FROM ledger_entries e JOIN bets b ON b.transaction_id = e.ref
          WHERE b.game = 'crash' ORDER BY e.id`,
      )
      .all(),
  );
}

function readBet(dbPath, roundId, userId) {
  return readDb(dbPath, (db) =>
    db.prepare('SELECT * FROM crash_bets WHERE round_id = ? AND user_id = ?').get(roundId, userId),
  );
}

function readRound(dbPath, roundId) {
  return readDb(dbPath, (db) => db.prepare('SELECT * FROM crash_rounds_multi WHERE id = ?').get(roundId));
}

test.after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

/* ------------------------------------------------------------------ */
/* 1. RTP puro + provably fair puro                                    */
/* ------------------------------------------------------------------ */

test('1. Crash RTP (200.000 rondas a 2.00×) y provably fair puro: seed, sha256 y crash derivado', () => {
  // Función pura del punto de crash (house edge 1%).
  assert.equal(crashPoint(1), 1.0);
  assert.equal(crashPoint(0.5), 1.98);
  assert.ok(Math.abs(theoreticalCrashRtp(2) - 0.9924812) < 1e-6);
  const rnd = mulberry32(0xc0ffee);
  const res = simulateCrashRtp(rnd, { spins: 200000, target: 2, betCents: 100 });
  assert.equal(res.spins, 200000);
  assert.ok(res.measuredRtp >= 0.97 && res.measuredRtp <= 1.0, `RTP medido ${res.measuredRtp}`);
  assert.ok(Math.abs(res.measuredRtp - res.theoreticalRtp) < 0.01);
  assert.ok(validateBet(MIN_BET_CENTS).ok && validateBet(MAX_BET_CENTS).ok);
  assert.equal(payoutForCashout(100, 2.5), 250);

  // Provably fair puro: seed de 32 bytes (64 hex), hash sha256 y derivación determinista.
  const seed = generateSeed();
  assert.match(seed, /^[0-9a-f]{64}$/);
  const hash = seedHash(seed);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, crypto.createHash('sha256').update(seed).digest('hex'));
  assert.equal(verifySeedHash(seed, hash), true);
  assert.equal(verifySeedHash(`${seed.slice(0, 62)}00`, hash), false);
  assert.equal(verifySeedHash(seed, 'no-es-hex'), false);

  const cp = crashPointFromSeed(seed);
  assert.equal(crashPointFromSeed(seed), cp, 'derivación determinista');
  const digest = crypto.createHash('sha256').update(seed).digest();
  const u = (digest.readUIntBE(0, 6) + 1) / 2 ** 48;
  assert.equal(cp, crashPoint(u), 'misma fórmula: crash = max(1, 0.99/U) con U de sha256(seed)');
  assert.throws(() => crashPointFromSeed('abc'), RangeError);

  // Distribución estable: P(crash >= 2) ≈ 0.4975 (house edge 1%).
  let ge2 = 0;
  const N = 4000;
  for (let i = 0; i < N; i++) {
    const c = crashPointFromSeed(generateSeed());
    assert.ok(Number.isFinite(c) && c >= 1);
    if (c >= 2) ge2++;
  }
  const ratio = ge2 / N;
  assert.ok(ratio > 0.44 && ratio < 0.56, `P(crash>=2) medida ${ratio}`);
});

/* ------------------------------------------------------------------ */
/* 2. SSE + WAITING/RUNNING + idempotencia + sin seed antes de tiempo  */
/* ------------------------------------------------------------------ */

test('2. SSE y flujo WAITING→RUNNING: snapshot, apuesta, cashout idempotente, sin seed antes del crash', async () => {
  const dbPath = path.join(TMP_ROOT, 'sse.db');
  const srv = await startServer({
    dbPath,
    env: { CRASH_TEST_HOOKS: '1', CRASH_TEST_FORCE_CRASH: '100', CRASH_GROWTH_K: '2.5', CRASH_WAIT_MS: '850', CRASH_CRASHED_MS: '300' },
  });
  let sse = null;
  try {
    // Sin sesión: 401 en stream, bet y cashout.
    assert.equal((await fetch(`${srv.baseUrl}/api/crash/stream`)).status, 401);
    assert.equal((await postJson(srv.baseUrl, '/api/crash/bet', '', { betCents: 100 })).status, 401);
    assert.equal((await postJson(srv.baseUrl, '/api/crash/cashout', '', {})).status, 401);

    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbPath, userId);
    assert.equal(initial.total, 100000);

    // SSE: 200 + content-type text/event-stream + snapshot inicial 'state'.
    sse = await openSse(srv.baseUrl, cookie);
    assert.equal(sse.res.status, 200);
    assert.match(sse.res.headers.get('content-type') || '', /^text\/event-stream/);
    const first = await waitEvent(sse, (e) => e.event === 'state', { label: 'state inicial' });
    assert.ok(['waiting', 'running', 'crashed'].includes(first.data.phase));
    assert.equal(first.data.balanceCents, 100000);
    assert.equal(typeof first.data.round.seedHash, 'string');
    assert.match(first.data.round.seedHash, /^[0-9a-f]{64}$/);
    assert.ok(Array.isArray(first.data.history));
    assert.ok(Array.isArray(first.data.bets));
    if (first.data.phase !== 'crashed') {
      assert.equal(first.data.seed, undefined, 'la seed no se publica antes de crashear');
      assert.equal(first.data.round.crashPoint, undefined, 'el crash point no se filtra antes de crashear');
      assert.equal(first.data.round.seed, undefined);
    }

    // Apuesta en WAITING.
    const bet = await placeBetInWaiting(srv.baseUrl, cookie, { betCents: 100 });
    assert.equal(bet.status, 200, bet.text);
    assert.equal(bet.payload.status, 'placed');
    assert.equal(bet.payload.betCents, 100);
    assert.equal(bet.payload.balanceCents, 99900);
    const roundId = bet.payload.roundId;
    assert.equal(typeof roundId, 'number');
    const dbRound = readRound(dbPath, roundId);
    assert.match(dbRound.seed_hash, /^[0-9a-f]{64}$/);
    assert.equal(seedHash(dbRound.seed), dbRound.seed_hash, 'seed_hash = sha256(seed)');

    // Snapshot en WAITING: mi apuesta visible, sin seed.
    const stWait = await getState(srv.baseUrl, cookie);
    if (stWait.phase === 'waiting') {
      assert.equal(stWait.myBet.betId, bet.payload.betId);
      assert.equal(stWait.myBet.status, 'placed');
      assert.equal(stWait.myBet.betCents, 100);
      assert.equal(stWait.seed, undefined);
    }
    assert.equal(initial.entries !== snapshot(dbPath, userId).entries, true, 'el bet movió el ledger');

    // Doble apuesta en la misma ronda → 409 ALREADY_BET sin mover plata.
    const dup = await crashBet(srv.baseUrl, cookie, { betCents: 100 });
    assert.equal(dup.status, 409, dup.text);
    assert.equal(dup.payload?.error?.code, 'ALREADY_BET');
    assert.equal(snapshot(dbPath, userId).total, 99900);

    // Cashout en WAITING → 409 ROUND_NOT_RUNNING (si todavía no arrancó).
    const stNow = await getState(srv.baseUrl, cookie);
    if (stNow.phase === 'waiting') {
      const early = await crashCashout(srv.baseUrl, cookie);
      assert.equal(early.status, 409, early.text);
      assert.equal(early.payload?.error?.code, 'ROUND_NOT_RUNNING');
    }

    // Esperar RUNNING y cobrar antes del crash.
    const tick = await waitEvent(sse, (e) => e.event === 'tick' && e.data.roundId === roundId && e.data.phase === 'running', {
      label: 'primer tick de la ronda',
    });
    assert.equal(tick.data.multiplier, 1);
    await sleep(80);
    const co = await crashCashout(srv.baseUrl, cookie);
    assert.equal(co.status, 200, co.text);
    assert.equal(co.payload.busted, false);
    assert.ok(co.payload.multiplier >= 1.02, `multiplier ${co.payload.multiplier}`);
    assert.equal(co.payload.crashPoint, undefined, 'el cashout no revela el crash point mientras la ronda sigue');
    const winCents = co.payload.winCents;
    assert.equal(winCents, Math.round(100 * co.payload.multiplier));
    assert.equal(co.payload.balanceCents, 99900 + winCents);

    // Idempotencia: segundo POST devuelve lo mismo y NO vuelve a acreditar.
    const co2 = await crashCashout(srv.baseUrl, cookie);
    assert.equal(co2.status, 200, co2.text);
    assert.equal(co2.payload.multiplier, co.payload.multiplier);
    assert.equal(co2.payload.winCents, winCents);
    assert.equal(co2.payload.balanceCents, 99900 + winCents, 'no se acreditó dos veces');
    const afterCo = snapshot(dbPath, userId);
    assert.equal(afterCo.total, 99900 + winCents);
    assert.equal(afterCo.total, afterCo.ledgerTotal);
    assert.equal(afterCo.globalSum, 0);
    const row = readBet(dbPath, roundId, userId);
    assert.equal(row.status, 'cashed_out');
    assert.equal(Number(row.payout_cents), winCents);
    assert.equal(Number(row.cashout_mult_x100), Math.round(co.payload.multiplier * 100));
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE game = 'crash' AND kind = 'win' AND round_id = ?").get(`crash-m-${roundId}`).n)),
      1,
      'un solo win en el ledger para la ronda',
    );

    // Evento cashout en SSE + crashed con seed revelada y hash verificable.
    const cashEv = await waitEvent(sse, (e) => e.event === 'cashout' && e.data.betId === bet.payload.betId, { label: 'evento cashout' });
    assert.equal(cashEv.data.winCents, winCents);
    assert.equal(cashEv.data.multiplierX100, Math.round(co.payload.multiplier * 100));
    assert.equal(cashEv.data.isBot, false);
    const crashEv = await waitEvent(sse, (e) => e.event === 'crashed' && e.data.roundId === roundId, { label: 'evento crashed' });
    assert.equal(crashEv.data.crashPoint, 100);
    assert.match(crashEv.data.seed, /^[0-9a-f]{64}$/);
    assert.equal(verifySeedHash(crashEv.data.seed, crashEv.data.seedHash), true, 'sha256(seed) == seed_hash');
    assert.equal(crashEv.data.seed, dbRound.seed);
    const myRowInCrash = crashEv.data.bets.find((b) => b.betId === bet.payload.betId);
    assert.equal(myRowInCrash.status, 'cashed_out');
    assert.equal(myRowInCrash.payoutCents, winCents);
    assert.ok(crashEv.data.history.some((h) => h.roundId === roundId && h.crashPoint === 100));

    // La seed NUNCA apareció en eventos previos al crashed de esta ronda.
    const crashIdx = sse.events.findIndex((e) => e.event === 'crashed' && e.data.roundId === roundId);
    const beforeCrash = sse.events.slice(0, crashIdx).map((e) => e.raw).join('\n');
    assert.ok(!beforeCrash.includes(dbRound.seed), 'la seed no se filtró antes de tiempo');
    assert.ok(sse.events.slice(0, crashIdx).every((e) => e.event !== 'state' || e.data.seed === undefined));

    // Nueva ronda WAITING por SSE.
    const waitingEv = await waitEvent(sse, (e) => e.event === 'waiting' && e.data.roundId !== roundId, { from: crashIdx, label: 'evento waiting' });
    assert.notEqual(waitingEv.data.roundId, roundId);
    assert.match(waitingEv.data.round.seedHash, /^[0-9a-f]{64}$/);
    assert.equal(waitingEv.data.round.crashPoint, undefined);
    assert.equal(typeof waitingEv.data.phaseEndsAt, 'number');

    // Eventos SSE observados: state, tick, bet, cashout, crashed y waiting.
    const kinds = new Set(sse.events.map((e) => e.event));
    for (const expected of ['state', 'tick', 'bet', 'cashout', 'crashed', 'waiting']) {
      assert.ok(kinds.has(expected), `falta el evento SSE ${expected}; vistos: ${[...kinds].join(', ')}`);
    }

    assertLedgerHealthy(dbPath);
  } finally {
    if (sse) sse.close();
    await srv.stop();
  }
});

/* ------------------------------------------------------------------ */
/* 3. Provably fair en vivo (sin hooks)                                */
/* ------------------------------------------------------------------ */

test('3. Provably fair en vivo: hash comprometido antes, seed revelada al crashear y crash derivado coincide', async () => {
  const dbPath = path.join(TMP_ROOT, 'fair.db');
  const srv = await startServer({
    dbPath,
    env: { CRASH_TEST_HOOKS: '0', CRASH_GROWTH_K: '2.5', CRASH_WAIT_MS: '450', CRASH_CRASHED_MS: '250' },
  });
  let sse = null;
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    sse = await openSse(srv.baseUrl, cookie);
    const stateEv = await waitEvent(sse, (e) => e.event === 'state', { label: 'state' });
    const startIdx = sse.events.length;
    if (stateEv.data.phase !== 'crashed') {
      assert.equal(stateEv.data.seed, undefined);
    }

    const waitingEv = await waitEvent(sse, (e) => e.event === 'waiting', { from: startIdx, timeoutMs: 9000, label: 'waiting' });
    const roundId = waitingEv.data.roundId;
    const seedHashPublished = waitingEv.data.round.seedHash;
    assert.match(seedHashPublished, /^[0-9a-f]{64}$/);
    assert.equal(waitingEv.data.round.crashPoint, undefined, 'waiting no revela el crash point');
    assert.equal(waitingEv.data.seed, undefined, 'waiting no revela la seed');

    // Mientras está viva (waiting/running), el snapshot solo muestra seedHash.
    const live = await getState(srv.baseUrl, cookie);
    if (live.roundId === roundId && live.phase !== 'crashed') {
      assert.equal(live.seed, undefined);
      assert.equal(live.crashPoint, undefined);
      assert.equal(live.seedHash, seedHashPublished);
      assert.equal(live.round.crashPoint, undefined);
    }

    const crashEv = await waitEvent(sse, (e) => e.event === 'crashed' && e.data.roundId === roundId, { timeoutMs: 9000, from: startIdx, label: 'crashed' });
    const { seed, seedHash: revealedHash, crashPoint: cp, crashPointX100: cpX100 } = crashEv.data;
    assert.match(seed, /^[0-9a-f]{64}$/);
    assert.equal(revealedHash, seedHashPublished, 'el hash revelado es el comprometido al inicio');
    assert.equal(seedHash(seed), seedHashPublished, 'sha256(seed) == seed_hash publicado');
    assert.equal(verifySeedHash(seed, seedHashPublished), true);
    assert.equal(crashPointFromSeed(seed), cp, 'el crash point sale determinísticamente de la seed');
    assert.equal(cpX100, Math.round(cp * 100));

    // Los eventos previos al crash de esa ronda no contienen la seed.
    const crashIdx = sse.events.findIndex((e) => e.event === 'crashed' && e.data.roundId === roundId);
    const beforeRaw = sse.events.slice(0, crashIdx).map((e) => e.raw).join('\n');
    assert.ok(!beforeRaw.includes(seed), 'la seed no aparece antes de crashear');

    // La DB guarda seed, hash y crash point coherentes.
    const row = readRound(dbPath, roundId);
    assert.equal(row.status, 'crashed');
    assert.equal(row.seed, seed);
    assert.equal(row.seed_hash, seedHashPublished);
    assert.equal(Number(row.crash_point_x100), cpX100);
    assert.equal(crashPointFromSeed(row.seed), Number(row.crash_point_x100) / 100);

    // El snapshot en fase crashed sí revela seed y crashPoint.
    const dead = await waitFor(async () => {
      const st = await getState(srv.baseUrl, cookie);
      return st.phase === 'crashed' && st.roundId === roundId ? st : null;
    }, { timeoutMs: 2000, label: 'snapshot crashed' }).catch(() => null);
    if (dead) {
      assert.equal(dead.seed, seed);
      assert.equal(dead.crashPoint, cp);
    }
  } finally {
    if (sse) sse.close();
    await srv.stop();
  }
});

/* ------------------------------------------------------------------ */
/* 4. Auto-cashout server-side                                         */
/* ------------------------------------------------------------------ */

test('4. Auto-cashout: el motor cobra al alcanzar el objetivo una sola vez; si el crash llega antes, pierde', async () => {
  // A) auto-cobro alcanzado (crash forzado a 100×)
  const dbA = path.join(TMP_ROOT, 'auto-a.db');
  const srvA = await startServer({
    dbPath: dbA,
    env: { CRASH_TEST_HOOKS: '1', CRASH_TEST_FORCE_CRASH: '100', CRASH_GROWTH_K: '2.5', CRASH_WAIT_MS: '700', CRASH_CRASHED_MS: '300' },
  });
  try {
    const log = await login(srvA.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbA, userId);
    const betCents = 200;
    const bet = await placeBetInWaiting(srvA.baseUrl, cookie, { betCents, autoCashoutX100: 110 });
    assert.equal(bet.status, 200, bet.text);
    assert.equal(bet.payload.autoCashoutX100, 110);
    const roundId = bet.payload.roundId;

    const settled = await waitFor(
      () => {
        const row = readBet(dbA, roundId, userId);
        return row && row.status === 'cashed_out' ? row : null;
      },
      { timeoutMs: 5000, intervalMs: 15, label: 'auto-cashout' },
    );
    const multX100 = Number(settled.cashout_mult_x100);
    assert.ok(multX100 >= 110, `debería cobrar en >= 1.10× (cobró ${multX100 / 100}×)`);
    const payout = Math.round((betCents * multX100) / 100);
    assert.equal(Number(settled.payout_cents), payout);
    assert.ok(settled.cashed_at, 'cashed_at registrado');
    assert.ok(Number.isSafeInteger(Number(settled.win_tx_id)) || typeof settled.win_tx_id === 'string');

    const snap1 = snapshot(dbA, userId);
    assert.equal(snap1.total, initial.total - betCents + payout);
    assert.equal(snap1.total, snap1.ledgerTotal);
    assert.equal(snap1.globalSum, 0);
    const wins1 = readDb(dbA, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE game='crash' AND kind='win' AND round_id = ?").get(`crash-m-${roundId}`).n));
    assert.equal(wins1, 1, 'un solo win acreditado');

    // Esperar un poco más (y el crash): no debe volver a acreditar ni cambiar el estado.
    await waitFor(
      async () => {
        const st = await getState(srvA.baseUrl, cookie);
        return st.phase === 'crashed' && st.roundId === roundId;
      },
      { timeoutMs: 6000, label: 'crash de la ronda' },
    );
    const snap2 = snapshot(dbA, userId);
    assert.equal(snap2.total, snap1.total, 'sin doble acreditación');
    assert.equal(snap2.entries, snap1.entries, 'sin asientos extra');
    const wins2 = readDb(dbA, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE game='crash' AND kind='win' AND round_id = ?").get(`crash-m-${roundId}`).n));
    assert.equal(wins2, 1);
    const rowAfter = readBet(dbA, roundId, userId);
    assert.equal(rowAfter.status, 'cashed_out', 'sigue cobrada después del crash');
    assert.equal(Number(rowAfter.payout_cents), payout);
    // Un POST manual de cashout después de cobrado es idempotente (mismo resultado).
    const replay = await crashCashout(srvA.baseUrl, cookie);
    assert.equal(replay.status, 200, replay.text);
    if (!replay.payload.busted) {
      assert.equal(replay.payload.winCents, payout);
      assert.equal(replay.payload.multiplier, multX100 / 100);
    }
    assert.equal(snapshot(dbA, userId).total, snap1.total);
    assertLedgerHealthy(dbA);
  } finally {
    await srvA.stop();
  }

  // B) objetivo inalcanzable (crash forzado a 1.05× con auto a 2.00×) → pierde la apuesta.
  const dbB = path.join(TMP_ROOT, 'auto-b.db');
  const srvB = await startServer({
    dbPath: dbB,
    env: { CRASH_TEST_HOOKS: '1', CRASH_TEST_FORCE_CRASH: '1.05', CRASH_GROWTH_K: '2.5', CRASH_WAIT_MS: '600', CRASH_CRASHED_MS: '300' },
  });
  try {
    const log = await login(srvB.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbB, userId);
    const bet = await placeBetInWaiting(srvB.baseUrl, cookie, { betCents: 150, autoCashoutX100: 200 });
    assert.equal(bet.status, 200, bet.text);
    const roundId = bet.payload.roundId;
    await waitFor(
      () => {
        const row = readBet(dbB, roundId, userId);
        return row && row.status === 'lost' ? row : null;
      },
      { timeoutMs: 5000, intervalMs: 15, label: 'bet lost' },
    );
    const row = readBet(dbB, roundId, userId);
    assert.equal(row.payout_cents, 0);
    assert.equal(row.cashout_mult_x100, null);
    const after = snapshot(dbB, userId);
    assert.equal(after.total, initial.total - 150);
    assert.equal(after.total, after.ledgerTotal);
    assert.equal(after.globalSum, 0);
    assert.equal(
      readDb(dbB, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE game='crash' AND kind='win' AND round_id = ?").get(`crash-m-${roundId}`).n)),
      0,
      'no se acreditó ningún win',
    );
    assert.equal(readRound(dbB, roundId).status, 'crashed');
    assertLedgerHealthy(dbB);
  } finally {
    await srvB.stop();
  }
});

/* ------------------------------------------------------------------ */
/* 5. Cobrar tarde → busted; placed → lost al crashear                 */
/* ------------------------------------------------------------------ */

test('5. Cobrar después del crash → busted sin acreditar; las apuestas placed quedan lost', async () => {
  const dbPath = path.join(TMP_ROOT, 'late.db');
  const srv = await startServer({
    dbPath,
    env: { CRASH_TEST_HOOKS: '1', CRASH_TEST_FORCE_CRASH: '1.05', CRASH_GROWTH_K: '2.5', CRASH_WAIT_MS: '700', CRASH_CRASHED_MS: '450' },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbPath, userId);
    const betCents = 300;
    const bet = await placeBetInWaiting(srv.baseUrl, cookie, { betCents });
    assert.equal(bet.status, 200, bet.text);
    const roundId = bet.payload.roundId;

    // Esperar a que la ronda crashee (1.05× → ~20 ms de vuelo) y la apuesta quede lost.
    await waitFor(
      () => {
        const row = readBet(dbPath, roundId, userId);
        const round = readRound(dbPath, roundId);
        return row && row.status === 'lost' && round && round.status === 'crashed';
      },
      { timeoutMs: 5000, intervalMs: 15, label: 'crash + bet lost' },
    );
    const row = readBet(dbPath, roundId, userId);
    assert.equal(row.payout_cents, 0);
    assert.equal(row.cashout_mult_x100, null);
    assert.equal(Number(readRound(dbPath, roundId).crash_point_x100), 105);

    const beforeCo = snapshot(dbPath, userId);
    assert.equal(beforeCo.total, initial.total - betCents, 'la apuesta ya estaba debitada');

    // Cashout tarde → 200 con busted: true, crashPoint, sin acreditar.
    const late = await crashCashout(srv.baseUrl, cookie);
    assert.equal(late.status, 200, late.text);
    assert.equal(late.payload.busted, true);
    assert.equal(late.payload.crashPoint, 1.05);
    assert.equal(late.payload.winCents, 0);
    assert.equal(late.payload.balanceCents, initial.total - betCents);
    const late2 = await crashCashout(srv.baseUrl, cookie);
    assert.equal(late2.status, 200, late2.text);
    assert.equal(late2.payload.busted, true);
    assert.equal(late2.payload.winCents, 0);

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, initial.total - betCents);
    assert.equal(after.total, after.ledgerTotal);
    assert.equal(after.globalSum, 0);
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE game='crash' AND kind='win' AND round_id = ?").get(`crash-m-${roundId}`).n)),
      0,
      'no hay win en el ledger',
    );
    assert.equal(readBet(dbPath, roundId, userId).status, 'lost');
    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});

/* ------------------------------------------------------------------ */
/* 6. Rechazos                                                         */
/* ------------------------------------------------------------------ */

test('6. Rechazos: apuestas/auto inválidos, bet en RUNNING, doble apuesta, sin saldo, congelado, sin sesión y sin apuesta', async () => {
  const dbPath = path.join(TMP_ROOT, 'reject.db');
  const srv = await startServer({
    dbPath,
    env: { CRASH_TEST_HOOKS: '1', CRASH_TEST_FORCE_CRASH: '100', CRASH_GROWTH_K: '2.5', CRASH_WAIT_MS: '1400', CRASH_CRASHED_MS: '300' },
  });
  try {
    // Sin sesión.
    assert.equal((await fetch(`${srv.baseUrl}/api/crash/stream`)).status, 401);
    assert.equal((await postJson(srv.baseUrl, '/api/crash/bet', '', { betCents: 100 })).status, 401);
    assert.equal((await postJson(srv.baseUrl, '/api/crash/cashout', '', {})).status, 401);

    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const before = snapshot(dbPath, userId);

    // Bodies inválidos → 400 INVALID_BET sin tocar nada.
    const rawCases = [
      JSON.stringify({ betCents: 0 }),
      JSON.stringify({ betCents: -10 }),
      JSON.stringify({ betCents: 5001 }),
      JSON.stringify({ betCents: 10.5 }),
      JSON.stringify({ betCents: '100' }),
      JSON.stringify({ betCents: null }),
      JSON.stringify({ betCents: true }),
      JSON.stringify({}),
      JSON.stringify([100]),
      'esto no es json',
    ];
    for (const raw of rawCases) {
      const r = await postJson(srv.baseUrl, '/api/crash/bet', cookie, null, { raw });
      assert.equal(r.status, 400, `body ${raw}: ${r.text}`);
      assert.equal(r.payload?.error?.code, 'INVALID_BET', `body ${raw}`);
    }
    for (const betCents of [9, 1.5, 4999.99, 1e9, -0]) {
      const r = await crashBet(srv.baseUrl, cookie, { betCents });
      assert.equal(r.status, 400, `bet ${betCents}: ${r.text}`);
      assert.equal(r.payload?.error?.code, 'INVALID_BET');
    }
    // Auto-cobro inválido (fuera de 101..100000 o no entero).
    for (const autoCashoutX100 of [100, 100001, 1.5, '110', true, 0, -5]) {
      const r = await crashBet(srv.baseUrl, cookie, { betCents: 100, autoCashoutX100 });
      assert.equal(r.status, 400, `auto ${JSON.stringify(autoCashoutX100)}: ${r.text}`);
      assert.equal(r.payload?.error?.code, 'INVALID_BET');
    }
    const afterInvalid = snapshot(dbPath, userId);
    assert.equal(afterInvalid.total, before.total);
    assert.equal(afterInvalid.entries, before.entries);
    assert.equal(afterInvalid.walletBets, before.walletBets);

    // Sin saldo: usuario nuevo con 10 centavos.
    const email = `pobre-crash-${crypto.randomUUID().slice(0, 8)}@test.local`;
    const reg = await request(srv.baseUrl, '/register', { method: 'POST', form: { email, password: 'clave1234' } });
    assert.equal(reg.res.status, 303);
    const poorCookie = reg.cookie;
    const poorId = readDb(dbPath, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));
    const admin = await login(srv.baseUrl, 'admin@demo.com', 'admin1234');
    const wd = await request(srv.baseUrl, `/admin/user/${poorId}/withdraw`, {
      method: 'POST',
      cookie: admin.cookie,
      form: { amount: '999.90', reason: 'test crash sin saldo' },
    });
    assert.equal(wd.res.status, 303);
    const poorBefore = snapshot(dbPath, poorId);
    assert.equal(poorBefore.total, 10);
    const poorBet = await crashBet(srv.baseUrl, poorCookie, { betCents: 100 });
    assert.equal(poorBet.status, 400, poorBet.text);
    assert.equal(poorBet.payload?.error?.code, 'INSUFFICIENT_FUNDS');
    const poorAfter = snapshot(dbPath, poorId);
    assert.equal(poorAfter.total, 10, 'el saldo no se mueve');
    assert.equal(poorAfter.entries, poorBefore.entries);
    assert.equal(poorAfter.walletBets, poorBefore.walletBets);
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM crash_bets WHERE user_id = ?').get(poorId).n)),
      0,
      'no se registra apuesta si el wallet rechaza',
    );

    // Congelado: no puede apostar.
    const emailF = `frio-crash-${crypto.randomUUID().slice(0, 8)}@test.local`;
    const regF = await request(srv.baseUrl, '/register', { method: 'POST', form: { email: emailF, password: 'clave1234' } });
    assert.equal(regF.res.status, 303);
    const frozenCookie = regF.cookie;
    const frozenId = readDb(dbPath, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(emailF).id));
    const freeze = await request(srv.baseUrl, `/admin/user/${frozenId}/freeze`, {
      method: 'POST',
      cookie: admin.cookie,
      form: { reason: 'test crash congelado' },
    });
    assert.equal(freeze.res.status, 303);
    const frozenBefore = snapshot(dbPath, frozenId);
    const frozenBet = await crashBet(srv.baseUrl, frozenCookie, { betCents: 100 });
    assert.equal(frozenBet.status, 403, frozenBet.text);
    assert.equal(frozenBet.payload?.error?.code, 'ACCOUNT_FROZEN');
    const frozenAfter = snapshot(dbPath, frozenId);
    assert.equal(frozenAfter.total, frozenBefore.total);
    assert.equal(frozenAfter.entries, frozenBefore.entries);
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM crash_bets WHERE user_id = ?').get(frozenId).n)),
      0,
    );

    // Apostar durante RUNNING → 409 BETTING_CLOSED sin mover plata.
    await waitPhase(srv.baseUrl, cookie, ['running'], { timeoutMs: 8000 });
    const demoBeforeRun = snapshot(dbPath, userId);
    const inRun = await crashBet(srv.baseUrl, cookie, { betCents: 100 });
    assert.equal(inRun.status, 409, inRun.text);
    assert.equal(inRun.payload?.error?.code, 'BETTING_CLOSED');
    const frozenInRun = await crashBet(srv.baseUrl, frozenCookie, { betCents: 100 });
    assert.equal(frozenInRun.status, 403, 'congelado sigue rechazado');
    assert.equal(snapshot(dbPath, userId).total, demoBeforeRun.total);
    assert.equal(snapshot(dbPath, userId).entries, demoBeforeRun.entries);
    // Cobrar sin apuesta en la ronda → 409 NO_ACTIVE_ROUND.
    const noBet = await crashCashout(srv.baseUrl, cookie);
    assert.equal(noBet.status, 409, noBet.text);
    assert.equal(noBet.payload?.error?.code, 'NO_ACTIVE_ROUND');

    // Esperar la siguiente ronda WAITING y hacer doble apuesta + cashout prematuro.
    const next = await waitPhase(srv.baseUrl, cookie, ['waiting'], { minRemainMs: 700, timeoutMs: 8000 });
    assert.ok(next.roundId);
    const first = await crashBet(srv.baseUrl, cookie, { betCents: 100 });
    assert.equal(first.status, 200, first.text);
    assert.equal(first.payload.balanceCents, demoBeforeRun.total - 100);
    const dup = await crashBet(srv.baseUrl, cookie, { betCents: 100 });
    assert.equal(dup.status, 409, dup.text);
    assert.equal(dup.payload?.error?.code, 'ALREADY_BET');
    assert.equal(snapshot(dbPath, userId).total, demoBeforeRun.total - 100, 'la doble apuesta no debita');
    const early = await crashCashout(srv.baseUrl, cookie);
    if (early.status === 409) assert.ok(['ROUND_NOT_RUNNING', 'NO_ACTIVE_ROUND'].includes(early.payload?.error?.code), early.text);
    else assert.equal(early.status, 200, 'si la ronda ya arrancó, el cobro es válido');

    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});

/* ------------------------------------------------------------------ */
/* 7. Falla del win → rollback                                         */
/* ------------------------------------------------------------------ */

test('7. Si falla el win en el cashout → rollback firmado y saldo igual al inicial', async () => {
  const dbPath = path.join(TMP_ROOT, 'fail-win.db');
  const srv = await startServer({
    dbPath,
    env: {
      CRASH_TEST_HOOKS: '1',
      CRASH_TEST_FORCE_CRASH: '100',
      CRASH_TEST_FAIL_WIN: '1',
      CRASH_GROWTH_K: '2.5',
      CRASH_WAIT_MS: '750',
      CRASH_CRASHED_MS: '300',
    },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbPath, userId);
    assert.equal(initial.total, 100000);
    const betCents = 100;
    const bet = await placeBetInWaiting(srv.baseUrl, cookie, { betCents });
    assert.equal(bet.status, 200, bet.text);
    const roundId = bet.payload.roundId;
    await waitPhase(srv.baseUrl, cookie, ['running'], { timeoutMs: 5000 });
    await sleep(60);

    const c = await crashCashout(srv.baseUrl, cookie);
    assert.equal(c.status, 500, c.text);
    assert.equal(c.payload?.error?.code, 'CASHOUT_ABORTED');
    assert.equal(c.payload?.rolledBack, true);
    assert.equal(c.payload?.balanceCents, initial.total, 'la respuesta informa el saldo devuelto');
    assert.equal(c.payload?.betCents, betCents);

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, initial.total, 'el saldo queda igual al inicial');
    assert.equal(after.total, after.ledgerTotal, 'caché == ledger');
    assert.equal(after.globalSum, 0);
    assert.equal(after.entries, initial.entries + 2, 'bet + rollback');
    assert.equal(after.walletBets, initial.walletBets + 2, 'bet + rollback en bets');
    assert.equal(readBet(dbPath, roundId, userId).status, 'void');
    assert.equal(Number(readBet(dbPath, roundId, userId).payout_cents), 0);

    const entries = crashLedgerKinds(dbPath);
    assert.deepEqual(entries.map((e) => e.kind), ['bet', 'rollback'], 'queda bet + rollback; no hay win');
    assert.match(entries[1].ref, /^crash-r-/);
    const rbMeta = readDb(dbPath, (db) => {
      const row = db.prepare("SELECT meta FROM ledger_entries WHERE ref LIKE 'crash-r-%' ORDER BY id DESC LIMIT 1").get();
      return JSON.parse(row.meta);
    });
    assert.equal(rbMeta.originalTransactionId, entries[0].ref);
    const betRow = entries.find((e) => e.kind === 'bet');
    const rbRow = entries.find((e) => e.kind === 'rollback');
    assert.equal(betRow.status, 'rolled_back');
    assert.equal(rbRow.status, 'settled');
    assert.equal(Number(rbRow.amount_cents), betCents);

    // La ronda no queda bloqueada: se puede volver a apostar en la siguiente.
    const again = await placeBetInWaiting(srv.baseUrl, cookie, { betCents });
    assert.equal(again.status, 200, `después del rollback se puede volver a apostar: ${again.text}`);
    assertLedgerHealthy(dbPath);

    const admin = await login(srv.baseUrl, 'admin@demo.com', 'admin1234');
    const audit = await request(srv.baseUrl, '/audit', { cookie: admin.cookie });
    assert.equal(audit.res.status, 200);
    assert.ok(audit.text.includes(fmtMoney(0)));
    assert.doesNotMatch(audit.text, /DIFERENCIAS/);
  } finally {
    await srv.stop();
  }
});

/* ------------------------------------------------------------------ */
/* 8. Reinicio del server en medio de una ronda → void + rollback      */
/* ------------------------------------------------------------------ */

test('8. Reinicio con ronda running → rondas viejas void y rollback firmado de las apuestas placed', async () => {
  const dbPath = path.join(TMP_ROOT, 'restart.db');
  const env = {
    CRASH_TEST_HOOKS: '1',
    CRASH_TEST_FORCE_CRASH: '100',
    CRASH_GROWTH_K: '0.15', // crash a los ~30,7 s: la ronda sigue viva cuando matamos el server
    CRASH_WAIT_MS: '900',
    CRASH_CRASHED_MS: '300',
  };
  const envNoForce = { ...env, CRASH_TEST_FORCE_CRASH: '' };
    const srv1 = await startServer({ dbPath, env });
  let srv2 = null;
  try {
    const log = await login(srv1.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbPath, userId);
    assert.equal(initial.total, 100000);
    const betCents = 300;
    const bet = await placeBetInWaiting(srv1.baseUrl, cookie, { betCents, autoCashoutX100: 20000 });
    assert.equal(bet.status, 200, bet.text);
    const oldRoundId = bet.payload.roundId;
    await waitPhase(srv1.baseUrl, cookie, ['running'], { timeoutMs: 5000 });
    const oldRound = readRound(dbPath, oldRoundId);
    assert.equal(oldRound.status, 'running');
    const oldBet = readBet(dbPath, oldRoundId, userId);
    assert.equal(oldBet.status, 'placed');
    const beforeKill = snapshot(dbPath, userId);
    assert.equal(beforeKill.total, initial.total - betCents, 'apuesta debitada mientras corre');

    // Mata el server en medio de la ronda (SIGTERM → apagado ordenado).
    await srv1.stop();

    // La DB quedó con la ronda running y la apuesta placed (nada se resolvió todavía).
    assert.equal(readRound(dbPath, oldRoundId).status, 'running');
    assert.equal(readBet(dbPath, oldRoundId, userId).status, 'placed');

    // Arranca de nuevo sobre la misma DB: recovery = void + rollback firmado.
    // (Sin FORCE_CRASH para que la ronda nueva sea provably fair real.)
    srv2 = await startServer({ dbPath, env: envNoForce });
    const log2 = await login(srv2.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie2 = log2.cookie;
    const newRound = await waitPhase(srv2.baseUrl, cookie2, ['waiting'], {
      minRemainMs: 100,
      timeoutMs: 8000,
      where: (st) => st.roundId != null && st.roundId !== oldRoundId,
    });
    assert.notEqual(newRound.roundId, oldRoundId);

    // La apuesta pendiente se devolvió: saldo igual al inicial.
    const after = snapshot(dbPath, userId);
    assert.equal(after.total, initial.total, 'rollback devuelve la apuesta de la ronda vieja');
    assert.equal(after.total, after.ledgerTotal, 'caché == ledger');
    assert.equal(after.globalSum, 0);
    assert.equal(after.entries, initial.entries + 2, 'bet + rollback');

    // Ronda vieja void, apuesta vieja void, y el rollback quedó firmado en el ledger.
    assert.equal(readRound(dbPath, oldRoundId).status, 'void');
    assert.equal(readBet(dbPath, oldRoundId, userId).status, 'void');
    assert.equal(Number(readBet(dbPath, oldRoundId, userId).payout_cents), 0);
    const entries = crashLedgerKinds(dbPath);
    assert.deepEqual(entries.map((e) => e.kind), ['bet', 'rollback']);
    assert.match(entries[1].ref, /^crash-r-/);
    assert.equal(entries[0].status, 'rolled_back');
    assert.equal(entries[1].status, 'settled');
    const rbMeta = readDb(dbPath, (db) =>
      JSON.parse(db.prepare("SELECT meta FROM ledger_entries WHERE ref LIKE 'crash-r-%' ORDER BY id DESC LIMIT 1").get().meta),
    );
    assert.equal(rbMeta.originalTransactionId, entries[0].ref);

    // La ronda nueva arranca limpia (waiting, hash público, sin seed) y se puede apostar.
    assert.equal(newRound.phase, 'waiting');
    assert.equal(newRound.seed, undefined);
    assert.match(newRound.round.seedHash, /^[0-9a-f]{64}$/);
    const reBet = await placeBetInWaiting(srv2.baseUrl, cookie2, { betCents: 100 });
    assert.equal(reBet.status, 200, reBet.text);
    assert.notEqual(reBet.payload.roundId, oldRoundId);
    assert.equal(snapshot(dbPath, userId).total, initial.total - 100);
    assertLedgerHealthy(dbPath);
  } finally {
    try {
      await srv1.stop();
    } catch {}
    if (srv2) await srv2.stop();
  }
});

/* ------------------------------------------------------------------ */
/* 9. Invariante global con varios jugadores + bots + Ruleta           */
/* ------------------------------------------------------------------ */

test('9. Invariante global con varios jugadores y bots demo: SUM(saldos)=0, caché = ledger, bots no tocan el ledger', async () => {
  const dbPath = path.join(TMP_ROOT, 'multi.db');
  const srv = await startServer({
    dbPath,
    env: {
      CRASH_TEST_HOOKS: '1',
      CRASH_TEST_FORCE_CRASH: '100',
      CRASH_GROWTH_K: '2.5',
      CRASH_WAIT_MS: '1500',
      CRASH_CRASHED_MS: '300',
      CRASH_BOTS: '4',
    },
  });
  try {
    const log1 = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const c1 = log1.cookie;
    const id1 = 1;
    // Dos jugadores nuevos (registro con bono de alta).
    const mk = async (tag) => {
      const email = `${tag}-${crypto.randomUUID().slice(0, 8)}@test.local`;
      const reg = await request(srv.baseUrl, '/register', { method: 'POST', form: { email, password: 'clave1234' } });
      assert.equal(reg.res.status, 303);
      const id = readDb(dbPath, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));
      return { id, email, cookie: reg.cookie };
    };
    const u2 = await mk('crash-multi-a');
    const u3 = await mk('crash-multi-b');
    const b1 = snapshot(dbPath, id1);
    const b2 = snapshot(dbPath, u2.id);
    const b3 = snapshot(dbPath, u3.id);
    assert.equal(b1.total, 100000);
    assert.equal(b2.total, 100000);
    assert.equal(b3.total, 100000);

    // Los tres apuestan en la misma ronda WAITING (con margen suficiente).
    const st = await waitPhase(srv.baseUrl, c1, ['waiting'], { minRemainMs: 1000, timeoutMs: 8000 });
    const roundId = st.roundId;
    const p1 = await crashBet(srv.baseUrl, c1, { betCents: 100 });
    const p2 = await crashBet(srv.baseUrl, u2.cookie, { betCents: 200, autoCashoutX100: 115 });
    const p3 = await crashBet(srv.baseUrl, u3.cookie, { betCents: 300 });
    assert.equal(p1.status, 200, p1.text);
    assert.equal(p2.status, 200, p2.text);
    assert.equal(p3.status, 200, p3.text);
    assert.equal(p1.payload.roundId, roundId);
    assert.equal(p2.payload.roundId, roundId);
    assert.equal(p3.payload.roundId, roundId);

    // Los bots de ambiente apuestan solos durante WAITING (sin tocar el wallet).
    await waitFor(
      () =>
        readDb(dbPath, (db) => {
          const n = Number(db.prepare('SELECT COUNT(*) AS n FROM crash_bets WHERE round_id = ? AND is_bot = 1').get(roundId).n);
          return n >= 1 ? n : 0;
        }),
      { timeoutMs: 4000, intervalMs: 25, label: 'apuestas de bots' },
    );

    // Corre la ronda: jugador 1 cobra a mano; jugador 2 cobra por auto-cashout; jugador 3 no cobra.
    await waitPhase(srv.baseUrl, c1, ['running'], { timeoutMs: 6000 });
    await sleep(70);
    const co1 = await crashCashout(srv.baseUrl, c1);
    assert.equal(co1.status, 200, co1.text);
    assert.equal(co1.payload.busted, false);
    const win1 = co1.payload.winCents;
    assert.equal(win1, Math.round(100 * co1.payload.multiplier));

    // Esperar a que la ronda crashee y se resuelvan todos.
    await waitFor(
      () => {
        const round = readRound(dbPath, roundId);
        const pending = readDb(dbPath, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM crash_bets WHERE round_id = ? AND status = 'placed'").get(roundId).n));
        return round && round.status === 'crashed' && pending === 0;
      },
      { timeoutMs: 8000, intervalMs: 25, label: 'fin de la ronda' },
    );

    const r1 = readBet(dbPath, roundId, id1);
    const r2 = readBet(dbPath, roundId, u2.id);
    const r3 = readBet(dbPath, roundId, u3.id);
    assert.equal(r1.status, 'cashed_out');
    assert.equal(Number(r1.payout_cents), win1);
    assert.equal(r2.status, 'cashed_out', 'auto-cashout del jugador 2');
    assert.ok(Number(r2.cashout_mult_x100) >= 115);
    const payout2 = Math.round((200 * Number(r2.cashout_mult_x100)) / 100);
    assert.equal(Number(r2.payout_cents), payout2);
    assert.equal(r3.status, 'lost');
    assert.equal(Number(r3.payout_cents), 0);

    const a1 = snapshot(dbPath, id1);
    const a2 = snapshot(dbPath, u2.id);
    const a3 = snapshot(dbPath, u3.id);
    assert.equal(a1.total, b1.total - 100 + win1);
    assert.equal(a2.total, b2.total - 200 + payout2);
    assert.equal(a3.total, b3.total - 300);
    assert.equal(a1.globalSum, 0, 'SUM(saldos de todas las cuentas) = 0');
    assert.equal(a1.total, a1.ledgerTotal);
    assert.equal(a2.total, a2.ledgerTotal);
    assert.equal(a3.total, a3.ledgerTotal);

    // Bots: filas con is_bot=1, user_id NULL y SIN asientos en el ledger.
    const bots = readDb(dbPath, (db) => db.prepare('SELECT * FROM crash_bets WHERE round_id = ? AND is_bot = 1').all(roundId));
    assert.ok(bots.length >= 1, 'hay bots de ambiente en la ronda');
    for (const b of bots) {
      assert.equal(b.user_id, null);
      assert.ok(b.bot_name && b.bot_name.length > 0);
      assert.ok(['cashed_out', 'lost'].includes(b.status));
      assert.equal(b.bet_tx_id, null, 'los bots no tienen transacción de wallet');
    }
    // En el wallet/ledger solo hay asientos de los 3 jugadores reales: 3 bets + 2 wins.
    const ledgerRows = readDb(dbPath, (db) =>
      db.prepare("SELECT kind, amount_cents FROM bets WHERE game = 'crash' AND round_id = ? ORDER BY id").all(`crash-m-${roundId}`),
    );
    assert.equal(ledgerRows.filter((x) => x.kind === 'bet').length, 3, 'solo 3 bets reales (bots fuera del ledger)');
    assert.equal(ledgerRows.filter((x) => x.kind === 'win').length, 2, 'solo 2 wins reales');
    assert.equal(ledgerRows.filter((x) => x.kind === 'rollback').length, 0);

    // Tanda mixta con Ruleta: el invariante sigue en 0 y caché = ledger.
    const betPlans = [
      [{ type: 'red', amountCents: 100 }],
      [{ type: 'straight', value: 17, amountCents: 50 }],
    ];
    for (const plan of betPlans) {
      const s = await postJson(srv.baseUrl, '/api/ruleta/spin', c1, { bets: plan });
      assert.equal(s.status, 200, s.text);
    }
    assertLedgerHealthy(dbPath);
    assert.equal(snapshot(dbPath, id1).globalSum, 0);

    // Toda apuesta 'placed' de rondas cerradas quedó resuelta.
    const leftovers = readDb(dbPath, (db) =>
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM crash_bets b JOIN crash_rounds_multi r ON r.id = b.round_id
            WHERE b.status = 'placed' AND r.status IN ('crashed', 'void')`,
        )
        .get().n,
    );
    assert.equal(Number(leftovers), 0, 'no quedan apuestas placed colgadas');

    // Backoffice: /audit y /admin/reports siguen OK con invariante 0,00.
    const admin = await login(srv.baseUrl, 'admin@demo.com', 'admin1234');
    const audit = await request(srv.baseUrl, '/audit', { cookie: admin.cookie });
    assert.equal(audit.res.status, 200);
    assert.match(audit.text, /Invariante global/);
    assert.ok(audit.text.includes(fmtMoney(0)));
    assert.doesNotMatch(audit.text, /DIFERENCIAS/);
    const reports = await request(srv.baseUrl, '/admin/reports', { cookie: admin.cookie });
    assert.equal(reports.res.status, 200);
  } finally {
    await srv.stop();
  }
});
