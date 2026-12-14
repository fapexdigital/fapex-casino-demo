// Tests del motor de fichas. Solo node:test + node:assert: cero dependencias.
//
//   node --test tests/wallet.test.mjs
//   NO_IMMEDIATE=1 node --test tests/wallet.test.mjs   ← el test 3 TIENE que fallar
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { openDatabase } from '../src/db.mjs';
import { createLedger, WalletError } from '../src/ledger.mjs';
import { signBody, verifySignature, loadWalletSecret } from '../src/wallet.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_URL = new URL('./_bet-worker.mjs', import.meta.url);
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-wallet-'));
const BROKEN = process.env.NO_IMMEDIATE === '1';

let seq = 0;
const uniqueRef = (prefix) => `${prefix}-${crypto.randomUUID()}`;

function makeDbPath() {
  const dir = path.join(TMP_ROOT, `db-${++seq}-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'test.db');
}

function insertUser(db, email, balanceCents = 0) {
  const info = db
    .prepare(
      'INSERT INTO users (email, password_hash, salt, balance_cents, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(email, 'hash', 'salt', balanceCents, new Date().toISOString());
  return Number(info.lastInsertRowid);
}

function newEnv({ balanceCents = 0, email } = {}) {
  const dbPath = makeDbPath();
  const db = openDatabase(dbPath);
  const ledger = createLedger(db);
  const userId = insertUser(db, email || `player-${crypto.randomUUID()}@test.local`);
  if (balanceCents > 0) {
    ledger.deposit({
      playerId: userId,
      amountCents: balanceCents,
      ref: `seed:user:${userId}`,
      note: 'saldo inicial',
    });
  }
  return { db, ledger, dbPath, userId };
}

function countEntries(db, ref) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_entries WHERE ref = ?').get(ref).n);
}

function runWorker({ dbPath, playerId, amountCents, count, tag }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const worker = new Worker(WORKER_URL, { workerData: { dbPath, playerId, amountCents, count, tag } });
    worker.once('message', finish);
    worker.once('error', (err) =>
      finish({ ok: 0, rejected: 0, errors: count, messages: [`worker ${tag}: ${err.message}`] }),
    );
    worker.once('exit', (code) => {
      if (code !== 0) finish({ ok: 0, rejected: 0, errors: count, messages: [`worker ${tag}: exit ${code}`] });
    });
  });
}

/* ------------------------------------------------------------------ */

test('1. un depósito acredita y el asiento cuadra (débitos = créditos)', () => {
  const { db, ledger, userId } = newEnv();

  const result = ledger.deposit({ playerId: userId, amountCents: 50000, ref: 'dep-1' });
  assert.equal(result.realCents, 50000);
  assert.equal(result.bonusCents, 0);

  const check = ledger.assertBalanced('dep-1');
  assert.ok(check.lines >= 2, 'un asiento tiene al menos 2 líneas');
  assert.equal(check.debits, 50000);
  assert.equal(check.credits, 50000);

  const lines = db
    .prepare(
      `SELECT l.account_id AS account, l.direction, l.amount_cents AS amount
         FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
        WHERE e.entry_group = 'dep-1' ORDER BY l.id`,
    )
    .all()
    .map((r) => [r.account, r.direction, Number(r.amount)]);
  assert.deepEqual(lines, [
    ['system:house', 'debit', 50000],
    [`user:${userId}:real`, 'credit', 50000],
  ]);

  // wallets es caché: tiene que coincidir con el ledger.
  assert.deepEqual(ledger.rebuiltBalances(userId), ledger.userBalances(userId));
  assert.equal(ledger.globalSum(), 0);
});

test('2. una apuesta descuenta; la apuesta sin saldo se rechaza y no deja rastro', () => {
  const { db, ledger, userId } = newEnv({ balanceCents: 10000 });

  const bet = ledger.bet({
    transactionId: 'bet-ok',
    playerId: userId,
    roundId: 'r1',
    game: 'vs20fruitsw',
    amountCents: 2500,
  });
  assert.equal(bet.balanceCents, 7500);
  assert.equal(ledger.userBalances(userId).realCents, 7500);
  assert.equal(ledger.findBet('bet-ok').status, 'settled');

  const entriesBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get().n);
  const linesBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_lines').get().n);

  assert.throws(
    () =>
      ledger.bet({
        transactionId: 'bet-sin-saldo',
        playerId: userId,
        roundId: 'r2',
        game: 'vs20fruitsw',
        amountCents: 999999,
      }),
    (err) => err instanceof WalletError && err.code === 'INSUFFICIENT_FUNDS',
  );

  assert.equal(ledger.userBalances(userId).realCents, 7500, 'el saldo no se toca');
  assert.equal(countEntries(db, 'bet-sin-saldo'), 0, 'no queda asiento');
  assert.equal(ledger.findBet('bet-sin-saldo'), null, 'no queda fila en bets');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get().n), entriesBefore);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_lines').get().n), linesBefore);
  assert.ok(ledger.userBalances(userId).realCents >= 0, 'nunca negativo');
});

test('3. concurrencia: 100 apuestas de 100 en paralelo con saldo 1.000 → 10 OK, 90 rechazadas, saldo 0', async () => {
  const { db, ledger, dbPath, userId } = newEnv({ balanceCents: 1000 });

  const WORKERS = 10;
  const PER_WORKER = 10; // 10 x 10 = 100 apuestas de 100 centavos
  const results = await Promise.all(
    Array.from({ length: WORKERS }, (_, i) =>
      runWorker({ dbPath, playerId: userId, amountCents: 100, count: PER_WORKER, tag: `w${i}` }),
    ),
  );

  const ok = results.reduce((acc, r) => acc + r.ok, 0);
  const rejected = results.reduce((acc, r) => acc + r.rejected, 0);
  const errors = results.reduce((acc, r) => acc + r.errors, 0);
  const cached = ledger.userBalances(userId);
  const rebuilt = ledger.rebuiltBalances(userId);
  const detail =
    `apuestas OK=${ok} rechazadas=${rejected} errores=${errors} | ` +
    `saldo caché=${cached.totalCents} centavos, saldo reconstruido del ledger=${rebuilt.totalCents} centavos` +
    (results.flatMap((r) => r.messages).length
      ? ` | errores: ${results.flatMap((r) => r.messages).slice(0, 3).join(' ; ')}`
      : '');

  assert.equal(ok, 10, `tienen que pasar exactamente 10 apuestas de 100 con saldo 1.000 (${detail})`);
  assert.equal(rejected, 90, `las otras 90 tienen que rechazarse limpiamente (${detail})`);
  assert.equal(cached.totalCents, 0, `el saldo final tiene que ser 0 (${detail})`);
  assert.ok(cached.totalCents >= 0, `el saldo NUNCA puede quedar negativo (${detail})`);
  assert.equal(rebuilt.totalCents, 0, `el ledger tiene que decir lo mismo que el caché (${detail})`);
  assert.equal(ledger.globalSum(), 0, `la suma global tiene que seguir en 0 (${detail})`);
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM bets WHERE kind = 'bet'").get().n), 10);
});

test('4. idempotencia: el mismo transaction_id 5 veces mueve plata una sola vez', () => {
  const { db, ledger, userId } = newEnv({ balanceCents: 1000 });

  const body = {
    transactionId: 'idem-abc',
    playerId: userId,
    roundId: 'round-idem',
    game: 'vs20fruitsw',
    amountCents: 200,
  };
  const first = ledger.bet(body);
  assert.equal(first.replay, false);

  const balances = [];
  for (let i = 0; i < 4; i++) {
    const again = ledger.bet(body);
    assert.equal(again.replay, true, 'los reintentos se reconocen como replay');
    balances.push(again.balanceCents);
  }

  assert.deepEqual(balances, [800, 800, 800, 800], 'siempre devuelve el mismo saldo guardado');
  assert.equal(ledger.userBalances(userId).realCents, 800, 'se movió una sola vez');
  assert.equal(countEntries(db, 'idem-abc'), 1, 'un solo asiento en el ledger');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM bets').get().n), 1, 'una sola fila en bets');
  assert.equal(ledger.globalSum(), 0);

  // Mismo id con otro contenido: no es un reintento, es un id reusado.
  assert.throws(
    () => ledger.bet({ ...body, amountCents: 300 }),
    (err) => err instanceof WalletError && err.code === 'DUPLICATE_TRANSACTION',
  );
  assert.equal(ledger.userBalances(userId).realCents, 800, 'el id reusado no mueve nada');
});

test('5. rollback devuelve el saldo y no permite revertir dos veces', () => {
  const { ledger, userId } = newEnv({ balanceCents: 1000 });

  ledger.bet({ transactionId: 'rb-bet', playerId: userId, roundId: 'rr', amountCents: 400 });
  assert.equal(ledger.userBalances(userId).realCents, 600);

  const rb = ledger.rollback({
    transactionId: 'rb-tx-1',
    playerId: userId,
    originalTransactionId: 'rb-bet',
  });
  assert.equal(rb.balanceCents, 1000, 'la plata vuelve');
  assert.equal(ledger.userBalances(userId).realCents, 1000);
  assert.equal(ledger.findBet('rb-bet').status, 'rolled_back');

  // Segundo rollback con OTRO transaction_id: rechazado, sin mover plata.
  assert.throws(
    () =>
      ledger.rollback({
        transactionId: 'rb-tx-2',
        playerId: userId,
        originalTransactionId: 'rb-bet',
      }),
    (err) => err instanceof WalletError && err.code === 'DUPLICATE_TRANSACTION',
  );
  assert.equal(ledger.userBalances(userId).realCents, 1000);

  // Reintento del MISMO rollback: devuelve lo guardado, no acredita de nuevo.
  const replay = ledger.rollback({
    transactionId: 'rb-tx-1',
    playerId: userId,
    originalTransactionId: 'rb-bet',
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.balanceCents, 1000);
  assert.equal(ledger.userBalances(userId).realCents, 1000);
  assert.equal(ledger.globalSum(), 0);
});

test('6. firma HMAC: se acepta la correcta y se rechaza cualquier otra', () => {
  const secretPath = path.join(TMP_ROOT, 'wallet-secret-test', 'wallet.secret');
  const secret = loadWalletSecret(secretPath);
  assert.equal(secret.length, 32);
  assert.match(fs.readFileSync(secretPath, 'utf8').trim(), /^[0-9a-f]{64}$/);
  // No se regenera: el mismo archivo devuelve el mismo secreto.
  assert.deepEqual(loadWalletSecret(secretPath), secret);

  const raw = Buffer.from('{"player_id":"1","amount":"100"}', 'utf8');
  const good = signBody(secret, raw);
  assert.match(good, /^[0-9a-f]{64}$/);
  assert.equal(verifySignature(secret, raw, good), true);
  assert.equal(verifySignature(secret, raw, good.toUpperCase()), true, 'el header es case-insensitive');

  const otherSecret = crypto.randomBytes(32);
  assert.equal(verifySignature(secret, raw, signBody(otherSecret, raw)), false, 'otra clave no vale');
  assert.equal(verifySignature(secret, Buffer.from('{"player_id":"2"}'), good), false, 'body distinto');
  assert.equal(verifySignature(secret, raw, 'deadbeef'), false, 'firma corta');
  assert.equal(verifySignature(secret, raw, ''), false, 'sin header');
  assert.equal(verifySignature(secret, raw, undefined), false, 'sin header');
});

test('7. invariante global: SUM(saldos de todas las cuentas) = 0 después de todo', () => {
  const { ledger, userId } = newEnv({ balanceCents: 100000 });
  const other = insertUser(ledger.audit ? newEnv().db : null, 'x@y.z'); // se descarta si no aplica

  ledger.deposit({ playerId: userId, amountCents: 2500, ref: uniqueRef('dep'), target: 'bonus' });
  ledger.bet({ transactionId: uniqueRef('bet'), playerId: userId, roundId: 'r', amountCents: 7000 });
  ledger.win({ transactionId: uniqueRef('win'), playerId: userId, roundId: 'r', amountCents: 12000 });
  ledger.withdraw({ playerId: userId, amountCents: 3000, ref: uniqueRef('wd') });
  ledger.adjustment({ playerId: userId, amountCents: -150, ref: uniqueRef('adj'), note: 'ajuste' });

  assert.equal(ledger.globalSum(), 0);
  const report = ledger.audit();
  assert.equal(report.balanced, true);
  assert.equal(report.globalSumCents, 0);
  assert.equal(report.unbalancedGroups.length, 0);
  assert.ok(report.entries >= 6);
  assert.ok(other > 0);
});

test('8. reconstrucción: saldo del caché == saldo reconstruido del ledger, para todos los usuarios', () => {
  const { db, ledger } = newEnv({ balanceCents: 5000 });
  const second = insertUser(db, 'segundo@test.local');
  ledger.deposit({ playerId: second, amountCents: 3333, ref: uniqueRef('dep2'), target: 'bonus' });
  ledger.bet({ transactionId: uniqueRef('bet2'), playerId: second, roundId: 'r', amountCents: 1000 });
  ledger.bet({ transactionId: uniqueRef('bet3'), playerId: second, roundId: 'r', amountCents: 500 });

  const report = ledger.audit();
  assert.equal(report.users.length, 2);
  for (const u of report.users) {
    assert.equal(u.cacheReal, u.ledgerReal, `real del usuario ${u.id}`);
    assert.equal(u.cacheBonus, u.ledgerBonus, `bono del usuario ${u.id}`);
    assert.equal(u.ok, true, `usuario ${u.id} tiene que cuadrar`);
  }
  assert.equal(report.usersOk, true);
  assert.equal(ledger.verifyIntegrity().ok, true);

  // El usuario 2 arranca en 0 y solo recibió 3.333 en bono. Las apuestas consumen
  // real primero y bono después, así que el bono queda en 3333-1000-500 = 1833.
  assert.deepEqual(ledger.userBalances(second), { realCents: 0, bonusCents: 1833, totalCents: 1833 });
});

test('9. los triggers no dejan UPDATE ni DELETE en el ledger', () => {
  const { db, ledger, userId } = newEnv({ balanceCents: 1000 });
  ledger.bet({ transactionId: 'trg-bet', playerId: userId, roundId: 'r', amountCents: 100 });

  assert.throws(() => db.exec('UPDATE ledger_lines SET amount_cents = amount_cents + 1'), /append-only/);
  assert.throws(() => db.exec('DELETE FROM ledger_lines'), /append-only/);
  assert.throws(() => db.exec("UPDATE ledger_entries SET kind = 'trampa'"), /append-only/);
  assert.throws(() => db.exec('DELETE FROM ledger_entries'), /append-only/);
  assert.throws(
    () => db.exec("INSERT INTO ledger_lines (entry_id, account_id, direction, amount_cents) VALUES (1, 'system:house', 'debit', 0)"),
    /CHECK constraint failed/,
  );

  // El asiento original sigue intacto.
  assert.equal(ledger.assertBalanced('bet:trg-bet').debits, 100);
});

test('10. migración v2: el saldo viejo queda como asiento de apertura y no se duplica', () => {
  const dbPath = makeDbPath();
  // Base "vieja" (v0): users.balance_cents, sin ledger.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      salt          TEXT NOT NULL,
      balance_cents INTEGER NOT NULL DEFAULT 100000,
      created_at    TEXT NOT NULL
    );
  `);
  const withMoney = Number(
    legacy
      .prepare('INSERT INTO users (email, password_hash, salt, balance_cents, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('viejo@test.local', 'h', 's', 12345, '2024-01-01T00:00:00.000Z').lastInsertRowid,
  );
  const empty = Number(
    legacy
      .prepare('INSERT INTO users (email, password_hash, salt, balance_cents, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('cero@test.local', 'h', 's', 0, '2024-01-02T00:00:00.000Z').lastInsertRowid,
  );
  legacy.close();

  const db = openDatabase(dbPath);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 3);
  const ledger = createLedger(db);

  assert.equal(ledger.userBalances(withMoney).realCents, 12345);
  assert.equal(ledger.rebuiltBalances(withMoney).realCents, 12345);
  const opening = db
    .prepare("SELECT * FROM ledger_entries WHERE kind = 'opening_balance' AND ref = ?")
    .get(`opening:user:${withMoney}:v2`);
  assert.ok(opening, 'el asiento de apertura existe');
  assert.equal(ledger.assertBalanced(opening.entry_group).debits, 12345);

  // Saldo 0 → sin asiento.
  assert.equal(countEntries(db, `opening:user:${empty}:v2`), 0);
  assert.equal(ledger.userBalances(empty).totalCents, 0);

  // Reabrir no duplica el asiento de apertura.
  db.close();
  const again = openDatabase(dbPath);
  assert.equal(countEntries(again, `opening:user:${withMoney}:v2`), 1);
  const ledger2 = createLedger(again);
  assert.equal(ledger2.userBalances(withMoney).realCents, 12345);
  assert.equal(ledger2.globalSum(), 0);
  again.close();
});

test('11. montos inválidos se rechazan antes de tocar nada', () => {
  const { ledger, userId } = newEnv({ balanceCents: 1000 });
  const bad = [0, -100, 12.5, 'abc', '1.50', null, undefined, NaN, Infinity, { n: 1 }];
  for (const amountCents of bad) {
    assert.throws(
      () => ledger.bet({ transactionId: uniqueRef('bad'), playerId: userId, roundId: 'r', amountCents }),
      (err) => err instanceof WalletError && err.code === 'INVALID_AMOUNT',
      `amount ${String(amountCents)} tiene que dar INVALID_AMOUNT`,
    );
  }
  assert.throws(
    () => ledger.bet({ transactionId: 'x', playerId: 999999, roundId: 'r', amountCents: 100 }),
    (err) => err instanceof WalletError && err.code === 'PLAYER_NOT_FOUND',
  );
  assert.equal(ledger.userBalances(userId).realCents, 1000);
});

test.after(() => {
  // Limpieza best-effort de las bases temporales (WAL: el handle ya está cerrado).
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

assert.equal(typeof BROKEN === 'boolean', true);
