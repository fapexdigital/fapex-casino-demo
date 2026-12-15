// Tests de "Aurora Reina" (slot 6×5 con cascada, pago por cantidad, orbes
// multiplicadores, scatter y giros gratis). Cero dependencias.
//
//   node --test tests/aurora.test.mjs
//
// 1) Reglas puras con src/aurora-reina.mjs (grillas forzadas, sin azar).
// 2) RTP: corrida corta de Monte Carlo (~100k tiradas + 10k bonos comprados).
// 3) Integración HTTP real: /aurora, /api/aurora/spin, /api/aurora/buy-bonus,
//    /api/aurora/state, wallet API firmado, aurora_bonus persistente y ledger.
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
  validateBet,
  anteBetCents,
  buyBonusCostCents,
  evaluateGrid,
  playBaseSpin,
  playFreeSpin,
  simulateAurora,
  mulberry32,
  isOrbToken,
  MAX_WIN_MULTIPLIER,
  BUY_BONUS_MULT,
  FREE_SPINS_AWARD,
  RETRIGGER_SPINS,
  MIN_BET_CENTS,
  MAX_BET_CENTS,
  SCATTER_ID,
  COLS,
  ROWS,
  CELLS,
  DEFAULT_RTP,
} from '../src/aurora-reina.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-aurora-'));
const game = createGame();

const countsOf = (cells) => {
  const m = {};
  for (const c of cells) m[c] = (m[c] || 0) + 1;
  return m;
};

// Azar determinístico para las reposiciones: alterna sol del alba y corazón de
// rubí (nunca orbes, guardianas ni cuarzo), así las cascadas terminan enseguida.
function noWinRand(free = false) {
  const total = (free ? game.tables.free : game.tables.base).total;
  const rolls = [990 / total, 760 / total];
  let i = 0;
  return () => rolls[i++ % 2];
}

// Grilla sin scatter ni orbes: 8 cuarzo (paga) + resto < 8 (no paga).
function winOnlyGrid() {
  return [
    ...Array(8).fill('cuarzo'),
    ...Array(7).fill('zafiro'),
    ...Array(7).fill('topacio'),
    ...Array(4).fill('turquesa'),
    ...Array(4).fill('luna_amatista'),
  ];
}
// Grilla con 8 cuarzo + orbes 5 y 25 (sin cambio de símbolos ganadores).
function winWithOrbsGrid() {
  const g = winOnlyGrid();
  g[8] = 'orbe:5';
  g[9] = 'orbe:25';
  return g;
}
// Grilla con 8 cuarzo + n guardianas.
function winWithScatters(n) {
  const g = winOnlyGrid();
  for (let i = 0; i < n; i++) g[8 + i] = SCATTER_ID;
  return g;
}

/* ------------------------------------------------------------------ */
/* 1. Reglas puras                                                    */
/* ------------------------------------------------------------------ */

test('A1. pago por cantidad: 8, 10 y 12+ iguales pagan según la tabla; 7 no paga', () => {
  assert.equal(CELLS, 30);
  assert.equal(game.symbols.length, 8);
  const mk = (sym, n) => {
    const g = [];
    for (let i = 0; i < n; i++) g.push(sym);
    const rest = ['zafiro', 'topacio', 'turquesa', 'luna_amatista'];
    let k = 0;
    while (g.length < 30) {
      const s = rest[k % rest.length];
      const cur = g.filter((x) => x === s).length;
      if (cur < 7) g.push(s);
      k++;
    }
    return g;
  };
  const sym = game.symbols.find((s) => s.id === 'sol_alba');
  for (const [n, tier] of [[7, null], [8, 8], [9, 8], [10, 10], [11, 10], [12, 12], [15, 12]]) {
    const ev = evaluateGrid(mk('sol_alba', n), game);
    if (tier === null) {
      assert.equal(ev.wins.some((w) => w.symbol === 'sol_alba'), false, '7 iguales no paga');
    } else {
      const w = ev.wins.find((x) => x.symbol === 'sol_alba');
      assert.ok(w, `${n} iguales tiene que pagar`);
      assert.equal(w.tier, tier);
      assert.equal(w.payMilli, sym.pays[tier]);
      assert.equal(w.count, n);
      assert.equal(w.cells.length, n);
    }
  }
  // El sol paga más que las bajas; el scatter paga aparte por 4, 5 y 6+.
  assert.ok(sym.pays[8] > game.symbols[0].pays[8]);
  assert.ok(game.scatter.pays[4] > 0 && game.scatter.pays[5] > game.scatter.pays[4] && game.scatter.pays[6] > game.scatter.pays[5]);
  const ev4 = evaluateGrid(winWithScatters(4), game);
  assert.equal(ev4.scatterCount, 4);
  assert.equal(ev4.wins.length, 1);
  assert.equal(ev4.wins[0].symbol, 'cuarzo');
});

test('A2. cascada: elimina las celdas ganadoras, rellena desde arriba y repite hasta que no hay premios', () => {
  const grid = winOnlyGrid();
  const rand = mulberry32(20261215);
  let guard = 0;
  // El azar de las reposiciones es fijo: buscamos una semilla que no genere un bucle degenerado.
  const out = playBaseSpin(game, 100, { rand: () => { guard++; return rand(); }, grid });
  assert.equal(out.mode, 'base');
  assert.ok(out.frames.length >= 2, 'tiene que haber al menos una cascada');
  const f0 = out.frames[0];
  assert.deepEqual(f0.grid, grid);
  assert.equal(f0.wins.length, 1);
  assert.equal(f0.wins[0].symbol, 'cuarzo');
  assert.equal(f0.winCells.length, 8);
  assert.equal(f0.winMilli, game.symbols[0].pays[8]);
  assert.equal(out.cascadeCount, out.frames.length - 1);
  // En la grilla siguiente las 8 celdas ganadoras ya no están: se eliminaron y se rellenó.
  const f1 = out.frames[1];
  assert.ok(f1, 'falta el frame posterior a la cascada');
  const winSet = new Set(f0.winCells);
  assert.equal(f1.grid.length, 30);
  const sameAsBefore = f0.winCells.every((i) => f1.grid[i] === 'cuarzo');
  assert.equal(sameAsBefore, false, 'las celdas ganadoras tienen que haber cambiado');
  // Cada frame con premio elimina TODAS las celdas de las gemas que pagan.
  for (let k = 0; k + 1 < out.frames.length; k++) {
    const a = out.frames[k];
    const b = out.frames[k + 1];
    if (a.wins.length === 0) break;
    const removed = new Set(a.winCells);
    const cnt = countsOf(a.grid);
    let expected = 0;
    for (const w of a.wins) expected += cnt[w.symbol];
    assert.equal(removed.size, expected, 'se eliminan todas las celdas de los símbolos ganadores');
    assert.ok(b, 'después de un premio siempre hay reposición');
  }
  // El último frame no tiene premios y el premio total es la suma de los pagos.
  const last = out.frames[out.frames.length - 1];
  assert.equal(last.wins.length, 0);
  assert.equal(winSet.size, 8);
  let lineSum = 0;
  for (const f of out.frames) lineSum += f.winMilli;
  assert.equal(out.lineWinMilli, lineSum);
  assert.equal(out.winCents, Math.round((lineSum * out.multiplier * 100) / 1000));
  assert.ok(out.winCents >= Math.round((game.symbols[0].pays[8] * 100) / 1000));
  assert.equal(out.scatterTier, 0);
});

test('A3. orbes: se suman, multiplican el total de la tirada, no se eliminan al ganar y sin orbes es ×1', () => {
  const grid = winWithOrbsGrid();
  const out = playBaseSpin(game, 100, { rand: noWinRand(), grid });
  const f0 = out.frames[0];
  assert.equal(f0.orbSumSoFar, 30, 'orbe 5 + orbe 25 = 30');
  assert.equal(f0.runningMult, 30);
  assert.equal(out.orbSum, 30);
  assert.equal(out.multiplier, 30, 'el multiplicador es la suma de orbes de la tirada');
  assert.equal(out.winCents, Math.min(out.capCents, Math.round((out.grossMilli * out.multiplier * 100) / 1000)));
  // Con 8 cuarzo (62 milésimas) y ×30 el pago es 62×30×100/1000 = 186 centavos.
  assert.equal(out.winCents, 186);
  // Los orbes NO se eliminan: siguen en la grilla final.
  const finalGrid = out.frames[out.frames.length - 1].grid;
  const orbsBefore = grid.filter(isOrbToken).sort();
  const orbsAfter = finalGrid.filter(isOrbToken).sort();
  assert.deepEqual(orbsAfter, orbsBefore, 'los orbes quedan en la grilla (no se eliminan por ganar)');
  // Sin orbes el multiplicador es ×1.
  const noOrbs = playBaseSpin(game, 100, { rand: noWinRand(), grid: winWithScatters(0) });
  assert.equal(noOrbs.orbSum, 0);
  assert.equal(noOrbs.multiplier, 1);
  assert.equal(noOrbs.frames[0].runningMult, 1);
  assert.equal(noOrbs.winCents, 6);
});

test('A4. scatter: 4+ guardianas pagan la tabla de scatter y activan 12 giros gratis; 3 no activan', () => {
  const out = playBaseSpin(game, 100, { rand: noWinRand(), grid: winWithScatters(4) });
  assert.equal(out.triggered, true);
  assert.equal(out.cascadeCount, 1);
  assert.equal(out.maxScatters, 4);
  assert.equal(out.scatterTier, 4);
  assert.equal(out.scatterPayMilli, game.scatter.pays[4]);
  assert.equal(out.freeSpinsAwarded, 12);
  assert.ok(out.bonus && out.bonus.active);
  assert.equal(out.bonus.spinsLeft, 12);
  assert.equal(out.bonus.mult, 0);
  assert.equal(out.bonus.betCents, 100);
  assert.equal(out.frames[0].wins.length, 1, 'las guardianas no son gema ganadora: no se eliminan');
  assert.equal(out.frames[0].winCells.length, 8);
  assert.equal(out.winCents, Math.round(((out.lineWinMilli + game.scatter.pays[4]) * 100) / 1000), 'scatter paga aparte');
  const sc = playBaseSpin(game, 100, { rand: noWinRand(), grid: winWithScatters(3) });
  assert.equal(sc.triggered, false);
  assert.equal(sc.bonus, null);
  assert.equal(sc.scatterPayMilli, 0);
  const sc5 = playBaseSpin(game, 100, { rand: noWinRand(), grid: winWithScatters(5) });
  assert.equal(sc5.maxScatters, 5);
  assert.equal(sc5.scatterTier, 5);
  assert.equal(sc5.scatterPayMilli, game.scatter.pays[5]);
  const sc6 = playBaseSpin(game, 100, { rand: noWinRand(), grid: winWithScatters(6) });
  assert.equal(sc6.scatterTier, 6);
  assert.equal(sc6.scatterPayMilli, game.scatter.pays[6]);
});

test('A5. giros gratis: no cobran apuesta, el multiplicador acumulado no se reinicia y 4+ guardianas suman +5', () => {
  const state = { spinsLeft: 12, mult: 0, betCents: 100, ante: false, totalWinCents: 0 };
  const g1 = winOnlyGrid();
  g1[29] = 'orbe:10';
  const s1 = playFreeSpin(game, state, { rand: noWinRand(true), grid: g1 });
  assert.equal(s1.mode, 'free');
  assert.equal(s1.chargedCents, 0, 'los giros gratis no cobran apuesta');
  assert.equal(s1.multBefore, 0);
  assert.equal(s1.orbSum, 10);
  assert.equal(s1.multAfter, 10);
  assert.equal(s1.multiplier, 10);
  assert.equal(s1.spinsLeftBefore, 12);
  assert.equal(s1.spinsLeftAfter, 11);
  assert.equal(s1.bonus.spinsLeft, 11);
  assert.equal(s1.bonus.mult, 10);
  assert.equal(s1.winCents, 62, '8 cuarzo (62 milésimas) × acumulado 10 = 62 centavos');

  // Segundo giro gratis: arranca con el multiplicador acumulado del primero y suma los orbes nuevos.
  const g2 = winOnlyGrid();
  g2[29] = 'orbe:3';
  const s2 = playFreeSpin(game, s1.bonus, { rand: noWinRand(true), grid: g2 });
  assert.equal(s2.chargedCents, 0);
  assert.equal(s2.multBefore, 10, 'el multiplicador acumulado no se reinicia entre giros');
  assert.equal(s2.orbSum, 3);
  assert.equal(s2.multAfter, 13);
  assert.equal(s2.multiplier, 13);
  assert.equal(s2.winCents, Math.round((62 * 13 * 100) / 1000));
  assert.equal(s2.spinsLeftAfter, 10);
  // Sin orbes nuevos el acumulado se mantiene (no vuelve a ×1).
  const s3 = playFreeSpin(game, s2.bonus, { rand: noWinRand(true), grid: winOnlyGrid() });
  assert.equal(s3.multBefore, 13);
  assert.equal(s3.orbSum, 0);
  assert.equal(s3.multAfter, 13);
  assert.equal(s3.multiplier, 13);

  // 4+ guardianas en un giro gratis: +5 giros (una vez por giro).
  const r = playFreeSpin(game, { spinsLeft: 5, mult: 7, betCents: 100, ante: false, totalWinCents: 0 }, { rand: noWinRand(true), grid: winWithScatters(4) });
  assert.equal(r.retrigger, true);
  assert.equal(r.freeSpinsAwarded, 5);
  assert.equal(r.spinsLeftAfter, 5 - 1 + 5);
  assert.equal(r.ended, false);
  // Último giro sin re-tirada: termina el bonus.
  const fin = playFreeSpin(game, { spinsLeft: 1, mult: 7, betCents: 100, ante: false, totalWinCents: 0 }, { rand: noWinRand(true), grid: winOnlyGrid() });
  assert.equal(fin.ended, true);
  assert.equal(fin.bonus, null);
  assert.equal(fin.chargedCents, 0);
});

test('A6. comprar bonus cuesta 100× la apuesta; apuesta válida 10–5000; tope de premio 15.000×', () => {
  assert.equal(BUY_BONUS_MULT, 100);
  assert.equal(buyBonusCostCents(100), 10000);
  assert.equal(buyBonusCostCents(10), 1000);
  assert.equal(buyBonusCostCents(5000), 500000);
  assert.equal(validateBet(10).ok, true);
  assert.equal(validateBet(5000).ok, true);
  for (const bad of [9, 5001, 10.5, '100', null, NaN]) assert.equal(validateBet(bad).ok, false, `bet ${bad}`);
  assert.equal(MIN_BET_CENTS, 10);
  assert.equal(MAX_BET_CENTS, 5000);
  assert.equal(MAX_WIN_MULTIPLIER, 15000);
  assert.equal(anteBetCents(100), 125);

  const bet = 100;
  const capTotal = bet * 15000;
  // Multiplicador gigante: el premio de la tirada gratis se capea al tope del bonus.
  const big = playFreeSpin(
    game,
    { spinsLeft: 12, mult: 5_000_000, betCents: bet, ante: false, totalWinCents: 0 },
    { rand: mulberry32(1001), grid: winOnlyGrid() },
  );
  assert.equal(big.winCents, capTotal, 'el pago se capea en 15.000× la apuesta');
  assert.equal(big.capped, true);
  assert.ok(big.rawCents > capTotal);
  // Si el bonus ya ganó parte del tope, solo se paga lo que falta.
  const almost = playFreeSpin(
    game,
    { spinsLeft: 12, mult: 5_000_000, betCents: bet, ante: false, totalWinCents: capTotal - 250 },
    { rand: mulberry32(1002), grid: winOnlyGrid() },
  );
  assert.equal(almost.winCents, 250);
  assert.equal(almost.bonusTotalWinCents, capTotal);
  // Cualquier tirada base respeta el tope.
  const base = playBaseSpin(game, 5000, { rand: mulberry32(1003) });
  assert.ok(base.winCents <= 5000 * 15000);
  // El bonus comprado arranca igual que el natural: 12 giros, multiplicador en 0.
  const g2 = createGame(0.95);
  assert.ok(Math.abs(g2.rtp - 0.95) < 1e-9);
  assert.equal(resolveRtp(undefined).rtp, DEFAULT_RTP);
  assert.equal(resolveRtp('0.97').rtp, 0.97);
  assert.equal(resolveRtp('97%').rtp, 0.97);
  assert.equal(resolveRtp('0.5').rtp, DEFAULT_RTP);
  assert.ok(resolveRtp('0.5').warning);
});

test('A7. RTP: corrida corta de Monte Carlo da ~96,5% en juego base y comprando el bonus', () => {
  const next = mulberry32(6);
  const t0 = performance.now();
  const res = simulateAurora(game, 100_000, { betCents: 100, buyRounds: 10_000, rand: () => next() });
  const ms = performance.now() - t0;
  assert.equal(res.spins, 100_000);
  assert.ok(ms < 20_000, `la simulación corta tardó ${Math.round(ms)} ms`);
  assert.ok(Math.abs(res.measuredRtp - 0.965) < 0.02, `RTP base ${(res.measuredRtp * 100).toFixed(2)}%`);
  assert.ok(res.bonusFrequency > 0.001 && res.bonusFrequency < 0.012, `frecuencia de bonus ${res.bonusFrequency}`);
  assert.ok(res.avgMultiplier > 1.5 && res.avgMultiplier < 12, `multiplicador promedio ${res.avgMultiplier}`);
  assert.ok(res.scatterAnyFrequency > 0.3, 'frecuencia de scatter (al menos 1 guardiana)');
  assert.ok(Math.abs(res.buyRtp - 0.965) < 0.045, `RTP compra de bonus ${(res.buyRtp * 100).toFixed(2)}%`);
  assert.ok(res.maxWinCents <= 100 * 15000, 'nadie supera el tope de 15.000×');
});

/* ------------------------------------------------------------------ */
/* 2. Integración HTTP                                                */
/* ------------------------------------------------------------------ */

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
    AURORA_TEST_HOOKS: '0',
    AURORA_TEST_FAIL_WIN: '',
    AURORA_TEST_FORCE_GRID: '',
    AURORA_TEST_FORCE_FREE_GRID: '',
    AURORA_RTP: '',
    ...env,
    PORT: String(port),
    CASINO_DB: dbPath,
  };
  const proc = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`El server salió antes de tiempo:\n${logs}`);
    try {
      const res = await fetch(`${baseUrl}/login`);
      if (res.status === 200) {
        return {
          proc, baseUrl, getLogs: () => logs,
          stop: () => new Promise((resolve) => {
            if (proc.exitCode !== null) return resolve();
            proc.once('exit', () => resolve());
            proc.kill();
          }),
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`El server no levantó a tiempo:\n${logs}`);
}

function readDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const raw = list.find((c) => c.startsWith('demo_session='));
  if (raw) return raw.split(';')[0];
  const single = res.headers.get('set-cookie') || '';
  return single.startsWith('demo_session=') ? single.split(';')[0] : '';
}

async function request(baseUrl, pathname, { method = 'GET', cookie = '', form } = {}) {
  const reqHeaders = {};
  if (cookie) reqHeaders.cookie = cookie;
  let payload;
  if (form) {
    reqHeaders['content-type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers: reqHeaders, body: payload, redirect: 'manual' });
  const text = await res.text();
  return { res, text, cookie: cookieFrom(res) };
}

async function login(baseUrl, email = 'demo@demo.com', password = 'demo1234') {
  return request(baseUrl, '/login', { method: 'POST', form: { email, password } });
}

async function postJson(baseUrl, pathname, cookie, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch {}
  return { status: res.status, payload, text };
}

function walletSnapshot(dbPath, userId) {
  return readDb(dbPath, (db) => {
    const w = db.prepare('SELECT real_cents, bonus_cents FROM wallets WHERE user_id = ?').get(userId);
    const real = Number(w?.real_cents || 0);
    const bonus = Number(w?.bonus_cents || 0);
    const sum = (account) => Number(db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
         FROM ledger_lines WHERE account_id = ?`,
    ).get(account).s);
    const globalSum = Number(db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s FROM ledger_lines`,
    ).get().s);
    const bonusRow = db.prepare('SELECT * FROM aurora_bonus WHERE user_id = ?').get(userId) || null;
    const bets = db.prepare('SELECT kind, amount_cents, status, game, ref FROM (SELECT b.id AS id, b.kind AS kind, b.amount_cents AS amount_cents, b.status AS status, b.game AS game, b.transaction_id AS ref FROM bets b WHERE b.player_id = ? ORDER BY b.id DESC LIMIT 6) ORDER BY id').all(userId);
    const ledgerAurora = db.prepare(
      `SELECT e.kind AS kind, e.ref AS ref, l.direction AS direction, l.account_id AS account, l.amount_cents AS amount
         FROM ledger_entries e JOIN ledger_lines l ON l.entry_id = e.id
        WHERE (e.ref LIKE 'aur-%' OR e.entry_group LIKE '%aur-%') AND (l.account_id = 'user:' || ? || ':real' OR l.account_id = 'user:' || ? || ':bonus')
        ORDER BY l.id`,
    ).all(String(userId), String(userId));
    const betCount = Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE player_id = ? AND kind = 'bet'").get(userId).n);
    const winCount = Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE player_id = ? AND kind = 'win'").get(userId).n);
    return { real, bonus, total: real + bonus, ledgerReal: sum(`user:${userId}:real`), globalSum, bonusRow, bets, ledgerAurora, betCount, winCount };
  });
}

function assertHealthy(dbPath) {
  readDb(dbPath, (db) => {
    const globalSum = Number(db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s FROM ledger_lines`,
    ).get().s);
    assert.equal(globalSum, 0, 'SUM(saldos de todas las cuentas) = 0');
    const unbalanced = db.prepare(
      `SELECT e.entry_group AS g, COUNT(*) AS lines,
              COALESCE(SUM(CASE WHEN l.direction = 'debit' THEN l.amount_cents END), 0) AS debits,
              COALESCE(SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents END), 0) AS credits
         FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id GROUP BY e.entry_group
        HAVING lines < 2 OR debits <> credits`,
    ).all();
    assert.equal(unbalanced.length, 0, `asientos desbalanceados: ${JSON.stringify(unbalanced)}`);
    const users = db.prepare(
      `SELECT u.id, COALESCE(w.real_cents, 0) AS cache_real,
              COALESCE((SELECT SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents ELSE -l.amount_cents END)
                          FROM ledger_lines l WHERE l.account_id = 'user:' || u.id || ':real'), 0) AS ledger_real
         FROM users u LEFT JOIN wallets w ON w.user_id = u.id`,
    ).all();
    for (const u of users) assert.equal(Number(u.cache_real), Number(u.ledger_real), `caché real != ledger del usuario ${u.id}`);
  });
}

const TRIGGER_GRID = [
  'cuarzo', 'cuarzo', 'cuarzo', 'cuarzo', 'cuarzo', 'cuarzo',
  'cuarzo', 'cuarzo', 'guardiana', 'guardiana', 'guardiana', 'guardiana',
  'orbe:25', 'orbe:10', 'sol_alba', 'luna_amatista', 'corazon_rubi', 'estrella_plata',
  'topacio', 'zafiro', 'turquesa', 'topacio', 'zafiro', 'turquesa',
  'luna_amatista', 'corazon_rubi', 'estrella_plata', 'luna_amatista', 'topacio', 'zafiro',
].join(',');
const WIN_ONLY_GRID = winOnlyGrid().join(',');

let main = null;
let mainDb = '';
let buySrv = null;
let buyDb = '';
let failSrv = null;
let failDb = '';

test.before(async () => {
  mainDb = path.join(TMP_ROOT, 'main.db');
  main = await startServer({ dbPath: mainDb, env: { AURORA_TEST_HOOKS: '1', AURORA_TEST_FORCE_GRID: TRIGGER_GRID } });
  buyDb = path.join(TMP_ROOT, 'buy.db');
  buySrv = await startServer({ dbPath: buyDb });
  failDb = path.join(TMP_ROOT, 'fail.db');
  failSrv = await startServer({ dbPath: failDb, env: { AURORA_TEST_HOOKS: '1', AURORA_TEST_FAIL_WIN: '1', AURORA_TEST_FORCE_GRID: WIN_ONLY_GRID } });
});

test.after(async () => {
  if (main) await main.stop();
  if (buySrv) await buySrv.stop();
  if (failSrv) await failSrv.stop();
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
});

test('A8. /aurora exige sesión; con sesión responde 200 con la maqueta; el lobby tiene la card', async () => {
  const anon = await fetch(main.baseUrl + '/aurora', { redirect: 'manual' });
  assert.equal(anon.status, 303);
  assert.equal(anon.headers.get('location'), '/login');
  const log = await login(main.baseUrl);
  assert.equal(log.res.status, 303);
  const page = await request(main.baseUrl, '/aurora', { cookie: log.cookie });
  assert.equal(page.res.status, 200);
  assert.match(page.text, /AURORA REINA/);
  assert.match(page.text, /COMPRAR BONUS/);
  assert.match(page.text, /\/public\/styles\.css/);
  assert.match(page.text, /\/public\/aurora\/cut\/aurora-principal\.png/);
  assert.match(page.text, /id="aur-grid"/);
  const lobby = await request(main.baseUrl, '/', { cookie: log.cookie });
  assert.equal(lobby.res.status, 200);
  assert.ok(lobby.text.includes('href="/aurora"'), 'el lobby tiene la card de Aurora Reina');
  assert.ok(lobby.text.includes('Aurora Reina'));
  // Sin sesión, los endpoints de Aurora responden 401 con el formato de la casa.
  for (const [p, body] of [['/api/aurora/spin', { betCents: 100 }], ['/api/aurora/buy-bonus', { betCents: 100 }], ['/api/aurora/state', {}]]) {
    const r = await postJson(main.baseUrl, p, '', body);
    assert.equal(r.status, 401, `${p}: ${r.text}`);
    assert.equal(r.payload?.error?.code, 'UNAUTHORIZED');
  }
});

test('A9. giro base con scatter: debita apuesta, acredita premio, activa 12 giros persistidos; el giro gratis no debita y acumula', async () => {
  const log = await login(main.baseUrl);
  const cookie = log.cookie;
  const userId = 1;
  // Esperar a que el usuario demo no tenga bonus de una corrida previa (no aplica: DB nueva).
  const before = walletSnapshot(mainDb, userId);
  assert.equal(before.total, 100000);
  assert.equal(before.bonusRow, null);

  // --- Giro base con la grilla forzada (8 cuarzo + 4 guardianas + orbes 25 y 10) ---
  const r = await postJson(main.baseUrl, '/api/aurora/spin', cookie, { betCents: 100 });
  assert.equal(r.status, 200, r.text);
  const p = r.payload;
  assert.equal(p.mode, 'base');
  assert.equal(p.triggered, true);
  assert.equal(p.freeSpinsAwarded, 12);
  assert.equal(p.betCents, 100);
  assert.equal(p.chargedCents, 100);
  assert.ok(p.frames.length >= 1);
  assert.equal(p.frames[0].grid.length, 30);
  assert.ok(p.maxScatters >= 4);
  assert.ok(p.orbSum >= 35, 'orbes 25 + 10 de la grilla inicial');
  assert.ok(p.multiplier >= 35);
  assert.equal(p.scatterTier >= 4, true);
  assert.ok(p.winCents > 0);
  assert.ok(p.winCents <= 100 * 15000);
  assert.equal(p.bonus.active, true);
  assert.equal(p.bonus.spinsLeft, 12);
  assert.equal(p.bonus.mult, 0);
  assert.equal(p.bonus.betCents, 100);
  assert.equal(p.bonus.source, 'natural');
  assert.match(p.transactionId, /^aur-/);
  assert.match(p.winTransactionId, /^aur-w-/);

  const after = walletSnapshot(mainDb, userId);
  assert.equal(after.total, before.total - 100 + p.winCents, 'saldo = inicial − apuesta + premio');
  assert.equal(p.balanceCents, after.total);
  assert.equal(after.ledgerReal, after.real);
  assert.equal(after.globalSum, 0);
  assert.ok(after.bonusRow, 'aurora_bonus tiene la fila del jugador');
  assert.equal(Number(after.bonusRow.spins_left), 12);
  assert.equal(Number(after.bonusRow.mult), 0);
  assert.equal(Number(after.bonusRow.bet_cents), 100);
  assert.equal(after.bonusRow.source, 'natural');
  assert.equal(after.bonusRow.bet_tx_id, p.transactionId);
  // Asientos: bet aur- y win aur-w- del jugador, con game aurora-reina.
  assert.ok(after.ledgerAurora.some((l) => l.kind === 'bet' && l.ref === p.transactionId && l.direction === 'debit' && l.amount === 100));
  assert.ok(after.ledgerAurora.some((l) => l.kind === 'win' && l.ref === p.winTransactionId && l.direction === 'credit' && l.amount === p.winCents));
  const betsDb = readDb(mainDb, (db) => db.prepare("SELECT kind, amount_cents, status, game FROM bets WHERE round_id = ? ORDER BY id").all(after.bonusRow.round_id));
  assert.deepEqual(betsDb.map((b) => b.kind), ['bet', 'win']);
  assert.equal(betsDb[0].game, 'aurora-reina');
  assert.equal(Number(betsDb[0].amount_cents), 100);
  assert.equal(Number(betsDb[1].amount_cents), p.winCents);
  assertHealthy(mainDb);

  // --- La página y el estado muestran el modo bonus ---
  const page = await request(main.baseUrl, '/aurora', { cookie });
  assert.equal(page.res.status, 200);
  assert.match(page.text, /class="aur-app is-bonus"/);
  assert.ok(page.text.includes('id="aur-spins-left">12<'));
  const st = await postJson(main.baseUrl, '/api/aurora/state', cookie, {});
  assert.equal(st.status, 200);
  assert.equal(st.payload.bonus.active, true);
  assert.equal(st.payload.bonus.spinsLeft, 12);
  assert.equal(st.payload.balanceCents, after.total);

  // --- Comprar bonus estando en bonus: rechazado ---
  const buyBlocked = await postJson(main.baseUrl, '/api/aurora/buy-bonus', cookie, { betCents: 100 });
  assert.equal(buyBlocked.status, 409, buyBlocked.text);
  assert.equal(buyBlocked.payload.error.code, 'BONUS_ACTIVE');

  // --- Giro gratis: NO debita apuesta; solo suma el premio ---
  const beforeFree = walletSnapshot(mainDb, userId);
  const rf = await postJson(main.baseUrl, '/api/aurora/spin', cookie, { betCents: 5000 }); // la apuesta del body se ignora en bonus
  assert.equal(rf.status, 200, rf.text);
  const f = rf.payload;
  assert.equal(f.mode, 'free');
  assert.equal(f.chargedCents, 0);
  assert.equal(f.spinsLeftBefore, 12);
  assert.equal(f.spinsLeftAfter, f.retrigger ? 16 : 11);
  assert.equal(f.betCents, 100, 'usa la apuesta guardada del bonus');
  assert.equal(f.multiplier, Math.max(1, f.multAfter));
  assert.equal(f.multAfter, f.multBefore + f.orbSum);
  const afterFree = walletSnapshot(mainDb, userId);
  assert.equal(afterFree.total, beforeFree.total + f.winCents, 'el giro gratis no debita: solo acredita premio');
  assert.equal(rf.payload.balanceCents, afterFree.total);
  assert.equal(Number(afterFree.bonusRow.spins_left), f.spinsLeftAfter);
  assert.equal(Number(afterFree.bonusRow.mult), f.multAfter);
  assert.equal(Number(afterFree.bonusRow.total_win_cents), f.bonusTotalWinCents);
  assert.equal(f.bonusTotalWinCents, beforeFree.bonusRow ? Number(beforeFree.bonusRow.total_win_cents) + f.winCents : f.winCents);
  assertHealthy(mainDb);
});

test('A10. comprar bonus: debita 100× la apuesta, entra directo a 12 giros; valida saldo, apuesta y estado', async () => {
  const log = await login(buySrv.baseUrl);
  const cookie = log.cookie;
  const userId = 1;
  const before = walletSnapshot(buyDb, userId);
  assert.equal(before.total, 100000);

  // Validaciones de apuesta antes de tocar la plata.
  for (const bad of [9, 5001, 10.5, '100', null]) {
    const r = await postJson(buySrv.baseUrl, '/api/aurora/buy-bonus', cookie, { betCents: bad });
    assert.equal(r.status, 400, `bet ${bad}: ${r.text}`);
    assert.equal(r.payload.error.code, 'INVALID_BET');
  }
  for (const bad of [9, 5001, 10.5, '100']) {
    const r = await postJson(buySrv.baseUrl, '/api/aurora/spin', cookie, { betCents: bad });
    assert.equal(r.status, 400);
    assert.equal(r.payload.error.code, 'INVALID_BET');
  }
  const untouched = walletSnapshot(buyDb, userId);
  assert.equal(untouched.total, before.total);
  assert.equal(untouched.bets.length, 0, 'ninguna apuesta inválida tocó el wallet');
  assert.equal(untouched.bonusRow, null);

  // Compra válida: apuesta 1,00 USD → cuesta 100,00 USD (10.000 centavos).
  const r = await postJson(buySrv.baseUrl, '/api/aurora/buy-bonus', cookie, { betCents: 100 });
  assert.equal(r.status, 200, r.text);
  const p = r.payload;
  assert.equal(p.costCents, 10000);
  assert.equal(p.chargedCents, 10000);
  assert.equal(p.betCents, 100);
  assert.equal(p.balanceCents, 90000);
  assert.equal(p.bonus.active, true);
  assert.equal(p.bonus.spinsLeft, 12);
  assert.equal(p.bonus.mult, 0);
  assert.equal(p.bonus.betCents, 100);
  assert.equal(p.bonus.source, 'buy');
  assert.match(p.transactionId, /^aur-b-/);
  const after = walletSnapshot(buyDb, userId);
  assert.equal(after.total, 100000 - 10000, 'debitó exactamente 100× la apuesta');
  assert.equal(after.total, p.balanceCents);
  assert.equal(after.bonusRow.source, 'buy');
  assert.equal(Number(after.bonusRow.spins_left), 12);
  assert.equal(Number(after.bonusRow.bet_cents), 100);
  assert.ok(after.ledgerAurora.some((l) => l.kind === 'bet' && l.ref === p.transactionId && l.direction === 'debit' && l.amount === 10000));
  assertHealthy(buyDb);

  // Segundo intento de compra con bonus activo: rechazado sin tocar nada.
  const again = await postJson(buySrv.baseUrl, '/api/aurora/buy-bonus', cookie, { betCents: 100 });
  assert.equal(again.status, 409);
  assert.equal(again.payload.error.code, 'BONUS_ACTIVE');
  assert.equal(walletSnapshot(buyDb, userId).total, after.total);

  // El bonus persiste entre "recargas": /aurora y /api/aurora/state lo muestran.
  const page = await request(buySrv.baseUrl, '/aurora', { cookie });
  assert.match(page.text, /class="aur-app is-bonus"/);
  const st = await request(buySrv.baseUrl, '/api/aurora/state', { cookie });
  assert.equal(st.res.status, 200);
  const stateJson = JSON.parse(st.text);
  assert.equal(stateJson.bonus.active, true);
  assert.equal(stateJson.bonus.spinsLeft, 12);
  assert.equal(stateJson.bonus.source, 'buy');

  // Jugar los giros gratis hasta terminar: ninguno debita; al final vuelve el juego base.
  let spins = 0;
  let totalFreeWin = 0;
  let ended = false;
  let last;
  while (spins < 60 && !ended) {
    const snapBefore = walletSnapshot(buyDb, userId);
    const rf = await postJson(buySrv.baseUrl, '/api/aurora/spin', cookie, { betCents: 100 });
    assert.equal(rf.status, 200, rf.text);
    const f = rf.payload;
    assert.equal(f.mode, 'free');
    assert.equal(f.chargedCents, 0);
    assert.equal(f.betCents, 100);
    assert.ok(f.winCents >= 0 && f.winCents <= 100 * 15000);
    assert.equal(f.bonusTotalWinCents, f.bonusTotalBeforeCents + f.winCents);
    const snapAfter = walletSnapshot(buyDb, userId);
    assert.equal(snapAfter.total, snapBefore.total + f.winCents, 'giro gratis: saldo = anterior + premio');
    assert.equal(rf.payload.balanceCents, snapAfter.total);
    assert.equal(snapAfter.betCount, snapBefore.betCount, 'los giros gratis no crean filas de apuesta (bet)');
    assert.equal(snapAfter.winCount, snapBefore.winCount + (f.winCents > 0 ? 1 : 0), 'solo se agrega una fila win si hubo premio');
    totalFreeWin += f.winCents;
    spins++;
    last = f;
    if (f.ended) {
      ended = true;
      assert.equal(f.bonus, null);
      assert.equal(f.spinsLeftAfter <= 0 || f.retrigger, true);
    } else {
      assert.equal(f.bonus.spinsLeft, f.spinsLeftAfter);
      assert.equal(f.bonus.mult, f.multAfter);
      assert.equal(f.bonus.totalWinCents, f.bonusTotalWinCents);
    }
  }
  assert.equal(ended, true, `el bonus tiene que terminar (giros: ${spins})`);
  assert.ok(spins >= 12, 'al menos los 12 giros gratis');
  const finalSnap = walletSnapshot(buyDb, userId);
  assert.equal(finalSnap.bonusRow, null, 'al terminar se borra el estado del bonus');
  assert.equal(finalSnap.total, after.total + totalFreeWin, 'saldo final del bonus = 90.000 + premios de giros gratis');
  assert.equal(finalSnap.total, last.balanceCents);
  assertHealthy(buyDb);

  // Terminado el bonus, el siguiente giro vuelve a ser base y debita la apuesta.
  const rb = await postJson(buySrv.baseUrl, '/api/aurora/spin', cookie, { betCents: 50 });
  assert.equal(rb.status, 200, rb.text);
  assert.equal(rb.payload.mode, 'base');
  assert.equal(rb.payload.chargedCents, 50);
  assert.equal(rb.payload.betCents, 50);
  const afterBase = walletSnapshot(buyDb, userId);
  assert.equal(afterBase.total, finalSnap.total - 50 + rb.payload.winCents);
  assert.equal(rb.payload.balanceCents, afterBase.total);
  assertHealthy(buyDb);

  // Saldo insuficiente para comprar el bonus: rechazado sin mover nada.
  const email = `aur-pobre-${crypto.randomUUID().slice(0, 8)}@test.local`;
  const reg = await request(buySrv.baseUrl, '/register', { method: 'POST', form: { email, password: 'clave1234' } });
  assert.equal(reg.res.status, 303);
  const poorCookie = reg.cookie;
  const poorId = readDb(buyDb, (db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));
  const admin = await login(buySrv.baseUrl, 'admin@demo.com', 'admin1234');
  const wd = await request(buySrv.baseUrl, `/admin/user/${poorId}/withdraw`, { method: 'POST', cookie: admin.cookie, form: { amount: '995.00', reason: 'test aurora saldo insuficiente' } });
  assert.equal(wd.res.status, 303);
  const poorBefore = walletSnapshot(buyDb, poorId);
  assert.equal(poorBefore.total, 500);
  const poorBuy = await postJson(buySrv.baseUrl, '/api/aurora/buy-bonus', poorCookie, { betCents: 100 });
  assert.equal(poorBuy.status, 400, poorBuy.text);
  assert.equal(poorBuy.payload.error.code, 'INSUFFICIENT_FUNDS');
  assert.match(poorBuy.payload.error.message, /Saldo insuficiente/i);
  const poorAfter = walletSnapshot(buyDb, poorId);
  assert.equal(poorAfter.total, 500);
  assert.equal(poorAfter.bets.length, 0);
  assert.equal(poorAfter.bonusRow, null);
  // Con 500 centavos puede comprar el bonus mínimo (10 × 100 = 1.000)? No: también rechazado.
  const poorBuy2 = await postJson(buySrv.baseUrl, '/api/aurora/buy-bonus', poorCookie, { betCents: 10 });
  assert.equal(poorBuy2.status, 400);
  assert.equal(poorBuy2.payload.error.code, 'INSUFFICIENT_FUNDS');
  // Pero sí puede jugar un giro base de 10 centavos.
  const poorSpin = await postJson(buySrv.baseUrl, '/api/aurora/spin', poorCookie, { betCents: 10 });
  assert.equal(poorSpin.status, 200, poorSpin.text);
  assertHealthy(buyDb);

  // Cuenta congelada: no puede girar ni comprar.
  const frz = await request(buySrv.baseUrl, `/admin/user/${poorId}/freeze`, { method: 'POST', cookie: admin.cookie, form: { reason: 'test aurora congelado' } });
  assert.equal(frz.res.status, 303);
  const frozenSpin = await postJson(buySrv.baseUrl, '/api/aurora/spin', poorCookie, { betCents: 10 });
  assert.equal(frozenSpin.status, 403, frozenSpin.text);
  assert.equal(frozenSpin.payload.error.code, 'ACCOUNT_FROZEN');
  const frozenBuy = await postJson(buySrv.baseUrl, '/api/aurora/buy-bonus', poorCookie, { betCents: 10 });
  assert.equal(frozenBuy.status, 403);
  assert.equal(frozenBuy.payload.error.code, 'ACCOUNT_FROZEN');
  assertHealthy(buyDb);
});

test('A11. falla el win después del bet: rollback y el saldo queda igual', async () => {
  const log = await login(failSrv.baseUrl);
  const cookie = log.cookie;
  const userId = 1;
  const before = walletSnapshot(failDb, userId);
  assert.equal(before.total, 100000);
  const r = await postJson(failSrv.baseUrl, '/api/aurora/spin', cookie, { betCents: 100 });
  assert.equal(r.status, 500, r.text);
  assert.equal(r.payload.error.code, 'SPIN_ABORTED');
  assert.equal(r.payload.rolledBack, true);
  assert.equal(r.payload.balanceCents, before.total);
  const after = walletSnapshot(failDb, userId);
  assert.equal(after.total, before.total, 'la apuesta se devolvió');
  assert.equal(after.total, after.ledgerReal);
  assert.equal(after.globalSum, 0);
  assert.equal(after.bonusRow, null, 'no queda bonus activo si el giro se abortó');
  const kinds = readDb(failDb, (db) => db.prepare("SELECT kind FROM ledger_entries WHERE ref LIKE 'aur-%' ORDER BY id").all().map((e) => e.kind));
  assert.deepEqual(kinds, ['bet', 'rollback']);
  assertHealthy(failDb);
});
