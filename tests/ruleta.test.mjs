// Tests del juego propio "Ruleta europea". Solo node:test + node:assert + fetch nativo.
//
//   node --test tests/ruleta.test.mjs
//
// Test 1: RTP puro simulado (100.000 giros a rojo y 100.000 a pleno).
// Tests 2 a 6: servidores reales en puertos libres con SQLite temporal, sesión,
// wallet API firmado con HMAC y ledger de doble entrada. Los hooks de test
// (RULETA_TEST_HOOKS=1) permiten forzar el número sorteado o el fallo del win.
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
  RTP,
  RED_NUMBERS,
  WHEEL_ORDER,
  colorOf,
  redNumbers,
  blackNumbers,
  validateBets,
  betMultiplier,
  evaluateBets,
  simulateRouletteRtp,
  MIN_CHIP_CENTS,
  MAX_CHIP_CENTS,
  MAX_BETS,
  MAX_TOTAL_CENTS,
  CALL_BET_TYPES,
  CALL_BET_DEFS,
  callBetComponents,
  callBetCostCents,
  callBetCoverage,
  NUMBER_BET_COMBOS,
  NUMBER_BET_MULTIPLIER,
  isValidNumbersBet,
  betNumberList,
} from '../src/ruleta.mjs';
import { mulberry32 } from '../src/own-game.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-ruleta-'));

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
    CRASH_TEST_HOOKS: '0',
    CRASH_TEST_FAIL_WIN: '',
    CRASH_TEST_FORCE_CRASH: '',
    RULETA_TEST_HOOKS: '0',
    RULETA_TEST_FAIL_WIN: '',
    RULETA_TEST_FORCE_NUMBER: '',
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
          getLogs: () => logs,
          stop: () =>
            new Promise((resolve) => {
              if (proc.exitCode !== null) return resolve();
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

const spin = (baseUrl, cookie, bets) => postJson(baseUrl, '/api/ruleta/spin', cookie, { bets });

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
      bets: Number(db.prepare('SELECT COUNT(*) AS n FROM bets').get().n),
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
      assert.equal(Number(u.cache_bonus), Number(u.ledger_bonus), `caché bono != ledger del usuario ${u.id}`);
    }
    return { globalSum, usersChecked: users.length };
  });
}

function linesOfEntry(dbPath, entryGroup) {
  return readDb(dbPath, (db) =>
    db
      .prepare(
        `SELECT l.account_id AS account, l.direction, l.amount_cents AS amount
           FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
          WHERE e.entry_group = ? ORDER BY l.id`,
      )
      .all(entryGroup),
  );
}

/* ------------------------------------------------------------------ */

test('1. Ruleta RTP simulado: rojo 100.000 giros ∈ [95%, 99%] y pleno 100.000 giros ≈ 97,3% ± 1,5 pp', () => {
  // Tabla de verificación: 0 verde, rojos/negros estándar.
  assert.equal(WHEEL_ORDER.length, 37);
  assert.deepEqual([...WHEEL_ORDER].sort((a, b) => a - b), Array.from({ length: 37 }, (_, i) => i));
  assert.equal(colorOf(0), 'green');
  const expectedReds = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];
  assert.deepEqual(RED_NUMBERS, expectedReds);
  assert.deepEqual(redNumbers(), expectedReds);
  assert.equal(redNumbers().length, 18);
  assert.equal(blackNumbers().length, 18);
  for (const n of expectedReds) assert.equal(colorOf(n), 'red', `${n} es rojo`);
  for (const n of blackNumbers()) assert.equal(colorOf(n), 'black', `${n} es negro`);
  assert.throws(() => colorOf(37), RangeError);
  assert.throws(() => colorOf(-1), RangeError);

  // Payouts estándar (multiplicador total, incluye la apuesta).
  assert.equal(betMultiplier({ type: 'straight', value: 17 }, 17), 36);
  assert.equal(betMultiplier({ type: 'straight', value: 17 }, 18), 0);
  assert.equal(betMultiplier({ type: 'straight', value: 0 }, 0), 36);
  assert.equal(betMultiplier({ type: 'red' }, 1), 2);
  assert.equal(betMultiplier({ type: 'red' }, 2), 0);
  assert.equal(betMultiplier({ type: 'red' }, 0), 0);
  assert.equal(betMultiplier({ type: 'black' }, 2), 2);
  assert.equal(betMultiplier({ type: 'black' }, 0), 0);
  assert.equal(betMultiplier({ type: 'even' }, 0), 0, 'el 0 no paga par');
  assert.equal(betMultiplier({ type: 'odd' }, 0), 0, 'el 0 no paga impar');
  assert.equal(betMultiplier({ type: 'even' }, 2), 2);
  assert.equal(betMultiplier({ type: 'odd' }, 1), 2);
  assert.equal(betMultiplier({ type: 'low' }, 18), 2);
  assert.equal(betMultiplier({ type: 'low' }, 19), 0);
  assert.equal(betMultiplier({ type: 'low' }, 0), 0);
  assert.equal(betMultiplier({ type: 'high' }, 19), 2);
  assert.equal(betMultiplier({ type: 'high' }, 36), 2);
  assert.equal(betMultiplier({ type: 'high' }, 18), 0);
  assert.equal(betMultiplier({ type: 'dozen', value: 1 }, 12), 3);
  assert.equal(betMultiplier({ type: 'dozen', value: 1 }, 13), 0);
  assert.equal(betMultiplier({ type: 'dozen', value: 2 }, 24), 3);
  assert.equal(betMultiplier({ type: 'dozen', value: 3 }, 25), 3);
  assert.equal(betMultiplier({ type: 'dozen', value: 3 }, 36), 3);
  assert.equal(betMultiplier({ type: 'dozen', value: 1 }, 0), 0);
  assert.equal(betMultiplier({ type: 'column', value: 1 }, 1), 3);
  assert.equal(betMultiplier({ type: 'column', value: 1 }, 34), 3);
  assert.equal(betMultiplier({ type: 'column', value: 1 }, 2), 0);
  assert.equal(betMultiplier({ type: 'column', value: 2 }, 17), 3);
  assert.equal(betMultiplier({ type: 'column', value: 3 }, 36), 3);
  assert.equal(betMultiplier({ type: 'column', value: 3 }, 35), 0);
  assert.equal(betMultiplier({ type: 'column', value: 2 }, 0), 0);

  // RTP teórico 36/37 ≈ 97,297 % en todas las apuestas.
  assert.ok(Math.abs(RTP - 36 / 37) < 1e-12);
  for (const bet of [
    { type: 'straight', value: 5 },
    { type: 'red' },
    { type: 'dozen', value: 1 },
    { type: 'column', value: 3 },
  ]) {
    let total = 0;
    for (let n = 0; n <= 36; n++) total += betMultiplier(bet, n);
    assert.ok(Math.abs(total / 37 - 36 / 37) < 1e-12, `${bet.type} paga 36/37 de RTP`);
  }

  // evaluateBets: premios por ficha (21 es rojo, impar, pasa, 2ª docena, columna 3).
  const ev = evaluateBets(
    [
      { type: 'straight', value: 21, amountCents: 100 },
      { type: 'red', amountCents: 100 },
      { type: 'black', amountCents: 50 },
    ],
    21,
  );
  assert.equal(ev.color, 'red');
  assert.equal(ev.payouts[0].winCents, 3600);
  assert.equal(ev.payouts[1].winCents, 200);
  assert.equal(ev.payouts[2].winCents, 0);
  assert.equal(ev.totalWinCents, 3800);

  // Simulación determinística (seed fija): 100.000 giros a rojo.
  const randInt = (() => {
    const next = mulberry32(20261214);
    return (limit) => Math.floor(next() * limit);
  })();
  const redSim = simulateRouletteRtp({ type: 'red', spins: 100_000, randInt });
  assert.equal(redSim.spins, 100_000);
  assert.equal(redSim.totalStaked, 100_000);
  assert.ok(
    redSim.measuredRtp >= 0.95 && redSim.measuredRtp <= 0.99,
    `RTP rojo ${(redSim.measuredRtp * 100).toFixed(3)}% fuera de 95%–99%`,
  );
  assert.ok(Math.abs(redSim.measuredRtp - 36 / 37) <= 0.01, `RTP rojo ${redSim.measuredRtp} vs 36/37`);

  // Simulación determinística: 100.000 giros a un pleno.
  const straightSim = simulateRouletteRtp({ type: 'straight', value: 17, spins: 100_000, randInt });
  assert.equal(straightSim.spins, 100_000);
  assert.equal(straightSim.totalWin, straightSim.wins * 36);
  assert.ok(
    Math.abs(straightSim.measuredRtp - 36 / 37) <= 0.015,
    `RTP pleno ${(straightSim.measuredRtp * 100).toFixed(3)}% fuera de 97,3% ± 1,5 pp`,
  );

  assert.equal(MIN_CHIP_CENTS, 10);
  assert.equal(MAX_CHIP_CENTS, 5000);
  assert.equal(MAX_BETS, 20);
});

test('2. Ruleta: giro con premio acredita el total correcto (BET total y WIN total, asientos e historial)', async () => {
  const dbPath = path.join(TMP_ROOT, 'win.db');
  const srv = await startServer({
    dbPath,
    env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '21' },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    assert.equal(log.res.status, 303);
    const cookie = log.cookie;
    const userId = 1;

    // Sin sesión: 401.
    assert.equal((await spin(srv.baseUrl, '', [{ type: 'red', amountCents: 100 }])).status, 401);
    assert.equal((await getJson(srv.baseUrl, '/api/ruleta/history', '')).status, 401);

    // Página /ruleta.
    const page = await request(srv.baseUrl, '/ruleta', { cookie });
    assert.equal(page.res.status, 200);
    assert.match(page.text, /Ruleta europea/);
    assert.match(page.text, /Juego propio\. Este SÍ usa tu saldo real de la demo\./);
    assert.match(page.text, /usa tu saldo real de la demo/);

    const before = snapshot(dbPath, userId);
    assert.equal(before.total, 100000);

    // 21 es rojo, impar, pasa (19-36), 2ª docena (13-24) y columna 3 (3,6,9,12,15,18,21,...).
    const bets = [
      { type: 'straight', value: 21, amountCents: 100 }, // ×36 = 3600
      { type: 'red', amountCents: 100 }, // ×2 = 200
      { type: 'black', amountCents: 50 }, // 0
      { type: 'even', amountCents: 50 }, // 0
      { type: 'odd', amountCents: 100 }, // ×2 = 200
      { type: 'low', amountCents: 100 }, // 0
      { type: 'high', amountCents: 100 }, // ×2 = 200
      { type: 'dozen', value: 2, amountCents: 100 }, // ×3 = 300
      { type: 'dozen', value: 1, amountCents: 50 }, // 0
      { type: 'column', value: 3, amountCents: 100 }, // ×3 = 300
    ];
    const totalBet = bets.reduce((a, b) => a + b.amountCents, 0);
    const expectedWin = 3600 + 200 + 200 + 200 + 300 + 300;
    assert.equal(totalBet, 850);
    assert.equal(expectedWin, 4800);

    const r = await spin(srv.baseUrl, cookie, bets);
    assert.equal(r.status, 200, r.text);
    const p = r.payload;
    assert.equal(p.number, 21);
    assert.equal(p.color, 'red');
    assert.equal(p.totalWinCents, expectedWin);
    assert.equal(p.payouts.length, bets.length);
    assert.equal(p.bets.length, bets.length);
    assert.equal(p.balanceCents, before.total - totalBet + expectedWin, 'saldo = inicial − apuesta total + premio total');
    assert.equal(p.payouts[0].winCents, 3600);
    assert.equal(p.payouts[1].winCents, 200);
    assert.equal(p.payouts[2].winCents, 0);
    assert.equal(p.payouts[3].winCents, 0);
    assert.equal(p.payouts[4].winCents, 200);
    assert.equal(p.payouts[5].winCents, 0);
    assert.equal(p.payouts[6].winCents, 200);
    assert.equal(p.payouts[7].winCents, 300);
    assert.equal(p.payouts[8].winCents, 0);
    assert.equal(p.payouts[9].winCents, 300);
    assert.equal(p.payouts.reduce((a, x) => a + x.winCents, 0), p.totalWinCents);
    assert.match(p.roundId, /^rul-/);
    assert.match(p.transactionId, /^rul-/);

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, before.total - totalBet + expectedWin);
    assert.equal(p.balanceCents, after.total, 'balanceCents de la respuesta == billetera real');
    assert.equal(after.total, after.ledgerTotal, 'caché == ledger');
    assert.equal(after.globalSum, 0);
    assert.equal(after.entries, before.entries + 2, 'un bet y un win');
    assert.equal(after.bets, before.bets + 2);

    // Fila en roulette_spins.
    const row = readDb(dbPath, (db) =>
      db.prepare('SELECT * FROM roulette_spins WHERE player_id = ? ORDER BY id DESC LIMIT 1').get(userId),
    );
    assert.ok(row, 'el giro queda guardado en roulette_spins');
    assert.equal(Number(row.number), 21);
    assert.equal(row.color, 'red');
    assert.equal(Number(row.total_bet), totalBet);
    assert.equal(Number(row.total_win), expectedWin);
    assert.ok(row.created_at);
    assert.equal(Number(row.player_id), userId);

    // Ledger: bet por el total y win por el total ganado, cada asiento cuadrado.
    const info = readDb(dbPath, (db) => ({
      bets: db
        .prepare('SELECT transaction_id, kind, amount_cents, status, game, round_id FROM bets WHERE round_id = ? ORDER BY id')
        .all(p.roundId),
      entries: db
        .prepare(
          `SELECT e.kind, e.ref, e.entry_group FROM ledger_entries e
             JOIN bets b ON b.transaction_id = e.ref
            WHERE b.round_id = ? ORDER BY e.id`,
        )
        .all(p.roundId),
    }));
    assert.deepEqual(info.bets.map((b) => b.kind), ['bet', 'win']);
    assert.deepEqual(info.bets.map((b) => b.game), ['ruleta', 'ruleta']);
    assert.equal(Number(info.bets[0].amount_cents), totalBet);
    assert.equal(Number(info.bets[1].amount_cents), expectedWin);
    assert.equal(info.bets[1].status, 'settled');
    assert.match(info.entries[1].ref, /^rul-w-/);
    const sumSide = (lines, dir) =>
      lines.filter((l) => l.direction === dir).reduce((acc, l) => acc + Number(l.amount), 0);
    for (const e of info.entries) {
      const lines = linesOfEntry(dbPath, e.entry_group);
      const expected = e.kind === 'bet' ? totalBet : expectedWin;
      assert.equal(sumSide(lines, 'debit'), expected);
      assert.equal(sumSide(lines, 'credit'), expected);
      assert.equal(lines.length, 2);
    }
    const winLines = linesOfEntry(dbPath, info.entries[1].entry_group);
    assert.ok(winLines.some((l) => l.account === `user:${userId}:real` && l.direction === 'credit' && Number(l.amount) === expectedWin));
    assert.ok(winLines.some((l) => l.account === 'system:house' && l.direction === 'debit' && Number(l.amount) === expectedWin));

    // Historial JSON.
    const hist = await getJson(srv.baseUrl, '/api/ruleta/history', cookie);
    assert.equal(hist.status, 200);
    assert.equal(hist.payload.spins[0].number, 21);
    assert.equal(hist.payload.spins[0].color, 'red');
    assert.equal(hist.payload.spins[0].totalBetCents, totalBet);
    assert.equal(hist.payload.spins[0].totalWinCents, expectedWin);

    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});

test('3. Ruleta: giro perdedor (sale 0 verde) pierde exactamente lo apostado y no acredita', async () => {
  const dbPath = path.join(TMP_ROOT, 'lose.db');
  const srv = await startServer({
    dbPath,
    env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '0' },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const before = snapshot(dbPath, userId);

    const bets = [
      { type: 'straight', value: 17, amountCents: 100 },
      { type: 'red', amountCents: 100 },
      { type: 'odd', amountCents: 100 },
    ];
    const r = await spin(srv.baseUrl, cookie, bets);
    assert.equal(r.status, 200, r.text);
    const p = r.payload;
    assert.equal(p.number, 0);
    assert.equal(p.color, 'green');
    assert.equal(p.totalWinCents, 0);
    assert.equal(p.balanceCents, before.total - 300);
    assert.ok(Array.isArray(p.payouts));
    assert.equal(p.payouts.length, 3);
    for (const x of p.payouts) assert.equal(x.winCents, 0);
    assert.equal(p.bets.length, 3);

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, before.total - 300, 'el saldo baja exactamente lo apostado');
    assert.equal(p.balanceCents, after.total);
    assert.equal(after.ledgerTotal, after.total);
    assert.equal(after.globalSum, 0);
    assert.equal(after.entries, before.entries + 1, 'solo el asiento bet');
    assert.equal(after.bets, before.bets + 1, 'solo la fila bet');

    const info = readDb(dbPath, (db) => ({
      spin: db.prepare('SELECT * FROM roulette_spins WHERE player_id = ? ORDER BY id DESC LIMIT 1').get(userId),
      bets: db
        .prepare('SELECT kind, amount_cents, status, game FROM bets WHERE round_id = ? ORDER BY id')
        .all(p.roundId),
      entries: db
        .prepare(
          `SELECT e.kind, e.entry_group FROM ledger_entries e
             JOIN bets b ON b.transaction_id = e.ref
            WHERE b.round_id = ? ORDER BY e.id`,
        )
        .all(p.roundId),
      wins: Number(
        db.prepare("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'win' AND ref LIKE 'rul-w-%'").get().n,
      ),
    }));
    assert.equal(Number(info.spin.number), 0);
    assert.equal(info.spin.color, 'green');
    assert.equal(Number(info.spin.total_bet), 300);
    assert.equal(Number(info.spin.total_win), 0);
    assert.deepEqual(info.bets.map((b) => b.kind), ['bet']);
    assert.equal(Number(info.bets[0].amount_cents), 300);
    assert.equal(info.bets[0].game, 'ruleta');
    assert.deepEqual(info.entries.map((e) => e.kind), ['bet']);
    assert.equal(info.wins, 0, 'no se acreditó ningún win');

    const lines = linesOfEntry(dbPath, info.entries[0].entry_group);
    assert.equal(lines.filter((l) => l.direction === 'debit').reduce((a, l) => a + Number(l.amount), 0), 300);
    assert.equal(lines.filter((l) => l.direction === 'credit').reduce((a, l) => a + Number(l.amount), 0), 300);

    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});

test('4. Ruleta: valida tipos, valores y montos inválidos → 400 INVALID_BET sin tocar plata', async () => {
  // Validación pura de bordes.
  assert.equal(validateBets([{ type: 'red', amountCents: 10 }]).ok, true);
  assert.equal(validateBets([{ type: 'straight', value: 0, amountCents: 5000 }]).ok, true);
  assert.equal(validateBets([{ type: 'straight', value: 36, amountCents: 5000 }]).ok, true);
  assert.equal(validateBets([{ type: 'dozen', value: 1, amountCents: 10 }]).ok, true);
  assert.equal(validateBets([{ type: 'column', value: 3, amountCents: 10 }]).ok, true);
  // 20 fichas de 5.000 = 100.000 → OK; 21 fichas → rechazado.
  const twenty = Array.from({ length: 20 }, () => ({ type: 'red', amountCents: 5000 }));
  assert.equal(validateBets(twenty).ok, true);
  assert.equal(validateBets([...twenty, { type: 'red', amountCents: 10 }]).ok, false);

  const badPure = [
    undefined,
    null,
    [],
    'red',
    {},
    [null],
    ['red'],
    [{ type: 'foo', amountCents: 100 }],
    [{ type: 'red', amountCents: 9 }],
    [{ type: 'red', amountCents: 5001 }],
    [{ type: 'red', amountCents: 10.5 }],
    [{ type: 'red', amountCents: '100' }],
    [{ type: 'red', amountCents: null }],
    [{ type: 'red' }],
    [{ type: 'red', value: 1, amountCents: 100 }],
    [{ type: 'straight', amountCents: 100 }],
    [{ type: 'straight', value: 37, amountCents: 100 }],
    [{ type: 'straight', value: -1, amountCents: 100 }],
    [{ type: 'straight', value: 1.5, amountCents: 100 }],
    [{ type: 'straight', value: '17', amountCents: 100 }],
    [{ type: 'dozen', value: 0, amountCents: 100 }],
    [{ type: 'dozen', value: 4, amountCents: 100 }],
    [{ type: 'dozen', amountCents: 100 }],
    [{ type: 'column', value: 0, amountCents: 100 }],
    [{ type: 'column', value: 4, amountCents: 100 }],
    [{ type: 'column', value: '1', amountCents: 100 }],
  ];
  for (const bets of badPure) {
    const res = validateBets(bets);
    assert.equal(res.ok, false, `tiene que rechazar ${JSON.stringify(bets)}`);
    assert.ok(res.message && res.message.length > 5);
  }

  const dbPath = path.join(TMP_ROOT, 'invalid.db');
  const srv = await startServer({
    dbPath,
    env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '21' },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const before = snapshot(dbPath, userId);

    const rawCases = [
      'esto no es json',
      JSON.stringify([{ type: 'red', amountCents: 100 }]),
      JSON.stringify({}),
      JSON.stringify({ bets: [] }),
      JSON.stringify({ bets: 'red' }),
      JSON.stringify({ bets: [{ type: 'foo', amountCents: 100 }] }),
      JSON.stringify({ bets: [{ type: 'red', amountCents: 9 }] }),
      JSON.stringify({ bets: [{ type: 'red', amountCents: 5001 }] }),
      JSON.stringify({ bets: [{ type: 'red', amountCents: 10.5 }] }),
      JSON.stringify({ bets: [{ type: 'red', amountCents: '100' }] }),
      JSON.stringify({ bets: [{ type: 'red', value: 1, amountCents: 100 }] }),
      JSON.stringify({ bets: [{ type: 'straight', amountCents: 100 }] }),
      JSON.stringify({ bets: [{ type: 'straight', value: 37, amountCents: 100 }] }),
      JSON.stringify({ bets: [{ type: 'straight', value: -1, amountCents: 100 }] }),
      JSON.stringify({ bets: [{ type: 'dozen', value: 4, amountCents: 100 }] }),
      JSON.stringify({ bets: [{ type: 'column', value: 0, amountCents: 100 }] }),
      JSON.stringify({ bets: [null] }),
      JSON.stringify({ bets: Array.from({ length: 21 }, () => ({ type: 'red', amountCents: 10 })) }),
    ];
    for (const raw of rawCases) {
      const r = await postJson(srv.baseUrl, '/api/ruleta/spin', cookie, null, { raw });
      assert.equal(r.status, 400, `body ${raw.slice(0, 80)}: ${r.text}`);
      assert.equal(r.payload?.error?.code, 'INVALID_BET', `body ${raw.slice(0, 80)}`);
      assert.ok(r.payload.error.message.length > 5);
    }

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, before.total, 'el saldo no se movió');
    assert.equal(after.entries, before.entries, 'no se crearon asientos');
    assert.equal(after.bets, before.bets, 'no se crearon filas en bets');
    assert.equal(after.globalSum, 0);
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM roulette_spins').get().n)),
      0,
      'no se guardó ningún giro inválido',
    );
    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});

test('5. Ruleta: sin saldo, congelado o sin sesión → rechazado sin mover plata', async () => {
  const dbPath = path.join(TMP_ROOT, 'reject.db');
  const srv = await startServer({
    dbPath,
    env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '21' },
  });
  try {
    const admin = await login(srv.baseUrl, 'admin@demo.com', 'admin1234');

    // Sin sesión → 401.
    const anon = await spin(srv.baseUrl, '', [{ type: 'red', amountCents: 100 }]);
    assert.equal(anon.status, 401);
    assert.equal(anon.payload?.error?.code, 'UNAUTHORIZED');

    // Sin saldo: jugador nuevo con 10 centavos, apuesta de 100 → 400 INSUFFICIENT_FUNDS.
    const email = `pobre-rul-${crypto.randomUUID().slice(0, 8)}@test.local`;
    const reg = await request(srv.baseUrl, '/register', { method: 'POST', form: { email, password: 'clave1234' } });
    assert.equal(reg.res.status, 303);
    const poorCookie = reg.cookie;
    const poorId = readDb(dbPath, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));
    const wd = await request(srv.baseUrl, `/admin/user/${poorId}/withdraw`, {
      method: 'POST',
      cookie: admin.cookie,
      form: { amount: '999.90', reason: 'test ruleta sin saldo' },
    });
    assert.equal(wd.res.status, 303);
    const poorBefore = snapshot(dbPath, poorId);
    assert.equal(poorBefore.total, 10);
    const poorSpin = await spin(srv.baseUrl, poorCookie, [{ type: 'red', amountCents: 100 }]);
    assert.equal(poorSpin.status, 400, poorSpin.text);
    assert.equal(poorSpin.payload?.error?.code, 'INSUFFICIENT_FUNDS');
    const poorAfter = snapshot(dbPath, poorId);
    assert.equal(poorAfter.total, 10, 'el saldo no se mueve');
    assert.equal(poorAfter.entries, poorBefore.entries);
    assert.equal(poorAfter.bets, poorBefore.bets);
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM roulette_spins WHERE player_id = ?').get(poorId).n)),
      0,
    );

    // Congelado: jugador nuevo congelado; su cookie vieja no puede girar.
    const emailF = `frio-rul-${crypto.randomUUID().slice(0, 8)}@test.local`;
    const regF = await request(srv.baseUrl, '/register', { method: 'POST', form: { email: emailF, password: 'clave1234' } });
    assert.equal(regF.res.status, 303);
    const frozenCookie = regF.cookie;
    const frozenId = readDb(dbPath, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(emailF).id));
    const freeze = await request(srv.baseUrl, `/admin/user/${frozenId}/freeze`, {
      method: 'POST',
      cookie: admin.cookie,
      form: { reason: 'test ruleta congelado' },
    });
    assert.equal(freeze.res.status, 303);
    const frozenBefore = snapshot(dbPath, frozenId);
    const frozenSpin = await spin(srv.baseUrl, frozenCookie, [{ type: 'red', amountCents: 100 }]);
    assert.equal(frozenSpin.status, 403, frozenSpin.text);
    assert.equal(frozenSpin.payload?.error?.code, 'ACCOUNT_FROZEN');
    const frozenAfter = snapshot(dbPath, frozenId);
    assert.equal(frozenAfter.total, frozenBefore.total, 'el saldo del congelado no se mueve');
    assert.equal(frozenAfter.entries, frozenBefore.entries);
    assert.equal(frozenAfter.bets, frozenBefore.bets);
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM roulette_spins WHERE player_id = ?').get(frozenId).n)),
      0,
    );

    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});

test('6. Ruleta: si falla el win después del bet → rollback firmado y saldo igual al inicial', async () => {
  const dbPath = path.join(TMP_ROOT, 'fail-win.db');
  const srv = await startServer({
    dbPath,
    env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '21', RULETA_TEST_FAIL_WIN: '1' },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbPath, userId);
    assert.equal(initial.total, 100000);

    // Rojo 100 sobre el 21 (rojo) → hay premio de 200 → falla el win → rollback.
    const r = await spin(srv.baseUrl, cookie, [{ type: 'red', amountCents: 100 }]);
    assert.equal(r.status, 500, r.text);
    assert.equal(r.payload?.error?.code, 'SPIN_ABORTED');
    assert.equal(r.payload?.rolledBack, true);
    assert.equal(r.payload?.balanceCents, initial.total, 'la respuesta informa el saldo devuelto');
    assert.equal(r.payload?.betCents, 100);

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, initial.total, 'el saldo queda igual al inicial');
    assert.equal(after.total, after.ledgerTotal, 'caché == ledger');
    assert.equal(after.globalSum, 0);
    assert.equal(after.entries, initial.entries + 2, 'bet + rollback');
    assert.equal(after.bets, initial.bets + 2);

    const info = readDb(dbPath, (db) => ({
      entries: db
        .prepare(
          `SELECT e.id, e.kind, e.ref, e.entry_group, e.meta
             FROM ledger_entries e
            WHERE e.kind IN ('bet', 'win', 'rollback') AND e.ref LIKE 'rul-%'
            ORDER BY e.id`,
        )
        .all(),
      bets: db
        .prepare(
          `SELECT transaction_id, kind, amount_cents, status, round_id, game
             FROM bets WHERE transaction_id LIKE 'rul-%' ORDER BY id`,
        )
        .all(),
      spins: Number(db.prepare('SELECT COUNT(*) AS n FROM roulette_spins').get().n),
    }));
    assert.deepEqual(info.entries.map((e) => e.kind), ['bet', 'rollback'], 'queda bet + rollback; no hay win');
    assert.equal(info.entries[0].ref, info.bets[0].transaction_id);
    assert.match(info.entries[1].ref, /^rul-r-/);
    const rbMeta = JSON.parse(info.entries[1].meta);
    assert.equal(rbMeta.originalTransactionId, info.bets[0].transaction_id);
    const betRow = info.bets.find((x) => x.kind === 'bet');
    const rbRow = info.bets.find((x) => x.kind === 'rollback');
    assert.ok(betRow && rbRow);
    assert.equal(betRow.status, 'rolled_back');
    assert.equal(rbRow.status, 'settled');
    assert.equal(betRow.game, 'ruleta');
    assert.equal(info.bets.filter((x) => x.kind === 'win').length, 0, 'no hay win');
    assert.equal(info.spins, 0, 'el giro abortado no se guarda en roulette_spins');
    for (const e of info.entries) {
      const lines = linesOfEntry(dbPath, e.entry_group);
      assert.equal(lines.filter((l) => l.direction === 'debit').reduce((a, l) => a + Number(l.amount), 0), 100);
      assert.equal(lines.filter((l) => l.direction === 'credit').reduce((a, l) => a + Number(l.amount), 0), 100);
      assert.equal(lines.length, 2);
    }

    // Un giro perdedor (negro sobre el 21) no necesita win y funciona normal.
    const lose = await spin(srv.baseUrl, cookie, [{ type: 'black', amountCents: 100 }]);
    assert.equal(lose.status, 200, lose.text);
    assert.equal(lose.payload.totalWinCents, 0);
    assert.equal(lose.payload.balanceCents, initial.total - 100);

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

test('7. Ruleta: jugadas anunciadas (call bets) cubren, pagan por número, validan y dan RTP 36/37', () => {
  assert.deepEqual([...CALL_BET_TYPES], ['voisins', 'tiers', 'orphelins', 'jeu_zero', 'neighbors', 'final']);
  const unit = 100;
  const call = (value, extra = {}) => ({ type: 'call', value, amountCents: unit, ...extra });

  // Composición y costo en unidades.
  assert.equal(CALL_BET_DEFS.voisins.chips, 9);
  assert.equal(callBetComponents(call('voisins')).length, 7);
  assert.equal(callBetComponents(call('voisins')).reduce((a, c) => a + c.chips, 0), 9);
  assert.equal(callBetCostCents(call('voisins')), 9 * unit);
  assert.equal(callBetCoverage(call('voisins')).length, 17);
  assert.deepEqual(callBetCoverage(call('voisins')), [0, 2, 3, 4, 7, 12, 15, 18, 19, 21, 22, 25, 26, 28, 29, 32, 35]);
  assert.equal(callBetCostCents(call('tiers')), 6 * unit);
  assert.equal(callBetCoverage(call('tiers')).length, 12);
  assert.equal(callBetCostCents(call('orphelins')), 5 * unit);
  assert.deepEqual(callBetCoverage(call('orphelins')), [1, 6, 9, 14, 17, 20, 31, 34]);
  assert.equal(callBetCostCents(call('jeu_zero')), 4 * unit);
  assert.deepEqual(callBetCoverage(call('jeu_zero')), [0, 3, 12, 15, 26, 32, 35]);
  assert.equal(callBetCostCents(call('neighbors', { center: 17 })), 5 * unit);
  assert.deepEqual(callBetCoverage(call('neighbors', { center: 17 })), [2, 6, 17, 25, 34]);
  assert.equal(callBetCostCents(call('final', { digit: 7 })), 3 * unit);
  assert.deepEqual(callBetCoverage(call('final', { digit: 7 })), [7, 17, 27]);
  assert.equal(callBetCostCents(call('final', { digit: 0 })), 4 * unit);
  assert.deepEqual(callBetCoverage(call('final', { digit: 0 })), [0, 10, 20, 30]);

  // Pagos por número (sobre la unidad de 100).
  const payCases = [
    [call('voisins'), 0, 2400, 'Trío 0-2-3'],
    [call('voisins'), 3, 2400, 'Trío 0-2-3'],
    [call('voisins'), 29, 1800, 'Esquina 25-26-28-29'],
    [call('voisins'), 28, 1800, 'Esquina 25-26-28-29'],
    [call('voisins'), 32, 1800, 'Caballo 32-35'],
    [call('voisins'), 1, 0, null],
    [call('tiers'), 5, 1800, 'Caballo 5-8'],
    [call('tiers'), 8, 1800, 'Caballo 5-8'],
    [call('tiers'), 33, 1800, 'Caballo 33-36'],
    [call('tiers'), 0, 0, null],
    [call('orphelins'), 1, 3600, 'Pleno 1'],
    [call('orphelins'), 6, 1800, 'Caballo 6-9'],
    [call('orphelins'), 17, 3600, null],
    [call('orphelins'), 34, 1800, 'Caballo 31-34'],
    [call('jeu_zero'), 26, 3600, 'Pleno 26'],
    [call('jeu_zero'), 0, 1800, 'Caballo 0-3'],
    [call('jeu_zero'), 32, 1800, 'Caballo 32-35'],
    [call('jeu_zero'), 1, 0, null],
    [call('neighbors', { center: 17 }), 2, 3600, 'Pleno 2'],
    [call('neighbors', { center: 17 }), 25, 3600, 'Pleno 25'],
    [call('neighbors', { center: 17 }), 17, 3600, 'Pleno 17'],
    [call('neighbors', { center: 17 }), 34, 3600, 'Pleno 34'],
    [call('neighbors', { center: 17 }), 6, 3600, 'Pleno 6'],
    [call('neighbors', { center: 17 }), 0, 0, null],
    [call('final', { digit: 7 }), 7, 3600, 'Pleno 7'],
    [call('final', { digit: 7 }), 17, 3600, 'Pleno 17'],
    [call('final', { digit: 7 }), 27, 3600, 'Pleno 27'],
    [call('final', { digit: 7 }), 0, 0, null],
    [call('final', { digit: 0 }), 0, 3600, 'Pleno 0'],
    [call('final', { digit: 0 }), 30, 3600, 'Pleno 30'],
  ];
  for (const [bet, n, expected, label] of payCases) {
    const ev = evaluateBets([bet], n);
    assert.equal(ev.totalWinCents, expected, `${bet.value}${bet.center ?? ''}${bet.digit ?? ''} con ${n}`);
    const p = ev.payouts[0];
    assert.equal(p.type, 'call');
    assert.equal(p.value, bet.value);
    assert.equal(p.costCents, callBetCostCents(bet));
    assert.equal(p.components.length, callBetComponents(bet).length);
    assert.equal(p.winCents, expected);
    if (label) {
      const hit = p.components.filter((c) => c.winCents > 0);
      assert.equal(hit.length, 1, `${bet.value} con ${n}: un componente paga`);
      assert.equal(hit[0].label, label);
    }
  }
  // Huérfanos con 17 cobra los DOS caballos (14-17 y 17-20).
  const orph17 = evaluateBets([call('orphelins')], 17);
  const hit17 = orph17.payouts[0].components.filter((c) => c.winCents > 0);
  assert.equal(hit17.length, 2);
  assert.deepEqual(hit17.map((c) => c.label).sort(), ['Caballo 14-17', 'Caballo 17-20']);
  assert.equal(hit17.reduce((a, c) => a + c.winCents, 0), 3600);
  // Multiplicador agregado sobre la unidad.
  assert.equal(betMultiplier(call('voisins'), 0), 24);
  assert.equal(betMultiplier(call('orphelins'), 17), 36);
  assert.equal(betMultiplier(call('final', { digit: 0 }), 10), 36);

  // Validación pura de call bets.
  const validCalls = [
    call('voisins'),
    call('tiers'),
    call('orphelins'),
    call('jeu_zero'),
    call('neighbors', { center: 0 }),
    call('neighbors', { center: 36 }),
    call('final', { digit: 0 }),
    call('final', { digit: 9 }),
  ];
  for (const b of validCalls) assert.equal(validateBets([b]).ok, true, `válida: ${JSON.stringify(b)}`);
  assert.equal(validateBets([call('voisins')]).totalBetCents, 900);
  assert.equal(validateBets([call('tiers')]).totalBetCents, 600);
  assert.equal(validateBets([call('orphelins')]).totalBetCents, 500);
  assert.equal(validateBets([call('jeu_zero')]).totalBetCents, 400);
  assert.equal(validateBets([call('final', { digit: 7 })]).totalBetCents, 300);
  assert.equal(validateBets([call('final', { digit: 0 })]).totalBetCents, 400);
  assert.equal(validateBets([call('neighbors', { center: 17 })]).totalBetCents, 500);
  const twoVoisinsMax = [call('voisins', { amountCents: 5000 }), call('voisins', { amountCents: 5000 })];
  assert.equal(validateBets(twoVoisinsMax).ok, true);
  assert.equal(validateBets(twoVoisinsMax).totalBetCents, 90000);
  assert.equal(MAX_TOTAL_CENTS, 100000);
  const badCalls = [
    call('foo'),
    call(''),
    call('voisins', { center: 5 }),
    call('voisins', { digit: 5 }),
    call('tiers', { center: 0 }),
    call('orphelins', { digit: 7 }),
    call('jeu_zero', { center: 1 }),
    call('neighbors'),
    call('neighbors', { center: -1 }),
    call('neighbors', { center: 37 }),
    call('neighbors', { center: 1.5 }),
    call('neighbors', { center: '17' }),
    call('neighbors', { center: 17, digit: 7 }),
    call('final'),
    call('final', { digit: -1 }),
    call('final', { digit: 10 }),
    call('final', { digit: 1.5 }),
    call('final', { digit: '7' }),
    call('final', { digit: 7, center: 17 }),
    call('voisins', { amountCents: 9 }),
    call('voisins', { amountCents: 5001 }),
    call('voisins', { amountCents: 100.5 }),
    call('voisins', { amountCents: '100' }),
    { type: 'call', value: 'voisins' },
  ];
  for (const b of badCalls) {
    const r = validateBets([b]);
    assert.equal(r.ok, false, `tiene que rechazar ${JSON.stringify(b)}`);
    assert.ok(r.message && r.message.length > 5);
  }
  // Total del giro (call incluido) por encima del máximo: 2 voisins + tiers al máximo = 120.000.
  assert.equal(validateBets([...twoVoisinsMax, call('tiers', { amountCents: 5000 })]).ok, false);

  // RTP teórico exacto 36/37 y simulado para cada jugada.
  const randInt = (() => {
    const next = mulberry32(20261214);
    return (limit) => Math.floor(next() * limit);
  })();
  const allCallBets = [
    call('voisins'),
    call('tiers'),
    call('orphelins'),
    call('jeu_zero'),
    call('neighbors', { center: 17 }),
    call('final', { digit: 7 }),
    call('final', { digit: 0 }),
  ];
  for (const bet of allCallBets) {
    const cost = callBetCostCents(bet);
    let sum = 0;
    for (let n = 0; n <= 36; n++) sum += betMultiplier(bet, n) * bet.amountCents;
    assert.ok(Math.abs(sum / 37 / cost - RTP) < 1e-12, `${bet.value} RTP teórico 36/37`);
    const sim = simulateRouletteRtp({
      type: 'call',
      value: bet.value,
      ...(bet.center !== undefined ? { center: bet.center } : {}),
      ...(bet.digit !== undefined ? { digit: bet.digit } : {}),
      spins: 100_000,
      randInt,
    });
    assert.ok(
      Math.abs(sim.measuredRtp - 36 / 37) <= 0.015,
      `RTP ${bet.value}: ${(sim.measuredRtp * 100).toFixed(3)}% fuera de 97,3% ± 1,5 pp`,
    );
  }
});

test('8. Ruleta: call bets end-to-end en /api/ruleta/spin (débito total, pago, detalle y saldo insuficiente)', async () => {
  const dbPath = path.join(TMP_ROOT, 'calls.db');
  const srv = await startServer({
    dbPath,
    env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '0' },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    assert.equal(log.res.status, 303);
    const cookie = log.cookie;
    const userId = 1;
    const before = snapshot(dbPath, userId);

    const invalidCalls = [
      [{ type: 'call', value: 'foo', amountCents: 100 }],
      [{ type: 'call', value: 'neighbors', amountCents: 100 }],
      [{ type: 'call', value: 'neighbors', center: 37, amountCents: 100 }],
      [{ type: 'call', value: 'final', digit: 10, amountCents: 100 }],
      [{ type: 'call', value: 'final', amountCents: 100 }],
      [{ type: 'call', value: 'voisins', amountCents: 9 }],
      [{ type: 'call', value: 'voisins', center: 0, amountCents: 100 }],
      Array.from({ length: 3 }, () => ({ type: 'call', value: 'voisins', amountCents: 5000 })),
    ];
    for (const bets of invalidCalls) {
      const r = await spin(srv.baseUrl, cookie, bets);
      assert.equal(r.status, 400, JSON.stringify(bets));
      assert.equal(r.payload?.error?.code, 'INVALID_BET');
      assert.ok(r.payload.error.message.length > 5);
    }
    const afterInvalid = snapshot(dbPath, userId);
    assert.equal(afterInvalid.total, before.total);
    assert.equal(afterInvalid.entries, before.entries);
    assert.equal(afterInvalid.bets, before.bets);

    // Giro mixto: voisins 100 (cuesta 900, con 0 paga trío 2×12×100=2400),
    // tiers 50 (cuesta 300, pierde con 0) y pleno 21 100 (pierde).
    const bets = [
      { type: 'call', value: 'voisins', amountCents: 100 },
      { type: 'call', value: 'tiers', amountCents: 50 },
      { type: 'straight', value: 21, amountCents: 100 },
    ];
    const r = await spin(srv.baseUrl, cookie, bets);
    assert.equal(r.status, 200, r.text);
    const p = r.payload;
    assert.equal(p.number, 0);
    assert.equal(p.color, 'green');
    assert.equal(p.betCents, 900 + 300 + 100);
    assert.equal(p.totalWinCents, 2400);
    assert.equal(p.balanceCents, before.total - 1300 + 2400);
    assert.equal(p.payouts.length, 3);
    assert.equal(p.payouts[0].type, 'call');
    assert.equal(p.payouts[0].value, 'voisins');
    assert.equal(p.payouts[0].costCents, 900);
    assert.equal(p.payouts[0].winCents, 2400);
    assert.equal(p.payouts[0].multiplier, 24);
    const hit = p.payouts[0].components.filter((c) => c.winCents > 0);
    assert.equal(hit.length, 1);
    assert.equal(hit[0].label, 'Trío 0-2-3');
    assert.equal(hit[0].winCents, 2400);
    assert.equal(p.payouts[1].type, 'call');
    assert.equal(p.payouts[1].value, 'tiers');
    assert.equal(p.payouts[1].costCents, 300);
    assert.equal(p.payouts[1].winCents, 0);
    assert.equal(p.payouts[2].type, 'straight');
    assert.equal(p.payouts[2].winCents, 0);
    assert.equal(p.payouts.reduce((a, x) => a + x.winCents, 0), p.totalWinCents);

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, before.total - 1300 + 2400);
    assert.equal(after.bets, before.bets + 2, 'fila bet + fila win');
    const row = readDb(dbPath, (db) =>
      db.prepare('SELECT * FROM roulette_spins WHERE player_id = ? ORDER BY id DESC LIMIT 1').get(userId),
    );
    assert.equal(row.number, 0);
    assert.equal(row.total_bet, 1300);
    assert.equal(row.total_win, 2400);
    assert.equal(JSON.parse(row.bets_json).filter((b) => b.type === 'call').length, 2);
    const info = (await getJson(srv.baseUrl, '/api/ruleta/history', cookie)).payload.spins[0];
    assert.equal(info.totalBetCents, 1300);
    assert.equal(info.totalWinCents, 2400);

    // Saldo insuficiente para el TOTAL de la jugada: jugador con 10 centavos,
    // voisins unidad 10 cuesta 90 → rechazo completo sin mover nada.
    const admin = await login(srv.baseUrl, 'admin@demo.com', 'admin1234');
    const email = `pobre-call-${crypto.randomUUID().slice(0, 8)}@test.local`;
    const reg = await request(srv.baseUrl, '/register', { method: 'POST', form: { email, password: 'clave1234' } });
    assert.equal(reg.res.status, 303);
    const poorId = readDb(dbPath, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));
    const wd = await request(srv.baseUrl, `/admin/user/${poorId}/withdraw`, {
      method: 'POST',
      cookie: admin.cookie,
      form: { amount: '999.90', reason: 'test call sin saldo' },
    });
    assert.equal(wd.res.status, 303);
    const poorBefore = snapshot(dbPath, poorId);
    assert.equal(poorBefore.total, 10);
    const poorSpin = await spin(srv.baseUrl, reg.cookie, [{ type: 'call', value: 'voisins', amountCents: 10 }]);
    assert.equal(poorSpin.status, 400, poorSpin.text);
    assert.equal(poorSpin.payload?.error?.code, 'INSUFFICIENT_FUNDS');
    const poorAfter = snapshot(dbPath, poorId);
    assert.equal(poorAfter.total, 10);
    assert.equal(poorAfter.entries, poorBefore.entries);
    assert.equal(poorAfter.bets, poorBefore.bets);
    assert.equal(
      readDb(dbPath, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM roulette_spins WHERE player_id = ?').get(poorId).n)),
      0,
    );

    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});

test('8b. Ruleta: apuestas internas split/street/corner/line validan combinaciones y pagan 17:1/11:1/8:1/5:1', () => {
  // Cantidades canónicas del paño europeo.
  assert.equal(NUMBER_BET_COMBOS.split.length, 60);
  assert.equal(NUMBER_BET_COMBOS.street.length, 14);
  assert.equal(NUMBER_BET_COMBOS.corner.length, 23);
  assert.equal(NUMBER_BET_COMBOS.line.length, 6);
  assert.equal(NUMBER_BET_MULTIPLIER.split, 18);
  assert.equal(NUMBER_BET_MULTIPLIER.street, 12);
  assert.equal(NUMBER_BET_MULTIPLIER.corner, 9);
  assert.equal(NUMBER_BET_MULTIPLIER.line, 6);
  // Todas las combinaciones tienen la longitud correcta y números únicos 0..36.
  for (const [type, expectedLen] of [['split', 2], ['street', 3], ['corner', 4], ['line', 6]]) {
    for (const c of NUMBER_BET_COMBOS[type]) {
      assert.equal(c.length, expectedLen);
      assert.equal(new Set(c).size, c.length);
      for (const n of c) assert.ok(Number.isInteger(n) && n >= 0 && n <= 36);
      assert.equal(isValidNumbersBet(type, c), true);
    }
  }
  // Combos válidos del paño (incluye los especiales con 0).
  const valid = [
    ['split', [1, 2]], ['split', [2, 3]], ['split', [1, 4]], ['split', [33, 36]],
    ['split', [0, 1]], ['split', [0, 2]], ['split', [0, 3]],
    ['street', [1, 2, 3]], ['street', [34, 35, 36]], ['street', [0, 1, 2]], ['street', [0, 2, 3]],
    ['corner', [1, 2, 4, 5]], ['corner', [2, 3, 5, 6]], ['corner', [32, 33, 35, 36]], ['corner', [0, 1, 2, 3]],
    ['line', [1, 2, 3, 4, 5, 6]], ['line', [31, 32, 33, 34, 35, 36]],
  ];
  for (const [type, numbers] of valid) {
    assert.equal(isValidNumbersBet(type, numbers), true, `${type} ${numbers}`);
    assert.equal(validateBets([{ type, numbers, amountCents: 100 }]).ok, true);
    assert.equal(validateBets([{ type, value: numbers, amountCents: 100 }]).ok, true);
  }
  // Combinaciones inválidas: no cualquier conjunto de números vale.
  const invalid = [
    ['split', [1, 3]], ['split', [0, 4]], ['split', [1, 5]], ['split', [4, 6]], ['split', [1, 2, 3]], ['split', [1]], ['split', [36, 37]], ['split', [1, 1]],
    ['street', [0, 1, 3]], ['street', [2, 3, 4]], ['street', [1, 2, 4]], ['street', [4, 5, 6, 7]], ['street', [1, 2]],
    ['corner', [1, 2, 3, 4]], ['corner', [1, 2, 3, 5]], ['corner', [0, 1, 2, 4]], ['corner', [1, 2, 4]], ['corner', [1, 2, 4, 5, 6]],
    ['line', [2, 3, 4, 5, 6, 7]], ['line', [0, 1, 2, 3, 4, 5]], ['line', [1, 2, 3, 4, 5]],
  ];
  for (const [type, numbers] of invalid) {
    assert.equal(isValidNumbersBet(type, numbers), false, `${type} ${JSON.stringify(numbers)}`);
    const r = validateBets([{ type, numbers, amountCents: 100 }]);
    assert.equal(r.ok, false, `tiene que rechazar ${type} ${JSON.stringify(numbers)}`);
    const rv = validateBets([{ type, value: numbers, amountCents: 100 }]);
    assert.equal(rv.ok, false);
  }
  const badBets = [
    { type: 'split', amountCents: 100 },
    { type: 'split', numbers: '1,2', amountCents: 100 },
    { type: 'split', numbers: [1, '2'], amountCents: 100 },
    { type: 'split', numbers: [1, 2.5], amountCents: 100 },
    { type: 'split', numbers: [1, 2], amountCents: 9 },
    { type: 'split', numbers: [1, 2], amountCents: 5001 },
    { type: 'street', numbers: [1, 2, 3], amountCents: 10.5 },
    { type: 'corner', numbers: [1, 2, 4, 5], amountCents: '100' },
    { type: 'line', numbers: [1, 2, 3, 4, 5, 6], amountCents: 9 },
  ];
  for (const b of badBets) assert.equal(validateBets([b]).ok, false, JSON.stringify(b));

  // Pagos y normalización.
  const expectWin = [
    ['split', [1, 2], 100, 1, 1800],
    ['split', [1, 2], 100, 2, 1800],
    ['split', [0, 3], 100, 0, 1800],
    ['split', [1, 2], 100, 3, 0],
    ['street', [4, 5, 6], 100, 5, 1200],
    ['street', [0, 2, 3], 100, 2, 1200],
    ['street', [4, 5, 6], 100, 7, 0],
    ['corner', [1, 2, 4, 5], 100, 4, 900],
    ['corner', [0, 1, 2, 3], 100, 3, 900],
    ['corner', [1, 2, 4, 5], 100, 3, 0],
    ['line', [1, 2, 3, 4, 5, 6], 100, 6, 600],
    ['line', [7, 8, 9, 10, 11, 12], 100, 7, 600],
    ['line', [1, 2, 3, 4, 5, 6], 100, 7, 0],
  ];
  for (const [type, numbers, unit, n, expected] of expectWin) {
    const ev = evaluateBets([{ type, numbers, amountCents: unit }], n);
    assert.equal(ev.totalWinCents, expected, `${type} ${numbers} con ${n}`);
    const p = ev.payouts[0];
    assert.equal(p.type, type);
    assert.deepEqual(p.numbers, numbers);
    assert.equal(p.multiplier, expected / unit);
    assert.equal(p.winCents, expected);
    assert.equal(p.partageRefundCents, 0);
  }
  // [3,6] es un split horizontal válido y se normaliza el orden de los números.
  assert.equal(betMultiplier({ type: 'split', value: [3, 6] }, 6), 18);
  assert.deepEqual(betNumberList({ type: 'corner', value: [5, 4, 2, 1] }), [1, 2, 4, 5]);

  // RTP teórico exacto 36/37 y simulado para cada tipo.
  const randInt = (() => {
    const next = mulberry32(20261214);
    return (limit) => Math.floor(next() * limit);
  })();
  for (const [type, numbers] of [['split', [1, 2]], ['street', [1, 2, 3]], ['corner', [1, 2, 4, 5]], ['line', [1, 2, 3, 4, 5, 6]]]) {
    let sum = 0;
    for (let n = 0; n <= 36; n++) sum += betMultiplier({ type, numbers }, n);
    assert.ok(Math.abs(sum / 37 - RTP) < 1e-12, `${type} RTP exacto`);
    const sim = simulateRouletteRtp({ type, numbers, spins: 1_000_000, randInt });
    assert.ok(
      Math.abs(sim.measuredRtp - 36 / 37) <= 0.015,
      `RTP ${type}: ${(sim.measuredRtp * 100).toFixed(3)}% fuera de 97,3% ± 1,5 pp`,
    );
  }
});

test('9. Ruleta: La Partage devuelve 50% de chances simples en 0 (RTP 98,65%) y se acredita end-to-end', async () => {
  const simple = [
    { type: 'red', amountCents: 100 },
    { type: 'black', amountCents: 100 },
    { type: 'even', amountCents: 100 },
    { type: 'odd', amountCents: 100 },
    { type: 'low', amountCents: 100 },
    { type: 'high', amountCents: 100 },
  ];
  const off = evaluateBets(simple, 0);
  assert.equal(off.totalWinCents, 0);
  assert.equal(off.partageRefundCents, 0);
  for (const p of off.payouts) assert.equal(p.partageRefundCents, 0);

  const on = evaluateBets(simple, 0, { laPartage: true });
  assert.equal(on.laPartage, true);
  assert.equal(on.partageRefundCents, 300);
  assert.equal(on.totalWinCents, 300);
  for (const p of on.payouts) {
    assert.equal(p.winCents, 0);
    assert.equal(p.partageRefundCents, 50);
  }
  // El resto (pleno, docena, columna, call) no cobra La Partage.
  const mixed = evaluateBets(
    [
      { type: 'straight', value: 1, amountCents: 100 },
      { type: 'straight', value: 0, amountCents: 100 },
      { type: 'dozen', value: 1, amountCents: 100 },
      { type: 'column', value: 1, amountCents: 100 },
      { type: 'call', value: 'voisins', amountCents: 10 },
      { type: 'red', amountCents: 200 },
    ],
    0,
    { laPartage: true },
  );
  assert.equal(mixed.payouts[0].partageRefundCents, 0);
  assert.equal(mixed.payouts[1].winCents, 3600);
  assert.equal(mixed.payouts[2].partageRefundCents, 0);
  assert.equal(mixed.payouts[3].partageRefundCents, 0);
  assert.equal(mixed.payouts[4].partageRefundCents, 0);
  assert.equal(mixed.payouts[4].winCents, 240); // voisins con 0: trío 2×12 × unidad 10
  assert.equal(mixed.payouts[5].partageRefundCents, 100);
  assert.equal(mixed.totalWinCents, 3600 + 240 + 100);
  // En números distintos de 0 no hay reembolso; en 0 con apuesta impar se redondea hacia abajo.
  assert.equal(evaluateBets([{ type: 'red', amountCents: 100 }], 1, { laPartage: true }).totalWinCents, 200);
  assert.equal(evaluateBets([{ type: 'red', amountCents: 15 }], 0, { laPartage: true }).totalWinCents, 7);

  // RTP teórico y simulado de chance simple con La Partage = 36,5/37 = 98,6486 %.
  const theoretical = 36.5 / 37;
  assert.ok(Math.abs(theoretical - 0.9865) < 0.001);
  let total = 0;
  for (let n = 0; n <= 36; n++) {
    total += betMultiplier({ type: 'red' }, n) + (n === 0 ? 0.5 : 0);
  }
  assert.ok(Math.abs(total / 37 - theoretical) < 1e-12);
  const randInt = (() => {
    const next = mulberry32(20261214);
    return (limit) => Math.floor(next() * limit);
  })();
  const simOn = simulateRouletteRtp({ type: 'red', spins: 100_000, randInt, laPartage: true });
  assert.ok(Math.abs(simOn.measuredRtp - theoretical) <= 0.015, `RTP La Partage ${simOn.measuredRtp}`);
  assert.ok(Math.abs(simOn.theoreticalRtp - theoretical) < 1e-12);
  const simOff = simulateRouletteRtp({ type: 'red', spins: 100_000, randInt });
  assert.ok(Math.abs(simOff.measuredRtp - 36 / 37) <= 0.015);

  // End-to-end en dos servidores: La Partage ON y OFF con número forzado 0.
  const dbPathOn = path.join(TMP_ROOT, 'partage-on.db');
  const srvOn = await startServer({ dbPath: dbPathOn, env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '0' } });
  try {
    const log = await login(srvOn.baseUrl, 'demo@demo.com', 'demo1234');
    const cookie = log.cookie;
    const before = snapshot(dbPathOn, 1);
    const bets = [
      { type: 'red', amountCents: 200 },
      { type: 'black', amountCents: 100 },
      { type: 'straight', value: 7, amountCents: 100 },
      { type: 'split', numbers: [1, 2], amountCents: 100 },
      { type: 'street', numbers: [0, 1, 2], amountCents: 100 },
      { type: 'corner', numbers: [0, 1, 2, 3], amountCents: 100 },
      { type: 'line', numbers: [1, 2, 3, 4, 5, 6], amountCents: 100 },
    ];
    const r = await postJson(srvOn.baseUrl, '/api/ruleta/spin', cookie, { bets, laPartage: true });
    assert.equal(r.status, 200, r.text);
    const p = r.payload;
    assert.equal(p.number, 0);
    assert.equal(p.laPartage, true);
    assert.equal(p.betCents, 800);
    assert.equal(p.partageRefundCents, 150);
    assert.equal(p.totalWinCents, 150 + 1200 + 900);
    assert.equal(p.balanceCents, before.total - 800 + 2250);
    assert.equal(p.payouts[0].partageRefundCents, 100);
    assert.equal(p.payouts[1].partageRefundCents, 50);
    assert.equal(p.payouts[2].winCents, 0);
    assert.equal(p.payouts[4].winCents, 1200);
    assert.equal(p.payouts[5].winCents, 900);
    assert.equal(p.payouts.reduce((a, x) => a + x.winCents + (x.partageRefundCents || 0), 0), p.totalWinCents);
    const after = snapshot(dbPathOn, 1);
    assert.equal(after.total, before.total - 800 + 2250);
    const row = readDb(dbPathOn, (db) =>
      db.prepare('SELECT total_bet, total_win FROM roulette_spins WHERE player_id = 1 ORDER BY id DESC LIMIT 1').get(),
    );
    assert.equal(row.total_bet, 800);
    assert.equal(row.total_win, 2250);
    // laPartage inválido → 400 sin tocar plata.
    const bad = await postJson(srvOn.baseUrl, '/api/ruleta/spin', cookie, { bets, laPartage: 'yes' });
    assert.equal(bad.status, 400);
    assert.equal(bad.payload?.error?.code, 'INVALID_BET');
    assert.equal(snapshot(dbPathOn, 1).entries, after.entries);
    assertLedgerHealthy(dbPathOn);
  } finally {
    await srvOn.stop();
  }

  const dbPathOff = path.join(TMP_ROOT, 'partage-off.db');
  const srvOff = await startServer({ dbPath: dbPathOff, env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '0' } });
  try {
    const log = await login(srvOff.baseUrl, 'demo@demo.com', 'demo1234');
    const before = snapshot(dbPathOff, 1);
    const r = await postJson(srvOff.baseUrl, '/api/ruleta/spin', log.cookie, {
      bets: [{ type: 'red', amountCents: 200 }],
      laPartage: false,
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.payload.partageRefundCents, 0);
    assert.equal(r.payload.totalWinCents, 0);
    assert.equal(r.payload.balanceCents, before.total - 200);
    assertLedgerHealthy(dbPathOff);
  } finally {
    await srvOff.stop();
  }
});

test('10. Ruleta: validación y pago de apuestas internas en /api/ruleta/spin', async () => {
  const dbPath = path.join(TMP_ROOT, 'internas-invalid.db');
  const srv = await startServer({ dbPath, env: { RULETA_TEST_HOOKS: '1', RULETA_TEST_FORCE_NUMBER: '2' } });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    const before = snapshot(dbPath, 1);
    const bad = [
      [{ type: 'split', numbers: [1, 3], amountCents: 100 }],
      [{ type: 'street', numbers: [0, 1, 3], amountCents: 100 }],
      [{ type: 'corner', numbers: [1, 2, 3, 4], amountCents: 100 }],
      [{ type: 'line', numbers: [2, 3, 4, 5, 6, 7], amountCents: 100 }],
      [{ type: 'split', numbers: [1, 2], amountCents: 9 }],
      [{ type: 'corner', amountCents: 100 }],
    ];
    for (const bets of bad) {
      const r = await postJson(srv.baseUrl, '/api/ruleta/spin', log.cookie, { bets });
      assert.equal(r.status, 400, JSON.stringify(bets));
      assert.equal(r.payload?.error?.code, 'INVALID_BET');
    }
    const same = snapshot(dbPath, 1);
    assert.equal(same.total, before.total);
    assert.equal(same.entries, before.entries);
    assert.equal(same.bets, before.bets);

    const bets = [
      { type: 'split', numbers: [1, 2], amountCents: 100 },
      { type: 'street', numbers: [0, 1, 2], amountCents: 100 },
      { type: 'corner', numbers: [1, 2, 4, 5], amountCents: 100 },
      { type: 'line', numbers: [1, 2, 3, 4, 5, 6], amountCents: 100 },
    ];
    const r = await postJson(srv.baseUrl, '/api/ruleta/spin', log.cookie, { bets });
    assert.equal(r.status, 200, r.text);
    // Con el 2 pagan split (×18), street 0-1-2 (×12), corner 1-2-4-5 (×9) y line 1-6 (×6) = 4500.
    assert.equal(r.payload.totalWinCents, 1800 + 1200 + 900 + 600);
    assert.equal(r.payload.betCents, 400);
    assert.equal(r.payload.payouts.length, 4);
    assert.equal(r.payload.payouts[0].type, 'split');
    assert.equal(r.payload.payouts[0].winCents, 1800);
    assert.equal(r.payload.payouts[3].type, 'line');
    assert.equal(r.payload.payouts[3].winCents, 600);
    assert.equal(snapshot(dbPath, 1).total, before.total - 400 + 4500);
    assertLedgerHealthy(dbPath);
  } finally {
    await srv.stop();
  }
});
