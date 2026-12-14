// Tests del juego propio "Frutas 3x3" (slot de 3 carretes, 1 línea).
// Solo node:test + node:assert + fetch nativo: cero dependencias.
//
//   node --test tests/own-game.test.mjs
//
// El test 1 simula 1.000.000 de giros con la función pura de src/own-game.mjs.
// Los tests 2 a 8 levantan un server real en un puerto libre con una base
// SQLite temporal y juegan por HTTP: sesión, /api/own-game/spin, wallet API
// firmado con HMAC y ledger de doble entrada.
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
  createGame,
  resolveRtp,
  simulateRtp,
  mulberry32,
  validateBet,
  payoutFor,
  rtpForWeights,
  MAX_WIN_MULTIPLIER,
  SYMBOL_IDS,
} from '../src/own-game.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-own-game-'));

const moneyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
});
const fmtMoney = (cents) => moneyFmt.format(cents / 100);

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
    await new Promise((r) => setTimeout(r, 100));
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

async function request(baseUrl, pathname, { method = 'GET', cookie = '', form, body, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (cookie) reqHeaders.cookie = cookie;
  let payload;
  if (form) {
    reqHeaders['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    payload = body;
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers: reqHeaders, body: payload, redirect: 'manual' });
  const text = await res.text();
  return { res, text, cookie: cookieFrom(res) };
}

async function login(baseUrl, email, password) {
  return request(baseUrl, '/login', { method: 'POST', form: { email, password } });
}

async function spin(baseUrl, cookie, betCents) {
  const res = await fetch(`${baseUrl}/api/own-game/spin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ betCents }),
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

// Foto consistente del estado de plata de un jugador (caché + ledger + bets).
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

let main = null;
let MAIN_DB = '';

test.before(async () => {
  MAIN_DB = path.join(TMP_ROOT, 'main.db');
  main = await startServer({ dbPath: MAIN_DB });
});

test.after(async () => {
  if (main) await main.stop();
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

/* ------------------------------------------------------------------ */

test('1. RTP: 1.000.000 de giros con la función pura da dentro de ±0,5% del objetivo (93%–97%)', () => {
  const game = createGame(); // default 0.95
  assert.equal(resolveRtp(undefined).rtp, 0.95);
  assert.ok(game.rtp >= 0.93 && game.rtp <= 0.97, `RTP teórico ${game.rtp} fuera de rango`);
  assert.ok(Math.abs(game.rtp - 0.95) < 0.001, `RTP teórico ${game.rtp} lejos de 0.95`);
  assert.equal(game.totalWeight, Object.values(game.weights).reduce((a, b) => a + b, 0));
  assert.ok(Math.abs(rtpForWeights(game.weights) - game.rtp) < 1e-12, 'rtpForWeights coincide con game.rtp');
  assert.equal(MAX_WIN_MULTIPLIER, 50);

  // Simulación determinística (seed fija) con la MISMA función spinResult/payoutFor.
  const next = mulberry32(20261214);
  const started = performance.now();
  const sim = simulateRtp(game, 1_000_000, { betCents: 100, randInt: (limit) => Math.floor(next() * limit) });
  const elapsedMs = performance.now() - started;

  assert.equal(sim.spins, 1_000_000);
  assert.ok(elapsedMs < 10_000, `la simulación tardó ${elapsedMs.toFixed(0)} ms (tiene que ser < 10 s)`);
  assert.ok(Number.isFinite(sim.measuredRtp));
  assert.ok(
    Math.abs(sim.measuredRtp - game.rtp) <= 0.005,
    `RTP medido ${(sim.measuredRtp * 100).toFixed(4)}% vs teórico ${(game.rtp * 100).toFixed(4)}%`,
  );
  assert.ok(sim.measuredRtp >= 0.93 && sim.measuredRtp <= 0.97, `RTP medido ${sim.measuredRtp} fuera de 93%–97%`);
  assert.ok(sim.maxWinCents <= 100 * MAX_WIN_MULTIPLIER, 'ningún giro supera el tope de 50×');

  // RTP configurable: 93%, 94%, 96% y 97% también cierran dentro de rango.
  for (const target of [0.93, 0.94, 0.96, 0.97]) {
    const g = createGame(target);
    assert.ok(g.rtp >= 0.93 && g.rtp <= 0.97, `target ${target}: RTP ${g.rtp} fuera de rango`);
    assert.ok(Math.abs(g.rtp - target) < 0.001, `target ${target}: RTP ${g.rtp} no llega al objetivo`);
  }
  assert.equal(resolveRtp('0.94').rtp, 0.94);
  assert.equal(resolveRtp('94').rtp, 0.94);
  assert.equal(resolveRtp('94%').rtp, 0.94);
  assert.equal(resolveRtp('0.5').rtp, 0.95, 'valor fuera de rango cae al default');
  assert.ok(resolveRtp('0.5').warning);

  // Tope de ganancia y pagos básicos.
  assert.equal(payoutFor(['campana', 'campana', 'campana'], 100).winCents, 2000);
  assert.equal(payoutFor(['cereza', 'cereza', 'limon'], 100).winCents, 100);
  assert.equal(payoutFor(['cereza', 'limon', 'uva'], 100).winCents, 0);
  assert.equal(payoutFor(['campana', 'campana', 'campana'], 100).winCents <= 100 * 50, true);
  for (const id of SYMBOL_IDS) assert.ok(game.weights[id] > 0);
});

test('2. un giro con premio: baja por la apuesta, sube por el premio; asientos cuadran; ledger tiene bet y win', async () => {
  const log = await login(main.baseUrl, 'demo@demo.com', 'demo1234');
  assert.equal(log.res.status, 303);
  const cookie = log.cookie;
  const userId = 1;
  const betCents = 50;

  let won = null;
  let attempts = 0;
  for (let i = 0; i < 300 && !won; i++) {
    attempts++;
    const before = snapshot(MAIN_DB, userId);
    const r = await spin(main.baseUrl, cookie, betCents);
    assert.equal(r.status, 200, `giro ${i + 1}: ${r.text}`);
    assert.deepEqual(Object.keys(r.payload).sort(), ['balanceCents', 'betCents', 'reels', 'transactionId', 'winCents'].sort());
    assert.equal(r.payload.reels.length, 3);
    assert.equal(r.payload.betCents, betCents);
    assert.ok(r.payload.transactionId.startsWith('own-'));
    const expected = payoutFor(r.payload.reels, betCents);
    assert.equal(r.payload.winCents, expected.winCents, 'el premio coincide con la tabla de pagos');
    const after = snapshot(MAIN_DB, userId);
    assert.equal(after.total, before.total - betCents + r.payload.winCents);
    assert.equal(r.payload.balanceCents, after.total, 'balanceCents de la respuesta == billetera real');
    if (r.payload.winCents > 0) won = { before, after, payload: r.payload, expected };
  }
  assert.ok(won, `no salió ningún giro con premio en ${attempts} intentos`);
  assert.ok(won.payload.winCents >= betCents);
  assert.equal(won.after.total, won.before.total - betCents + won.payload.winCents);
  assert.equal(won.after.total, won.payload.balanceCents);
  // La apuesta y el premio se ven en el ledger y en bets, con asientos balanceados.
  const dbInfo = readDb(MAIN_DB, (db) => {
    const betEntry = db.prepare('SELECT * FROM ledger_entries WHERE ref = ?').get(won.payload.transactionId);
    const winEntry = db
      .prepare(
        `SELECT e.* FROM ledger_entries e JOIN bets b ON b.transaction_id = e.ref
          WHERE e.kind = 'win' AND b.round_id = ? AND b.player_id = ?`,
      )
      .get(won.payload.transactionId, userId);
    const rows = db
      .prepare('SELECT transaction_id, kind, amount_cents, status, round_id FROM bets WHERE round_id = ? ORDER BY id')
      .all(won.payload.transactionId);
    const betLines = db
      .prepare(
        `SELECT l.account_id AS account, l.direction, l.amount_cents AS amount
           FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
          WHERE e.entry_group = ? ORDER BY l.id`,
      )
      .all(`bet:${won.payload.transactionId}`);
    const winLines = winEntry
      ? db
          .prepare(
            `SELECT l.account_id AS account, l.direction, l.amount_cents AS amount
               FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
              WHERE e.entry_group = ? ORDER BY l.id`,
          )
          .all(`win:${winEntry.ref}`)
      : [];
    return { betEntry, winEntry, rows, betLines, winLines };
  });
  assert.ok(dbInfo.betEntry, 'existe el asiento bet');
  assert.equal(dbInfo.betEntry.kind, 'bet');
  assert.ok(dbInfo.winEntry, 'existe el asiento win');
  assert.equal(dbInfo.winEntry.kind, 'win');
  assert.match(dbInfo.winEntry.ref, /^own-w-/);

  const kinds = dbInfo.rows.map((r) => r.kind);
  assert.deepEqual(kinds, ['bet', 'win']);
  assert.equal(Number(dbInfo.rows[0].amount_cents), betCents);
  assert.equal(Number(dbInfo.rows[1].amount_cents), won.payload.winCents);
  assert.equal(dbInfo.rows[1].status, 'settled');

  // Débitos == créditos en cada asiento.
  const sumSide = (lines, dir) =>
    lines.filter((l) => l.direction === dir).reduce((acc, l) => acc + Number(l.amount), 0);
  assert.equal(sumSide(dbInfo.betLines, 'debit'), betCents);
  assert.equal(sumSide(dbInfo.betLines, 'credit'), betCents);
  assert.equal(sumSide(dbInfo.winLines, 'debit'), won.payload.winCents);
  assert.equal(sumSide(dbInfo.winLines, 'credit'), won.payload.winCents);
  // Bet: debita al jugador, acredita a la casa. Win: debita a la casa, acredita al jugador.
  assert.ok(dbInfo.betLines.some((l) => l.direction === 'debit' && l.account === `user:${userId}:real`));
  assert.ok(dbInfo.betLines.some((l) => l.direction === 'credit' && l.account === 'system:house'));
  assert.ok(dbInfo.winLines.some((l) => l.direction === 'debit' && l.account === 'system:house'));
  assert.ok(dbInfo.winLines.some((l) => l.direction === 'credit' && l.account === `user:${userId}:real`));

  assertLedgerHealthy(MAIN_DB);
  // El giro aparece en /wallet del jugador (kind Apuesta y Premio, con la ref own-…).
  const wallet = await request(main.baseUrl, '/wallet', { cookie });
  assert.equal(wallet.res.status, 200);
  assert.ok(wallet.text.includes(won.payload.transactionId), '/wallet muestra la ref del bet');
  assert.ok(wallet.text.includes(dbInfo.winEntry.ref), '/wallet muestra la ref del win');
});

test('3. un giro sin premio: el saldo baja exactamente la apuesta', async () => {
  const log = await login(main.baseUrl, 'demo@demo.com', 'demo1234');
  const cookie = log.cookie;
  const userId = 1;
  const betCents = 25;

  let lost = null;
  for (let i = 0; i < 300 && !lost; i++) {
    const before = snapshot(MAIN_DB, userId);
    const r = await spin(main.baseUrl, cookie, betCents);
    assert.equal(r.status, 200, r.text);
    if (r.payload.winCents !== 0) continue;
    const after = snapshot(MAIN_DB, userId);
    lost = { before, after, payload: r.payload };
  }
  assert.ok(lost, 'no salió ningún giro sin premio');
  assert.equal(lost.after.total, lost.before.total - betCents, 'el saldo baja exactamente la apuesta');
  assert.equal(lost.payload.balanceCents, lost.after.total);
  assert.equal(lost.after.entries, lost.before.entries + 1, 'un solo asiento nuevo (bet)');
  assert.equal(lost.after.bets, lost.before.bets + 1, 'una sola fila nueva en bets (bet)');
  assert.equal(lost.after.ledgerTotal, lost.after.total, 'caché == ledger');
  const info = readDb(MAIN_DB, (db) => ({
    rows: db.prepare('SELECT kind, amount_cents FROM bets WHERE round_id = ?').all(lost.payload.transactionId),
    entries: db.prepare('SELECT kind, ref FROM ledger_entries WHERE ref = ?').all(lost.payload.transactionId),
  }));
  assert.deepEqual(info.rows.map((r) => r.kind), ['bet']);
  assert.equal(Number(info.rows[0].amount_cents), betCents);
  assert.deepEqual(info.entries.map((e) => e.kind), ['bet']);
  assertLedgerHealthy(MAIN_DB);
});

test('4. saldo insuficiente: apuesta mayor al saldo → rechazada y el saldo no se mueve', async () => {
  const email = `pobre-${crypto.randomUUID().slice(0, 8)}@test.local`;
  const reg = await request(main.baseUrl, '/register', {
    method: 'POST',
    form: { email, password: 'clave1234' },
  });
  assert.equal(reg.res.status, 303);
  const playerCookie = reg.cookie;
  assert.ok(playerCookie, 'el registro deja sesión iniciada');

  const userId = readDb(MAIN_DB, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));
  const admin = await login(main.baseUrl, 'admin@demo.com', 'admin1234');
  assert.equal(admin.res.status, 303);
  // Dejamos al jugador con USD 0,10 (10 centavos) vía retiro de admin.
  const wd = await request(main.baseUrl, `/admin/user/${userId}/withdraw`, {
    method: 'POST',
    cookie: admin.cookie,
    form: { amount: '999.90', reason: 'test saldo insuficiente juego propio' },
  });
  assert.equal(wd.res.status, 303);
  assert.match(wd.res.headers.get('location') || '', /ok=/);

  const before = snapshot(MAIN_DB, userId);
  assert.equal(before.total, 10);

  for (const betCents of [50, 5000]) {
    const r = await spin(main.baseUrl, playerCookie, betCents);
    assert.equal(r.status, 400, r.text);
    assert.equal(r.payload?.error?.code, 'INSUFFICIENT_FUNDS');
    assert.match(r.payload.error.message, /Saldo insuficiente/i);
    const after = snapshot(MAIN_DB, userId);
    assert.equal(after.total, before.total, 'el saldo no se mueve');
    assert.equal(after.entries, before.entries, 'no se escribe ningún asiento');
    assert.equal(after.lines, before.lines, 'no se escribe ninguna línea');
    assert.equal(after.bets, before.bets, 'no se escribe ninguna fila en bets');
    assert.equal(after.globalSum, 0);
  }
  assertLedgerHealthy(MAIN_DB);
});

test('5. apuesta fuera de rango (0, negativa, >5000, no entera, etc.) → rechazada sin tocar nada', async () => {
  // Validación pura de bordes.
  assert.equal(validateBet(10).ok, true);
  assert.equal(validateBet(5000).ok, true);
  assert.equal(validateBet(9).ok, false);
  assert.equal(validateBet(5001).ok, false);
  assert.equal(validateBet(10.5).ok, false);
  assert.equal(validateBet('100').ok, false);

  const log = await login(main.baseUrl, 'demo@demo.com', 'demo1234');
  const cookie = log.cookie;
  const userId = 1;
  const before = snapshot(MAIN_DB, userId);

  const rawBodyCases = [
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
  for (const raw of rawBodyCases) {
    const res = await fetch(`${main.baseUrl}/api/own-game/spin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: raw,
    });
    const payload = await res.json();
    assert.equal(res.status, 400, `body ${raw}: ${JSON.stringify(payload)}`);
    assert.equal(payload?.error?.code, 'INVALID_BET', `body ${raw}`);
    assert.ok(payload.error.message && payload.error.message.length > 5);
  }
  // También apuestas no enteras sueltas.
  for (const betCents of [9, 1.5, 4999.99, 1e9, -0]) {
    const r = await spin(main.baseUrl, cookie, betCents);
    assert.equal(r.status, 400, `bet ${betCents}: ${r.text}`);
    assert.equal(r.payload?.error?.code, 'INVALID_BET');
  }

  const after = snapshot(MAIN_DB, userId);
  assert.equal(after.total, before.total, 'el saldo no se movió');
  assert.equal(after.entries, before.entries, 'no se crearon asientos');
  assert.equal(after.bets, before.bets, 'no se crearon filas en bets');
  assert.equal(after.globalSum, 0);
});

test('6. jugador congelado → el giro se rechaza y el saldo no se mueve', async () => {
  const email = `frio-own-${crypto.randomUUID().slice(0, 8)}@test.local`;
  const reg = await request(main.baseUrl, '/register', {
    method: 'POST',
    form: { email, password: 'clave1234' },
  });
  assert.equal(reg.res.status, 303);
  const playerCookie = reg.cookie;
  const userId = readDb(MAIN_DB, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));

  // Un giro válido antes de congelar (deja constancia de que la sesión sirve).
  const okSpin = await spin(main.baseUrl, playerCookie, 10);
  assert.equal(okSpin.status, 200, okSpin.text);

  const admin = await login(main.baseUrl, 'admin@demo.com', 'admin1234');
  const freeze = await request(main.baseUrl, `/admin/user/${userId}/freeze`, {
    method: 'POST',
    cookie: admin.cookie,
    form: { reason: 'test congelado juego propio' },
  });
  assert.equal(freeze.res.status, 303);
  assert.equal(readDb(MAIN_DB, (db) => Number(db.prepare('SELECT frozen FROM users WHERE id = ?').get(userId).frozen)), 1);

  const before = snapshot(MAIN_DB, userId);
  // La cookie vieja sigue existiendo, pero el giro tiene que rebotar igual.
  const r = await spin(main.baseUrl, playerCookie, 100);
  assert.equal(r.status, 403, r.text);
  assert.equal(r.payload?.error?.code, 'ACCOUNT_FROZEN');
  const after = snapshot(MAIN_DB, userId);
  assert.equal(after.total, before.total, 'el saldo no se mueve');
  assert.equal(after.entries, before.entries, 'no se crean asientos');
  assert.equal(after.bets, before.bets, 'no se crean filas en bets');
  assert.equal(after.globalSum, 0);
  assertLedgerHealthy(MAIN_DB);
});

test('7. invariante global: después de 50 giros SUM(saldos) = 0, caché = ledger y admin/wallet lo reflejan', async () => {
  const log = await login(main.baseUrl, 'demo@demo.com', 'demo1234');
  const cookie = log.cookie;
  const userId = 1;
  const betCents = 20;
  const spins = 50;
  const before = snapshot(MAIN_DB, userId);

  let totalWin = 0;
  let last = null;
  for (let i = 0; i < spins; i++) {
    const r = await spin(main.baseUrl, cookie, betCents);
    assert.equal(r.status, 200, `giro ${i + 1}: ${r.text}`);
    assert.equal(r.payload.betCents, betCents);
    totalWin += r.payload.winCents;
    last = r.payload;
  }

  const after = snapshot(MAIN_DB, userId);
  assert.equal(after.total, before.total - spins * betCents + totalWin, 'saldo final = inicial − apuestas + premios');
  assert.equal(last.balanceCents, after.total);
  assert.equal(after.ledgerTotal, after.total, 'caché == ledger reconstruido');
  assert.equal(after.globalSum, 0, 'SUM(saldos de todas las cuentas) = 0');
  assertLedgerHealthy(MAIN_DB);

  // Admin: KPIs y reporte GGR por día incluyen los giros del juego propio.
  const admin = await login(main.baseUrl, 'admin@demo.com', 'admin1234');
  const totals = readDb(MAIN_DB, (db) => {
    const row = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN e.kind = 'bet' AND l.direction = 'debit' AND l.account_id LIKE 'user:%'
                             THEN l.amount_cents END), 0) AS wagered,
           COALESCE(SUM(CASE WHEN e.kind = 'win' AND l.direction = 'credit' AND l.account_id LIKE 'user:%'
                             THEN l.amount_cents END), 0) AS won
          FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id`,
      )
      .get();
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Argentina/Buenos_Aires',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const today = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN e.kind = 'bet' AND l.direction = 'debit' AND l.account_id LIKE 'user:%'
                             THEN l.amount_cents END), 0) AS bets,
           COALESCE(SUM(CASE WHEN e.kind = 'win' AND l.direction = 'credit' AND l.account_id LIKE 'user:%'
                             THEN l.amount_cents END), 0) AS wins
          FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
         WHERE date(e.created_at, '-3 hours') = ?`,
      )
      .get(day);
    return {
      wagered: Number(row.wagered),
      won: Number(row.won),
      ggr: Number(row.wagered) - Number(row.won),
      todayBets: Number(today.bets),
      todayWins: Number(today.wins),
      day,
    };
  });
  assert.ok(totals.wagered >= spins * betCents, 'lo apostado incluye los 50 giros');
  assert.ok(totals.todayBets >= spins * betCents, 'lo apostado hoy incluye los 50 giros');
  const adminPage = await request(main.baseUrl, '/admin', { cookie: admin.cookie });
  assert.equal(adminPage.res.status, 200);
  for (const [label, cents] of [
    ['Total apostado', totals.wagered],
    ['Total ganado', totals.won],
    ['GGR', totals.ggr],
  ]) {
    assert.ok(
      adminPage.text.includes(fmtMoney(cents)),
      `/admin (${label}) tiene que mostrar ${fmtMoney(cents)}`,
    );
  }
  const reports = await request(main.baseUrl, '/admin/reports', { cookie: admin.cookie });
  assert.equal(reports.res.status, 200);
  assert.ok(reports.text.includes(totals.day), 'el reporte incluye el día de hoy');
  assert.ok(reports.text.includes(fmtMoney(totals.todayBets)), `el reporte diario incluye las apuestas de hoy ${fmtMoney(totals.todayBets)}`);
  assert.ok(reports.text.includes(fmtMoney(totals.todayWins)), `el reporte diario incluye los premios de hoy ${fmtMoney(totals.todayWins)}`);

  // /audit como admin: invariante 0,00 y caché = ledger.
  const audit = await request(main.baseUrl, '/audit', { cookie: admin.cookie });
  assert.equal(audit.res.status, 200);
  assert.match(audit.text, /Invariante global/);
  assert.ok(audit.text.includes(fmtMoney(0)), '/audit muestra la invariante global en 0,00');
  assert.match(audit.text, /Caché vs ledger/);
  assert.doesNotMatch(audit.text, /DIFERENCIAS/);

  // /wallet del jugador: los últimos giros aparecen en el historial (bet / win).
  const wallet = await request(main.baseUrl, '/wallet', { cookie });
  assert.equal(wallet.res.status, 200);
  assert.ok(wallet.text.includes(last.transactionId), '/wallet muestra el último bet del juego propio');
  assert.doesNotMatch(wallet.text, /action="\/wallet\/deposit"/);
  assert.doesNotMatch(wallet.text, /action="\/wallet\/withdraw"/);

  // /juego responde 200 con el cartel y el saldo real.
  const gamePage = await request(main.baseUrl, '/juego', { cookie });
  assert.equal(gamePage.res.status, 200);
  assert.match(gamePage.text, /Juego propio\. Este SÍ usa tu saldo real de la demo\. RTP configurable\./);
  assert.match(gamePage.text, /Demo Studio \(propio\)/);
  assert.ok(gamePage.text.includes(fmtMoney(after.total)), '/juego muestra el saldo real actualizado');
});

test('8. falla a mitad: si el win falla después del bet, se hace rollback y el saldo queda igual al inicial', async () => {
  const dbPath = path.join(TMP_ROOT, 'fail-win.db');
  const srv = await startServer({
    dbPath,
    env: {
      OWN_GAME_TEST_HOOKS: '1',
      OWN_GAME_TEST_FAIL_WIN: '1',
      OWN_GAME_TEST_FORCE_REELS: 'campana,campana,campana', // premio 20×: entra al camino del win
    },
  });
  try {
    const log = await login(srv.baseUrl, 'demo@demo.com', 'demo1234');
    assert.equal(log.res.status, 303);
    const cookie = log.cookie;
    const userId = 1;
    const initial = snapshot(dbPath, userId);
    assert.equal(initial.total, 100000);

    const r = await spin(srv.baseUrl, cookie, 100);
    assert.equal(r.status, 500, r.text);
    assert.equal(r.payload?.error?.code, 'SPIN_ABORTED');
    assert.equal(r.payload?.rolledBack, true);
    assert.equal(r.payload?.balanceCents, initial.total, 'la respuesta informa el saldo devuelto');

    const after = snapshot(dbPath, userId);
    assert.equal(after.total, initial.total, 'el saldo queda igual al inicial');
    assert.equal(after.ledgerTotal, after.total, 'caché == ledger');
    assert.equal(after.globalSum, 0);

    const dbInfo = readDb(dbPath, (db) => ({
      entries: db
        .prepare(
          `SELECT e.id, e.kind, e.ref, e.entry_group, e.meta
             FROM ledger_entries e
            WHERE e.kind IN ('bet', 'win', 'rollback') AND e.ref LIKE 'own-%'
            ORDER BY e.id`,
        )
        .all(),
      bets: db
        .prepare(
          `SELECT transaction_id, kind, amount_cents, status, round_id, game
             FROM bets WHERE transaction_id LIKE 'own-%' ORDER BY id`,
        )
        .all(),
    }));
    const kinds = dbInfo.entries.map((e) => e.kind);
    assert.deepEqual(kinds, ['bet', 'rollback'], 'queda el bet y su rollback; no queda ningún win');
    assert.equal(dbInfo.entries[0].ref, r.payload.transactionId);
    assert.match(dbInfo.entries[1].ref, /^own-r-/);
    const rollbackMeta = JSON.parse(dbInfo.entries[1].meta);
    assert.equal(rollbackMeta.originalTransactionId, r.payload.transactionId);

    // Asientos balanceados: bet 100 (jugador → casa), rollback 100 (casa → jugador).
    for (const e of dbInfo.entries) {
      const sums = readDb(dbPath, (db) =>
        db
          .prepare(
            `SELECT COALESCE(SUM(CASE WHEN l.direction = 'debit' THEN l.amount_cents END), 0) AS d,
                    COALESCE(SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents END), 0) AS c
               FROM ledger_lines l WHERE l.entry_id = ?`,
          )
          .get(e.id),
      );
      assert.equal(Number(sums.d), 100);
      assert.equal(Number(sums.c), 100);
    }
    const betRow = dbInfo.bets.find((b) => b.kind === 'bet');
    const rbRow = dbInfo.bets.find((b) => b.kind === 'rollback');
    assert.ok(betRow && rbRow, 'bets tiene la apuesta y el rollback');
    assert.equal(betRow.status, 'rolled_back');
    assert.equal(rbRow.status, 'settled');
    assert.equal(betRow.game, 'frutas3x3');
    assert.equal(Number(rbRow.amount_cents), 100);
    assert.equal(dbInfo.bets.filter((b) => b.kind === 'win').length, 0, 'no hay win');

    assertLedgerHealthy(dbPath);
    // /audit como admin sigue en 0,00 y sin diferencias.
    const admin = await login(srv.baseUrl, 'admin@demo.com', 'admin1234');
    const audit = await request(srv.baseUrl, '/audit', { cookie: admin.cookie });
    assert.equal(audit.res.status, 200);
    assert.ok(audit.text.includes(fmtMoney(0)));
    assert.doesNotMatch(audit.text, /DIFERENCIAS/);
  } finally {
    await srv.stop();
  }
});
