// Motor de fichas: ledger de doble entrada.
//
// Reglas que este archivo hace cumplir (no solo documenta):
//   1. Todo es entero en centavos. Nunca floats.
//   2. ledger_entries y ledger_lines son append-only (triggers en el schema).
//   3. Todo asiento tiene >= 2 líneas y débitos == créditos (assertBalanced).
//   4. saldo(cuenta) = SUM(créditos) - SUM(débitos)  →  SUM(todos los saldos) = 0.
//   5. `ref` único por movimiento → idempotencia.
//   6. Toda escritura de plata corre en BEGIN IMMEDIATE con el chequeo dentro
//      del propio UPDATE (changes() == 0 → ROLLBACK).
//   7. `wallets` es solo un caché: se puede reconstruir desde ledger_lines.
//
// MODO EDUCATIVO ROTO (NO_IMMEDIATE=1): el camino de la apuesta omite a
// propósito el BEGIN IMMEDIATE y el chequeo dentro del statement, y hace el
// clásico "leer y después escribir". Con dos requests en paralelo los dos leen
// el mismo saldo y los dos apuestan: el jugador queda debiendo plata. Sirve
// para ver el test de concurrencia fallar con el saldo corrupto.
//   Ver README → "El motor de fichas" → "Romperlo a propósito".

export class WalletError extends Error {
  constructor(code, message, { httpStatus = 200 } = {}) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export const HOUSE = 'system:house';
export const BONUS_POOL = 'system:bonus_pool';
export const realAccount = (userId) => `user:${userId}:real`;
export const bonusAccount = (userId) => `user:${userId}:bonus`;

const MAX_TXID_LEN = 128;

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* si el runtime no lo permite, seguimos: es solo un backoff */
  }
};

function parseCents(value, label = 'amount') {
  let n = value;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!/^-?\d+$/.test(s)) {
      throw new WalletError('INVALID_AMOUNT', `${label} tiene que ser un entero de centavos (llegó "${value}")`);
    }
    n = Number(s);
  }
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) {
    throw new WalletError('INVALID_AMOUNT', `${label} tiene que ser un entero de centavos (llegó ${JSON.stringify(value)})`);
  }
  return n;
}

function parseTxId(value, label = 'transaction_id') {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_TXID_LEN) {
    throw new WalletError('INVALID_AMOUNT', `${label} inválido`);
  }
  return value.trim();
}

export function createLedger(db, options = {}) {
  // En el modo roto se apaga el BEGIN IMMEDIATE a propósito. Ver arriba.
  const broken = options.broken ?? process.env.NO_IMMEDIATE === '1';
  const nowIso = () => new Date().toISOString();
  let depth = 0;

  /* ---------------- transacciones ---------------- */

  function tx(fn) {
    if (depth > 0) return fn(); // ya estamos dentro: participa de la misma
    for (let attempt = 0; ; attempt++) {
      try {
        db.exec('BEGIN IMMEDIATE'); // toma el lock de escritura YA
        depth++;
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {}
          throw err;
        } finally {
          depth--;
        }
      } catch (err) {
        const busy = /SQLITE_BUSY|database is locked/i.test(String(err?.message || ''));
        if (busy && attempt < 8) {
          sleepSync(4 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  }

  /* ---------------- primitivas ---------------- */

  function accountBalance(accountId) {
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS bal
           FROM ledger_lines WHERE account_id = ?`,
      )
      .get(accountId);
    return Number(row.bal) || 0;
  }

  // Corre en CADA asiento y tira excepción si el grupo no cuadra.
  function assertBalanced(entryGroup) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS lines,
                COALESCE(SUM(CASE WHEN direction = 'debit'  THEN amount_cents END), 0) AS debits,
                COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents END), 0) AS credits
           FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
          WHERE e.entry_group = ?`,
      )
      .get(entryGroup);
    const lines = Number(row.lines);
    const debits = Number(row.debits);
    const credits = Number(row.credits);
    if (lines < 2) {
      throw new Error(`Asiento ${entryGroup} inválido: ${lines} línea(s) (mínimo 2)`);
    }
    if (debits !== credits) {
      throw new Error(`Asiento ${entryGroup} desbalanceado: débitos ${debits} ≠ créditos ${credits}`);
    }
    return { lines, debits, credits };
  }

  function postEntry({ group, kind, ref, meta, lines, createdAt }) {
    if (!Array.isArray(lines) || lines.length < 2) {
      throw new Error(`Asiento ${group}: hacen falta al menos 2 líneas`);
    }
    for (const l of lines) {
      if (!Number.isSafeInteger(l.amountCents)) {
        throw new WalletError('INVALID_AMOUNT', `Línea de ${group} con monto inválido`);
      }
      if (l.direction !== 'debit' && l.direction !== 'credit') {
        throw new Error(`Asiento ${group}: dirección inválida (${l.direction})`);
      }
    }
    const info = db
      .prepare(
        'INSERT INTO ledger_entries (entry_group, kind, ref, created_at, meta) VALUES (?, ?, ?, ?, ?)',
      )
      .run(group, kind, ref, createdAt || nowIso(), meta ? JSON.stringify(meta) : null);
    const entryId = Number(info.lastInsertRowid);
    const ins = db.prepare(
      'INSERT INTO ledger_lines (entry_id, account_id, direction, amount_cents) VALUES (?, ?, ?, ?)',
    );
    for (const l of lines) ins.run(entryId, l.accountId, l.direction, l.amountCents);
    assertBalanced(group);
    return entryId;
  }

  function ensureAccounts(userId) {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO accounts (id, type, owner_user_id, label) VALUES (?, ?, ?, ?)',
    );
    insert.run(realAccount(userId), 'user_real', userId, `Saldo real del jugador ${userId}`);
    insert.run(bonusAccount(userId), 'user_bonus', userId, `Bono del jugador ${userId}`);
    db.prepare(
      'INSERT OR IGNORE INTO wallets (user_id, real_cents, bonus_cents, updated_at) VALUES (?, 0, 0, ?)',
    ).run(userId, nowIso());
  }

  function assertPlayer(playerId) {
    const row = db.prepare('SELECT id, frozen FROM users WHERE id = ?').get(playerId);
    if (!row) throw new WalletError('PLAYER_NOT_FOUND', `No existe el jugador ${playerId}`);
    return row;
  }

  function walletRow(userId) {
    ensureAccounts(userId);
    const row = db.prepare('SELECT real_cents, bonus_cents FROM wallets WHERE user_id = ?').get(userId);
    return { real: Number(row.real_cents), bonus: Number(row.bonus_cents) };
  }

  // Chequeo DENTRO del statement: si no alcanza, changes() = 0 y revertimos.
  function takeCents(field, userId, amount) {
    if (amount === 0) return;
    const sql = `UPDATE wallets SET ${field} = ${field} - :m, updated_at = :now
                  WHERE user_id = :u AND ${field} >= :m`;
    const res = db.prepare(sql).run({ m: amount, now: nowIso(), u: userId });
    if (Number(res.changes) === 0) {
      throw new WalletError('INSUFFICIENT_FUNDS', 'Saldo insuficiente para esta operación');
    }
  }

  function giveCents(field, userId, amount) {
    if (amount === 0) return;
    db.prepare(`UPDATE wallets SET ${field} = ${field} + :m, updated_at = :now WHERE user_id = :u`).run({
      m: amount,
      now: nowIso(),
      u: userId,
    });
  }

  function userBalances(userId) {
    const b = walletRow(userId);
    return { realCents: b.real, bonusCents: b.bonus, totalCents: b.real + b.bonus };
  }

  // Lo que el ledger dice que hay, sin mirar el caché.
  function rebuiltBalances(userId) {
    const real = accountBalance(realAccount(userId));
    const bonus = accountBalance(bonusAccount(userId));
    return { realCents: real, bonusCents: bonus, totalCents: real + bonus };
  }

  /* ---------------- movimientos ---------------- */

  function refExists(ref) {
    return Boolean(db.prepare('SELECT 1 AS x FROM ledger_entries WHERE ref = ?').get(ref));
  }

  function deposit({ playerId, amountCents, ref, note, target = 'real', createdAt }) {
    const userId = Number(playerId);
    const amount = parseCents(amountCents, 'amount');
    if (amount <= 0) throw new WalletError('INVALID_AMOUNT', 'El monto tiene que ser mayor a 0');
    if (!ref) throw new WalletError('INVALID_AMOUNT', 'Falta el ref del movimiento');
    assertPlayer(userId);
    if (target !== 'real' && target !== 'bonus') {
      throw new WalletError('INVALID_AMOUNT', `target inválido: ${target}`);
    }

    return tx(() => {
      if (refExists(ref)) return { ...userBalances(userId), duplicate: true };
      ensureAccounts(userId);
      const account = target === 'bonus' ? bonusAccount(userId) : realAccount(userId);
      postEntry({
        group: ref,
        kind: 'deposit',
        ref,
        createdAt,
        meta: { playerId: userId, target, note: note || null },
        lines: [
          { accountId: HOUSE, direction: 'debit', amountCents: amount },
          { accountId: account, direction: 'credit', amountCents: amount },
        ],
      });
      giveCents(target === 'bonus' ? 'bonus_cents' : 'real_cents', userId, amount);
      return { ...userBalances(userId), duplicate: false };
    });
  }

  function withdraw({ playerId, amountCents, ref, note, createdAt }) {
    const userId = Number(playerId);
    const amount = parseCents(amountCents, 'amount');
    if (amount <= 0) throw new WalletError('INVALID_AMOUNT', 'El monto tiene que ser mayor a 0');
    if (!ref) throw new WalletError('INVALID_AMOUNT', 'Falta el ref del movimiento');
    assertPlayer(userId);

    return tx(() => {
      if (refExists(ref)) return { ...userBalances(userId), duplicate: true };
      ensureAccounts(userId);
      takeCents('real_cents', userId, amount); // acá revienta si no alcanza
      postEntry({
        group: ref,
        kind: 'withdrawal',
        ref,
        createdAt,
        meta: { playerId: userId, note: note || null },
        lines: [
          { accountId: realAccount(userId), direction: 'debit', amountCents: amount },
          { accountId: HOUSE, direction: 'credit', amountCents: amount },
        ],
      });
      return { ...userBalances(userId), duplicate: false };
    });
  }

  // Ajuste de admin: positivo acredita, negativo debita. La contra es la casa.
  function adjustment({ playerId, amountCents, ref, note, target = 'real', createdAt }) {
    const userId = Number(playerId);
    const amount = parseCents(amountCents, 'amount');
    if (amount === 0) throw new WalletError('INVALID_AMOUNT', 'El ajuste no puede ser 0');
    if (!ref) throw new WalletError('INVALID_AMOUNT', 'Falta el ref del movimiento');
    assertPlayer(userId);
    const field = target === 'bonus' ? 'bonus_cents' : 'real_cents';
    const account = target === 'bonus' ? bonusAccount(userId) : realAccount(userId);

    return tx(() => {
      if (refExists(ref)) return { ...userBalances(userId), duplicate: true };
      ensureAccounts(userId);
      const abs = Math.abs(amount);
      if (amount > 0) {
        giveCents(field, userId, abs);
        postEntry({
          group: ref,
          kind: 'adjustment',
          ref,
          createdAt,
          meta: { playerId: userId, note: note || null, signed: amount },
          lines: [
            { accountId: HOUSE, direction: 'debit', amountCents: abs },
            { accountId: account, direction: 'credit', amountCents: abs },
          ],
        });
      } else {
        takeCents(field, userId, abs);
        postEntry({
          group: ref,
          kind: 'adjustment',
          ref,
          createdAt,
          meta: { playerId: userId, note: note || null, signed: amount },
          lines: [
            { accountId: account, direction: 'debit', amountCents: abs },
            { accountId: HOUSE, direction: 'credit', amountCents: abs },
          ],
        });
      }
      return { ...userBalances(userId), duplicate: false };
    });
  }

  /* ---------------- apuestas ---------------- */

  function findBet(transactionId) {
    return db.prepare('SELECT * FROM bets WHERE transaction_id = ?').get(transactionId) || null;
  }

  // Reintento del MISMO request: devolvemos lo guardado, sin mover plata.
  // Mismo transaction_id con otro contenido: DUPLICATE_TRANSACTION.
  function replayBet(row, expected) {
    const same =
      Number(row.player_id) === expected.playerId &&
      row.kind === expected.kind &&
      Number(row.amount_cents) === expected.amountCents &&
      (expected.roundId == null || row.round_id === expected.roundId) &&
      (expected.game == null || row.game === expected.game);
    if (!same) {
      throw new WalletError(
        'DUPLICATE_TRANSACTION',
        `El transaction_id ${row.transaction_id} ya se usó con otro contenido`,
      );
    }
    return {
      transactionId: row.transaction_id,
      balanceCents: Number(row.balance_after_cents),
      status: row.status,
      replay: true,
    };
  }

  function insertBet({ transactionId, playerId, roundId, game, kind, amountCents, status, balanceAfter, createdAt }) {
    db.prepare(
      `INSERT INTO bets (transaction_id, player_id, round_id, game, kind, amount_cents, status,
                         balance_after_cents, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      transactionId,
      playerId,
      roundId ?? null,
      game ?? null,
      kind,
      amountCents,
      status,
      balanceAfter,
      createdAt || nowIso(),
      status === 'settled' ? nowIso() : null,
    );
  }

  function bet({ transactionId, playerId, roundId, game, amountCents }) {
    const txid = parseTxId(transactionId);
    const userId = Number(playerId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new WalletError('PLAYER_NOT_FOUND', `player_id inválido: ${JSON.stringify(playerId)}`);
    }
    const amount = parseCents(amountCents, 'amount');
    if (amount <= 0) throw new WalletError('INVALID_AMOUNT', 'El monto de la apuesta tiene que ser mayor a 0');
    const round = roundId == null ? null : String(roundId);
    const gameName = game == null ? null : String(game);
    const playerRow = assertPlayer(userId);
    if (Number(playerRow.frozen) === 1) {
      throw new WalletError('ACCOUNT_FROZEN', 'La cuenta del jugador está congelada');
    }

    const expected = { playerId: userId, kind: 'bet', amountCents: amount, roundId: round, game: gameName };
    const already = findBet(txid);
    if (already) return replayBet(already, expected);

    if (broken) return brokenBet({ txid, userId, amount, round, gameName, expected });

    return tx(() => {
      const again = findBet(txid);
      if (again) return replayBet(again, expected);

      const wallet = walletRow(userId);
      const total = wallet.real + wallet.bonus;
      if (total < amount) {
        throw new WalletError('INSUFFICIENT_FUNDS', 'Saldo insuficiente para esta apuesta');
      }
      const takeReal = Math.min(wallet.real, amount);
      const takeBonus = amount - takeReal;
      takeCents('real_cents', userId, takeReal);
      takeCents('bonus_cents', userId, takeBonus);

      const lines = [];
      if (takeReal > 0) lines.push({ accountId: realAccount(userId), direction: 'debit', amountCents: takeReal });
      if (takeBonus > 0) lines.push({ accountId: bonusAccount(userId), direction: 'debit', amountCents: takeBonus });
      lines.push({ accountId: HOUSE, direction: 'credit', amountCents: amount });

      postEntry({
        group: `bet:${txid}`,
        kind: 'bet',
        ref: txid,
        meta: { playerId: userId, roundId: round, game: gameName, takeReal, takeBonus },
        lines,
      });
      const balanceAfter = total - amount;
      insertBet({
        transactionId: txid,
        playerId: userId,
        roundId: round,
        game: gameName,
        kind: 'bet',
        amountCents: amount,
        status: 'settled',
        balanceAfter,
      });
      return { transactionId: txid, balanceCents: balanceAfter, status: 'settled', replay: false };
    });
  }

  // ⚠️ MODO EDUCATIVO ROTO — solo con NO_IMMEDIATE=1.
  // Sin BEGIN IMMEDIATE: leemos el saldo sin lock, decidimos, y escribimos un
  // valor calculado a partir de esa lectura vieja. Dos requests en paralelo
  // leen el mismo saldo, los dos pasan el chequeo y los dos escriben. El caché
  // termina diciendo una cosa y el ledger otra.
  function brokenBet({ txid, userId, amount, round, gameName }) {
    // eslint-disable-next-line no-console
    const wallet = walletRow(userId); // lectura SIN lock
    const total = wallet.real + wallet.bonus;
    if (total < amount) {
      throw new WalletError('INSUFFICIENT_FUNDS', 'Saldo insuficiente para esta apuesta');
    }
    const takeReal = Math.min(wallet.real, amount);
    const takeBonus = amount - takeReal;

    db.exec('BEGIN'); // ❌ diferido: no reserva el lock de escritura
    try {
      if (takeReal > 0) {
        db.prepare('UPDATE wallets SET real_cents = ?, updated_at = ? WHERE user_id = ?').run(
          wallet.real - takeReal,
          nowIso(),
          userId,
        );
      }
      if (takeBonus > 0) {
        db.prepare('UPDATE wallets SET bonus_cents = ?, updated_at = ? WHERE user_id = ?').run(
          wallet.bonus - takeBonus,
          nowIso(),
          userId,
        );
      }
      const lines = [];
      if (takeReal > 0) lines.push({ accountId: realAccount(userId), direction: 'debit', amountCents: takeReal });
      if (takeBonus > 0) lines.push({ accountId: bonusAccount(userId), direction: 'debit', amountCents: takeBonus });
      lines.push({ accountId: HOUSE, direction: 'credit', amountCents: amount });
      postEntry({
        group: `bet:${txid}`,
        kind: 'bet',
        ref: txid,
        meta: { playerId: userId, roundId: round, game: gameName, takeReal, takeBonus, broken: true },
        lines,
      });
      insertBet({
        transactionId: txid,
        playerId: userId,
        roundId: round,
        game: gameName,
        kind: 'bet',
        amountCents: amount,
        status: 'settled',
        balanceAfter: total - amount,
      });
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
    return { transactionId: txid, balanceCents: total - amount, status: 'settled', replay: false };
  }

  function win({ transactionId, playerId, roundId, game, amountCents }) {
    const txid = parseTxId(transactionId);
    const userId = Number(playerId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new WalletError('PLAYER_NOT_FOUND', `player_id inválido: ${JSON.stringify(playerId)}`);
    }
    const amount = parseCents(amountCents, 'amount');
    if (amount <= 0) throw new WalletError('INVALID_AMOUNT', 'El premio tiene que ser mayor a 0');
    const round = roundId == null ? null : String(roundId);
    const gameName = game == null ? null : String(game);
    assertPlayer(userId);

    const expected = { playerId: userId, kind: 'win', amountCents: amount, roundId: round, game: gameName };
    const already = findBet(txid);
    if (already) return replayBet(already, expected);

    return tx(() => {
      const again = findBet(txid);
      if (again) return replayBet(again, expected);
      const wallet = walletRow(userId);
      postEntry({
        group: `win:${txid}`,
        kind: 'win',
        ref: txid,
        meta: { playerId: userId, roundId: round, game: gameName },
        lines: [
          { accountId: HOUSE, direction: 'debit', amountCents: amount },
          { accountId: realAccount(userId), direction: 'credit', amountCents: amount },
        ],
      });
      giveCents('real_cents', userId, amount);
      const balanceAfter = wallet.real + wallet.bonus + amount;
      insertBet({
        transactionId: txid,
        playerId: userId,
        roundId: round,
        game: gameName,
        kind: 'win',
        amountCents: amount,
        status: 'settled',
        balanceAfter,
      });
      return { transactionId: txid, balanceCents: balanceAfter, status: 'settled', replay: false };
    });
  }

  function rollback({ transactionId, playerId, originalTransactionId }) {
    const txid = parseTxId(transactionId);
    const userId = Number(playerId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new WalletError('PLAYER_NOT_FOUND', `player_id inválido: ${JSON.stringify(playerId)}`);
    }
    const originalId = parseTxId(originalTransactionId, 'original_transaction_id');
    assertPlayer(userId);

    const expected = { playerId: userId, kind: 'rollback', amountCents: null, roundId: null, game: null };
    const already = findBet(txid);
    if (already) {
      if (Number(already.player_id) !== userId || already.kind !== 'rollback') {
        throw new WalletError('DUPLICATE_TRANSACTION', `El transaction_id ${txid} ya se usó con otro contenido`);
      }
      return {
        transactionId: already.transaction_id,
        balanceCents: Number(already.balance_after_cents),
        status: already.status,
        replay: true,
      };
    }

    return tx(() => {
      const again = findBet(txid);
      if (again) {
        return {
          transactionId: again.transaction_id,
          balanceCents: Number(again.balance_after_cents),
          status: again.status,
          replay: true,
        };
      }
      const original = db.prepare('SELECT * FROM bets WHERE transaction_id = ?').get(originalId);
      if (!original || Number(original.player_id) !== userId) {
        throw new WalletError('DUPLICATE_TRANSACTION', `No existe la transacción original ${originalId}`);
      }
      if (original.kind !== 'bet') {
        throw new WalletError('DUPLICATE_TRANSACTION', 'Solo se puede revertir una apuesta (kind = bet)');
      }
      if (original.status === 'rolled_back') {
        throw new WalletError('DUPLICATE_TRANSACTION', `La transacción ${originalId} ya fue revertida`);
      }

      const entry = db
        .prepare('SELECT meta FROM ledger_entries WHERE ref = ?')
        .get(originalId);
      let meta = {};
      try {
        meta = entry?.meta ? JSON.parse(entry.meta) : {};
      } catch {
        meta = {};
      }
      const amount = Number(original.amount_cents);
      const backReal = Number.isInteger(meta.takeReal) ? meta.takeReal : amount;
      const backBonus = Number.isInteger(meta.takeBonus) ? meta.takeBonus : 0;

      const lines = [{ accountId: HOUSE, direction: 'debit', amountCents: amount }];
      if (backReal > 0) lines.push({ accountId: realAccount(userId), direction: 'credit', amountCents: backReal });
      if (backBonus > 0) lines.push({ accountId: bonusAccount(userId), direction: 'credit', amountCents: backBonus });

      ensureAccounts(userId);
      postEntry({
        group: `rollback:${txid}`,
        kind: 'rollback',
        ref: txid,
        meta: { playerId: userId, originalTransactionId: originalId, backReal, backBonus },
        lines,
      });
      giveCents('real_cents', userId, backReal);
      giveCents('bonus_cents', userId, backBonus);
      db.prepare("UPDATE bets SET status = 'rolled_back', resolved_at = ? WHERE transaction_id = ?").run(
        nowIso(),
        originalId,
      );
      const balanceAfter = accountBalance(realAccount(userId)) + accountBalance(bonusAccount(userId));
      insertBet({
        transactionId: txid,
        playerId: userId,
        roundId: original.round_id,
        game: original.game,
        kind: 'rollback',
        amountCents: amount,
        status: 'settled',
        balanceAfter,
      });
      return { transactionId: txid, balanceCents: balanceAfter, status: 'settled', replay: false };
    });
  }

  /* ---------------- consultas para la UI / auditoría ---------------- */

  function history(userId, limit = 100) {
    return db
      .prepare(
        `WITH moves AS (
           SELECT entry_id,
                  SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END) AS delta
             FROM ledger_lines
            WHERE account_id IN (?, ?)
            GROUP BY entry_id
         )
         SELECT e.id, e.entry_group, e.kind, e.ref, e.created_at, e.meta, m.delta,
                SUM(m.delta) OVER (ORDER BY e.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running
           FROM moves m JOIN ledger_entries e ON e.id = m.entry_id
          ORDER BY e.id DESC
          LIMIT ?`,
      )
      .all(realAccount(userId), bonusAccount(userId), limit)
      .map((r) => ({
        entryId: Number(r.id),
        ref: r.ref,
        kind: r.kind,
        entryGroup: r.entry_group,
        createdAt: r.created_at,
        deltaCents: Number(r.delta),
        balanceAfterCents: Number(r.running),
        meta: r.meta,
      }));
  }

  function totals(userId) {
    const row = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN e.kind IN ('deposit','opening_balance') AND l.direction = 'credit'
                             THEN l.amount_cents END), 0) AS deposited,
           COALESCE(SUM(CASE WHEN e.kind = 'bet' AND l.direction = 'debit'
                             THEN l.amount_cents END), 0) AS wagered,
           COALESCE(SUM(CASE WHEN e.kind = 'win' AND l.direction = 'credit'
                             THEN l.amount_cents END), 0) AS won,
           COALESCE(SUM(CASE WHEN e.kind = 'withdrawal' AND l.direction = 'debit'
                             THEN l.amount_cents END), 0) AS withdrawn
         FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
        WHERE l.account_id IN (?, ?)`,
      )
      .get(realAccount(userId), bonusAccount(userId));
    return {
      depositedCents: Number(row.deposited),
      wageredCents: Number(row.wagered),
      wonCents: Number(row.won),
      withdrawnCents: Number(row.withdrawn),
    };
  }

  function betCounts() {
    const rows = db.prepare('SELECT status, COUNT(*) AS n FROM bets GROUP BY status').all();
    const out = {};
    for (const r of rows) out[r.status || 'desconocido'] = Number(r.n);
    return out;
  }

  function globalSum() {
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount_cents ELSE -amount_cents END), 0) AS s
           FROM ledger_lines`,
      )
      .get();
    return Number(row.s) || 0;
  }

  function unbalancedGroups() {
    return db
      .prepare(
        `SELECT e.entry_group AS entryGroup, COUNT(*) AS lines,
                COALESCE(SUM(CASE WHEN l.direction = 'debit'  THEN l.amount_cents END), 0) AS debits,
                COALESCE(SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents END), 0) AS credits
           FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
          GROUP BY e.entry_group
         HAVING lines < 2 OR debits <> credits`,
      )
      .all()
      .map((r) => ({ ...r, lines: Number(r.lines), debits: Number(r.debits), credits: Number(r.credits) }));
  }

  function recentEntries(limit = 30) {
    const entries = db
      .prepare('SELECT id, entry_group, kind, ref, created_at, meta FROM ledger_entries ORDER BY id DESC LIMIT ?')
      .all(limit);
    if (!entries.length) return [];
    const placeholders = entries.map(() => '?').join(',');
    const lines = db
      .prepare(
        `SELECT entry_id, account_id, direction, amount_cents FROM ledger_lines
          WHERE entry_id IN (${placeholders}) ORDER BY id`,
      )
      .all(...entries.map((e) => e.id));
    const byEntry = new Map();
    for (const l of lines) {
      if (!byEntry.has(l.entry_id)) byEntry.set(l.entry_id, []);
      byEntry.get(l.entry_id).push({
        accountId: l.account_id,
        direction: l.direction,
        amountCents: Number(l.amount_cents),
      });
    }
    return entries.map((e) => ({ ...e, lines: byEntry.get(e.id) || [] }));
  }

  function audit() {
    const users = db
      .prepare(
        `SELECT u.id, u.email,
                COALESCE(w.real_cents, 0)  AS cache_real,
                COALESCE(w.bonus_cents, 0) AS cache_bonus,
                COALESCE((SELECT SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents ELSE -l.amount_cents END)
                            FROM ledger_lines l WHERE l.account_id = 'user:' || u.id || ':real'), 0)  AS ledger_real,
                COALESCE((SELECT SUM(CASE WHEN l.direction = 'credit' THEN l.amount_cents ELSE -l.amount_cents END)
                            FROM ledger_lines l WHERE l.account_id = 'user:' || u.id || ':bonus'), 0) AS ledger_bonus
           FROM users u LEFT JOIN wallets w ON w.user_id = u.id
          ORDER BY u.id`,
      )
      .all()
      .map((r) => {
        const cacheReal = Number(r.cache_real);
        const cacheBonus = Number(r.cache_bonus);
        const ledgerReal = Number(r.ledger_real);
        const ledgerBonus = Number(r.ledger_bonus);
        return {
          id: Number(r.id),
          email: r.email,
          cacheReal,
          cacheBonus,
          ledgerReal,
          ledgerBonus,
          ok: cacheReal === ledgerReal && cacheBonus === ledgerBonus,
        };
      });

    const sum = globalSum();
    const unbalanced = unbalancedGroups();
    const counts = betCounts();
    const entries = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get().n);
    const lines = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_lines').get().n);

    return {
      globalSumCents: sum,
      balanced: sum === 0,
      unbalancedGroups: unbalanced,
      users,
      usersOk: users.every((u) => u.ok),
      entries,
      lines,
      betCounts: counts,
      checkedAt: nowIso(),
    };
  }

  // La invariante de auditoría: cada asiento cuadra y el total da 0.
  function verifyIntegrity() {
    const groups = unbalancedGroups();
    const sum = globalSum();
    const users = audit().users;
    const badUsers = users.filter((u) => !u.ok);
    return {
      ok: groups.length === 0 && sum === 0 && badUsers.length === 0,
      globalSumCents: sum,
      unbalancedGroups: groups,
      badUsers,
      checkedAt: nowIso(),
    };
  }

  function recordAdminAction({ action, userId, amountCents, reason, adminUserId = null, adminEmail = null }) {
    db.prepare(
      `INSERT INTO admin_actions
         (action, user_id, amount_cents, reason, admin_user_id, admin_email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      action,
      userId ?? null,
      amountCents ?? null,
      reason ?? null,
      adminUserId ?? null,
      adminEmail ?? null,
      nowIso(),
    );
  }

  function adminActions(limit = 20, userId = null) {
    if (userId != null) {
      return db
        .prepare('SELECT * FROM admin_actions WHERE user_id = ? ORDER BY id DESC LIMIT ?')
        .all(userId, limit);
    }
    return db.prepare('SELECT * FROM admin_actions ORDER BY id DESC LIMIT ?').all(limit);
  }

  // Totales globales de todos los jugadores (para el dashboard del backoffice).
  function globalTotals() {
    const row = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN e.kind IN ('deposit','opening_balance') AND l.direction = 'credit'
                                  AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS deposited,
           COALESCE(SUM(CASE WHEN e.kind = 'bet' AND l.direction = 'debit'
                                  AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS wagered,
           COALESCE(SUM(CASE WHEN e.kind = 'win' AND l.direction = 'credit'
                                  AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS won,
           COALESCE(SUM(CASE WHEN e.kind = 'withdrawal' AND l.direction = 'debit'
                                  AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS withdrawn
          FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id`,
      )
      .get();
    const wageredCents = Number(row.wagered);
    const wonCents = Number(row.won);
    const ggrCents = wageredCents - wonCents;
    return {
      depositedCents: Number(row.deposited),
      withdrawnCents: Number(row.withdrawn),
      wageredCents,
      wonCents,
      ggrCents,
      marginPct: wageredCents > 0 ? (ggrCents / wageredCents) * 100 : 0,
    };
  }

  // GGR por día (hora de Argentina, UTC-3) de los últimos `days` días.
  function dailyReport(days = 14) {
    const dayFmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Argentina/Buenos_Aires',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const today = dayFmt.format(new Date());
    const [y, m, d] = today.split('-').map(Number);
    const baseUtc = Date.UTC(y, m - 1, d);
    const dates = [];
    for (let i = days - 1; i >= 0; i--) {
      dates.push(new Date(baseUtc - i * 86400000).toISOString().slice(0, 10));
    }
    const rows = db
      .prepare(
        `SELECT date(e.created_at, '-3 hours') AS day,
                COALESCE(SUM(CASE WHEN e.kind = 'bet' AND l.direction = 'debit'
                                       AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS bets,
                COALESCE(SUM(CASE WHEN e.kind = 'win' AND l.direction = 'credit'
                                       AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS wins,
                COALESCE(SUM(CASE WHEN e.kind IN ('deposit','opening_balance') AND l.direction = 'credit'
                                       AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS deposits,
                COALESCE(SUM(CASE WHEN e.kind = 'withdrawal' AND l.direction = 'debit'
                                       AND l.account_id LIKE 'user:%' THEN l.amount_cents END), 0) AS withdrawals
           FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
          WHERE date(e.created_at, '-3 hours') >= ? AND date(e.created_at, '-3 hours') <= ?
          GROUP BY day`,
      )
      .all(dates[0], today);
    const byDay = new Map(rows.map((r) => [r.day, r]));
    return dates.map((date) => {
      const r = byDay.get(date);
      const betsCents = r ? Number(r.bets) : 0;
      const winsCents = r ? Number(r.wins) : 0;
      const ggrCents = betsCents - winsCents;
      return {
        date,
        betsCents,
        winsCents,
        ggrCents,
        depositsCents: r ? Number(r.deposits) : 0,
        withdrawalsCents: r ? Number(r.withdrawals) : 0,
        marginPct: betsCents > 0 ? (ggrCents / betsCents) * 100 : 0,
      };
    });
  }

  return {
    broken,
    tx,
    // cuentas y saldos
    ensureAccounts,
    accountBalance,
    userBalances,
    rebuiltBalances,
    assertBalanced,
    postEntry,
    // movimientos
    deposit,
    withdraw,
    adjustment,
    bet,
    win,
    rollback,
    // consultas
    history,
    totals,
    betCounts,
    audit,
    verifyIntegrity,
    recentEntries,
    globalSum,
    recordAdminAction,
    adminActions,
    globalTotals,
    dailyReport,
    findBet,
  };
}
