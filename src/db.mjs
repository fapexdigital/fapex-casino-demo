// Schema y migraciones versionadas del Casino Demo.
// El motor de fichas (ledger de doble entrada) entra como migración v2: la
// versión anterior de la base (v0/v1) se migra sin borrar usuarios. El saldo
// que tenía cada usuario queda registrado como un asiento de apertura
// (kind = 'opening_balance') y `wallets` pasa a ser solo un caché del ledger.
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 3;

const BASE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    salt          TEXT NOT NULL,
    balance_cents INTEGER NOT NULL DEFAULT 100000,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );

  -- Legado (v1). Ya no se escribe: el historial vive en el ledger.
  CREATE TABLE IF NOT EXISTS transactions (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id             INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type                TEXT NOT NULL,
    amount_cents        INTEGER NOT NULL,
    balance_after_cents INTEGER NOT NULL,
    note                TEXT,
    created_at          TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
`;

// El motor de fichas. Todo el dinero son enteros en centavos.
// Convención de saldo: saldo(cuenta) = SUM(créditos) - SUM(débitos).
const WALLET_SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (
    id            TEXT PRIMARY KEY,
    type          TEXT,
    owner_user_id INTEGER NULL,
    label         TEXT
  );

  CREATE TABLE IF NOT EXISTS ledger_entries (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_group TEXT NOT NULL,
    kind        TEXT NOT NULL,
    ref         TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL,
    meta        TEXT
  );

  CREATE TABLE IF NOT EXISTS ledger_lines (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id     INTEGER NOT NULL REFERENCES ledger_entries(id),
    account_id   TEXT NOT NULL REFERENCES accounts(id),
    direction    TEXT NOT NULL CHECK (direction IN ('debit','credit')),
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0)
  );

  -- Caché del saldo. Nunca es la fuente de verdad: la fuente es ledger_lines.
  CREATE TABLE IF NOT EXISTS wallets (
    user_id     INTEGER PRIMARY KEY,
    real_cents  INTEGER NOT NULL DEFAULT 0 CHECK (real_cents >= 0),
    bonus_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0),
    updated_at  TEXT
  );

  CREATE TABLE IF NOT EXISTS bets (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id      TEXT UNIQUE NOT NULL,
    player_id           INTEGER NOT NULL,
    round_id            TEXT,
    game                TEXT,
    kind                TEXT,
    amount_cents        INTEGER,
    status              TEXT,
    balance_after_cents INTEGER,
    created_at          TEXT,
    resolved_at         TEXT
  );

  CREATE TABLE IF NOT EXISTS admin_actions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    action       TEXT,
    user_id      INTEGER,
    amount_cents INTEGER,
    reason       TEXT,
    created_at   TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_lines_entry ON ledger_lines(entry_id);
  CREATE INDEX IF NOT EXISTS idx_lines_account ON ledger_lines(account_id);
  CREATE INDEX IF NOT EXISTS idx_entries_group ON ledger_entries(entry_group);
  CREATE INDEX IF NOT EXISTS idx_bets_player ON bets(player_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_admin_actions ON admin_actions(id DESC);

  -- Append-only de verdad, no de palabra: si alguien intenta editar o borrar
  -- un asiento o una línea, SQLite aborta la operación.
  CREATE TRIGGER IF NOT EXISTS trg_entries_no_update
    BEFORE UPDATE ON ledger_entries
    BEGIN SELECT RAISE(ABORT, 'ledger_entries es append-only: no se permite UPDATE'); END;

  CREATE TRIGGER IF NOT EXISTS trg_entries_no_delete
    BEFORE DELETE ON ledger_entries
    BEGIN SELECT RAISE(ABORT, 'ledger_entries es append-only: no se permite DELETE'); END;

  CREATE TRIGGER IF NOT EXISTS trg_lines_no_update
    BEFORE UPDATE ON ledger_lines
    BEGIN SELECT RAISE(ABORT, 'ledger_lines es append-only: no se permite UPDATE'); END;

  CREATE TRIGGER IF NOT EXISTS trg_lines_no_delete
    BEFORE DELETE ON ledger_lines
    BEGIN SELECT RAISE(ABORT, 'ledger_lines es append-only: no se permite DELETE'); END;
`;

const SYSTEM_ACCOUNTS = [
  ['system:house', 'system', null, 'Casa (contraparte de todos los movimientos)'],
  ['system:bonus_pool', 'system', null, 'Pozo de bonos'],
];

// Cuentas de un usuario. Se pueden crear en cualquier momento: es idempotente.
export function ensureAccountsFor(db, userId) {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO accounts (id, type, owner_user_id, label) VALUES (?, ?, ?, ?)',
  );
  insert.run(`user:${userId}:real`, 'user_real', userId, `Saldo real del jugador ${userId}`);
  insert.run(`user:${userId}:bonus`, 'user_bonus', userId, `Bono del jugador ${userId}`);
  db.prepare('INSERT OR IGNORE INTO wallets (user_id, real_cents, bonus_cents, updated_at) VALUES (?, 0, 0, ?)')
    .run(userId, new Date().toISOString());
}

function migrateWalletSchema(db) {
  db.exec(WALLET_SCHEMA);

  const now = new Date().toISOString();
  const insertAccount = db.prepare(
    'INSERT OR IGNORE INTO accounts (id, type, owner_user_id, label) VALUES (?, ?, ?, ?)',
  );
  for (const row of SYSTEM_ACCOUNTS) insertAccount.run(...row);

  // Cada usuario existente recibe sus dos cuentas y su fila de caché.
  const users = db.prepare('SELECT id, balance_cents, created_at FROM users ORDER BY id').all();
  for (const u of users) ensureAccountsFor(db, u.id);

  // Backfill: el saldo viejo (users.balance_cents) se convierte en un asiento
  // de apertura. Sin esto, el ledger arrancaría en cero y el caché en 1000.
  const insertEntry = db.prepare(
    'INSERT INTO ledger_entries (entry_group, kind, ref, created_at, meta) VALUES (?, ?, ?, ?, ?)',
  );
  const insertLine = db.prepare(
    'INSERT INTO ledger_lines (entry_id, account_id, direction, amount_cents) VALUES (?, ?, ?, ?)',
  );
  for (const u of users) {
    const legacy = Number(u.balance_cents) || 0;
    if (!Number.isInteger(legacy) || legacy <= 0) continue;
    const ref = `opening:user:${u.id}:v2`;
    if (db.prepare('SELECT 1 AS x FROM ledger_entries WHERE ref = ?').get(ref)) continue;
    const info = insertEntry.run(
      `opening:user:${u.id}`,
      'opening_balance',
      ref,
      u.created_at || now,
      JSON.stringify({ migrated_from: 'users.balance_cents', amount_cents: legacy }),
    );
    const entryId = Number(info.lastInsertRowid);
    insertLine.run(entryId, 'system:house', 'debit', legacy);
    insertLine.run(entryId, `user:${u.id}:real`, 'credit', legacy);
    db.prepare('UPDATE wallets SET real_cents = ?, updated_at = ? WHERE user_id = ?').run(
      legacy,
      now,
      u.id,
    );
  }
}

function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((c) => c.name === column);
}

// v3: roles (player/admin), cuentas congeladas y trazabilidad de quién hizo
// cada acción de administración. Se hace con ALTER TABLE para no perder datos.
function migrateAdminSchema(db) {
  if (!hasColumn(db, 'users', 'role')) {
    db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'player'");
  }
  if (!hasColumn(db, 'users', 'frozen')) {
    db.exec('ALTER TABLE users ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0');
  }
  if (!hasColumn(db, 'admin_actions', 'admin_user_id')) {
    db.exec('ALTER TABLE admin_actions ADD COLUMN admin_user_id INTEGER');
  }
  if (!hasColumn(db, 'admin_actions', 'admin_email')) {
    db.exec('ALTER TABLE admin_actions ADD COLUMN admin_email TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_admin_actions_user ON admin_actions(user_id, id DESC)');
}

// Tablas de los juegos propios Crash y Ruleta. Son idempotentes y se aseguran
// en cada arranque (no cambian PRAGMA user_version: la versión de esquema sigue
// siendo 3 para no romper la migración ni los tests existentes).
const GAME_SCHEMA = `
  -- Crash: una ronda por apuesta. El punto de crash lo decide el servidor y
  -- queda guardado aunque el jugador nunca cobre.
  CREATE TABLE IF NOT EXISTS crash_rounds (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    round_id      TEXT NOT NULL UNIQUE,
    player_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bet_cents     INTEGER NOT NULL CHECK (bet_cents > 0),
    crash_point   REAL NOT NULL CHECK (crash_point >= 1),
    started_at    TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','cashed_out','lost')),
    cashout_mult  REAL,
    payout_cents  INTEGER NOT NULL DEFAULT 0,
    bet_tx_id     TEXT,
    win_tx_id     TEXT,
    ended_at      TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_crash_player_status ON crash_rounds(player_id, status, id DESC);
  -- Una sola ronda viva por jugador (garantía también a nivel de base).
  CREATE UNIQUE INDEX IF NOT EXISTS idx_crash_one_running ON crash_rounds(player_id) WHERE status = 'running';

  -- Ruleta europea: un registro por giro.
  CREATE TABLE IF NOT EXISTS roulette_spins (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    number      INTEGER NOT NULL CHECK (number BETWEEN 0 AND 36),
    color       TEXT NOT NULL CHECK (color IN ('green','red','black')),
    total_bet   INTEGER NOT NULL CHECK (total_bet > 0),
    total_win   INTEGER NOT NULL DEFAULT 0 CHECK (total_win >= 0),
    bets_json   TEXT,
    bet_tx_id   TEXT,
    win_tx_id   TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_roulette_player ON roulette_spins(player_id, id DESC);

  -- Aurora Reina: estado persistente de los giros gratis por jugador. Una fila
  -- por jugador mientras haya bonus activo (spins_left > 0); al terminar se borra.
  CREATE TABLE IF NOT EXISTS aurora_bonus (
    user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    spins_left      INTEGER NOT NULL DEFAULT 0 CHECK (spins_left >= 0),
    mult            INTEGER NOT NULL DEFAULT 0 CHECK (mult >= 0),
    bet_cents       INTEGER NOT NULL CHECK (bet_cents > 0),
    ante            INTEGER NOT NULL DEFAULT 0 CHECK (ante IN (0, 1)),
    total_win_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_win_cents >= 0),
    source          TEXT NOT NULL DEFAULT 'natural' CHECK (source IN ('natural', 'buy')),
    round_id        TEXT,
    bet_tx_id       TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );

  -- Historial de tiradas de Aurora Reina (informativo, como roulette_spins).
  CREATE TABLE IF NOT EXISTS aurora_spins (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode               TEXT NOT NULL CHECK (mode IN ('base', 'free')),
    bet_cents          INTEGER NOT NULL,
    charged_cents      INTEGER NOT NULL DEFAULT 0,
    win_cents          INTEGER NOT NULL DEFAULT 0,
    multiplier         INTEGER NOT NULL DEFAULT 1,
    orb_sum            INTEGER NOT NULL DEFAULT 0,
    max_scatters       INTEGER NOT NULL DEFAULT 0,
    cascades           INTEGER NOT NULL DEFAULT 0,
    free_spins_left    INTEGER,
    bonus_total_cents  INTEGER,
    bet_tx_id          TEXT,
    win_tx_id          TEXT,
    round_id           TEXT,
    created_at         TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_aurora_spins_player ON aurora_spins(player_id, id DESC);
`;

function ensureGameSchema(db) {
  db.exec(GAME_SCHEMA);
}

const MIGRATIONS = [
  { version: 1, name: 'base: usuarios, sesiones y movimientos', up: (db) => db.exec(BASE_SCHEMA) },
  { version: 2, name: 'motor de fichas (doble entrada)', up: migrateWalletSchema },
  { version: 3, name: 'roles, cuentas congeladas y admin_actions', up: migrateAdminSchema },
];

export function migrate(db) {
  const current = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw new Error(`Migración v${m.version} (${m.name}) falló: ${err.message}`);
    }
  }
  return { from: current, to: Number(db.prepare('PRAGMA user_version').get().user_version) };
}

export function openDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('PRAGMA synchronous = NORMAL');
  migrate(db);
  ensureGameSchema(db);
  return db;
}
