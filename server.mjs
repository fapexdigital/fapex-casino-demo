// Casino Demo — servidor único, sin dependencias externas.
// node server.mjs  →  http://localhost:3000
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from './src/db.mjs';
import { renderAuroraPage } from './src/aurora-page.mjs';
import { createLedger, WalletError } from './src/ledger.mjs';
import { loadWalletSecret, verifySignature, signBody, okResponse, errorResponse } from './src/wallet.mjs';
import {
  GAME_ID as OWN_GAME_ID,
  GAME_NAME as OWN_GAME_NAME,
  GAME_PROVIDER as OWN_GAME_PROVIDER,
  MIN_BET_CENTS as OWN_GAME_MIN_BET,
  MAX_BET_CENTS as OWN_GAME_MAX_BET,
  SYMBOL_IDS as OWN_GAME_SYMBOL_IDS,
  resolveRtp,
  createGame,
  spinResult,
  payoutFor,
  validateBet,
} from './src/own-game.mjs';
import {
  GAME_ID as AURORA_GAME_ID,
  GAME_NAME as AURORA_GAME_NAME,
  GAME_PROVIDER as AURORA_GAME_PROVIDER,
  GAME_RTP_ENV as AURORA_RTP_ENV,
  MIN_BET_CENTS as AURORA_MIN_BET,
  MAX_BET_CENTS as AURORA_MAX_BET,
  MAX_WIN_MULTIPLIER as AURORA_MAX_WIN_MULT,
  BUY_BONUS_MULT as AURORA_BUY_MULT,
  FREE_SPINS_AWARD as AURORA_FREE_SPINS,
  RETRIGGER_SPINS as AURORA_RETRIGGER,
  SCATTER_TRIGGER as AURORA_SCATTER_TRIGGER,
  ANTE_NUM as AURORA_ANTE_NUM,
  ANTE_DEN as AURORA_ANTE_DEN,
  ANTE_SCATTER_MULT as AURORA_ANTE_SCATTER_MULT,
  DEFAULT_RTP as AURORA_DEFAULT_RTP,
  GEM_IDS as AURORA_GEM_IDS,
  SYMBOL_META as AURORA_SYMBOL_META,
  ORB_TABLE as AURORA_ORB_TABLE,
  SCATTER_ID as AURORA_SCATTER_ID,
  resolveRtp as resolveAuroraRtp,
  createGame as createAuroraGame,
  validateBet as validateAuroraBet,
  anteBetCents as auroraAnteBetCents,
  buyBonusCostCents as auroraBuyBonusCostCents,
  playBaseSpin as auroraPlayBaseSpin,
  playFreeSpin as auroraPlayFreeSpin,
  orbValueOf as auroraOrbValue,
} from './src/aurora-reina.mjs';
import {
  GAME_ID as CRASH_GAME_ID,
  GAME_NAME as CRASH_GAME_NAME,
  MIN_BET_CENTS as CRASH_MIN_BET,
  MAX_BET_CENTS as CRASH_MAX_BET,
  HOUSE_EDGE as CRASH_HOUSE_EDGE,
  GROWTH_K as CRASH_GROWTH_K,
  validateBet as validateCrashBet,
  generateSeed,
  seedHash,
  crashPointFromSeed,
} from './src/crash.mjs';
import {
  GAME_ID as RULETA_GAME_ID,
  GAME_NAME as RULETA_GAME_NAME,
  RTP as RULETA_RTP,
  MIN_CHIP_CENTS as RULETA_MIN_CHIP,
  MAX_CHIP_CENTS as RULETA_MAX_CHIP,
  MAX_BETS as RULETA_MAX_BETS,
  MAX_TOTAL_CENTS as RULETA_MAX_TOTAL,
  BET_TYPES as RULETA_BET_TYPES,
  CALL_BET_TYPES as RULETA_CALL_TYPES,
  CALL_BET_DEFS as RULETA_CALL_DEFS,
  NUMBER_BET_COMBOS as RULETA_NUMBER_BET_COMBOS,
  WHEEL_ORDER as RULETA_WHEEL_ORDER,
  RED_NUMBERS as RULETA_RED_NUMBERS,
  colorOf as rouletteColorOf,
  validateBets as validateRouletteBets,
  evaluateBets as evaluateRouletteBets,
  drawNumber as drawRouletteNumber,
} from './src/ruleta.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.CASINO_DB ? path.resolve(process.env.CASINO_DB) : path.join(__dirname, 'casino.db');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const COVERS_DIR = path.join(PUBLIC_DIR, 'covers');
const SECRET_PATH = path.join(__dirname, 'session.secret');
const WALLET_SECRET_PATH = path.join(__dirname, 'wallet.secret');

const COOKIE_NAME = 'demo_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
const START_BALANCE = 100000; // centavos = USD 1.000,00 ficticios

// Marca de trabajo: cambiando esta constante se actualiza el header, el logo,
// el título de las páginas, el login y el pie. El logo SVG usa short/short2.
const BRAND = {
  name: 'Fapex Digital',
  short: 'FAPEX',
  short2: 'DIGITAL',
  tagline: 'Casino Demo',
  badge: 'DEMO',
};

// Catálogo de juegos. Vive en data/games.json y se lee una vez al arrancar.
// Cada entrada: {symbol, name, provider, category, cover, rtp}
const CATALOG_PATH = path.join(DATA_DIR, 'games.json');

function loadCatalog() {
  let raw;
  try {
    raw = fs.readFileSync(CATALOG_PATH, 'utf8');
  } catch {
    console.warn(`  Aviso: no se pudo leer ${CATALOG_PATH}`);
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(`  Aviso: ${CATALOG_PATH} no es JSON válido (${err.message})`);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (g) =>
      g &&
      typeof g.symbol === 'string' &&
      /^[a-z0-9]+$/.test(g.symbol) &&
      typeof g.name === 'string' &&
      typeof g.cover === 'string' &&
      g.cover.startsWith('/covers/'),
  );
}

const GAMES = loadCatalog();
const GAME_BY_SYMBOL = new Map(GAMES.map((g) => [g.symbol, g]));
const HERO_GAME = GAMES[0] || null;
const POPULAR_GAMES = GAMES.slice(0, 8);
const CATEGORIES = [...new Set(GAMES.map((g) => g.category).filter(Boolean))];
const PROVIDERS = [...new Set(GAMES.map((g) => g.provider).filter(Boolean))];

// El juego corre en un iframe, en el modo demo público de Pragmatic Play.
const DEMO_BASE = 'https://demogamesfree.pragmaticplay.net/gs2c/openGame.do';

function demoUrl(symbol) {
  const website = encodeURIComponent('https://localhost:3000');
  return `${DEMO_BASE}?gameSymbol=${encodeURIComponent(symbol)}&websiteUrl=${website}&jurisdiction=99&lang=ES`;
}

/* ------------------------------------------------------------------ */
/* Persistencia                                                       */
/* ------------------------------------------------------------------ */

// openDatabase() abre SQLite y corre las migraciones versionadas:
//   v1 → usuarios, sesiones y el historial viejo (transactions)
//   v2 → motor de fichas (accounts, ledger_*, wallets, bets, admin_actions)
// En la v2, el saldo que cada usuario tenía en users.balance_cents queda
// registrado como asiento de apertura: no se pierde nada.
const db = openDatabase(DB_PATH);
const ledger = createLedger(db);
const WALLET_SECRET = loadWalletSecret(WALLET_SECRET_PATH);

// Juego propio "Frutas 3x3". El RTP sale de OWN_GAME_RTP (default 0.95) y el
// peso de la campana se calibra para que el RTP teórico dé ese objetivo.
const OWN_GAME_RTP_CFG = resolveRtp(process.env.OWN_GAME_RTP);
if (OWN_GAME_RTP_CFG.warning) console.warn(`  Aviso: ${OWN_GAME_RTP_CFG.warning}`);
const OWN_GAME = createGame(OWN_GAME_RTP_CFG.rtp);

// Hooks SOLO para los tests de integración (falla de win a mitad de giro y
// resultado forzado). Sin OWN_GAME_TEST_HOOKS=1 no hacen absolutamente nada.
const OWN_GAME_TEST_HOOKS = process.env.OWN_GAME_TEST_HOOKS === '1';
const OWN_GAME_TEST_FAIL_WIN = OWN_GAME_TEST_HOOKS && process.env.OWN_GAME_TEST_FAIL_WIN === '1';
const OWN_GAME_TEST_FORCE_REELS = (() => {
  if (!OWN_GAME_TEST_HOOKS) return null;
  const raw = String(process.env.OWN_GAME_TEST_FORCE_REELS || '').trim();
  if (!raw) return null;
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length !== 3 || !parts.every((p) => OWN_GAME_SYMBOL_IDS.includes(p))) {
    console.warn('  Aviso: OWN_GAME_TEST_FORCE_REELS inválido; se ignora.');
    return null;
  }
  return parts;
})();

// Juego propio "Aurora Reina" (slot 6×5 con cascada). El RTP sale de
// AURORA_RTP (default 0.965); la tabla de pagos y el peso del scatter vienen
// calibrados por Monte Carlo en src/aurora-reina.mjs.
const AURORA_RTP_CFG = resolveAuroraRtp(process.env.AURORA_RTP);
if (AURORA_RTP_CFG.warning) console.warn(`  Aviso: ${AURORA_RTP_CFG.warning}`);
const AURORA = createAuroraGame(AURORA_RTP_CFG.rtp);

// Hooks SOLO para tests de integración / verificación visual de Aurora Reina.
// Sin AURORA_TEST_HOOKS=1 no hacen absolutamente nada.
const AURORA_TEST_HOOKS = process.env.AURORA_TEST_HOOKS === '1';
const AURORA_TEST_FAIL_WIN = AURORA_TEST_HOOKS && process.env.AURORA_TEST_FAIL_WIN === '1';

// Grilla forzada: 30 tokens separados por coma en orden de lectura (fila 0
// arriba, de izquierda a derecha). Tokens: id de gema, "guardiana" u
// "orbe:<valor>" (ej. orbe:25).
function parseAuroraForcedGrid(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const parts = text.split(',').map((s) => s.trim());
  if (parts.length !== AURORA.cells) {
    console.warn(`  Aviso: grilla forzada de Aurora inválida (${parts.length} celdas, se esperaban ${AURORA.cells}); se ignora.`);
    return null;
  }
  const orbValues = new Set(AURORA_ORB_TABLE.map((o) => o.value));
  for (const p of parts) {
    if (p === AURORA_SCATTER_ID || AURORA_GEM_IDS.includes(p)) continue;
    if (p.startsWith('orbe:') && orbValues.has(Number(p.slice(5))) && /^\d+$/.test(p.slice(5))) continue;
    console.warn(`  Aviso: token inválido en grilla forzada de Aurora: ${JSON.stringify(p)}; se ignora.`);
    return null;
  }
  return parts;
}
const AURORA_TEST_FORCE_GRID = AURORA_TEST_HOOKS ? parseAuroraForcedGrid(process.env.AURORA_TEST_FORCE_GRID) : null;
const AURORA_TEST_FORCE_FREE_GRID = AURORA_TEST_HOOKS ? parseAuroraForcedGrid(process.env.AURORA_TEST_FORCE_FREE_GRID) : null;

// Hooks SOLO para los tests de integración de Crash y Ruleta (mismo patrón que
// OWN_GAME_TEST_HOOKS). Sin las variables en 1 no hacen absolutamente nada.
const CRASH_TEST_HOOKS = process.env.CRASH_TEST_HOOKS === '1';
const CRASH_TEST_FAIL_WIN = CRASH_TEST_HOOKS && process.env.CRASH_TEST_FAIL_WIN === '1';
const CRASH_TEST_FORCE_CRASH = (() => {
  if (!CRASH_TEST_HOOKS) return null;
  const raw = String(process.env.CRASH_TEST_FORCE_CRASH ?? '').trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    console.warn('  Aviso: CRASH_TEST_FORCE_CRASH inválido; se ignora.');
    return null;
  }
  return Math.round(n * 100) / 100;
})();
const RULETA_TEST_HOOKS = process.env.RULETA_TEST_HOOKS === '1';
const RULETA_TEST_FAIL_WIN = RULETA_TEST_HOOKS && process.env.RULETA_TEST_FAIL_WIN === '1';
const RULETA_TEST_FORCE_NUMBER = (() => {
  if (!RULETA_TEST_HOOKS) return null;
  const raw = String(process.env.RULETA_TEST_FORCE_NUMBER ?? '').trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw) || Number(raw) < 0 || Number(raw) > 36) {
    console.warn('  Aviso: RULETA_TEST_FORCE_NUMBER inválido; se ignora.');
    return null;
  }
  return Number(raw);
})();

// Puerto real donde escucha este server (se completa en listen()). La URL base
// del wallet API para el juego propio sale de acá: no se hardcodea el puerto.
let listeningPort = PORT;
const walletBaseUrl = () =>
  (process.env.OWN_GAME_WALLET_BASE_URL || `http://127.0.0.1:${listeningPort}`).replace(/\/+$/, '');

// Secreto HMAC para firmar la cookie. Si no existe, se genera una vez y queda
// en disco para que las sesiones sobrevivan a un reinicio del server.
function loadSecret() {
  try {
    const raw = fs.readFileSync(SECRET_PATH, 'utf8').trim();
    if (raw.length >= 64) return Buffer.from(raw, 'hex');
  } catch {
    /* no existe todavía */
  }
  const secret = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_PATH, secret.toString('hex'), { mode: 0o600 });
  return secret;
}
const SECRET = loadSecret();

/* ------------------------------------------------------------------ */
/* Helpers de seguridad                                               */
/* ------------------------------------------------------------------ */

const nowIso = () => new Date().toISOString();

// scrypt con salt aleatorio de 16 bytes → hash de 64 bytes en hex.
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHex) {
  try {
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function signToken(token) {
  return crypto.createHmac('sha256', SECRET).update(token).digest('hex');
}

function issueSession(userId) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso());
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    userId,
    expiresAt,
  );
  const value = `${token}.${signToken(token)}`;
  return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
}

const clearCookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

// Valida firma HMAC (contra cookies inventadas) y después la fila en DB (contra
// sesiones expiradas o revocadas por logout).
function getSessionUser(req) {
  const raw = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
  if (!raw) return null;

  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const token = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = signToken(token);

  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;

  const row = db.prepare('SELECT id, user_id, expires_at FROM sessions WHERE id = ?').get(token);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(token);
    return null;
  }

  return (
    db
      .prepare(
        `SELECT u.id, u.email, u.created_at, u.role, u.frozen,
                COALESCE(w.real_cents, 0)  AS real_cents,
                COALESCE(w.bonus_cents, 0) AS bonus_cents,
                COALESCE(w.real_cents, 0) + COALESCE(w.bonus_cents, 0) AS balance_cents
           FROM users u LEFT JOIN wallets w ON w.user_id = u.id
          WHERE u.id = ?`,
      )
      .get(row.user_id) || null
  );
}

/* ------------------------------------------------------------------ */
/* Helpers de HTTP / HTML                                             */
/* ------------------------------------------------------------------ */

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const moneyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
});
const money = (cents) => moneyFmt.format(cents / 100);
const pctFmt = new Intl.NumberFormat('es-AR', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const dateFmt = new Intl.DateTimeFormat('es-AR', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'America/Argentina/Buenos_Aires',
});
const fmtDate = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : dateFmt.format(d);
};

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...headers,
  });
  res.end(buf);
}

function html(res, status, body, headers = {}) {
  send(res, status, body, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
}

function redirect(res, location, headers = {}) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...headers });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('payload demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readForm(req) {
  const raw = await readBody(req);
  return new URLSearchParams(raw.toString('utf8'));
}

// Body crudo: la firma HMAC se calcula sobre estos bytes exactos.
async function readJsonBody(req) {
  const raw = await readBody(req);
  return { raw, text: raw.toString('utf8') };
}

function json(res, status, payload) {
  return send(res, status, JSON.stringify(payload), {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/* ------------------------------------------------------------------ */
/* Vistas                                                             */
/* ------------------------------------------------------------------ */

const esc = escapeHtml;

/* ---------- Iconos SVG inline (propios, sin CDN) ---------- */
const ICON_PATHS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h5v-6h4v6h5V9.5"/>',
  game: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 9v6M12 9v6M16 9v6"/>',
  wallet:
    '<path d="M19 7V5.5A1.5 1.5 0 0 0 17.5 4h-12A2.5 2.5 0 0 0 3 6.5v11A2.5 2.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5v-9A1.5 1.5 0 0 0 18.5 8H5.5"/><path d="M16.5 13.2h.01"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8 7.5 9.5 4.3-1.5 7.5-4.9 7.5-9.5V6L12 3Z"/><path d="m8.8 12 2.2 2.2 4.2-4.4"/>',
  admin:
    '<rect x="3" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 20c1.2-3.6 4.2-5.5 8-5.5s6.8 1.9 8 5.5"/>',
  users:
    '<circle cx="9" cy="8" r="3.4"/><path d="M2.5 20c.9-3.2 3.4-5 6.5-5s5.6 1.8 6.5 5"/><path d="M16 5.2a3.4 3.4 0 0 1 0 6.6"/><path d="M18 15.3c1.9.6 3.1 2.2 3.5 4.7"/>',
  logout: '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4"/><path d="m15 16 4-4-4-4"/><path d="M19 12H9"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  trophy:
    '<path d="M7 4h10v5a5 5 0 0 1-10 0V4Z"/><path d="M7 5H4v2a3 3 0 0 0 3 3M17 5h3v2a3 3 0 0 1-3 3"/><path d="M12 14v4"/><path d="M8 21h8"/><path d="M9 18h6v3H9z"/>',
  lock: '<rect x="4" y="10" width="16" height="10" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><path d="M12 14v2.5"/>',
  play: '<path d="M8 5.5v13l11-6.5-11-6.5Z" fill="currentColor" stroke="none"/>',
  'arrow-left': '<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>',
  'arrow-right': '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  'chevron-left': '<path d="m15 6-6 6 6 6"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  alert: '<path d="M12 4 2.8 19.5h18.4L12 4Z"/><path d="M12 10v4.5"/><path d="M12 17.2h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  gift:
    '<rect x="3" y="8" width="18" height="5" rx="1.2"/><path d="M5 13v7h14v-7M12 8v12"/><path d="M12 8c-1.2-3.5-5.5-4-5.5-1.3C6.5 8.3 9 8 12 8Zm0 0c1.2-3.5 5.5-4 5.5-1.3C17.5 8.3 15 8 12 8Z"/>',
  chart: '<path d="M4 4v16h16"/><path d="M8 16v-5M12.5 16V8M17 16v-3"/>',
  download: '<path d="M12 4v11"/><path d="m7.5 11 4.5 4.5 4.5-4.5"/><path d="M5 20h14"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.5-4.5L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.5 4.5L20 16"/><path d="M20 20v-4h-4"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>',
  fullscreen: '<path d="M8 3H3v5"/><path d="M16 3h5v5"/><path d="M8 21H3v-5"/><path d="M16 21h5v-5"/>',
  freeze: '<path d="M12 2v20M4 6l16 12M20 6 4 18"/><path d="m9 4 3 3 3-3M9 20l3-3 3 3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  sparkle: '<path d="M12 3l2 5.5L19.5 10 14 12l-2 5.5L10 12 4.5 10 10 8.5 12 3Z" fill="currentColor" stroke="none"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  percent: '<path d="M19 5 5 19"/><circle cx="7.5" cy="7.5" r="2.5"/><circle cx="16.5" cy="16.5" r="2.5"/>',
  crash: '<path d="M3 17l6-6 4 4 7-8"/><path d="M14 7h6v6"/>',
  roulette:
    '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.2"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M18 6l-2 2M8 16l-2 2"/>',
};

function icon(name, cls = '') {
  const paths = ICON_PATHS[name] || '';
  return `<svg class="icon${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
}

/* ---------- Marca: logo, header y layout base ---------- */
const LOGO_MARK = `<svg class="logo-mark" viewBox="0 0 40 40" width="36" height="36" aria-hidden="true" focusable="false">
        <rect x="1" y="1" width="38" height="38" rx="11" fill="#111827" stroke="#F5C451" stroke-width="1.6"/>
        <path d="M12 31V9h16v4.6H17.4v3.9H26v4.5h-8.6V31H12Z" fill="#F5C451"/>
        <circle cx="30" cy="30" r="3.4" fill="#22C55E"/>
      </svg>`;

function brandLogo({ href = '/', size = 'md' } = {}) {
  // Logo de marca: wordmark recortado de fapex-logo.jpg (fapex-logo-crop.png, con alfa).
  // Si la imagen no carga, onerror muestra el fallback con el wordmark SVG de siempre.
  return `<a class="brand brand-${size}" href="${href}" aria-label="${esc(BRAND.name)} — ${esc(BRAND.tagline)}">
      <img class="brand-logo" src="/public/own-covers/fapex-logo-crop.png" alt="${esc(BRAND.name)}" width="1065" height="350" decoding="async"
           onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />
      <span class="brand-fallback" hidden>${LOGO_MARK}
      <span class="brand-text">
        <span class="brand-word">${esc(BRAND.short)}<span class="brand-word-2">${esc(BRAND.short2)}</span></span>
        <span class="brand-tag">${esc(BRAND.tagline)}</span>
      </span></span>
    </a>`;
}

const NAV_ITEMS = [
  { key: 'lobby', href: '/', label: 'Lobby', icon: 'home' },
  { key: 'game', href: '/juego', label: 'Frutas 3x3', icon: 'game' },
  { key: 'crash', href: '/crash', label: 'Crash', icon: 'crash' },
  { key: 'ruleta', href: '/ruleta', label: 'Ruleta', icon: 'roulette' },
  { key: 'wallet', href: '/wallet', label: 'Billetera', icon: 'wallet' },
  { key: 'admin', href: '/admin', label: 'Admin', icon: 'admin', admin: true },
  { key: 'audit', href: '/audit', label: 'Auditoría', icon: 'shield', admin: true },
];

function navLinks(user, active, cls) {
  return NAV_ITEMS.filter((it) => !it.admin || user.role === 'admin')
    .map((it) => {
      const isActive =
        active === it.key || (it.key === 'admin' && (active === 'reports' || active === 'user'));
      return `<a class="${cls}${isActive ? ' is-active' : ''}" href="${it.href}"${
        isActive ? ' aria-current="page"' : ''
      }>${icon(it.icon)}<span>${it.label}</span></a>`;
    })
    .join('');
}

function avatarOf(user) {
  const ch = String(user.email || '?').trim().charAt(0).toUpperCase() || '?';
  return `<span class="avatar" aria-hidden="true">${esc(ch)}</span>`;
}

function topbar(user, active = '') {
  return `
  <header class="topbar">
    <div class="topbar-inner">
      ${brandLogo()}
      <nav class="topnav" aria-label="Navegación principal">
        ${navLinks(user, active, 'topnav-link')}
      </nav>
      <div class="topright">
        <div class="balance-pill" title="Saldo ficticio">
          ${icon('wallet', 'balance-ico')}
          <span class="balance-label">Saldo</span>
          <strong data-balance-cents="${user.balance_cents}">${money(user.balance_cents)}</strong>
        </div>
        <span class="user-chip" title="${esc(user.email)}">
          ${avatarOf(user)}
          <span class="user-email">${esc(user.email)}</span>
        </span>
        <form method="post" action="/logout" class="inline-form logout-form">
          <button class="btn btn-ghost btn-sm" type="submit">${icon('logout')}<span>Salir</span></button>
        </form>
      </div>
      <button class="nav-toggle" type="button" aria-expanded="false" aria-controls="mobile-menu" aria-label="Abrir menú">
        ${icon('menu')}
      </button>
    </div>
    <div class="mobile-menu" id="mobile-menu" hidden>
      <nav class="mobile-nav" aria-label="Navegación móvil">
        ${navLinks(user, active, 'mobile-link')}
      </nav>
      <div class="mobile-foot">
        <span class="user-chip" title="${esc(user.email)}">
          ${avatarOf(user)}
          <span class="user-email">${esc(user.email)}</span>
        </span>
        <form method="post" action="/logout" class="inline-form">
          <button class="btn btn-ghost btn-sm" type="submit">${icon('logout')}<span>Salir</span></button>
        </form>
      </div>
    </div>
  </header>`;
}

function adminNav(active = '') {
  const items = [
    { key: 'dash', href: '/admin', label: 'Dashboard', icon: 'admin' },
    { key: 'players', href: '/admin#jugadores', label: 'Jugadores', icon: 'users' },
    { key: 'reports', href: '/admin/reports', label: 'Reportes', icon: 'chart' },
    { key: 'audit', href: '/audit', label: 'Auditoría', icon: 'shield' },
  ];
  return `
  <nav class="admin-nav" aria-label="Backoffice">
    <span class="admin-nav-title">${icon('lock')} Backoffice</span>
    <div class="admin-tabs">
      ${items
        .map(
          (it) =>
            `<a class="admin-tab${active === it.key ? ' is-active' : ''}" href="${it.href}"${
              active === it.key ? ' aria-current="page"' : ''
            }>${icon(it.icon)}<span>${it.label}</span></a>`,
        )
        .join('')}
    </div>
  </nav>`;
}

function layout({ title, user, body, bare = false, active = '', bodyClass = '' }) {
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <meta name="theme-color" content="#0A0E17" />
  <title>${esc(title)} · ${esc(BRAND.name)} — ${esc(BRAND.tagline)}</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="/public/styles.css?v=7" />
  <script>
    /* Alto/ancho visible real (visualViewport) para layout móvil en Safari iOS:
       las barras dinámicas hacen que 100dvh no coincida con lo que se ve. */
    (function () {
      var de = document.documentElement;
      function syncVvh() {
        var vv = window.visualViewport;
        var h = vv && vv.height ? vv.height : window.innerHeight;
        var w = vv && vv.width ? vv.width : window.innerWidth;
        de.style.setProperty('--vvh', Math.round(h) + 'px');
        de.style.setProperty('--vvw', Math.round(w) + 'px');
        de.style.setProperty('--vvtop', Math.round((vv && vv.offsetTop) || 0) + 'px');
      }
      syncVvh();
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', syncVvh);
        window.visualViewport.addEventListener('scroll', syncVvh);
      }
      window.addEventListener('resize', syncVvh);
      window.addEventListener('orientationchange', function () {
        syncVvh();
        setTimeout(syncVvh, 120);
        setTimeout(syncVvh, 350);
      });
    })();
  </script>
</head>
<body${bare || bodyClass ? ` class="${[bare ? 'is-bare' : '', bodyClass].filter(Boolean).join(' ')}"` : ''}>
  <a class="skip-link" href="#main">Saltar al contenido</a>
  ${bare ? '' : topbar(user, active)}
  <main class="wrap${bare ? ' wrap-bare' : ''}" id="main">${body}</main>
  <footer class="foot">
    <div class="foot-brand">${LOGO_MARK}<span>${esc(BRAND.name)} · ${esc(BRAND.tagline)}</span></div>
    <span class="foot-legal">Demo educativa · dinero ficticio · no hay apuestas reales</span>
    <span class="badge18">+18</span>
  </footer>
  <script src="/public/app.js" defer></script>
</body>
</html>`;
}

function authShell(title, subtitle, inner, opts = {}) {
  const bullets = [
    {
      icon: 'game',
      title: '71 juegos en modo demo',
      text: 'Slots, Megaways, Hold & Spin y clásicos con portadas locales.',
    },
    {
      icon: 'sparkle',
      title: 'Frutas 3x3, Crash y Ruleta',
      text: 'Juegos propios: cada giro y apuesta se debita y se paga contra tu billetera demo.',
    },
    {
      icon: 'shield',
      title: 'Backoffice y auditoría',
      text: 'Ledger de doble entrada, roles y reportes listos para mostrar.',
    },
  ];
  return layout({
    title,
    bare: true,
    body: `
    <section class="auth-split">
      <aside class="auth-brand" aria-label="Presentación">
        <div class="auth-brand-top">
          ${brandLogo({ size: 'lg' })}
          <span class="brand-badge">${esc(BRAND.badge)}</span>
        </div>
        <div class="auth-brand-copy">
          <p class="eyebrow">${esc(BRAND.tagline)}</p>
          <h2>Una plataforma de casino lista para mostrar.</h2>
          <p class="muted">Interfaz oscura premium, juego propio con saldo real de demo y un backoffice serio para operar.</p>
        </div>
        <ul class="auth-bullets">
          ${bullets
            .map(
              (b) =>
                `<li>${icon(b.icon)}<div><strong>${b.title}</strong><span>${b.text}</span></div></li>`,
            )
            .join('')}
        </ul>
        <p class="auth-brand-foot">Saldo ficticio · +18 · Sin dinero real</p>
      </aside>
      <div class="auth-panel">
        <div class="auth-card">
          <p class="eyebrow">${esc(opts.eyebrow || 'Acceso')}</p>
          <h1>${esc(title)}</h1>
          <p class="muted auth-sub">${esc(subtitle)}</p>
          ${inner}
        </div>
        <p class="auth-legal">Saldo ficticio de demostración. Sin depósitos, sin retiros, sin dinero real. <span class="badge18">+18</span></p>
      </div>
    </section>`,
  });
}

/* ------------------------------------------------------------------ */
/* Lobby: hero del juego propio + populares + catálogo con filtros    */
/* ------------------------------------------------------------------ */

const normName = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

function coverFallback(game) {
  return `/covers/fallback/${game.symbol}.svg`;
}

// onerror de la portada: cae al SVG de respaldo generado para cada juego.
const coverImg = (game, { lazy = true, cls = '' } = {}) => `<img
        class="cover-img ${cls}"
        src="${escapeHtml(game.cover)}"
        alt="Portada de ${escapeHtml(game.name)}"
        ${lazy ? 'loading="lazy"' : 'loading="eager"'}
        decoding="async"
        onload="this.classList.add('is-loaded')"
        onerror="this.onerror=null;this.src='${escapeHtml(coverFallback(game))}'" />`;

function tileCard(game, { rank = 0 } = {}) {
  return `
      <a class="tile${rank ? ' tile-rail' : ''}" href="/casino?game=${encodeURIComponent(game.symbol)}"
         data-name="${escapeHtml(normName(game.name))}"
         data-provider="${escapeHtml(game.provider)}"
         data-category="${escapeHtml(game.category)}"
         aria-label="${escapeHtml(game.name)} — ${escapeHtml(game.provider)} (demo)">
        <div class="tile-art">
          ${coverImg(game)}
          ${rank ? `<span class="tile-rank" aria-hidden="true">#${rank}</span>` : ''}
          <span class="tile-play" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>
          </span>
        </div>
        <div class="tile-meta">
          <h3>${escapeHtml(game.name)}</h3>
          <div class="tile-tags">
            <span class="tile-provider">${escapeHtml(game.provider)}</span>
            <span class="tile-cat">${escapeHtml(game.category)}</span>
          </div>
        </div>
      </a>`;
}

const symbolImg = (id, size = 64, cls = 'sym') => `<img class="${cls}" src="/public/symbols/${encodeURIComponent(id)}.svg" alt="" width="${size}" height="${size}" draggable="false" />`;

// Hero destacado del juego propio: es el único que mueve la billetera real.
function ownGameHero(user) {
  const rtpText = `${(OWN_GAME.rtp * 100).toFixed(2)} %`;
  const heroReels = ['cereza', 'campana', 'cereza'];
  return `
  <section class="own-hero" aria-labelledby="own-hero-title">
    <div class="own-hero-copy">
      <div class="own-hero-top">
        <span class="badge badge-gold">${icon('sparkle')} Juego propio</span>
        <span class="badge badge-green">${icon('wallet')} Juega con tu saldo</span>
      </div>
      <p class="eyebrow">Hecho en casa · slot de 3 carretes</p>
      <h2 id="own-hero-title">${escapeHtml(OWN_GAME_NAME)}</h2>
      <p class="hero-lead">Tres carretes, una línea de pago y premios de hasta 20×. Cada giro se cobra y se paga contra tu billetera demo a través del wallet API firmado.</p>
      <div class="hero-meta">
        <span class="badge badge-provider">${icon('game')} ${escapeHtml(OWN_GAME_PROVIDER)}</span>
        <span class="chip">3 carretes · 1 línea</span>
        <span class="chip">RTP ${rtpText}</span>
      </div>
      <div class="hero-actions">
        <a class="btn btn-primary btn-lg" href="/juego">${icon('play')} Jugar ahora</a>
        <a class="btn btn-ghost btn-lg" href="/wallet">${icon('wallet')} Ver mi billetera</a>
      </div>
      <p class="own-hero-balance">${icon('wallet')}<span>Tu saldo disponible</span><strong class="num">${money(user.balance_cents)}</strong></p>
    </div>
    <div class="own-hero-art" aria-hidden="true">
      <span class="own-hero-tag">Juego propio</span>
      <div class="own-hero-slot">
        <div class="own-hero-slot-top"><i></i><span>FRUTAS 3×3</span><i></i></div>
        <div class="own-hero-reels">
          ${heroReels.map((id) => `<span class="own-hero-reel">${symbolImg(id, 76)}</span>`).join('')}
        </div>
        <div class="own-hero-payline"></div>
        <div class="own-hero-slot-bottom">${'<span></span>'.repeat(3)}<em>LÍNEA DE PAGO</em>${'<span></span>'.repeat(3)}</div>
      </div>
    </div>
  </section>`;
}

function heroBanner(game) {
  if (!game) {
    return `<div class="notice">${icon('info')}<span>No hay juegos en el catálogo (<code>data/games.json</code>).</span></div>`;
  }
  return `
  <section class="feature-strip">
    <div class="feature-art">
      ${coverImg(game, { lazy: false })}
      <span class="hero-banner-tag">Destacado</span>
    </div>
    <div class="feature-copy">
      <p class="eyebrow">Juego destacado</p>
      <h2>${escapeHtml(game.name)}</h2>
      <p class="hero-meta">
        <span class="badge badge-provider">${escapeHtml(game.provider)}</span>
        <span class="chip">${escapeHtml(game.category)}</span>
      </p>
      <p class="muted">Abrilo en modo demo, directo desde el proveedor, sin instalar nada.</p>
      <div class="hero-actions">
        <a class="btn btn-ghost" href="/casino?game=${encodeURIComponent(game.symbol)}">${icon('play')} Jugar ahora</a>
      </div>
    </div>
  </section>`;
}

function filtersBar() {
  const providerChips = PROVIDERS.map(
    (p) =>
      `<button type="button" class="chip-btn" data-filter="provider" data-value="${escapeHtml(p)}">${escapeHtml(p)}</button>`,
  ).join('');
  const categoryChips = CATEGORIES.map(
    (c) =>
      `<button type="button" class="chip-btn" data-filter="category" data-value="${escapeHtml(c)}">${escapeHtml(c)}</button>`,
  ).join('');
  return `
    <div class="filters">
      <div class="filter-group">
        <span class="filter-label">Proveedor</span>
        <div class="filter-chips">
          <button type="button" class="chip-btn is-active" data-filter="provider" data-value="">Todos</button>
          ${providerChips}
        </div>
      </div>
      <div class="filter-group">
        <span class="filter-label">Categoría</span>
        <div class="filter-chips">
          <button type="button" class="chip-btn is-active" data-filter="category" data-value="">Todas</button>
          ${categoryChips}
        </div>
      </div>
    </div>`;
}

// Accesos a los tres juegos propios (los únicos que mueven la billetera real).
function ownGamesShowcase() {
  const frutasRtp = `${(OWN_GAME.rtp * 100).toFixed(2)} %`;
  const ruletaRtp = `${(RULETA_RTP * 100).toFixed(2).replace('.', ',')} %`;
  const crashRtp = `${((1 - CRASH_HOUSE_EDGE) * 100).toFixed(0)} %`;
  return `
  <div class="section-head" id="juegos-propios">
    <div>
      <p class="eyebrow">Hechos en casa</p>
      <h2>Juegos propios <span class="count">4</span></h2>
    </div>
    <span class="muted small">Saldo ficticio de la demo · wallet API firmado · resultados del servidor</span>
  </div>
  <div class="own-cards">
    <a class="own-card" href="/juego" aria-label="Jugar Frutas 3x3 con saldo ficticio de la demo">
      <span class="own-card-art own-card-art-cover own-card-cover-frutas" aria-hidden="true">
        <img class="own-card-art-bg own-card-art-bg-frutas" src="/public/own-covers/frutas-preview.webp" alt="" width="1376" height="768" loading="lazy" decoding="async" />
        <span class="own-card-art-shade own-card-art-shade-frutas" aria-hidden="true"></span>
        <img class="own-card-art-title own-card-art-title-frutas" src="/public/own-covers/frutas-title.webp" alt="" width="1376" height="768" loading="lazy" decoding="async" />
        <span class="own-card-art-tag">×20</span>
      </span>
      <span class="own-card-top">
        <span class="badge badge-gold">${icon('sparkle')} Juego propio</span>
        <span class="badge badge-green">${icon('wallet')} Saldo real</span>
      </span>
      <h3>Frutas 3x3</h3>
      <p class="muted small">Slot de 3 carretes y 1 línea: tres iguales pagan hasta 20× y dos iguales devuelven la apuesta.</p>
      <span class="own-card-meta">
        <span class="chip">RTP ${frutasRtp}</span>
        <span class="chip">3 carretes</span>
      </span>
      <span class="own-card-cta">Jugar ahora ${icon('arrow-right')}</span>
    </a>

    <a class="own-card" href="/crash" aria-label="Jugar Crash con saldo ficticio de la demo">
      <span class="own-card-art own-card-art-crash own-card-art-cover" aria-hidden="true">
        <img class="own-card-art-bg" src="/public/own-covers/crash-preview.webp" alt="" loading="lazy" decoding="async" />
        <img class="own-card-art-title" src="/public/own-covers/crash-title.webp" alt="" loading="lazy" decoding="async" />
        <span class="own-card-art-tag">2.00×</span>
      </span>
      <span class="own-card-top">
        <span class="badge badge-gold">${icon('sparkle')} Juego propio</span>
        <span class="badge badge-green">${icon('wallet')} Saldo real</span>
      </span>
      <h3>Crash</h3>
      <p class="muted small">El multiplicador sube desde 1,00× y explota en un punto que decide el servidor. Cobrá antes del crash.</p>
      <span class="own-card-meta">
        <span class="chip">RTP ≈ ${crashRtp}</span>
        <span class="chip">${money(CRASH_MIN_BET)} a ${money(CRASH_MAX_BET)}</span>
      </span>
      <span class="own-card-cta">Jugar ahora ${icon('arrow-right')}</span>
    </a>

    <a class="own-card" href="/ruleta" aria-label="Jugar Ruleta europea con saldo ficticio de la demo">
      <span class="own-card-art own-card-art-cover own-card-cover-ruleta" aria-hidden="true">
        <img class="own-card-art-bg own-card-art-bg-ruleta" src="/public/own-covers/ruleta-preview.webp" alt="" width="1376" height="768" loading="lazy" decoding="async" />
        <span class="own-card-art-shade" aria-hidden="true"></span>
        <img class="own-card-art-title own-card-art-title-ruleta" src="/public/own-covers/ruleta-title.webp" alt="" width="1376" height="768" loading="lazy" decoding="async" />
        <span class="own-card-art-tag">35:1</span>
      </span>
      <span class="own-card-top">
        <span class="badge badge-gold">${icon('sparkle')} Juego propio</span>
        <span class="badge badge-green">${icon('wallet')} Saldo real</span>
      </span>
      <h3>Ruleta europea</h3>
      <p class="muted small">37 números, un solo cero. Pleno 35:1, docenas y columnas 2:1, chances simples 1:1.</p>
      <span class="own-card-meta">
        <span class="chip">RTP ${ruletaRtp} %</span>
        <span class="chip">37 números</span>
      </span>
      <span class="own-card-cta">Jugar ahora ${icon('arrow-right')}</span>
    </a>

    <a class="own-card" href="/aurora" aria-label="Jugar Aurora Reina con saldo ficticio de la demo">
      <span class="own-card-art own-card-art-cover own-card-cover-aurora" aria-hidden="true">
        <img class="own-card-art-bg own-card-art-bg-aurora" src="/public/own-covers/aurora-preview.png" alt="" width="1366" height="650" loading="lazy" decoding="async" />
        <span class="own-card-art-shade own-card-art-shade-aurora" aria-hidden="true"></span>
        <span class="own-card-art-tag">15.000×</span>
      </span>
      <span class="own-card-top">
        <span class="badge badge-gold">${icon('sparkle')} Juego propio</span>
        <span class="badge badge-green">${icon('wallet')} Saldo real</span>
      </span>
      <h3>Aurora Reina</h3>
      <p class="muted small">Slot 6×5 con cascada: 8+ gemas iguales pagan, los orbes multiplican y 4 guardianas despiertan 12 tiradas gratis.</p>
      <span class="own-card-meta">
        <span class="chip">RTP ${(AURORA.rtp * 100).toFixed(2).replace('.', ',')} %</span>
        <span class="chip">6×5 · cascada</span>
      </span>
      <span class="own-card-cta">Jugar ahora ${icon('arrow-right')}</span>
    </a>
  </div>`;
}

function pageLobby(user) {
  const body = `
  <section class="lobby-head">
    <div>
      <p class="eyebrow">Lobby</p>
      <h1>Hola, <span class="accent">${escapeHtml(user.email.split('@')[0])}</span></h1>
      <p class="muted">Tenés <strong class="pos num">${money(user.balance_cents)}</strong> ficticios para probar el flujo. Nada de esto es dinero real.</p>
    </div>
    <div class="hero-stats">
      <div class="stat"><span>Saldo</span><strong class="num">${money(user.balance_cents)}</strong></div>
      <div class="stat"><span>Juegos</span><strong class="num">${GAMES.length}</strong></div>
      <div class="stat"><span>Moneda</span><strong>USD demo</strong></div>
    </div>
  </section>

  ${ownGameHero(user)}

  ${ownGamesShowcase()}

  <div class="alert alert-info pragma-notice" role="note">
    ${icon('info')}
    <span><strong>Aviso:</strong> Los juegos de Pragmatic corren en modo demo del proveedor: su saldo de juego NO es tu billetera.</span>
  </div>

  ${heroBanner(HERO_GAME)}

  <p class="demo-line">Modo demo · saldo ficticio · +18</p>

  ${
    POPULAR_GAMES.length
      ? `<div class="section-head">
    <div>
      <p class="eyebrow">Selección</p>
      <h2>Populares</h2>
    </div>
    <div class="section-tools">
      <span class="muted small">Los 8 más jugados del catálogo</span>
      <div class="rail-btns">
        <button type="button" class="rail-btn" data-rail-btn="pop-rail" data-dir="prev" aria-label="Ver populares anteriores">${icon('chevron-left')}</button>
        <button type="button" class="rail-btn" data-rail-btn="pop-rail" data-dir="next" aria-label="Ver más populares">${icon('chevron-right')}</button>
      </div>
    </div>
  </div>
  <div class="rail" id="pop-rail" tabindex="0" aria-label="Juegos populares">
    ${POPULAR_GAMES.map((g, i) => tileCard(g, { rank: i + 1 })).join('')}
  </div>`
      : ''
  }

  <div class="section-head" id="juegos">
    <div>
      <p class="eyebrow">Catálogo</p>
      <h2>Todos los juegos <span class="count" id="game-count">${GAMES.length}</span></h2>
    </div>
    <span class="muted small">${GAMES.length} juegos jugables en modo demo</span>
  </div>

  ${filtersBar()}

  <div class="catalog-toolbar">
    <label class="search">
      ${icon('search')}
      <input id="game-search" type="search" placeholder="Buscar por nombre…" autocomplete="off"
             aria-label="Buscar juego por nombre" />
    </label>
    <span class="muted small" id="filter-summary"></span>
  </div>

  <div class="game-grid" id="game-grid">
    ${GAMES.map((g) => tileCard(g)).join('')}
  </div>

  <div class="empty-state" id="empty-state" hidden>
    ${icon('search')}
    <strong>Sin resultados</strong>
    <p>No hay juegos con ese nombre. Probá con otra palabra o limpiá los filtros.</p>
  </div>

<script>
(function () {
  var grid = document.getElementById('game-grid');
  if (!grid) return;
  var tiles = Array.prototype.slice.call(grid.querySelectorAll('.tile'));
  var search = document.getElementById('game-search');
  var chips = Array.prototype.slice.call(document.querySelectorAll('.chip-btn'));
  var countEl = document.getElementById('game-count');
  var empty = document.getElementById('empty-state');
  var summary = document.getElementById('filter-summary');
  var state = { q: '', provider: '', category: '' };

  function norm(s) {
    return (s || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase();
  }

  function render() {
    var q = norm(state.q.trim());
    var shown = 0;
    for (var i = 0; i < tiles.length; i++) {
      var t = tiles[i];
      var okQ = !q || t.dataset.name.indexOf(q) !== -1;
      var okP = !state.provider || t.dataset.provider === state.provider;
      var okC = !state.category || t.dataset.category === state.category;
      var visible = okQ && okP && okC;
      t.hidden = !visible;
      if (visible) shown++;
    }
    if (countEl) countEl.textContent = String(shown);
    if (empty) empty.hidden = shown > 0;
    if (summary) {
      var bits = [];
      if (state.q.trim()) bits.push('"' + state.q.trim() + '"');
      if (state.provider) bits.push(state.provider);
      if (state.category) bits.push(state.category);
      summary.textContent = bits.length ? 'Filtrando por ' + bits.join(' · ') : '';
    }
  }

  if (search) {
    search.addEventListener('input', function () {
      state.q = search.value;
      render();
    });
    search.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        search.value = '';
        state.q = '';
        render();
      }
    });
  }

  chips.forEach(function (chip) {
    chip.addEventListener('click', function () {
      var key = chip.dataset.filter;
      state[key] = chip.dataset.value;
      chips.forEach(function (other) {
        if (other.dataset.filter === key) other.classList.toggle('is-active', other === chip);
      });
      render();
    });
  });

  render();
})();
</script>`;
  return layout({ title: 'Lobby', user, body, active: 'lobby' });
}

/* ------------------------------------------------------------------ */
/* Login y registro                                                   */
/* ------------------------------------------------------------------ */

function pageLogin({ error = '', email = '' } = {}) {
  return authShell(
    'Entrar',
    'Usá tu email y contraseña para acceder a tu cuenta demo.',
    `
    ${error ? `<div class="alert alert-error" role="alert">${icon('alert')}<span>${escapeHtml(error)}</span></div>` : ''}
    <form method="post" action="/login" class="form" novalidate>
      <label class="field">
        <span class="field-label">Email</span>
        <input type="email" name="email" value="${escapeHtml(email)}" placeholder="vos@ejemplo.com" autocomplete="username" required autofocus />
      </label>
      <label class="field">
        <span class="field-label">Contraseña</span>
        <input type="password" name="password" placeholder="••••••••" autocomplete="current-password" required />
      </label>
      <button class="btn btn-primary btn-block btn-lg" type="submit">Entrar ${icon('arrow-right')}</button>
    </form>
    <p class="form-foot">¿No tenés cuenta? <a href="/register">Registrate</a></p>
    <div class="demo-creds">
      <p class="demo-creds-title">${icon('info')} Cuentas de prueba</p>
      <p>Jugador: <code>demo@demo.com</code> / <code>demo1234</code></p>
      <p>Admin: <code>admin@demo.com</code> / <code>admin1234</code></p>
    </div>`,
    { eyebrow: 'Acceso' },
  );
}

function pageRegister({ error = '', email = '' } = {}) {
  return authShell(
    'Crear cuenta',
    'Email y contraseña de al menos 6 caracteres. Arrancás con USD 1.000 ficticios.',
    `
    ${error ? `<div class="alert alert-error" role="alert">${icon('alert')}<span>${escapeHtml(error)}</span></div>` : ''}
    <form method="post" action="/register" class="form" novalidate>
      <label class="field">
        <span class="field-label">Email</span>
        <input type="email" name="email" value="${escapeHtml(email)}" placeholder="vos@ejemplo.com" autocomplete="username" required autofocus />
      </label>
      <label class="field">
        <span class="field-label">Contraseña</span>
        <input type="password" name="password" placeholder="Mínimo 6 caracteres" autocomplete="new-password" minlength="6" required />
      </label>
      <button class="btn btn-primary btn-block btn-lg" type="submit">Crear cuenta y entrar ${icon('arrow-right')}</button>
    </form>
    <p class="form-foot">¿Ya tenés cuenta? <a href="/login">Entrá</a></p>
    <div class="demo-creds">
      <p class="demo-creds-title">${icon('gift')} Bono de bienvenida</p>
      <p>Al registrarte se acreditan <strong>USD 1.000,00 ficticios</strong> como asiento de apertura en tu billetera.</p>
    </div>`,
    { eyebrow: 'Nueva cuenta' },
  );
}

/* ------------------------------------------------------------------ */
/* Casino de terceros (iframe demo)                                   */
/* ------------------------------------------------------------------ */

function pageCasino(user, game) {
  const body = `
  <section class="casino-head">
    <div class="casino-head-left">
      <a class="btn btn-ghost btn-sm" href="/">${icon('arrow-left')} Volver al lobby</a>
      <div class="casino-title">
        <h1>${escapeHtml(game.name)}</h1>
        <p class="casino-badges">
          <span class="badge badge-provider">${escapeHtml(game.provider)}</span>
          <span class="chip">${escapeHtml(game.category)}</span>
        </p>
      </div>
    </div>
    <div class="casino-head-right">
      <div class="balance-pill" title="Saldo ficticio">
        ${icon('wallet', 'balance-ico')}
        <span class="balance-label">Saldo demo</span>
        <strong class="num">${money(user.balance_cents)}</strong>
      </div>
      <span class="badge18">+18</span>
    </div>
  </section>

  <p class="demo-warning">${icon('info')} Modo demo · saldo ficticio · +18. Ninguna apuesta afecta tu saldo ni genera dinero real.</p>

  <div class="frame-shell">
    <div class="frame-bar">
      <span class="frame-dots" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="frame-title">${escapeHtml(game.name)} <span class="muted">· ${escapeHtml(game.provider)}</span></span>
      <span class="badge badge-gold">${icon('info')} Saldo demo del proveedor</span>
    </div>
    <iframe
      class="game-frame"
      src="${escapeHtml(demoUrl(game.symbol))}"
      title="${escapeHtml(game.name)} — ${escapeHtml(game.provider)} (demo)"
      allowfullscreen
      referrerpolicy="no-referrer"
      loading="eager"></iframe>
  </div>

  <p class="fineprint center">
    El juego se carga directo desde el proveedor. El crédito que ves adentro es el de su modo demo,
    no el de tu cuenta de ${escapeHtml(BRAND.name)}. Símbolo: <code>${escapeHtml(game.symbol)}</code>.
  </p>`;
  return layout({ title: game.name, user, body, active: 'lobby' });
}

/* ------------------------------------------------------------------ */
/* Juego propio: Frutas 3x3                                           */
/* ------------------------------------------------------------------ */

function pageOwnGame(user) {
  const symJson = JSON.stringify(
    Object.fromEntries(
      OWN_GAME.table.map((s) => [
        s.id,
        { name: s.name, pay3: s.pay3, icon: `/public/symbols/${s.id}.svg` },
      ]),
    ),
  ).replaceAll('<', '\\u003c');
  const initialReels = ['cereza', 'limon', 'campana'];
  const rtpPct = `${(OWN_GAME.rtp * 100).toFixed(2)} %`;
  const payRows = [...OWN_GAME.table]
    .sort((a, b) => b.pay3 - a.pay3)
    .map(
      (s) => `<tr>
        <td><span class="own-pay-sym">${symbolImg(s.id, 34)}</span><span class="own-pay-name">${escapeHtml(s.name)}</span></td>
        <td class="num">×${s.pay3}</td>
        <td class="num">${(s.prob * 100).toFixed(2)} %</td>
      </tr>`,
    )
    .join('');
  const chipMoney = (cents) => `$${(cents / 100).toFixed(2).replace('.', ',')}`;
  const quickBets = [10, 50, 100, 500, 1000]
    .map(
      (c) =>
        `<button type="button" class="chip-btn quick-bet${c === 100 ? ' is-active' : ''}" data-cents="${c}">${chipMoney(c)}</button>`,
    )
    .join('');
  const reelHtml = initialReels
    .map((id) => {
      const s = OWN_GAME.table.find((t) => t.id === id);
      return `<div class="own-reel" data-reel="${escapeHtml(id)}" data-symbol="${escapeHtml(id)}" role="img" aria-label="${escapeHtml(s.name)}">
          <div class="own-reel-strip" aria-hidden="true">
            <div class="own-reel-cell" data-id="${escapeHtml(id)}"><img src="/public/symbols/${escapeHtml(id)}.svg" alt="" width="112" height="112" draggable="false" /></div>
          </div>
        </div>`;
    })
    .join('');
  const bulbs = (n) => Array.from({ length: n }, (_, k) => `<i style="--i:${k}"></i>`).join('');
  const soundBtnHtml = `<button type="button" class="own-tool own-sound-btn" aria-label="Silenciar sonidos" aria-pressed="true" title="Sonido activado · clic para silenciar"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.2v5.6h3.7l4.6 3.7V5.5L7.7 9.2H4z" fill="currentColor"/><path class="own-snd-wave" d="M15.4 8.7c1.2 1 1.2 5.6 0 6.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path class="own-snd-wave" d="M18.1 6.2c2.5 2.2 2.5 9.4 0 11.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path class="own-snd-slash" d="M5 5l14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button>`;
  const fsBtnHtml = `<button type="button" class="own-tool own-fs-btn" aria-label="Pantalla completa" aria-pressed="false" title="Pantalla completa">${icon('fullscreen')}</button>`;
  /* Diseño portada: cresta barroca, volutas laterales y gradientes oro/cian compartidos. */
  const ownSvgDefs = `<svg class="own-svg-defs" width="0" height="0" aria-hidden="true" focusable="false"><defs>
    <linearGradient id="ownGoldV" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff6cf"/><stop offset="0.35" stop-color="#ffd76b"/><stop offset="0.7" stop-color="#d9961f"/><stop offset="1" stop-color="#7a4a08"/></linearGradient>
    <linearGradient id="ownGoldH" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff0b8"/><stop offset="0.5" stop-color="#e0a12a"/><stop offset="1" stop-color="#8a5410"/></linearGradient>
    <radialGradient id="ownGem" cx="0.4" cy="0.35" r="0.75"><stop offset="0" stop-color="#ffffff"/><stop offset="0.35" stop-color="#8ff0ff"/><stop offset="1" stop-color="#1477c9"/></radialGradient>
  </defs></svg>`;
  const ownCrestSvg = `<svg viewBox="0 0 200 66" aria-hidden="true" focusable="false">
    <path d="M62 58 C 46 62, 28 58, 20 46 C 14 36, 18 24, 28 22 C 37 20, 44 28, 40 36 C 37 42, 28 41, 28 34" fill="none" stroke="url(#ownGoldV)" stroke-width="6" stroke-linecap="round"/>
    <path d="M138 58 C 154 62, 172 58, 180 46 C 186 36, 182 24, 172 22 C 163 20, 156 28, 160 36 C 163 42, 172 41, 172 34" fill="none" stroke="url(#ownGoldV)" stroke-width="6" stroke-linecap="round"/>
    <path d="M100 60 C 84 54, 60 44, 48 30 C 66 30, 88 42, 100 60 Z" fill="url(#ownGoldV)" stroke="#6b3f08" stroke-width="1.4" stroke-linejoin="round"/>
    <path d="M100 60 C 116 54, 140 44, 152 30 C 134 30, 112 42, 100 60 Z" fill="url(#ownGoldV)" stroke="#6b3f08" stroke-width="1.4" stroke-linejoin="round"/>
    <path d="M100 58 C 82 46, 72 28, 76 12 C 90 22, 98 40, 100 58 Z" fill="url(#ownGoldV)" stroke="#6b3f08" stroke-width="1.4" stroke-linejoin="round"/>
    <path d="M100 58 C 118 46, 128 28, 124 12 C 110 22, 102 40, 100 58 Z" fill="url(#ownGoldV)" stroke="#6b3f08" stroke-width="1.4" stroke-linejoin="round"/>
    <path d="M100 58 C 90 40, 92 18, 100 4 C 108 18, 110 40, 100 58 Z" fill="url(#ownGoldV)" stroke="#6b3f08" stroke-width="1.4" stroke-linejoin="round"/>
    <rect x="58" y="55" width="84" height="9" rx="4.5" fill="url(#ownGoldH)" stroke="#6b3f08" stroke-width="1.2"/>
    <circle cx="100" cy="54" r="6.2" fill="url(#ownGem)" stroke="#ffe9a8" stroke-width="1.6"/>
    <circle cx="98" cy="52" r="1.7" fill="#ffffff" opacity=".9"/>
    <circle cx="100" cy="4" r="3.2" fill="#fff3c4" stroke="#8a5410" stroke-width="1"/>
    <circle cx="76" cy="11.5" r="2.6" fill="#ffe08a" stroke="#8a5410" stroke-width="1"/>
    <circle cx="124" cy="11.5" r="2.6" fill="#ffe08a" stroke="#8a5410" stroke-width="1"/>
    <circle cx="48" cy="30" r="2.8" fill="#ffe08a" stroke="#8a5410" stroke-width="1"/>
    <circle cx="152" cy="30" r="2.8" fill="#ffe08a" stroke="#8a5410" stroke-width="1"/>
    <circle cx="28" cy="22" r="3" fill="#fff3c4" stroke="#8a5410" stroke-width="1"/>
    <circle cx="172" cy="22" r="3" fill="#fff3c4" stroke="#8a5410" stroke-width="1"/>
  </svg>`;
  const ownOrnSvg = `<svg viewBox="0 0 40 110" aria-hidden="true" focusable="false">
    <path d="M34 8 C 14 12, 6 28, 16 42 C 23 51, 36 48, 36 38 C 36 30, 26 28, 23 35 C 21 40, 26 44, 29 41" fill="none" stroke="url(#ownGoldV)" stroke-width="5.5" stroke-linecap="round"/>
    <path d="M18 54 C 38 60, 40 82, 26 96 C 14 108, 2 96, 6 84 C 9 76, 20 76, 21 85" fill="none" stroke="url(#ownGoldV)" stroke-width="5.5" stroke-linecap="round"/>
    <circle cx="34" cy="8" r="3.6" fill="#fff3c4" stroke="#8a5410" stroke-width="1"/>
    <circle cx="18" cy="54" r="3.2" fill="#ffe08a" stroke="#8a5410" stroke-width="1"/>
  </svg>`;

  const body = `
  <section class="casino-head own-head">
    <div class="casino-head-left">
      <a class="btn btn-ghost btn-sm" href="/">${icon('arrow-left')} Volver al lobby</a>
      <div class="casino-title">
        <h1>${escapeHtml(OWN_GAME_NAME)}</h1>
        <p class="casino-badges">
          <span class="badge badge-provider">${icon('game')} ${escapeHtml(OWN_GAME_PROVIDER)}</span>
          <span class="chip">3 carretes · 1 línea</span>
          <span class="badge badge-gold">${icon('sparkle')} Juego propio</span>
        </p>
      </div>
    </div>
    <div class="casino-head-right">
      <div class="balance-pill balance-pill-lg" title="Saldo real de tu billetera">
        ${icon('wallet', 'balance-ico')}
        <span class="balance-label">Saldo real</span>
        <strong id="game-balance" class="num" data-balance-cents="${user.balance_cents}">${money(user.balance_cents)}</strong>
      </div>
      <div class="own-tools own-tools-head" role="group" aria-label="Opciones de juego">
        ${soundBtnHtml}${fsBtnHtml}
      </div>
      <span class="badge18">+18</span>
    </div>
  </section>

  <div class="own-banner" role="note">
    ${icon('shield')}
    <div>
      <strong>Juego propio. Este SÍ usa tu saldo ficticio de la demo. RTP configurable.</strong>
      <span class="own-banner-meta">Juego propio · usa tu saldo ficticio de la demo · RTP ${rtpPct} · Apuesta ${money(OWN_GAME_MIN_BET)} a ${money(OWN_GAME_MAX_BET)}</span>
    </div>
  </div>

  <div class="own-layout">
    <section class="card own-stage" id="own-stage">
      ${ownSvgDefs}
      <button type="button" class="own-fs-exit" id="own-fs-exit" hidden>Salir</button>
      <div class="own-tools own-tools-stage" role="group" aria-label="Opciones de juego">
        <span class="own-balance-wrap"><span class="own-balance-lbl">Saldo</span><strong class="own-balance num" data-balance-cents="${user.balance_cents}">${money(user.balance_cents)}</strong></span>
        ${soundBtnHtml}${fsBtnHtml}
      </div>

      <div class="own-machine-wrap">
        <div class="own-machine" id="own-machine">
          <span class="own-orn own-orn-l" aria-hidden="true">${ownOrnSvg}</span>
          <span class="own-orn own-orn-r" aria-hidden="true">${ownOrnSvg}</span>
          <span class="own-crest" aria-hidden="true">${ownCrestSvg}</span>
          <span class="own-bulbs own-bulbs-top-l" aria-hidden="true">${bulbs(5)}</span>
          <span class="own-bulbs own-bulbs-top-r" aria-hidden="true">${bulbs(5)}</span>
          <span class="own-bulbs own-bulbs-bottom" aria-hidden="true">${bulbs(14)}</span>
          <span class="own-bulbs own-bulbs-left" aria-hidden="true">${bulbs(7)}</span>
          <span class="own-bulbs own-bulbs-right" aria-hidden="true">${bulbs(7)}</span>
          <div class="own-machine-top" aria-hidden="true">
            <span class="own-lights">${'<i></i>'.repeat(5)}</span>
            <span class="own-machine-title">FRUTAS <em>3×3</em></span>
            <span class="own-lights">${'<i></i>'.repeat(5)}</span>
          </div>
          <div class="own-window">
            <div class="own-reels" id="reels" aria-live="polite">${reelHtml}</div>
            <div class="own-payline" id="own-payline" aria-hidden="true"><i class="own-pl-arrow own-pl-arrow-l"></i><i class="own-pl-arrow own-pl-arrow-r"></i></div>
            <div class="own-glass" aria-hidden="true"></div>
            <div class="own-win-burst" id="own-win-burst" aria-hidden="true"></div>
          </div>
          <div class="own-machine-base" aria-hidden="true">
            <span class="own-vent"></span>
            <span class="own-machine-brand"><em>LÍNEA DE PAGO</em> · ${escapeHtml(BRAND.short)} ${escapeHtml(BRAND.short2)}</span>
            <span class="own-vent"></span>
          </div>
        </div>
      </div>

      <div class="own-result-wrap">
        <span class="own-result-label">${icon('trophy')} Último premio</span>
        <div class="own-result" id="result" role="status" aria-live="polite">Elegí tu apuesta y girá los carretes.</div>
      </div>
      <div class="alert alert-error own-error" id="spin-error" role="alert" hidden></div>

      <form class="own-controls" id="spin-form" novalidate>
        <div class="own-quick-wrap">
          <span class="filter-label">Apuesta rápida</span>
          <div class="own-quick" role="group" aria-label="Apuestas rápidas">${quickBets}</div>
        </div>
        <div class="own-bet-row">
          <label class="own-bet-label">
            <span class="field-label">Apuesta (USD)</span>
            <span class="own-bet-input">
              <span class="own-bet-cur" aria-hidden="true">$</span>
              <input id="bet-input" name="bet" inputmode="decimal" autocomplete="off" value="1.00"
                     aria-label="Monto de apuesta en USD" />
            </span>
          </label>
          <button class="btn btn-primary btn-spin" id="spin-btn" type="submit">GIRAR</button>
        </div>
      </form>
      <p class="fineprint center">
        Apuesta mínima ${money(OWN_GAME_MIN_BET)} · máxima ${money(OWN_GAME_MAX_BET)} · tope de premio 50× la apuesta.
        El resultado lo sortea el servidor; el cliente solo pide el giro.
      </p>
    </section>

    <aside class="own-side">
      <div class="card own-history-card">
        <div class="section-head tight">
          <h2>${icon('clock')} Últimos giros</h2>
          <span class="muted small" id="history-count">0 de 10</span>
        </div>
        <ul class="own-history" id="history">
          <li class="muted small own-history-empty">Todavía no giraste en esta sesión.</li>
        </ul>
      </div>

      <div class="card">
        <div class="section-head tight">
          <h2>Tabla de premios</h2>
          <span class="muted small">3 iguales</span>
        </div>
        <div class="table-scroll">
          <table class="table own-paytable">
            <thead><tr><th>Símbolo</th><th class="num">Paga</th><th class="num">Prob./carrete</th></tr></thead>
            <tbody>${payRows}</tbody>
          </table>
        </div>
        <p class="fineprint">
          Dos iguales devuelven la apuesta (×1). Tres distintos no pagan. RTP teórico ${rtpPct}
          (configurable con <code>OWN_GAME_RTP</code>).
        </p>
      </div>
    </aside>
  </div>

<script>
(function () {
  var SYMBOLS = ${symJson};
  var SYMBOL_IDS = Object.keys(SYMBOLS);
  var MIN_BET = ${OWN_GAME_MIN_BET};
  var MAX_BET = ${OWN_GAME_MAX_BET};
  var LOOP = 12;            /* celdas por vuelta de la tira (se repite 2 veces) */
  var MAX_BLUR = 4.2;       /* px de desenfoque de movimiento a velocidad crucero */
  var STOP_TOTAL = 1.04;    /* s desde que empieza a frenar hasta quedar quieto (frenado + rebote) */
  var reduceMotion = false;
  try { reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}

  // --- Lógica "tocá de nuevo para apostar" ---
  // El primer clic en una celda selecciona la ficha y muestra outline.
  // El segundo clic efectúa la apuesta.
  var lastClickedCell = null;
  var clickCount = 0;
  var clickTimeout = null;
  var reelEls = Array.prototype.slice.call(reelsEl.querySelectorAll('.own-reel'));
  var machineEl = document.getElementById('own-machine');
  var stageEl = document.getElementById('own-stage');
  var paylineEl = document.getElementById('own-payline');
  var burstEl = document.getElementById('own-win-burst');
  var form = document.getElementById('spin-form');
  var input = document.getElementById('bet-input');
  var btn = document.getElementById('spin-btn');
  var errorEl = document.getElementById('spin-error');
  var resultEl = document.getElementById('result');
  var resultWrapEl = resultEl.closest ? resultEl.closest('.own-result-wrap') : null;
  var historyEl = document.getElementById('history');
  var historyCount = document.getElementById('history-count');
  var balanceEls = [
    document.getElementById('game-balance'),
    document.querySelector('.topbar .balance-pill strong')
  ].concat(Array.prototype.slice.call(document.querySelectorAll('.own-balance'))).filter(Boolean);
  var quickBtns = Array.prototype.slice.call(document.querySelectorAll('.quick-bet'));
  var soundBtns = Array.prototype.slice.call(document.querySelectorAll('.own-sound-btn'));
  var fsBtns = Array.prototype.slice.call(document.querySelectorAll('.own-fs-btn'));
  var fsExitBtn = document.getElementById('own-fs-exit');
  var spinning = false;
  var history = [];
  var celebrateTimer = null;

  var moneyFmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });
  function money(cents) { return moneyFmt.format(cents / 100); }

  function parseBetToCents(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(',', '.');
    var m = /^(\\d{1,6})(?:\\.(\\d{1,2}))?$/.exec(s);
    if (!m) return null;
    var frac = (m[2] || '').padEnd(2, '0');
    return Number(m[1]) * 100 + Number(frac);
  }

  function setBalance(cents) {
    for (var i = 0; i < balanceEls.length; i++) {
      balanceEls[i].textContent = money(cents);
      if (balanceEls[i].dataset.balanceCents !== undefined) {
        balanceEls[i].dataset.balanceCents = String(cents);
      }
    }
  }

  function showError(message) {
    if (!message) {
      errorEl.hidden = true;
      errorEl.textContent = '';
      return;
    }
    errorEl.innerHTML = '';
    var ico = document.createElement('span');
    ico.className = 'alert-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = '${icon('alert').replaceAll("'", "\\'")}';
    var txt = document.createElement('span');
    txt.textContent = message;
    errorEl.appendChild(ico);
    errorEl.appendChild(txt);
    errorEl.hidden = false;
  }

  /* ==================================================================
     SONIDO: WebAudio 100% sintetizado (sin archivos). Master gain 0 al
     silenciar. Si WebAudio falla, todo sigue funcionando en silencio.
     ================================================================== */
  var Sound = (function () {
    var KEY = 'fapex.frutas3x3.sound';
    var on = true;
    try { if (window.localStorage && localStorage.getItem(KEY) === 'off') on = false; } catch (e) {}
    var ctx = null, master = null, noiseBuf = null, unlocked = false;

    function supported() { return !!(window.AudioContext || window.webkitAudioContext); }

    function ensure() {
      if (!supported()) return null;
      if (ctx) {
        if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
        return ctx;
      }
      try {
        var AC = window.AudioContext || window.webkitAudioContext;
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = on ? 1 : 0;
        master.connect(ctx.destination);
        var len = Math.floor(ctx.sampleRate * 0.4);
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        var data = noiseBuf.getChannelData(0);
        for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
        if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
      } catch (e) { ctx = null; master = null; noiseBuf = null; }
      return ctx;
    }

    function unlock() {
      if (unlocked && ctx) {
        if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
        return;
      }
      unlocked = true;
      ensure();
    }

    function tone(type, f0, f1, t0, dur, peak, opts) {
      if (!ctx) return;
      opts = opts || {};
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      var node = g;
      o.type = type;
      o.frequency.setValueAtTime(Math.max(1, f0), t0);
      if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t0 + dur);
      var a = opts.attack == null ? 0.005 : opts.attack;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + a);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g);
      if (opts.lp) {
        var f = ctx.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.setValueAtTime(opts.lp, t0);
        g.connect(f);
        node = f;
      }
      node.connect(master);
      o.start(t0);
      o.stop(t0 + dur + 0.04);
    }

    function noise(t0, dur, peak, type, freq, q) {
      if (!ctx || !noiseBuf) return;
      try {
        var src = ctx.createBufferSource();
        src.buffer = noiseBuf;
        var f = ctx.createBiquadFilter();
        f.type = type || 'bandpass';
        f.frequency.setValueAtTime(freq || 1500, t0);
        if (q) f.Q.setValueAtTime(q, t0);
        var g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        src.connect(f); f.connect(g); g.connect(master);
        src.start(t0);
        src.stop(t0 + dur + 0.03);
      } catch (e) {}
    }

    function click() {
      if (!on) return; var c = ensure(); if (!c) return;
      var t = c.currentTime;
      tone('triangle', 760, 520, t, 0.06, 0.13, { attack: 0.003 });
      noise(t, 0.025, 0.07, 'highpass', 2400, 0.7);
    }

    function spinStart() {
      if (!on) return; var c = ensure(); if (!c) return;
      var t = c.currentTime;
      tone('sawtooth', 90, 250, t, 0.3, 0.055, { attack: 0.06, lp: 700 });
      noise(t, 0.16, 0.06, 'bandpass', 900, 0.9);
      tone('triangle', 520, 880, t, 0.09, 0.11, { attack: 0.004 });
    }

    function tick(i) {
      if (!on || !ctx) return;
      var t = ctx.currentTime;
      var p = 1350 + ((i % 3) * 110) + Math.random() * 220;
      noise(t, 0.022, 0.055, 'bandpass', p, 2.2);
      tone('triangle', 190 + (i % 2) * 28, 120, t, 0.026, 0.035, { attack: 0.002 });
    }

    function clac() {
      if (!on) return; var c = ensure(); if (!c) return;
      var t = c.currentTime;
      noise(t, 0.06, 0.24, 'lowpass', 1400, 0.8);
      noise(t, 0.02, 0.11, 'bandpass', 2600, 2.5);
      tone('sine', 170, 62, t, 0.13, 0.3, { attack: 0.003 });
      tone('triangle', 320, 140, t, 0.05, 0.09, { attack: 0.002 });
    }

    function note(freq, t, dur, peak, type) {
      tone(type || 'triangle', freq, freq, t, dur, peak, { attack: 0.008 });
      tone('sine', freq * 2, freq * 2, t, dur * 0.7, peak * 0.28, { attack: 0.006 });
    }

    /* Campana FM con parciales inarmónicos: sonido propio de la campana x20. */
    function bell(t, freq, dur, peak) {
      if (!ctx) return;
      try {
        var car = ctx.createOscillator(), mod = ctx.createOscillator(), mg = ctx.createGain(), cg = ctx.createGain();
        car.type = 'sine'; mod.type = 'sine';
        car.frequency.setValueAtTime(freq, t);
        mod.frequency.setValueAtTime(freq * 3.5, t);
        mg.gain.setValueAtTime(freq * 2.2, t);
        mg.gain.exponentialRampToValueAtTime(Math.max(10, freq * 0.05), t + Math.min(dur * 0.6, 0.9));
        mod.connect(mg); mg.connect(car.frequency);
        cg.gain.setValueAtTime(0.0001, t);
        cg.gain.exponentialRampToValueAtTime(peak, t + 0.006);
        cg.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        car.connect(cg); cg.connect(master);
        var c2 = ctx.createOscillator(), g2 = ctx.createGain();
        c2.type = 'sine'; c2.frequency.setValueAtTime(freq * 2.0, t);
        g2.gain.setValueAtTime(0.0001, t);
        g2.gain.exponentialRampToValueAtTime(peak * 0.3, t + 0.006);
        g2.gain.exponentialRampToValueAtTime(0.0001, t + dur * 0.7);
        c2.connect(g2); g2.connect(master);
        car.start(t); mod.start(t); c2.start(t);
        car.stop(t + dur + 0.05); mod.stop(t + dur + 0.05); c2.stop(t + dur + 0.05);
      } catch (e) {}
    }

    var SCALE = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51, 1567.98, 1760, 2093, 2349.32, 2637.02, 3135.96];

    function win(kind, mult) {
      if (!on) return; var c = ensure(); if (!c) return;
      var t = c.currentTime + 0.03;
      if (kind === 'jackpot') {
        bell(t, 659.25, 1.4, 0.2);
        bell(t + 0.32, 830.61, 1.4, 0.18);
        tone('sawtooth', 82.4, 82.4, t, 2.2, 0.08, { attack: 0.25, lp: 420 });
        tone('sawtooth', 164.8, 164.8, t, 2.0, 0.045, { attack: 0.3, lp: 600 });
        var seq = [1046.5, 1318.51, 1567.98, 2093, 2637.02];
        for (var i = 0; i < seq.length; i++) note(seq[i], t + 0.55 + i * 0.1, 0.34, 0.14, 'triangle');
        bell(t + 1.08, 2093, 1.6, 0.14);
        bell(t + 1.36, 2637.02, 1.8, 0.12);
        for (var j = 0; j < 8; j++) tone('sine', 3136 + j * 210, 3136 + j * 210, t + 0.6 + j * 0.12, 0.3, 0.03, { attack: 0.02 });
        return;
      }
      if (kind === 'three') {
        var count = Math.max(4, Math.min(SCALE.length, 3 + Math.round(mult)));
        var peak = Math.min(0.19, 0.1 + mult * 0.008);
        for (var k = 0; k < count; k++) note(SCALE[k], t + k * 0.085, 0.3, peak, k > 4 ? 'sine' : 'triangle');
        var last = SCALE[count - 1] || 1046.5;
        note(last * 1.5, t + count * 0.085, 0.55, peak * 0.75, 'triangle');
        tone('sine', 130.81, 130.81, t, 0.5, 0.11, { attack: 0.02 });
        if (mult >= 5) {
          for (var s = 0; s < 5; s++) tone('sine', 2093 + s * 240, 2093 + s * 240, t + 0.25 + s * 0.07, 0.25, 0.035, { attack: 0.01 });
        }
        return;
      }
      note(783.99, t, 0.22, 0.13, 'triangle');
      note(1046.5, t + 0.11, 0.34, 0.14, 'triangle');
      noise(t + 0.11, 0.12, 0.045, 'highpass', 3200, 0.7);
    }

    function setOn(v) {
      on = !!v;
      try { if (window.localStorage) localStorage.setItem(KEY, on ? 'on' : 'off'); } catch (e) {}
      if (master && ctx) {
        try {
          var t = ctx.currentTime;
          master.gain.cancelScheduledValues(t);
          master.gain.setValueAtTime(master.gain.value, t);
          master.gain.linearRampToValueAtTime(on ? 1 : 0, t + 0.03);
        } catch (e) { try { master.gain.value = on ? 1 : 0; } catch (e2) {} }
      }
      if (on) ensure();
      return on;
    }
    function toggle() { setOn(!on); if (on) click(); return on; }
    function isOn() { return on; }

    return {
      unlock: unlock, ensure: ensure, click: click, spinStart: spinStart, tick: tick, clac: clac,
      win: win, toggle: toggle, isOn: isOn, setOn: setOn
    };
  })();

  var unlockEvents = ['pointerdown', 'touchstart', 'keydown', 'mousedown'];
  for (var ue = 0; ue < unlockEvents.length; ue++) {
    try { window.addEventListener(unlockEvents[ue], function () { Sound.unlock(); }, { capture: true, passive: true }); } catch (e) {}
  }

  function syncSoundUi() {
    var on = Sound.isOn();
    for (var i = 0; i < soundBtns.length; i++) {
      var b = soundBtns[i];
      b.classList.toggle('is-muted', !on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.setAttribute('aria-label', on ? 'Silenciar sonidos' : 'Activar sonidos');
      b.title = on ? 'Sonido activado · clic para silenciar' : 'Sonido silenciado · clic para activar';
    }
  }
  for (var sb = 0; sb < soundBtns.length; sb++) {
    soundBtns[sb].addEventListener('click', function () {
      Sound.unlock();
      Sound.toggle();
      syncSoundUi();
    });
  }
  syncSoundUi();

  /* ==================================================================
     RODILLOS: tiras continuas (2 vueltas de LOOP celdas), desenfoque de
     movimiento, arranque suave, frenado escalonado izq→medio→der con
     rebote. El resultado final es siempre el que devuelve el servidor.
     ================================================================== */
  var reels = [];
  var rafId = null;
  var lastNow = 0;

  function randId() { return SYMBOL_IDS[Math.floor(Math.random() * SYMBOL_IDS.length)]; }

  function makeCell(id) {
    var sym = SYMBOLS[id] || SYMBOLS[SYMBOL_IDS[0]];
    var cell = document.createElement('div');
    cell.className = 'own-reel-cell';
    cell.setAttribute('data-id', id);
    var img = document.createElement('img');
    img.src = sym.icon;
    img.alt = '';
    img.draggable = false;
    img.width = 112;
    img.height = 112;
    cell.appendChild(img);
    return cell;
  }

  function setCell(cell, id) {
    var sym = SYMBOLS[id] || SYMBOLS[SYMBOL_IDS[0]];
    if (cell.getAttribute('data-id') !== id) {
      cell.setAttribute('data-id', id);
      var img = cell.querySelector('img');
      if (img) {
        if (img.getAttribute('src') !== sym.icon) img.setAttribute('src', sym.icon);
      }
    }
  }

  function setStripCell(r, idx, id) {
    idx = ((idx % LOOP) + LOOP) % LOOP;
    setCell(r.cells[idx], id);
    setCell(r.cells[idx + LOOP], id);
  }

  function buildReel(el, i) {
    var startId = el.getAttribute('data-symbol');
    if (!SYMBOLS[startId]) startId = SYMBOL_IDS[0];
    var strip = document.createElement('div');
    strip.className = 'own-reel-strip';
    strip.setAttribute('aria-hidden', 'true');
    for (var k = 0; k < LOOP * 2; k++) {
      strip.appendChild(makeCell(k === 0 ? startId : randId()));
    }
    el.innerHTML = '';
    el.appendChild(strip);
    var r = {
      el: el, strip: strip, cells: Array.prototype.slice.call(strip.children), i: i,
      state: 'idle', pos: 0, restIndex: 0, cellH: 0, speed: 0,
      vCruise: 12.6 + i * 1.15, accT: 0.16,
      phaseStart: 0, from: 0, to: 0, v0: 0, decelDur: 0, stopDur: 0,
      stopAt: 0, target: null, onSettle: null,
      bounceStart: 0, bounceDur: 0.15, bounceA: 0.1
    };
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', SYMBOLS[startId].name);
    reels.push(r);
    return r;
  }

  function applyReel(r, speed) {
    var h = r.cellH || r.el.clientHeight || 0;
    var p = r.pos % LOOP;
    if (p < 0) p += LOOP;
    r.strip.style.transform = 'translate3d(0,' + (-p * h).toFixed(2) + 'px,0)';
    var blur = 0;
    if (!reduceMotion && speed > 0.4 && h > 0) blur = Math.min(MAX_BLUR, speed * h * 0.0024);
    r.strip.style.filter = blur > 0.3 ? 'blur(' + blur.toFixed(2) + 'px)' : 'none';
  }

  function measureReels() {
    for (var i = 0; i < reels.length; i++) {
      var r = reels[i];
      var h = r.el.clientHeight;
      if (!h) continue;
      if (Math.abs(h - r.cellH) > 0.5) {
        r.cellH = h;
        for (var k = 0; k < r.cells.length; k++) r.cells[k].style.height = h + 'px';
      }
      if (r.state === 'idle') {
        r.pos = r.restIndex;
        applyReel(r, 0);
      }
    }
  }

  function markWinCell(r, on) {
    var idx = ((r.restIndex % LOOP) + LOOP) % LOOP;
    for (var k = 0; k < r.cells.length; k++) r.cells[k].classList.remove('is-win-sym');
    if (on) r.cells[idx].classList.add('is-win-sym');
  }

  for (var ri = 0; ri < reelEls.length; ri++) buildReel(reelEls[ri], ri);
  measureReels();

  function startLoop() {
    if (rafId != null) return;
    lastNow = performance.now();
    rafId = requestAnimationFrame(tick);
  }

  function tick(now) {
    rafId = null;
    var active = false;
    for (var i = 0; i < reels.length; i++) {
      var r = reels[i];
      if (r.state === 'idle') continue;
      active = true;
      stepReel(r, now);
    }
    if (active) rafId = requestAnimationFrame(tick);
  }

  function stepReel(r, now) {
    if (r.state === 'bounce') {
      var bs = (now - r.bounceStart) / 1000;
      var bd = r.bounceDur;
      if (bs >= bd) {
        r.pos = r.to;
        r.restIndex = ((r.to % LOOP) + LOOP) % LOOP;
        r.state = 'idle';
        r.speed = 0;
        applyReel(r, 0);
        settleReel(r);
        return;
      }
      var v = bs / bd;
      r.pos = r.to + r.bounceA * Math.sin(Math.PI * v) * (1 - 0.3 * v);
      var bspeed = (r.bounceA * Math.PI / bd) * Math.abs(Math.cos(Math.PI * v));
      applyReel(r, bspeed * 1.1);
      return;
    }

    if (r.state === 'cruise') {
      if (r.stopAt && now >= r.stopAt) {
        r.from = r.pos;
        r.v0 = r.vCruise;
        /* Desaceleración deseada ~0.80 s; el redondeo a celda entera la
           estira hasta ~0.14 s y el rebote absorbe la diferencia para que
           el tiempo total hasta quedar quieto sea siempre STOP_TOTAL. */
        var pEnd = Math.ceil(r.from + (2 / 3) * r.v0 * (STOP_TOTAL - 0.24) + 0.15);
        while (pEnd - r.from > LOOP - 2) pEnd -= 1;
        if (pEnd <= r.from + 0.5) pEnd = r.from + 1.5;
        r.to = pEnd;
        var dd = r.to - r.from;
        r.decelDur = dd / (r.v0 * (2 / 3));
        r.phaseStart = r.stopAt;
        setStripCell(r, r.to, r.target || randId());
        r.state = 'decel';
      } else {
        var t = (now - r.phaseStart) / 1000;
        if (t < r.accT) {
          r.speed = r.vCruise * (t / r.accT);
          r.pos = 0.5 * r.vCruise * t * t / r.accT;
        } else {
          r.speed = r.vCruise;
          r.pos = 0.5 * r.vCruise * r.accT + r.vCruise * (t - r.accT);
        }
        applyReel(r, r.speed);
        return;
      }
    }

    if (r.state === 'decel') {
      var s = (now - r.phaseStart) / 1000 / r.decelDur;
      if (s >= 1) {
        r.pos = r.to;
        r.state = 'bounce';
        r.bounceStart = now;
        r.bounceDur = Math.max(0.09, STOP_TOTAL - r.decelDur);
        r.bounceA = 0.085 + r.i * 0.015;
        applyReel(r, 0);
        return;
      }
      if (s < 0) s = 0;
      var D = r.to - r.from;
      r.pos = r.from + D * (s - (s * s * s) / 3) / (2 / 3);
      r.speed = r.v0 * (1 - s * s);
      applyReel(r, r.speed);
    }
  }

  function settleReel(r) {
    var id = r.target;
    if (!SYMBOLS[id]) id = r.cells[r.restIndex].getAttribute('data-id') || SYMBOL_IDS[0];
    setStripCell(r, r.restIndex, id);
    r.target = id;
    r.el.setAttribute('data-symbol', id);
    r.el.setAttribute('aria-label', SYMBOLS[id].name);
    r.el.classList.remove('is-spinning');
    r.el.classList.add('is-settled');
    if (!reduceMotion) Sound.clac();
    var cb = r.onSettle;
    r.onSettle = null;
    if (cb) cb(r);
  }

  function beginCruise(r, now) {
    r.state = 'cruise';
    r.phaseStart = now;
    r.pos = 0;
    r.restIndex = 0;
    r.speed = 0;
    r.stopAt = 0;
    r.target = null;
    r.onSettle = null;
  }

  function startReels() {
    var now = performance.now();
    for (var i = 0; i < reels.length; i++) {
      var r = reels[i];
      r.el.classList.remove('is-win', 'is-dim', 'is-win-strong', 'is-settled');
      r.el.classList.add('is-spinning');
      markWinCell(r, false);
      if (!reduceMotion) beginCruise(r, now);
      applyReel(r, 0);
    }
    if (!reduceMotion) startLoop();
  }

  function stopReelsAt(targets) {
    if (reduceMotion) {
      for (var k = 0; k < reels.length; k++) {
        var rr = reels[k];
        var id0 = SYMBOLS[targets[k]] ? targets[k] : SYMBOL_IDS[0];
        var idx0 = ((rr.restIndex % LOOP) + LOOP) % LOOP;
        rr.target = id0;
        setStripCell(rr, idx0, id0);
        rr.el.setAttribute('data-symbol', id0);
        rr.el.setAttribute('aria-label', SYMBOLS[id0].name);
        rr.el.classList.remove('is-spinning');
        applyReel(rr, 0);
      }
      return Promise.resolve(targets.slice());
    }
    var now = performance.now();
    var gap = 290 + Math.round(Math.random() * 40); /* 290-330 ms entre frenadas */
    return new Promise(function (resolve) {
      var remaining = reels.length;
      var settled = [];
      for (var i = 0; i < reels.length; i++) {
        (function (r, idx) {
          r.onSettle = function () {
            settled[idx] = r.target;
            remaining--;
            if (remaining === 0) resolve(settled);
          };
          r.target = SYMBOLS[targets[idx]] ? targets[idx] : SYMBOL_IDS[0];
          r.stopAt = now + idx * gap; /* cada carrete arranca a frenar con gap de diferencia */
        })(reels[i], i);
      }
    });
  }

  function paintReels(ids) {
    for (var i = 0; i < reels.length; i++) {
      var r = reels[i];
      var id = ids[i];
      if (!SYMBOLS[id]) id = SYMBOL_IDS[0];
      r.target = id;
      setStripCell(r, r.restIndex, id);
      r.el.setAttribute('data-symbol', id);
      r.el.setAttribute('aria-label', SYMBOLS[id].name);
      r.el.classList.remove('is-spinning');
      r.pos = r.restIndex;
      applyReel(r, 0);
    }
  }

  var rattleTimer = null, rattleN = 0;
  function startRattle() {
    stopRattle();
    if (reduceMotion) return;
    rattleN = 0;
    rattleTimer = setInterval(function () {
      var any = false;
      for (var i = 0; i < reels.length; i++) if (reels[i].state !== 'idle') { any = true; break; }
      if (!any) { stopRattle(); return; }
      Sound.tick(rattleN++);
    }, 62);
  }
  function stopRattle() {
    if (rattleTimer) clearInterval(rattleTimer);
    rattleTimer = null;
  }

  var ro = null;
  if (window.ResizeObserver) {
    try {
      ro = new ResizeObserver(function () { measureReels(); });
      ro.observe(reelsEl);
    } catch (e) { ro = null; }
  }
  window.addEventListener('resize', measureReels);
  window.addEventListener('orientationchange', function () {
    measureReels();
    setTimeout(measureReels, 120);
    setTimeout(measureReels, 350);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () { setTimeout(measureReels, 40); });
  }
  if (document.fonts && document.fonts.ready) { try { document.fonts.ready.then(measureReels); } catch (e) {} }
  requestAnimationFrame(measureReels);

  /* ==================================================================
     GANANCIAS: línea iluminada, frutas animadas, premio grande y
     lluvia de monedas proporcional (par < tres < campana x20).
     ================================================================== */
  function winInfo(payload) {
    var r = payload.reels || [];
    var win = payload.winCents > 0;
    var kind = 'none';
    if (win) {
      if (r[0] === r[1] && r[1] === r[2]) kind = r[0] === 'campana' ? 'jackpot' : 'three';
      else kind = 'pair';
    }
    var indices = [];
    if (kind === 'three' || kind === 'jackpot') indices = [0, 1, 2];
    else if (kind === 'pair') {
      for (var i = 0; i < 3 && !indices.length; i++) {
        for (var j = i + 1; j < 3; j++) if (r[i] === r[j]) { indices = [i, j]; break; }
      }
    }
    var mult = payload.betCents > 0 ? Math.round(payload.winCents / payload.betCents) : 0;
    return { win: win, kind: kind, indices: indices, mult: mult };
  }

  function clearWinVisuals() {
    if (celebrateTimer) { clearTimeout(celebrateTimer); celebrateTimer = null; }
    for (var i = 0; i < reels.length; i++) {
      reels[i].el.classList.remove('is-win', 'is-dim', 'is-win-strong');
      markWinCell(reels[i], false);
    }
    reelsEl.classList.remove('is-win');
    paylineEl.classList.remove('is-win', 'is-pair', 'is-three', 'is-jackpot');
    machineEl.classList.remove('is-celebrating', 'is-jackpot-win', 'is-pair-win', 'is-three-win');
    stageEl.classList.remove('is-celebrating', 'is-jackpot-win');
    if (resultWrapEl) resultWrapEl.classList.remove('is-win', 'is-jackpot');
    resultEl.classList.remove('is-win', 'is-pair', 'is-three', 'is-jackpot');
    burstEl.classList.remove('is-show', 'is-pair', 'is-three', 'is-jackpot');
    burstEl.innerHTML = '';
  }

  function showWinVisuals(info, payload) {
    clearWinVisuals();
    if (!info.win) return;
    var cls = info.kind === 'jackpot' ? 'is-jackpot' : (info.kind === 'three' ? 'is-three' : 'is-pair');
    for (var i = 0; i < reels.length; i++) {
      if (info.indices.indexOf(i) !== -1) {
        reels[i].el.classList.add('is-win');
        if (info.kind !== 'pair') reels[i].el.classList.add('is-win-strong');
        markWinCell(reels[i], true);
      } else if (info.kind === 'pair') {
        reels[i].el.classList.add('is-dim');
      }
    }
    reelsEl.classList.add('is-win');
    paylineEl.classList.add('is-win', cls);
    machineEl.classList.add('is-celebrating', info.kind === 'pair' ? 'is-pair-win' : (info.kind === 'three' ? 'is-three-win' : 'is-jackpot-win'));
    stageEl.classList.add('is-celebrating');
    if (info.kind === 'jackpot') stageEl.classList.add('is-jackpot-win');
    if (resultWrapEl) {
      resultWrapEl.classList.add('is-win');
      if (info.kind === 'jackpot') resultWrapEl.classList.add('is-jackpot');
    }

    burstEl.innerHTML = '';
    var amt = document.createElement('strong');
    amt.className = 'own-burst-amount';
    amt.textContent = (info.kind === 'jackpot' ? '¡CAMPANA ×' + info.mult + '!  ' : '') + '+' + money(payload.winCents);
    var tag = document.createElement('span');
    tag.className = 'own-burst-mult';
    tag.textContent = info.kind === 'pair' ? 'Dos iguales · ×' + info.mult : (info.kind === 'jackpot' ? '¡Gran premio!' : 'Tres iguales · ×' + info.mult);
    burstEl.appendChild(amt);
    burstEl.appendChild(tag);
    burstEl.classList.add('is-show', cls);

    resultEl.innerHTML = '';
    var main = document.createElement('strong');
    main.className = 'own-result-main';
    var sub = document.createElement('span');
    sub.className = 'own-result-sub';
    if (info.kind === 'jackpot') {
      main.textContent = '¡Campana ×' + info.mult + '!';
      sub.textContent = '¡Ganaste ' + money(payload.winCents) + '!';
    } else {
      main.textContent = '¡Ganaste ' + money(payload.winCents) + '!';
      sub.textContent = (info.kind === 'pair' ? 'Dos iguales' : 'Tres iguales') + ' · ×' + info.mult + ' sobre ' + money(payload.betCents);
    }
    resultEl.appendChild(main);
    resultEl.appendChild(sub);
    resultEl.classList.add('is-win', cls);

    celebrateTimer = setTimeout(function () {
      celebrateTimer = null;
      machineEl.classList.remove('is-celebrating', 'is-jackpot-win', 'is-pair-win', 'is-three-win');
      stageEl.classList.remove('is-celebrating', 'is-jackpot-win');
      for (var k = 0; k < reels.length; k++) markWinCell(reels[k], false);
      burstEl.classList.remove('is-show');
    }, info.kind === 'jackpot' ? 4300 : 3100);
  }

  /* ---------- Lluvia de monedas en canvas (proporcional al premio) ---------- */
  var coinCanvas = null, coinCtx = null, coinRaf = null, coinLast = 0, coinDpr = 1;
  var coins = [];

  function ensureCoinCanvas() {
    var host = document.fullscreenElement || document.body;
    if (!coinCanvas) {
      coinCanvas = document.createElement('canvas');
      coinCanvas.className = 'own-coins';
      coinCanvas.setAttribute('aria-hidden', 'true');
      coinCtx = coinCanvas.getContext ? coinCanvas.getContext('2d') : null;
    }
    if (coinCanvas.parentNode !== host) host.appendChild(coinCanvas);
  }

  function sizeCoinCanvas() {
    if (!coinCanvas) return;
    coinDpr = Math.min(2, window.devicePixelRatio || 1);
    var w = window.innerWidth, h = window.innerHeight;
    coinCanvas.width = Math.max(1, Math.round(w * coinDpr));
    coinCanvas.height = Math.max(1, Math.round(h * coinDpr));
    coinCanvas.style.width = w + 'px';
    coinCanvas.style.height = h + 'px';
  }

  function spawnCoins(kind, mult) {
    if (reduceMotion) return;
    ensureCoinCanvas();
    if (!coinCtx) return;
    sizeCoinCanvas();
    var w = window.innerWidth, h = window.innerHeight;
    var count, spawnMs, big, confetti, sideEach, sparksEach;
    if (kind === 'jackpot') { count = 120; spawnMs = 950; big = 0.36; confetti = true; sideEach = 34; sparksEach = 46; }
    else if (kind === 'three') {
      count = 16 + Math.min(48, mult * 5);
      spawnMs = 560; big = mult >= 5 ? 0.22 : 0.06; confetti = mult >= 5;
      sideEach = 12 + Math.min(22, mult * 3); sparksEach = 16 + Math.min(26, mult * 4);
    } else { count = 12; spawnMs = 420; big = 0; confetti = false; sideEach = 6; sparksEach = 10; }
    var coinColors = ['#ffdd86', '#ffd166', '#f5c451', '#ffb638', '#ffe9a8'];
    var sparkColors = ['#fff6d6', '#ffd76b', '#ffb638', '#9fe8ff', '#ffe9a8'];
    for (var i = 0; i < count; i++) {
      var isConf = confetti && Math.random() < 0.26;
      var isBig = !isConf && Math.random() < big;
      var r = isConf ? 5 + Math.random() * 4 : (isBig ? 16 + Math.random() * 9 : 8 + Math.random() * 6);
      coins.push({
        mode: 'rain',
        x: Math.random() * w,
        y: -24 - Math.random() * h * 0.4,
        vx: (Math.random() - 0.5) * w * 0.14,
        vy: (isConf ? 0.12 + Math.random() * 0.22 : 0.34 + Math.random() * 0.55) * h,
        g: (isConf ? 0.42 + Math.random() * 0.3 : 1.05 + Math.random() * 0.65) * h,
        r: r,
        angle: Math.random() * Math.PI * 2,
        spin: (Math.random() - 0.5) * 9,
        delay: Math.random() * spawnMs,
        life: 0,
        kind: isConf ? 'confetti' : (Math.random() < 0.16 ? 'star' : 'coin'),
        hue: 0,
        color: coinColors[Math.floor(Math.random() * coinColors.length)]
      });
    }
    /* Fuentes laterales: monedas y chispas saliendo de los costados de la máquina (como la portada) */
    var mr = null;
    try { mr = machineEl.getBoundingClientRect(); } catch (e) { mr = null; }
    if (mr && mr.width > 0) {
      for (var dir = -1; dir <= 1; dir += 2) {
        var originX = dir < 0 ? mr.left + mr.width * 0.05 : mr.right - mr.width * 0.05;
        var originY = mr.top + mr.height * 0.6;
        for (var s = 0; s < sideEach; s++) {
          var isStar = Math.random() < 0.18;
          var sideBig = Math.random() < big;
          coins.push({
            mode: 'side', dir: dir,
            x: originX + (Math.random() - 0.5) * 14,
            y: originY + (Math.random() - 0.5) * mr.height * 0.3,
            vx: dir * (0.1 + Math.random() * 0.4) * w,
            vy: -(0.16 + Math.random() * 0.62) * h,
            g: (1.2 + Math.random() * 0.6) * h,
            r: sideBig ? 15 + Math.random() * 8 : 7 + Math.random() * 6,
            angle: Math.random() * Math.PI * 2,
            spin: (Math.random() - 0.5) * 11,
            delay: Math.random() * 280,
            life: 0,
            kind: isStar ? 'star' : 'coin',
            hue: 0,
            color: coinColors[Math.floor(Math.random() * coinColors.length)]
          });
        }
        for (var p = 0; p < sparksEach; p++) {
          var ang = (dir < 0 ? Math.PI : 0) + (Math.random() - 0.5) * 1.9 - 0.22;
          var spd = (0.26 + Math.random() * 0.55) * h;
          coins.push({
            mode: 'side', dir: dir,
            x: originX + (Math.random() - 0.5) * 10,
            y: originY + (Math.random() - 0.5) * mr.height * 0.34,
            vx: Math.cos(ang) * spd * 1.15,
            vy: Math.sin(ang) * spd - 0.06 * h,
            g: (0.5 + Math.random() * 0.45) * h,
            r: 1.6 + Math.random() * 3.2,
            angle: 0,
            spin: 0,
            delay: Math.random() * 620,
            life: 0,
            ttl: 420 + Math.random() * 540,
            kind: 'spark',
            hue: 0,
            alpha: 1,
            color: sparkColors[Math.floor(Math.random() * sparkColors.length)]
          });
        }
      }
    }
    if (coinRaf == null) {
      coinLast = performance.now();
      coinRaf = requestAnimationFrame(coinTick);
    }
  }

  function drawStar(ctx, cx, cy, outer, inner, points) {
    ctx.beginPath();
    for (var i = 0; i < points * 2; i++) {
      var rad = i % 2 === 0 ? outer : inner;
      var a = -Math.PI / 2 + i * Math.PI / points;
      var px = cx + Math.cos(a) * rad;
      var py = cy + Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  function drawSpark(c) {
    var ctx = coinCtx;
    if (!ctx) return;
    var a = Math.max(0, Math.min(1, c.alpha == null ? 1 : c.alpha));
    if (a <= 0.01) return;
    var R = c.r * 3.4;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    var gl = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, R);
    gl.addColorStop(0, 'rgba(255, 255, 255, ' + (0.95 * a).toFixed(3) + ')');
    gl.addColorStop(0.3, c.color || '#ffe9a8');
    gl.addColorStop(1, 'rgba(255, 180, 50, 0)');
    ctx.globalAlpha = a;
    ctx.fillStyle = gl;
    ctx.beginPath();
    ctx.arc(c.x, c.y, R, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 250, 232, ' + (0.85 * a).toFixed(3) + ')';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(c.x - c.r * 2.6, c.y); ctx.lineTo(c.x + c.r * 2.6, c.y);
    ctx.moveTo(c.x, c.y - c.r * 2.6); ctx.lineTo(c.x, c.y + c.r * 2.6);
    ctx.stroke();
    ctx.restore();
  }

  function drawCoin(c) {
    var ctx = coinCtx;
    if (!ctx) return;
    if (c.kind === 'spark') { drawSpark(c); return; }
    if (c.kind === 'confetti') {
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate(c.angle);
      ctx.fillStyle = c.color;
      ctx.globalAlpha = 0.95;
      ctx.fillRect(-c.r * 1.5, -c.r * 0.55, c.r * 3, c.r * 1.1);
      ctx.restore();
      return;
    }
    var sx = Math.cos(c.angle);
    if (Math.abs(sx) < 0.14) sx = sx < 0 ? -0.14 : 0.14;
    var R = c.r;
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.scale(sx, 1);
    /* canto de la moneda (profundidad) */
    ctx.fillStyle = '#8a5208';
    ctx.beginPath(); ctx.arc(0, 0, R + Math.max(1, R * 0.08), 0, Math.PI * 2); ctx.fill();
    var grad = ctx.createRadialGradient(-R * 0.35, -R * 0.42, R * 0.1, 0, 0, R);
    if (c.kind === 'star') {
      grad.addColorStop(0, '#fffbe8'); grad.addColorStop(0.5, '#ffd76a'); grad.addColorStop(1, '#c98a14');
    } else {
      grad.addColorStop(0, '#fffbe2'); grad.addColorStop(0.36, '#ffd75e'); grad.addColorStop(0.74, '#f0a71e'); grad.addColorStop(1, '#a8650c');
    }
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(0, 0, R, 0, Math.PI * 2); ctx.fill();
    /* brillo especular */
    ctx.strokeStyle = 'rgba(255, 252, 235, 0.85)';
    ctx.lineWidth = Math.max(1, R * 0.12);
    ctx.beginPath(); ctx.arc(0, 0, R * 0.8, Math.PI * 1.08, Math.PI * 1.55); ctx.stroke();
    ctx.lineWidth = Math.max(1.3, R * 0.14);
    ctx.strokeStyle = 'rgba(255, 238, 170, 0.95)';
    ctx.beginPath(); ctx.arc(0, 0, R * 0.8, 0, Math.PI * 2); ctx.stroke();
    if (c.kind === 'star') {
      drawStar(ctx, 0, 0, R * 0.52, R * 0.22, 5);
      ctx.fillStyle = 'rgba(120, 72, 6, 0.9)';
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(255, 244, 200, 0.55)';
      ctx.font = '800 ' + Math.round(R * 1.2) + 'px Georgia, serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('$', 0, R * 0.1);
      ctx.fillStyle = 'rgba(104, 60, 4, 0.95)';
      ctx.fillText('$', 0, R * 0.07);
    }
    ctx.restore();
  }

  function coinTick(now) {
    coinRaf = null;
    if (!coinCtx) return;
    var dt = Math.min(0.05, Math.max(0.001, (now - coinLast) / 1000));
    coinLast = now;
    var w = window.innerWidth, h = window.innerHeight;
    coinCtx.setTransform(coinDpr, 0, 0, coinDpr, 0, 0);
    coinCtx.clearRect(0, 0, w, h);
    var keep = [];
    for (var i = 0; i < coins.length; i++) {
      var c = coins[i];
      c.life += dt * 1000;
      if (c.life < c.delay) { keep.push(c); continue; }
      var age = c.life - c.delay;
      if (c.kind === 'spark') {
        if (age > c.ttl) continue;
        c.alpha = Math.max(0, 1 - age / c.ttl);
        c.alpha *= 0.72 + 0.28 * Math.sin((age + c.r * 37) * 0.04);
      }
      c.vy += c.g * dt;
      c.vx *= (1 - 0.3 * dt);
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.angle += c.spin * dt;
      if (c.y > h + 80) continue;
      if (c.x < -90 || c.x > w + 90) continue;
      keep.push(c);
      if (c.kind === 'spark') drawSpark(c); else drawCoin(c);
    }
    coins = keep;
    if (coins.length) coinRaf = requestAnimationFrame(coinTick);
    else coinCtx.clearRect(0, 0, w, h);
  }

  function clearCoins() {
    coins = [];
    if (coinCtx && coinCanvas) {
      try { coinCtx.setTransform(1, 0, 0, 1, 0, 0); coinCtx.clearRect(0, 0, coinCanvas.width, coinCanvas.height); } catch (e) {}
    }
  }

  /* ==================================================================
     PANTALLA COMPLETA: API nativa o pseudo-FS (fallback iPhone Safari)
     ================================================================== */
  var fsPseudo = false;
  var fsPrevScroll = 0;
  function nativeFsAvailable() {
    return !!(stageEl && document.fullscreenEnabled && typeof stageEl.requestFullscreen === 'function');
  }
  function syncFsUi() {
    var nativeOn = !!document.fullscreenElement;
    var pseudoOn = fsPseudo && !nativeOn;
    var active = nativeOn || pseudoOn;
    document.body.classList.toggle('own-pseudo-fs', pseudoOn);
    document.body.classList.toggle('own-fs-on', active);
    for (var i = 0; i < fsBtns.length; i++) {
      var b = fsBtns[i];
      b.classList.toggle('is-on', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
      b.setAttribute('aria-label', active ? 'Salir de pantalla completa' : 'Pantalla completa');
      b.title = active ? 'Salir de pantalla completa' : 'Pantalla completa';
    }
    if (fsExitBtn) fsExitBtn.hidden = !pseudoOn;
    setTimeout(measureReels, 60);
  }
  function enterPseudoFs() {
    if (fsPseudo) return;
    fsPrevScroll = window.scrollY || window.pageYOffset || 0;
    fsPseudo = true;
    syncFsUi();
    try { window.scrollTo(0, 0); } catch (e) {}
  }
  function exitPseudoFs() {
    if (!fsPseudo) return;
    fsPseudo = false;
    syncFsUi();
    try { window.scrollTo(0, fsPrevScroll); } catch (e) {}
  }
  function toggleFullscreen() {
    if (!stageEl) return;
    if (document.fullscreenElement) {
      try { if (document.exitFullscreen) document.exitFullscreen(); } catch (e) {}
      return;
    }
    if (fsPseudo) { exitPseudoFs(); return; }
    if (nativeFsAvailable()) {
      try {
        var p = stageEl.requestFullscreen();
        if (p && typeof p.then === 'function') {
          p.then(function () { setTimeout(measureReels, 80); }, function () { enterPseudoFs(); });
        } else {
          setTimeout(measureReels, 80);
        }
        return;
      } catch (e) { /* cae al pseudo-fullscreen */ }
    }
    enterPseudoFs();
  }
  for (var fb = 0; fb < fsBtns.length; fb++) {
    fsBtns[fb].addEventListener('click', function () {
      Sound.unlock();
      Sound.click();
      toggleFullscreen();
    });
  }
  if (fsExitBtn) {
    fsExitBtn.addEventListener('click', function () {
      Sound.click();
      exitPseudoFs();
    });
  }
  document.addEventListener('fullscreenchange', function () {
    syncFsUi();
    setTimeout(measureReels, 120);
  });

  /* ==================================================================
     GIRO Y UI
     ================================================================== */
  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function setBusy(busy) {
    spinning = busy;
    btn.disabled = busy;
    input.disabled = busy;
    for (var i = 0; i < quickBtns.length; i++) quickBtns[i].disabled = busy;
    if (busy) {
      btn.setAttribute('aria-busy', 'true');
      btn.textContent = 'GIRANDO…';
      stageEl.classList.add('is-busy');
    } else {
      btn.removeAttribute('aria-busy');
      btn.textContent = 'GIRAR';
      stageEl.classList.remove('is-busy');
    }
  }

  function renderHistory() {
    historyEl.innerHTML = '';
    historyCount.textContent = history.length + ' de 10';
    if (!history.length) {
      var empty = document.createElement('li');
      empty.className = 'muted small own-history-empty';
      empty.textContent = 'Todavía no giraste en esta sesión.';
      historyEl.appendChild(empty);
      return;
    }
    history.forEach(function (h) {
      var li = document.createElement('li');
      li.className = 'own-history-item' + (h.winCents > 0 ? ' is-win' : '');
      var reelsSpan = document.createElement('span');
      reelsSpan.className = 'own-history-reels';
      h.reels.forEach(function (id) {
        var sym = SYMBOLS[id];
        var img = document.createElement('img');
        img.className = 'own-history-sym';
        img.src = sym ? sym.icon : '';
        img.alt = sym ? sym.name : '?';
        img.width = 22;
        img.height = 22;
        reelsSpan.appendChild(img);
      });
      var detail = document.createElement('span');
      detail.className = 'own-history-detail';
      var time = h.at.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      detail.textContent = 'Apuesta ' + money(h.betCents) + ' · ' +
        (h.winCents > 0 ? 'ganó ' + money(h.winCents) : 'sin premio') + ' · ' + time;
      li.appendChild(reelsSpan);
      li.appendChild(detail);
      historyEl.appendChild(li);
    });
  }

  function addHistory(p) {
    history.unshift({ reels: p.reels, betCents: p.betCents, winCents: p.winCents, at: new Date() });
    if (history.length > 10) history.length = 10;
    renderHistory();
  }

  function bumpBalance() {
    for (var i = 0; i < balanceEls.length; i++) {
      (function (el) {
        el.classList.remove('is-bump');
        void el.offsetWidth;
        el.classList.add('is-bump');
        setTimeout(function () { el.classList.remove('is-bump'); }, 700);
      })(balanceEls[i]);
    }
  }

  async function spin() {
    if (spinning) return;
    Sound.unlock();
    Sound.click();
    showError('');
    var betCents = parseBetToCents(input.value);
    if (betCents === null || betCents < MIN_BET || betCents > MAX_BET) {
      showError('Apuesta inválida: tiene que estar entre ' + money(MIN_BET) + ' y ' + money(MAX_BET) +
        ' (por ejemplo 0,10 o 5,00).');
      return;
    }

    setBusy(true);
    clearWinVisuals();
    clearCoins();
    resultEl.textContent = 'Girando…';
    Sound.spinStart();
    startReels();
    startRattle();

    var payload = null;
    var httpOk = false;
    try {
      var res = await fetch('/api/own-game/spin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ betCents: betCents })
      });
      httpOk = res.ok;
      try { payload = await res.json(); } catch (e) { payload = null; }
    } catch (e) {
      payload = { error: { code: 'NETWORK', message: 'No se pudo conectar con el servidor. Probá de nuevo.' } };
    }

    if (!httpOk || !payload || payload.error) {
      var fallback = [randId(), randId(), randId()];
      await stopReelsAt(fallback);
      stopRattle();
      paintReels(fallback);
      setBusy(false);
      if (payload && payload.error && Number.isInteger(payload.balanceCents)) setBalance(payload.balanceCents);
      var err = (payload && payload.error) || { code: 'ERROR', message: 'No se pudo completar el giro.' };
      var msg = err.code === 'INSUFFICIENT_FUNDS'
        ? 'Saldo insuficiente para esta apuesta.'
        : (err.message || 'No se pudo completar el giro.');
      showError(msg);
      resultEl.textContent = 'Sin giro.';
      return;
    }

    var reelsOut = payload.reels;
    await stopReelsAt(reelsOut);
    stopRattle();
    await delay(90);
    paintReels(reelsOut);
    setBalance(payload.balanceCents);

    var info = winInfo(payload);
    if (info.win) {
      showWinVisuals(info, payload);
      Sound.win(info.kind, info.mult);
      spawnCoins(info.kind, info.mult);
      bumpBalance();
    } else {
      resultEl.textContent = 'Sin premio esta vez. Probá de nuevo.';
    }
    addHistory(payload);
    setBusy(false);
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    spin();
  });

  for (var i = 0; i < quickBtns.length; i++) {
    quickBtns[i].addEventListener('click', function (ev) {
      Sound.unlock();
      Sound.click();
      var cents = Number(ev.currentTarget.dataset.cents);
      input.value = (cents / 100).toFixed(2);
      for (var j = 0; j < quickBtns.length; j++) {
        quickBtns[j].classList.toggle('is-active', quickBtns[j] === ev.currentTarget);
      }
      showError('');
    });
  }

  input.addEventListener('input', function () {
    for (var j = 0; j < quickBtns.length; j++) quickBtns[j].classList.remove('is-active');
  });

  renderHistory();
  syncFsUi();
})();
</script>`;
  return layout({ title: OWN_GAME_NAME, user, body, active: 'game', bodyClass: 'own-page' });
}

/* ------------------------------------------------------------------ */
/* Juego propio: Crash                                                */
/* ------------------------------------------------------------------ */

function pageCrash(user) {
  const cfgJson = JSON.stringify({
    minBet: CRASH_MIN_BET,
    maxBet: CRASH_MAX_BET,
    k: CRASH_MULTI_K,
    waitMs: CRASH_MULTI_WAIT_MS,
    crashedMs: CRASH_MULTI_CRASHED_MS,
  }).replaceAll('<', '\\u003c');
  const rtpPct = `${((1 - CRASH_HOUSE_EDGE) * 100).toFixed(0)} %`;
  const rtpShort = `${((1 - CRASH_HOUSE_EDGE) * 100).toFixed(0)}%`;
  const chipMoney = (cents) => `$${(cents / 100).toFixed(2).replace('.', ',')}`;
  const quickBets = [10, 50, 100, 500, 1000]
    .map(
      (c) =>
        `<button type="button" class="chip-btn quick-bet${c === 100 ? ' is-active' : ''}" data-cents="${c}" aria-pressed="${c === 100 ? 'true' : 'false'}">${chipMoney(c)}</button>`,
    )
    .join('');

  const body = `
  <div class="crash-shell">
  <section class="crash-arena" id="crash-arena" aria-label="Mesa de Crash multijugador">
    <div class="crash-screen" id="crash-screen" data-state="idle">
      <div class="crash-sky" aria-hidden="true">
        <span class="crash-sky-bg"></span>
        <span class="crash-sky-tint"></span>
        <span class="crash-nebula"></span>
        <span class="crash-stars crash-stars-a"></span>
        <span class="crash-stars crash-stars-b"></span>
        <span class="crash-stars crash-stars-c"></span>
      </div>
      <canvas id="crash-canvas" class="crash-canvas" aria-hidden="true"></canvas>
      <div class="crash-vignette" aria-hidden="true"></div>

      <div class="crash-pad" id="crash-pad" aria-hidden="true">
        <img class="crash-pad-img" src="/public/own-covers/crash-base-clean.png" alt="" draggable="false" decoding="async" />
        <span class="pad-led l1"></span><span class="pad-led l2"></span><span class="pad-led l3"></span><span class="pad-led l4"></span>
        <span class="pad-led l5"></span><span class="pad-led l6"></span><span class="pad-led l7"></span><span class="pad-led l8"></span>
        <span class="pad-puff p1"></span><span class="pad-puff p2"></span><span class="pad-puff p3"></span><span class="pad-puff p4"></span><span class="pad-puff p5"></span>
        <span class="pad-glow"></span>
      </div>

      <div class="crash-liftoff" id="crash-liftoff" aria-hidden="true">
        <span class="lift-puff lp1"></span><span class="lift-puff lp2"></span><span class="lift-puff lp3"></span>
        <span class="lift-puff lp4"></span><span class="lift-puff lp5"></span><span class="lift-puff lp6"></span>
        <span class="lift-fire"></span>
      </div>

      <div class="crash-auto-flag" id="crash-auto-flag" aria-hidden="true" hidden>
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 5h13l-3 4 3 4H5"/></svg>
        <span id="crash-auto-flag-label">AUTO 2.00×</span>
      </div>

      <div class="crash-headline" id="crash-headline" aria-hidden="true">ESPERANDO EL SIGUIENTE VUELO</div>
      <div class="crash-count" id="crash-count" aria-hidden="true"></div>

      <div class="crash-ship is-idle" id="crash-ship" aria-hidden="true">
        <img class="crash-ship-img" id="crash-ship-img" src="/public/own-covers/crash-ship-clean.png" alt="" draggable="false" decoding="async" />
        <span class="crash-flame"><i></i><i></i><i></i></span>
        <svg class="crash-ship-svg" viewBox="0 0 120 64" role="presentation" focusable="false">
          <defs>
            <linearGradient id="crHull" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#f8fafc"/><stop offset="45%" stop-color="#cbd5e1"/><stop offset="100%" stop-color="#64748b"/>
            </linearGradient>
            <linearGradient id="crWing" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#94a3b8"/><stop offset="100%" stop-color="#334155"/>
            </linearGradient>
            <linearGradient id="crGold" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#c9972b"/><stop offset="55%" stop-color="#ffe08a"/><stop offset="100%" stop-color="#f5c451"/>
            </linearGradient>
            <linearGradient id="crGlass" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#e0f2fe"/><stop offset="45%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#1d4ed8"/>
            </linearGradient>
          </defs>
          <path d="M52 30 L24 8 L40 10 L74 28 Z" fill="#475569"/>
          <path d="M52 30 L24 8 L29 12 L56 29 Z" fill="url(#crGold)" opacity="0.9"/>
          <path d="M52 34 L16 57 L35 57 L76 40 Z" fill="url(#crWing)"/>
          <path d="M52 34 L16 57 L21 57 L57 36 Z" fill="url(#crGold)"/>
          <rect x="6" y="25" width="14" height="14" rx="4" fill="#0f172a" stroke="#64748b" stroke-width="1.5"/>
          <rect x="6" y="28" width="4" height="8" rx="2" fill="#fdba74"/>
          <path d="M14 32 C 30 20, 62 18, 90 24 C 101 26.5, 110 29.5, 120 32 C 110 34.5, 101 37.5, 90 40 C 62 46, 30 44, 14 32 Z" fill="url(#crHull)" stroke="#0f172a" stroke-width="1" stroke-opacity="0.35"/>
          <path d="M22 35 C 42 43, 72 43, 98 36 C 76 45.5, 42 45, 22 35 Z" fill="#0f172a" opacity="0.45"/>
          <path d="M22 31 C 42 27, 68 26.5, 100 31 L 101 33.4 C 68 29.4, 42 30, 22 33.8 Z" fill="url(#crGold)"/>
          <path d="M62 23.6 C 72 20.4, 84 22, 91 28.2 C 83 29.4, 72 29.4, 64 27.4 Z" fill="url(#crGlass)" stroke="#0f172a" stroke-width="0.8" stroke-opacity="0.4"/>
          <path d="M68 23.2 C 74 22.2, 80 23.2, 85 25.8 C 79 25, 73 25, 68 25 Z" fill="#ffffff" opacity="0.7"/>
          <path d="M103 28.6 L120 32 L103 35.6 Z" fill="url(#crGold)"/>
          <path d="M42 31.5 l9 -0.6 M42 35 l9 0.8" stroke="#0f172a" stroke-width="1.3" stroke-linecap="round" opacity="0.45"/>
          <circle cx="33" cy="32" r="2.2" fill="#0f172a" opacity="0.55"/>
        </svg>
      </div>

      <div class="crash-boom" id="crash-boom" aria-hidden="true">
        <img class="crash-boom-img" id="crash-boom-img" src="/public/own-covers/crash-explosion-clean.png" alt="" draggable="false" decoding="async" />
        <span class="crash-boom-ring"></span>
        <span class="crash-boom-ring crash-boom-ring2"></span>
        <span class="crash-boom-core"></span>
        <svg class="crash-boom-burst" viewBox="0 0 100 100" width="150" height="150">
          <defs>
            <radialGradient id="crBoomG" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stop-color="#fffbeb"/><stop offset="35%" stop-color="#fde047"/><stop offset="68%" stop-color="#fb923c"/><stop offset="100%" stop-color="#ef4444" stop-opacity="0"/>
            </radialGradient>
          </defs>
          <path d="M50 3 L60 33 L89 16 L70 43 L97 50 L70 57 L89 84 L60 67 L50 97 L40 67 L11 84 L30 57 L3 50 L30 43 L11 16 L40 33 Z" fill="url(#crBoomG)" stroke="#fecaca" stroke-width="1.4" stroke-linejoin="round"/>
        </svg>
        <i class="crash-boom-spark s1"></i><i class="crash-boom-spark s2"></i><i class="crash-boom-spark s3"></i><i class="crash-boom-spark s4"></i><i class="crash-boom-spark s5"></i>
        <i class="crash-boom-spark s6"></i><i class="crash-boom-spark s7"></i><i class="crash-boom-spark s8"></i><i class="crash-boom-spark s9"></i><i class="crash-boom-spark s10"></i>
      </div>

      <div class="crash-flash" id="crash-flash" aria-hidden="true"></div>
      <span class="crash-offline" id="crash-offline" hidden>Reconectando con la sala…</span>

      <div class="crash-zenith" id="crash-zenith">
        <div class="crash-rays" aria-hidden="true"></div>
        <div class="crash-planet-big" aria-hidden="true"><span class="crash-planet-ring"></span><span class="crash-planet-body"></span></div>
        <div class="crash-overlay">
          <span class="crash-status" id="crash-status">Conectando…</span>
          <strong class="crash-mult" id="crash-mult">1.00×</strong>
          <span class="crash-sub" id="crash-sub">Cargando la sala…</span>
        </div>
      </div>

      <div class="crash-stage-info">
        <h1 class="crash-info-title"><img src="/public/own-covers/crash-title.webp" alt="${escapeHtml(CRASH_GAME_NAME)}" width="1376" height="768" /></h1>
        <span class="crash-info-aviso">${icon('shield')} Juego propio · usa tu saldo ficticio de la demo · RTP ${rtpShort}</span>
        <span class="crash-info-limits">Apuesta ${money(CRASH_MIN_BET)} – ${money(CRASH_MAX_BET)} · Ronda compartida · El servidor sortea el crash antes de arrancar</span>
      </div>

      <div class="crash-stage-tools" role="group" aria-label="Controles del escenario">
        <button type="button" class="crash-tool" id="crash-sound" aria-pressed="true" aria-label="Sonido del juego" title="Sonido">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 8.5a5 5 0 0 1 0 7"/><path d="M18.6 6a8.5 8.5 0 0 1 0 12"/></svg>
          <span class="crash-tool-slash" aria-hidden="true"></span>
        </button>
        <button type="button" class="crash-tool" id="crash-fair-tool" aria-expanded="false" aria-controls="crash-fair-pop" aria-label="Provably fair: verificar la ronda" title="Provably fair">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.4-2.9 8.2-7 9.5C7.9 19.2 5 15.4 5 11V6l7-3z"/><path d="M9 12l2.2 2.2L15.5 10"/></svg>
        </button>
        <button type="button" class="crash-tool" id="crash-help-btn" aria-expanded="false" aria-controls="crash-help" aria-label="Cómo jugar a Crash" title="Ayuda">
          <span class="crash-tool-glyph" aria-hidden="true">?</span>
        </button>
        <button type="button" class="crash-tool" id="crash-fullscreen" aria-pressed="false" aria-label="Pantalla completa" title="Pantalla completa">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5"/><path d="M15 4h5v5"/><path d="M20 15v5h-5"/><path d="M9 20H4v-5"/></svg>
        </button>
      </div>

      <div class="crash-help" id="crash-help" role="dialog" aria-label="Cómo jugar a Crash" hidden>
        <h3>Cómo jugar a Crash multijugador</h3>
        <ul>
          <li>Todos comparten la misma ronda. Mientras corre la cuenta regresiva (<strong>fase de apuestas</strong>) elegí el monto y tocá <strong>APOSTAR</strong>.</li>
          <li>Cuando la nave despega arranca la <strong>fase en vuelo</strong>: el multiplicador sube con el reloj del servidor. Tocá <strong>COBRAR</strong> antes del crash y ganás <code>apuesta × multiplicador</code>.</li>
          <li>El <strong>auto-cobro</strong> se ejecuta en el servidor al llegar al objetivo (1,01× a 1000×). Si activás los dos, cobra en el primero que se alcance.</li>
          <li><strong>Provably fair:</strong> antes de arrancar se publica el hash SHA-256 del seed; al crashear se revela la seed. Desde acá podés verificar el hash y el punto de crash.</li>
          <li>Si no apostaste, mirás la ronda igual. Los jugadores con etiqueta <em>demo</em> son bots de ambiente y no mueven el saldo real.</li>
        </ul>
      </div>

      <div class="crash-fairbar" id="crash-fairbar">
        <span id="crash-fair-text">Hash: —</span>
        <button type="button" class="crash-fair-link" id="crash-fair-btn" aria-expanded="false" aria-controls="crash-fair-pop">Provably fair</button>
      </div>

      <div class="crash-fair-pop" id="crash-fair-pop" role="dialog" aria-label="Provably fair de la ronda" hidden>
        <h3>Provably fair</h3>
        <dl class="crash-fair-list">
          <dt>Hash SHA-256 (compromiso público)</dt>
          <dd><code id="crash-fair-hash">—</code></dd>
          <dt>Seed (se revela al crashear)</dt>
          <dd><code id="crash-fair-seed">—</code></dd>
          <dt>Punto de crash</dt>
          <dd><strong id="crash-fair-cp">—</strong></dd>
        </dl>
        <button type="button" class="btn btn-primary btn-sm crash-fair-verify" id="crash-fair-verify-btn" disabled>Esperando la seed…</button>
        <p class="crash-fair-result" id="crash-fair-result" aria-live="polite"></p>
      </div>
    </div>

    <div class="crash-deck" id="crash-deck">
      <div class="crash-deck-grid">
        <div class="crash-panel crash-panel-auto" id="crash-auto-box">
          <div class="crash-panel-head">
            <h2>Auto-cobro</h2>
            <span class="muted small">Opcional · lo ejecuta el servidor</span>
          </div>
          <div class="crash-auto-row" id="crash-auto-row1">
            <label class="crash-auto-toggle">
              <input type="checkbox" id="crash-auto" />
              <span class="crash-switch" aria-hidden="true"></span>
              <span class="crash-auto-title">Cobrar automáticamente a</span>
            </label>
            <span class="own-bet-input crash-auto-field">
              <input id="crash-auto-target" inputmode="decimal" autocomplete="off" value="2.00" aria-label="Multiplicador objetivo de cobro automático" />
              <span class="own-bet-suffix" aria-hidden="true">×</span>
            </span>
          </div>
          <div class="crash-auto-row" id="crash-auto-row2">
            <label class="crash-auto-toggle">
              <input type="checkbox" id="crash-auto2" />
              <span class="crash-switch" aria-hidden="true"></span>
              <span class="crash-auto-title">Cobrar si llega antes a</span>
            </label>
            <span class="own-bet-input crash-auto-field">
              <input id="crash-auto-target2" inputmode="decimal" autocomplete="off" value="1.50" aria-label="Segundo multiplicador objetivo de cobro automático" />
              <span class="own-bet-suffix" aria-hidden="true">×</span>
            </span>
          </div>
          <p class="muted small crash-auto-hint" id="crash-auto-hint">Se cobra solo al llegar al objetivo. Si el crash llega antes, perdés la apuesta.</p>
        </div>

        <div class="crash-panel crash-panel-bet">
          <div class="crash-stats" role="group" aria-label="Resumen de la ronda">
            <div class="crash-stat">
              <span class="crash-stat-label">Saldo</span>
              <strong class="crash-stat-value" id="crash-saldo">${money(user.balance_cents)}</strong>
            </div>
            <div class="crash-stat">
              <span class="crash-stat-label">Ganancia potencial</span>
              <strong class="crash-stat-value" id="crash-potential">—</strong>
            </div>
            <div class="crash-stat">
              <span class="crash-stat-label">Última ganancia</span>
              <strong class="crash-stat-value" id="crash-last-win">—</strong>
            </div>
          </div>
          <form class="crash-bet-form" id="crash-form" novalidate>
            <div class="own-quick-wrap">
              <span class="filter-label">Monto de apuesta</span>
              <div class="own-quick" role="group" aria-label="Apuestas rápidas">${quickBets}</div>
            </div>
            <div class="own-bet-row">
              <label class="own-bet-label">
                <span class="field-label">Apuesta (USD)</span>
                <span class="own-bet-input">
                  <span class="own-bet-cur" aria-hidden="true">$</span>
                  <input id="crash-bet" name="bet" inputmode="decimal" autocomplete="off" value="1.00" aria-label="Monto de apuesta en USD" />
                </span>
              </label>
              <button class="btn btn-primary btn-spin crash-action" id="crash-action" type="submit">
                <span class="crash-action-main" id="crash-action-main">APOSTAR</span>
                <span class="crash-action-sub" id="crash-action-sub">${money(100)}</span>
              </button>
            </div>
          </form>
          <div class="alert alert-error own-error crash-error" id="crash-error" role="alert" hidden></div>
          <div class="own-result crash-result-inline" id="crash-result" role="status" aria-live="polite">Conectando con la sala…</div>
        </div>

        <div class="crash-panel crash-panel-side">
          <div class="crash-panel-head">
            <h2>Sala en vivo</h2>
            <span class="muted small" id="crash-live-count">0 apuestas</span>
          </div>
          <div class="crash-tabs" role="tablist" aria-label="Tablas de la sala">
            <button type="button" class="crash-tab is-active" id="crash-tab-live" role="tab" aria-selected="true" aria-controls="crash-pane-live">Jugadores</button>
            <button type="button" class="crash-tab" id="crash-tab-mine" role="tab" aria-selected="false" aria-controls="crash-pane-mine" tabindex="-1">Mis rondas</button>
          </div>
          <div class="crash-table-scroll" id="crash-pane-live" role="tabpanel" aria-labelledby="crash-tab-live">
            <table class="crash-table">
              <thead>
                <tr><th scope="col">Jugador</th><th scope="col">Apuesta</th><th scope="col">Mult.</th><th scope="col" class="ta-r">Premio</th></tr>
              </thead>
              <tbody id="crash-live">
                <tr><td colspan="4" class="crash-table-empty muted small">Esperando apuestas de la ronda…</td></tr>
              </tbody>
            </table>
          </div>
          <div class="crash-table-scroll" id="crash-pane-mine" role="tabpanel" aria-labelledby="crash-tab-mine" hidden>
            <table class="crash-table">
              <thead>
                <tr><th scope="col">Ronda</th><th scope="col">Apuesta</th><th scope="col">Mult.</th><th scope="col" class="ta-r">Premio</th></tr>
              </thead>
              <tbody id="crash-history">
                <tr><td colspan="4" class="crash-table-empty muted small">Todavía no jugaste ninguna ronda.</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <p class="crash-mobile-aviso">Juego propio · usa tu saldo ficticio de la demo · RTP ${rtpShort} · Apuesta ${money(CRASH_MIN_BET)} a ${money(CRASH_MAX_BET)}</p>
      <div class="crash-pills-wrap">
        <div class="crash-pills-head">
          <span class="filter-label">Últimos multiplicadores</span>
          <span class="muted small" id="crash-history-count">0 de 15</span>
        </div>
        <ul class="crash-pills" id="crash-pills" aria-label="Puntos de crash de las últimas rondas">
          <li class="muted small crash-pills-empty">Todavía no hay rondas terminadas.</li>
        </ul>
      </div>
    </div>
  </section>
  <button type="button" class="crash-fs-exit" id="crash-fs-exit" hidden aria-label="Salir de pantalla completa" title="Salir de pantalla completa">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <span>Salir</span>
  </button>
  </div>

  <details class="card crash-after">
    <summary>Cómo funciona la ronda compartida <span class="muted small">· RTP ≈ ${rtpPct}</span></summary>
    <div class="crash-after-body">
      <ul class="crash-rules">
        <li><strong>Ronda global para todos</strong> (un solo proceso): <strong>WAITING</strong> ${(CRASH_MULTI_WAIT_MS / 1000).toLocaleString('es-AR', { maximumFractionDigits: 2 })} s para apostar → <strong>RUNNING</strong> con <code>mult(t) = e^(${CRASH_MULTI_K}·t)</code> → <strong>CRASHED</strong> ${(CRASH_MULTI_CRASHED_MS / 1000).toLocaleString('es-AR', { maximumFractionDigits: 2 })} s → siguiente ronda.</li>
        <li>Una apuesta por jugador por ronda, entre ${money(CRASH_MIN_BET)} y ${money(CRASH_MAX_BET)}. El débito y el premio van por el wallet API firmado (HMAC) y quedan en el ledger.</li>
        <li>Si cobrás antes del crash ganás <code>apuesta × multiplicador</code> (lo calcula el servidor con su reloj); si el crash llega primero, perdés la apuesta. El auto-cobro (1,01× a 1000×) se ejecuta en el servidor.</li>
        <li><strong>Provably fair:</strong> cada ronda sortea una seed de 32 bytes; se publica <code>SHA-256(seed)</code> al crear la ronda y la seed se revela recién al crashear. El crash sale de <code>max(1,00; 0,99 / U)</code> con U derivado de la seed (house edge 1 %).</li>
        <li>Los jugadores con etiqueta <em>demo</em> son bots de ambiente: apuestan montos ficticios y no tocan el ledger. Si el server se reinicia en medio de una ronda, las apuestas pendientes se devuelven con rollback.</li>
      </ul>
      <p class="fineprint center">
        Apuesta mínima ${money(CRASH_MIN_BET)} · máxima ${money(CRASH_MAX_BET)} · punto de crash con RNG criptográfico y house edge 1 %.
        El cliente solo anima la nave y la curva: el multiplicador del cobro lo calcula el servidor con su propio reloj.
      </p>
    </div>
  </details>

<script>
(function () {
  var CFG = ${cfgJson};
  var MIN_BET = CFG.minBet;
  var MAX_BET = CFG.maxBet;
  var K = CFG.k;
  var WAIT_MS = CFG.waitMs;
  var CRASHED_MS = CFG.crashedMs;
  var CASH_FX_MS = 2400;
  var REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  var arenaEl = document.getElementById('crash-arena');
  var screenEl = document.getElementById('crash-screen');
  var canvas = document.getElementById('crash-canvas');
  var ctx = canvas.getContext('2d');
  var deckEl = document.getElementById('crash-deck');
  var zenithEl = document.getElementById('crash-zenith');
  var headlineEl = document.getElementById('crash-headline');
  var statusEl = document.getElementById('crash-status');
  var multEl = document.getElementById('crash-mult');
  var subEl = document.getElementById('crash-sub');
  var resultEl = document.getElementById('crash-result');
  var errorEl = document.getElementById('crash-error');
  var form = document.getElementById('crash-form');
  var input = document.getElementById('crash-bet');
  var btn = document.getElementById('crash-action');
  var btnMain = document.getElementById('crash-action-main');
  var btnSub = document.getElementById('crash-action-sub');
  var autoEl = document.getElementById('crash-auto');
  var auto2El = document.getElementById('crash-auto2');
  var autoRow1 = document.getElementById('crash-auto-row1');
  var autoRow2 = document.getElementById('crash-auto-row2');
  var autoTargetEl = document.getElementById('crash-auto-target');
  var autoTarget2El = document.getElementById('crash-auto-target2');
  var autoHintEl = document.getElementById('crash-auto-hint');
  var pillsEl = document.getElementById('crash-pills');
  var liveEl = document.getElementById('crash-live');
  var liveCountEl = document.getElementById('crash-live-count');
  var historyEl = document.getElementById('crash-history');
  var historyCount = document.getElementById('crash-history-count');
  var potentialEl = document.getElementById('crash-potential');
  var lastWinEl = document.getElementById('crash-last-win');
  var shipEl = document.getElementById('crash-ship');
  var shipImgEl = document.getElementById('crash-ship-img');
  var shipImgOk = false;
  // Pivote (centro del cuerpo del cohete) en coordenadas relativas del PNG 717x736,
  // y ángulo nativo del cohete (~-46°, apuntando arriba-derecha con la llama abajo-izquierda).
  var SHIP_PIVOT_U = 0.6151;
  var SHIP_PIVOT_V = 0.3913;
  var SHIP_IMG_TILT = 46;
  // Base de lanzamiento (crash-base-clean.png 878x717): pivote = centro de la plataforma.
  var BASE_ASPECT = 878 / 717;
  var BASE_PIVOT_V = 0.538;
  var lastPadW = 0;
  var boomEl = document.getElementById('crash-boom');
  var flashEl = document.getElementById('crash-flash');
  var padEl = document.getElementById('crash-pad');
  var boomImgEl = document.getElementById('crash-boom-img');
  var countEl = document.getElementById('crash-count');
  var flagEl = document.getElementById('crash-auto-flag');
  var flagLabelEl = document.getElementById('crash-auto-flag-label');
  var offlineEl = document.getElementById('crash-offline');
  var soundBtn = document.getElementById('crash-sound');
  var helpBtn = document.getElementById('crash-help-btn');
  var helpPop = document.getElementById('crash-help');
  var fsBtn = document.getElementById('crash-fullscreen');
  var fairToolBtn = document.getElementById('crash-fair-tool');
  var fairBtnEl = document.getElementById('crash-fair-btn');
  var fairBarEl = document.getElementById('crash-fairbar');
  var fairTextEl = document.getElementById('crash-fair-text');
  var fairPop = document.getElementById('crash-fair-pop');
  var fairHashEl = document.getElementById('crash-fair-hash');
  var fairSeedEl = document.getElementById('crash-fair-seed');
  var fairCpEl = document.getElementById('crash-fair-cp');
  var fairVerifyBtn = document.getElementById('crash-fair-verify-btn');
  var fairResultEl = document.getElementById('crash-fair-result');
  var tabLive = document.getElementById('crash-tab-live');
  var tabMine = document.getElementById('crash-tab-mine');
  var paneLive = document.getElementById('crash-pane-live');
  var paneMine = document.getElementById('crash-pane-mine');
  var balanceEls = [
    document.getElementById('crash-saldo'),
    document.getElementById('game-balance'),
    document.querySelector('.topbar .balance-pill strong')
  ].filter(Boolean);
  var quickBtns = Array.prototype.slice.call(document.querySelectorAll('.quick-bet'));
  var nebulaEl = document.querySelector('.crash-nebula');
  var starLayers = [
    { el: document.querySelector('.crash-stars-a'), tile: 180, factor: 1 },
    { el: document.querySelector('.crash-stars-b'), tile: 260, factor: 0.62 },
    { el: document.querySelector('.crash-stars-c'), tile: 420, factor: 0.4 }
  ];

  var state = 'connecting'; // waiting | running | crashed
  var connected = false;
  var round = null;
  var phaseEndsAt = 0;
  var clockOffset = 0;
  var seedInfo = null;
  var myBet = null;
  var liveBets = [];
  var pillsHistory = [];
  var myHistory = [];
  var autoState = { invalid: false, targets: [], min: null };
  var cashFx = null;
  var liveElapsedMs = 0;
  var liveMult = 1;
  var tickElapsed = 0;
  var lastTickPerf = 0;
  var betPending = false;
  var cashoutPending = false;
  var particles = [];
  var rafId = null;
  var lastFrame = 0;
  var emitAcc = 0;
  var travel = 0;
  var dashPhase = 0;
  var runStartPerf = 0;
  var boostTimer = null;
  var liftoffTimer = null;
  var landingTimer = null;
  var lastFinal = false;
  var lastCountText = '';
  var lastWakeAngle = 0;
  var TAKE_MS = 750;
  var shipW = 84, shipH = 45;
  var lastMultText = '';
  var lastPotText = '';
  var lastWinSet = false;
  var lastHead = null;
  var layoutInsets = { top: 190, bottom: 150 };
  var SOUND_KEY = 'fapex.crash.sound';
  var AUDIO_VOL = 0.5; // volumen general moderado (el master queda en 1/0 para el mute)
  var soundOn = true;
  try {
    if (window.localStorage && localStorage.getItem(SOUND_KEY) === 'off') soundOn = false;
  } catch (e) { /* almacenamiento opcional */ }
  var audioCtx = null;
  var masterGain = null; // master: 1 = sonido, 0 = silenciado
  var volumeGain = null;
  var sfxBus = null;
  var noiseBuf = null;
  var lastWaitSec = 0;
  var flight = null;
  var nextFlightPulse = 0;
  var nextFlightParam = 0;
  var ambient = null;
  var lastBotSound = 0;
  // Observabilidad (tests headless): eventos de sonido disparados y nodos WebAudio creados.
  var crashAudio = {
    events: {},
    nodes: 0,
    get ctx() { return audioCtx; },
    get master() { return masterGain; },
    get muted() { return !soundOn; },
    get loops() { return { flight: !!flight, ambient: !!ambient }; }
  };
  try { window.__crashAudio = crashAudio; } catch (e) { /* nada */ }
  var sse = null;

  var moneyFmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });
  function money(cents) { return moneyFmt.format(cents / 100); }

  function parseBetToCents(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(',', '.');
    var m = /^(\\d{1,6})(?:\\.(\\d{1,2}))?$/.exec(s);
    if (!m) return null;
    var frac = (m[2] || '').padEnd(2, '0');
    return Number(m[1]) * 100 + Number(frac);
  }

  function parseTargetInput(el) {
    var s = String(el.value == null ? '' : el.value).trim();
    var m = /^(\\d{1,4})(?:[.,](\\d{1,2}))?$/.exec(s);
    if (!m) return null;
    var frac = (m[2] || '').padEnd(2, '0');
    var t = Number(m[1]) + Number(frac) / 100;
    if (!isFinite(t) || t < 1.01 || t > 1000) return null;
    return t;
  }

  function setStat(el, text, cls) {
    if (!el) return;
    el.textContent = text;
    el.classList.remove('is-pos', 'is-neg', 'is-live');
    if (cls) el.classList.add(cls);
  }

  function setBalance(cents) {
    for (var i = 0; i < balanceEls.length; i++) {
      balanceEls[i].textContent = money(cents);
      if (balanceEls[i].dataset.balanceCents !== undefined) {
        balanceEls[i].dataset.balanceCents = String(cents);
      }
    }
  }

  function showError(message) {
    if (!message) {
      errorEl.hidden = true;
      errorEl.textContent = '';
      return;
    }
    errorEl.innerHTML = '';
    var ico = document.createElement('span');
    ico.className = 'alert-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = '${icon('alert').replaceAll("'", "\\'")}';
    var txt = document.createElement('span');
    txt.textContent = message;
    errorEl.appendChild(ico);
    errorEl.appendChild(txt);
    errorEl.hidden = false;
  }

  function setQuickDisabled(disabled) {
    for (var i = 0; i < quickBtns.length; i++) quickBtns[i].disabled = disabled;
  }

  function syncClock(serverNow) {
    if (typeof serverNow === 'number' && isFinite(serverNow)) {
      clockOffset = serverNow - Date.now();
    }
  }
  function nowServer() { return Date.now() + clockOffset; }
  function compactUI() { return window.innerWidth <= 760; }
  function waitingStatusText() {
    var n = round && round.roundNumber != null ? round.roundNumber : '';
    return compactUI() ? ('Ronda #' + n) : ('Esperando apuestas · Ronda #' + n);
  }
  function runningStatusText() {
    var n = round && round.roundNumber != null ? round.roundNumber : '';
    return compactUI() ? ('En vuelo · #' + n) : ('En vuelo · Ronda #' + n);
  }

  /* ---------- Sonido sintetizado (WebAudio, sin archivos externos) ----------
     Cadena: voces → sfxBus → compresor → volumeGain (volumen general) → masterGain (1/0)
     → destination. El AudioContext se crea recién con el primer gesto del usuario. */

  function audioCount(name) { crashAudio.events[name] = (crashAudio.events[name] || 0) + 1; }

  // Crea (o reanuda) el contexto. Se invoca SOLO desde gestos del usuario o al desmutear.
  function primeAudio() {
    if (!soundOn) return null;
    try {
      if (!audioCtx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        var ac = new AC();
        var bus = ac.createGain();
        bus.gain.value = 1;
        var comp = ac.createDynamicsCompressor();
        if (comp.threshold) {
          comp.threshold.value = -16;
          comp.knee.value = 22;
          comp.ratio.value = 8;
          comp.attack.value = 0.004;
          comp.release.value = 0.22;
        }
        var volNode = ac.createGain();
        volNode.gain.value = AUDIO_VOL;
        var master = ac.createGain();
        master.gain.value = 1;
        bus.connect(comp);
        comp.connect(volNode);
        volNode.connect(master);
        master.connect(ac.destination);
        audioCtx = ac;
        sfxBus = bus;
        volumeGain = volNode;
        masterGain = master;
        noiseBuf = null;
      }
      if (audioCtx.state === 'suspended') {
        var p = audioCtx.resume();
        if (p && p.catch) p.catch(function () {});
      }
      return audioCtx;
    } catch (e) {
      audioCtx = null; sfxBus = null; volumeGain = null; masterGain = null;
      return null;
    }
  }

  // ¿Hay audio utilizable ahora? Nunca crea el contexto (política de autoplay).
  function audioReady() {
    if (!soundOn || !audioCtx) return false;
    try {
      if (audioCtx.state === 'suspended') {
        var p = audioCtx.resume();
        if (p && p.catch) p.catch(function () {});
      }
      return audioCtx.state !== 'closed';
    } catch (e) { return false; }
  }

  // Master gain: 1 = sonido, 0 = silenciado (todo el audio pasa por acá).
  function setMaster(on) {
    if (!audioCtx || !masterGain) return;
    try {
      var t = audioCtx.currentTime;
      var g = masterGain.gain;
      var target = on ? 1 : 0;
      if (g.cancelScheduledValues) g.cancelScheduledValues(t);
      if (g.setValueAtTime && g.linearRampToValueAtTime) {
        g.setValueAtTime(g.value, t);
        g.linearRampToValueAtTime(target, t + 0.018);
      } else {
        g.value = target;
      }
    } catch (e) { try { masterGain.gain.value = on ? 1 : 0; } catch (e2) { /* opcional */ } }
  }

  function getNoise(ac) {
    if (noiseBuf && noiseBuf.sampleRate === ac.sampleRate) return noiseBuf;
    var len = Math.floor(ac.sampleRate * 2);
    var buf = ac.createBuffer(1, len, ac.sampleRate);
    var d = buf.getChannelData(0);
    for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    noiseBuf = buf;
    return buf;
  }

  // Oscilador con envolvente attack → hold → release. opts: { to, delay, attack, hold, lp, bus }
  function tone(freq, dur, type, vol, delay, opts) {
    if (!audioReady()) return null;
    var ac = audioCtx;
    opts = opts || {};
    try {
      var t0 = ac.currentTime + (delay || 0);
      var atk = Math.min(dur * 0.5, opts.attack != null ? opts.attack : 0.008);
      if (atk < 0.002) atk = 0.002;
      var peak = Math.max(0.0002, vol || 0.05);
      var o = ac.createOscillator();
      var g = ac.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(Math.max(20, freq), t0);
      if (opts.to) o.frequency.exponentialRampToValueAtTime(Math.max(20, opts.to), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(peak, t0 + atk);
      var hold = Math.max(0, Math.min(opts.hold || 0, dur - atk - 0.02));
      if (hold > 0) g.gain.setValueAtTime(peak, t0 + atk + hold);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g);
      if (opts.lp && typeof ac.createBiquadFilter === 'function') {
        var f = ac.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.setValueAtTime(opts.lp, t0);
        g.connect(f);
        f.connect(opts.bus || sfxBus || masterGain);
      } else {
        g.connect(opts.bus || sfxBus || masterGain);
      }
      o.start(t0);
      o.stop(t0 + dur + 0.05);
      crashAudio.nodes++;
      return o;
    } catch (e) { return null; }
  }

  // Ruido filtrado con barrido opcional. opts: { dur, vol, delay, type, f, f2, q, attack, bus }
  function noiseBurst(opts) {
    if (!audioReady()) return null;
    var ac = audioCtx;
    opts = opts || {};
    try {
      var t0 = ac.currentTime + (opts.delay || 0);
      var dur = opts.dur || 0.2;
      var atk = Math.min(dur * 0.5, opts.attack != null ? opts.attack : 0.005);
      if (atk < 0.002) atk = 0.002;
      var src = ac.createBufferSource();
      src.buffer = getNoise(ac);
      src.loop = true;
      var f = ac.createBiquadFilter();
      f.type = opts.type || 'lowpass';
      f.frequency.setValueAtTime(Math.max(20, opts.f || 1200), t0);
      if (opts.f2) f.frequency.exponentialRampToValueAtTime(Math.max(20, opts.f2), t0 + dur);
      f.Q.value = opts.q != null ? opts.q : 0.8;
      var g = ac.createGain();
      var vol = Math.max(0.0002, opts.vol || 0.08);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(vol, t0 + atk);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(f);
      f.connect(g);
      g.connect(opts.bus || sfxBus || masterGain);
      src.start(t0, Math.random() * 1.5);
      src.stop(t0 + dur + 0.05);
      crashAudio.nodes++;
      return { src: src, gain: g, filter: f };
    } catch (e) { return null; }
  }

  function blip(freq, dur, type, vol, delay) { return tone(freq, dur, type, vol, delay); }

  /* --- Espera: tick de reloj suave cada segundo --- */
  function soundWaitTick() {
    if (!audioReady()) return;
    audioCount('waitTick');
    tone(1250, 0.045, 'sine', 0.03, 0, { attack: 0.003 });
    tone(625, 0.055, 'triangle', 0.016, 0, { attack: 0.003 });
  }

  /* --- Últimos 3 segundos: beeps más marcados, suben hacia el despegue --- */
  function soundCountBeep(n) {
    if (!audioReady()) return;
    audioCount('countBeep');
    var step = Math.max(0, Math.min(2, 3 - Number(n))); // 3→0, 2→1, 1→2
    var f = 600 + step * 130;
    tone(f, 0.16, 'triangle', 0.085, 0, { attack: 0.006, hold: 0.05 });
    tone(f * 2, 0.1, 'sine', 0.03, 0, { attack: 0.006 });
    if (step >= 2) tone(f * 1.5, 0.2, 'sine', 0.045, 0.09, { attack: 0.008 });
  }

  /* --- Despegue: beeps de arranque + barrido de motor/ruido (~1,2 s) --- */
  function soundTakeoff() {
    if (!audioReady()) return;
    audioCount('takeoff');
    tone(440, 0.11, 'triangle', 0.075, 0, { attack: 0.008, hold: 0.04 });
    tone(660, 0.11, 'triangle', 0.078, 0.085, { attack: 0.008, hold: 0.04 });
    tone(990, 0.26, 'triangle', 0.07, 0.17, { attack: 0.012, to: 1320 });
    tone(495, 0.26, 'sine', 0.045, 0.17, { attack: 0.012, to: 660 });
    noiseBurst({ dur: 1.15, vol: 0.13, f: 170, f2: 1900, type: 'bandpass', q: 0.7, attack: 0.32 });
    noiseBurst({ dur: 1.0, vol: 0.09, f: 90, f2: 480, type: 'lowpass', attack: 0.2 });
    tone(44, 1.2, 'sawtooth', 0.1, 0, { to: 128, attack: 0.18, lp: 420 });
    tone(66, 1.2, 'triangle', 0.06, 0.2, { to: 180, attack: 0.16 });
  }

  /* --- Vuelo: lecho de motor + soplo de aire + pulsos que se aceleran con el multiplicador --- */
  function startFlightAudio() {
    if (!soundOn || !audioCtx || flight || audioCtx.state === 'closed') return;
    var ac = audioCtx;
    try {
      var t = ac.currentTime;
      var o1 = ac.createOscillator();
      o1.type = 'sawtooth';
      o1.frequency.value = 56;
      var o2 = ac.createOscillator();
      o2.type = 'triangle';
      o2.frequency.value = 84;
      var lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 260;
      lp.Q.value = 0.9;
      var eg = ac.createGain();
      eg.gain.setValueAtTime(0.0001, t);
      eg.gain.exponentialRampToValueAtTime(0.045, t + 0.35);
      o1.connect(lp); o2.connect(lp); lp.connect(eg); eg.connect(sfxBus);
      o1.start(t); o2.start(t);
      var nsrc = ac.createBufferSource();
      nsrc.buffer = getNoise(ac);
      nsrc.loop = true;
      var nf = ac.createBiquadFilter();
      nf.type = 'bandpass';
      nf.frequency.value = 240;
      nf.Q.value = 0.55;
      var ng = ac.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.exponentialRampToValueAtTime(0.028, t + 0.45);
      nsrc.connect(nf); nf.connect(ng); ng.connect(sfxBus);
      nsrc.start(t, Math.random());
      crashAudio.nodes += 5;
      flight = { o1: o1, o2: o2, lp: lp, eg: eg, nsrc: nsrc, nf: nf, ng: ng };
      nextFlightPulse = 0;
      nextFlightParam = 0;
    } catch (e) { flight = null; }
  }

  function stopFlightAudio(fade) {
    nextFlightPulse = 0;
    nextFlightParam = 0;
    if (!flight) return;
    var f = flight;
    flight = null;
    try {
      var ac = audioCtx;
      if (ac && fade !== false) {
        var t = ac.currentTime;
        try { f.eg.gain.cancelScheduledValues(t); f.eg.gain.setTargetAtTime(0.0001, t, 0.03); } catch (e) {}
        try { f.ng.gain.cancelScheduledValues(t); f.ng.gain.setTargetAtTime(0.0001, t, 0.03); } catch (e) {}
        f.o1.stop(t + 0.2); f.o2.stop(t + 0.2); f.nsrc.stop(t + 0.2);
      } else {
        f.o1.stop(); f.o2.stop(); f.nsrc.stop();
      }
    } catch (e) { /* ya detenidos */ }
  }

  // Se llama desde el rAF (liviano): ajusta el motor y dispara pulsos según liveMult.
  function stepFlightAudio(nowP) {
    if (state !== 'running' || !soundOn || !audioCtx || document.hidden) {
      if (flight) stopFlightAudio();
      return;
    }
    if (!flight) startFlightAudio();
    if (!flight) return;
    var mult = liveMult > 1 ? liveMult : 1;
    var tension = Math.min(1, Math.max(0, Math.log(mult) / Math.log(8))); // 1×→0, 8×→1
    try {
      if (nowP >= nextFlightParam) {
        nextFlightParam = nowP + 110;
        var t = audioCtx.currentTime;
        flight.o1.frequency.setTargetAtTime(56 + 20 * tension, t, 0.12);
        flight.o2.frequency.setTargetAtTime(84 + 34 * tension, t, 0.12);
        flight.lp.frequency.setTargetAtTime(250 + 480 * tension, t, 0.12);
        flight.eg.gain.setTargetAtTime(0.042 + 0.03 * tension, t, 0.12);
        flight.nf.frequency.setTargetAtTime(240 + 560 * tension, t, 0.12);
        flight.ng.gain.setTargetAtTime(0.026 + 0.026 * tension, t, 0.12);
      }
      if (!nextFlightPulse) nextFlightPulse = nowP + 80;
      if (nowP >= nextFlightPulse) {
        var interval = 0.62 - 0.47 * tension; // 0,62 s a 1× → 0,15 s a 8×
        nextFlightPulse = nowP + interval * 1000;
        var freq = 250 + 230 * tension;
        audioCount('flightPulse');
        tone(freq, 0.075, 'sine', 0.038 + 0.012 * tension, 0, { attack: 0.008 });
        tone(freq * 1.5, 0.06, 'triangle', 0.016 + 0.006 * tension, 0, { attack: 0.008 });
      }
    } catch (e) { /* audio opcional */ }
  }

  /* --- Ambiente: murmullo suave de la sala mientras se apuesta --- */
  function startAmbientAudio() {
    if (!soundOn || !audioCtx || ambient || audioCtx.state === 'closed') return;
    var ac = audioCtx;
    try {
      var t = ac.currentTime;
      var src = ac.createBufferSource();
      src.buffer = getNoise(ac);
      src.loop = true;
      var f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 420;
      f.Q.value = 0.6;
      var g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.02, t + 0.7);
      var lfo = ac.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = 0.33;
      var lg = ac.createGain();
      lg.gain.value = 0.006;
      lfo.connect(lg); lg.connect(g.gain);
      lfo.start(t);
      src.connect(f); f.connect(g); g.connect(sfxBus);
      src.start(t, Math.random());
      crashAudio.nodes += 4;
      ambient = { src: src, f: f, g: g, lfo: lfo, lg: lg };
    } catch (e) { ambient = null; }
  }

  function stopAmbientAudio() {
    if (!ambient) return;
    var a = ambient;
    ambient = null;
    try {
      var ac = audioCtx;
      var t = ac ? ac.currentTime : 0;
      if (ac) {
        try { a.g.gain.cancelScheduledValues(t); a.g.gain.setTargetAtTime(0.0001, t, 0.05); } catch (e) {}
        try { a.lg.gain.setTargetAtTime(0.0001, t, 0.04); } catch (e) {}
      }
      a.src.stop(t + 0.25);
      a.lfo.stop(t + 0.25);
    } catch (e) { /* ya detenidos */ }
  }

  function stepAmbientAudio() {
    if (state === 'waiting' && round && connected && soundOn && audioCtx && !document.hidden) {
      if (!ambient) startAmbientAudio();
    } else if (ambient) {
      stopAmbientAudio();
    }
  }

  // Sonidos muy suaves de la sala (bots): no compiten con los propios.
  function soundBotBet() {
    if (!audioReady()) return;
    var nowP = performance.now();
    if (nowP - lastBotSound < 170) return;
    lastBotSound = nowP;
    audioCount('botBet');
    tone(360 + Math.random() * 260, 0.055, 'triangle', 0.016, 0, { attack: 0.004 });
  }
  function soundBotCash() {
    if (!audioReady()) return;
    var nowP = performance.now();
    if (nowP - lastBotSound < 260) return;
    lastBotSound = nowP;
    audioCount('botCash');
    tone(1560, 0.07, 'sine', 0.016, 0, { attack: 0.004 });
    tone(2080, 0.09, 'sine', 0.014, 0.05, { attack: 0.004 });
  }

  /* --- Apuesta: click de ficha, confirmación y "quitar" --- */
  function soundChip() {
    if (!audioReady()) return;
    audioCount('chip');
    noiseBurst({ dur: 0.028, vol: 0.035, type: 'highpass', f: 2600, attack: 0.002 });
    tone(940, 0.05, 'triangle', 0.035, 0, { attack: 0.003 });
  }
  function soundBet() {
    if (!audioReady()) return;
    audioCount('bet');
    noiseBurst({ dur: 0.03, vol: 0.045, type: 'highpass', f: 2200, attack: 0.002 });
    tone(587, 0.08, 'triangle', 0.065, 0, { attack: 0.006, hold: 0.02 });
    tone(880, 0.15, 'triangle', 0.065, 0.065, { attack: 0.006, hold: 0.03 });
    tone(1174.7, 0.18, 'sine', 0.028, 0.07, { attack: 0.006 });
  }
  function soundUnbet() {
    if (!audioReady()) return;
    audioCount('unbet');
    tone(520, 0.07, 'triangle', 0.045, 0, { attack: 0.004, to: 360 });
    noiseBurst({ dur: 0.025, vol: 0.025, type: 'highpass', f: 1800, attack: 0.002, delay: 0.01 });
  }

  /* --- Cobro: "cha-ching" + monedas --- */
  function soundCash() {
    if (!audioReady()) return;
    audioCount('cashout');
    // "cha": campanita brillante
    tone(1318.5, 0.11, 'sine', 0.09, 0, { attack: 0.004 });
    tone(1975.5, 0.14, 'triangle', 0.04, 0.008, { attack: 0.004 });
    noiseBurst({ dur: 0.09, vol: 0.03, type: 'highpass', f: 5200, attack: 0.004, delay: 0.005 });
    // "ching": notas cristalinas + monedas cayendo
    tone(1661.2, 0.24, 'sine', 0.085, 0.075, { attack: 0.004 });
    tone(2217.5, 0.22, 'sine', 0.045, 0.075, { attack: 0.004 });
    tone(3322.4, 0.16, 'sine', 0.022, 0.08, { attack: 0.004 });
    noiseBurst({ dur: 0.14, vol: 0.035, type: 'highpass', f: 6000, attack: 0.004, delay: 0.075 });
    var coins = [2637, 3136, 2349, 3520, 2794, 3951];
    for (var i = 0; i < coins.length; i++) {
      tone(coins[i], 0.07, 'sine', 0.028, 0.14 + i * 0.042 + Math.random() * 0.02, { attack: 0.004 });
    }
  }

  /* --- Explosión: boom grave + ruido + escombros --- */
  function soundCrash() {
    if (!audioReady()) return;
    audioCount('crash');
    stopFlightAudio(false);
    stopAmbientAudio();
    tone(120, 0.95, 'sine', 0.34, 0, { attack: 0.005, to: 30 });
    tone(68, 0.7, 'triangle', 0.17, 0, { attack: 0.006, to: 26 });
    tone(220, 0.45, 'sawtooth', 0.05, 0, { attack: 0.006, to: 42, lp: 600 });
    noiseBurst({ dur: 0.85, vol: 0.22, type: 'lowpass', f: 1800, f2: 90, q: 0.9, attack: 0.004 });
    noiseBurst({ dur: 0.5, vol: 0.06, type: 'bandpass', f: 3200, f2: 500, q: 0.8, attack: 0.004, delay: 0.02 });
    for (var i = 0; i < 5; i++) {
      noiseBurst({ dur: 0.08 + Math.random() * 0.08, vol: 0.035, type: 'bandpass', f: 900 + Math.random() * 1800, q: 1.6, attack: 0.004, delay: 0.18 + i * 0.085 + Math.random() * 0.04 });
    }
  }

  /* --- Botón de sonido: master gain 0/1, estado visible y preferencia persistente --- */
  function refreshSoundUi() {
    if (!soundBtn) return;
    soundBtn.classList.toggle('is-muted', !soundOn);
    soundBtn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
    soundBtn.setAttribute('aria-label', soundOn ? 'Silenciar sonidos del juego' : 'Activar sonidos del juego');
    soundBtn.title = soundOn ? 'Sonido activado · clic para silenciar' : 'Sonido silenciado · clic para activar';
  }

  function setSoundOn(on) {
    soundOn = !!on;
    try { if (window.localStorage) localStorage.setItem(SOUND_KEY, soundOn ? 'on' : 'off'); } catch (e) { /* opcional */ }
    refreshSoundUi();
    if (soundOn) {
      primeAudio();
      setMaster(true);
      audioCount('unmute');
      tone(660, 0.09, 'sine', 0.05, 0.02, { attack: 0.005 });
      tone(990, 0.12, 'sine', 0.04, 0.09, { attack: 0.005 });
    } else {
      audioCount('mute');
      stopFlightAudio(true);
      stopAmbientAudio();
      setMaster(false);
    }
  }

  // Primer gesto (pointer/tecla/click/touch): habilita el AudioContext si el sonido está activo.
  function onFirstGesture() {
    if (!soundOn) return;
    primeAudio();
  }

  /* ---------- Colores del multiplicador (gris → dorado → naranja → rojo) ---------- */

  function hexToRgb(h) {
    return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  }
  var COLOR_STOPS = [[1, '#cbd5e1'], [1.5, '#ffd166'], [2.6, '#fb923c'], [5, '#f87171'], [9, '#ef4444']].map(function (s) {
    return [s[0], hexToRgb(s[1])];
  });
  var GREEN_RGB = [74, 222, 128];
  var RED_RGB = [239, 68, 68];
  var SLATE_RGB = [148, 163, 184];

  function multRgb(m) {
    if (!(m > 1)) m = 1;
    var last = COLOR_STOPS[COLOR_STOPS.length - 1];
    if (m >= last[0]) return last[1];
    for (var i = 1; i < COLOR_STOPS.length; i++) {
      if (m <= COLOR_STOPS[i][0]) {
        var a = COLOR_STOPS[i - 1], b = COLOR_STOPS[i];
        var t = (m - a[0]) / (b[0] - a[0]);
        return [
          Math.round(a[1][0] + (b[1][0] - a[1][0]) * t),
          Math.round(a[1][1] + (b[1][1] - a[1][1]) * t),
          Math.round(a[1][2] + (b[1][2] - a[1][2]) * t)
        ];
      }
    }
    return last[1];
  }
  function rgbCss(c, a) {
    if (a === undefined) return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')';
    return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
  }
  function applyMultColor(m) {
    var rgb = multRgb(m);
    multEl.style.color = rgbCss(rgb);
    multEl.style.setProperty('--mc-glow', rgbCss(rgb, 0.6));
  }

  /* ---------- Auto-cobro: dos objetivos, gana el menor activado ---------- */

  function computeAutoState() {
    var targets = [];
    var invalid = false;
    if (autoEl.checked) {
      var t1 = parseTargetInput(autoTargetEl);
      if (t1 === null) invalid = true; else targets.push(t1);
    }
    if (auto2El.checked) {
      var t2 = parseTargetInput(autoTarget2El);
      if (t2 === null) invalid = true; else targets.push(t2);
    }
    var min = targets.length ? Math.min.apply(null, targets) : null;
    autoState = { invalid: invalid, targets: targets, min: min };
    autoRow1.classList.toggle('is-on', !!autoEl.checked && parseTargetInput(autoTargetEl) !== null);
    autoRow2.classList.toggle('is-on', !!auto2El.checked && parseTargetInput(autoTarget2El) !== null);
    autoTargetEl.classList.toggle('is-invalid', !!autoEl.checked && parseTargetInput(autoTargetEl) === null);
    autoTarget2El.classList.toggle('is-invalid', !!auto2El.checked && parseTargetInput(autoTarget2El) === null);
    autoTargetEl.setAttribute('aria-invalid', autoEl.checked && parseTargetInput(autoTargetEl) === null ? 'true' : 'false');
    autoTarget2El.setAttribute('aria-invalid', auto2El.checked && parseTargetInput(autoTarget2El) === null ? 'true' : 'false');
    if (invalid) {
      autoHintEl.textContent = 'Objetivo inválido: tiene que estar entre 1,01× y 1000× (por ejemplo 1,50×).';
    } else if (min === null) {
      autoHintEl.textContent = 'Se cobra solo al llegar al objetivo. Si el crash llega antes, perdés la apuesta.';
    } else if (targets.length === 1) {
      autoHintEl.textContent = 'El servidor cobra automáticamente al llegar a ' + min.toFixed(2) + '×. Si el crash llega antes, perdés la apuesta.';
    } else {
      autoHintEl.textContent = 'Con los dos activados se cobra en el primero que se alcance: ' + min.toFixed(2) + '×.';
    }
    flagLabelEl.textContent = min === null ? 'AUTO —' : 'AUTO ' + min.toFixed(2) + '×';
  }

  function autoLocked() {
    return state !== 'waiting' || !!myBet || betPending;
  }

  function syncAutoLock() {
    var locked = autoLocked();
    autoEl.disabled = locked;
    auto2El.disabled = locked;
    autoTargetEl.disabled = locked;
    autoTarget2El.disabled = locked;
    autoRow1.classList.toggle('is-locked', locked);
    autoRow2.classList.toggle('is-locked', locked);
  }

  function activeAutoX100() {
    if (myBet && myBet.status === 'placed' && (state === 'waiting' || state === 'running') && myBet.autoCashoutX100 != null) {
      return Number(myBet.autoCashoutX100);
    }
    if (state === 'waiting' && !myBet && autoState.min !== null) return Math.round(autoState.min * 100);
    return null;
  }

  /* ---------- Botón principal y estados ---------- */

  function updateActionButton() {
    var canBet = state === 'waiting' && !myBet && !betPending && connected;
    var canCash = state === 'running' && !!myBet && myBet.status === 'placed' && !cashoutPending;
    btn.classList.toggle('is-cashout', state === 'running' && !!myBet && myBet.status === 'placed');
    if (state === 'waiting') {
      if (myBet) {
        btnMain.textContent = 'APOSTADO';
        btnSub.textContent = money(myBet.betCents);
        btn.disabled = true;
      } else if (!connected) {
        btnMain.textContent = 'CONECTANDO…';
        btnSub.textContent = 'Esperá un instante';
        btn.disabled = true;
      } else {
        btnMain.textContent = betPending ? 'APOSTANDO…' : 'APOSTAR';
        var c = parseBetToCents(input.value);
        btnSub.textContent = c === null ? 'Monto inválido' : money(c);
        btn.disabled = !!betPending;
      }
      input.disabled = !canBet;
      setQuickDisabled(!canBet);
    } else if (state === 'running') {
      if (myBet && myBet.status === 'placed') {
        btnMain.textContent = cashoutPending ? 'COBRANDO…' : 'COBRAR';
        if (!cashoutPending && !cashFx) {
          var pot = money(Math.round(myBet.betCents * liveMult));
          btnSub.textContent = pot;
          lastPotText = pot;
        }
        btn.disabled = !!cashoutPending;
      } else if (myBet && myBet.status === 'cashed_out') {
        btnMain.textContent = 'COBRADO';
        btnSub.textContent = '+' + money(myBet.payoutCents || 0);
        btn.disabled = true;
      } else if (myBet && myBet.status === 'lost') {
        btnMain.textContent = 'PERDISTE';
        btnSub.textContent = '−' + money(myBet.betCents);
        btn.disabled = true;
      } else {
        btnMain.textContent = 'MIRANDO';
        btnSub.textContent = 'Sin apuesta';
        btn.disabled = true;
      }
      input.disabled = true;
      setQuickDisabled(true);
    } else if (state === 'crashed') {
      if (myBet && myBet.status === 'cashed_out') {
        btnMain.textContent = 'COBRADO';
        btnSub.textContent = '+' + money(myBet.payoutCents || 0);
      } else if (myBet) {
        btnMain.textContent = 'EXPLOTÓ';
        btnSub.textContent = '−' + money(myBet.betCents);
      } else {
        btnMain.textContent = 'CRASHED';
        btnSub.textContent = 'Sin apuesta';
      }
      btn.disabled = true;
      input.disabled = true;
      setQuickDisabled(true);
    } else {
      btnMain.textContent = 'CONECTANDO…';
      btnSub.textContent = 'Cargando sala';
      btn.disabled = true;
      input.disabled = true;
      setQuickDisabled(true);
    }
    syncAutoLock();
    void canCash;
  }

  /* ---------- Escenario: geometría, curva, nave, partículas ---------- */

  function measureLayout() {
    var sr = screenEl.getBoundingClientRect();
    if (!(sr.height > 0)) return;
    var zr = zenithEl.getBoundingClientRect();
    var dr = deckEl.getBoundingClientRect();
    var top = zr.height > 0 ? zr.bottom - sr.top + 34 : 112;
    top = Math.max(92, Math.min(top, sr.height * 0.4));
    var bottom = sr.bottom - dr.top;
    if (!(bottom > 0)) bottom = 0;
    bottom = Math.max(0, Math.min(bottom, sr.height * 0.45));
    layoutInsets.top = Math.round(top);
    layoutInsets.bottom = Math.round(bottom);
  }

  // Geometría compacta: la nave (con la base debajo en WAITING) se centra en el alto
  // disponible entre el cénit (multiplicador) y el borde inferior del escenario.
  // El HUD va fuera del escenario, así que nada tapa la base ni el contador.
  function getGeom(w, h) {
    var bottomLimit = h - 6;
    var topLimit = layoutInsets.top;
    var shipBase = shipH * 0.5;
    var minHy = topLimit + shipH * 0.5;
    var deckYMax = minHy + shipBase;
    var baseBelowMax = Math.max(16, bottomLimit - deckYMax);
    var baseW = Math.min(w * 0.64, shipW * 1.85, (baseBelowMax / (1 - BASE_PIVOT_V)) * BASE_ASPECT);
    baseW = Math.max(Math.min(w * 0.46, shipW * 1.2), baseW);
    var baseH = baseW / BASE_ASPECT;
    var baseBelow = baseH * (1 - BASE_PIVOT_V);
    var assembly = shipH * 0.42 + shipBase + baseBelow;
    var region = bottomLimit - topLimit;
    var anchorY = topLimit + Math.max(0, (region - assembly) / 2) + shipH * 0.42;
    anchorY = Math.max(topLimit + shipH * 0.42, Math.min(anchorY, bottomLimit - shipBase - baseBelow));
    var deckY = anchorY + shipBase;
    return { w: w, h: h, padL: 16, bottomLimit: bottomLimit, topLimit: topLimit, baseW: baseW, baseH: baseH, deckY: deckY, anchorY: anchorY };
  }

  function resizeCanvas() {
    measureLayout();
    var rect = canvas.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = Math.max(1, Math.round(rect.width * dpr));
    var h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    shipW = shipEl.offsetWidth || 84;
    shipH = shipEl.offsetHeight || 45;
    if (boomImgEl) boomImgEl.style.width = Math.round(shipW * 2.5) + 'px';
    lastHead = drawScene(0);
  }

  function emitTrail(x, y, angle, count, mode) {
    if (REDUCED) return;
    var palettes = {
      cash: ['134,239,172', '74,222,128', '255,241,180', '255,255,255'],
      boom: ['255,241,180', '253,186,116', '248,113,113', '255,255,255']
    };
    var cur = state === 'running' ? (cashFx ? GREEN_RGB : multRgb(liveMult)) : (state === 'crashed' ? RED_RGB : [253, 230, 138]);
    for (var i = 0; i < count; i++) {
      var spark = mode === 'cash' || mode === 'boom';
      var dir = angle + Math.PI + (Math.random() - 0.5) * (spark ? Math.PI * 2 : 1.0);
      var speed = spark ? (mode === 'boom' ? 90 + Math.random() * 340 : 60 + Math.random() * 200) : 22 + Math.random() * 62;
      var col;
      if (mode === 'cash') col = palettes.cash[(Math.random() * palettes.cash.length) | 0];
      else if (mode === 'boom') col = palettes.boom[(Math.random() * palettes.boom.length) | 0];
      else col = cur[0] + ',' + cur[1] + ',' + cur[2];
      particles.push({
        x: x + (Math.random() - 0.5) * 8,
        y: y + (Math.random() - 0.5) * 8,
        vx: Math.cos(dir) * speed,
        vy: Math.sin(dir) * speed,
        life: 0,
        max: spark ? 0.55 + Math.random() * 0.55 : 0.4 + Math.random() * 0.4,
        size: spark ? 1.4 + Math.random() * 2.2 : 0.9 + Math.random() * 1.8,
        col: col,
        gravity: mode === 'boom' ? 80 : 0,
        drag: spark ? 1.6 : 2.6
      });
    }
    if (particles.length > 280) particles.splice(0, particles.length - 280);
  }

  function stepParticles(dt) {
    for (var i = particles.length - 1; i >= 0; i--) {
      var p = particles[i];
      p.life += dt;
      if (p.life >= p.max) { particles.splice(i, 1); continue; }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      var drag = Math.exp(-p.drag * dt);
      p.vx *= drag;
      p.vy *= drag;
      p.vy += p.gravity * dt;
    }
  }

  function takeoffEase(nowP) {
    if (state !== 'running' || !round) return 0;
    var p = Math.max(0, Math.min(1, (nowP - runStartPerf) / TAKE_MS));
    return p * p * (3 - 2 * p);
  }

  function wakeBezier(t, T, C1, C2, H) {
    var mt = 1 - t;
    var a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
    return [a * T.x + b * C1.x + c * C2.x + d * H.x, a * T.y + b * C1.y + c * C2.y + d * H.y];
  }

  function emitPadSparks(x, y, count, hot) {
    if (REDUCED) return;
    var palette = hot ? ['255,241,180', '253,186,116', '251,146,60', '255,255,255'] : ['253,224,71', '251,146,60', '255,237,213'];
    for (var i = 0; i < count; i++) {
      var dir = Math.PI * 0.5 + (Math.random() - 0.5) * 1.9;
      var speed = (hot ? 60 : 34) + Math.random() * (hot ? 150 : 80);
      particles.push({
        x: x + (Math.random() - 0.5) * shipW * 0.42,
        y: y + (Math.random() - 0.5) * 10,
        vx: Math.cos(dir) * speed * 0.8,
        vy: Math.abs(Math.sin(dir)) * speed * 0.9 - 26,
        life: 0,
        max: 0.35 + Math.random() * 0.45,
        size: 1 + Math.random() * 1.9,
        col: palette[(Math.random() * palette.length) | 0],
        gravity: 140,
        drag: 1.4
      });
    }
    if (particles.length > 280) particles.splice(0, particles.length - 280);
  }

  function drawScene(dt) {
    var w = canvas.clientWidth;
    var h = canvas.clientHeight;
    if (!w || !h) return null;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var g = getGeom(w, h);
    var nowP = performance.now();
    var ease = takeoffEase(nowP);
    var waiting = state === 'waiting' || state === 'connecting' || !round;

    // Nave: anclada en el centro (46% de altura). En WAITING descansa sobre la base con un
    // rumble leve que crece en los últimos segundos; al despegar sale hacia arriba y luego
    // queda centrada mientras el avance lo dan las estrellas y la estela.
    var driftX = (REDUCED || waiting) ? 0 : (Math.sin(nowP / 1250) * 0.026 + Math.sin(nowP / 2100) * 0.011) * w;
    var bobY = (REDUCED || waiting) ? 0 : (Math.sin(nowP / 430) * 3.2 + Math.sin(nowP / 900) * 1.3) * ease;
    var rumbleX = 0, rumbleY = 0, closeness = 0;
    if (waiting && !REDUCED) {
      var remainR = Math.max(0, phaseEndsAt - nowServer());
      closeness = remainR <= 3000 ? Math.max(0, 1 - remainR / 3000) : 0;
      var amp = 0.45 + 2.7 * closeness;
      rumbleX = (Math.sin(nowP / 17) * 0.6 + Math.sin(nowP / 11.3) * 0.4) * amp;
      rumbleY = Math.cos(nowP / 13.7) * 0.55 * amp;
    }
    var lift = 0;
    if (state === 'running') {
      var liftAmp = Math.min(44, h * 0.14);
      lift = -liftAmp * Math.sin(Math.PI * ease) * (0.35 + 0.65 * ease);
    }
    var hx = w * 0.5 + driftX + rumbleX;
    var hy = g.anchorY + bobY + lift + rumbleY;

    var tiltDeg, scale;
    if (state === 'running') {
      tiltDeg = -26 + 8 * (1 - ease) + (REDUCED ? 0 : Math.sin(nowP / 700) * 3 * (0.3 + 0.7 * ease));
      scale = 0.92 + 0.08 * ease + 0.075 * Math.sin(Math.PI * ease);
    } else if (state === 'crashed') {
      tiltDeg = -26;
      scale = 1;
    } else {
      tiltDeg = -18 + (REDUCED ? 0 : Math.sin(nowP / 800) * 1.8) - closeness * 2.5;
      scale = 0.92 + (REDUCED ? 0 : Math.sin(nowP / 140) * 0.015 * closeness);
    }
    var tiltRad = (tiltDeg * Math.PI) / 180;
    var attachBack = shipW * 0.34 * scale;
    var ax = hx - Math.cos(tiltRad) * attachBack;
    var ay = hy - Math.sin(tiltRad) * attachBack;

    // Base de lanzamiento debajo de la nave durante WAITING (se desvanece por CSS al pasar a RUNNING).
    if (padEl) {
      var pw = Math.round(g.baseW);
      if (pw !== lastPadW) {
        lastPadW = pw;
        padEl.style.width = pw + 'px';
      }
      padEl.style.transform = 'translate(' + (w * 0.5 - g.baseW / 2).toFixed(1) + 'px,' + (g.deckY - g.baseH * BASE_PIVOT_V).toFixed(1) + 'px)';
    }

    if (!waiting) {
      // Estela curva: sale de abajo-izquierda y llega por detrás de la nave.
      var len;
      if (state === 'running') len = (0.3 + 0.7 * (1 - Math.exp(-Math.max(0, liveElapsedMs) / 1900))) * (0.8 + 0.2 * ease);
      else len = 1;
      var dxL = Math.max(26, ax - (g.padL + 2)) * len;
      var dyL = Math.max(18, g.bottomLimit - ay) * len;
      var T = { x: ax - dxL, y: ay + dyL };
      var C1 = { x: ax - dxL * 0.46, y: ay + dyL * 0.97 };
      var C2 = { x: ax - dxL * 0.15, y: ay + dyL * 0.58 };
      var H = { x: ax, y: ay };
      var wakeAngle = Math.atan2(ay - T.y, ax - T.x);
      lastWakeAngle = wakeAngle;

      var rgb;
      if (state === 'running') rgb = cashFx ? GREEN_RGB : multRgb(liveMult);
      else rgb = RED_RGB;

      var pts = [];
      var N = 44;
      for (var k = 0; k <= N; k++) pts.push(wakeBezier(k / N, T, C1, C2, H));

      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      var grad = ctx.createLinearGradient(T.x, T.y, H.x, H.y);
      grad.addColorStop(0, rgbCss(rgb, 0));
      grad.addColorStop(0.3, rgbCss(rgb, 0.4));
      grad.addColorStop(1, rgbCss(rgb, 0.96));
      ctx.shadowColor = rgbCss(rgb, 0.9);
      ctx.shadowBlur = state === 'crashed' ? 28 : 16 + 8 * Math.min(1, Math.max(0, liveMult - 1) / 2);
      ctx.strokeStyle = grad;
      ctx.lineWidth = state === 'crashed' ? 5.2 : 4.6;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (var p = 1; p < pts.length; p++) ctx.lineTo(pts[p][0], pts[p][1]);
      ctx.stroke();
      ctx.restore();

      // Puntitos de flujo: viajan de la nave hacia la cola (sensación de avance).
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.setLineDash([2.5, 15]);
      ctx.lineDashOffset = state === 'running' ? dashPhase : 0;
      ctx.strokeStyle = 'rgba(255,255,255,0.62)';
      ctx.lineWidth = 5.2;
      ctx.shadowColor = rgbCss(rgb, 0.9);
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (var q = 1; q < pts.length; q++) ctx.lineTo(pts[q][0], pts[q][1]);
      ctx.stroke();
      ctx.restore();

      if (state === 'running' && dt > 0) {
        emitAcc += dt;
        while (emitAcc > 0.035) {
          emitAcc -= 0.035;
          emitTrail(ax, ay, wakeAngle, 1, 'trail');
        }
      }

      if (state === 'running') {
        ctx.save();
        ctx.shadowColor = rgbCss(rgb, 0.95);
        ctx.shadowBlur = 24;
        ctx.fillStyle = '#fff7df';
        ctx.beginPath();
        ctx.arc(ax, ay, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    } else if (dt > 0 && round) {
      // Chispas del propulsor sobre la base: más cantidad en los últimos 3 segundos.
      emitAcc += dt;
      var rate = 0.055 - 0.03 * closeness;
      while (emitAcc > rate) {
        emitAcc -= rate;
        emitPadSparks(hx - shipW * 0.1, hy + shipH * 0.38, 1, closeness > 0.35);
      }
    }

    for (var i = 0; i < particles.length; i++) {
      var part = particles[i];
      var a = Math.max(0, 1 - part.life / part.max);
      ctx.fillStyle = 'rgba(' + part.col + ',' + (a * 0.9).toFixed(3) + ')';
      ctx.beginPath();
      ctx.arc(part.x, part.y, part.size * (0.45 + 0.55 * a), 0, Math.PI * 2);
      ctx.fill();
    }

    // Nave: si el sprite chroma-key cargó se usa la imagen (cohete 3D con su propia llama,
    // ya inclinado ~-46°); si no, queda el SVG propio con llama CSS como fallback.
    var ox = shipImgOk ? shipW * SHIP_PIVOT_U : shipW * 0.5;
    var oy = shipImgOk ? shipH * SHIP_PIVOT_V : shipH * 0.5;
    var rotOut = tiltDeg + (shipImgOk ? SHIP_IMG_TILT : 0);
    shipEl.style.transform = 'translate(' + (hx - ox).toFixed(1) + 'px,' + (hy - oy).toFixed(1) + 'px) rotate(' + rotOut.toFixed(1) + 'deg) scale(' + scale.toFixed(3) + ')';

    return { x: hx, y: hy, angle: lastWakeAngle };
  }

  /* ---------- Provably fair (barra + popover + verificación WebCrypto) ---------- */

  function updateFairbar() {
    if (state === 'crashed' && seedInfo && seedInfo.seed) {
      var s = String(seedInfo.seed);
      fairTextEl.textContent = 'Seed revelada: ' + s.slice(0, 10) + '…' + s.slice(-6);
      fairBtnEl.textContent = 'Verificar';
    } else if (round && round.seedHash) {
      var h = String(round.seedHash);
      fairTextEl.textContent = 'Hash: ' + h.slice(0, 10) + '…' + h.slice(-6) + ' · seed oculta hasta el crash';
      fairBtnEl.textContent = 'Provably fair';
    } else {
      fairTextEl.textContent = 'Conectando con la sala…';
      fairBtnEl.textContent = 'Provably fair';
    }
  }

  function updateFairPop() {
    if (!fairPop || fairPop.hidden) return;
    var hash = (seedInfo && seedInfo.seedHash) || (round && round.seedHash) || '';
    var seed = seedInfo && seedInfo.seed ? String(seedInfo.seed) : '';
    fairHashEl.textContent = hash || '—';
    fairSeedEl.textContent = seed || 'Se revela cuando la ronda crashea (antes solo se publica su hash).';
    fairCpEl.textContent = seedInfo && seedInfo.crashPoint ? Number(seedInfo.crashPoint).toFixed(2) + '×' : '—';
    var hasSeed = !!seed && !!hash;
    fairVerifyBtn.disabled = !hasSeed;
    fairVerifyBtn.textContent = hasSeed ? 'Verificar ahora' : 'Esperando la seed…';
    if (!hasSeed) {
      fairResultEl.dataset.forRound = '';
      fairResultEl.textContent = 'Mientras la ronda está viva solo se publica el hash SHA-256 del seed.';
      fairResultEl.className = 'crash-fair-result';
    } else if (fairResultEl.dataset.forRound !== seed) {
      fairResultEl.textContent = 'Tocá "Verificar ahora" para comprobar el hash y el punto de crash.';
      fairResultEl.className = 'crash-fair-result';
    }
  }

  async function verifyFair() {
    if (!seedInfo || !seedInfo.seed) return;
    var seed = String(seedInfo.seed);
    var hash = String(seedInfo.seedHash || (round && round.seedHash) || '');
    fairResultEl.dataset.forRound = seed;
    fairResultEl.textContent = 'Verificando…';
    fairResultEl.className = 'crash-fair-result';
    try {
      var enc = new TextEncoder().encode(seed);
      var digestBuf = await crypto.subtle.digest('SHA-256', enc);
      var bytes = new Uint8Array(digestBuf);
      var hex = '';
      for (var i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
      var hashOk = hex === hash.toLowerCase();
      var u = (bytes[0] * 0x10000000000 + bytes[1] * 0x100000000 + bytes[2] * 0x1000000 + bytes[3] * 0x10000 + bytes[4] * 0x100 + bytes[5] + 1) / 281474976710656;
      var cp = Math.round(Math.max(1, 0.99 / u) * 100) / 100;
      var cpOk = Math.abs(cp - Number(seedInfo.crashPoint)) < 1e-9;
      if (hashOk && cpOk) {
        fairResultEl.textContent = '✓ Verificado: SHA-256(seed) coincide con el hash publicado y el crash ' + cp.toFixed(2) + '× surge de la seed.';
        fairResultEl.className = 'crash-fair-result is-ok';
      } else {
        fairResultEl.textContent = '✗ No coincide: hash ' + (hashOk ? 'OK' : 'distinto') + ' · crash calculado ' + cp.toFixed(2) + '× vs publicado ' + Number(seedInfo.crashPoint).toFixed(2) + '×.';
        fairResultEl.className = 'crash-fair-result is-bad';
      }
    } catch (e) {
      fairResultEl.textContent = 'No se pudo verificar en este navegador (WebCrypto no disponible). Hash publicado: ' + hash;
      fairResultEl.className = 'crash-fair-result';
    }
  }

  function toggleFairPop(open) {
    var next = typeof open === 'boolean' ? open : fairPop.hidden;
    fairPop.hidden = !next;
    fairToolBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
    fairBtnEl.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (next) {
      if (!helpPop.hidden) closeHelp();
      updateFairPop();
      if (seedInfo && seedInfo.seed) verifyFair();
    }
  }

  /* ---------- Fases y transiciones visuales ---------- */

  function clearEndFx() {
    if (boostTimer) { clearTimeout(boostTimer); boostTimer = null; }
    if (liftoffTimer) { clearTimeout(liftoffTimer); liftoffTimer = null; }
    if (landingTimer) { clearTimeout(landingTimer); landingTimer = null; }
    shipEl.classList.remove('is-gone', 'is-cashed', 'is-idle', 'is-boost', 'is-landing');
    boomEl.classList.remove('is-active');
    flashEl.classList.remove('flash-crash', 'flash-cash');
    screenEl.removeAttribute('data-mine');
    screenEl.classList.remove('is-final', 'is-liftoff');
    lastFinal = false;
    lastCountText = '';
    countEl.classList.remove('is-pop', 'is-go');
    countEl.textContent = '';
  }

  function enterWaiting() {
    state = 'waiting';
    screenEl.dataset.state = 'idle';
    seedInfo = null;
    cashFx = null;
    particles = [];
    emitAcc = 0;
    lastMultText = '';
    lastPotText = '';
    lastWaitSec = 0;
    clearEndFx();
    shipEl.classList.add('is-idle');
    // La nave aterriza/aparece de nuevo sobre la base al arrancar la espera.
    void shipEl.offsetWidth;
    shipEl.classList.add('is-landing');
    landingTimer = setTimeout(function () {
      landingTimer = null;
      shipEl.classList.remove('is-landing');
    }, 950);
    lastMultText = '';
    statusEl.textContent = round ? waitingStatusText() : 'Esperando apuestas';
    subEl.textContent = 'Para el despegue · apostá ahora';
    multEl.classList.remove('is-crash', 'is-cash');
    multEl.classList.add('is-countdown');
    multEl.style.color = '#fde68a';
    multEl.style.setProperty('--mc-glow', 'rgba(253, 230, 138, 0.45)');
    statusEl.textContent = round ? waitingStatusText() : 'Esperando apuestas';
    headlineEl.textContent = 'ESPERANDO EL SIGUIENTE VUELO';
    subEl.textContent = 'Para el despegue · apostá ahora';
    setStat(potentialEl, '—', '');
    if (myBet) {
      resultEl.classList.remove('is-win', 'is-lost');
      resultEl.textContent = 'Tu apuesta de ' + money(myBet.betCents) + ' está puesta' + (myBet.autoCashoutX100 != null ? ' · auto-cobro ' + (Number(myBet.autoCashoutX100) / 100).toFixed(2) + '×' : '') + '. Esperando el despegue.';
    } else if (!resultEl.textContent || resultEl.textContent === 'Conectando con la sala…' || resultEl.textContent === 'Ronda en vuelo…') {
      resultEl.textContent = 'Elegí tu apuesta y tocá APOSTAR antes del despegue.';
    }
    updateActionButton();
    renderLive();
    updateFairbar();
    updateFairPop();
  }

  function enterRunning(resetTick) {
    state = 'running';
    screenEl.dataset.state = 'running';
    screenEl.classList.remove('is-final');
    lastFinal = false;
    lastCountText = '';
    if (!resetTick) {
      countEl.classList.remove('is-go', 'is-pop');
      countEl.textContent = '';
      screenEl.classList.remove('is-liftoff');
    }
    cashFx = null;
    particles = [];
    emitAcc = 0;
    clearEndFx();
    shipEl.classList.remove('is-idle');
    lastMultText = '';
    lastPotText = '';
    seedInfo = null;
    if (resetTick) {
      // Arranque armónico: ease-in de ~750 ms (nave, llama y estrellas).
      lastTickPerf = performance.now();
      runStartPerf = performance.now();
      shipEl.classList.add('is-boost');
      if (boostTimer) clearTimeout(boostTimer);
      boostTimer = setTimeout(function () {
        boostTimer = null;
        if (state === 'running') shipEl.classList.remove('is-boost');
      }, TAKE_MS + 150);
      // Cartel ¡DESPEGUE! + burst de llama sobre la base.
      countEl.textContent = '¡DESPEGUE!';
      countEl.classList.remove('is-pop');
      countEl.classList.add('is-go');
      screenEl.classList.add('is-liftoff');
      if (liftoffTimer) clearTimeout(liftoffTimer);
      liftoffTimer = setTimeout(function () {
        liftoffTimer = null;
        screenEl.classList.remove('is-liftoff');
        if (state === 'running') { countEl.classList.remove('is-go'); countEl.textContent = ''; }
      }, 950);
      if (!REDUCED && lastHead) emitTrail(lastHead.x, lastHead.y + shipH * 0.3, 0, 26, 'boom');
      // Beeps de arranque + barrido de motor/ruido; el lecho de vuelo sigue en stepFlightAudio.
      soundTakeoff();
      lastWaitSec = 0;
      startFlightAudio();
    } else {
      runStartPerf = performance.now() - 5000;
      shipEl.classList.remove('is-boost');
    }
    headlineEl.textContent = 'EN VUELO';
    statusEl.textContent = round ? runningStatusText() : 'En vuelo';
    subEl.textContent = myBet && myBet.status === 'placed' ? 'Cobro actual: ' + money(myBet.betCents) : 'Modo espectador · la ronda sigue';
    if (!myBet) {
      resultEl.classList.remove('is-win', 'is-lost');
      resultEl.textContent = 'Estás mirando la ronda · no apostaste en este vuelo.';
    } else if (myBet.status === 'placed') {
      resultEl.textContent = 'Ronda en vuelo…';
      setStat(potentialEl, money(myBet.betCents), 'is-live');
    }
    updateActionButton();
    renderLive();
    updateFairbar();
    updateFairPop();
  }

  function applyCrashed(d) {
    if (state === 'crashed' && round && Number(round.roundId) === Number(d.roundId)) return;
    if (!d || d.crashPoint == null) return;
    state = 'crashed';
    if (!round || Number(round.roundId) !== Number(d.roundId)) {
      round = { roundId: Number(d.roundId), roundNumber: Number(d.roundNumber), seedHash: d.seedHash };
    }
    screenEl.dataset.state = 'lost';
    cashFx = null;
    seedInfo = { seed: d.seed, seedHash: d.seedHash || (round && round.seedHash), crashPoint: Number(d.crashPoint) };
    if (Array.isArray(d.bets)) liveBets = d.bets;
    if (Array.isArray(d.history)) { pillsHistory = d.history; renderPills(); }
    if (myBet && myBet.status === 'placed') myBet.status = 'lost';
    var cp = Number(d.crashPoint);
    var cpTxt = cp.toFixed(2);
    multEl.classList.remove('is-cash', 'is-countdown');
    multEl.classList.add('is-crash');
    multEl.textContent = 'CRASHED @ ' + cpTxt + '×';
    multEl.style.color = '#ffe4e6';
    multEl.style.setProperty('--mc-glow', 'rgba(239, 68, 68, 0.7)');
    lastMultText = '';
    statusEl.textContent = '¡Crash!';
    headlineEl.textContent = 'CRASH';
    subEl.textContent = 'El multiplicador explotó en ' + cpTxt + '×';
    if (myBet && myBet.status === 'cashed_out') {
      var m = myBet.cashoutMult != null ? Number(myBet.cashoutMult) : Number(myBet.cashoutMultX100) / 100;
      resultEl.classList.remove('is-lost');
      resultEl.classList.add('is-win');
      resultEl.textContent = 'Cobraste a ' + m.toFixed(2) + '× · la ronda explotó en ' + cpTxt + '×.';
    } else if (myBet) {
      resultEl.classList.remove('is-win');
      resultEl.classList.add('is-lost');
      resultEl.textContent = 'CRASHED @ ' + cpTxt + '× · perdiste ' + money(myBet.betCents) + '.';
      setStat(potentialEl, money(0), 'is-neg');
      setStat(lastWinEl, '−' + money(myBet.betCents), 'is-neg');
      lastWinSet = true;
    } else {
      resultEl.classList.remove('is-win', 'is-lost');
      resultEl.textContent = 'CRASHED @ ' + cpTxt + '× · estabas mirando la ronda.';
      setStat(potentialEl, '—', '');
    }
    clearEndFx();
    shipEl.classList.remove('is-idle', 'is-cashed');
    shipEl.classList.add('is-gone');
    var hp = drawScene(0);
    if (hp) {
      boomEl.style.transform = 'translate(' + Math.round(hp.x) + 'px,' + Math.round(hp.y) + 'px)';
      flashEl.style.setProperty('--fx', Math.round((hp.x / (canvas.clientWidth || 1)) * 100) + '%');
      flashEl.style.setProperty('--fy', Math.round((hp.y / (canvas.clientHeight || 1)) * 100) + '%');
      emitTrail(hp.x, hp.y, 0, 46, 'boom');
    }
    void flashEl.offsetWidth;
    void boomEl.offsetWidth;
    flashEl.classList.add('flash-crash');
    boomEl.classList.add('is-active');
    soundCrash();
    updateActionButton();
    renderLive();
    updateFairbar();
    updateFairPop();
  }

  function handleMyCashout(d) {
    var bid = Number(d.betId);
    if (cashFx && Number(cashFx.betId) === bid) return;
    if (state !== 'running') return;
    var mult = Number(d.multiplier);
    var win = Number(d.winCents);
    var betC = Number(d.betCents);
    cashFx = { betId: bid, until: performance.now() + CASH_FX_MS, mult: mult, winCents: win, betCents: betC };
    multEl.classList.remove('is-crash', 'is-countdown');
    multEl.classList.add('is-cash');
    multEl.textContent = 'COBRO A ' + mult.toFixed(2) + '× · +' + money(win);
    multEl.style.color = '#bbf7d0';
    multEl.style.setProperty('--mc-glow', 'rgba(74, 222, 128, 0.65)');
    lastMultText = '';
    statusEl.textContent = '¡Cobraste!';
    headlineEl.textContent = '¡COBRADO!';
    subEl.textContent = 'Ganaste ' + money(win) + ' · apuesta ' + money(betC);
    resultEl.classList.remove('is-lost');
    resultEl.classList.add('is-win');
    resultEl.textContent = 'Cobraste a ' + mult.toFixed(2) + '× · ganaste ' + money(win) + '.';
    setStat(potentialEl, money(win), 'is-pos');
    setStat(lastWinEl, '+' + money(win), 'is-pos');
    lastWinSet = true;
    shipEl.classList.remove('is-gone', 'is-idle');
    shipEl.classList.add('is-cashed');
    screenEl.dataset.mine = 'cashed';
    flashEl.classList.remove('flash-crash', 'flash-cash');
    void flashEl.offsetWidth;
    var hp = lastHead || drawScene(0);
    if (hp) {
      flashEl.style.setProperty('--fx', Math.round((hp.x / (canvas.clientWidth || 1)) * 100) + '%');
      flashEl.style.setProperty('--fy', Math.round((hp.y / (canvas.clientHeight || 1)) * 100) + '%');
      emitTrail(hp.x, hp.y, hp.angle || 0, 30, 'cash');
    }
    flashEl.classList.add('flash-cash');
    soundCash();
    updateActionButton();
    renderLive();
  }

  function endCashFx() {
    cashFx = null;
    screenEl.removeAttribute('data-mine');
    if (state === 'running') {
      shipEl.classList.remove('is-cashed');
      multEl.classList.remove('is-cash');
      lastMultText = '';
      headlineEl.textContent = 'EN VUELO';
      statusEl.textContent = round ? runningStatusText() : 'En vuelo';
      subEl.textContent = myBet && myBet.status === 'placed'
        ? 'Cobro actual: ' + money(Math.round(myBet.betCents * liveMult))
        : (myBet && myBet.status === 'cashed_out' ? 'Ya cobraste · mirando la ronda' : 'Modo espectador · la ronda sigue');
      updateActionButton();
    }
  }

  /* ---------- Snapshot y eventos SSE ---------- */

  function applySnapshot(s) {
    if (!s) return;
    syncClock(s.serverNow);
    if (typeof s.k === 'number' && s.k > 0) K = s.k;
    if (typeof s.waitMs === 'number' && s.waitMs > 0) WAIT_MS = s.waitMs;
    if (typeof s.crashedMs === 'number' && s.crashedMs > 0) CRASHED_MS = s.crashedMs;
    if (typeof s.balanceCents === 'number') setBalance(s.balanceCents);
    if (Array.isArray(s.history)) { pillsHistory = s.history; renderPills(); }
    if (Array.isArray(s.myHistory)) {
      myHistory = s.myHistory;
      if (!lastWinSet && myHistory.length) reflectLastWin(myHistory[0]);
      renderMyHistory();
    }
    phaseEndsAt = Number(s.phaseEndsAt) || 0;
    var prevRoundId = round ? Number(round.roundId) : null;
    myBet = s.myBet || null;
    liveBets = Array.isArray(s.bets) ? s.bets : [];
    round = s.round || null;
    var roundChanged = Number(s.roundId) !== prevRoundId;
    if (s.phase === 'running') {
      seedInfo = null;
      tickElapsed = Number(s.elapsedMs) || 0;
      lastTickPerf = performance.now();
      if (state !== 'running' || roundChanged) enterRunning(false);
    } else if (s.phase === 'crashed') {
      if (!(state === 'crashed' && !roundChanged)) {
        applyCrashed({
          roundId: s.roundId,
          roundNumber: s.roundNumber,
          crashPoint: s.crashPoint,
          seed: s.seed,
          seedHash: s.seedHash,
          bets: s.bets,
          history: s.history,
          elapsedMs: s.elapsedMs
        });
      } else if (s.seed) {
        seedInfo = { seed: s.seed, seedHash: s.seedHash, crashPoint: s.crashPoint };
      }
    } else {
      if (state !== 'waiting' || roundChanged) {
        enterWaiting();
      } else {
        updateFairbar();
      }
    }
    updateActionButton();
    renderLive();
    updateFairbar();
    updateFairPop();
  }

  function onWaitingEvent(d) {
    syncClock(d.serverNow);
    phaseEndsAt = Number(d.phaseEndsAt) || 0;
    if (round && Number(round.roundId) === Number(d.roundId) && state === 'waiting') return;
    round = d.round || { roundId: Number(d.roundId), roundNumber: Number(d.roundNumber) };
    myBet = null;
    liveBets = [];
    if (Array.isArray(d.history)) { pillsHistory = d.history; renderPills(); }
    enterWaiting();
  }

  function onTickEvent(d) {
    if (!d || d.phase !== 'running') return;
    syncClock(d.serverNow);
    if (!round || Number(round.roundId) !== Number(d.roundId)) { refreshSnapshot(); return; }
    if (state === 'waiting') enterRunning(true);
    if (state !== 'running') { refreshSnapshot(); return; }
    tickElapsed = Number(d.elapsedMs) || 0;
    lastTickPerf = performance.now();
    if (typeof d.phaseEndsAt === 'number') phaseEndsAt = d.phaseEndsAt;
  }

  function upsertLiveBet(d) {
    for (var i = 0; i < liveBets.length; i++) {
      if (Number(liveBets[i].betId) === Number(d.betId)) return liveBets[i];
    }
    var b = {
      betId: Number(d.betId),
      name: d.name,
      isBot: !!d.isBot,
      betCents: Number(d.betCents),
      autoCashoutX100: d.autoCashoutX100 == null ? null : Number(d.autoCashoutX100),
      status: d.status || 'placed',
      cashoutMultX100: null,
      payoutCents: 0
    };
    liveBets.push(b);
    return b;
  }

  function onBetEvent(d) {
    if (!round || Number(d.roundId) !== Number(round.roundId)) return;
    var b = upsertLiveBet(d);
    b.name = d.name;
    b.isBot = !!d.isBot;
    b.betCents = Number(d.betCents);
    b.autoCashoutX100 = d.autoCashoutX100 == null ? null : Number(d.autoCashoutX100);
    if (d.isBot) soundBotBet();
    renderLive();
  }

  function onCashoutEvent(d) {
    if (!round || Number(d.roundId) !== Number(round.roundId)) return;
    var b = upsertLiveBet(d);
    b.status = 'cashed_out';
    b.cashoutMultX100 = Number(d.multiplierX100);
    b.payoutCents = Number(d.winCents);
    if (d.isBot) soundBotCash();
    renderLive();
    if (myBet && Number(myBet.betId) === Number(d.betId)) {
      myBet.status = 'cashed_out';
      myBet.cashoutMult = Number(d.multiplier);
      myBet.cashoutMultX100 = Number(d.multiplierX100);
      myBet.payoutCents = Number(d.winCents);
      handleMyCashout(d);
    }
  }

  function onCrashedEvent(d) {
    syncClock(d.serverNow);
    applyCrashed(d);
  }

  function setConnected(ok) {
    connected = !!ok;
    offlineEl.hidden = connected;
    updateActionButton();
  }

  function connectStream() {
    if (typeof EventSource === 'undefined') {
      setConnected(false);
      resultEl.textContent = 'Este navegador no soporta SSE (EventSource).';
      return;
    }
    try {
      if (sse) sse.close();
    } catch (e) { /* nada */ }
    sse = new EventSource('/api/crash/stream');
    sse.onopen = function () { if (!connected) setConnected(true); };
    sse.onerror = function () { if (connected) setConnected(false); };
    sse.addEventListener('state', function (ev) {
      try {
        var d = JSON.parse(ev.data);
        setConnected(true);
        applySnapshot(d);
      } catch (e) { /* evento inválido */ }
    });
    sse.addEventListener('waiting', function (ev) {
      try { onWaitingEvent(JSON.parse(ev.data)); } catch (e) { /* evento inválido */ }
    });
    sse.addEventListener('tick', function (ev) {
      try { onTickEvent(JSON.parse(ev.data)); } catch (e) { /* evento inválido */ }
    });
    sse.addEventListener('bet', function (ev) {
      try { onBetEvent(JSON.parse(ev.data)); } catch (e) { /* evento inválido */ }
    });
    sse.addEventListener('cashout', function (ev) {
      try { onCashoutEvent(JSON.parse(ev.data)); } catch (e) { /* evento inválido */ }
    });
    sse.addEventListener('crashed', function (ev) {
      try { onCrashedEvent(JSON.parse(ev.data)); } catch (e) { /* evento inválido */ }
    });
  }

  async function refreshSnapshot() {
    try {
      var res = await fetch('/api/crash/state', { headers: { 'Accept': 'application/json' } });
      if (!res.ok) return;
      var p = await res.json();
      applySnapshot(p);
    } catch (e) { /* SSE reintenta */ }
  }

  /* ---------- Historial: pills globales + mis rondas ---------- */

  function rangeClass(cp) {
    if (cp >= 10) return 'mega';
    if (cp >= 5) return 'high';
    if (cp >= 2) return 'mid';
    return 'low';
  }

  function renderPills() {
    pillsEl.innerHTML = '';
    historyCount.textContent = pillsHistory.length + ' de 15';
    if (!pillsHistory.length) {
      var empty = document.createElement('li');
      empty.className = 'muted small crash-pills-empty';
      empty.textContent = 'Todavía no hay rondas terminadas.';
      pillsEl.appendChild(empty);
      return;
    }
    for (var i = 0; i < pillsHistory.length; i++) {
      var h = pillsHistory[i];
      var cp = Number(h.crashPoint);
      if (!isFinite(cp) || cp < 1) cp = 1;
      var li = document.createElement('li');
      li.className = 'crash-pill crash-pill-' + rangeClass(cp) + (i === 0 && h.fresh ? ' is-new' : '');
      li.title = 'Ronda #' + (h.roundNumber != null ? h.roundNumber : '?') + ' · crash ' + cp.toFixed(2) + '×';
      li.setAttribute('aria-label', li.title);
      var val = document.createElement('span');
      val.textContent = cp.toFixed(2) + '×';
      li.appendChild(val);
      pillsEl.appendChild(li);
    }
  }

  function renderMyHistory() {
    historyEl.innerHTML = '';
    if (!myHistory.length) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td');
      td0.colSpan = 4;
      td0.className = 'crash-table-empty muted small';
      td0.textContent = 'Todavía no jugaste ninguna ronda.';
      tr0.appendChild(td0);
      historyEl.appendChild(tr0);
      return;
    }
    myHistory.forEach(function (h, idx) {
      var cashed = h.status === 'cashed_out';
      var tr = document.createElement('tr');
      tr.className = 'crash-row ' + (cashed ? 'is-win' : 'is-bust') + (idx === 0 && h._new ? ' is-new' : '');
      var tdR = document.createElement('td');
      tdR.textContent = '#' + (h.roundNumber != null ? h.roundNumber : '?');
      var tdB = document.createElement('td');
      tdB.textContent = money(h.betCents);
      var tdM = document.createElement('td');
      var strong = document.createElement('strong');
      strong.className = 'crash-row-mult ' + (cashed ? 'pos' : 'neg');
      strong.textContent = cashed ? Number(h.cashoutMult).toFixed(2) + '×' : Number(h.crashPoint).toFixed(2) + '×';
      tdM.appendChild(strong);
      var tdW = document.createElement('td');
      tdW.className = 'ta-r crash-row-win ' + (cashed ? 'pos' : 'neg');
      tdW.textContent = cashed ? '+' + money(h.payoutCents) : '−' + money(h.betCents);
      tr.title = cashed
        ? 'Ronda #' + h.roundNumber + ' · cobraste a ' + Number(h.cashoutMult).toFixed(2) + '× · crash en ' + Number(h.crashPoint).toFixed(2) + '×'
        : 'Ronda #' + h.roundNumber + ' · CRASHED @ ' + Number(h.crashPoint).toFixed(2) + '× · sin cobro';
      tr.appendChild(tdR);
      tr.appendChild(tdB);
      tr.appendChild(tdM);
      tr.appendChild(tdW);
      historyEl.appendChild(tr);
    });
  }

  function reflectLastWin(h) {
    if (!h) return;
    if (h.status === 'cashed_out') setStat(lastWinEl, '+' + money(h.payoutCents - h.betCents), 'is-pos');
    else setStat(lastWinEl, '−' + money(h.betCents), 'is-neg');
  }

  function renderLive() {
    liveEl.innerHTML = '';
    var count = liveBets.length;
    liveCountEl.textContent = count + (count === 1 ? ' apuesta' : ' apuestas');
    if (!count) {
      var tr0 = document.createElement('tr');
      var td0 = document.createElement('td');
      td0.colSpan = 4;
      td0.className = 'crash-table-empty muted small';
      td0.textContent = (state === 'waiting') ? 'Esperando apuestas de la ronda…' : 'Nadie apostó en esta ronda.';
      tr0.appendChild(td0);
      liveEl.appendChild(tr0);
      return;
    }
    liveBets.forEach(function (b) {
      var tr = document.createElement('tr');
      var mine = myBet && Number(myBet.betId) === Number(b.betId);
      tr.className = 'crash-row' + (mine ? ' is-me' : '') + (b.isBot ? ' is-bot' : '');
      var tdName = document.createElement('td');
      tdName.className = 'crash-row-name';
      var nm = document.createElement('span');
      nm.className = 'crash-live-name';
      nm.textContent = b.name;
      tdName.appendChild(nm);
      if (mine) {
        var meTag = document.createElement('span');
        meTag.className = 'crash-me-tag';
        meTag.textContent = 'vos';
        tdName.appendChild(meTag);
      }
      if (b.isBot) {
        var botTag = document.createElement('span');
        botTag.className = 'crash-demo-tag';
        botTag.textContent = 'demo';
        tdName.appendChild(botTag);
      }
      var tdBet = document.createElement('td');
      tdBet.textContent = money(b.betCents);
      var tdMult = document.createElement('td');
      var tdWin = document.createElement('td');
      tdWin.className = 'ta-r crash-row-win';
      if (b.status === 'cashed_out') {
        var s = document.createElement('strong');
        s.className = 'crash-row-mult pos';
        s.textContent = (Number(b.cashoutMultX100) / 100).toFixed(2) + '×';
        tdMult.appendChild(s);
        tdWin.classList.add('pos');
        tdWin.textContent = '+' + money(b.payoutCents);
      } else if (b.status === 'lost') {
        var s2 = document.createElement('span');
        s2.className = 'crash-row-mult neg';
        s2.textContent = '—';
        tdMult.appendChild(s2);
        tdWin.classList.add('neg');
        tdWin.textContent = '−' + money(b.betCents);
      } else if (b.status === 'void') {
        var s3 = document.createElement('span');
        s3.className = 'muted';
        s3.textContent = 'anulada';
        tdMult.appendChild(s3);
        tdWin.classList.add('muted');
        tdWin.textContent = '—';
      } else {
        var s4 = document.createElement('span');
        s4.className = 'muted';
        s4.textContent = 'en vuelo';
        tdMult.appendChild(s4);
        if (b.autoCashoutX100 != null) {
          var tag = document.createElement('span');
          tag.className = 'crash-auto-tag';
          tag.textContent = 'auto ' + (Number(b.autoCashoutX100) / 100).toFixed(2) + '×';
          tdMult.appendChild(tag);
        }
        tdWin.classList.add('muted');
        tdWin.textContent = state === 'waiting' ? 'esperando' : '…';
      }
      tr.appendChild(tdName);
      tr.appendChild(tdBet);
      tr.appendChild(tdMult);
      tr.appendChild(tdWin);
      liveEl.appendChild(tr);
    });
  }

  /* ---------- Loop de animación (siempre activo, liviano) ---------- */

  function frame(ts) {
    rafId = requestAnimationFrame(frame);
    var nowP = typeof ts === 'number' ? ts : performance.now();
    var dt = lastFrame ? Math.min(0.05, Math.max(0, (nowP - lastFrame) / 1000)) : 0.016;
    lastFrame = nowP;

    if (cashFx && nowP >= cashFx.until) endCashFx();
    var ease = takeoffEase(nowP);

    if (state === 'waiting' && round) {
      var remainMs = Math.max(0, phaseEndsAt - nowServer());
      var finalSec = remainMs > 0 && remainMs <= 3000;
      // Reloj de la espera sincronizado con el server: tick suave cada segundo y
      // beeps marcados en los últimos 3 s (mismo ceil que usa el número en pantalla).
      var secLeft = remainMs > 0 ? Math.ceil(remainMs / 1000) : 0;
      if (secLeft !== lastWaitSec) {
        lastWaitSec = secLeft;
        if (secLeft > 0) {
          if (remainMs <= 3000) soundCountBeep(secLeft);
          else soundWaitTick();
        }
      }
      if (finalSec !== lastFinal) {
        lastFinal = finalSec;
        screenEl.classList.toggle('is-final', finalSec);
        if (finalSec) {
          lastCountText = '';
          statusEl.textContent = compactUI() ? '¡A despegar!' : '¡Preparate para despegar!';
        } else {
          statusEl.textContent = round ? waitingStatusText() : 'Esperando apuestas';
          subEl.textContent = 'Para el despegue · apostá ahora';
          lastMultText = '';
        }
      }
      if (finalSec) {
        var digit = String(Math.ceil(remainMs / 1000));
        if (digit !== lastCountText) {
          lastCountText = digit;
          countEl.textContent = digit;
          countEl.classList.remove('is-go');
          countEl.classList.remove('is-pop');
          void countEl.offsetWidth;
          countEl.classList.add('is-pop');
        }
      }
      var txt = (remainMs / 1000).toFixed(1) + 's';
      if (txt !== lastMultText) {
        lastMultText = txt;
        multEl.textContent = txt;
        multEl.classList.add('is-countdown');
        multEl.classList.remove('is-cash', 'is-crash');
        multEl.style.color = '#fde68a';
        multEl.style.setProperty('--mc-glow', 'rgba(253, 230, 138, 0.45)');
        subEl.textContent = remainMs > 0 ? (finalSec ? 'Últimos segundos · se cierran las apuestas' : 'Para el despegue · apostá ahora') : 'Despegando…';
      }
    } else if (state === 'running' && round) {
      // Reloj visual suavizado: se interpola con rAF entre ticks SSE usando K y elapsedMs.
      var elapsed = tickElapsed + Math.max(0, performance.now() - lastTickPerf);
      if (elapsed < 0) elapsed = 0;
      liveElapsedMs = elapsed;
      var raw = Math.exp((K * elapsed) / 1000);
      var mult = Math.max(1, Math.floor(raw * 100 + 1e-9) / 100);
      liveMult = mult;
      if (!cashFx) {
        var mtxt = mult.toFixed(2) + '×';
        if (mtxt !== lastMultText) {
          lastMultText = mtxt;
          multEl.textContent = mtxt;
          multEl.classList.remove('is-countdown', 'is-cash', 'is-crash');
          applyMultColor(mult);
        }
        if (myBet && myBet.status === 'placed') {
          var potTxt = money(Math.round(myBet.betCents * mult));
          if (potTxt !== lastPotText) {
            lastPotText = potTxt;
            if (!cashoutPending) {
              potentialEl.textContent = potTxt;
              potentialEl.classList.remove('is-pos', 'is-neg');
              potentialEl.classList.add('is-live');
              btnSub.textContent = potTxt;
            }
          }
        }
      }
    }

    // Audio de fondo (liviano): murmullo en espera y motor/pulsos en vuelo.
    stepAmbientAudio();
    stepFlightAudio(nowP);

    // Fondo en parallax: estrellas y nebulosa se desplazan hacia atrás; la nave queda centrada.
    var speed = 0;
    if (state === 'running' && round) {
      var prog = Math.min(1, liveElapsedMs / 2600);
      var boost = Math.min(1, Math.max(0, (liveMult - 1) / 3));
      speed = (16 + 74 * prog + 175 * boost) * (0.18 + 0.82 * ease);
    } else if (state === 'waiting') {
      speed = connected ? 11 : 0;
    }
    if (!REDUCED) {
      travel += speed * dt;
      if (state === 'running') dashPhase += dt * (42 + 190 * Math.min(1, Math.max(0, (liveMult - 1) / 2.5)) + 120 * ease);
      else if (state === 'waiting') dashPhase += dt * 14;
      for (var s = 0; s < starLayers.length; s++) {
        var layer = starLayers[s];
        if (!layer.el) continue;
        var off = (travel * layer.factor) % layer.tile;
        layer.el.style.transform = 'translate3d(' + (-off).toFixed(2) + 'px,' + off.toFixed(2) + 'px,0)';
      }
      if (nebulaEl) {
        var nx = Math.sin(travel / 340) * 20 - 6;
        var ny = Math.cos(travel / 430) * 12 + 2;
        nebulaEl.style.transform = 'translate3d(' + nx.toFixed(2) + 'px,' + ny.toFixed(2) + 'px,0) scale(1.08)';
      }
    }

    stepParticles(dt);
    lastHead = drawScene(dt);
  }

  /* ---------- Acciones ---------- */

  async function placeBet() {
    if (betPending || state !== 'waiting' || myBet) return;
    showError('');
    var betCents = parseBetToCents(input.value);
    if (betCents === null || betCents < MIN_BET || betCents > MAX_BET) {
      showError('Apuesta inválida: tiene que estar entre ' + money(MIN_BET) + ' y ' + money(MAX_BET) + ' (por ejemplo 0,10 o 5,00).');
      return;
    }
    if (autoState.invalid) {
      showError('Objetivo de auto-cobro inválido: tiene que estar entre 1,01× y 1000× (por ejemplo 1,50×).');
      if (autoEl.checked && parseTargetInput(autoTargetEl) === null) autoTargetEl.focus();
      else autoTarget2El.focus();
      return;
    }
    var autoX100 = autoState.min !== null ? Math.round(autoState.min * 100) : undefined;
    betPending = true;
    updateActionButton();
    var httpOk = false;
    var payload = null;
    try {
      var body = { betCents: betCents };
      if (autoX100 !== undefined) body.autoCashoutX100 = autoX100;
      var res = await fetch('/api/crash/bet', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      httpOk = res.ok;
      try { payload = await res.json(); } catch (e) { payload = null; }
    } catch (e) {
      payload = { error: { code: 'NETWORK', message: 'No se pudo conectar con el servidor. Probá de nuevo.' } };
    }
    betPending = false;
    if (payload && typeof payload.balanceCents === 'number') setBalance(payload.balanceCents);
    if (!httpOk || !payload || payload.error || !payload.betId) {
      var err = (payload && payload.error) || { code: 'ERROR', message: 'No se pudo iniciar la ronda.' };
      var msg = err.code === 'INSUFFICIENT_FUNDS'
        ? 'Saldo insuficiente para esta apuesta.'
        : (err.code === 'ACCOUNT_FROZEN' ? 'Tu cuenta está congelada: no podés jugar.'
          : (err.code === 'ALREADY_BET' ? 'Ya apostaste en esta ronda. Esperá el próximo vuelo.'
            : (err.code === 'BETTING_CLOSED' ? 'Las apuestas están cerradas: esperá el próximo vuelo.'
              : (err.message || 'No se pudo realizar la apuesta.'))));
      showError(msg);
      if (payload && (payload.rolledBack || err.code === 'ALREADY_BET' || err.code === 'BETTING_CLOSED')) refreshSnapshot();
      updateActionButton();
      return;
    }
    myBet = {
      betId: Number(payload.betId),
      betCents: Number(payload.betCents),
      autoCashoutX100: payload.autoCashoutX100 == null ? null : Number(payload.autoCashoutX100),
      status: 'placed',
      cashoutMult: null,
      payoutCents: 0
    };
    if (typeof payload.phaseEndsAt === 'number') phaseEndsAt = payload.phaseEndsAt;
    upsertLiveBet({ betId: payload.betId, name: 'Vos', isBot: false, betCents: payload.betCents, autoCashoutX100: payload.autoCashoutX100, status: 'placed' });
    resultEl.classList.remove('is-win', 'is-lost');
    resultEl.textContent = 'Apuesta de ' + money(payload.betCents) + ' realizada' + (payload.autoCashoutX100 != null ? ' · auto-cobro ' + (Number(payload.autoCashoutX100) / 100).toFixed(2) + '×' : '') + '. Esperando el despegue.';
    soundBet();
    updateActionButton();
    renderLive();
  }

  async function cashout() {
    if (state !== 'running' || !myBet || myBet.status !== 'placed' || cashoutPending) return;
    cashoutPending = true;
    showError('');
    updateActionButton();
    var httpOk = false;
    var payload = null;
    try {
      var res = await fetch('/api/crash/cashout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}'
      });
      httpOk = res.ok;
      try { payload = await res.json(); } catch (e) { payload = null; }
    } catch (e) {
      payload = { error: { code: 'NETWORK', message: 'No se pudo conectar con el servidor. Probá de nuevo.' } };
    }
    cashoutPending = false;
    if (payload && typeof payload.balanceCents === 'number') setBalance(payload.balanceCents);

    if (!httpOk || !payload || payload.error) {
      var err = (payload && payload.error) || { code: 'ERROR', message: 'No se pudo completar el cobro.' };
      if (payload && payload.rolledBack) {
        showError(err.message || 'No se pudo acreditar el premio. Te devolvimos la apuesta.');
        refreshSnapshot();
        return;
      }
      if (err.code === 'NO_ACTIVE_ROUND' || err.code === 'ROUND_NOT_RUNNING' || err.code === 'ROUND_ACTIVE') {
        refreshSnapshot();
        return;
      }
      showError(err.message || 'No se pudo completar el cobro.');
      updateActionButton();
      return;
    }
    if (payload.busted) {
      refreshSnapshot();
      return;
    }
    if (myBet && Number(myBet.betId) === Number(payload.betId)) {
      myBet.status = 'cashed_out';
      myBet.cashoutMult = Number(payload.multiplier);
      myBet.cashoutMultX100 = Math.round(Number(payload.multiplier) * 100);
      myBet.payoutCents = Number(payload.winCents);
      var lb = upsertLiveBet({ betId: payload.betId, name: 'Vos', isBot: false, betCents: payload.betCents, status: 'placed' });
      lb.status = 'cashed_out';
      lb.cashoutMultX100 = Math.round(Number(payload.multiplier) * 100);
      lb.payoutCents = Number(payload.winCents);
      handleMyCashout({ betId: payload.betId, multiplier: payload.multiplier, winCents: payload.winCents, betCents: payload.betCents });
    }
    updateActionButton();
    renderLive();
  }

  /* ---------- Herramientas del escenario ---------- */

  function closeHelp() {
    helpPop.hidden = true;
    helpBtn.setAttribute('aria-expanded', 'false');
  }

  if (soundBtn) soundBtn.addEventListener('click', function () { setSoundOn(!soundOn); });
  // El AudioContext sólo se crea/reanuda con gestos reales del usuario (política de autoplay).
  ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'click'].forEach(function (evt) {
    document.addEventListener(evt, onFirstGesture, { capture: true, passive: true });
  });

  helpBtn.addEventListener('click', function () {
    var open = helpPop.hidden;
    helpPop.hidden = !open;
    helpBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && !fairPop.hidden) toggleFairPop(false);
  });

  fairToolBtn.addEventListener('click', function () { toggleFairPop(); });
  fairBtnEl.addEventListener('click', function () { toggleFairPop(); });
  fairVerifyBtn.addEventListener('click', function () { verifyFair(); });

  document.addEventListener('click', function (ev) {
    if (!helpPop.hidden && !helpPop.contains(ev.target) && !helpBtn.contains(ev.target)) closeHelp();
    if (!fairPop.hidden && !fairPop.contains(ev.target) && !fairToolBtn.contains(ev.target) && !fairBtnEl.contains(ev.target)) {
      toggleFairPop(false);
    }
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      if (!helpPop.hidden) closeHelp();
      if (!fairPop.hidden) toggleFairPop(false);
    }
  });

  /* ---------- Pantalla completa Crash: API nativa o pseudo-FS (iPhone Safari) ---------- */
  var crashPseudoFs = false;
  var crashFsExit = document.getElementById('crash-fs-exit');
  function crashCanNativeFs() {
    return !!(arenaEl && document.fullscreenEnabled && typeof arenaEl.requestFullscreen === 'function');
  }
  function crashFsActive() {
    return !!document.fullscreenElement || crashPseudoFs;
  }
  function crashSyncFsUi() {
    var nativeOn = !!document.fullscreenElement;
    var pseudoOn = crashPseudoFs && !nativeOn && !document.fullscreenElement;
    var active = nativeOn || crashPseudoFs;
    document.body.classList.toggle('crash-pseudo-fs', pseudoOn);
    document.body.classList.toggle('crash-fs-on', active);
    if (fsBtn) {
      fsBtn.classList.toggle('is-on', active);
      fsBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      fsBtn.setAttribute('aria-label', active ? 'Salir de pantalla completa' : 'Pantalla completa');
      fsBtn.title = active ? 'Salir de pantalla completa' : 'Pantalla completa';
    }
    if (crashFsExit) crashFsExit.hidden = !pseudoOn;
    setTimeout(resizeCanvas, 60);
  }
  function crashEnterPseudoFs() {
    if (crashPseudoFs) return;
    crashPseudoFs = true;
    crashSyncFsUi();
    try { window.scrollTo(0, 0); } catch (e) {}
  }
  function crashExitPseudoFs() {
    if (!crashPseudoFs) return;
    crashPseudoFs = false;
    crashSyncFsUi();
  }
  function crashToggleFs() {
    if (!arenaEl) return;
    if (document.fullscreenElement) {
      try { if (document.exitFullscreen) document.exitFullscreen(); } catch (e) {}
      return;
    }
    if (crashPseudoFs) { crashExitPseudoFs(); return; }
    if (crashCanNativeFs()) {
      try {
        var p = arenaEl.requestFullscreen();
        if (p && typeof p.then === 'function') {
          p.then(function () { setTimeout(resizeCanvas, 60); }, function () { crashEnterPseudoFs(); });
        }
        return;
      } catch (e) { /* cae al pseudo-fullscreen */ }
    }
    crashEnterPseudoFs();
  }
  if (fsBtn) fsBtn.addEventListener('click', crashToggleFs);
  if (crashFsExit) crashFsExit.addEventListener('click', crashExitPseudoFs);
  document.addEventListener('fullscreenchange', crashSyncFsUi);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && crashPseudoFs) crashExitPseudoFs();
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () { setTimeout(resizeCanvas, 40); });
  }
  crashSyncFsUi();

  /* ---------- Tabs de la sala ---------- */

  function setTab(which) {
    var isLive = which === 'live';
    tabLive.classList.toggle('is-active', isLive);
    tabMine.classList.toggle('is-active', !isLive);
    tabLive.setAttribute('aria-selected', isLive ? 'true' : 'false');
    tabMine.setAttribute('aria-selected', isLive ? 'false' : 'true');
    tabLive.tabIndex = isLive ? 0 : -1;
    tabMine.tabIndex = isLive ? -1 : 0;
    paneLive.hidden = !isLive;
    paneMine.hidden = isLive;
  }
  tabLive.addEventListener('click', function () { setTab('live'); });
  tabMine.addEventListener('click', function () { setTab('mine'); });

  /* ---------- Eventos del formulario ---------- */

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (state === 'running') {
      if (myBet && myBet.status === 'placed') cashout();
      return;
    }
    if (state !== 'waiting') return;
    placeBet();
  });

  for (var i = 0; i < quickBtns.length; i++) {
    quickBtns[i].addEventListener('click', function (ev) {
      if (state !== 'waiting' || myBet) return;
      var cents = Number(ev.currentTarget.dataset.cents);
      var wasActive = ev.currentTarget.classList.contains('is-active');
      // Clic en la ficha ya activa = quitarla (sin tocar el monto escrito).
      if (wasActive) {
        for (var j0 = 0; j0 < quickBtns.length; j0++) {
          quickBtns[j0].classList.remove('is-active');
          quickBtns[j0].setAttribute('aria-pressed', 'false');
        }
        showError('');
        soundUnbet();
        return;
      }
      input.value = (cents / 100).toFixed(2);
      for (var j = 0; j < quickBtns.length; j++) {
        var active = quickBtns[j] === ev.currentTarget;
        quickBtns[j].classList.toggle('is-active', active);
        quickBtns[j].setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      showError('');
      soundChip();
      updateActionButton();
    });
  }

  input.addEventListener('input', function () {
    for (var j = 0; j < quickBtns.length; j++) {
      quickBtns[j].classList.remove('is-active');
      quickBtns[j].setAttribute('aria-pressed', 'false');
    }
    showError('');
    if (state === 'waiting' && !myBet) updateActionButton();
  });

  function onAutoChange() {
    showError('');
    computeAutoState();
    syncAutoLock();
  }
  autoEl.addEventListener('change', function () { if (autoEl.checked) soundChip(); else soundUnbet(); onAutoChange(); });
  auto2El.addEventListener('change', function () { if (auto2El.checked) soundChip(); else soundUnbet(); onAutoChange(); });
  autoTargetEl.addEventListener('input', onAutoChange);
  autoTarget2El.addEventListener('input', onAutoChange);

  window.addEventListener('resize', resizeCanvas);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      // Pestaña oculta: no dejar motor/murmullo sonando de fondo.
      stopFlightAudio(false);
      stopAmbientAudio();
    } else {
      resizeCanvas();
      if (connected) refreshSnapshot();
    }
  });
  window.addEventListener('pagehide', function () {
    try { if (sse) sse.close(); } catch (e) { /* nada */ }
    try { stopFlightAudio(false); stopAmbientAudio(); } catch (e) { /* nada */ }
  });

  /* ---------- Nave: sprite de la portada con fallback al SVG propio ---------- */

  function enableShipImg() {
    if (!shipImgEl) return;
    shipImgOk = true;
    shipEl.classList.add('has-img');
    if (shipImgEl.naturalWidth && shipImgEl.naturalHeight) {
      shipEl.style.aspectRatio = shipImgEl.naturalWidth + ' / ' + shipImgEl.naturalHeight;
      shipEl.style.transformOrigin = (SHIP_PIVOT_U * 100).toFixed(2) + '% ' + (SHIP_PIVOT_V * 100).toFixed(2) + '%';
    }
    resizeCanvas();
  }
  function disableShipImg() {
    shipImgOk = false;
    shipEl.classList.remove('has-img');
    resizeCanvas();
  }
  if (shipImgEl) {
    if (shipImgEl.complete && shipImgEl.naturalWidth > 0) enableShipImg();
    else {
      shipImgEl.addEventListener('load', enableShipImg);
      shipImgEl.addEventListener('error', disableShipImg);
    }
  }

  /* ---------- Init ---------- */

  refreshSoundUi();
  computeAutoState();
  updateActionButton();
  renderPills();
  renderMyHistory();
  renderLive();
  resizeCanvas();
  rafId = requestAnimationFrame(frame);
  connectStream();
})();
</script>`;
  return layout({ title: CRASH_GAME_NAME, user, body, active: 'crash' });
}

/* ------------------------------------------------------------------ */
/* Juego propio: Ruleta europea                                       */
/* ------------------------------------------------------------------ */

function pageRuleta(user) {
  const cfgJson = JSON.stringify({
    playerId: user.id,
    minChip: RULETA_MIN_CHIP,
    maxChip: RULETA_MAX_CHIP,
    maxBets: RULETA_MAX_BETS,
  }).replaceAll('<', '\\u003c');
  const wheelJson = JSON.stringify(RULETA_WHEEL_ORDER).replaceAll('<', '\\u003c');
  const redsJson = JSON.stringify(RULETA_RED_NUMBERS).replaceAll('<', '\\u003c');
  const callDefsJson = JSON.stringify(RULETA_CALL_DEFS).replaceAll('<', '\\u003c');
  const callTypesJson = JSON.stringify(RULETA_CALL_TYPES).replaceAll('<', '\\u003c');
  const numberCombosJson = JSON.stringify(RULETA_NUMBER_BET_COMBOS).replaceAll('<', '\\u003c');
  const rtpPartagePct = `${((36.5 / 37) * 100).toFixed(2).replace('.', ',')} %`;
  const callStaticBtns = [
    ['voisins', 'Vecinos del 0'],
    ['tiers', 'Tercios'],
    ['orphelins', 'Huérfanos'],
    ['jeu_zero', 'Juego del 0'],
  ]
    .map(([key, label]) => `<button type="button" class="rlt-call-btn" data-call="${key}"><span>${label}</span> <em>${RULETA_CALL_DEFS[key].chips} fichas</em></button>`)
    .join('');
  const centerOptions = Array.from({ length: 37 }, (_, n) => `<option value="${n}">${n}</option>`).join('');
  const digitOptions = Array.from({ length: 10 }, (_, d) => `<option value="${d}">${d}</option>`).join('');
  const rtpPct = `${(RULETA_RTP * 100).toFixed(2).replace('.', ',')} %`;
  const chipMoney = (cents) => `$${(cents / 100).toFixed(2).replace('.', ',')}`;
  const limitMoney = (cents) => '$' + new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100);
  const limitsLine = `MIN ${limitMoney(RULETA_MIN_CHIP)} · MAX ${limitMoney(RULETA_MAX_CHIP)} · MAX MESA ${limitMoney(RULETA_MAX_TOTAL)}`;

  const cellClass = (n) =>
    n === 0 ? 'is-green' : RULETA_RED_NUMBERS.includes(n) ? 'is-red' : 'is-black';

  const numCell = (n) => `<button type="button" class="rlt-cell rlt-num ${cellClass(n)}" style="--rlt-n:${n}"
            data-bet-type="straight" data-bet-value="${n}"
            title="Pleno ${n} · paga 35:1 · clic para sumar ficha, clic derecho para quitar"
            aria-label="Pleno al ${n}"><span class="rlt-num-label">${n}</span><span class="rlt-stack" aria-hidden="true"></span></button>`;

  const gridRows = [3, 2, 1]
    .map((col) => {
      let cells = '';
      for (let n = col; n <= 36; n += 3) cells += numCell(n);
      cells += `<button type="button" class="rlt-cell rlt-col" data-bet-type="column" data-bet-value="${col}"
            title="Columna ${col} · paga 2:1 · clic para sumar ficha, clic derecho para quitar"
            aria-label="Columna ${col}, paga 2 a 1"><span class="rlt-num-label">2:1</span><span class="rlt-stack" aria-hidden="true"></span></button>`;
      return cells;
    })
    .join('');

  const dozenLabels = [
    ['1ª docena · 1-12', '1st 12'],
    ['2ª docena · 13-24', '2nd 12'],
    ['3ª docena · 25-36', '3rd 12'],
  ];
  const dozensHtml = dozenLabels
    .map(
      ([label, short], i) => `<button type="button" class="rlt-cell rlt-out" data-bet-type="dozen" data-bet-value="${i + 1}"
            title="Docena ${i + 1} · paga 2:1 · clic para sumar ficha, clic derecho para quitar"
            aria-label="Docena ${i + 1}, paga 2 a 1"><span class="rlt-num-label"><span class="rlt-lbl-full">${label}</span><span class="rlt-lbl-v">${short}</span> <em>2:1</em></span><span class="rlt-stack" aria-hidden="true"></span></button>`,
    )
    .join('');

  const outside = [
    ['low', '1-18', 'Falta (1 a 18) · paga 1:1'],
    ['even', 'PAR', 'Par · paga 1:1'],
    ['red', 'ROJO', 'Rojo · paga 1:1'],
    ['black', 'NEGRO', 'Negro · paga 1:1'],
    ['odd', 'IMPAR', 'Impar · paga 1:1'],
    ['high', '19-36', 'Pasa (19 a 36) · paga 1:1'],
  ];
  const outsideHtml = outside
    .map(([type, label, aria]) => {
      const cls = type === 'red' ? ' is-red' : type === 'black' ? ' is-black' : '';
      return `<button type="button" class="rlt-cell rlt-out${cls}" data-bet-type="${type}"
            title="${aria} · clic para sumar ficha, clic derecho para quitar"
            aria-label="${aria}"><span class="rlt-num-label">${label}</span><span class="rlt-stack" aria-hidden="true"></span></button>`;
    })
    .join('');

  const chipBtns = [10, 50, 100, 500]
    .map(
      (c) =>
        `<button type="button" class="rlt-chip-btn${c === 10 ? ' is-active' : ''}" data-cents="${c}" aria-label="Ficha de ${chipMoney(c)}"><i class="rlt-chip-dot c-${c}" aria-hidden="true"></i><span>${chipMoney(c)}</span></button>`,
    )
    .join('');

  const payRows = [
    ['Pleno (1 número)', '35:1', '×36', '1'],
    ['Caballo / split', '17:1', '×18', '2'],
    ['Calle / street', '11:1', '×12', '3'],
    ['Esquina / corner', '8:1', '×9', '4'],
    ['Línea / six-line', '5:1', '×6', '6'],
    ['Rojo / Negro', '1:1', '×2', '18'],
    ['Par / Impar', '1:1', '×2', '18'],
    ['Falta / Pasa', '1:1', '×2', '18'],
    ['Docena', '2:1', '×3', '12'],
    ['Columna', '2:1', '×3', '12'],
  ]
    .map(
      (r) =>
        `<tr><td>${r[0]}</td><td class="num">${r[1]}</td><td class="num">${r[2]}</td><td class="num">${r[3]}</td></tr>`,
    )
    .join('');

  // Miniaturas SVG propias para alternar Paño <-> Pista (sin texto toggle).
  const miniFeltSvg = (() => {
    const parts = [];
    const cellW = 14.2, cellH = 18.2, gap = 1.25, sx = 22, sy = 10;
    const colorOf = (n) => (n === 0 ? '#15803d' : RULETA_RED_NUMBERS.includes(n) ? '#b91c1c' : '#101827');
    parts.push('<rect x="2" y="2" width="236" height="108" rx="10" fill="#0a3220" stroke="rgba(245,196,81,0.6)" stroke-width="1.6"/>');
    // 0 a la izquierda ocupando las 3 filas
    const zeroH = cellH * 3 + gap * 2;
    parts.push(`<rect x="${sx - 13}" y="${sy}" width="11" height="${zeroH}" rx="2" fill="#15803d" stroke="rgba(248,231,181,0.55)" stroke-width="0.7"/>`);
    parts.push(`<text x="${sx - 7.5}" y="${sy + zeroH / 2}" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI,sans-serif" font-size="6.5" font-weight="800" fill="#fff">0</text>`);
    for (let r = 0; r < 3; r++) {
      const rowNums = [];
      for (let c = 0; c < 12; c++) rowNums.push((3 - r) + c * 3);
      rowNums.forEach((n, c) => {
        const x = sx + c * (cellW + gap);
        const y = sy + r * (cellH + gap);
        parts.push(`<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${cellW}" height="${cellH}" rx="1.4" fill="${colorOf(n)}" stroke="rgba(248,231,181,0.45)" stroke-width="0.6"/>`);
        parts.push(`<text x="${(x + cellW / 2).toFixed(2)}" y="${(y + cellH / 2 + 0.3).toFixed(2)}" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI,sans-serif" font-size="6.1" font-weight="800" fill="#fff">${n}</text>`);
      });
      const cx = sx + 12 * (cellW + gap) + 1;
      parts.push(`<rect x="${cx.toFixed(2)}" y="${(sy + r * (cellH + gap)).toFixed(2)}" width="24" height="${cellH}" rx="1.4" fill="#0c3b26" stroke="rgba(245,196,81,0.35)" stroke-width="0.6"/>`);
      parts.push(`<text x="${(cx + 12).toFixed(2)}" y="${(sy + r * (cellH + gap) + cellH / 2 + 0.3).toFixed(2)}" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI,sans-serif" font-size="4.7" font-weight="800" fill="#f8e7b5">2:1</text>`);
    }
    const gridW = 12 * cellW + 11 * gap;
    const dy = sy + 3 * (cellH + gap) + 1.5;
    const dw = (gridW - 2 * 2) / 3;
    ['1ª 12', '2ª 12', '3ª 12'].forEach((label, i) => {
      const x = sx + i * (dw + 2);
      parts.push(`<rect x="${x.toFixed(2)}" y="${dy.toFixed(2)}" width="${dw.toFixed(2)}" height="12" rx="1.4" fill="#0c3b26" stroke="rgba(245,196,81,0.35)" stroke-width="0.6"/>`);
      parts.push(`<text x="${(x + dw / 2).toFixed(2)}" y="${(dy + 6.3).toFixed(2)}" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI,sans-serif" font-size="4.9" font-weight="800" fill="#f8e7b5">${label}</text>`);
    });
    const oy = dy + 14.5;
    const outside = [['1-18', '#0c3b26'], ['PAR', '#0c3b26'], ['ROJO', '#b91c1c'], ['NEGRO', '#101827'], ['IMPAR', '#0c3b26'], ['19-36', '#0c3b26']];
    const ow = (gridW - 5 * 1.6) / 6;
    outside.forEach(([label, bg], i) => {
      const x = sx + i * (ow + 1.6);
      parts.push(`<rect x="${x.toFixed(2)}" y="${oy.toFixed(2)}" width="${ow.toFixed(2)}" height="13" rx="1.4" fill="${bg}" stroke="rgba(248,231,181,0.4)" stroke-width="0.6"/>`);
      parts.push(`<text x="${(x + ow / 2).toFixed(2)}" y="${(oy + 7).toFixed(2)}" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI,sans-serif" font-size="4.4" font-weight="800" fill="#fff">${label}</text>`);
    });
    return `<svg viewBox="0 0 240 112" aria-hidden="true" focusable="false">${parts.join('')}</svg>`;
  })();

  const miniTrackSvg = (() => {
    const startIdx = RULETA_WHEEL_ORDER.indexOf(10);
    const seq = RULETA_WHEEL_ORDER.slice(startIdx).concat(RULETA_WHEEL_ORDER.slice(0, startIdx));
    const W = 240, H = 96, cy = 48, band = 15, half = band / 2;
    const R = 30, left = 24, right = 216, L = (right - left) - 2 * R;
    const arc = Math.PI * R, P = 2 * L + 2 * arc, step = P / seq.length;
    const pt = (s, off) => {
      s = ((s % P) + P) % P;
      const rr = R + off;
      if (s < L) return [left + R + s, cy - R - off];
      if (s < L + arc) {
        const a = -Math.PI / 2 + ((s - L) / arc) * Math.PI;
        return [right - R + rr * Math.cos(a), cy + rr * Math.sin(a)];
      }
      if (s < 2 * L + arc) return [right - R - (s - L - arc), cy + R + off];
      const a2 = Math.PI / 2 + ((s - 2 * L - arc) / arc) * Math.PI;
      return [left + R + rr * Math.cos(a2), cy + rr * Math.sin(a2)];
    };
    const stadium = (off) => {
      const pts = [];
      for (let i = 0; i < 120; i++) { const p = pt((i / 120) * P, off); pts.push(`${i ? 'L' : 'M'}${p[0].toFixed(2)} ${p[1].toFixed(2)}`); }
      return pts.join(' ') + ' Z';
    };
    const parts = [];
    parts.push(`<path d="${stadium(half + 2.5)}" fill="rgba(3,18,11,0.6)" stroke="rgba(245,196,81,0.6)" stroke-width="1.3"/>`);
    parts.push(`<path d="${stadium(-half - 2.5)}" fill="rgba(6,30,20,0.7)" stroke="rgba(245,196,81,0.28)" stroke-width="0.8"/>`);
    for (let i = 0; i < seq.length; i++) {
      const n = seq[i];
      const s0 = i * step, s1 = (i + 1) * step, mid = (i + 0.5) * step;
      const outer = [], inner = [];
      for (let k = 0; k <= 5; k++) { const p = pt(s0 + (s1 - s0) * k / 5, half); outer.push(p); }
      for (let k = 5; k >= 0; k--) { const p = pt(s0 + (s1 - s0) * k / 5, -half); inner.push(p); }
      const d = outer.concat(inner).map((p, k) => `${k ? 'L' : 'M'}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' ') + ' Z';
      const fill = n === 0 ? '#15803d' : RULETA_RED_NUMBERS.includes(n) ? '#b91c1c' : '#101827';
      parts.push(`<path d="${d}" fill="${fill}" stroke="rgba(248,231,181,0.55)" stroke-width="0.45"/>`);
      const c = pt(mid, 0);
      parts.push(`<text x="${c[0].toFixed(2)}" y="${(c[1] + 0.2).toFixed(2)}" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI,sans-serif" font-size="4.2" font-weight="800" fill="#fff">${n}</text>`);
    }
    const cx = W / 2, zw = 64, zh = 20, zx = cx - zw / 2, zy = cy - zh / 2;
    parts.push(`<rect x="${zx}" y="${zy}" width="${zw}" height="${zh}" rx="5" fill="rgba(5,28,18,0.95)" stroke="rgba(248,231,181,0.85)" stroke-width="1.1"/>`);
    parts.push(`<line x1="${zx + zw / 3}" y1="${zy}" x2="${zx + zw / 3}" y2="${zy + zh}" stroke="rgba(248,231,181,0.6)" stroke-width="0.8"/>`);
    parts.push(`<line x1="${zx + (2 * zw) / 3}" y1="${zy}" x2="${zx + (2 * zw) / 3}" y2="${zy + zh}" stroke="rgba(248,231,181,0.6)" stroke-width="0.8"/>`);
    [['TIER', 1 / 6], ['ORPH', 0.5], ['VOIS', 5 / 6]].forEach(([label, f]) => {
      parts.push(`<text x="${(zx + zw * f).toFixed(2)}" y="${(cy + 0.2).toFixed(2)}" text-anchor="middle" dominant-baseline="central" font-family="Segoe UI,sans-serif" font-size="4.4" font-weight="800" fill="#f8e7b5">${label}</text>`);
    });
    return `<svg viewBox="0 0 240 96" aria-hidden="true" focusable="false">${parts.join('')}</svg>`;
  })();

  const body = `
  <section class="rlt-console" id="rlt-stage">
    <nav class="rlt-pager-nav" id="rlt-pager-nav" aria-label="Pantallas de la ruleta: Rueda, Paño y Pista">
      <button type="button" class="rlt-pager-dot is-active" data-page="1" aria-current="step" aria-label="Pantalla 1: Rueda"><i aria-hidden="true"></i><span>Rueda</span></button>
      <button type="button" class="rlt-pager-dot" data-page="2" aria-label="Pantalla 2: Paño"><i aria-hidden="true"></i><span>Paño</span></button>
      <button type="button" class="rlt-pager-dot" data-page="3" aria-label="Pantalla 3: Pista"><i aria-hidden="true"></i><span>Pista</span></button>
    </nav>
    <div class="rlt-sr-only">Juego propio. Este SÍ usa tu saldo ficticio de la demo. Juego propio · usa tu saldo ficticio de la demo · RTP ${rtpPct} % · Fichas de ${money(RULETA_MIN_CHIP)} a ${money(RULETA_MAX_CHIP)} · hasta ${RULETA_MAX_BETS} fichas por giro · El número lo sortea el servidor</div>
    <div class="rlt-console-top">
      <div class="rlt-side-left">
        <div class="rlt-game-title">
          <img src="/public/own-covers/ruleta-title.webp" alt="Ruleta" width="1376" height="768" decoding="async" />
        </div>
        <div class="rlt-readout">
          <span class="own-result-label">${icon('trophy')} Último resultado</span>
          <div class="rlt-result-ball" id="rlt-result-ball" data-color="none" aria-live="polite">—</div>
          <div class="rlt-breakdown" id="rlt-result-breakdown" hidden></div>
          <div class="rlt-totals">
            <div class="rlt-total"><span>Último premio</span><strong id="rlt-last-win" class="num">$0,00</strong></div>
          </div>
          <div class="rlt-confetti" id="rlt-confetti" aria-hidden="true"></div>
        </div>
      </div>

      <div class="rlt-wheel-wrap" id="rlt-wheel-wrap">
        <span class="rlt-wheel-shadow" aria-hidden="true"></span>
        <span class="rlt-wheel-pointer" aria-hidden="true"></span>
        <canvas id="rlt-wheel-v2" class="rlt-wheel-v2" role="img" aria-label="Rueda de la ruleta europea 3D"></canvas>
        <div class="rlt-wheel-idle" id="rlt-wheel-idle" aria-hidden="true">
          <div class="rlt-wheel-orbit" id="rlt-wheel-orbit"><span class="rlt-ball" id="rlt-ball"></span></div>
          <div class="rlt-wheel-rotor" id="rlt-wheel-rotor"><svg id="rlt-wheel" class="rlt-wheel" viewBox="0 0 440 440" role="img" aria-label="Rueda de la ruleta europea"></svg></div>
        </div>
        <svg class="rlt-wheel-deflectors" id="rlt-wheel-deflectors" viewBox="0 0 440 440" aria-hidden="true"></svg>
        <span class="rlt-wheel-hub" aria-hidden="true">${icon('roulette')}</span>
        <button type="button" class="rlt-sound-btn" id="rlt-sound-btn" aria-label="Silenciar sonidos" aria-pressed="true" title="Sonido activado · clic para silenciar">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 9.2v5.6h3.7l4.6 3.7V5.5L7.7 9.2H4z" fill="currentColor"/>
            <path class="rlt-snd-wave" d="M15.4 8.7c1.2 1 1.2 5.6 0 6.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
            <path class="rlt-snd-wave" d="M18.1 6.2c2.5 2.2 2.5 9.4 0 11.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
            <path class="rlt-snd-slash" d="M5 5l14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
          </svg>
        </button>
        <button type="button" class="rlt-fs-fab" id="rlt-fs-fab" aria-label="Pantalla completa" aria-pressed="false" title="Pantalla completa">
          <svg class="rlt-fs-ico-expand" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <svg class="rlt-fs-ico-compress" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>

      <div class="rlt-top-right">
        <aside class="rlt-history-box" aria-label="Historial de últimos números">
          <div class="rlt-history-head"><span>Historial</span><span class="muted small" id="rlt-history-count">0 de 10</span></div>
          <div class="rlt-recent" id="rlt-recent"><span class="muted small">Sin giros.</span></div>
        </aside>
        <div class="rlt-view-thumbs" role="group" aria-label="Cambiar vista de la mesa">
          <button type="button" class="rlt-view-thumb rlt-thumb-track" id="rlt-thumb-track" data-view="track" aria-label="Ver pista" title="Ver pista">
            ${miniTrackSvg}<span class="rlt-thumb-cap">Ver pista</span>
          </button>
          <button type="button" class="rlt-view-thumb rlt-thumb-felt" id="rlt-thumb-felt" data-view="felt" aria-label="Ver paño" title="Ver paño">
            ${miniFeltSvg}<span class="rlt-thumb-cap">Ver paño</span>
          </button>
        </div>
      </div>
    </div>

    <div class="rlt-view-bar">
      <div class="rlt-coverage" id="rlt-coverage" title="0 de 37 números cubiertos">COBERTURA: 0%</div>
      <div class="rlt-limits-box" title="Límites de la mesa">${limitsLine}</div>
    </div>

    <form class="rlt-console-board" id="rlt-form" novalidate>
      <div class="rlt-chips-col">
        <span class="filter-label">Ficha</span>
        <div class="rlt-chips" id="rlt-chips" role="group" aria-label="Valor de la ficha">${chipBtns}</div>
      </div>

      <div class="rlt-felt-wrap">
        <div class="rlt-scroll">
          <div class="rlt-board" id="rlt-board" aria-label="Mesa de apuestas de ruleta europea">
            <div class="rlt-board-main">
              <button type="button" class="rlt-cell rlt-zero is-green" data-bet-type="straight" data-bet-value="0"
                      title="Pleno al 0 (verde) · paga 35:1 · clic para sumar ficha, clic derecho para quitar"
                      aria-label="Pleno al 0"><span class="rlt-num-label">0</span><span class="rlt-stack" aria-hidden="true"></span></button>
              <div class="rlt-grid" id="rlt-grid">${gridRows}<div class="rlt-zones-layer" id="rlt-zones-layer" aria-hidden="true"></div></div>
            </div>
            <div class="rlt-dozens">${dozensHtml}</div>
            <div class="rlt-outside">${outsideHtml}</div>
            <div class="rlt-racetrack" id="rlt-racetrack" aria-label="Vista pista: números en el orden de la rueda">
              <div class="rlt-racetrack-oval" id="rlt-racetrack-oval">
                <svg class="rlt-track-rail" id="rlt-track-svg" viewBox="0 0 1000 180" preserveAspectRatio="none" aria-label="Cinta ovalada con los 37 números en orden de rueda"></svg>
                <div class="rlt-racetrack-center">
                  <button type="button" class="rlt-track-call" data-call="tiers" title="Tercios del cilindro · 6 fichas"><span>TIER</span><em>6 fichas</em></button>
                  <button type="button" class="rlt-track-call" data-call="orphelins" title="Huérfanos · 5 fichas"><span>ORPHELINS</span><em>5 fichas</em></button>
                  <button type="button" class="rlt-track-call" data-call="voisins" title="Vecinos del 0 · 9 fichas"><span>VOISINS DU ZERO</span><em>9 fichas</em></button>
                </div>
              </div>
              <div class="rlt-track-footer">
                <span class="rlt-track-title">VECINOS</span>
                <div class="rlt-track-chips" id="rlt-track-chips" role="group" aria-label="Valor de la ficha en la vista pista">${chipBtns}</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="rlt-spin-col">
        <button class="rlt-spin-btn" id="rlt-spin" type="submit" aria-label="Girar la ruleta">
          <span class="rlt-spin-label">GIRAR</span>
        </button>
      </div>
    </form>

    <div class="rlt-bottom-bar">
      <div class="rlt-balance-box">
        <span class="rlt-bar-label">TU SALDO</span>
        <strong id="game-balance" class="num rlt-bar-value" data-balance-cents="${user.balance_cents}">${money(user.balance_cents)}</strong>
      </div>
      <div class="rlt-status-box">
        <div class="own-result rlt-bottom-status" id="rlt-result" role="status" aria-live="polite">Elegí tus fichas y girá.</div>
        <div class="alert alert-error own-error rlt-error" id="rlt-error" role="alert" hidden></div>
      </div>
      <div class="rlt-total-box">
        <span class="rlt-bar-label">TOTAL APOSTADO</span>
        <strong id="rlt-total-bet" class="num rlt-bar-value">$0,00</strong>
        <span class="rlt-available" id="rlt-available">Disponible: $0,00</span>
      </div>
    </div>

    <div class="rlt-tools">
      <div class="rlt-toolbar">
        <div class="rlt-toggles">
          <label class="rlt-switch" title="Reduce la animación del giro a ~0,8 s sin cambiar el resultado">
            <input type="checkbox" id="rlt-quick"><span class="rlt-switch-track" aria-hidden="true"></span><span>Giro rápido</span>
          </label>
          <label class="rlt-switch" title="Ruleta francesa: si sale 0, las chances simples devuelven el 50% de lo apostado">
            <input type="checkbox" id="rlt-partage"><span class="rlt-switch-track" aria-hidden="true"></span><span>La Partage</span>
          </label>
        </div>
        <div class="rlt-actions">
          <button class="btn btn-ghost btn-sm rlt-repeat" id="rlt-repeat" type="button" disabled aria-label="Repetir última apuesta" title="Vuelve a colocar las fichas de tu última apuesta">${icon('repeat')} Repetir</button>
          <button class="btn btn-ghost btn-sm rlt-undo" id="rlt-undo" type="button" disabled aria-label="Deshacer última ficha" title="Quita la última ficha o jugada agregada">${icon('undo')} Deshacer</button>
          <button class="btn btn-ghost btn-sm rlt-clear" id="rlt-clear" type="button" aria-label="Borrar todas las fichas" title="Quita todas las fichas y jugadas activas">${icon('trash')} Borrar</button>
          <button class="btn btn-ghost btn-sm rlt-pager-sound" id="rlt-pager-sound" type="button" aria-label="Silenciar sonidos" aria-pressed="true" title="Sonido activado · clic para silenciar"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.2v5.6h3.7l4.6 3.7V5.5L7.7 9.2H4z" fill="currentColor"/><path class="rlt-snd-wave" d="M15.4 8.7c1.2 1 1.2 5.6 0 6.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path class="rlt-snd-wave" d="M18.1 6.2c2.5 2.2 2.5 9.4 0 11.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path class="rlt-snd-slash" d="M5 5l14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg><span class="rlt-sr-only">Sonido</span></button>
          <button class="btn btn-ghost btn-sm rlt-fullscreen" id="rlt-fullscreen" type="button" aria-label="Pantalla completa" title="Pantalla completa">${icon('fullscreen')} Pantalla completa</button>
        </div>
        <div class="rlt-tabs" role="tablist" aria-label="Herramientas de la ruleta">
          <button type="button" class="rlt-tab" data-panel="calls" aria-expanded="false">Jugadas</button>
        </div>
        <span class="rlt-rtp-info" id="rlt-rtp-info">RTP ${rtpPct} % · con La Partage: ${rtpPartagePct} % en simples</span>
      </div>

      <div class="rlt-tool-panel" id="rlt-panel-calls" data-panel="calls" hidden>
        <div class="rlt-panel-head"><strong>Jugadas anunciadas</strong><button type="button" class="rlt-panel-close" data-close-panel aria-label="Cerrar panel">×</button></div>
        <div class="rlt-calls" id="rlt-calls">
          <div class="rlt-calls-head">
            <span class="filter-label">Jugadas</span>
            <span class="muted small">Se agregan con la ficha seleccionada como unidad</span>
          </div>
          <div class="rlt-call-btns" id="rlt-call-btns">
            ${callStaticBtns}
            <span class="rlt-call-pair">
              <select class="rlt-call-select" id="rlt-call-center" aria-label="Número centro para Vecinos">${centerOptions}</select>
              <button type="button" class="rlt-call-btn" id="rlt-call-neighbors" data-call="neighbors"><span>Vecinos de 0</span> <em>5 fichas</em></button>
            </span>
            <span class="rlt-call-pair">
              <select class="rlt-call-select" id="rlt-call-digit" aria-label="Dígito para Final">${digitOptions}</select>
              <button type="button" class="rlt-call-btn" id="rlt-call-final" data-call="final"><span>Final 0</span> <em>4 fichas</em></button>
            </span>
          </div>
          <p class="rlt-call-desc" id="rlt-call-desc">Pasá el mouse o tocá una jugada para ver los números que cubre y su composición.</p>
          <div class="rlt-calls-active-wrap">
            <div class="filter-label">Jugadas activas</div>
            <ul class="rlt-calls-active" id="rlt-calls-active">
              <li class="muted small own-history-empty">Todavía no agregaste jugadas anunciadas.</li>
            </ul>
          </div>
          <div class="rlt-zero-combos-wrap">
            <div class="filter-label">Combinaciones con 0</div>
            <div class="rlt-zero-combos" id="rlt-zero-combos" aria-label="Caballos, calles y esquina con el 0"></div>
          </div>
        </div>
      </div>

    </div>

    <button type="button" class="rlt-fs-exit" id="rlt-fs-exit" hidden aria-label="Salir de pantalla completa" title="Salir de pantalla completa">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <span>Salir</span>
    </button>
    <button type="button" class="rlt-orient-tip" id="rlt-orient-tip" hidden aria-label="Mejor en horizontal: girá el teléfono (tocá para ocultar)" title="Mejor en horizontal · tocá para ocultar">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M10.2 18.4h3.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><path d="M3.2 8.6a9.6 9.6 0 0 1 3-4.1M20.8 8.6a9.6 9.6 0 0 0-3-4.1" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" opacity=".75"/></svg>
      <span class="rlt-orient-long">Mejor en horizontal</span>
      <span class="rlt-orient-short">Horizontal</span>
      <b aria-hidden="true">×</b>
    </button>
  </section>

  <details class="rlt-more" id="rlt-more">
    <summary>
      <span>Más información · Pagos y estadísticas</span>
      <em>Tabla de pagos, probabilidades, calientes/fríos y últimos giros</em>
    </summary>
    <div class="rlt-more-grid">
      <section class="rlt-more-card">
        <div class="section-head tight">
          <h2>Tabla de pagos</h2>
          <span class="muted small" id="rlt-pay-rtp">RTP ${rtpPct} %</span>
        </div>
        <div class="table-scroll">
          <table class="table own-paytable">
            <thead><tr><th>Apuesta</th><th class="num">Paga</th><th class="num">Total</th><th class="num">Números</th></tr></thead>
            <tbody>${payRows}</tbody>
          </table>
        </div>
        <p class="fineprint">
          Ruleta europea de 37 números (0-36): un solo cero. Pago total = apuesta × multiplicador (incluye la apuesta).
          RTP teórico 36/37 = ${rtpPct} % · con La Partage, las chances simples pagan 98,65 % (36,5/37). El 0 es verde.
        </p>
      </section>

      <section class="rlt-more-card">
        <div class="section-head tight">
          <h2>Pagos y probabilidades</h2>
        </div>
        <table class="rlt-prob-table">
          <thead><tr><th>Apuesta</th><th class="num">Paga</th><th class="num">Prob.</th></tr></thead>
          <tbody>
            <tr><td>Pleno</td><td class="num">35:1</td><td class="num">2,70 %</td></tr>
            <tr><td>Caballo</td><td class="num">17:1</td><td class="num">5,41 %</td></tr>
            <tr><td>Calle</td><td class="num">11:1</td><td class="num">8,11 %</td></tr>
            <tr><td>Esquina</td><td class="num">8:1</td><td class="num">10,81 %</td></tr>
            <tr><td>Línea</td><td class="num">5:1</td><td class="num">16,22 %</td></tr>
            <tr><td>Docena / Columna</td><td class="num">2:1</td><td class="num">32,43 %</td></tr>
            <tr><td>Chance simple</td><td class="num">1:1</td><td class="num">48,65 %</td></tr>
          </tbody>
        </table>
        <p class="fineprint">
          RTP 97,30 % general · chances simples 98,65 % con La Partage activo.
          <strong>Jugadas anunciadas:</strong> Vecinos del 0 (9 fichas), Tercios (6), Huérfanos (5), Juego del 0 (4),
          Vecinos de un número (5 plenos) y Finales (3 o 4 plenos). Se apuestan con la ficha seleccionada como unidad.
        </p>
      </section>

      <section class="rlt-more-card rlt-stats-block">
        <div class="section-head tight">
          <h2>Estadísticas de la sesión</h2>
        </div>
        <div class="rlt-stats-label">Calientes</div>
        <div class="rlt-temp" id="rlt-hot"><span class="muted small">—</span></div>
        <div class="rlt-stats-label">Fríos</div>
        <div class="rlt-temp" id="rlt-cold"><span class="muted small">—</span></div>
        <div class="rlt-history-block">
          <div class="rlt-stats-label">Últimos giros</div>
          <ul class="own-history" id="rlt-history">
            <li class="muted small own-history-empty">Todavía no giraste en esta sesión.</li>
          </ul>
        </div>
      </section>
    </div>
  </details>
<script src="/public/ruleta-v2-wheel.js"></script>
<script>
(function () {
  document.body.classList.add('rlt-page');
  var CFG = ${cfgJson};
  var WHEEL_ORDER = ${wheelJson};
  var REDS = ${redsJson};
  var CALL_STATIC = ${callDefsJson};
  var CALL_TYPES = ${callTypesJson};
  var NUMBER_COMBOS = ${numberCombosJson};
  var TRACK_ORDER = [10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26, 0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23];
  var RTP_LABEL = '${rtpPct}';
  var RTP_PARTAGE_LABEL = '${rtpPartagePct}';
  var STEP = 360 / WHEEL_ORDER.length;
  var SPIN_MS = 3000;
  var QUICK_SPIN_MS = 800;

  var board = document.getElementById('rlt-board');
  var feltWrapEl = document.querySelector('.rlt-felt-wrap');
  var viewEnterTimer = null;
  var form = document.getElementById('rlt-form');
  var spinBtn = document.getElementById('rlt-spin');
  var clearBtn = document.getElementById('rlt-clear');
  var undoBtn = document.getElementById('rlt-undo');
  var repeatBtn = document.getElementById('rlt-repeat');
  var quickToggle = document.getElementById('rlt-quick');
  var partageToggle = document.getElementById('rlt-partage');
  var rtpInfoEl = document.getElementById('rlt-rtp-info');
  var fullBtn = document.getElementById('rlt-fullscreen');
  var fsFab = document.getElementById('rlt-fs-fab');
  var fsExit = document.getElementById('rlt-fs-exit');
  var stageEl = document.getElementById('rlt-stage');
  var gridEl = document.getElementById('rlt-grid');
  var zonesLayer = document.getElementById('rlt-zones-layer');
  var zeroCombosEl = document.getElementById('rlt-zero-combos');
  var recentEl = document.getElementById('rlt-recent');
  var hotEl = document.getElementById('rlt-hot');
  var coldEl = document.getElementById('rlt-cold');
  var confettiEl = document.getElementById('rlt-confetti');
  var coverageEl = document.getElementById('rlt-coverage');
  var viewBtns = Array.prototype.slice.call(document.querySelectorAll('.rlt-view-thumb'));
  var trackOval = document.getElementById('rlt-racetrack-oval');
  var trackCallBtns = Array.prototype.slice.call(document.querySelectorAll('.rlt-track-call'));
  var errorEl = document.getElementById('rlt-error');
  var resultEl = document.getElementById('rlt-result');
  var resultBall = document.getElementById('rlt-result-ball');
  var breakdownEl = document.getElementById('rlt-result-breakdown');
  var totalBetEl = document.getElementById('rlt-total-bet');
  var availableEl = document.getElementById('rlt-available');
  var lastWinEl = document.getElementById('rlt-last-win');
  var historyEl = document.getElementById('rlt-history');
  var historyCount = document.getElementById('rlt-history-count');
  var wheelEl = document.getElementById('rlt-wheel');
  var rotorEl = document.getElementById('rlt-wheel-rotor');
  var orbitEl = document.getElementById('rlt-wheel-orbit');
  var ballEl = document.getElementById('rlt-ball');
  var idleEl = document.getElementById('rlt-wheel-idle');
  var bounceTimer = null;
  var bounceEndTimer = null;

  /* ---------- Rueda v2 (WebGL2 + WebAudio) con respaldo SVG ---------- */
  var wheelWrapEl = document.getElementById('rlt-wheel-wrap');
  var wheelV2Canvas = document.getElementById('rlt-wheel-v2');
  var soundBtn = document.getElementById('rlt-sound-btn');
  var pagerSoundBtn = document.getElementById('rlt-pager-sound');
  var wheelV2 = null;
  if (window.RuletaV2Wheel && wheelV2Canvas) {
    try { wheelV2 = window.RuletaV2Wheel.create(wheelV2Canvas, { background: false }); } catch (e) { wheelV2 = null; }
  }
  if (wheelV2) {
    if (wheelWrapEl) wheelWrapEl.classList.add('is-v2');
    document.body.classList.add('rlt-wheel-v2-on');
    wheelV2Canvas.setAttribute('data-wheel-v2', 'ok');
    window.__rltWheelV2 = wheelV2;
  } else if (wheelV2Canvas) {
    wheelV2Canvas.style.display = 'none';
    document.body.classList.add('rlt-wheel-fallback');
  }

  function refreshSoundBtn() {
    if (!wheelV2) return;
    var muted = wheelV2.isMuted();
    var label = muted ? 'Activar sonidos' : 'Silenciar sonidos';
    var tip = muted ? 'Sonido silenciado · clic para activar' : 'Sonido activado · clic para silenciar';
    if (soundBtn) {
      soundBtn.classList.toggle('is-muted', muted);
      soundBtn.setAttribute('aria-pressed', muted ? 'false' : 'true');
      soundBtn.setAttribute('aria-label', label);
      soundBtn.title = tip;
    }
    if (pagerSoundBtn) {
      pagerSoundBtn.classList.toggle('is-muted', muted);
      pagerSoundBtn.setAttribute('aria-pressed', muted ? 'false' : 'true');
      pagerSoundBtn.setAttribute('aria-label', label);
      pagerSoundBtn.title = tip;
    }
  }
  function toggleSoundAll() {
    if (!wheelV2) return;
    wheelV2.toggleMuted();
    if (!wheelV2.isMuted()) wheelV2.uiClick(0.8);
    refreshSoundBtn();
  }
  if (soundBtn && wheelV2) {
    soundBtn.addEventListener('click', toggleSoundAll);
    refreshSoundBtn();
  }
  if (pagerSoundBtn && wheelV2) {
    pagerSoundBtn.addEventListener('click', toggleSoundAll);
    refreshSoundBtn();
  }

  /* ---------- Badge discreto en vertical ("Mejor en horizontal"): NO bloquea ---------- */
  var orientTip = document.getElementById('rlt-orient-tip');
  var topbarInnerEl = document.querySelector('.topbar-inner');
  if (orientTip && topbarInnerEl && orientTip.parentElement !== topbarInnerEl) {
    var topRightEl = topbarInnerEl.querySelector('.topright');
    topbarInnerEl.insertBefore(orientTip, topRightEl || null);
  }
  var rotateDismissed = false;
  try { rotateDismissed = window.sessionStorage.getItem('fapex.rlt.rotateDismissed') === '1'; } catch (e) {}
  var coarseMq = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
  var portraitMq = window.matchMedia ? window.matchMedia('(orientation: portrait)') : null;
  function isTouchLike() { return (coarseMq && coarseMq.matches) || (navigator.maxTouchPoints || 0) > 0; }
  function syncRotateOverlay() {
    document.body.classList.remove('rlt-rotate-blocked');
    if (!orientTip) return;
    var portrait = portraitMq ? portraitMq.matches : (window.innerHeight > window.innerWidth);
    var narrow = window.innerWidth <= 900;
    var show = !rotateDismissed && isTouchLike() && portrait && narrow;
    orientTip.hidden = !show;
    if (wheelV2) { try { wheelV2.resize(); } catch (e) {} }
  }
  if (orientTip) {
    orientTip.addEventListener('click', function () {
      rotateDismissed = true;
      try { window.sessionStorage.setItem('fapex.rlt.rotateDismissed', '1'); } catch (e) {}
      syncRotateOverlay();
    });
  }
  window.addEventListener('resize', syncRotateOverlay);
  window.addEventListener('orientationchange', function () {
    setTimeout(syncRotateOverlay, 60);
    setTimeout(syncRotateOverlay, 260);
  });
  if (coarseMq && coarseMq.addEventListener) coarseMq.addEventListener('change', syncRotateOverlay);
  if (portraitMq && portraitMq.addEventListener) portraitMq.addEventListener('change', syncRotateOverlay);
  syncRotateOverlay();

  /* ---------- Pager móvil (pointer coarse): pantalla 1 Rueda, 2 Paño, 3 Pista ---------- */
  var pagerMq = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
  var pagerDots = Array.prototype.slice.call(document.querySelectorAll('.rlt-pager-dot'));
  var pagerPage = 1;
  function isPagerActive() { return !!(pagerMq && pagerMq.matches); }
  function syncPagerUi() {
    var active = isPagerActive();
    document.body.classList.toggle('rlt-pager-active', active);
    document.body.classList.toggle('rlt-pager-1', pagerPage === 1);
    document.body.classList.toggle('rlt-pager-2', pagerPage === 2);
    document.body.classList.toggle('rlt-pager-3', pagerPage === 3);
    pagerDots.forEach(function (d) {
      var on = Number(d.getAttribute('data-page')) === pagerPage;
      d.classList.toggle('is-active', on);
      if (on) d.setAttribute('aria-current', 'step'); else d.removeAttribute('aria-current');
    });
    if (active) {
      viewBtns.forEach(function (b) {
        var v = b.getAttribute('data-view');
        var on = (pagerPage === 3 && v === 'track') || (pagerPage === 2 && v === 'felt');
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    if (wheelV2) { try { wheelV2.resize(); } catch (e) {} }
  }
  function pagerRelayout() {
    setTimeout(function () {
      if (wheelV2) { try { wheelV2.resize(); } catch (e) {} }
      if (pagerPage === 2) { try { layoutZones(); } catch (e) {} }
      if (pagerPage === 3) { try { buildRacetrack(); renderBets(); } catch (e) {} }
    }, 50);
  }
  function goToPage(page) {
    page = Math.max(1, Math.min(3, Number(page) || 1));
    if (page === pagerPage) return;
    var prev = pagerPage;
    pagerPage = page;
    if (page === 2) {
      if (tableView !== 'felt') setTableView('felt', false);
    } else if (page === 3) {
      if (tableView !== 'track') setTableView('track', false);
    }
    var pageScroller = document.querySelector('.rlt-felt-wrap .rlt-scroll');
    if (pageScroller) pageScroller.scrollLeft = 0;
    syncPagerUi();
    if (page >= 2) {
      try { playViewEnter(); } catch (e) {}
    } else {
      document.body.classList.remove('rlt-pager-slide-left', 'rlt-pager-slide-right');
      void document.body.offsetWidth;
      document.body.classList.add(page > prev ? 'rlt-pager-slide-right' : 'rlt-pager-slide-left');
      setTimeout(function () {
        document.body.classList.remove('rlt-pager-slide-left', 'rlt-pager-slide-right');
      }, 380);
    }
    pagerRelayout();
  }
  pagerDots.forEach(function (d) {
    d.addEventListener('click', function () {
      if (!isPagerActive()) return;
      goToPage(Number(d.getAttribute('data-page')));
    });
  });
  if (pagerMq && pagerMq.addEventListener) {
    pagerMq.addEventListener('change', function () {
      syncPagerUi();
      pagerRelayout();
    });
  }

  /* ---------- Swipe horizontal: derecha->izquierda avanza, izquierda->derecha retrocede ---------- */
  /* En pantallas con scroll horizontal interno (paño/pista en vertical) el gesto
     pertenece al scroll salvo que el contenedor esté en el borde en esa dirección;
     los arrastres lentos (>500 ms) o verticales no cambian de pantalla. */
  var swipeStart = null;
  var lastTouchSwipeTs = 0;
  var SWIPE_MIN_DX = 52;
  var SWIPE_MAX_DY = 40;
  var SWIPE_MAX_MS = 500;
  var SWIPE_BLOCK_SEL = '.rlt-pager-nav, .rlt-view-thumbs, .rlt-tools, .rlt-spin-col, .rlt-chips-col, .rlt-bottom-bar, .rlt-sound-btn, .rlt-fs-fab, .rlt-fs-exit, .rlt-orient-tip, .rlt-tool-panel, .rlt-readout, .rlt-history-box, .rlt-view-bar, .rlt-topbar, .topbar, .rlt-more';
  function swipeScrollableAncestor(el) {
    var cur = el;
    while (cur && cur !== stageEl && cur.nodeType === 1) {
      var cs = window.getComputedStyle(cur);
      var ox = cs.overflowX;
      if ((ox === 'auto' || ox === 'scroll') && cur.scrollWidth > cur.clientWidth + 2) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  function swipeCanStart(target) {
    if (!stageEl || !target || !stageEl.contains(target)) return false;
    if (target.closest && target.closest(SWIPE_BLOCK_SEL)) return false;
    return true;
  }
  function swipeBegin(x, y, id, target) {
    swipeStart = { x: x, y: y, id: id, t: Date.now(), cancelled: false, horizontal: false, scroller: swipeScrollableAncestor(target) };
  }
  function swipeMove(x, y) {
    if (!swipeStart || swipeStart.cancelled) return false;
    var dx = x - swipeStart.x;
    var dy = y - swipeStart.y;
    if (Math.abs(dy) > SWIPE_MAX_DY && Math.abs(dy) >= Math.abs(dx)) { swipeStart.cancelled = true; return false; }
    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
      if (!swipeStart.horizontal) {
        var sc = swipeStart.scroller;
        if (sc) {
          var atLeft = sc.scrollLeft <= 2;
          var atRight = sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 2;
          var canPage = dx < 0 ? atRight : atLeft;
          if (!canPage) { swipeStart.cancelled = true; return false; }
        }
        swipeStart.horizontal = true;
      }
      return true;
    }
    return false;
  }
  function swipeEnd(x, y) {
    var s = swipeStart;
    swipeStart = null;
    if (!s || s.cancelled) return;
    var dx = x - s.x;
    var dy = y - s.y;
    var dt = Date.now() - s.t;
    if (dt > SWIPE_MAX_MS) return;
    if (Math.abs(dx) < SWIPE_MIN_DX) return;
    if (Math.abs(dy) > SWIPE_MAX_DY) return;
    if (Math.abs(dy) > Math.abs(dx)) return;
    if (dx < 0) goToPage(pagerPage + 1);
    else goToPage(pagerPage - 1);
  }
  function swipeCancel() { swipeStart = null; }
  if (stageEl) {
    stageEl.addEventListener('touchstart', function (ev) {
      if (!isPagerActive()) { swipeCancel(); return; }
      if (ev.touches && ev.touches.length !== 1) { swipeCancel(); return; }
      var t = ev.touches && ev.touches[0];
      if (!t) return;
      lastTouchSwipeTs = Date.now();
      if (!swipeCanStart(ev.target)) { swipeCancel(); return; }
      swipeBegin(t.clientX, t.clientY, t.identifier, ev.target);
    }, { passive: true });
    stageEl.addEventListener('touchmove', function (ev) {
      if (!swipeStart) return;
      var t = null;
      if (ev.touches) {
        for (var i = 0; i < ev.touches.length; i++) if (ev.touches[i].identifier === swipeStart.id) t = ev.touches[i];
      }
      if (!t) return;
      if (swipeMove(t.clientX, t.clientY)) {
        if (ev.cancelable) ev.preventDefault();
      }
    }, { passive: false });
    function onStageTouchDone(ev) {
      if (!swipeStart) return;
      var t = null;
      if (ev.changedTouches) {
        for (var i = 0; i < ev.changedTouches.length; i++) if (ev.changedTouches[i].identifier === swipeStart.id) t = ev.changedTouches[i];
      }
      if (!t) return;
      lastTouchSwipeTs = Date.now();
      swipeEnd(t.clientX, t.clientY);
    }
    stageEl.addEventListener('touchend', onStageTouchDone, { passive: true });
    stageEl.addEventListener('touchcancel', function () { lastTouchSwipeTs = Date.now(); swipeCancel(); }, { passive: true });

    /* Mouse (solo con pager móvil activo; útil para pruebas de escritorio emulado) */
    stageEl.addEventListener('mousedown', function (ev) {
      if (!isPagerActive() || ev.button !== 0) return;
      if (Date.now() - lastTouchSwipeTs < 800) return;
      if (!swipeCanStart(ev.target)) return;
      swipeBegin(ev.clientX, ev.clientY, 'mouse', ev.target);
    });
    window.addEventListener('mousemove', function (ev) {
      if (!swipeStart || swipeStart.id !== 'mouse') return;
      swipeMove(ev.clientX, ev.clientY);
    });
    window.addEventListener('mouseup', function (ev) {
      if (!swipeStart || swipeStart.id !== 'mouse') return;
      if (Date.now() - lastTouchSwipeTs < 800) { swipeCancel(); return; }
      swipeEnd(ev.clientX, ev.clientY);
    });
  }

  var chipEls = Array.prototype.slice.call(document.querySelectorAll('.rlt-chip-btn'));
  var callBtns = Array.prototype.slice.call(document.querySelectorAll('.rlt-call-btn'));
  var callDescEl = document.getElementById('rlt-call-desc');
  var callsActiveEl = document.getElementById('rlt-calls-active');
  var callCenterSel = document.getElementById('rlt-call-center');
  var callDigitSel = document.getElementById('rlt-call-digit');
  var callSelects = [callCenterSel, callDigitSel].filter(Boolean);
  var balanceEls = [
    document.getElementById('game-balance'),
    document.querySelector('.topbar .balance-pill strong')
  ].filter(Boolean);

  var chipCents = 10;
  var balanceCents = NaN;
  if (balanceEls.length && balanceEls[0].dataset.balanceCents !== undefined) {
    balanceCents = Number(balanceEls[0].dataset.balanceCents);
  }
  var bets = []; // { type, value?/numbers?, amountCents } — una entrada por ficha puesta
  var spinning = false;
  var history = [];
  var recentSpins = [];
  var wheelRotation = 0;
  var ballRotation = 0;
  var wheelAngle = 0;
  var ballAngle = 0;
  var idleSpeed = 12; // grados/segundo en reposo
  var spinState = null;
  var spinResolveFn = null;
  var wheelLoopStarted = false;
  var lastLoopTs = null;
  var quickSpin = false;
  var laPartage = false;
  var tableView = 'felt';
  var lastShownNumber = null;
  var comboButtons = []; // { btn, type, numbers, fixed }
  var NUMBET_LABEL = { split: 'Caballo', street: 'Calle', corner: 'Esquina', line: 'Línea' };
  var NUMBET_ODDS = { split: '17:1', street: '11:1', corner: '8:1', line: '5:1' };
  var NUMBET_KIND = { split: 'Caballo', street: 'Calle', corner: 'Esquina', line: 'Línea' };

  /* ---------- Última apuesta (memoria + sessionStorage por jugador) ---------- */

  var STORAGE_KEY = 'fapex.ruleta.lastBet.' + String(CFG.playerId);
  var BET_TYPES = ['straight', 'red', 'black', 'even', 'odd', 'low', 'high', 'dozen', 'column'];
  var VALUE_TYPES = ['straight', 'dozen', 'column'];

  function normalizeBetList(raw) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > CFG.maxBets) return null;
    var out = [];
    var total = 0;
    for (var i = 0; i < raw.length; i++) {
      var item = raw[i];
      if (!item || typeof item !== 'object') return null;
      var type = item.type;
      var amount = item.amountCents;
      if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < CFG.minChip || amount > CFG.maxChip) return null;
      if (type === 'call') {
        if (CALL_TYPES.indexOf(item.value) === -1) return null;
        var call = { type: 'call', value: item.value, amountCents: amount };
        if (item.value === 'neighbors') {
          if (!Number.isInteger(item.center) || item.center < 0 || item.center > 36) return null;
          call.center = item.center;
        } else if (item.value === 'final') {
          if (!Number.isInteger(item.digit) || item.digit < 0 || item.digit > 9) return null;
          call.digit = item.digit;
        }
        var callCost = callChipCount(call) * amount;
        if (!callCost) return null;
        total += callCost;
        out.push(call);
        continue;
      }
      if (NUMBET_LABEL[type]) {
        var rawNums = item.numbers !== undefined ? item.numbers : item.value;
        if (!Array.isArray(rawNums)) return null;
        var nums = rawNums.slice().sort(function (a, b) { return a - b; });
        if (!isValidCombo(type, nums)) return null;
        total += amount;
        out.push({ type: type, numbers: nums, amountCents: amount });
        continue;
      }
      if (BET_TYPES.indexOf(type) === -1) return null;
      var bet = { type: type, amountCents: amount };
      if (VALUE_TYPES.indexOf(type) !== -1) {
        var value = item.value;
        if (typeof value !== 'number' || !Number.isInteger(value)) return null;
        if (type === 'straight' && (value < 0 || value > 36)) return null;
        if (type === 'dozen' || type === 'column') {
          if (value < 1 || value > 3) return null;
        }
        bet.value = value;
      }
      total += amount;
      out.push(bet);
    }
    if (total > CFG.maxBets * CFG.maxChip) return null;
    return out;
  }

  function loadLastBet() {
    try {
      var raw = window.sessionStorage.getItem(STORAGE_KEY);
      if (raw) {
        var clean = normalizeBetList(JSON.parse(raw));
        if (clean) return clean;
      }
    } catch (e) { /* sessionStorage no disponible: queda solo en memoria */ }
    return null;
  }

  function saveLastBet(list) {
    var clean = normalizeBetList(list);
    lastBet = clean;
    try {
      if (clean) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
      else window.sessionStorage.removeItem(STORAGE_KEY);
    } catch (e) { /* queda en memoria */ }
  }

  function cloneBetList(list) {
    return list.map(function (b) {
      var copy = { type: b.type, amountCents: b.amountCents };
      if (b.value !== undefined) copy.value = b.value;
      if (b.numbers !== undefined) copy.numbers = b.numbers.slice();
      if (b.center !== undefined) copy.center = b.center;
      if (b.digit !== undefined) copy.digit = b.digit;
      return copy;
    });
  }

  var lastBet = loadLastBet();

  var moneyFmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });
  function money(cents) { return moneyFmt.format(cents / 100); }
  function fmtChip(cents) {
    if (cents % 100 === 0) return '$' + (cents / 100);
    return '$' + (cents / 100).toFixed(2).replace('.', ',');
  }
  function delay(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  function setBalance(cents) {
    balanceCents = cents;
    for (var i = 0; i < balanceEls.length; i++) {
      balanceEls[i].textContent = money(cents);
      if (balanceEls[i].dataset.balanceCents !== undefined) {
        balanceEls[i].dataset.balanceCents = String(cents);
      }
    }
    updateAvailable();
  }

  function updateAvailable() {
    if (!availableEl) return;
    var free = isFinite(balanceCents) ? balanceCents - totalBetCents() : 0;
    availableEl.textContent = 'Disponible: ' + money(Math.max(0, free));
  }

  function checkFunds(costCents, baseTotalCents) {
    if (!isFinite(balanceCents)) return true;
    var base = baseTotalCents === undefined ? totalBetCents() : baseTotalCents;
    var free = balanceCents - base;
    if (costCents > free) {
      var shownFree = Math.max(0, free);
      var moneyText = function (c) { return money(c).replace(/\u00a0/g, ' '); };
      showError('Saldo insuficiente: te quedan ' + moneyText(shownFree) + ' libres y esa ficha cuesta ' + moneyText(costCents) + '.');
      return false;
    }
    return true;
  }

  function showError(message) {
    if (!message) {
      errorEl.hidden = true;
      errorEl.textContent = '';
      return;
    }
    errorEl.innerHTML = '';
    var ico = document.createElement('span');
    ico.className = 'alert-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = '${icon('alert').replaceAll("'", "\\'")}';
    var txt = document.createElement('span');
    txt.textContent = message;
    errorEl.appendChild(ico);
    errorEl.appendChild(txt);
    errorEl.hidden = false;
  }

  /* ---------- Rueda SVG propia ---------- */

  function svgEl(name, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (var key in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, key)) el.setAttribute(key, attrs[key]);
    }
    return el;
  }

  function polar(cx, cy, r, deg) {
    var a = ((deg - 90) * Math.PI) / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  }

  function sectorColor(n) {
    if (n === 0) return '#15803d';
    return REDS.indexOf(n) !== -1 ? '#b91c1c' : '#0f172a';
  }

  function annularSector(cx, cy, rIn, rOut, a0, a1) {
    var p0 = polar(cx, cy, rOut, a0);
    var p1 = polar(cx, cy, rOut, a1);
    var p2 = polar(cx, cy, rIn, a1);
    var p3 = polar(cx, cy, rIn, a0);
    var large = a1 - a0 > 180 ? 1 : 0;
    return 'M' + p0[0].toFixed(2) + ' ' + p0[1].toFixed(2) +
      ' A' + rOut + ' ' + rOut + ' 0 ' + large + ' 1 ' + p1[0].toFixed(2) + ' ' + p1[1].toFixed(2) +
      ' L' + p2[0].toFixed(2) + ' ' + p2[1].toFixed(2) +
      ' A' + rIn + ' ' + rIn + ' 0 ' + large + ' 0 ' + p3[0].toFixed(2) + ' ' + p3[1].toFixed(2) + ' Z';
  }

  function svgGradient(id, tag, attrs, stops) {
    var g = svgEl(tag, Object.assign({ id: id }, attrs));
    stops.forEach(function (s) {
      g.appendChild(svgEl('stop', { offset: s[0], 'stop-color': s[1], 'stop-opacity': s[2] === undefined ? 1 : s[2] }));
    });
    return g;
  }

  function buildDeflectors() {
    var el = document.getElementById('rlt-wheel-deflectors');
    if (!el) return;
    while (el.firstChild) el.removeChild(el.firstChild);
    var defs = svgEl('defs', {});
    defs.appendChild(svgGradient('rltDiamond', 'linearGradient', { x1: '0%', y1: '0%', x2: '100%', y2: '100%' }, [
      ['0%', '#fff8d6'], ['28%', '#ffd75e'], ['58%', '#b7841a'], ['100%', '#ffe89a']
    ]));
    el.appendChild(defs);
    for (var i = 0; i < 8; i++) {
      var angle = i * 45;
      var p = polar(220, 220, 210, angle);
      // sombra chica asentada sobre el aro de madera
      el.appendChild(svgEl('path', {
        class: 'rlt-deflector-shadow',
        d: 'M 0 -7.2 L 4.6 0 L 0 7.2 L -4.6 0 Z',
        fill: 'rgba(0,0,0,0.55)',
        transform: 'translate(' + p[0].toFixed(2) + ' ' + p[1].toFixed(2) + ') rotate(' + angle.toFixed(2) + ') translate(1.1 1.5)'
      }));
      // diamante dorado incrustado en el aro exterior, orientado radialmente
      el.appendChild(svgEl('path', {
        class: 'rlt-deflector',
        'data-deflector': String(i),
        d: 'M 0 -7.2 L 4.6 0 L 0 7.2 L -4.6 0 Z',
        fill: 'url(#rltDiamond)',
        stroke: '#3a270b',
        'stroke-width': 1.3,
        'paint-order': 'stroke',
        transform: 'translate(' + p[0].toFixed(2) + ' ' + p[1].toFixed(2) + ') rotate(' + angle.toFixed(2) + ')'
      }));
    }
  }

  function buildWheel() {
    if (!wheelEl) return;
    while (wheelEl.firstChild) wheelEl.removeChild(wheelEl.firstChild);
    var defs = svgEl('defs', {});
    defs.appendChild(svgGradient('rltRim', 'radialGradient', { cx: '35%', cy: '28%', r: '78%' }, [
      ['0%', '#fff3c4'], ['22%', '#f0c96a'], ['48%', '#9a6b1f'], ['72%', '#5b3d12'], ['100%', '#e6bd64']
    ]));
    defs.appendChild(svgGradient('rltWell', 'radialGradient', { cx: '50%', cy: '42%', r: '62%' }, [
      ['0%', '#2a1810'], ['55%', '#120b08'], ['100%', '#050302']
    ]));
    defs.appendChild(svgGradient('rltWood', 'radialGradient', { cx: '36%', cy: '28%', r: '82%' }, [
      ['0%', '#6b3f20'], ['35%', '#4a2a15'], ['68%', '#2b170d'], ['100%', '#1a0d07']
    ]));
    defs.appendChild(svgGradient('rltHub', 'radialGradient', { cx: '38%', cy: '30%', r: '75%' }, [
      ['0%', '#fff0b8'], ['35%', '#d8a843'], ['70%', '#7a5217'], ['100%', '#2b1a06']
    ]));
    defs.appendChild(svgGradient('rltHubInner', 'radialGradient', { cx: '40%', cy: '32%', r: '78%' }, [
      ['0%', '#3a2a1c'], ['55%', '#1a120c'], ['100%', '#070504']
    ]));
    defs.appendChild(svgGradient('rltSheen', 'radialGradient', { cx: '32%', cy: '18%', r: '72%' }, [
      ['0%', '#ffffff', 0.28], ['35%', '#ffffff', 0.06], ['100%', '#ffffff', 0]
    ]));
    wheelEl.appendChild(defs);

    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 218, fill: 'url(#rltRim)', stroke: '#3a270b', 'stroke-width': 1.5 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 213.5, fill: 'url(#rltWood)', stroke: 'rgba(0,0,0,0.78)', 'stroke-width': 2 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 203, fill: 'none', stroke: 'url(#rltRim)', 'stroke-width': 3.5 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 199, fill: 'none', stroke: 'rgba(245,196,81,0.35)', 'stroke-width': 1 }));
    for (var s = 0; s < 72; s++) {
      var sp = polar(220, 220, 214.2, s * 5);
      wheelEl.appendChild(svgEl('circle', {
        cx: sp[0].toFixed(2), cy: sp[1].toFixed(2), r: 1.5,
        fill: s % 2 === 0 ? '#ffe7a3' : '#8a6424',
        opacity: s % 2 === 0 ? 0.85 : 0.6
      }));
    }
    for (var i = 0; i < WHEEL_ORDER.length; i++) {
      var num = WHEEL_ORDER[i];
      var center = i * STEP;
      wheelEl.appendChild(svgEl('path', {
        class: 'rlt-sector',
        'data-number': String(num),
        d: annularSector(220, 220, 68, 198, center - STEP / 2, center + STEP / 2),
        fill: sectorColor(num),
        stroke: '#070a10',
        'stroke-width': 1.2
      }));
      var pos = polar(220, 220, 158, center);
      var txt = svgEl('text', {
        x: pos[0].toFixed(2),
        y: pos[1].toFixed(2),
        fill: '#ffffff',
        stroke: 'rgba(0,0,0,0.55)',
        'stroke-width': 2.2,
        'paint-order': 'stroke',
        'font-size': 15,
        'font-weight': 800,
        'font-family': 'Segoe UI, system-ui, sans-serif',
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        transform: 'rotate(' + center.toFixed(2) + ' ' + pos[0].toFixed(2) + ' ' + pos[1].toFixed(2) + ')'
      });
      txt.textContent = String(num);
      wheelEl.appendChild(txt);
    }
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 198, fill: 'none', stroke: 'rgba(0,0,0,0.7)', 'stroke-width': 2.5 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 193, fill: 'none', stroke: 'rgba(245,196,81,0.22)', 'stroke-width': 1 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 72, fill: 'url(#rltHub)', stroke: '#2b1a06', 'stroke-width': 2 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 64, fill: 'url(#rltHubInner)', stroke: 'rgba(255,231,163,0.55)', 'stroke-width': 1.5 }));
    for (var sp2 = 0; sp2 < 8; sp2++) {
      var a = sp2 * 45;
      var p1 = polar(220, 220, 63, a);
      var p2 = polar(220, 220, 27, a);
      wheelEl.appendChild(svgEl('line', {
        x1: p1[0].toFixed(2), y1: p1[1].toFixed(2), x2: p2[0].toFixed(2), y2: p2[1].toFixed(2),
        stroke: 'rgba(245,196,81,0.24)', 'stroke-width': 1.2
      }));
    }
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 24, fill: 'url(#rltHub)', stroke: '#3a270b', 'stroke-width': 1.5 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 14, fill: '#1a120b', stroke: 'rgba(255,231,163,0.5)', 'stroke-width': 1 }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 5, fill: '#f5c451' }));
    wheelEl.appendChild(svgEl('circle', { cx: 220, cy: 220, r: 209, fill: 'url(#rltSheen)', 'pointer-events': 'none' }));
  }

  function applyRotations(w, b) {
    wheelRotation = w;
    ballRotation = b;
    wheelAngle = w;
    ballAngle = b;
    if (rotorEl) rotorEl.style.transform = 'translateZ(0) rotate(' + w.toFixed(2) + 'deg)';
    else if (wheelEl) wheelEl.style.transform = 'translateZ(0) rotate(' + w.toFixed(2) + 'deg)';
    if (orbitEl) orbitEl.style.transform = 'translateZ(0) rotate(' + b.toFixed(2) + 'deg)';
  }

  // Único loop rAF: en reposo ambos giran juntos (misma velocidad);
  // durante el giro la rueda acelera/frena y la pelota gira al revés.
  // Al terminar NO se resetea nada: el mismo ángulo sigue sumando reposo.
  function startWheelLoop() {
    if (wheelLoopStarted) return;
    wheelLoopStarted = true;
    lastLoopTs = performance.now();
    function loop(now) {
      var dt = Math.min(0.05, Math.max(0, (now - lastLoopTs) / 1000));
      lastLoopTs = now;
      if (spinState) {
        var u = Math.min(1, Math.max(0, (now - spinState.startTs) / spinState.totalMs));
        var f = spinProfile(u, spinState.rampFrac, spinState.cruiseEndFrac);
        applyRotations(spinState.fromW + spinState.distW * f, spinState.fromB + spinState.distB * f);
        if (u >= 1) {
          applyRotations(spinState.fromW + spinState.distW, spinState.fromB + spinState.distB);
          var done = spinResolveFn;
          spinState = null;
          spinResolveFn = null;
          if (done) done();
        }
      } else if (!document.hidden) {
        applyRotations(wheelAngle + idleSpeed * dt, ballAngle + idleSpeed * dt);
      }
      requestAnimationFrame(loop);
    }
    requestAnimationFrame(loop);
  }

  // Hermite cúbico: arranca en p0 con velocidad v0 y frena en p1 con velocidad 0.
  function hermiteRotation(p0, v0, p1, duration, u) {
    var u2 = u * u;
    var u3 = u2 * u;
    var h00 = 2 * u3 - 3 * u2 + 1;
    var h10 = u3 - 2 * u2 + u;
    var h01 = -2 * u3 + 3 * u2;
    return h00 * p0 + h10 * duration * v0 + h01 * p1;
  }

  function clearBallBounce() {
    if (bounceTimer) { clearTimeout(bounceTimer); bounceTimer = null; }
    if (bounceEndTimer) { clearTimeout(bounceEndTimer); bounceEndTimer = null; }
    if (ballEl) ballEl.classList.remove('is-bounce');
  }

  function scheduleBallBounce(delayMs) {
    clearBallBounce();
    if (!ballEl) return;
    bounceTimer = setTimeout(function () {
      bounceTimer = null;
      ballEl.classList.add('is-bounce');
      bounceEndTimer = setTimeout(function () {
        bounceEndTimer = null;
        ballEl.classList.remove('is-bounce');
      }, 360);
    }, Math.max(0, delayMs));
  }

  // Perfil de giro suave: rampa de aceleración (ease-in) + desaceleración larga.
  // La velocidad angular es continua (0 al inicio, 0 al final) y el área normalizada
  // se usa para recorrer exactamente el desplazamiento objetivo (vueltas + resto).
  // Perfil de velocidad suave por tramos:
  // 1) aceleración smoothstep (0 -> Vmax), 2) velocidad crucero constante,
  // 3) frenado coseno/cuadrático largo (Vmax -> 0).
  // La velocidad y su derivada son continuas en los empalmes y en los extremos.
  function spinProfile(u, rampFrac, cruiseEndFrac) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    var cruiseFrac = Math.max(0, cruiseEndFrac - rampFrac);
    var decelFrac = Math.max(0.001, 1 - cruiseEndFrac);
    var areaTotal = 0.5 * rampFrac + cruiseFrac + 0.5 * decelFrac;
    if (u < rampFrac) {
      var x = u / rampFrac;
      // integral de 3x^2 - 2x^3 (smoothstep) = x^3 - x^4/2
      return (rampFrac * (x * x * x - 0.5 * x * x * x * x)) / areaTotal;
    }
    if (u < cruiseEndFrac) {
      return (0.5 * rampFrac + (u - rampFrac)) / areaTotal;
    }
    var xd = (u - cruiseEndFrac) / decelFrac;
    var decelPart = 0.5 * xd + Math.sin(Math.PI * xd) / (2 * Math.PI);
    return (0.5 * rampFrac + cruiseFrac + decelFrac * decelPart) / areaTotal;
  }

  function animateSpin(number) {
    /* Rueda v2: resuelve cuando la pelota queda quieta en el casillero ganador
       (ahí recién el juego revela número, marcador, historial y premio). */
    if (wheelV2) return wheelV2.spinTo(number, { quick: quickSpin });
    var idx = WHEEL_ORDER.indexOf(number);
    if (idx < 0) idx = 0;
    var quick = quickSpin;
    var totalMs = quick ? 2150 : 6500;
    var rampMs = quick ? 700 : 1250;
    var cruiseMs = quick ? 300 : 850;
    var rampFrac = rampMs / totalMs;
    var cruiseEndFrac = (rampMs + cruiseMs) / totalMs;
    var ballRestDeg = Math.random() * 360;
    var fromW = wheelAngle;
    var fromB = ballAngle;

    // Rueda: normal 3–4 vueltas; rápido 1–2 vueltas.
    var targetWheelMod = (((ballRestDeg - idx * STEP) % 360) + 360) % 360;
    var currentWheelMod = ((fromW % 360) + 360) % 360;
    var deltaCW = (((targetWheelMod - currentWheelMod) % 360) + 360) % 360;
    var wheelExtra = quick ? 1 : 3;
    var distW = deltaCW + 360 * wheelExtra;

    // Pelotita: antihoraria, normal 6–7 vueltas; rápido 3–4.
    var deltaToRest = (((fromB - ballRestDeg) % 360) + 360) % 360;
    var ballExtra = quick ? 3 : 6;
    var distB = -(deltaToRest + 360 * ballExtra);

    clearBallBounce();
    scheduleBallBounce(Math.max(0, totalMs - 340));
    return new Promise(function (resolve) {
      spinState = {
        startTs: performance.now(),
        totalMs: totalMs,
        rampFrac: rampFrac,
        cruiseEndFrac: cruiseEndFrac,
        fromW: fromW,
        fromB: fromB,
        distW: distW,
        distB: distB
      };
      spinResolveFn = resolve;
    });
  }

  /* ---------- Jugadas anunciadas (call bets) ---------- */

  function callComponents(b) {
    if (!b || b.type !== 'call') return [];
    if (b.value === 'neighbors') {
      if (!Number.isInteger(b.center) || b.center < 0 || b.center > 36) return [];
      var idx = WHEEL_ORDER.indexOf(b.center);
      var out = [];
      for (var k = -2; k <= 2; k++) {
        var n = WHEEL_ORDER[(idx + k + WHEEL_ORDER.length) % WHEEL_ORDER.length];
        out.push({ kind: 'straight', label: 'Pleno ' + n, numbers: [n], chips: 1, odds: '35:1', multiplier: 36 });
      }
      return out;
    }
    if (b.value === 'final') {
      if (!Number.isInteger(b.digit) || b.digit < 0 || b.digit > 9) return [];
      var out2 = [];
      for (var n2 = 0; n2 <= 36; n2++) {
        if (n2 % 10 === b.digit) out2.push({ kind: 'straight', label: 'Pleno ' + n2, numbers: [n2], chips: 1, odds: '35:1', multiplier: 36 });
      }
      return out2;
    }
    var def = CALL_STATIC[b.value];
    if (!def || !def.components) return [];
    return def.components.map(function (c) {
      return { kind: c.kind, label: c.label, numbers: c.numbers.slice(), chips: c.chips, odds: c.odds, multiplier: c.multiplier };
    });
  }

  function callChipCount(b) {
    var comps = callComponents(b);
    var chips = 0;
    for (var i = 0; i < comps.length; i++) chips += comps[i].chips;
    return chips;
  }

  function betCostCents(b) {
    if (b && b.type === 'call') return callChipCount(b) * b.amountCents;
    return b.amountCents;
  }

  function callBetInfo(bet) {
    var comps = callComponents(bet);
    if (!comps.length) return null;
    var seen = {};
    var coverage = [];
    comps.forEach(function (c) {
      c.numbers.forEach(function (n) {
        if (!seen[n]) { seen[n] = true; coverage.push(n); }
      });
    });
    coverage.sort(function (a, b) { return a - b; });
    var name = bet.value === 'neighbors'
      ? 'Vecinos de ' + bet.center
      : bet.value === 'final'
        ? 'Final ' + bet.digit
        : (CALL_STATIC[bet.value] ? CALL_STATIC[bet.value].name : bet.value);
    var groups = [];
    var groupMap = {};
    comps.forEach(function (c) {
      var gk = c.kind === 'straight' ? 'pleno' : c.kind;
      if (!groupMap[gk]) { groupMap[gk] = []; groups.push(gk); }
      groupMap[gk].push(c);
    });
    var parts = [];
    groups.forEach(function (gk) {
      var list = groupMap[gk];
      var first = list[0];
      if (gk === 'pleno') {
        var nums = list.map(function (c) { return c.numbers[0]; });
        parts.push(list.length === 1 ? 'Pleno ' + nums[0] + ' (35:1)' : list.length + ' plenos (35:1): ' + nums.join(', '));
      } else if (gk === 'split') {
        var pairs = list.map(function (c) { return c.numbers.join('-'); });
        parts.push(list.length === 1 ? 'Caballo ' + pairs[0] + ' (17:1)' : list.length + ' caballos (17:1): ' + pairs.join(', '));
      } else if (gk === 'trio') {
        parts.push(first.chips + '× Trío ' + first.numbers.join('-') + ' (11:1)');
      } else if (gk === 'corner') {
        parts.push(first.chips + '× Esquina ' + first.numbers.join('-') + ' (8:1)');
      } else {
        parts.push(list.length + '× ' + first.label + ' (' + first.odds + ')');
      }
    });
    var composition = parts.join(' + ');
    var chipTotal = 0;
    comps.forEach(function (c) { chipTotal += c.chips; });
    return {
      name: name,
      chips: chipTotal,
      coverage: coverage,
      composition: composition,
      description: name + ' · ' + chipTotal + ' fichas · cubre ' + coverage.length + ' números (' + coverage.join(', ') + ') · ' + composition
    };
  }

  /* ---------- Apuestas internas de números (split/street/corner/line) ---------- */

  function isValidCombo(type, nums) {
    var combos = NUMBER_COMBOS[type];
    if (!combos || !Array.isArray(nums)) return false;
    var key = nums.slice().sort(function (a, b) { return a - b; }).join(',');
    for (var i = 0; i < combos.length; i++) {
      if (combos[i].join(',') === key) return true;
    }
    return false;
  }

  function betNumbers(b) {
    if (!b) return null;
    var raw = b.numbers !== undefined ? b.numbers : b.value;
    if (!Array.isArray(raw)) return null;
    return raw.slice().sort(function (a, b) { return a - b; });
  }

  function internalBetInfo(b) {
    if (!b || !NUMBET_LABEL[b.type]) return null;
    var nums = betNumbers(b);
    if (!nums) return null;
    var label = NUMBET_LABEL[b.type] + ' ' + nums.join('-');
    return {
      name: label,
      chips: 1,
      coverage: nums,
      composition: label + ' (' + NUMBET_ODDS[b.type] + ')',
      description: label + ' · paga ' + NUMBET_ODDS[b.type] + ' · cubre ' + nums.join(', ')
    };
  }

  function betInfo(b) {
    if (!b) return null;
    if (b.type === 'call') return callBetInfo(b);
    if (NUMBET_LABEL[b.type]) return internalBetInfo(b);
    return null;
  }

  function buildZones() {
    if (!zonesLayer || !zeroCombosEl) return;
    zonesLayer.innerHTML = '';
    zeroCombosEl.innerHTML = '';
    comboButtons = [];
    ['split', 'street', 'corner', 'line'].forEach(function (type) {
      var combos = NUMBER_COMBOS[type] || [];
      combos.forEach(function (nums) {
        var fixed = nums.indexOf(0) !== -1;
        var btn = document.createElement('button');
        btn.type = 'button';
        var label = NUMBET_KIND[type] + ' ' + nums.join('-');
        btn.className = 'rlt-zone rlt-zone-' + type + (fixed ? ' rlt-zero-zone' : '');
        btn.setAttribute('data-bet-type', type);
        btn.setAttribute('data-numbers', nums.join(','));
        btn.setAttribute('title', label + ' · paga ' + NUMBET_ODDS[type]);
        btn.setAttribute('aria-label', label + ', paga ' + NUMBET_ODDS[type]);
        if (fixed) {
          var lbl = document.createElement('span');
          lbl.className = 'rlt-zone-label';
          var short = type === 'split' ? 'Cab ' : type === 'street' ? 'Calle ' : 'Esq ';
          lbl.textContent = short + nums.join('-');
          btn.appendChild(lbl);
          zeroCombosEl.appendChild(btn);
        } else {
          var dot = document.createElement('span');
          dot.className = 'rlt-zone-dot';
          btn.appendChild(dot);
          zonesLayer.appendChild(btn);
        }
        var chip = document.createElement('span');
        chip.className = 'rlt-zone-chip';
        btn.appendChild(chip);
        comboButtons.push({ btn: btn, type: type, numbers: nums.slice(), fixed: fixed });
      });
    });
    layoutZones();
  }

  function cellByNumber(n) {
    return gridEl ? gridEl.querySelector('[data-bet-type="straight"][data-bet-value="' + n + '"]') : null;
  }

  function layoutZones() {
    if (!gridEl || !zonesLayer) return;
    var gr = gridEl.getBoundingClientRect();
    /* Grilla vertical nativa (portrait): 3 columnas x 12 filas.
       En vertical las calles (1-2-3) son filas y su borde exterior es el derecho
       (lado de las docenas); las líneas (1-6) van en el borde derecho entre dos filas. */
    var verticalGrid = gr.height > gr.width * 1.2;
    comboButtons.forEach(function (cb) {
      if (cb.fixed) return;
      var rects = [];
      for (var i = 0; i < cb.numbers.length; i++) {
        var cell = cellByNumber(cb.numbers[i]);
        if (cell) rects.push(cell.getBoundingClientRect());
      }
      if (!rects.length) return;
      var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      rects.forEach(function (r) {
        left = Math.min(left, r.left);
        top = Math.min(top, r.top);
        right = Math.max(right, r.right);
        bottom = Math.max(bottom, r.bottom);
      });
      var w, h, ax, ay;
      if (cb.type === 'split' || cb.type === 'corner') {
        var cx = 0, cy = 0;
        rects.forEach(function (r) { cx += r.left + r.width / 2; cy += r.top + r.height / 2; });
        ax = cx / rects.length;
        ay = cy / rects.length;
        w = verticalGrid ? 17 : 15;
        h = verticalGrid ? 17 : 15;
      } else if (cb.type === 'street') {
        if (verticalGrid) {
          ax = right - 1;
          ay = (top + bottom) / 2;
          w = 13;
          h = 18;
        } else {
          ax = (left + right) / 2;
          ay = bottom - 1;
          w = 24;
          h = 12;
        }
      } else {
        if (verticalGrid) {
          ax = right - 1;
          ay = (top + bottom) / 2;
          w = 13;
          h = 11;
        } else {
          ax = (left + right) / 2;
          ay = bottom - 1;
          w = 36;
          h = 12;
        }
      }
      cb.btn.style.width = w + 'px';
      cb.btn.style.height = h + 'px';
      cb.btn.style.left = (ax - gr.left - w / 2).toFixed(1) + 'px';
      cb.btn.style.top = (ay - gr.top - h / 2).toFixed(1) + 'px';
    });
  }

  function buildRacetrack() {
    if (!trackOval) return;
    var svg = document.getElementById('rlt-track-svg');
    if (!svg) return;
    var W = trackOval.clientWidth || 1000;
    var H = trackOval.clientHeight || 170;
    if (W < 240) W = 1000;
    if (H < 90) H = 170;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    /* Pista vertical nativa (portrait): estadio parado con arcos arriba/abajo y
       rectas laterales largas; los números/etiquetas son texto horizontal (sin rotar). */
    var verticalTrack = H > W * 1.15 && W < 700;
    var band, half, R, L, arc, P, step, pointAt;
    if (verticalTrack) {
      var cxV = W / 2;
      var marginX = Math.max(6, W * 0.045);
      band = Math.min(42, Math.max(26, W * 0.17));
      half = band / 2;
      R = Math.max(30, (W - 2 * marginX - band) / 2);
      var topV = half + 8;
      var bottomV = H - half - 8;
      L = Math.max(40, (bottomV - topV) - 2 * R);
      arc = Math.PI * R;
      P = 2 * L + 2 * arc;
      step = P / TRACK_ORDER.length;
      pointAt = function (s, offset) {
        s = ((s % P) + P) % P;
        var rr = R + offset;
        if (s < L) return [cxV + R + offset, topV + R + s];
        if (s < L + arc) {
          var a = ((s - L) / arc) * Math.PI;
          return [cxV + rr * Math.cos(a), bottomV - R + rr * Math.sin(a)];
        }
        if (s < 2 * L + arc) {
          var d = s - L - arc;
          return [cxV - R - offset, bottomV - R - d];
        }
        var a2 = Math.PI + ((s - 2 * L - arc) / arc) * Math.PI;
        return [cxV + rr * Math.cos(a2), topV + R + rr * Math.sin(a2)];
      };
    } else {
      var cy = H / 2;
      var marginY = Math.max(5, H * 0.065);
      band = Math.min(44, Math.max(22, H * 0.19));
      half = band / 2;
      R = Math.max(22, (H - 2 * marginY - band) / 2);
      var left = half + 8;
      var right = W - half - 8;
      L = Math.max(40, (right - left) - 2 * R);
      arc = Math.PI * R;
      P = 2 * L + 2 * arc;
      step = P / TRACK_ORDER.length;
      pointAt = function (s, offset) {
        s = ((s % P) + P) % P;
        var rr = R + offset;
        if (s < L) return [left + R + s, cy - R - offset];
        if (s < L + arc) {
          var a = -Math.PI / 2 + ((s - L) / arc) * Math.PI;
          return [right - R + rr * Math.cos(a), cy + rr * Math.sin(a)];
        }
        if (s < 2 * L + arc) {
          var d = s - L - arc;
          return [right - R - d, cy + R + offset];
        }
        var a2 = Math.PI / 2 + ((s - 2 * L - arc) / arc) * Math.PI;
        return [left + R + rr * Math.cos(a2), cy + rr * Math.sin(a2)];
      };
    }

    function stadiumPath(offset) {
      var n = 220;
      var d = '';
      for (var i = 0; i < n; i++) {
        var p = pointAt((i / n) * P, offset);
        d += (i === 0 ? 'M' : 'L') + p[0].toFixed(2) + ' ' + p[1].toFixed(2) + ' ';
      }
      return d + 'Z';
    }

    function cellPath(s0, s1) {
      var outer = [];
      var inner = [];
      var n = 10;
      for (var i = 0; i <= n; i++) {
        var s = s0 + ((s1 - s0) * i) / n;
        outer.push(pointAt(s, half));
      }
      for (var j = n; j >= 0; j--) {
        var s2 = s0 + ((s1 - s0) * j) / n;
        inner.push(pointAt(s2, -half));
      }
      var d = '';
      for (var a = 0; a < outer.length; a++) {
        d += (a === 0 ? 'M' : 'L') + outer[a][0].toFixed(2) + ' ' + outer[a][1].toFixed(2) + ' ';
      }
      for (var b = 0; b < inner.length; b++) {
        d += 'L' + inner[b][0].toFixed(2) + ' ' + inner[b][1].toFixed(2) + ' ';
      }
      return d + 'Z';
    }

    svg.appendChild(svgEl('path', {
      d: stadiumPath(half + 5),
      fill: 'rgba(3,18,11,0.55)',
      stroke: 'rgba(245,196,81,0.58)',
      'stroke-width': 2.4
    }));
    svg.appendChild(svgEl('path', {
      d: stadiumPath(-half - 5),
      fill: 'rgba(6,30,20,0.55)',
      stroke: 'rgba(245,196,81,0.22)',
      'stroke-width': 1.2
    }));

    var fontSize = verticalTrack ? Math.max(11, Math.min(15, band * 0.42)) : Math.max(10, Math.min(14, band * 0.43));
    for (var i = 0; i < TRACK_ORDER.length; i++) {
      var n = TRACK_ORDER[i];
      var s0 = i * step;
      var s1 = (i + 1) * step;
      var mid = (i + 0.5) * step;
      var color = n === 0 ? 'green' : (REDS.indexOf(n) !== -1 ? 'red' : 'black');
      var cell = svgEl('path', {
        class: 'rlt-track-num rlt-track-cell is-' + color + (lastShownNumber === n ? ' is-winning-number' : ''),
        'data-bet-type': 'straight',
        'data-bet-value': String(n),
        'data-track-number': String(n),
        d: cellPath(s0, s1),
        fill: n === 0 ? '#15803d' : (color === 'red' ? '#b91c1c' : '#101827'),
        stroke: 'rgba(248,231,181,0.55)',
        'stroke-width': '1',
        'stroke-linejoin': 'round',
        tabindex: '0',
        role: 'button',
        'aria-label': 'Pleno al ' + n + ' en la pista'
      });
      var title = svgEl('title', {});
      title.textContent = 'Pleno ' + n + ' · paga 35:1 · clic para sumar ficha';
      cell.appendChild(title);
      svg.appendChild(cell);

      var c = pointAt(mid, 0);
      var txt = svgEl('text', {
        class: 'rlt-track-label',
        x: c[0].toFixed(2),
        y: c[1].toFixed(2),
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        'font-size': fontSize.toFixed(1)
      });
      txt.textContent = String(n);
      svg.appendChild(txt);

      var dp = pointAt(mid, -half * 0.68);
      svg.appendChild(svgEl('circle', {
        class: 'rlt-track-chip-dot',
        cx: dp[0].toFixed(2),
        cy: dp[1].toFixed(2),
        r: Math.max(2.4, band * 0.09).toFixed(2),
        'data-track-dot': String(n),
        opacity: '0'
      }));
      var wp = pointAt(mid, -half * 0.72);
      svg.appendChild(svgEl('circle', {
        class: 'rlt-track-win-chip',
        'data-track-win': String(n),
        cx: wp[0].toFixed(2),
        cy: wp[1].toFixed(2),
        r: Math.max(4.5, band * 0.16).toFixed(2),
        opacity: lastShownNumber === n ? '1' : '0'
      }));
    }
  }

  function playViewEnter() {
    if (!feltWrapEl) return;
    if (viewEnterTimer) { clearTimeout(viewEnterTimer); viewEnterTimer = null; }
    feltWrapEl.classList.remove('rlt-view-enter');
    void feltWrapEl.offsetWidth;
    feltWrapEl.classList.add('rlt-view-enter');
    var finish = function () {
      if (!feltWrapEl) return;
      feltWrapEl.classList.remove('rlt-view-enter');
      if (viewEnterTimer) { clearTimeout(viewEnterTimer); viewEnterTimer = null; }
      if (tableView === 'felt') layoutZones();
    };
    feltWrapEl.addEventListener('animationend', finish, { once: true });
    viewEnterTimer = setTimeout(finish, 550);
  }

  function setTableView(view, animate) {
    var next = view === 'track' ? 'track' : 'felt';
    var changed = next !== tableView;
    tableView = next;
    document.body.classList.toggle('rlt-track-mode', tableView === 'track');
    viewBtns.forEach(function (b) {
      var active = b.getAttribute('data-view') === tableView;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (tableView === 'track') {
      buildRacetrack();
      renderBets();
      if (lastShownNumber !== null) highlightBoardNumber(lastShownNumber);
    } else {
      setTimeout(layoutZones, 40);
    }
    if (changed && animate === true) playViewEnter();
    if (wheelV2) setTimeout(function () { try { wheelV2.resize(); } catch (e) {} }, 30);
  }

  function betCoverage(b) {
    if (!b) return [];
    if (b.type === 'call') {
      var ci = callBetInfo(b);
      return ci ? ci.coverage : [];
    }
    if (NUMBET_LABEL[b.type]) return betNumbers(b) || [];
    var out = [];
    var i;
    if (b.type === 'straight') return [Number(b.value)];
    if (b.type === 'red') return REDS.slice();
    if (b.type === 'black') {
      for (i = 1; i <= 36; i++) if (REDS.indexOf(i) === -1) out.push(i);
      return out;
    }
    if (b.type === 'even') {
      for (i = 2; i <= 36; i += 2) out.push(i);
      return out;
    }
    if (b.type === 'odd') {
      for (i = 1; i <= 35; i += 2) out.push(i);
      return out;
    }
    if (b.type === 'low') {
      for (i = 1; i <= 18; i++) out.push(i);
      return out;
    }
    if (b.type === 'high') {
      for (i = 19; i <= 36; i++) out.push(i);
      return out;
    }
    if (b.type === 'dozen') {
      var d = Number(b.value);
      for (i = (d - 1) * 12 + 1; i <= d * 12; i++) out.push(i);
      return out;
    }
    if (b.type === 'column') {
      var c = Number(b.value);
      for (i = 1; i <= 36; i++) if (((i - 1) % 3) + 1 === c) out.push(i);
      return out;
    }
    return out;
  }

  function updateCoverage() {
    if (!coverageEl) return;
    var seen = {};
    var count = 0;
    for (var i = 0; i < bets.length; i++) {
      var nums = betCoverage(bets[i]);
      for (var j = 0; j < nums.length; j++) {
        var n = nums[j];
        if (Number.isInteger(n) && n >= 0 && n <= 36 && !seen[n]) {
          seen[n] = true;
          count++;
        }
      }
    }
    var pct = count === 0 ? '0' : ((count / 37) * 100).toFixed(1).replace('.', ',');
    coverageEl.textContent = 'COBERTURA: ' + pct + '%';
    coverageEl.title = count + ' de 37 números cubiertos';
  }

  function previewZone(numbers, on) {
    if (!board) return;
    var set = {};
    (numbers || []).forEach(function (n) { set[n] = true; });
    var cells = board.querySelectorAll('[data-bet-type="straight"]');
    for (var i = 0; i < cells.length; i++) {
      var n = Number(cells[i].dataset.betValue);
      cells[i].classList.toggle('is-zone-preview', !!on && !!set[n]);
    }
  }

  function addNumbersBet(type, numbers) {
    if (spinning) return;
    var nums = numbers.slice().sort(function (a, b) { return a - b; });
    if (!isValidCombo(type, nums)) {
      showError('Apuesta inválida: combinación no permitida en el paño.');
      return;
    }
    if (bets.length >= CFG.maxBets) {
      showError('Máximo ' + CFG.maxBets + ' fichas por giro. Limpiá apuestas o girÁ.');
      return;
    }
    if (!checkFunds(chipCents)) return;
    bets.push({ type: type, numbers: nums, amountCents: chipCents });
    showError('');
    renderBets();
  }

  function removeComboBet(type, numbers) {
    if (spinning) return;
    var key = numbers.slice().sort(function (a, b) { return a - b; }).join(',');
    for (var i = bets.length - 1; i >= 0; i--) {
      var b = bets[i];
      var bn = betNumbers(b);
      if (b.type === type && bn && bn.join(',') === key) {
        bets.splice(i, 1);
        break;
      }
    }
    showError('');
    renderBets();
  }

  function callInfoForButton(btn) {
    var value = btn.getAttribute('data-call');
    var bet = { type: 'call', value: value };
    if (value === 'neighbors') bet.center = callCenterSel ? Number(callCenterSel.value) : 0;
    if (value === 'final') bet.digit = callDigitSel ? Number(callDigitSel.value) : 0;
    return { bet: bet, info: callBetInfo(bet) };
  }

  function updateCallButtonMeta() {
    callBtns.forEach(function (btn) {
      var res = callInfoForButton(btn);
      if (!res.info) return;
      btn.innerHTML = '<span>' + res.info.name + '</span> <em>' + res.info.chips + ' fichas</em>';
      btn.title = res.info.description;
      btn.setAttribute('aria-label', res.info.description);
    });
    trackCallBtns.forEach(function (btn) {
      var value = btn.getAttribute('data-call');
      var info = callBetInfo({ type: 'call', value: value });
      if (info) {
        btn.title = info.description;
        btn.setAttribute('aria-label', info.description);
      }
    });
  }

  function showCallDescription(btn) {
    if (!btn || !callDescEl) return;
    var res = callInfoForButton(btn);
    if (res.info) callDescEl.textContent = res.info.description;
  }

  function addCallBet(value) {
    if (spinning) return;
    var bet = { type: 'call', value: value, amountCents: chipCents };
    if (value === 'neighbors') bet.center = callCenterSel ? Number(callCenterSel.value) : 0;
    if (value === 'final') bet.digit = callDigitSel ? Number(callDigitSel.value) : 0;
    var comps = callComponents(bet);
    if (!comps.length) {
      showError('Jugada anunciada inválida.');
      return;
    }
    if (bets.length >= CFG.maxBets) {
      showError('Máximo ' + CFG.maxBets + ' fichas por giro. Limpiá apuestas o girÁ.');
      return;
    }
    var cost = callChipCount(bet) * bet.amountCents;
    if (!checkFunds(cost)) return;
    bets.push(bet);
    showError('');
    renderBets();
  }

  function renderCalls() {
    if (!callsActiveEl) return;
    var active = [];
    for (var i = 0; i < bets.length; i++) {
      var info = betInfo(bets[i]);
      if (!info) continue;
      active.push({ bet: bets[i], info: info, index: i, cost: betCostCents(bets[i]) });
    }
    callsActiveEl.innerHTML = '';
    if (!active.length) {
      var empty = document.createElement('li');
      empty.className = 'muted small own-history-empty';
      empty.textContent = 'Todavía no agregaste jugadas anunciadas.';
      callsActiveEl.appendChild(empty);
    } else {
      active.forEach(function (a) {
        var li = document.createElement('li');
        li.className = 'rlt-call-item';
        var main = document.createElement('span');
        main.className = 'rlt-call-item-main';
        var nm = document.createElement('strong');
        nm.textContent = a.info.name;
        var meta = document.createElement('span');
        meta.className = 'rlt-call-item-meta';
        meta.textContent = a.info.chips + (a.info.chips === 1 ? ' ficha' : ' fichas') + ' × ' + money(a.bet.amountCents) + ' · total ' + money(a.cost);
        main.appendChild(nm);
        main.appendChild(meta);
        var rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'rlt-call-remove';
        rm.setAttribute('data-bet-index', String(a.index));
        rm.setAttribute('aria-label', 'Quitar ' + a.info.name);
        rm.textContent = '×';
        rm.disabled = spinning;
        li.appendChild(main);
        li.appendChild(rm);
        callsActiveEl.appendChild(li);
      });
    }
    var covered = {};
    active.forEach(function (a) {
      a.info.coverage.forEach(function (n) { covered[n] = true; });
    });
    if (board) {
      var numCells = board.querySelectorAll('[data-bet-type="straight"]');
      for (var j = 0; j < numCells.length; j++) {
        var num = Number(numCells[j].dataset.betValue);
        numCells[j].classList.toggle('is-call-covered', !!covered[num]);
      }
    }
  }

  /* ---------- Apuestas ---------- */

  function totalBetCents() {
    var t = 0;
    for (var i = 0; i < bets.length; i++) t += betCostCents(bets[i]);
    return t;
  }

  function renderBets() {
    var cells = board ? board.querySelectorAll('[data-bet-type]') : [];
    var totals = {};
    var comboBadges = {};
    for (var i = 0; i < bets.length; i++) {
      var b = bets[i];
      if (b.type === 'call') continue;
      if (NUMBET_LABEL[b.type]) {
        var ckey = b.type + ':' + betNumbers(b).join(',');
        comboBadges[ckey] = (comboBadges[ckey] || 0) + b.amountCents;
        continue;
      }
      var key = b.type + ':' + (b.value === undefined ? '' : b.value);
      totals[key] = (totals[key] || 0) + b.amountCents;
    }
    comboButtons.forEach(function (cb) {
      var ck = cb.type + ':' + cb.numbers.join(',');
      var cAmt = comboBadges[ck] || 0;
      cb.btn.classList.toggle('has-chip', cAmt > 0);
      var chipEl = cb.btn.querySelector('.rlt-zone-chip');
      if (chipEl) chipEl.textContent = cAmt > 0 ? fmtChip(cAmt) : '';
      if (cAmt > 0) cb.btn.setAttribute('data-chip', fmtChip(cAmt));
      else cb.btn.removeAttribute('data-chip');
    });
    for (var j = 0; j < cells.length; j++) {
      var cell = cells[j];
      /* Las zonas internas (caballo/calle/esquina/línea) ya se actualizaron arriba */
      if (cell.classList && cell.classList.contains('rlt-zone')) continue;
      var ck = cell.dataset.betType + ':' + (cell.dataset.betValue === undefined ? '' : cell.dataset.betValue);
      var amount = totals[ck] || 0;
      var stack = cell.querySelector('.rlt-stack');
      if (!stack) {
        var svgNum = cell.getAttribute ? cell.getAttribute('data-bet-value') : cell.dataset.betValue;
        cell.classList.toggle('has-chip', amount > 0);
        var dot = document.querySelector('#rlt-track-svg .rlt-track-chip-dot[data-track-dot="' + svgNum + '"]');
        if (dot) dot.setAttribute('opacity', amount > 0 ? '1' : '0');
        continue;
      }
      stack.innerHTML = '';
      if (amount > 0) {
        var chip = document.createElement('span');
        chip.className = 'rlt-chip';
        chip.textContent = fmtChip(amount);
        stack.appendChild(chip);
        cell.classList.add('has-chip');
      } else {
        cell.classList.remove('has-chip');
      }
    }
    if (totalBetEl) totalBetEl.textContent = money(totalBetCents());
    updateAvailable();
    if (clearBtn) clearBtn.disabled = spinning || bets.length === 0;
    if (undoBtn) undoBtn.disabled = spinning || bets.length === 0;
    if (repeatBtn) repeatBtn.disabled = spinning || !lastBet || lastBet.length === 0;
    renderCalls();
    updateCoverage();
  }

  function undoLastBet() {
    if (spinning || !bets.length) return;
    bets.pop();
    showError('');
    renderBets();
  }

  function addBetFromCell(cell) {
    if (spinning || !cell) return;
    var type = cell.dataset.betType || cell.getAttribute('data-bet-type');
    if (!type) return;
    if (bets.length >= CFG.maxBets) {
      showError('Máximo ' + CFG.maxBets + ' fichas por giro. Limpiá apuestas o girÁ.');
      return;
    }
    if (!checkFunds(chipCents)) return;
    var bet = { type: type, amountCents: chipCents };
    var valAttr = cell.dataset.betValue !== undefined ? cell.dataset.betValue : cell.getAttribute('data-bet-value');
    if (valAttr !== null && valAttr !== undefined) bet.value = Number(valAttr);
    bets.push(bet);
    showError('');
    renderBets();
  }

  function removeBetFromCell(cell) {
    if (spinning || !cell) return;
    var type = cell.dataset.betType || cell.getAttribute('data-bet-type');
    var rawVal = cell.dataset.betValue !== undefined ? cell.dataset.betValue : cell.getAttribute('data-bet-value');
    var hasValue = rawVal !== null && rawVal !== undefined;
    var value = hasValue ? Number(rawVal) : undefined;
    for (var i = bets.length - 1; i >= 0; i--) {
      if (bets[i].type === type && (!hasValue || bets[i].value === value)) {
        bets.splice(i, 1);
        break;
      }
    }
    showError('');
    renderBets();
  }

  function repeatLastBet() {
    if (spinning || !lastBet || lastBet.length === 0) return;
    var copy = cloneBetList(lastBet);
    var total = 0;
    for (var i = 0; i < copy.length; i++) total += betCostCents(copy[i]);
    if (!checkFunds(total, 0)) return;
    bets = copy; // reemplaza las fichas actuales, no las suma
    showError('');
    renderBets();
  }

  /* ---------- Historial ---------- */

  function renderHistory() {
    historyEl.innerHTML = '';
    historyCount.textContent = history.length + ' de 10';
    if (!history.length) {
      var empty = document.createElement('li');
      empty.className = 'muted small own-history-empty';
      empty.textContent = 'Todavía no giraste en esta sesión.';
      historyEl.appendChild(empty);
      return;
    }
    history.forEach(function (h) {
      var li = document.createElement('li');
      li.className = 'own-history-item' + (h.totalWinCents > 0 ? ' is-win' : '');
      var top = document.createElement('span');
      top.className = 'crash-history-top';
      var ball = document.createElement('span');
      ball.className = 'rlt-history-ball is-' + h.color;
      ball.textContent = String(h.number);
      var amount = document.createElement('span');
      amount.className = 'crash-history-amount ' + (h.totalWinCents > 0 ? 'pos' : 'neg');
      amount.textContent = h.totalWinCents > 0 ? '+' + money(h.totalWinCents - h.totalBetCents) : '−' + money(h.totalBetCents);
      top.appendChild(ball);
      top.appendChild(amount);
      var detail = document.createElement('span');
      detail.className = 'own-history-detail';
      var d = h.at ? new Date(h.at) : new Date();
      var time = isNaN(d.getTime()) ? '' : d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      detail.textContent = 'Salió ' + h.number + ' · apostó ' + money(h.totalBetCents) + ' · premio ' + money(h.totalWinCents) + ' · ' + time;
      li.appendChild(top);
      li.appendChild(detail);
      historyEl.appendChild(li);
    });
  }

  function ballColor(n) {
    if (n === 0) return 'green';
    return REDS.indexOf(n) !== -1 ? 'red' : 'black';
  }

  function renderStats() {
    if (recentEl) {
      recentEl.innerHTML = '';
      if (!recentSpins.length) {
        var empty = document.createElement('span');
        empty.className = 'muted small';
        empty.textContent = 'Sin giros.';
        recentEl.appendChild(empty);
      } else {
        recentSpins.slice(0, 20).forEach(function (h) {
          var b = document.createElement('span');
          b.className = 'rlt-history-ball rlt-stat-ball is-' + h.color;
          b.textContent = String(h.number);
          recentEl.appendChild(b);
        });
      }
    }
    var counts = {};
    var lastSeen = {};
    recentSpins.forEach(function (h, idx) {
      counts[h.number] = (counts[h.number] || 0) + 1;
      if (lastSeen[h.number] === undefined) lastSeen[h.number] = idx;
    });
    var hotNums = [];
    for (var n = 0; n <= 36; n++) if (counts[n]) hotNums.push(n);
    hotNums.sort(function (a, b) {
      if (counts[b] !== counts[a]) return counts[b] - counts[a];
      return lastSeen[a] - lastSeen[b];
    });
    var coldNums = [];
    for (var m = 0; m <= 36; m++) coldNums.push(m);
    coldNums.sort(function (a, b) {
      var ca = counts[a] || 0, cb2 = counts[b] || 0;
      if (ca !== cb2) return ca - cb2;
      return a - b;
    });
    function fillTemp(el, nums) {
      if (!el) return;
      el.innerHTML = '';
      if (!nums.length) {
        var dash = document.createElement('span');
        dash.className = 'muted small';
        dash.textContent = '—';
        el.appendChild(dash);
        return;
      }
      nums.slice(0, 5).forEach(function (num) {
        var item = document.createElement('span');
        item.className = 'rlt-temp-item';
        var b = document.createElement('span');
        b.className = 'rlt-history-ball rlt-stat-ball is-' + ballColor(num);
        b.textContent = String(num);
        var cnt = document.createElement('span');
        cnt.className = 'rlt-temp-count';
        cnt.textContent = '×' + (counts[num] || 0);
        item.appendChild(b);
        item.appendChild(cnt);
        el.appendChild(item);
      });
    }
    fillTemp(hotEl, hotNums.length ? hotNums : []);
    fillTemp(coldEl, coldNums);
  }

  async function loadHistory() {
    try {
      var res = await fetch('/api/ruleta/history', { headers: { 'Accept': 'application/json' } });
      if (!res.ok) return;
      var payload = await res.json();
      if (payload && Array.isArray(payload.spins)) {
        history = payload.spins.slice(0, 10);
        recentSpins = payload.spins.slice(0, 20).map(function (s) {
          return { number: Number(s.number), color: s.color };
        });
        renderHistory();
        renderStats();
      }
    } catch (e) { /* historial solo informativo */ }
  }

  /* ---------- Giro ---------- */

  function setSpinning(on) {
    spinning = on;
    document.body.classList.toggle('rlt-spinning', on);
    if (board) board.classList.toggle('is-locked', on);
    if (spinBtn) {
      spinBtn.disabled = on;
      var spinLabel = spinBtn.querySelector('.rlt-spin-label');
      if (spinLabel) spinLabel.textContent = on ? 'GIRANDO…' : 'GIRAR';
      else spinBtn.textContent = on ? 'GIRANDO…' : 'GIRAR';
      if (on) spinBtn.setAttribute('aria-busy', 'true');
      else spinBtn.removeAttribute('aria-busy');
    }
    for (var i = 0; i < chipEls.length; i++) chipEls[i].disabled = on;
    for (var j = 0; j < callBtns.length; j++) callBtns[j].disabled = on;
    for (var k = 0; k < callSelects.length; k++) callSelects[k].disabled = on;
    for (var z = 0; z < comboButtons.length; z++) comboButtons[z].btn.disabled = on;
    if (quickToggle) quickToggle.disabled = on;
    if (partageToggle) partageToggle.disabled = on;
    if (fullBtn) fullBtn.disabled = on;
    if (undoBtn) undoBtn.disabled = on || bets.length === 0;
    if (clearBtn) clearBtn.disabled = on || bets.length === 0;
    if (repeatBtn) repeatBtn.disabled = on || !lastBet || lastBet.length === 0;
    if (callsActiveEl) {
      var removeBtns = callsActiveEl.querySelectorAll('.rlt-call-remove');
      for (var r = 0; r < removeBtns.length; r++) removeBtns[r].disabled = on;
    }
  }

  function highlightWinningSector(number) {
    if (!wheelEl) return;
    var target = number === null || number === undefined ? null : String(number);
    var paths = wheelEl.querySelectorAll('.rlt-sector');
    for (var i = 0; i < paths.length; i++) {
      paths[i].classList.toggle('is-winning', target !== null && paths[i].getAttribute('data-number') === target);
    }
  }

  function highlightBoardNumber(number) {
    if (!board) return;
    var target = number === null || number === undefined ? null : String(number);
    var oldMarkers = board.querySelectorAll('.rlt-winner-chip');
    for (var m = 0; m < oldMarkers.length; m++) oldMarkers[m].remove();
    var cells = board.querySelectorAll('[data-bet-type="straight"]');
    for (var i = 0; i < cells.length; i++) {
      cells[i].classList.toggle('is-winning-number', target !== null && cells[i].dataset.betValue === target);
    }
    var trackChips = document.querySelectorAll('.rlt-track-win-chip');
    for (var t = 0; t < trackChips.length; t++) {
      trackChips[t].setAttribute('opacity', target !== null && trackChips[t].getAttribute('data-track-win') === target ? '1' : '0');
    }
    if (target !== null) {
      var winCell = board.querySelector('.rlt-cell[data-bet-type="straight"][data-bet-value="' + target + '"]');
      if (winCell) {
        var marker = document.createElement('span');
        marker.className = 'rlt-winner-chip';
        marker.setAttribute('aria-hidden', 'true');
        winCell.appendChild(marker);
      }
    }
  }

  function burstConfetti() {
    if (!confettiEl) return;
    confettiEl.innerHTML = '';
    var colors = ['#f5c451', '#fde68a', '#22c55e', '#f87171', '#ffffff'];
    for (var i = 0; i < 14; i++) {
      var p = document.createElement('span');
      p.className = 'rlt-confetti-piece';
      p.style.setProperty('--cx', (Math.random() * 100).toFixed(1) + '%');
      p.style.setProperty('--cy', (-20 - Math.random() * 40).toFixed(1) + 'px');
      p.style.setProperty('--cr', (Math.random() * 360).toFixed(0) + 'deg');
      p.style.setProperty('--cc', colors[i % colors.length]);
      p.style.setProperty('--cd', (600 + Math.random() * 500).toFixed(0) + 'ms');
      confettiEl.appendChild(p);
    }
    setTimeout(function () {
      if (confettiEl) confettiEl.innerHTML = '';
    }, 1400);
  }

  function clearResultForSpin() {
    lastShownNumber = null;
    highlightWinningSector(null);
    highlightBoardNumber(null);
    resultBall.textContent = '—';
    resultBall.dataset.color = 'none';
    resultEl.classList.remove('is-win');
    resultEl.textContent = 'Girando…';
    if (breakdownEl) {
      breakdownEl.hidden = true;
      breakdownEl.innerHTML = '';
    }
    if (confettiEl) confettiEl.innerHTML = '';
    lastWinEl.textContent = money(0);
  }

  function renderBreakdown(payload) {
    if (!breakdownEl) return;
    breakdownEl.innerHTML = '';
    var lines = [];
    var partageTotal = 0;
    if (payload && Array.isArray(payload.payouts)) {
      payload.payouts.forEach(function (p) {
        if (p && p.partageRefundCents > 0) partageTotal += p.partageRefundCents;
        if (!p || p.type !== 'call' || !Array.isArray(p.components)) return;
        p.components.forEach(function (c) {
          if (c.winCents > 0) {
            var lbl = String(c.label || '').trim();
            if (lbl) lbl = lbl.charAt(0).toLowerCase() + lbl.slice(1);
            lines.push('Cayó ' + payload.number + ' → ' + lbl + ': +' + money(c.winCents));
          }
        });
      });
    }
    if (partageTotal > 0) {
      lines.unshift(payload.number + ' · La Partage: devuelve ' + money(partageTotal));
    }
    if (!lines.length) {
      breakdownEl.hidden = true;
      return;
    }
    lines.forEach(function (line) {
      var div = document.createElement('div');
      div.className = 'rlt-breakdown-line';
      div.textContent = line;
      breakdownEl.appendChild(div);
    });
    breakdownEl.hidden = false;
  }

  function showResult(payload) {
    lastShownNumber = payload.number;
    highlightWinningSector(payload.number);
    highlightBoardNumber(payload.number);
    var colorLabel = payload.color === 'red' ? 'Rojo' : payload.color === 'black' ? 'Negro' : 'Verde';
    resultBall.textContent = String(payload.number);
    resultBall.dataset.color = payload.color;
    resultBall.classList.remove('is-pop');
    void resultBall.offsetWidth;
    resultBall.classList.add('is-pop');
    if (payload.totalWinCents > 0) {
      resultEl.classList.add('is-win');
      resultEl.textContent = 'Salió ' + payload.number + ' · ' + colorLabel + ' · ganaste ' + money(payload.totalWinCents) + '.';
      setTimeout(burstConfetti, 0);
    } else {
      resultEl.classList.remove('is-win');
      resultEl.textContent = 'Salió ' + payload.number + ' · ' + colorLabel + ' · sin premio.';
    }
    lastWinEl.textContent = money(payload.totalWinCents);
    renderBreakdown(payload);
  }

  async function spin() {
    if (spinning) return;
    showError('');
    if (!bets.length) {
      showError('Poné al menos una ficha en la mesa antes de girar.');
      return;
    }
    var placedBets = cloneBetList(bets);
    setSpinning(true);
    clearResultForSpin();
    var httpOk = false;
    var payload = null;
    try {
      var res = await fetch('/api/ruleta/spin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bets: bets, laPartage: laPartage })
      });
      httpOk = res.ok;
      try { payload = await res.json(); } catch (e) { payload = null; }
    } catch (e) {
      payload = { error: { code: 'NETWORK', message: 'No se pudo conectar con el servidor. Probá de nuevo.' } };
    }

    if (!httpOk || !payload || payload.error || typeof payload.number !== 'number') {
      var err = (payload && payload.error) || { code: 'ERROR', message: 'No se pudo completar el giro.' };
      var msg = err.code === 'INSUFFICIENT_FUNDS'
        ? 'Saldo insuficiente para esta apuesta.'
        : (err.message || 'No se pudo completar el giro.');
      setSpinning(false);
      resultEl.textContent = 'No se pudo completar el giro.';
      showError(msg);
      if (payload && typeof payload.balanceCents === 'number') setBalance(payload.balanceCents);
      return;
    }

    // La plata ya se movió en el server. Guardamos la respuesta, pero no
    // pintamos nada hasta que la pelotita termine de frenar en el casillero.
    await animateSpin(payload.number);
    // Un frame más para que se pinte la pelotita ya quieta antes de revelar.
    await new Promise(function (resolve) {
      requestAnimationFrame(function () { resolve(); });
    });

    saveLastBet(placedBets);
    setSpinning(false);
    setBalance(payload.balanceCents);
    showResult(payload);
    history.unshift({
      number: payload.number,
      color: payload.color,
      totalBetCents: payload.betCents,
      totalWinCents: payload.totalWinCents,
      at: new Date().toISOString()
    });
    if (history.length > 10) history.length = 10;
    recentSpins.unshift({ number: payload.number, color: payload.color });
    if (recentSpins.length > 20) recentSpins.length = 20;
    bets = [];
    renderBets();
    setTimeout(function () {
      renderHistory();
      renderStats();
    }, 0);
  }

  /* ---------- Eventos ---------- */

  function updateRtpInfo() {
    if (!rtpInfoEl) return;
    rtpInfoEl.textContent = laPartage
      ? 'La Partage ON · RTP chances simples ' + RTP_PARTAGE_LABEL + ' · resto ' + RTP_LABEL
      : 'RTP ' + RTP_LABEL + ' · con La Partage: ' + RTP_PARTAGE_LABEL + ' en simples';
  }

  /* ---------- Pantalla completa Ruleta: API nativa o pseudo-FS (iPhone Safari) ---------- */
  var fsPseudo = false;
  var fsPrevScroll = 0;
  function nativeFsAvailable() {
    return !!(stageEl && document.fullscreenEnabled && typeof stageEl.requestFullscreen === 'function');
  }
  function syncFullscreenState() {
    var nativeOn = !!document.fullscreenElement;
    var pseudoOn = fsPseudo && !nativeOn;
    var active = nativeOn || pseudoOn;
    document.body.classList.toggle('rlt-pseudo-fs', pseudoOn);
    document.body.classList.toggle('rlt-fs-on', active);
    if (fullBtn) {
      var label = active ? 'Salir de pantalla completa' : 'Pantalla completa';
      if (fullBtn.lastChild && fullBtn.lastChild.nodeType === 3) fullBtn.lastChild.textContent = ' ' + label;
      else fullBtn.textContent = label;
      fullBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      fullBtn.setAttribute('aria-label', label);
      fullBtn.title = label;
    }
    if (fsFab) {
      fsFab.classList.toggle('is-on', active);
      fsFab.setAttribute('aria-pressed', active ? 'true' : 'false');
      fsFab.setAttribute('aria-label', active ? 'Salir de pantalla completa' : 'Pantalla completa');
      fsFab.title = active ? 'Salir de pantalla completa' : 'Pantalla completa';
    }
    if (fsExit) fsExit.hidden = !pseudoOn;
    if (wheelV2) { try { wheelV2.resize(); } catch (e) {} }
    try { layoutZones(); } catch (e) {}
  }
  function updateFullscreenLabel() {
    syncFullscreenState();
  }
  function relayoutAfterFs() {
    setTimeout(function () {
      if (wheelV2) { try { wheelV2.resize(); } catch (e) {} }
      if (typeof layoutZones === 'function') layoutZones();
    }, 80);
  }
  function enterPseudoFs() {
    if (fsPseudo) return;
    fsPrevScroll = window.scrollY || window.pageYOffset || 0;
    fsPseudo = true;
    syncFullscreenState();
    try { window.scrollTo(0, 0); } catch (e) {}
    relayoutAfterFs();
  }
  function exitPseudoFs() {
    if (!fsPseudo) return;
    fsPseudo = false;
    syncFullscreenState();
    try { window.scrollTo(0, fsPrevScroll); } catch (e) {}
    relayoutAfterFs();
  }
  function toggleFullscreen() {
    if (!stageEl) return;
    if (document.fullscreenElement) {
      try { if (document.exitFullscreen) document.exitFullscreen(); } catch (e) {}
      return;
    }
    if (fsPseudo) { exitPseudoFs(); return; }
    if (nativeFsAvailable()) {
      try {
        var p = stageEl.requestFullscreen();
        if (p && typeof p.then === 'function') {
          p.then(relayoutAfterFs, function () { enterPseudoFs(); });
        }
        return;
      } catch (e) { /* cae al pseudo-fullscreen */ }
    }
    enterPseudoFs();
  }

  if (board) {
    board.addEventListener('click', function (ev) {
      var trackCall = ev.target && ev.target.closest ? ev.target.closest('.rlt-track-call') : null;
      if (trackCall) {
        if (spinning) return;
        addCallBet(trackCall.getAttribute('data-call'));
        return;
      }
      var zone = ev.target && ev.target.closest ? ev.target.closest('.rlt-zone') : null;
      if (zone) {
        if (spinning) return;
        var ztype = zone.getAttribute('data-bet-type');
        var znums = zone.getAttribute('data-numbers').split(',').map(Number);
        addNumbersBet(ztype, znums);
        return;
      }
      var cell = ev.target && ev.target.closest ? ev.target.closest('[data-bet-type]') : null;
      if (cell) {
        // Lógica "tocá de nuevo para apostar"
        if (lastClickedCell === cell) {
          // Segundo clic en la misma celda: efectúa la apuesta
          clearTimeout(clickTimeout);
          clickTimeout = null;
          lastClickedCell = null;
          clickCount = 0;
          addBetFromCell(cell);
        } else {
          // Primer clic: seleccionar la celda y programar apuesta después de un timeout
          clearTimeout(clickTimeout);
          clickTimeout = setTimeout(function () {
            lastClickedCell = null;
            clickCount = 0;
          }, 1000);
          if (lastClickedCell) {
            clickCount++;
            if (clickCount >= 2 && lastClickedCell === cell) {
              // Doble clic detectado
              clearTimeout(clickTimeout);
              clickTimeout = null;
              lastClickedCell = null;
              clickCount = 0;
              addBetFromCell(cell);
            }
          } else {
            lastClickedCell = cell;
            clickCount = 1;
          }
        }
        return;
      }
    });
    board.addEventListener('contextmenu', function (ev) {
      var zone = ev.target && ev.target.closest ? ev.target.closest('.rlt-zone') : null;
      if (zone) {
        ev.preventDefault();
        removeComboBet(zone.getAttribute('data-bet-type'), zone.getAttribute('data-numbers').split(',').map(Number));
        return;
      }
      var cell = ev.target && ev.target.closest ? ev.target.closest('[data-bet-type]') : null;
      if (!cell) return;
      ev.preventDefault();
      removeBetFromCell(cell);
    });
    board.addEventListener('mouseover', function (ev) {
      var z = ev.target && ev.target.closest ? ev.target.closest('.rlt-zone') : null;
      if (z) previewZone(z.getAttribute('data-numbers').split(',').map(Number), true);
    });
    board.addEventListener('mouseout', function (ev) {
      var z = ev.target && ev.target.closest ? ev.target.closest('.rlt-zone') : null;
      if (z) previewZone(z.getAttribute('data-numbers').split(',').map(Number), false);
    });
    board.addEventListener('focusin', function (ev) {
      var z = ev.target && ev.target.closest ? ev.target.closest('.rlt-zone') : null;
      if (z) previewZone(z.getAttribute('data-numbers').split(',').map(Number), true);
    });
    board.addEventListener('focusout', function (ev) {
      var z = ev.target && ev.target.closest ? ev.target.closest('.rlt-zone') : null;
      if (z) previewZone(z.getAttribute('data-numbers').split(',').map(Number), false);
    });
  }

  for (var c = 0; c < chipEls.length; c++) {
    chipEls[c].addEventListener('click', function (ev) {
      if (spinning) return;
      var btn = ev.currentTarget;
      chipCents = Number(btn.dataset.cents);
      for (var j = 0; j < chipEls.length; j++) {
        chipEls[j].classList.toggle('is-active', Number(chipEls[j].dataset.cents) === chipCents);
      }
    });
  }

  callBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (spinning) return;
      showCallDescription(btn);
      addCallBet(btn.getAttribute('data-call'));
    });
    btn.addEventListener('mouseenter', function () { showCallDescription(btn); });
    btn.addEventListener('focus', function () { showCallDescription(btn); });
  });

  callSelects.forEach(function (sel) {
    sel.addEventListener('change', function () {
      updateCallButtonMeta();
      var btn = sel === callCenterSel ? document.getElementById('rlt-call-neighbors') : document.getElementById('rlt-call-final');
      showCallDescription(btn);
    });
  });

  if (callsActiveEl) {
    callsActiveEl.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest ? ev.target.closest('.rlt-call-remove') : null;
      if (!btn || spinning) return;
      var idx = Number(btn.getAttribute('data-bet-index'));
      if (Number.isInteger(idx) && idx >= 0 && idx < bets.length && betInfo(bets[idx])) {
        bets.splice(idx, 1);
        showError('');
        renderBets();
      }
    });
  }

  if (repeatBtn) {
    repeatBtn.addEventListener('click', repeatLastBet);
  }

  if (undoBtn) {
    undoBtn.addEventListener('click', undoLastBet);
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', function () {
      if (spinning) return;
      bets = [];
      showError('');
      renderBets();
    });
  }

  if (quickToggle) {
    quickToggle.addEventListener('change', function () { quickSpin = quickToggle.checked; });
  }

  if (partageToggle) {
    partageToggle.addEventListener('change', function () {
      laPartage = partageToggle.checked;
      updateRtpInfo();
    });
  }

  viewBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var view = btn.getAttribute('data-view');
      if (isPagerActive()) {
        goToPage(view === 'track' ? 3 : 2);
      } else {
        setTableView(view, true);
      }
    });
  });

  if (fullBtn) fullBtn.addEventListener('click', toggleFullscreen);
  if (fsFab) fsFab.addEventListener('click', toggleFullscreen);
  if (fsExit) fsExit.addEventListener('click', exitPseudoFs);
  document.addEventListener('fullscreenchange', syncFullscreenState);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && fsPseudo) exitPseudoFs();
  });
  document.addEventListener('visibilitychange', function () {
    document.body.classList.toggle('rlt-tab-hidden', document.hidden);
  });

  var tabBtns = Array.prototype.slice.call(document.querySelectorAll('.rlt-tab'));
  var toolPanels = Array.prototype.slice.call(document.querySelectorAll('.rlt-tool-panel'));
  function closeToolPanels(except) {
    toolPanels.forEach(function (p) {
      if (p !== except) p.hidden = true;
    });
    tabBtns.forEach(function (b) {
      var isExcept = except && b.getAttribute('data-panel') === except.getAttribute('data-panel');
      if (!isExcept) b.setAttribute('aria-expanded', 'false');
    });
  }
  tabBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var name = btn.getAttribute('data-panel');
      var panel = document.getElementById('rlt-panel-' + name);
      if (!panel) return;
      var willOpen = panel.hidden;
      closeToolPanels(willOpen ? panel : null);
      panel.hidden = !willOpen;
      btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (willOpen && name === 'calls') updateCallButtonMeta();
    });
  });
  var closePanelBtns = Array.prototype.slice.call(document.querySelectorAll('[data-close-panel]'));
  closePanelBtns.forEach(function (btn) {
    btn.addEventListener('click', function () { closeToolPanels(null); });
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') closeToolPanels(null);
  });

  if (form) {
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      spin();
    });
  }

  if (!wheelV2) {
    /* Respaldo: rueda SVG original si WebGL2 no está disponible */
    buildDeflectors();
    buildWheel();
    startWheelLoop();
  }
  buildRacetrack();
  buildZones();
  setTableView('felt');
  updateCallButtonMeta();
  updateRtpInfo();
  updateFullscreenLabel();
  syncPagerUi();
  renderBets();
  renderHistory();
  renderStats();
  loadHistory();
  window.addEventListener('resize', function () {
    if (wheelV2) { try { wheelV2.resize(); } catch (e) {} }
    layoutZones();
    if (tableView === 'track') {
      buildRacetrack();
      renderBets();
    }
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () {
      syncRotateOverlay();
      if (wheelV2) { try { wheelV2.resize(); } catch (e) {} }
      if (typeof layoutZones === 'function') layoutZones();
      if (tableView === 'track') {
        buildRacetrack();
        renderBets();
      }
    });
  }
  if (window.ResizeObserver && gridEl) {
    var zoneObserver = new ResizeObserver(function () {
      if (tableView === 'felt') layoutZones();
    });
    zoneObserver.observe(gridEl);
  }
  if (window.ResizeObserver && trackOval) {
    var trackObserver = new ResizeObserver(function () {
      if (tableView === 'track' && trackOval.clientWidth > 0) {
        buildRacetrack();
        renderBets();
      }
    });
    trackObserver.observe(trackOval);
  }
  setTimeout(function () {
    layoutZones();
    if (tableView === 'track') {
      buildRacetrack();
      renderBets();
    }
  }, 60);
})();
</script>`;
  return layout({ title: RULETA_GAME_NAME, user, body, active: 'ruleta' });
}

/* ------------------------------------------------------------------ */
/* Billetera                                                          */
/* ------------------------------------------------------------------ */

const TX_LABELS = {
  opening_balance: 'Apertura',
  deposit: 'Depósito',
  withdrawal: 'Retiro',
  bet: 'Apuesta',
  win: 'Premio',
  rollback: 'Reversión',
  adjustment: 'Ajuste',
};

const TX_ICONS = {
  opening_balance: 'gift',
  deposit: 'plus',
  withdrawal: 'minus',
  bet: 'game',
  win: 'trophy',
  rollback: 'refresh',
  adjustment: 'sliders',
};

const KIND_HINTS = {
  opening_balance: 'Saldo que ya tenías al migrar la base al ledger.',
  deposit: 'Fichas que entran desde la casa.',
  withdrawal: 'Fichas que vuelven a la casa.',
  bet: 'Apuesta debitada por el proveedor de juegos.',
  win: 'Premio acreditado por el proveedor de juegos.',
  rollback: 'Apuesta anulada: la plata vuelve al jugador.',
  adjustment: 'Ajuste manual de un administrador.',
};

// Parseo exacto de "100" o "25.50" a centavos, sin pasar por floats.
function parseMoneyToCents(raw) {
  const s = String(raw ?? '').trim().replace(',', '.');
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = (m[2] || '').padEnd(2, '0');
  return whole * 100 + Number(frac);
}

// Igual que parseMoneyToCents pero acepta signo (+/-) para ajustes manuales.
function parseSignedMoneyToCents(raw) {
  const s = String(raw ?? '').trim().replace(',', '.');
  const m = /^([+-]?)(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const whole = Number(m[2]);
  const frac = (m[3] || '').padEnd(2, '0');
  const cents = whole * 100 + Number(frac);
  return m[1] === '-' ? -cents : cents;
}

function flashBox({ ok = '', err = '' } = {}) {
  if (err) {
    return `<div class="alert alert-error" role="alert">${icon('alert')}<span>${escapeHtml(err)}</span></div>`;
  }
  if (ok) {
    return `<div class="alert alert-ok" role="status">${icon('check')}<span>${escapeHtml(ok)}</span></div>`;
  }
  return '';
}

const signedMoney = (cents) => `${cents >= 0 ? '+' : '−'}${money(Math.abs(cents))}`;

function pageWallet({ user, balances, history, totals, adminLog, flash }) {
  const rows = history
    .map(
      (h) => `
        <tr>
          <td class="small nowrap">${escapeHtml(fmtDate(h.createdAt))}</td>
          <td><span class="tag tag-${escapeHtml(h.kind)}">${escapeHtml(TX_LABELS[h.kind] || h.kind)}</span>
              <div class="muted small tag-hint">${escapeHtml(KIND_HINTS[h.kind] || '')}</div></td>
          <td class="num ${h.deltaCents >= 0 ? 'pos' : 'neg'}">${signedMoney(h.deltaCents)}</td>
          <td class="num">${money(h.balanceAfterCents)}</td>
          <td><span class="ref mono small" title="${escapeHtml(h.ref)}">${escapeHtml(h.ref)}</span></td>
        </tr>`,
    )
    .join('');

  const logRows = adminLog
    .map(
      (a) => `<tr>
            <td class="small nowrap">${escapeHtml(fmtDate(a.created_at))}</td>
            <td><span class="tag tag-admin">${escapeHtml(a.action)}</span></td>
            <td class="num">${a.amount_cents == null ? '—' : money(a.amount_cents)}</td>
            <td class="small">${escapeHtml(a.admin_email || '—')}</td>
            <td class="muted small">${escapeHtml(a.reason || '—')}</td>
          </tr>`,
    )
    .join('');

  const body = `
  <section class="page-head wallet-head">
    <div class="page-head-copy">
      <p class="eyebrow">${icon('wallet')} Billetera</p>
      <h1 class="money-hero num">${money(balances.totalCents)}</h1>
      <p class="muted">Saldo ficticio de la demo. Toda la plata vive en un ledger de doble entrada.</p>
    </div>
    <div class="balance-cards">
      <div class="balance-card">
        <span class="balance-card-label">${icon('wallet')} Saldo real</span>
        <strong class="num">${money(balances.realCents)}</strong>
        <span class="balance-card-hint">Disponible para jugar en Frutas 3x3, Crash y Ruleta</span>
      </div>
      <div class="balance-card balance-card-bonus">
        <span class="balance-card-label">${icon('gift')} Saldo bono</span>
        <strong class="num">${money(balances.bonusCents)}</strong>
        <span class="balance-card-hint">Fichas de bienvenida de la demo</span>
      </div>
    </div>
  </section>

  ${flashBox(flash)}

  <div class="alert alert-info" role="note">
    ${icon('lock')}
    <span><strong>Billetera en modo solo lectura.</strong> Las cargas y retiros los gestiona un administrador.</span>
  </div>

  <section class="stat-grid wallet-stats">
    <div class="stat-card"><span class="stat-ico">${icon('plus')}</span><span class="stat-label">Total depositado</span><strong class="stat-value num">${money(totals.depositedCents)}</strong></div>
    <div class="stat-card"><span class="stat-ico">${icon('game')}</span><span class="stat-label">Total apostado</span><strong class="stat-value num">${money(totals.wageredCents)}</strong></div>
    <div class="stat-card"><span class="stat-ico stat-ico-green">${icon('trophy')}</span><span class="stat-label">Total ganado</span><strong class="stat-value num pos">${money(totals.wonCents)}</strong></div>
    <div class="stat-card"><span class="stat-ico">${icon('minus')}</span><span class="stat-label">Total retirado</span><strong class="stat-value num">${money(totals.withdrawnCents)}</strong></div>
  </section>

  <div class="card">
    <div class="section-head tight">
      <h2>Historial del ledger</h2>
      <span class="muted small">${history.length} movimiento(s) · el saldo de cada fila se recalcula desde el asiento</span>
    </div>
    ${
      history.length
        ? `<div class="table-scroll">
      <table class="table">
        <thead>
          <tr><th>Fecha</th><th>Tipo</th><th class="num">Monto</th><th class="num">Saldo después</th><th>Ref</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`
        : `<div class="empty-state">${icon('clock')}<strong>Todavía no hay movimientos en el ledger.</strong><p>Cuando juegues en Frutas 3x3 o un administrador mueva fichas, cada asiento va a aparecer acá.</p></div>`
    }
  </div>

  <div class="card">
    <div class="section-head tight">
      <h2>Registro de admin</h2>
      <span class="muted small">tabla <code>admin_actions</code></span>
    </div>
    ${
      adminLog.length
        ? `<div class="table-scroll">
      <table class="table">
        <thead><tr><th>Fecha</th><th>Acción</th><th class="num">Monto</th><th>Admin</th><th>Motivo</th></tr></thead>
        <tbody>${logRows}</tbody>
      </table>
    </div>`
        : `<div class="empty-state">${icon('shield')}<strong>Sin acciones de admin.</strong><p>No hay cargas, retiros ni ajustes registrados para esta cuenta.</p></div>`
    }
  </div>`;
  return layout({ title: 'Billetera', user, body, active: 'wallet' });
}

/* ------------------------------------------------------------------ */
/* Auditoría                                                          */
/* ------------------------------------------------------------------ */

function pageAudit({ report, flash, verified, user }) {
  const invariantOk = report.balanced;
  const usersRows = report.users.length
    ? report.users
        .map(
          (u) => `<tr>
            <td class="muted">${u.id}</td>
            <td>${escapeHtml(u.email)}</td>
            <td class="num">${money(u.cacheReal)}</td>
            <td class="num">${money(u.cacheBonus)}</td>
            <td class="num">${money(u.ledgerReal)}</td>
            <td class="num">${money(u.ledgerBonus)}</td>
            <td class="center">${
              u.ok
                ? `<span class="check-pill is-ok" title="Igual" aria-label="Igual">${icon('check')}</span>`
                : `<span class="check-pill is-bad" title="Diferencia" aria-label="Diferencia">${icon('x')}</span>`
            }</td>
          </tr>`,
        )
        .join('')
    : `<tr><td colspan="7" class="muted center">Sin usuarios.</td></tr>`;

  const entryRows = report.entries.length
    ? report.entries
        .map((e) => {
          const lines = e.lines
            .map(
              (l) => `<div class="line-row">
                <span class="mono">${escapeHtml(l.accountId)}</span>
                <span class="tag tag-${l.direction}">${l.direction === 'debit' ? 'DÉBITO' : 'CRÉDITO'}</span>
                <span class="num">${money(l.amountCents)}</span>
              </div>`,
            )
            .join('');
          return `<tr>
            <td class="muted">${e.id}</td>
            <td class="small nowrap">${escapeHtml(fmtDate(e.created_at))}</td>
            <td><span class="tag tag-${escapeHtml(e.kind)}">${escapeHtml(TX_LABELS[e.kind] || e.kind)}</span></td>
            <td><span class="ref mono small" title="${escapeHtml(e.ref)}">${escapeHtml(e.ref)}</span></td>
            <td class="lines">${lines}</td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="5" class="muted center">El ledger está vacío.</td></tr>`;

  const betRows = Object.entries(report.betCounts)
    .map(
      ([status, n]) =>
        `<div class="stat-card"><span class="stat-ico">${icon('game')}</span><span class="stat-label">${escapeHtml(status)}</span><strong class="stat-value num">${n}</strong></div>`,
    )
    .join('');

  const corrupt = !report.balanced || !report.usersOk || report.unbalancedGroups.length > 0;

  const body = `
  <section class="page-head">
    <div class="page-head-copy">
      <p class="eyebrow">${icon('shield')} Auditoría</p>
      <h1>${invariantOk && report.usersOk ? 'Todo cuadra' : 'Hay diferencias'}</h1>
      <p class="muted">La invariante: la suma de los saldos de <strong>todas</strong> las cuentas tiene que dar 0,00.</p>
    </div>
    <form method="post" action="/audit/verify" class="inline-form">
      <button class="btn btn-primary" type="submit">${icon('refresh')} Verificar integridad</button>
    </form>
  </section>

  ${adminNav('audit')}

  ${flashBox(flash)}

  ${
    verified
      ? `<div class="alert ${corrupt ? 'alert-error' : 'alert-ok'}" role="status">
          ${icon(corrupt ? 'alert' : 'check')}
          <span>${corrupt ? 'La verificación encontró diferencias.' : 'Verificación OK: asientos balanceados, saldos reconstruidos y suma global en 0.'}</span>
         </div>`
      : ''
  }

  <div class="audit-grid">
    <div class="card invariant-card ${invariantOk ? 'is-ok' : 'is-bad'}">
      <span class="eyebrow">${icon('shield')} Invariante global</span>
      <strong class="invariant-value num">${money(report.globalSumCents)}</strong>
      <span class="invariant-status">${icon(invariantOk ? 'check' : 'x')} ${invariantOk ? 'cuadra' : 'no cuadra'}</span>
      <span class="muted small">SUM(saldo de todas las cuentas) · ${invariantOk ? 'cuadra' : 'no cuadra'}</span>
      <span class="muted small">${report.entryCount} asientos · ${report.lines} líneas · ${report.users.length} usuarios</span>
    </div>
    <div class="card invariant-mini">
      <span class="eyebrow">Asientos desbalanceados</span>
      <strong class="invariant-value ${report.unbalancedGroups.length ? 'neg' : 'pos'}">${report.unbalancedGroups.length}</strong>
      <span class="muted small">grupos con débitos ≠ créditos (tiene que ser 0)</span>
    </div>
    <div class="card invariant-mini">
      <span class="eyebrow">Caché vs ledger</span>
      <strong class="invariant-value ${report.usersOk ? 'pos' : 'neg'}">${report.usersOk ? 'OK' : 'DIFERENCIAS'}</strong>
      <span class="muted small">todos los usuarios comparados uno por uno</span>
    </div>
  </div>

  <div class="card">
    <div class="section-head tight">
      <h2>Apuestas por estado</h2>
      <span class="muted small">tabla <code>bets</code></span>
    </div>
    <div class="stat-grid stat-grid-4">
      ${betRows || `<div class="stat-card"><span class="stat-ico">${icon('game')}</span><span class="stat-label">sin apuestas</span><strong class="stat-value num">0</strong></div>`}
    </div>
  </div>

  <div class="card">
    <div class="section-head tight">
      <h2>Saldo caché vs reconstruido</h2>
      <span class="muted small">el caché (<code>wallets</code>) tiene que coincidir con <code>ledger_lines</code></span>
    </div>
    <div class="table-scroll">
      <table class="table">
        <thead>
          <tr>
            <th>#</th><th>Email</th>
            <th class="num">Caché real</th><th class="num">Caché bono</th>
            <th class="num">Ledger real</th><th class="num">Ledger bono</th>
            <th class="center">¿Igual?</th>
          </tr>
        </thead>
        <tbody>${usersRows}</tbody>
      </table>
    </div>
  </div>

  <div class="card">
    <div class="section-head tight">
      <h2>Últimas 30 entradas del ledger</h2>
      <span class="muted small">cada asiento con sus líneas de débito y crédito</span>
    </div>
    <div class="table-scroll">
      <table class="table">
        <thead><tr><th>#</th><th>Fecha</th><th>Tipo</th><th>Ref</th><th>Líneas</th></tr></thead>
        <tbody>${entryRows}</tbody>
      </table>
    </div>
  </div>`;
  return layout({ title: 'Auditoría', user, body, active: 'audit' });
}

/* ------------------------------------------------------------------ */
/* Errores                                                            */
/* ------------------------------------------------------------------ */

function pageForbidden(user) {
  return layout({
    title: 'Sin permiso',
    user,
    body: `
    <section class="error-page">
      <span class="error-ico">${icon('lock')}</span>
      <p class="eyebrow">Error 403</p>
      <h1>No tenés permiso</h1>
      <p class="muted">Esta sección es solo para administradores. Si creés que es un error, contactá a soporte.</p>
      <a class="btn btn-primary btn-block" href="/">${icon('home')} Volver al lobby</a>
    </section>`,
  });
}

function pageNotFound() {
  return layout({
    title: 'No encontrado',
    bare: true,
    body: `<section class="error-page">
      <span class="error-ico">${icon('search')}</span>
      <p class="eyebrow">Error 404</p>
      <h1>404</h1>
      <p class="muted">Esa página no existe.</p>
      <a class="btn btn-primary" href="/">${icon('home')} Volver</a>
    </section>`,
  });
}

/* ------------------------------------------------------------------ */
/* Backoffice: dashboard, ficha de jugador y reportes                 */
/* ------------------------------------------------------------------ */

function kpiCard(label, value, { valueCls = '', ico = 'chart', cardCls = '', hint = '' } = {}) {
  return `<div class="kpi-card${cardCls ? ` ${cardCls}` : ''}">
      <span class="kpi-ico">${icon(ico)}</span>
      <span class="kpi-label">${label}</span>
      <strong class="kpi-value num${valueCls ? ` ${valueCls}` : ''}">${value}</strong>
      ${hint ? `<span class="kpi-hint">${hint}</span>` : ''}
    </div>`;
}

function pageAdminDashboard({ user, players, kpis, flash }) {
  const rows = players.length
    ? players
        .map((p) => {
          const ggr = Number(p.wagered_cents) - Number(p.won_cents);
          const frozen = Number(p.frozen) === 1;
          const initial = String(p.email || '?').trim().charAt(0).toUpperCase();
          return `<tr data-search="${escapeHtml(`${p.id} ${p.email}`.toLowerCase())}" data-id="${p.id}">
            <td class="muted">${p.id}</td>
            <td><span class="player-cell"><span class="avatar avatar-sm" aria-hidden="true">${escapeHtml(initial)}</span><span>${escapeHtml(p.email)}</span></span></td>
            <td><span class="tag tag-role">${escapeHtml(p.role)}</span></td>
            <td><span class="tag ${frozen ? 'tag-debit' : 'tag-credit'}">${frozen ? 'congelado' : 'activo'}</span></td>
            <td class="num">${money(p.real_cents)}</td>
            <td class="num">${money(p.bonus_cents)}</td>
            <td class="num">${money(p.wagered_cents)}</td>
            <td class="num ${ggr >= 0 ? 'pos' : 'neg'}">${money(ggr)}</td>
            <td class="center"><a class="btn btn-ghost btn-sm" href="/admin/user/${p.id}">${icon('eye')} Ver</a></td>
          </tr>`;
        })
        .join('')
    : `<tr data-empty="1"><td colspan="9" class="muted center">Sin usuarios.</td></tr>`;

  const body = `
  <section class="page-head">
    <div class="page-head-copy">
      <p class="eyebrow">${icon('admin')} Backoffice</p>
      <h1>Dashboard de operador</h1>
      <p class="muted">Vista general de jugadores, saldos y resultados. Todo se calcula desde el ledger.</p>
    </div>
    <div class="page-actions">
      <a class="btn btn-ghost" href="/admin/reports">${icon('chart')} Reportes</a>
      <a class="btn btn-ghost" href="/audit">${icon('shield')} Auditoría</a>
    </div>
  </section>

  ${adminNav('dash')}

  ${flashBox(flash)}

  <section class="kpi-grid" aria-label="Indicadores clave">
    ${kpiCard('Jugadores totales', kpis.playersTotal, { ico: 'users', cardCls: 'kpi-featured' })}
    ${kpiCard('Jugadores congelados', kpis.frozenTotal, { ico: 'freeze', valueCls: kpis.frozenTotal > 0 ? 'neg' : '' })}
    ${kpiCard('Saldo real total', money(kpis.realTotalCents), { ico: 'wallet' })}
    ${kpiCard('Saldo bono total', money(kpis.bonusTotalCents), { ico: 'gift' })}
    ${kpiCard('Total depositado', money(kpis.depositedCents), { ico: 'plus' })}
    ${kpiCard('Total retirado', money(kpis.withdrawnCents), { ico: 'minus' })}
    ${kpiCard('Total apostado', money(kpis.wageredCents), { ico: 'game' })}
    ${kpiCard('Total ganado', money(kpis.wonCents), { ico: 'trophy' })}
    ${kpiCard('GGR', money(kpis.ggrCents), { ico: 'chart', valueCls: kpis.ggrCents >= 0 ? 'pos' : 'neg', cardCls: 'kpi-featured kpi-featured-green', hint: 'Apuestas − premios' })}
    ${kpiCard('Margen %', `${pctFmt.format(kpis.marginPct)} %`, { ico: 'percent', hint: 'GGR ÷ apuestas × 100' })}
  </section>

  <div class="card" id="jugadores">
    <div class="section-head tight">
      <h2>Jugadores</h2>
      <span class="muted small">tabla <code>users</code> + saldos del ledger</span>
    </div>
    <div class="catalog-toolbar">
      <label class="search">
        ${icon('search')}
        <input id="player-search" type="search" placeholder="Buscar por email o id…" autocomplete="off" aria-label="Buscar jugador" />
      </label>
      <span class="muted small" id="player-count">${players.length} cuenta(s)</span>
    </div>
    <div class="table-scroll">
      <table class="table" id="players-table">
        <thead>
          <tr>
            <th>#</th><th>Email</th><th>Rol</th><th>Estado</th>
            <th class="num">Saldo real</th><th class="num">Bono</th>
            <th class="num">Apostado</th><th class="num">GGR</th><th class="center">Detalle</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
          <tr id="players-empty" hidden><td colspan="9" class="muted center">No hay jugadores que coincidan con la búsqueda.</td></tr>
        </tbody>
      </table>
    </div>
  </div>

<script>
(function () {
  var input = document.getElementById('player-search');
  var table = document.getElementById('players-table');
  if (!input || !table) return;
  var rows = Array.prototype.slice.call(table.querySelectorAll('tbody tr[data-search]'));
  var empty = document.getElementById('players-empty');
  var count = document.getElementById('player-count');
  function apply() {
    var q = (input.value || '').trim().toLowerCase();
    var shown = 0;
    rows.forEach(function (r) {
      var ok = !q || r.dataset.search.indexOf(q) !== -1;
      r.hidden = !ok;
      if (ok) shown++;
    });
    if (empty) {
      empty.hidden = shown > 0;
      var firstEmpty = empty.parentNode.querySelector('tr[data-empty]');
      if (firstEmpty) firstEmpty.hidden = true;
    }
    if (count) count.textContent = shown + ' de ' + rows.length + ' cuenta(s)';
  }
  input.addEventListener('input', apply);
  apply();
})();
</script>`;
  return layout({ title: 'Admin', user, body, active: 'admin' });
}

function pageAdminUser({ user, target, balances, history, adminLog, totals, flash }) {
  const frozen = Number(target.frozen) === 1;
  const historyRows = history
    .map(
      (h) => `
        <tr>
          <td class="small nowrap">${escapeHtml(fmtDate(h.createdAt))}</td>
          <td><span class="tag tag-${escapeHtml(h.kind)}">${escapeHtml(TX_LABELS[h.kind] || h.kind)}</span></td>
          <td class="num ${h.deltaCents >= 0 ? 'pos' : 'neg'}">${signedMoney(h.deltaCents)}</td>
          <td class="num">${money(h.balanceAfterCents)}</td>
          <td><span class="ref mono small" title="${escapeHtml(h.ref)}">${escapeHtml(h.ref)}</span></td>
        </tr>`,
    )
    .join('');

  const adminRows = adminLog
    .map(
      (a) => `<tr>
            <td class="small nowrap">${escapeHtml(fmtDate(a.created_at))}</td>
            <td>${escapeHtml(a.admin_email || '—')}</td>
            <td><span class="tag tag-admin">${escapeHtml(a.action)}</span></td>
            <td class="num">${a.amount_cents == null ? '—' : money(a.amount_cents)}</td>
            <td class="muted small">${escapeHtml(a.reason || '—')}</td>
          </tr>`,
    )
    .join('');

  const actionUrl = (suffix) => `/admin/user/${target.id}/${suffix}`;
  const ggr = totals.wageredCents - totals.wonCents;
  const initial = String(target.email || '?').trim().charAt(0).toUpperCase();

  const body = `
  <section class="page-head player-head">
    <div class="page-head-copy">
      <a class="btn btn-ghost btn-sm back-link" href="/admin">${icon('arrow-left')} Volver al dashboard</a>
      <p class="eyebrow">${icon('user')} Admin · Ficha del jugador</p>
      <h1 class="player-title"><span class="avatar avatar-lg" aria-hidden="true">${escapeHtml(initial)}</span><span>#${target.id} · ${escapeHtml(target.email)}</span></h1>
      <p class="player-meta">
        <span class="tag tag-role">Rol: ${escapeHtml(target.role)}</span>
        <span class="tag ${frozen ? 'tag-debit' : 'tag-credit'}">Estado: ${frozen ? 'congelado' : 'activo'}</span>
        <span class="muted small">Alta: ${escapeHtml(fmtDate(target.created_at))}</span>
      </p>
    </div>
  </section>

  ${adminNav('players')}

  ${flashBox(flash)}

  <section class="kpi-grid kpi-grid-6">
    ${kpiCard('Saldo real', money(balances.realCents), { ico: 'wallet' })}
    ${kpiCard('Saldo bono', money(balances.bonusCents), { ico: 'gift' })}
    ${kpiCard('Total', money(balances.totalCents), { ico: 'chart', cardCls: 'kpi-featured' })}
    ${kpiCard('Apostado', money(totals.wageredCents), { ico: 'game' })}
    ${kpiCard('Ganado', money(totals.wonCents), { ico: 'trophy', valueCls: 'pos' })}
    ${kpiCard('GGR', money(ggr), { ico: 'percent', valueCls: ggr >= 0 ? 'pos' : 'neg' })}
  </section>

  <div class="wallet-forms">
    <form method="post" action="${actionUrl('deposit')}" class="card form action-card">
      <div class="section-head tight"><h2>${icon('plus')} Cargar fichas</h2><span class="muted small">deposit</span></div>
      <label class="field"><span class="field-label">Monto en USD</span>
        <input name="amount" inputmode="decimal" placeholder="100 o 25.50" required />
      </label>
      <label class="field"><span class="field-label">Acreditar en</span>
        <select name="target">
          <option value="real">Saldo real</option>
          <option value="bonus">Saldo bono</option>
        </select>
      </label>
      <label class="field"><span class="field-label">Motivo (obligatorio)</span>
        <input name="reason" minlength="3" maxlength="200" placeholder="Carga desde backoffice" required />
      </label>
      <button class="btn btn-primary btn-block" type="submit">Cargar fichas</button>
    </form>

    <form method="post" action="${actionUrl('withdraw')}" class="card form action-card">
      <div class="section-head tight"><h2>${icon('minus')} Retirar fichas</h2><span class="muted small">saldo real</span></div>
      <label class="field"><span class="field-label">Monto en USD</span>
        <input name="amount" inputmode="decimal" placeholder="50 o 10.25" required />
      </label>
      <label class="field"><span class="field-label">Motivo (obligatorio)</span>
        <input name="reason" minlength="3" maxlength="200" placeholder="Retiro desde backoffice" required />
      </label>
      <p class="fineprint">Sale únicamente del saldo real. Si no alcanza, se rechaza sin escribir nada.</p>
      <button class="btn btn-ghost btn-block" type="submit">Retirar fichas</button>
    </form>

    <form method="post" action="${actionUrl('adjust')}" class="card form action-card">
      <div class="section-head tight"><h2>${icon('sliders')} Ajuste manual</h2><span class="muted small">adjustment</span></div>
      <label class="field"><span class="field-label">Monto con signo en USD</span>
        <input name="amount" inputmode="decimal" placeholder="100 o -25.50" required />
      </label>
      <label class="field"><span class="field-label">Aplicar sobre</span>
        <select name="target">
          <option value="real">Saldo real</option>
          <option value="bonus">Saldo bono</option>
        </select>
      </label>
      <label class="field"><span class="field-label">Motivo (obligatorio)</span>
        <input name="reason" minlength="3" maxlength="200" placeholder="Corrección manual" required />
      </label>
      <p class="fineprint">Positivo acredita, negativo debita. El saldo nunca puede quedar negativo.</p>
      <button class="btn btn-ghost btn-block" type="submit">Aplicar ajuste</button>
    </form>

    <form method="post" action="${actionUrl(frozen ? 'unfreeze' : 'freeze')}" class="card form action-card${frozen ? ' action-card-warn' : ''}">
      <div class="section-head tight"><h2>${icon('freeze')} ${frozen ? 'Descongelar cuenta' : 'Congelar cuenta'}</h2><span class="muted small">${frozen ? 'frozen = 0' : 'frozen = 1'}</span></div>
      <p class="fineprint">${frozen
        ? 'Al descongelar, el jugador vuelve a poder iniciar sesión y apostar por el wallet API.'
        : 'Al congelar, el jugador no puede iniciar sesión y el wallet API rechaza sus apuestas con ACCOUNT_FROZEN.'}</p>
      <label class="field"><span class="field-label">Motivo (obligatorio)</span>
        <input name="reason" minlength="3" maxlength="200" placeholder="${frozen ? 'Reactivación de cuenta' : 'Sospecha de fraude'}" required />
      </label>
      <button class="btn ${frozen ? 'btn-primary' : 'btn-danger'} btn-block" type="submit">${frozen ? 'Descongelar cuenta' : 'Congelar cuenta'}</button>
    </form>
  </div>

  <div class="card">
    <div class="section-head tight">
      <h2>Historial del ledger</h2>
      <span class="muted small">${history.length} movimiento(s)</span>
    </div>
    ${
      history.length
        ? `<div class="table-scroll">
      <table class="table">
        <thead>
          <tr><th>Fecha</th><th>Tipo</th><th class="num">Monto</th><th class="num">Saldo después</th><th>Ref</th></tr>
        </thead>
        <tbody>${historyRows}</tbody>
      </table>
    </div>`
        : `<div class="empty-state">${icon('clock')}<strong>Todavía no hay movimientos en el ledger.</strong><p>Los giros y las acciones de admin de esta cuenta van a aparecer acá.</p></div>`
    }
  </div>

  <div class="card">
    <div class="section-head tight">
      <h2>Últimas acciones de admin</h2>
      <span class="muted small">tabla <code>admin_actions</code></span>
    </div>
    ${
      adminLog.length
        ? `<div class="table-scroll">
      <table class="table">
        <thead><tr><th>Fecha</th><th>Admin</th><th>Acción</th><th class="num">Monto</th><th>Motivo</th></tr></thead>
        <tbody>${adminRows}</tbody>
      </table>
    </div>`
        : `<div class="empty-state">${icon('shield')}<strong>Sin acciones de admin para este usuario.</strong><p>Cuando cargues, retires, ajustes o congeles la cuenta, queda registrado acá.</p></div>`
    }
  </div>`;
  return layout({ title: `Admin · ${target.email}`, user, body, active: 'user' });
}

function pageAdminReports({ user, rows }) {
  const tableRows = rows.length
    ? rows
        .map(
          (r) => `<tr>
        <td class="small nowrap">${escapeHtml(r.date)}</td>
        <td class="num">${money(r.betsCents)}</td>
        <td class="num">${money(r.winsCents)}</td>
        <td class="num ${r.ggrCents >= 0 ? 'pos' : 'neg'}">${money(r.ggrCents)}</td>
        <td class="num">${money(r.depositsCents)}</td>
        <td class="num">${money(r.withdrawalsCents)}</td>
        <td class="num">${pctFmt.format(r.marginPct)} %</td>
      </tr>`,
        )
        .join('')
    : `<tr><td colspan="7" class="muted center">Todavía no hay datos para reportar.</td></tr>`;

  const sums = rows.reduce(
    (acc, r) => {
      acc.bets += r.betsCents;
      acc.wins += r.winsCents;
      acc.ggr += r.ggrCents;
      return acc;
    },
    { bets: 0, wins: 0, ggr: 0 },
  );
  const marginPct = sums.bets > 0 ? (sums.ggr / sums.bets) * 100 : 0;
  const tableTotals = rows.length
    ? `<tfoot>
        <tr>
          <td>Total 14 días</td>
          <td class="num">${money(sums.bets)}</td>
          <td class="num">${money(sums.wins)}</td>
          <td class="num ${sums.ggr >= 0 ? 'pos' : 'neg'}">${money(sums.ggr)}</td>
          <td class="num">—</td>
          <td class="num">—</td>
          <td class="num">${pctFmt.format(marginPct)} %</td>
        </tr>
      </tfoot>`
    : '';

  const body = `
  <section class="page-head">
    <div class="page-head-copy">
      <p class="eyebrow">${icon('chart')} Admin · Reportes</p>
      <h1>GGR por día</h1>
      <p class="muted">Últimos 14 días (hora de Argentina).</p>
    </div>
    <div class="page-actions">
      <a class="btn btn-primary" href="/admin/reports.csv">${icon('download')} Exportar CSV</a>
      <a class="btn btn-ghost" href="/admin">${icon('arrow-left')} Volver al dashboard</a>
    </div>
  </section>

  ${adminNav('reports')}

  <section class="kpi-grid" aria-label="Resumen de los últimos 14 días">
    ${kpiCard('GGR (14 días)', money(sums.ggr), { ico: 'chart', valueCls: sums.ggr >= 0 ? 'pos' : 'neg', cardCls: 'kpi-featured kpi-featured-green', hint: 'Apuestas − premios' })}
    ${kpiCard('Apuestas', money(sums.bets), { ico: 'game', hint: 'Volumen apostado en el período' })}
    ${kpiCard('Premios', money(sums.wins), { ico: 'trophy', hint: 'Pagado a los jugadores' })}
    ${kpiCard('Margen %', `${pctFmt.format(marginPct)} %`, { ico: 'percent', hint: 'GGR ÷ apuestas × 100' })}
  </section>

  <div class="card">
    <div class="section-head tight">
      <h2>Últimos 14 días</h2>
      <span class="muted small">ledger de doble entrada</span>
    </div>
    <div class="table-scroll">
      <table class="table reports-table">
        <thead>
          <tr>
            <th>Fecha</th><th class="num">Apuestas</th><th class="num">Premios</th>
            <th class="num">GGR</th><th class="num">Depósitos</th><th class="num">Retiros</th>
            <th class="num">Margen %</th>
          </tr>
        </thead>
        <tbody>${tableRows}</tbody>
        ${tableTotals}
      </table>
    </div>
    <p class="fineprint">GGR = apuestas − premios. Margen % = GGR ÷ apuestas × 100 (0 % si no hubo apuestas).</p>
  </div>`;
  return layout({ title: 'Admin · Reportes', user, body, active: 'reports' });
}

/* ------------------------------------------------------------------ */
/* Acciones de datos                                                  */
/* ------------------------------------------------------------------ */

// Bono de alta: se acredita por el ledger, no escribiendo el saldo a mano.
function grantSignupBonus(userId) {
  ledger.deposit({
    playerId: userId,
    amountCents: START_BALANCE,
    ref: `signup:user:${userId}`,
    note: 'Bono de bienvenida',
  });
}

/* ------------------------------------------------------------------ */
/* Wallet API (lo que llamaría el proveedor de juegos)                */
/* ------------------------------------------------------------------ */

const WALLET_ENDPOINTS = new Set(['/api/wallet/balance', '/api/wallet/bet', '/api/wallet/win', '/api/wallet/rollback']);
const API_PLAYER_RE = /^\d+$/;

function providerError(code, message, httpStatus = 200) {
  return { httpStatus, payload: errorResponse(code, message) };
}

// No confiamos en el body: validamos tipos y rangos a mano.
function readPlayerId(body) {
  const raw = body?.player_id;
  const asString = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!API_PLAYER_RE.test(asString) || asString === '0') {
    return { error: providerError('PLAYER_NOT_FOUND', `player_id inválido: ${JSON.stringify(raw)}`) };
  }
  return { playerId: Number(asString) };
}

function readAmount(body, field = 'amount') {
  const raw = body?.[field];
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) {
      return { error: providerError('INVALID_AMOUNT', `${field} tiene que ser un entero de centavos`) };
    }
    if (raw <= 0) return { error: providerError('INVALID_AMOUNT', `${field} tiene que ser mayor a 0`) };
    return { amountCents: raw };
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!/^\d+$/.test(s)) {
      return { error: providerError('INVALID_AMOUNT', `${field} tiene que ser un entero de centavos`) };
    }
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { error: providerError('INVALID_AMOUNT', `${field} tiene que ser mayor a 0`) };
    }
    return { amountCents: n };
  }
  return { error: providerError('INVALID_AMOUNT', `falta ${field}`) };
}

function readTransactionId(body, field = 'transaction_id') {
  const raw = body?.[field];
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 128) {
    return { error: providerError('INVALID_AMOUNT', `${field} inválido`) };
  }
  return { transactionId: raw.trim() };
}

function fromWalletError(err) {
  if (err instanceof WalletError) return providerError(err.code, err.message, err.httpStatus);
  return providerError('INVALID_AMOUNT', 'No se pudo procesar la operación');
}

async function handleWalletApi(req, res, pathname) {
  const { raw, text } = await readJsonBody(req);

  // 1. Firma sobre el body crudo, comparada en tiempo constante.
  if (!verifySignature(WALLET_SECRET, raw, req.headers['x-signature'])) {
    return json(res, 401, errorResponse('INVALID_SIGNATURE', 'La firma HMAC del body no coincide'));
  }

  let body;
  try {
    body = text.trim() ? JSON.parse(text) : {};
  } catch {
    return json(res, 200, errorResponse('INVALID_AMOUNT', 'El body no es JSON válido'));
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json(res, 200, errorResponse('INVALID_AMOUNT', 'El body tiene que ser un objeto JSON'));
  }

  const player = readPlayerId(body);
  if (player.error) return json(res, 200, player.error.payload);

  try {
    if (pathname === '/api/wallet/balance') {
      const balances = ledger.userBalances(player.playerId);
      return json(res, 200, okResponse(balances.totalCents));
    }

    const txid = readTransactionId(body);
    if (txid.error) return json(res, 200, txid.error.payload);

    if (pathname === '/api/wallet/bet') {
      const amount = readAmount(body);
      if (amount.error) return json(res, 200, amount.error.payload);
      const result = ledger.bet({
        transactionId: txid.transactionId,
        playerId: player.playerId,
        roundId: body.round_id ?? null,
        game: body.game ?? null,
        amountCents: amount.amountCents,
      });
      return json(res, 200, okResponse(result.balanceCents, result.transactionId));
    }

    if (pathname === '/api/wallet/win') {
      const amount = readAmount(body);
      if (amount.error) return json(res, 200, amount.error.payload);
      const result = ledger.win({
        transactionId: txid.transactionId,
        playerId: player.playerId,
        roundId: body.round_id ?? null,
        game: body.game ?? null,
        amountCents: amount.amountCents,
      });
      return json(res, 200, okResponse(result.balanceCents, result.transactionId));
    }

    if (pathname === '/api/wallet/rollback') {
      const original = readTransactionId(body, 'original_transaction_id');
      if (original.error) return json(res, 200, original.error.payload);
      const result = ledger.rollback({
        transactionId: txid.transactionId,
        playerId: player.playerId,
        originalTransactionId: original.transactionId,
      });
      return json(res, 200, okResponse(result.balanceCents, result.transactionId));
    }
  } catch (err) {
    if (err instanceof WalletError) {
      const mapped = fromWalletError(err);
      return json(res, mapped.httpStatus, mapped.payload);
    }
    console.error('[wallet-api]', pathname, err);
    return json(res, 200, errorResponse('INVALID_AMOUNT', 'Error interno procesando la transacción'));
  }

  return json(res, 200, errorResponse('INVALID_AMOUNT', 'Endpoint desconocido'));
}

/* ------------------------------------------------------------------ */
/* Juego propio "Frutas 3x3": giro por HTTP + wallet API firmado      */
/* ------------------------------------------------------------------ */

class WalletCallError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WalletCallError';
    this.code = code;
  }
}

// Helper reutilizable: llama por HTTP real al wallet API de este mismo server
// (misma URL base y mismo WALLET_SECRET que usa el handler del wallet API) y
// firma el body crudo con HMAC-SHA256 en X-Signature. Devuelve { transactionId,
// balanceCents } o tira WalletCallError con el código del wallet (ej.
// INSUFFICIENT_FUNDS). Cualquier HTTP != 200 o error en el body es excepción.
async function signedWalletCall(pathname, payload) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const signature = signBody(WALLET_SECRET, raw);
  let res;
  try {
    res = await fetch(`${walletBaseUrl()}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': signature },
      body: raw,
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    throw new WalletCallError('WALLET_UNREACHABLE', `No se pudo contactar al wallet API (${pathname}): ${err.message}`);
  }
  let text;
  try {
    text = await res.text();
  } catch (err) {
    throw new WalletCallError('WALLET_UNREACHABLE', `Se cortó la respuesta del wallet API (${pathname}): ${err.message}`);
  }
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new WalletCallError('WALLET_BAD_RESPONSE', `El wallet API (${pathname}) devolvió algo que no es JSON (HTTP ${res.status})`);
  }
  if (res.status !== 200 || data?.error) {
    throw new WalletCallError(
      data?.error?.code || `HTTP_${res.status}`,
      data?.error?.message || `El wallet API (${pathname}) respondió HTTP ${res.status}`,
    );
  }
  const balanceCents = Number(data.balance);
  if (!Number.isSafeInteger(balanceCents)) {
    throw new WalletCallError('WALLET_BAD_RESPONSE', `El wallet API (${pathname}) no devolvió un saldo válido`);
  }
  return {
    transactionId: data.transaction_id ?? payload.transaction_id,
    balanceCents,
  };
}

const randomHex = (bytes = 12) => crypto.randomBytes(bytes).toString('hex');

function ownGameError(res, status, code, message, extra = {}) {
  return json(res, status, { error: { code, message }, ...extra });
}

// Devuelve la apuesta si algo falló después del bet. Reintenta con el MISMO
// transaction_id de rollback (idempotente del lado del wallet API). Lo usan
// Frutas 3x3, Crash y Ruleta; cada juego pasa su propio prefijo de ref.
async function rollbackBetWithRetry({ playerId, originalTransactionId, prefix = 'own-r' }) {
  const rollbackId = `${prefix}-${randomHex()}`;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await signedWalletCall('/api/wallet/rollback', {
        transaction_id: rollbackId,
        player_id: playerId,
        original_transaction_id: originalTransactionId,
      });
    } catch (err) {
      lastErr = err;
      // Errores de negocio: reintentar no cambia nada.
      if (err instanceof WalletCallError && !['WALLET_UNREACHABLE', 'WALLET_BAD_RESPONSE'].includes(err.code)) break;
    }
  }
  throw lastErr;
}

async function rollbackOwnGameBet({ playerId, originalTransactionId }) {
  return rollbackBetWithRetry({ playerId, originalTransactionId, prefix: 'own-r' });
}

async function abortOwnGameSpin(res, { user, betCents, transactionId, rollbackAfterBet, reason }) {
  console.error(`[own-game] giro ${transactionId} abortado (${reason}); rollback del bet`);
  try {
    const rb = await rollbackOwnGameBet({ playerId: user.id, originalTransactionId: transactionId });
    return json(res, 500, {
      error: {
        code: 'SPIN_ABORTED',
        message: 'No se pudo acreditar el premio. Te devolvimos la apuesta.',
      },
      rolledBack: true,
      balanceCents: rb.balanceCents,
      betCents,
      transactionId,
    });
  } catch (err) {
    console.error(`[own-game] ROLLBACK FALLÓ para ${transactionId}:`, err);
    return json(res, 500, {
      error: {
        code: 'ROLLBACK_FAILED',
        message: 'No se pudo acreditar el premio ni revertir la apuesta. Contactá a soporte con el ID de la transacción.',
      },
      rolledBack: false,
      balanceCents: rollbackAfterBet,
      betCents,
      transactionId,
    });
  }
}

async function handleOwnGameSpin(req, res, user) {
  if (!user) {
    return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para jugar a Frutas 3x3.');
  }

  let body;
  try {
    const { text } = await readJsonBody(req);
    body = text.trim() ? JSON.parse(text) : {};
  } catch {
    return ownGameError(res, 400, 'INVALID_BET', 'El body tiene que ser JSON válido con { betCents }.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return ownGameError(res, 400, 'INVALID_BET', 'El body tiene que ser un objeto JSON con { betCents }.');
  }

  const betCheck = validateBet(body.betCents);
  if (!betCheck.ok) return ownGameError(res, 400, 'INVALID_BET', betCheck.message);
  if (Number(user.frozen) === 1) {
    return ownGameError(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada: no podés jugar.');
  }

  const betCents = body.betCents;
  const playerId = user.id;
  const transactionId = `own-${randomHex()}`;
  const roundId = transactionId;

  // 1) Bet firmado por HTTP real. Si el wallet lo rechaza, no se movió nada.
  let bet;
  try {
    bet = await signedWalletCall('/api/wallet/bet', {
      transaction_id: transactionId,
      player_id: playerId,
      round_id: roundId,
      game: OWN_GAME_ID,
      amount: betCents,
    });
  } catch (err) {
    if (err instanceof WalletCallError) {
      if (err.code === 'INSUFFICIENT_FUNDS') {
        return ownGameError(res, 400, 'INSUFFICIENT_FUNDS', 'Saldo insuficiente para esta apuesta.');
      }
      if (err.code === 'ACCOUNT_FROZEN') {
        return ownGameError(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada: no podés jugar.');
      }
      if (['INVALID_AMOUNT', 'PLAYER_NOT_FOUND', 'DUPLICATE_TRANSACTION'].includes(err.code)) {
        return ownGameError(res, 400, err.code, err.message);
      }
    }
    console.error('[own-game] wallet bet falló:', err);
    return ownGameError(res, 502, 'WALLET_ERROR', 'No se pudo debitar la apuesta. Intentá de nuevo.');
  }

  // 2) La apuesta ya salió. De acá en más, cualquier falla dispara rollback.
  let reels;
  let outcome;
  try {
    reels = OWN_GAME_TEST_FORCE_REELS ? [...OWN_GAME_TEST_FORCE_REELS] : spinResult(OWN_GAME);
    outcome = payoutFor(reels, betCents);
  } catch (err) {
    console.error('[own-game] sorteo falló:', err);
    return abortOwnGameSpin(res, {
      user,
      betCents,
      transactionId,
      rollbackAfterBet: bet.balanceCents,
      reason: `RNG_FAILED: ${err.message}`,
    });
  }

  let balanceCents = bet.balanceCents;
  let winCents = outcome.winCents;

  // 3) Si hay premio, win firmado con transaction_id nuevo.
  if (winCents > 0) {
    try {
      if (OWN_GAME_TEST_FAIL_WIN) {
        throw new WalletCallError('TEST_FAIL_WIN', 'Falla simulada del win (hook de test)');
      }
      const win = await signedWalletCall('/api/wallet/win', {
        transaction_id: `own-w-${randomHex()}`,
        player_id: playerId,
        round_id: roundId,
        game: OWN_GAME_ID,
        amount: winCents,
      });
      balanceCents = win.balanceCents;
    } catch (err) {
      console.error('[own-game] wallet win falló:', err);
      return abortOwnGameSpin(res, {
        user,
        betCents,
        transactionId,
        rollbackAfterBet: bet.balanceCents,
        reason: `WIN_FAILED: ${err.code || err.message}`,
      });
    }
  }

  return json(res, 200, {
    reels,
    winCents,
    balanceCents,
    betCents,
    transactionId,
  });
}

/* ------------------------------------------------------------------ */
/* Juegos propios: Crash y Ruleta (wallet API firmado)                */
/* ------------------------------------------------------------------ */

// Lectura de body JSON para los endpoints de juegos. Body vacío = {}.
async function readJsonRequest(req) {
  let text;
  try {
    ({ text } = await readJsonBody(req));
  } catch {
    return { ok: false, message: 'No se pudo leer el body del request.' };
  }
  if (!text.trim()) return { ok: true, body: {} };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { ok: false, message: 'El body tiene que ser un objeto JSON.' };
    }
    return { ok: true, body };
  } catch {
    return { ok: false, message: 'El body no es JSON válido.' };
  }
}

function walletBetErrorResponse(res, err, label) {
  if (err instanceof WalletCallError) {
    if (err.code === 'INSUFFICIENT_FUNDS') {
      return ownGameError(res, 400, 'INSUFFICIENT_FUNDS', 'Saldo insuficiente para esta apuesta.');
    }
    if (err.code === 'ACCOUNT_FROZEN') {
      return ownGameError(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada: no podés jugar.');
    }
    if (['INVALID_AMOUNT', 'PLAYER_NOT_FOUND', 'DUPLICATE_TRANSACTION'].includes(err.code)) {
      return ownGameError(res, 400, err.code, err.message);
    }
  }
  console.error(`[${label}] wallet bet falló:`, err);
  return ownGameError(res, 502, 'WALLET_ERROR', 'No se pudo debitar la apuesta. Intentá de nuevo.');
}

const currentBalanceCents = (userId) => ledger.userBalances(userId).totalCents;

/* ---------- Crash multijugador: ronda global, SSE y provably fair ---------- */

// Configuración (env permite timing corto en tests y k configurable).
const CRASH_MULTI_WAIT_MS = (() => {
  const n = Number(process.env.CRASH_WAIT_MS);
  // Por defecto 10 seg en lugar de 7 para dar más tiempo de apostar y configurar auto-cashout
  return Number.isFinite(n) && n >= 20 ? Math.floor(n) : 10000;
})();
const CRASH_MULTI_CRASHED_MS = (() => {
  const n = Number(process.env.CRASH_CRASHED_MS);
  return Number.isFinite(n) && n >= 20 ? Math.floor(n) : 3000;
})();
const CRASH_MULTI_K = (() => {
  const n = Number(process.env.CRASH_GROWTH_K);
  return Number.isFinite(n) && n > 0.01 && n <= 5 ? n : CRASH_GROWTH_K;
})();
const CRASH_BOTS = (() => {
  const raw = process.env.CRASH_BOTS;
  if (raw == null || raw === '') return 6;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 30 ? n : 6;
})();
const CRASH_TICK_MS = Math.max(10, Math.min(100, Math.floor(Math.min(CRASH_MULTI_WAIT_MS, CRASH_MULTI_CRASHED_MS) / 4) || 100));
const CRASH_AUTO_MIN_X100 = 101;
const CRASH_AUTO_MAX_X100 = 100000; // 1000.00×

const CRASH_BOT_NAMES = ['Luna', 'Tano', 'Mica', 'Nico', 'Sofi', 'Bruno', 'Vale', 'Fede', 'Caro', 'Rulo', 'Dante', 'Pipa', 'Nara', 'Titi'];

db.exec(`
  CREATE TABLE IF NOT EXISTS crash_rounds_multi (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    round_number     INTEGER NOT NULL UNIQUE,
    crash_point_x100 INTEGER NOT NULL,
    seed             TEXT NOT NULL,
    seed_hash        TEXT NOT NULL,
    status           TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    started_at       TEXT,
    crashed_at       TEXT
  );

  CREATE TABLE IF NOT EXISTS crash_bets (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    round_id            INTEGER NOT NULL REFERENCES crash_rounds_multi(id),
    user_id             INTEGER,
    bet_cents           INTEGER NOT NULL,
    auto_cashout_x100   INTEGER,
    status              TEXT NOT NULL,
    cashout_mult_x100   INTEGER,
    payout_cents        INTEGER,
    created_at          TEXT NOT NULL,
    cashed_at           TEXT,
    is_bot              INTEGER NOT NULL DEFAULT 0,
    bot_name            TEXT,
    bet_tx_id           TEXT,
    win_tx_id           TEXT,
    UNIQUE(round_id, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_crash_bets_round ON crash_bets(round_id);
  CREATE INDEX IF NOT EXISTS idx_crash_bets_user ON crash_bets(user_id, id DESC);
`);

const crashEngine = {
  started: false,
  timer: null,
  phase: 'waiting', // waiting | running | crashed
  round: null,
  phaseStartedAt: 0,
  phaseEndsAt: 0,
  runningStartedAt: 0,
  crashElapsedMs: 0,
  botPlans: [],
  inFlightBets: new Set(),
  cashPromises: new Map(), // betId -> Promise (idempotencia + auto-cashout sin doble crédito)
  sseClients: new Map(), // id -> { id, res, userId, connectedAt }
  sseSeq: 0,
  lastTickAt: 0,
  lastKeepAliveAt: 0,
};

/* ---------- Helpers puros de la ronda global ---------- */

function crashRawMult(elapsedMs) {
  return Math.exp((CRASH_MULTI_K * Math.max(0, Number(elapsedMs) || 0)) / 1000);
}

function crashIsBusted(cp, elapsedMs) {
  const point = Number(cp);
  if (!Number.isFinite(point)) return true;
  if (point <= 1) return true;
  const crashAt = (Math.log(point) / CRASH_MULTI_K) * 1000;
  return elapsedMs > crashAt + 1e-9 || crashRawMult(elapsedMs) > point + 1e-9;
}

// Multiplicador pagable en centésimas (entero, truncado a 2 decimales, tope crash point).
function crashPayableMultX100(cpX100, elapsedMs) {
  const raw = crashRawMult(elapsedMs);
  return Math.min(Math.floor(raw * 100 + 1e-9), Number(cpX100));
}

function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at <= 0) return 'jugador';
  const local = s.slice(0, at);
  return local.slice(0, 1) + '***' + s.slice(at);
}

function crashPublicRound(row) {
  return {
    roundId: Number(row.id),
    roundNumber: Number(row.round_number),
    seedHash: row.seed_hash,
    status: row.status,
    createdAt: row.created_at,
    startedAt: row.started_at || null,
  };
}

function crashPublicBets(roundId) {
  const rows = db
    .prepare(
      `SELECT b.*, u.email AS email
         FROM crash_bets b LEFT JOIN users u ON u.id = b.user_id
        WHERE b.round_id = ? ORDER BY b.id ASC`,
    )
    .all(roundId);
  return rows.map((b) => ({
    betId: Number(b.id),
    name: Number(b.is_bot) === 1 ? String(b.bot_name || 'Bot') : maskEmail(b.email),
    isBot: Number(b.is_bot) === 1,
    betCents: Number(b.bet_cents),
    autoCashoutX100: b.auto_cashout_x100 == null ? null : Number(b.auto_cashout_x100),
    status: b.status,
    cashoutMultX100: b.cashout_mult_x100 == null ? null : Number(b.cashout_mult_x100),
    payoutCents: b.payout_cents == null ? 0 : Number(b.payout_cents),
  }));
}

function crashMyBet(roundId, userId) {
  const b = db.prepare('SELECT * FROM crash_bets WHERE round_id = ? AND user_id = ? AND is_bot = 0').get(roundId, userId);
  if (!b) return null;
  return {
    betId: Number(b.id),
    betCents: Number(b.bet_cents),
    autoCashoutX100: b.auto_cashout_x100 == null ? null : Number(b.auto_cashout_x100),
    status: b.status,
    cashoutMult: b.cashout_mult_x100 == null ? null : Number(b.cashout_mult_x100) / 100,
    cashoutMultX100: b.cashout_mult_x100 == null ? null : Number(b.cashout_mult_x100),
    payoutCents: b.payout_cents == null ? 0 : Number(b.payout_cents),
    createdAt: b.created_at,
    cashedAt: b.cashed_at || null,
  };
}

function crashRecentHistory(limit = 15) {
  const rows = db
    .prepare("SELECT * FROM crash_rounds_multi WHERE status = 'crashed' ORDER BY round_number DESC LIMIT ?")
    .all(limit);
  return rows.map((r) => ({
    roundId: Number(r.id),
    roundNumber: Number(r.round_number),
    crashPoint: Number(r.crash_point_x100) / 100,
    crashPointX100: Number(r.crash_point_x100),
    seed: r.seed,
    seedHash: r.seed_hash,
    crashedAt: r.crashed_at,
    at: r.crashed_at || r.started_at || r.created_at,
  }));
}

function crashPersonalHistory(userId, limit = 10) {
  const rows = db
    .prepare(
      `SELECT b.*, r.round_number AS round_number, r.crash_point_x100 AS crash_point_x100, r.crashed_at AS crashed_at
         FROM crash_bets b JOIN crash_rounds_multi r ON r.id = b.round_id
        WHERE b.user_id = ? AND b.is_bot = 0 AND b.status IN ('cashed_out', 'lost')
        ORDER BY b.id DESC LIMIT ?`,
    )
    .all(userId, limit);
  return rows.map((b) => ({
    roundId: Number(b.round_id),
    roundNumber: Number(b.round_number),
    betCents: Number(b.bet_cents),
    status: b.status,
    cashoutMult: b.cashout_mult_x100 == null ? null : Number(b.cashout_mult_x100) / 100,
    cashoutMultX100: b.cashout_mult_x100 == null ? null : Number(b.cashout_mult_x100),
    payoutCents: b.payout_cents == null ? 0 : Number(b.payout_cents),
    crashPoint: Number(b.crash_point_x100) / 100,
    autoCashoutX100: b.auto_cashout_x100 == null ? null : Number(b.auto_cashout_x100),
    at: b.cashed_at || b.created_at,
    cashedAt: b.cashed_at || null,
    crashedAt: b.crashed_at || null,
  }));
}

function crashSnapshotFor(userId) {
  const now = Date.now();
  const round = crashEngine.round;
  const phase = crashEngine.phase;
  let elapsedMs = 0;
  let multiplier = 1;
  if (round) {
    const cp = Number(round.crash_point_x100) / 100;
    if (phase === 'running') {
      elapsedMs = Math.max(0, now - crashEngine.phaseStartedAt);
      multiplier = crashPayableMultX100(Number(round.crash_point_x100), elapsedMs) / 100;
    } else if (phase === 'crashed') {
      elapsedMs = crashEngine.crashElapsedMs || 0;
      multiplier = cp;
    }
  }
  const pub = round ? crashPublicRound(round) : null;
  const snap = {
    phase,
    running: phase === 'running',
    round: pub,
    roundId: pub ? pub.roundId : null,
    roundNumber: pub ? pub.roundNumber : null,
    elapsedMs,
    multiplier,
    seedHash: round ? round.seed_hash : null,
    phaseEndsAt: crashEngine.phaseEndsAt,
    serverNow: now,
    waitMs: CRASH_MULTI_WAIT_MS,
    crashedMs: CRASH_MULTI_CRASHED_MS,
    k: CRASH_MULTI_K,
    bets: round ? crashPublicBets(round.id) : [],
    myBet: userId && round ? crashMyBet(round.id, userId) : null,
    history: crashRecentHistory(15),
    myHistory: userId ? crashPersonalHistory(userId, 10) : [],
  };
  if (userId) snap.balanceCents = currentBalanceCents(userId);
  if (phase === 'crashed' && round) {
    snap.seed = round.seed;
    snap.crashPoint = Number(round.crash_point_x100) / 100;
    snap.crashPointX100 = Number(round.crash_point_x100);
  }
  return snap;
}

/* ---------- SSE ---------- */

function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function writeSse(res, event, data) {
  try {
    res.write(sseFrame(event, data));
  } catch {
    /* el cliente se cayó; el cleanup de close lo saca */
  }
}

function broadcastCrash(event, data) {
  if (crashEngine.sseClients.size === 0) return;
  const frame = sseFrame(event, data);
  for (const [id, client] of crashEngine.sseClients) {
    try {
      client.res.write(frame);
    } catch {
      crashEngine.sseClients.delete(id);
      try {
        client.res.end();
      } catch {}
    }
  }
}

function sendStateToUser(userId) {
  for (const client of crashEngine.sseClients.values()) {
    if (Number(client.userId) === Number(userId)) writeSse(client.res, 'state', crashSnapshotFor(client.userId));
  }
}

function sendStateToAll() {
  for (const client of crashEngine.sseClients.values()) writeSse(client.res, 'state', crashSnapshotFor(client.userId));
}

function handleCrashStream(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para ver Crash.');
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    if (res.socket && typeof res.socket.setTimeout === 'function') res.socket.setTimeout(0);
    res.write('retry: 2000\n\n');
    const id = ++crashEngine.sseSeq;
    crashEngine.sseClients.set(id, { id, res, userId: user.id, connectedAt: Date.now() });
    crashSyncPhase(Date.now());
    writeSse(res, 'state', crashSnapshotFor(user.id));
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      crashEngine.sseClients.delete(id);
      try {
        res.end();
      } catch {}
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);
    res.on('close', cleanup);
  } catch (err) {
    console.error('[crash] SSE falló:', err);
    try {
      res.end();
    } catch {}
  }
  return undefined;
}

/* ---------- Fases de la ronda global ---------- */

function crashCreateRound(now) {
  const last = db.prepare('SELECT COALESCE(MAX(round_number), 0) AS n FROM crash_rounds_multi').get();
  const roundNumber = Number(last.n) + 1;
  const seed = generateSeed();
  const hash = seedHash(seed);
  const derived = crashPointFromSeed(seed);
  const cp = CRASH_TEST_FORCE_CRASH != null ? CRASH_TEST_FORCE_CRASH : derived;
  const cpX100 = Math.round(cp * 100);
  db.prepare(
    `INSERT INTO crash_rounds_multi (round_number, crash_point_x100, seed, seed_hash, status, created_at)
     VALUES (?, ?, ?, ?, 'waiting', ?)`,
  ).run(roundNumber, cpX100, seed, hash, new Date(now).toISOString());
  return db.prepare('SELECT * FROM crash_rounds_multi WHERE round_number = ?').get(roundNumber);
}

function crashPlanBots(now) {
  if (CRASH_BOTS <= 0) return [];
  const count = Math.max(1, CRASH_BOTS - Math.floor(Math.random() * Math.min(3, CRASH_BOTS)));
  const names = [...CRASH_BOT_NAMES].sort(() => Math.random() - 0.5).slice(0, count);
  const betChoices = [50, 100, 100, 200, 250, 500, 500, 1000, 1500, 2000];
  const autoChoices = [...new Set([120, 130, 140, 150, 150, 170, 180, 200, 200, 230, 260, 300, 400, 500])];
  const windowMs = Math.max(10, CRASH_MULTI_WAIT_MS * 0.78);
  return names.map((name) => {
    var baseAutoX100 = autoChoices[Math.floor(Math.random() * autoChoices.length)];
    // Aplicar jitter ±5% (±0.05×) al auto-cashout para variar el comportamiento
    // Usar hash del nombre para offset independiente por bot (misma semilla = distinto jitter por bot)
    const botHash = name.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
    const jitterBase = 1 + (Math.random() - 0.5) * 0.1; // -5% a +5%
    // Aplicar offset determinista por bot dentro del jitter
    const botJitter = 1 + ((botHash % 100) / 1000) * 0.02; // ±2% extra por bot
    // Aplicar jitter independiente por bot: hash del nombre asegura que
// dos bots con mismo objetivo base terminen en múltiplos distintos
// y que los valores varíen entre rondas (nuevo Math.random() cada ronda)
const botHash = name.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
const botOffset = (botHash % 97) / 500 + 0.98; // 0.98 a 1.18,offset determinista por bot
var autoX100 = Math.round(baseAutoX100 * jitterBase * botOffset);
    // Asegurar límites mín/máx
    autoX100 = Math.max(120, Math.min(500, autoX100));
    return {
      name,
      placed: false,
      betCents: betChoices[Math.floor(Math.random() * betChoices.length)],
      autoX100,
      placeAt: now + 40 + Math.floor(Math.random() * windowMs),
    };
  });
}

function crashEnterWaiting(now) {
  const row = crashCreateRound(now);
  crashEngine.round = row;
  crashEngine.phase = 'waiting';
  crashEngine.phaseStartedAt = now;
  crashEngine.phaseEndsAt = now + CRASH_MULTI_WAIT_MS;
  crashEngine.runningStartedAt = 0;
  crashEngine.crashElapsedMs = 0;
  crashEngine.botPlans = crashPlanBots(now);
  broadcastCrash('waiting', {
    phase: 'waiting',
    round: crashPublicRound(row),
    roundId: Number(row.id),
    roundNumber: Number(row.round_number),
    phaseEndsAt: crashEngine.phaseEndsAt,
    waitMs: CRASH_MULTI_WAIT_MS,
    serverNow: now,
    history: crashRecentHistory(15),
    bets: [],
  });
  sendStateToAll();
}

function crashEnterRunning(now) {
  const round = crashEngine.round;
  if (!round) return;
  const cpX100 = Number(round.crash_point_x100);
  const cp = cpX100 / 100;
  const durationMs = cp <= 1 ? 0 : Math.max(0, Math.floor((Math.log(cp) / CRASH_MULTI_K) * 1000));
  const startedIso = new Date(now).toISOString();
  db.prepare("UPDATE crash_rounds_multi SET status = 'running', started_at = ? WHERE id = ?").run(startedIso, round.id);
  round.status = 'running';
  round.started_at = startedIso;
  crashEngine.phase = 'running';
  crashEngine.phaseStartedAt = now;
  crashEngine.runningStartedAt = now;
  crashEngine.phaseEndsAt = now + durationMs;
  crashEngine.botPlans = [];
  crashEngine.lastTickAt = 0;
  broadcastCrash('tick', {
    phase: 'running',
    roundId: Number(round.id),
    roundNumber: Number(round.round_number),
    elapsedMs: 0,
    multiplier: 1,
    serverNow: now,
    phaseEndsAt: crashEngine.phaseEndsAt,
  });
}

function crashEnterCrashed(now) {
  const round = crashEngine.round;
  if (!round) return;
  const cpX100 = Number(round.crash_point_x100);
  const placed = db.prepare("SELECT id FROM crash_bets WHERE round_id = ? AND status = 'placed'").all(round.id);
  for (const b of placed) {
    // Un cobro ya evaluado antes del crash sigue su curso (no se marca lost).
    if (crashEngine.cashPromises.has(Number(b.id))) continue;
    db.prepare("UPDATE crash_bets SET status = 'lost', payout_cents = 0, cashout_mult_x100 = NULL WHERE id = ? AND status = 'placed'").run(b.id);
  }
  const crashedIso = new Date(now).toISOString();
  db.prepare("UPDATE crash_rounds_multi SET status = 'crashed', crashed_at = ? WHERE id = ?").run(crashedIso, round.id);
  round.status = 'crashed';
  round.crashed_at = crashedIso;
  crashEngine.phase = 'crashed';
  crashEngine.phaseStartedAt = now;
  crashEngine.phaseEndsAt = now + CRASH_MULTI_CRASHED_MS;
  crashEngine.crashElapsedMs = crashEngine.runningStartedAt ? Math.max(0, now - crashEngine.runningStartedAt) : 0;
  crashEngine.botPlans = [];
  const bets = crashPublicBets(round.id);
  const history = crashRecentHistory(15);
  broadcastCrash('crashed', {
    phase: 'crashed',
    roundId: Number(round.id),
    roundNumber: Number(round.round_number),
    crashPoint: cpX100 / 100,
    crashPointX100: cpX100,
    seed: round.seed,
    seedHash: round.seed_hash,
    elapsedMs: crashEngine.crashElapsedMs,
    bets,
    history,
    serverNow: now,
  });
  sendStateToAll();
}

// Avanza las fases cuyo timer venció. Se llama desde el tick y al entrar cada request.
function crashSyncPhase(now) {
  if (!crashEngine.started) return;
  let guard = 0;
  while (now >= crashEngine.phaseEndsAt && guard++ < 6) {
    if (crashEngine.phase === 'waiting') crashEnterRunning(now);
    else if (crashEngine.phase === 'running') crashEnterCrashed(now);
    else crashEnterWaiting(now);
  }
}

/* ---------- Bots de ambiente (is_bot = 1, nunca tocan el ledger) ---------- */

function crashProcessBotPlans(now) {
  if (!crashEngine.botPlans.length || crashEngine.phase !== 'waiting' || !crashEngine.round) return;
  const round = crashEngine.round;
  for (const plan of crashEngine.botPlans) {
    if (plan.placed || now < plan.placeAt) continue;
    plan.placed = true;
    try {
      const info = db
        .prepare(
          `INSERT INTO crash_bets (round_id, user_id, bet_cents, auto_cashout_x100, status, created_at, is_bot, bot_name)
           VALUES (?, NULL, ?, ?, 'placed', ?, 1, ?)`,
        )
        .run(round.id, plan.betCents, plan.autoX100, new Date(now).toISOString(), plan.name);
      broadcastCrash('bet', {
        betId: Number(info.lastInsertRowid),
        roundId: Number(round.id),
        roundNumber: Number(round.round_number),
        name: plan.name,
        isBot: true,
        betCents: plan.betCents,
        autoCashoutX100: plan.autoX100,
        status: 'placed',
      });
    } catch (err) {
      console.error('[crash] apuesta de bot falló:', err.message);
    }
  }
}

function crashSettleBotCashout(bet, multX100, now) {
  const payout = Math.round((Number(bet.bet_cents) * multX100) / 100);
  const upd = db
    .prepare(
      "UPDATE crash_bets SET status = 'cashed_out', cashout_mult_x100 = ?, payout_cents = ?, cashed_at = ? WHERE id = ? AND status = 'placed'",
    )
    .run(multX100, payout, new Date(now).toISOString(), bet.id);
  if (Number(upd.changes) !== 1) return;
  broadcastCrash('cashout', {
    betId: Number(bet.id),
    roundId: Number(bet.round_id),
    roundNumber: crashEngine.round ? Number(crashEngine.round.round_number) : null,
    name: String(bet.bot_name || 'Bot'),
    isBot: true,
    multiplier: multX100 / 100,
    multiplierX100: multX100,
    winCents: payout,
    betCents: Number(bet.bet_cents),
    elapsedMs: crashEngine.phase === 'running' ? Math.max(0, now - crashEngine.phaseStartedAt) : 0,
    auto: true,
  });
}

/* ---------- Cobro atómico e idempotente (manual y auto-cashout) ---------- */

function crashSettleCashout(bet, { auto = false } = {}) {
  const key = Number(bet.id);
  if (crashEngine.cashPromises.has(key)) return crashEngine.cashPromises.get(key);
  const promise = (async () => {
    const round = crashEngine.round;
    const roundOk = !!round && Number(round.id) === Number(bet.round_id);
    const freshRound = roundOk ? round : db.prepare('SELECT * FROM crash_rounds_multi WHERE id = ?').get(bet.round_id);
    const cpX100 = freshRound ? Number(freshRound.crash_point_x100) : 100;
    const nowMs = Date.now();
    const elapsedMs = roundOk && crashEngine.phase === 'running' ? Math.max(0, nowMs - crashEngine.phaseStartedAt) : Infinity;
    const busted = !roundOk || crashEngine.phase !== 'running' || !Number.isFinite(elapsedMs) || crashIsBusted(cpX100 / 100, elapsedMs);

    if (busted) {
      db.prepare("UPDATE crash_bets SET status = 'lost', payout_cents = 0 WHERE id = ? AND status = 'placed'").run(key);
      return {
        busted: true,
        mulX100: 0,
        winCents: 0,
        crashPoint: cpX100 / 100,
        betCents: Number(bet.bet_cents),
        balanceCents: currentBalanceCents(Number(bet.user_id)),
        roundId: freshRound ? Number(freshRound.id) : Number(bet.round_id),
        roundNumber: freshRound ? Number(freshRound.round_number) : null,
        betId: key,
      };
    }

    const mulX100 = crashPayableMultX100(cpX100, elapsedMs);
    const winCents = Math.round((Number(bet.bet_cents) * mulX100) / 100);
    let win;
    try {
      if (CRASH_TEST_FAIL_WIN) throw new WalletCallError('TEST_FAIL_WIN', 'Falla simulada del win (hook de test)');
      win = await signedWalletCall('/api/wallet/win', {
        transaction_id: `crash-w-${randomHex()}`,
        player_id: Number(bet.user_id),
        round_id: `crash-m-${round.id}`,
        game: CRASH_GAME_ID,
        amount: winCents,
      });
    } catch (err) {
      console.error('[crash] wallet win falló:', err);
      try {
        const rb = await rollbackBetWithRetry({ playerId: Number(bet.user_id), originalTransactionId: bet.bet_tx_id, prefix: 'crash-r' });
        db.prepare("UPDATE crash_bets SET status = 'void', payout_cents = 0 WHERE id = ? AND status = 'placed'").run(key);
        return {
          error: 'CASHOUT_ABORTED',
          message: 'No se pudo acreditar el premio. Te devolvimos la apuesta.',
          rolledBack: true,
          balanceCents: rb.balanceCents,
          betCents: Number(bet.bet_cents),
          roundId: Number(round.id),
          roundNumber: Number(round.round_number),
          betId: key,
        };
      } catch (rbErr) {
        console.error(`[crash] ROLLBACK FALLÓ para ${bet.bet_tx_id}:`, rbErr);
        db.prepare("UPDATE crash_bets SET status = 'lost', payout_cents = 0 WHERE id = ? AND status = 'placed'").run(key);
        return {
          error: 'ROLLBACK_FAILED',
          message: 'No se pudo acreditar el premio ni revertir la apuesta. Contactá a soporte con el ID de la transacción.',
          rolledBack: false,
          balanceCents: currentBalanceCents(Number(bet.user_id)),
          betCents: Number(bet.bet_cents),
          roundId: Number(round.id),
          roundNumber: Number(round.round_number),
          betId: key,
        };
      }
    }

    const upd = db
      .prepare(
        "UPDATE crash_bets SET status = 'cashed_out', cashout_mult_x100 = ?, payout_cents = ?, win_tx_id = ?, cashed_at = ? WHERE id = ? AND status = 'placed'",
      )
      .run(mulX100, winCents, win.transactionId, new Date().toISOString(), key);
    if (Number(upd.changes) !== 1) {
      const fresh = db.prepare('SELECT * FROM crash_bets WHERE id = ?').get(key);
      if (fresh && fresh.status === 'cashed_out') {
        return {
          busted: false,
          mulX100: Number(fresh.cashout_mult_x100),
          winCents: Number(fresh.payout_cents),
          balanceCents: win.balanceCents,
          roundId: Number(round.id),
          roundNumber: Number(round.round_number),
          betId: key,
        };
      }
      console.error(`[crash] cashout bet ${key}: el UPDATE no aplicó (status ${fresh?.status})`);
    }

    const userRow = db.prepare('SELECT email FROM users WHERE id = ?').get(Number(bet.user_id));
    broadcastCrash('cashout', {
      betId: key,
      roundId: Number(round.id),
      roundNumber: Number(round.round_number),
      name: userRow ? maskEmail(userRow.email) : 'jugador',
      isBot: false,
      multiplier: mulX100 / 100,
      multiplierX100: mulX100,
      winCents,
      betCents: Number(bet.bet_cents),
      elapsedMs: Math.round(elapsedMs),
      auto: !!auto,
    });
    sendStateToUser(Number(bet.user_id));
    return {
      busted: false,
      mulX100,
      winCents,
      balanceCents: win.balanceCents,
      roundId: Number(round.id),
      roundNumber: Number(round.round_number),
      betId: key,
    };
  })();
  crashEngine.cashPromises.set(key, promise);
  promise
    .finally(() => {
      if (crashEngine.cashPromises.get(key) === promise) crashEngine.cashPromises.delete(key);
    })
    .catch(() => {});
  return promise;
}

/* ---------- Tick del motor (100 ms o menos según timing configurado) ---------- */

function crashEngineTick() {
  const now = Date.now();
  try {
    crashSyncPhase(now);
    if (crashEngine.phase === 'waiting') crashProcessBotPlans(now);
    if (crashEngine.phase === 'running' && crashEngine.round) {
      const round = crashEngine.round;
      const cpX100 = Number(round.crash_point_x100);
      const cp = cpX100 / 100;
      const elapsedMs = Math.max(0, now - crashEngine.phaseStartedAt);
      if (!crashIsBusted(cp, elapsedMs)) {
        const curX100 = crashPayableMultX100(cpX100, elapsedMs);
        const due = db
          .prepare(
            "SELECT * FROM crash_bets WHERE round_id = ? AND status = 'placed' AND auto_cashout_x100 IS NOT NULL AND auto_cashout_x100 <= ? ORDER BY id ASC",
          )
          .all(round.id, curX100);
        for (const bet of due) {
          if (crashEngine.cashPromises.has(Number(bet.id))) continue;
          if (Number(bet.is_bot) === 1) crashSettleBotCashout(bet, curX100, now);
          else crashSettleCashout(bet, { auto: true }).catch((err) => console.error('[crash] auto-cashout falló:', err));
        }
        if (now - crashEngine.lastTickAt >= 250) {
          crashEngine.lastTickAt = now;
          broadcastCrash('tick', {
            phase: 'running',
            roundId: Number(round.id),
            roundNumber: Number(round.round_number),
            elapsedMs,
            multiplier: curX100 / 100,
            serverNow: now,
          });
        }
      }
    }
    if (crashEngine.sseClients.size && now - crashEngine.lastKeepAliveAt >= 15000) {
      crashEngine.lastKeepAliveAt = now;
      for (const [id, client] of crashEngine.sseClients) {
        try {
          client.res.write(': keep-alive\n\n');
        } catch {
          crashEngine.sseClients.delete(id);
          try {
            client.res.end();
          } catch {}
        }
      }
    }
  } catch (err) {
    console.error('[crash] tick error:', err);
  }
}

/* ---------- Arranque, recuperación tras reinicio y apagado ---------- */

// Al arrancar: las rondas waiting/running viejas quedan 'void'. A las apuestas
// reales 'placed' se les devuelve la plata con rollback firmado (los bots no
// tocaron el ledger, solo se marcan void).
async function crashRecoverOnStartup() {
  const open = db.prepare("SELECT * FROM crash_rounds_multi WHERE status IN ('waiting', 'running')").all();
  for (const r of open) {
    const placed = db.prepare("SELECT * FROM crash_bets WHERE round_id = ? AND status = 'placed'").all(r.id);
    for (const b of placed) {
      const isBot = Number(b.is_bot) === 1 || !b.user_id || !b.bet_tx_id;
      if (isBot) {
        db.prepare("UPDATE crash_bets SET status = 'void', payout_cents = 0 WHERE id = ?").run(b.id);
        continue;
      }
      try {
        await rollbackBetWithRetry({ playerId: Number(b.user_id), originalTransactionId: b.bet_tx_id, prefix: 'crash-r' });
        db.prepare("UPDATE crash_bets SET status = 'void', payout_cents = 0 WHERE id = ?").run(b.id);
        console.log(`[crash] reinicio: devuelta la apuesta de user ${b.user_id} (ronda ${r.round_number}, bet ${b.id})`);
      } catch (err) {
        if (err instanceof WalletCallError && err.code === 'DUPLICATE_TRANSACTION') {
          // Ya estaba revertida (reinicio durante el rollback): nada colgado.
          db.prepare("UPDATE crash_bets SET status = 'void', payout_cents = 0 WHERE id = ?").run(b.id);
        } else {
          console.error(`[crash] rollback en reinicio falló para bet ${b.id}:`, err);
        }
      }
    }
    db.prepare("UPDATE crash_rounds_multi SET status = 'void' WHERE id = ?").run(r.id);
  }
  // Restos de rondas ya cerradas: una apuesta 'placed' en ronda crashed perdió; en void, se anula.
  db.prepare(
    "UPDATE crash_bets SET status = 'lost', payout_cents = 0 WHERE status = 'placed' AND round_id IN (SELECT id FROM crash_rounds_multi WHERE status = 'crashed')",
  ).run();
  db.prepare(
    "UPDATE crash_bets SET status = 'void', payout_cents = 0 WHERE status = 'placed' AND round_id IN (SELECT id FROM crash_rounds_multi WHERE status = 'void')",
  ).run();
}

function crashEngineStart() {
  if (crashEngine.started) return;
  crashEngine.started = true;
  crashEngine.lastKeepAliveAt = Date.now();
  crashEnterWaiting(Date.now());
  crashEngine.timer = setInterval(crashEngineTick, CRASH_TICK_MS);
}

function crashEngineShutdown() {
  if (crashEngine.timer) clearInterval(crashEngine.timer);
  crashEngine.timer = null;
  crashEngine.started = false;
  for (const [id, client] of crashEngine.sseClients) {
    crashEngine.sseClients.delete(id);
    try {
      client.res.end();
    } catch {}
  }
}

/* ---------- Endpoints HTTP de Crash ---------- */

function crashValidateAutoCashout(raw) {
  if (raw == null) return { ok: true, value: null };
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    return { ok: false, message: 'El auto-cobro tiene que ser un número entero.' }
  }
  if (raw < CRASH_AUTO_MIN_X100 || raw > CRASH_AUTO_MAX_X100) {
    return {
      ok: false,
      message: `El auto-cobro tiene que ser un entero en centésimas entre ${CRASH_AUTO_MIN_X100} (1.01×) y ${CRASH_AUTO_MAX_X100} (1000.00×).`,
    };
  }
  return { ok: true, value: raw };
}

async function handleCrashBet(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para jugar a Crash.');

  const parsed = await readJsonRequest(req);
  if (!parsed.ok) return ownGameError(res, 400, 'INVALID_BET', `${parsed.message} Mandá { betCents, autoCashoutX100? }.`);
  const betCheck = validateCrashBet(parsed.body.betCents);
  if (!betCheck.ok) return ownGameError(res, 400, 'INVALID_BET', betCheck.message);
  const autoCheck = crashValidateAutoCashout(parsed.body.autoCashoutX100);
  if (!autoCheck.ok) return ownGameError(res, 400, 'INVALID_BET', autoCheck.message);
  // Aplicar pequeño jitter aleatorio cuando hay bots activos para evitar patrones exactos de 1.50×
  let autoX100 = autoCheck.value;
  if (CRASH_BOTS > 0) {
    const step = 5; // 5 centésimas = 0.05× de variación
    const jitter = Math.floor(Math.random() * 3) - 1; // -1, 0, o 1 step
    autoX100 = autoCheck.value + jitter * step;
    if (autoX100 < CRASH_AUTO_MIN_X100) autoX100 = CRASH_AUTO_MIN_X100;
    if (autoX100 > CRASH_AUTO_MAX_X100) autoX100 = CRASH_AUTO_MAX_X100;
  }
  if (Number(user.frozen) === 1) {
    return ownGameError(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada: no podés jugar.');
  }

  const betCents = parsed.body.betCents;
  const finalAutoX100 = autoX100;
  const playerId = user.id;

  crashSyncPhase(Date.now());
  if (!crashEngine.started || crashEngine.phase !== 'waiting' || !crashEngine.round) {
    return ownGameError(res, 409, 'BETTING_CLOSED', 'Las apuestas están cerradas: esperá el próximo vuelo.');
  }
  const round = crashEngine.round;
  const roundId = Number(round.id);
  const flightKey = `${roundId}:${playerId}`;
  if (crashEngine.inFlightBets.has(flightKey)) {
    return ownGameError(res, 409, 'BET_IN_PROGRESS', 'Tu apuesta anterior se está confirmando. Esperá un instante.');
  }
  const existing = db.prepare('SELECT id FROM crash_bets WHERE round_id = ? AND user_id = ? AND is_bot = 0').get(roundId, playerId);
  if (existing) {
    return ownGameError(res, 409, 'ALREADY_BET', 'Ya apostaste en esta ronda. Esperá el próximo vuelo.');
  }

  crashEngine.inFlightBets.add(flightKey);
  try {
    const betTxId = `crash-${randomHex()}`;
    let walletBet;
    try {
      walletBet = await signedWalletCall('/api/wallet/bet', {
        transaction_id: betTxId,
        player_id: playerId,
        round_id: `crash-m-${roundId}`,
        game: CRASH_GAME_ID,
        amount: betCents,
      });
    } catch (err) {
      return walletBetErrorResponse(res, err, 'crash');
    }

    // La apuesta ya salió. Si la ronda dejó de estar en WAITING mientras se
    // debitaba, se devuelve la plata y no se registra nada.
    const afterBet = Date.now();
    crashSyncPhase(afterBet);
    if (!crashEngine.round || Number(crashEngine.round.id) !== roundId || crashEngine.phase !== 'waiting') {
      try {
        const rb = await rollbackBetWithRetry({ playerId, originalTransactionId: betTxId, prefix: 'crash-r' });
        return ownGameError(res, 409, 'BETTING_CLOSED', 'Las apuestas se cerraron antes de confirmar tu jugada. Te devolvimos la apuesta.', {
          rolledBack: true,
          balanceCents: rb.balanceCents,
        });
      } catch (rbErr) {
        console.error(`[crash] rollback tras cierre falló para ${betTxId}:`, rbErr);
        return ownGameError(res, 500, 'ROLLBACK_FAILED', 'No se pudo confirmar ni revertir la apuesta. Contactá a soporte con el ID de la transacción.', {
          rolledBack: false,
          balanceCents: walletBet.balanceCents,
          transactionId: betTxId,
        });
      }
    }

    let betId;
    try {
      const info = db
        .prepare(
          `INSERT INTO crash_bets (round_id, user_id, bet_cents, auto_cashout_x100, status, created_at, is_bot, bet_tx_id)
           VALUES (?, ?, ?, ?, 'placed', ?, 0, ?)`,
        )
        .run(roundId, playerId, betCents, finalAutoX100, new Date(afterBet).toISOString(), betTxId);
      betId = Number(info.lastInsertRowid);
    } catch (err) {
      console.error('[crash] no se pudo registrar la apuesta; rollback del bet:', err);
      try {
        const rb = await rollbackBetWithRetry({ playerId, originalTransactionId: betTxId, prefix: 'crash-r' });
        return ownGameError(res, 409, 'ALREADY_BET', 'Ya hay una apuesta tuya en esta ronda. Te devolvimos la apuesta.', {
          rolledBack: true,
          balanceCents: rb.balanceCents,
        });
      } catch (rbErr) {
        console.error(`[crash] rollback tras error de registro falló para ${betTxId}:`, rbErr);
        return ownGameError(res, 500, 'ROLLBACK_FAILED', 'No se pudo registrar ni revertir la apuesta. Contactá a soporte con el ID de la transacción.', {
          rolledBack: false,
          balanceCents: walletBet.balanceCents,
          transactionId: betTxId,
        });
      }
    }

    broadcastCrash('bet', {
      betId,
      roundId,
      roundNumber: Number(round.round_number),
      name: maskEmail(user.email),
      isBot: false,
      betCents,
      autoCashoutX100: finalAutoX100,
      status: 'placed',
    });
    sendStateToUser(playerId);
    return json(res, 200, {
      roundId,
      roundNumber: Number(round.round_number),
      betId,
      betCents,
      autoCashoutX100: finalAutoX100,
      status: 'placed',
      phase: 'waiting',
      phaseEndsAt: crashEngine.phaseEndsAt,
      balanceCents: walletBet.balanceCents,
    });
  } finally {
    crashEngine.inFlightBets.delete(flightKey);
  }
}

async function handleCrashCashout(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para jugar a Crash.');

  // El body se ignora a propósito: el cliente NUNCA decide el multiplicador.
  try {
    await readJsonBody(req);
  } catch {
    /* body ausente o inválido: no importa, no se usa */
  }

  const playerId = user.id;
  crashSyncPhase(Date.now());
  const round = crashEngine.round;
  if (!round) return ownGameError(res, 409, 'NO_ACTIVE_ROUND', 'No hay ninguna ronda activa para cobrar.');
  const roundId = Number(round.id);
  const cpX100 = Number(round.crash_point_x100);
  const bet = db.prepare('SELECT * FROM crash_bets WHERE round_id = ? AND user_id = ? AND is_bot = 0').get(roundId, playerId);
  if (!bet) {
    return ownGameError(res, 409, 'NO_ACTIVE_ROUND', 'No tenés una apuesta en esta ronda para cobrar.');
  }

  // Idempotencia: si ya cobró, devuelve exactamente lo persistido sin acreditar de nuevo.
  if (bet.status === 'cashed_out') {
    return json(res, 200, {
      busted: false,
      roundId,
      roundNumber: Number(round.round_number),
      betId: Number(bet.id),
      multiplier: Number(bet.cashout_mult_x100) / 100,
      winCents: Number(bet.payout_cents),
      betCents: Number(bet.bet_cents),
      balanceCents: currentBalanceCents(playerId),
      replay: true,
    });
  }
  if (bet.status === 'lost') {
    return json(res, 200, {
      busted: true,
      roundId,
      roundNumber: Number(round.round_number),
      betId: Number(bet.id),
      crashPoint: cpX100 / 100,
      betCents: Number(bet.bet_cents),
      winCents: 0,
      balanceCents: currentBalanceCents(playerId),
    });
  }
  if (bet.status !== 'placed') {
    return ownGameError(res, 409, 'NO_ACTIVE_ROUND', 'No tenés una apuesta activa para cobrar.');
  }
  if (crashEngine.phase === 'waiting') {
    return ownGameError(res, 409, 'ROUND_NOT_RUNNING', 'La ronda todavía no arrancó. Esperá el despegue.');
  }

  const result = await crashSettleCashout(bet, { auto: false });
  if (result.error) {
    return json(res, 500, {
      error: { code: result.error, message: result.message },
      rolledBack: !!result.rolledBack,
      balanceCents: result.balanceCents,
      betCents: result.betCents,
      roundId: result.roundId,
      transactionId: bet.bet_tx_id,
    });
  }
  if (result.busted) {
    return json(res, 200, {
      busted: true,
      roundId: result.roundId,
      roundNumber: result.roundNumber,
      betId: result.betId,
      crashPoint: result.crashPoint,
      betCents: result.betCents,
      winCents: 0,
      balanceCents: result.balanceCents,
    });
  }
  return json(res, 200, {
    busted: false,
    roundId: result.roundId,
    roundNumber: result.roundNumber,
    betId: result.betId,
    multiplier: result.mulX100 / 100,
    winCents: result.winCents,
    betCents: Number(bet.bet_cents),
    balanceCents: result.balanceCents,
  });
}

function handleCrashState(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para jugar a Crash.');
  crashSyncPhase(Date.now());
  return json(res, 200, crashSnapshotFor(user.id));
}

function handleCrashHistory(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para ver tu historial.');
  return json(res, 200, { rounds: crashPersonalHistory(user.id, 10) });
}

/* ---------- Aurora Reina (slot 6×5 con cascada) ---------- */

// Candado por jugador: serializa giros / compra de bonus para que dos requests
// simultáneos no puedan jugar el mismo giro gratis dos veces.
const auroraLocks = new Map();
function withAuroraLock(userId, fn) {
  const prev = auroraLocks.get(userId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => {},
    () => {},
  );
  auroraLocks.set(userId, tail);
  tail.then(() => {
    if (auroraLocks.get(userId) === tail) auroraLocks.delete(userId);
  });
  return run;
}

function getAuroraBonusRow(userId) {
  const row = db.prepare('SELECT * FROM aurora_bonus WHERE user_id = ?').get(userId);
  if (!row || Number(row.spins_left) <= 0) return null;
  return row;
}

function auroraBonusState(row) {
  if (!row) return null;
  return {
    active: true,
    spinsLeft: Number(row.spins_left),
    mult: Number(row.mult),
    betCents: Number(row.bet_cents),
    ante: Number(row.ante) === 1,
    totalWinCents: Number(row.total_win_cents),
    source: row.source,
  };
}

function publicAuroraState(bonus) {
  if (!bonus) return null;
  return {
    active: true,
    spinsLeft: Number(bonus.spinsLeft),
    mult: Number(bonus.mult),
    betCents: Number(bonus.betCents),
    ante: !!bonus.ante,
    totalWinCents: Number(bonus.totalWinCents || 0),
    source: bonus.source || 'natural',
  };
}

function auroraLogSpin(playerId, row) {
  try {
    db.prepare(
      `INSERT INTO aurora_spins
         (player_id, mode, bet_cents, charged_cents, win_cents, multiplier, orb_sum, max_scatters, cascades,
          free_spins_left, bonus_total_cents, bet_tx_id, win_tx_id, round_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      playerId,
      row.mode,
      row.betCents,
      row.chargedCents,
      row.winCents,
      row.multiplier,
      row.orbSum,
      row.maxScatters,
      row.cascades,
      row.freeSpinsLeft ?? null,
      row.bonusTotalCents ?? null,
      row.betTxId ?? null,
      row.winTxId ?? null,
      row.roundId ?? null,
      nowIso(),
    );
  } catch (err) {
    console.error('[aurora] no se pudo guardar la tirada en aurora_spins:', err);
  }
}

function auroraRecentSpins(playerId, limit = 10) {
  try {
    return db
      .prepare(
        `SELECT id, mode, bet_cents, charged_cents, win_cents, multiplier, orb_sum, max_scatters, cascades,
                free_spins_left, created_at
           FROM aurora_spins WHERE player_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(playerId, limit)
      .map((r) => ({
        id: Number(r.id),
        mode: r.mode,
        betCents: Number(r.bet_cents),
        chargedCents: Number(r.charged_cents),
        winCents: Number(r.win_cents),
        multiplier: Number(r.multiplier),
        orbSum: Number(r.orb_sum),
        maxScatters: Number(r.max_scatters),
        cascades: Number(r.cascades),
        freeSpinsLeft: r.free_spins_left == null ? null : Number(r.free_spins_left),
        createdAt: r.created_at,
      }));
  } catch {
    return [];
  }
}

async function abortAuroraSpin(res, { user, chargedCents, betCents, transactionId, rollbackAfterBet, reason }) {
  console.error(`[aurora] giro ${transactionId} abortado (${reason}); rollback del bet`);
  try {
    const rb = await rollbackBetWithRetry({ playerId: user.id, originalTransactionId: transactionId, prefix: 'aur-r' });
    return ownGameError(res, 500, 'SPIN_ABORTED', 'No se pudo acreditar el premio. Te devolvimos la apuesta.', {
      rolledBack: true,
      balanceCents: rb.balanceCents,
      betCents: chargedCents,
      baseBetCents: betCents,
      transactionId,
    });
  } catch (err) {
    console.error(`[aurora] ROLLBACK FALLÓ para ${transactionId}:`, err);
    return ownGameError(
      res,
      500,
      'ROLLBACK_FAILED',
      'No se pudo acreditar el premio ni revertir la apuesta. Contactá a soporte con el ID de la transacción.',
      { rolledBack: false, balanceCents: rollbackAfterBet, betCents: chargedCents, baseBetCents: betCents, transactionId },
    );
  }
}

async function handleAuroraSpin(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para jugar a Aurora Reina.');
  const parsed = await readJsonRequest(req);
  if (!parsed.ok) return ownGameError(res, 400, 'INVALID_BET', `${parsed.message} Mandá { betCents, ante? }.`);
  if (Number(user.frozen) === 1) {
    return ownGameError(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada: no podés jugar.');
  }
  return withAuroraLock(user.id, async () => {
    try {
      const bonusRow = getAuroraBonusRow(user.id);
      if (bonusRow) return await auroraFreeSpin(res, user, bonusRow);
      return await auroraBaseSpin(res, user, parsed.body);
    } catch (err) {
      console.error('[aurora] error inesperado en giro:', err);
      if (!res.headersSent) {
        return ownGameError(res, 500, 'INTERNAL_ERROR', 'No se pudo completar el giro. Intentá de nuevo.');
      }
    }
  });
}

async function auroraBaseSpin(res, user, body) {
  const betCheck = validateAuroraBet(body.betCents);
  if (!betCheck.ok) return ownGameError(res, 400, 'INVALID_BET', betCheck.message);
  if (body.ante !== undefined && typeof body.ante !== 'boolean') {
    return ownGameError(res, 400, 'INVALID_BET', 'ante tiene que ser booleano (true o false).');
  }
  const ante = body.ante === true;
  const betCents = body.betCents;
  const chargedCents = ante ? auroraAnteBetCents(betCents) : betCents;
  const playerId = user.id;
  const transactionId = `aur-${randomHex()}`;
  const roundId = `aur-${randomHex(8)}`;

  // 1) Bet firmado por HTTP real. Si el wallet lo rechaza, no se movió nada.
  let bet;
  try {
    bet = await signedWalletCall('/api/wallet/bet', {
      transaction_id: transactionId,
      player_id: playerId,
      round_id: roundId,
      game: AURORA_GAME_ID,
      amount: chargedCents,
    });
  } catch (err) {
    return walletBetErrorResponse(res, err, 'aurora');
  }

  // 2) La apuesta ya salió: cualquier falla de acá en más dispara rollback.
  let outcome;
  try {
    outcome = auroraPlayBaseSpin(AURORA, betCents, { ante, detail: true, grid: AURORA_TEST_FORCE_GRID });
  } catch (err) {
    console.error('[aurora] sorteo falló:', err);
    return abortAuroraSpin(res, {
      user,
      chargedCents,
      betCents,
      transactionId,
      rollbackAfterBet: bet.balanceCents,
      reason: `RNG_FAILED: ${err.message}`,
    });
  }

  // 3) Premio: un solo win firmado por el total de la tirada (ya multiplicado y capeado).
  let balanceCents = bet.balanceCents;
  let winTxId = null;
  const winCents = outcome.winCents;
  if (winCents > 0) {
    try {
      if (AURORA_TEST_FAIL_WIN) {
        throw new WalletCallError('TEST_FAIL_WIN', 'Falla simulada del win (hook de test)');
      }
      const win = await signedWalletCall('/api/wallet/win', {
        transaction_id: `aur-w-${randomHex()}`,
        player_id: playerId,
        round_id: roundId,
        game: AURORA_GAME_ID,
        amount: winCents,
      });
      balanceCents = win.balanceCents;
      winTxId = win.transactionId;
    } catch (err) {
      console.error('[aurora] wallet win falló:', err);
      return abortAuroraSpin(res, {
        user,
        chargedCents,
        betCents,
        transactionId,
        rollbackAfterBet: bet.balanceCents,
        reason: `WIN_FAILED: ${err.code || err.message}`,
      });
    }
  }

  // 4) Bonus natural: 4+ guardianas → 12 giros gratis persistidos por jugador.
  const now = nowIso();
  if (outcome.triggered) {
    try {
      db.prepare(
        `INSERT INTO aurora_bonus
           (user_id, spins_left, mult, bet_cents, ante, total_win_cents, source, round_id, bet_tx_id, created_at, updated_at)
         VALUES (?, ?, 0, ?, ?, 0, 'natural', ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           spins_left = excluded.spins_left, mult = 0, bet_cents = excluded.bet_cents, ante = excluded.ante,
           total_win_cents = 0, source = 'natural', round_id = excluded.round_id, bet_tx_id = excluded.bet_tx_id,
           created_at = excluded.created_at, updated_at = excluded.updated_at`,
      ).run(playerId, AURORA_FREE_SPINS, betCents, ante ? 1 : 0, roundId, transactionId, now, now);
    } catch (err) {
      console.error('[aurora] no se pudo guardar el bonus natural:', err);
    }
  }

  auroraLogSpin(playerId, {
    mode: 'base',
    betCents,
    chargedCents,
    winCents,
    multiplier: outcome.multiplier,
    orbSum: outcome.orbSum,
    maxScatters: outcome.maxScatters,
    cascades: outcome.cascadeCount,
    freeSpinsLeft: outcome.triggered ? AURORA_FREE_SPINS : null,
    bonusTotalCents: null,
    betTxId: transactionId,
    winTxId,
    roundId,
  });

  const rowAfter = getAuroraBonusRow(playerId);
  return json(res, 200, {
    ...outcome,
    bonus: publicAuroraState(auroraBonusState(rowAfter)),
    balanceCents,
    chargedCents,
    transactionId,
    winTransactionId: winTxId,
    roundId,
  });
}

async function auroraFreeSpin(res, user, bonusRow) {
  const playerId = user.id;
  const state = {
    spinsLeft: Number(bonusRow.spins_left),
    mult: Number(bonusRow.mult),
    betCents: Number(bonusRow.bet_cents),
    ante: Number(bonusRow.ante) === 1,
    totalWinCents: Number(bonusRow.total_win_cents),
  };
  const roundId = bonusRow.round_id || `aur-br-${randomHex(8)}`;
  let outcome;
  try {
    outcome = auroraPlayFreeSpin(AURORA, state, { detail: true, grid: AURORA_TEST_FORCE_FREE_GRID });
  } catch (err) {
    console.error('[aurora] giro gratis falló:', err);
    return ownGameError(res, 500, 'SPIN_FAILED', 'No se pudo completar el giro gratis. Intentá de nuevo.', {
      bonus: publicAuroraState(auroraBonusState(bonusRow)),
      balanceCents: Number(user.balance_cents),
    });
  }

  // Los giros gratis NO debitan apuesta: solo acreditan el premio (si hay).
  const winCents = outcome.winCents;
  let balanceCents = Number(user.balance_cents);
  let winTxId = null;
  if (winCents > 0) {
    try {
      if (AURORA_TEST_FAIL_WIN) {
        throw new WalletCallError('TEST_FAIL_WIN', 'Falla simulada del win (hook de test)');
      }
      const win = await signedWalletCall('/api/wallet/win', {
        transaction_id: `aur-fw-${randomHex()}`,
        player_id: playerId,
        round_id: roundId,
        game: AURORA_GAME_ID,
        amount: winCents,
      });
      balanceCents = win.balanceCents;
      winTxId = win.transactionId;
    } catch (err) {
      console.error('[aurora] wallet win (giro gratis) falló:', err);
      return ownGameError(res, 502, 'WIN_FAILED', 'No se pudo acreditar el premio del giro gratis. No se descontó nada: intentá de nuevo.', {
        balanceCents,
        bonus: publicAuroraState(auroraBonusState(bonusRow)),
      });
    }
  }

  // Persistir el avance del bonus (o borrarlo si terminó).
  const now = nowIso();
  try {
    if (outcome.ended) {
      db.prepare('DELETE FROM aurora_bonus WHERE user_id = ?').run(playerId);
    } else {
      db.prepare('UPDATE aurora_bonus SET spins_left = ?, mult = ?, total_win_cents = ?, updated_at = ? WHERE user_id = ?').run(
        outcome.spinsLeftAfter,
        outcome.multAfter,
        outcome.bonusTotalWinCents,
        now,
        playerId,
      );
    }
  } catch (err) {
    console.error('[aurora] no se pudo actualizar aurora_bonus:', err);
  }

  auroraLogSpin(playerId, {
    mode: 'free',
    betCents: state.betCents,
    chargedCents: 0,
    winCents,
    multiplier: outcome.multiplier,
    orbSum: outcome.orbSum,
    maxScatters: outcome.maxScatters,
    cascades: outcome.cascadeCount,
    freeSpinsLeft: outcome.spinsLeftAfter,
    bonusTotalCents: outcome.bonusTotalWinCents,
    betTxId: null,
    winTxId,
    roundId,
  });

  const rowAfter = getAuroraBonusRow(playerId);
  return json(res, 200, {
    ...outcome,
    bonus: publicAuroraState(auroraBonusState(rowAfter)),
    balanceCents,
    chargedCents: 0,
    transactionId: winTxId,
    betTransactionId: null,
    winTransactionId: winTxId,
    roundId,
  });
}

async function handleAuroraBuyBonus(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para comprar tiradas gratis.');
  const parsed = await readJsonRequest(req);
  if (!parsed.ok) return ownGameError(res, 400, 'INVALID_BET', `${parsed.message} Mandá { betCents }.`);
  if (Number(user.frozen) === 1) {
    return ownGameError(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada: no podés jugar.');
  }
  const body = parsed.body;
  return withAuroraLock(user.id, async () => {
    try {
      const active = getAuroraBonusRow(user.id);
      if (active) {
        return ownGameError(res, 409, 'BONUS_ACTIVE', 'Ya tenés tiradas gratis activas: termínalas antes de comprar otro bonus.', {
          bonus: publicAuroraState(auroraBonusState(active)),
        });
      }
      const betCheck = validateAuroraBet(body.betCents);
      if (!betCheck.ok) return ownGameError(res, 400, 'INVALID_BET', betCheck.message);
      const betCents = body.betCents;
      const costCents = auroraBuyBonusCostCents(betCents);
      const playerId = user.id;
      const transactionId = `aur-b-${randomHex()}`;
      const roundId = `aur-br-${randomHex(8)}`;

      if (Number(user.balance_cents) < costCents) {
        return ownGameError(res, 400, 'INSUFFICIENT_FUNDS', 'Saldo insuficiente para comprar el bonus.');
      }

      // 1) Débito firmado por 100× la apuesta.
      let bet;
      try {
        bet = await signedWalletCall('/api/wallet/bet', {
          transaction_id: transactionId,
          player_id: playerId,
          round_id: roundId,
          game: AURORA_GAME_ID,
          amount: costCents,
        });
      } catch (err) {
        return walletBetErrorResponse(res, err, 'aurora');
      }

      // 2) Estado del bonus: mismos 12 giros gratis que el bonus natural.
      const now = nowIso();
      try {
        db.prepare(
          `INSERT INTO aurora_bonus
             (user_id, spins_left, mult, bet_cents, ante, total_win_cents, source, round_id, bet_tx_id, created_at, updated_at)
           VALUES (?, ?, 0, ?, 0, 0, 'buy', ?, ?, ?, ?)`,
        ).run(playerId, AURORA_FREE_SPINS, betCents, roundId, transactionId, now, now);
      } catch (err) {
        console.error('[aurora] no se pudo guardar el bonus comprado:', err);
        try {
          const rb = await rollbackBetWithRetry({ playerId, originalTransactionId: transactionId, prefix: 'aur-r' });
          return ownGameError(res, 500, 'BONUS_ABORTED', 'No se pudo activar el bonus. Te devolvimos la apuesta.', {
            rolledBack: true,
            balanceCents: rb.balanceCents,
            betCents: costCents,
            transactionId,
          });
        } catch (rbErr) {
          console.error(`[aurora] ROLLBACK FALLÓ para bonus ${transactionId}:`, rbErr);
          return ownGameError(
            res,
            500,
            'ROLLBACK_FAILED',
            'No se pudo activar el bonus ni revertir la apuesta. Contactá a soporte con el ID de la transacción.',
            { rolledBack: false, balanceCents: bet.balanceCents, betCents: costCents, transactionId },
          );
        }
      }

      const rowAfter = getAuroraBonusRow(playerId);
      return json(res, 200, {
        bonus: publicAuroraState(auroraBonusState(rowAfter)),
        balanceCents: bet.balanceCents,
        betCents,
        chargedCents: costCents,
        costCents,
        transactionId,
        roundId,
      });
    } catch (err) {
      console.error('[aurora] error inesperado en comprar bonus:', err);
      if (!res.headersSent) {
        return ownGameError(res, 500, 'INTERNAL_ERROR', 'No se pudo comprar el bonus. Intentá de nuevo.');
      }
    }
  });
}

function handleAuroraState(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para jugar a Aurora Reina.');
  const row = getAuroraBonusRow(user.id);
  return json(res, 200, {
    balanceCents: Number(user.balance_cents),
    bonus: publicAuroraState(auroraBonusState(row)),
    recent: auroraRecentSpins(user.id, 10),
    config: {
      minBetCents: AURORA_MIN_BET,
      maxBetCents: AURORA_MAX_BET,
      buyBonusMult: AURORA_BUY_MULT,
      freeSpins: AURORA_FREE_SPINS,
      retriggerSpins: AURORA_RETRIGGER,
      scatterTrigger: AURORA_SCATTER_TRIGGER,
      maxWinMultiplier: AURORA_MAX_WIN_MULT,
      anteNum: AURORA_ANTE_NUM,
      anteDen: AURORA_ANTE_DEN,
      anteScatterMult: AURORA_ANTE_SCATTER_MULT,
      rtp: AURORA.rtp,
    },
  });
}

/* ---------- Ruleta europea ---------- */

async function handleRuletaSpin(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para jugar a la Ruleta.');

  const parsed = await readJsonRequest(req);
  if (!parsed.ok) return ownGameError(res, 400, 'INVALID_BET', `${parsed.message} Mandá { bets: [...] }.`);
  const check = validateRouletteBets(parsed.body.bets);
  if (!check.ok) return ownGameError(res, 400, 'INVALID_BET', check.message);
  if (parsed.body.laPartage !== undefined && typeof parsed.body.laPartage !== 'boolean') {
    return ownGameError(res, 400, 'INVALID_BET', 'laPartage tiene que ser booleano (true o false).');
  }
  const laPartage = parsed.body.laPartage === true;
  if (Number(user.frozen) === 1) {
    return ownGameError(res, 403, 'ACCOUNT_FROZEN', 'Tu cuenta está congelada: no podés jugar.');
  }

  const playerId = user.id;
  const bets = check.bets;
  const totalBetCents = check.totalBetCents;
  const roundId = `rul-${randomHex(8)}`;
  const transactionId = `rul-${randomHex()}`;

  // 1) Un solo bet firmado por el total apostado.
  let bet;
  try {
    bet = await signedWalletCall('/api/wallet/bet', {
      transaction_id: transactionId,
      player_id: playerId,
      round_id: roundId,
      game: RULETA_GAME_ID,
      amount: totalBetCents,
    });
  } catch (err) {
    return walletBetErrorResponse(res, err, 'ruleta');
  }

  // 2) La apuesta ya salió: de acá en más cualquier falla dispara rollback.
  let outcome;
  try {
    const number = RULETA_TEST_FORCE_NUMBER != null ? RULETA_TEST_FORCE_NUMBER : drawRouletteNumber();
    outcome = evaluateRouletteBets(bets, number, { laPartage });
  } catch (err) {
    console.error('[ruleta] sorteo falló:', err);
    try {
      const rb = await rollbackBetWithRetry({ playerId, originalTransactionId: transactionId, prefix: 'rul-r' });
      return ownGameError(res, 500, 'SPIN_ABORTED', 'No se pudo completar el giro. Te devolvimos la apuesta.', {
        rolledBack: true,
        balanceCents: rb.balanceCents,
        betCents: totalBetCents,
        transactionId,
      });
    } catch (rbErr) {
      console.error(`[ruleta] ROLLBACK FALLÓ para ${transactionId}:`, rbErr);
      return ownGameError(
        res,
        500,
        'ROLLBACK_FAILED',
        'No se pudo completar el giro ni revertir la apuesta. Contactá a soporte con el ID de la transacción.',
        { rolledBack: false, balanceCents: bet.balanceCents, betCents: totalBetCents, transactionId },
      );
    }
  }

  let balanceCents = bet.balanceCents;
  let winTxId = null;

  // 3) Si hay premio, un solo win firmado por el total ganado.
  if (outcome.totalWinCents > 0) {
    try {
      if (RULETA_TEST_FAIL_WIN) {
        throw new WalletCallError('TEST_FAIL_WIN', 'Falla simulada del win (hook de test)');
      }
      const win = await signedWalletCall('/api/wallet/win', {
        transaction_id: `rul-w-${randomHex()}`,
        player_id: playerId,
        round_id: roundId,
        game: RULETA_GAME_ID,
        amount: outcome.totalWinCents,
      });
      balanceCents = win.balanceCents;
      winTxId = win.transactionId;
    } catch (err) {
      console.error('[ruleta] wallet win falló:', err);
      try {
        const rb = await rollbackBetWithRetry({ playerId, originalTransactionId: transactionId, prefix: 'rul-r' });
        return ownGameError(res, 500, 'SPIN_ABORTED', 'No se pudo acreditar el premio. Te devolvimos la apuesta.', {
          rolledBack: true,
          balanceCents: rb.balanceCents,
          betCents: totalBetCents,
          transactionId,
        });
      } catch (rbErr) {
        console.error(`[ruleta] ROLLBACK FALLÓ para ${transactionId}:`, rbErr);
        return ownGameError(
          res,
          500,
          'ROLLBACK_FAILED',
          'No se pudo acreditar el premio ni revertir la apuesta. Contactá a soporte con el ID de la transacción.',
          { rolledBack: false, balanceCents: bet.balanceCents, betCents: totalBetCents, transactionId },
        );
      }
    }
  }

  // 4) Historial del giro (no afecta el resultado de plata si falla el insert).
  try {
    db.prepare(
      `INSERT INTO roulette_spins
         (player_id, number, color, total_bet, total_win, bets_json, bet_tx_id, win_tx_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      playerId,
      outcome.number,
      outcome.color,
      totalBetCents,
      outcome.totalWinCents,
      JSON.stringify(bets),
      transactionId,
      winTxId,
      nowIso(),
    );
  } catch (err) {
    console.error('[ruleta] no se pudo guardar el giro en roulette_spins:', err);
  }

  return json(res, 200, {
    number: outcome.number,
    color: outcome.color,
    payouts: outcome.payouts,
    totalWinCents: outcome.totalWinCents,
    partageRefundCents: outcome.partageRefundCents || 0,
    laPartage,
    bets,
    betCents: totalBetCents,
    balanceCents,
    transactionId,
    roundId,
  });
}

function handleRuletaHistory(req, res, user) {
  if (!user) return ownGameError(res, 401, 'UNAUTHORIZED', 'Iniciá sesión para ver tu historial.');
  const rows = db
    .prepare(
      `SELECT id, number, color, total_bet, total_win, created_at
         FROM roulette_spins WHERE player_id = ? ORDER BY id DESC LIMIT 10`,
    )
    .all(user.id);
  return json(res, 200, {
    spins: rows.map((r) => ({
      id: Number(r.id),
      number: Number(r.number),
      color: r.color,
      totalBetCents: Number(r.total_bet),
      totalWinCents: Number(r.total_win),
      at: r.created_at,
    })),
  });
}

/* ------------------------------------------------------------------ */
/* Estáticos (con protección contra path traversal)                   */
/* ------------------------------------------------------------------ */

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function serveFrom(res, pathname, prefix, rootDir, { cache = 'public, max-age=300', notFound = 'Not Found' } = {}) {
  let rel;
  try {
    rel = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return send(res, 400, 'Bad Request', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  if (rel.includes('\0')) return send(res, 400, 'Bad Request');

  const base = path.resolve(rootDir);
  const target = path.resolve(base, rel);
  // Tiene que quedar dentro de la carpeta base sí o sí (anti path traversal).
  if (target !== base && !target.startsWith(base + path.sep)) {
    return send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
  }

  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return send(res, 404, notFound, { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  if (!stat.isFile()) return send(res, 404, notFound, { 'Content-Type': 'text/plain; charset=utf-8' });

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(target).pipe(res);
}

// CSS y JS sin caché: así un cambio de estilos o de scripts se ve al instante
// y el navegador no mezcla CSS viejo con HTML nuevo después de un deploy.
const serveStatic = (res, pathname) =>
  /\.(?:css|js)$/i.test(pathname)
    ? serveFrom(res, pathname, '/public/', PUBLIC_DIR, { cache: 'no-cache' })
    : serveFrom(res, pathname, '/public/', PUBLIC_DIR);
const serveCover = (res, pathname) =>
  serveFrom(res, pathname, '/covers/', COVERS_DIR, { cache: 'public, max-age=86400' });

/* ------------------------------------------------------------------ */
/* Backoffice: auth de admin y consultas                              */
/* ------------------------------------------------------------------ */

const homeFor = (user) => (user && user.role === 'admin' ? '/admin' : '/');

// Devuelve true si puede seguir; si no, ya respondió (redirect o 403).
function requireAdmin(res, user) {
  if (!user) {
    redirect(res, '/login');
    return false;
  }
  if (user.role !== 'admin') {
    html(res, 403, pageForbidden(user));
    return false;
  }
  return true;
}

function adminPlayerRows() {
  return db
    .prepare(
      `SELECT u.id, u.email, u.role, u.frozen, u.created_at,
              COALESCE(w.real_cents, 0)  AS real_cents,
              COALESCE(w.bonus_cents, 0) AS bonus_cents,
              COALESCE((
                SELECT SUM(l.amount_cents)
                  FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
                 WHERE e.kind = 'bet' AND l.direction = 'debit'
                   AND (l.account_id = 'user:' || u.id || ':real'
                     OR l.account_id = 'user:' || u.id || ':bonus')
              ), 0) AS wagered_cents,
              COALESCE((
                SELECT SUM(l.amount_cents)
                  FROM ledger_lines l JOIN ledger_entries e ON e.id = l.entry_id
                 WHERE e.kind = 'win' AND l.direction = 'credit'
                   AND (l.account_id = 'user:' || u.id || ':real'
                     OR l.account_id = 'user:' || u.id || ':bonus')
              ), 0) AS won_cents
         FROM users u LEFT JOIN wallets w ON w.user_id = u.id
        ORDER BY u.id`,
    )
    .all();
}

function adminKpis() {
  const counts = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN role = 'player' THEN 1 ELSE 0 END), 0) AS players_total,
         COALESCE(SUM(CASE WHEN frozen = 1 THEN 1 ELSE 0 END), 0) AS frozen_total
       FROM users`,
    )
    .get();
  const walletSums = db
    .prepare(
      `SELECT COALESCE(SUM(real_cents), 0) AS real_total,
              COALESCE(SUM(bonus_cents), 0) AS bonus_total
         FROM wallets`,
    )
    .get();
  const gt = ledger.globalTotals();
  return {
    playersTotal: Number(counts.players_total),
    frozenTotal: Number(counts.frozen_total),
    realTotalCents: Number(walletSums.real_total),
    bonusTotalCents: Number(walletSums.bonus_total),
    ...gt,
  };
}

const csvCell = (value) => {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

function reportsCsv(rows) {
  const header = ['fecha', 'apuestas', 'premios', 'ggr', 'depositos', 'retiros', 'margen_pct'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.date,
        (r.betsCents / 100).toFixed(2),
        (r.winsCents / 100).toFixed(2),
        (r.ggrCents / 100).toFixed(2),
        (r.depositsCents / 100).toFixed(2),
        (r.withdrawalsCents / 100).toFixed(2),
        r.marginPct.toFixed(2),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/* ------------------------------------------------------------------ */
/* Server                                                             */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return send(res, 400, 'Bad Request');
  }
  const { pathname } = url;
  const method = req.method || 'GET';
  const user = getSessionUser(req);

  try {
    /* ---------- estáticos ---------- */
    if (pathname.startsWith('/public/')) {
      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'Method Not Allowed');
      return serveStatic(res, pathname);
    }

    if (pathname.startsWith('/covers/')) {
      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'Method Not Allowed');
      return serveCover(res, pathname);
    }

    if (pathname === '/favicon.svg' || pathname === '/favicon.ico') {
      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'Method Not Allowed');
      return serveFrom(res, pathname === '/favicon.svg' ? '/public/favicon.svg' : '/public/favicon.ico', '/public/', PUBLIC_DIR, {
        cache: 'public, max-age=86400',
      });
    }

    /* ---------- GET ---------- */
    if (method === 'GET' || method === 'HEAD') {
      if (pathname === '/') {
        if (!user) return redirect(res, '/login');
        return html(res, 200, pageLobby(user));
      }

      if (pathname === '/login') {
        if (user) return redirect(res, homeFor(user));
        return html(res, 200, pageLogin());
      }

      if (pathname === '/register') {
        if (user) return redirect(res, homeFor(user));
        return html(res, 200, pageRegister());
      }

      // Todo lo administrativo exige sesión de admin (403 si es jugador).
      if (pathname === '/admin' || pathname.startsWith('/admin/') || pathname === '/audit') {
        if (!requireAdmin(res, user)) return;
      }

      if (pathname === '/casino') {
        if (!user) return redirect(res, '/login');
        const symbol = String(url.searchParams.get('game') || '').trim();
        const game = symbol ? GAME_BY_SYMBOL.get(symbol) : null;
        if (!game) return redirect(res, '/');
        return html(res, 200, pageCasino(user, game));
      }

      if (pathname === '/juego') {
        if (!user) return redirect(res, '/login');
        return html(res, 200, pageOwnGame(user));
      }

      if (pathname === '/crash') {
        if (!user) return redirect(res, '/login');
        return html(res, 200, pageCrash(user));
      }

      if (pathname === '/ruleta') {
        if (!user) return redirect(res, '/login');
        return html(res, 200, pageRuleta(user));
      }

      if (pathname === '/aurora') {
        if (!user) return redirect(res, '/login');
        const bonusRow = getAuroraBonusRow(user.id);
        return html(
          res,
          200,
          layout({
            title: AURORA_GAME_NAME,
            user,
            bare: true,
            bodyClass: 'aur-body',
            body: renderAuroraPage({
              user,
              game: AURORA,
              bonus: auroraBonusState(bonusRow),
              recent: auroraRecentSpins(user.id, 10),
              money,
            }),
          }),
        );
      }

      if (pathname === '/api/aurora/state') return handleAuroraState(req, res, user);

      // Estado e historial de los juegos propios nuevos (JSON + sesión).
      if (pathname === '/api/crash/stream') return handleCrashStream(req, res, user);
      if (pathname === '/api/crash/state') return handleCrashState(req, res, user);
      if (pathname === '/api/crash/history') return handleCrashHistory(req, res, user);
      if (pathname === '/api/ruleta/history') return handleRuletaHistory(req, res, user);

      if (pathname === '/wallet') {
        if (!user) return redirect(res, '/login');
        return html(
          res,
          200,
          pageWallet({
            user,
            balances: ledger.userBalances(user.id),
            history: ledger.history(user.id, 100),
            totals: ledger.totals(user.id),
            adminLog: ledger.adminActions(10, user.id),
            flash: {
              ok: url.searchParams.get('ok') || '',
              err: url.searchParams.get('err') || '',
            },
          }),
        );
      }

      if (pathname === '/audit') {
        const report = ledger.audit();
        report.entryCount = report.entries;
        report.entries = ledger.recentEntries(30);
        return html(res, 200, pageAudit({
          user,
          report,
          verified: url.searchParams.has('verified'),
          flash: {
            ok: url.searchParams.get('ok') || '',
            err: url.searchParams.get('err') || '',
          },
        }));
      }

      if (pathname === '/admin') {
        return html(res, 200, pageAdminDashboard({
          user,
          players: adminPlayerRows(),
          kpis: adminKpis(),
          flash: {
            ok: url.searchParams.get('ok') || '',
            err: url.searchParams.get('err') || '',
          },
        }));
      }

      if (pathname === '/admin/reports.csv') {
        const csv = reportsCsv(ledger.dailyReport(14));
        return send(res, 200, csv, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="reportes-ggr.csv"',
          'Cache-Control': 'no-store',
        });
      }

      if (pathname === '/admin/reports') {
        return html(res, 200, pageAdminReports({ user, rows: ledger.dailyReport(14) }));
      }

      const adminUserMatch = /^\/admin\/user\/(\d+)$/.exec(pathname);
      if (adminUserMatch) {
        const targetId = Number(adminUserMatch[1]);
        const target = db
          .prepare('SELECT id, email, role, frozen, created_at FROM users WHERE id = ?')
          .get(targetId);
        if (!target) return html(res, 404, pageNotFound());
        return html(res, 200, pageAdminUser({
          user,
          target,
          balances: ledger.userBalances(targetId),
          history: ledger.history(targetId, 1000),
          adminLog: ledger.adminActions(100, targetId),
          totals: ledger.totals(targetId),
          flash: {
            ok: url.searchParams.get('ok') || '',
            err: url.searchParams.get('err') || '',
          },
        }));
      }

      return html(res, 404, pageNotFound());
    }

    /* ---------- POST ---------- */
    if (method === 'POST') {
      // El wallet API del proveedor va primero: necesita el body crudo para
      // verificar la firma y no usa la sesión de la cookie.
      if (WALLET_ENDPOINTS.has(pathname)) return handleWalletApi(req, res, pathname);

      // Giro del juego propio: usa la sesión del jugador y llama al wallet API
      // por HTTP real. Va antes de readForm() porque necesita el body JSON crudo.
      if (pathname === '/api/own-game/spin') return handleOwnGameSpin(req, res, user);

      // Crash y Ruleta: mismo patrón (sesión + wallet API firmado + JSON crudo).
      if (pathname === '/api/crash/bet') return handleCrashBet(req, res, user);
      if (pathname === '/api/crash/cashout') return handleCrashCashout(req, res, user);
      if (pathname === '/api/ruleta/spin') return handleRuletaSpin(req, res, user);

      // Aurora Reina: giro (base o gratis), compra de bonus y estado.
      if (pathname === '/api/aurora/spin') return handleAuroraSpin(req, res, user);
      if (pathname === '/api/aurora/buy-bonus') return handleAuroraBuyBonus(req, res, user);
      if (pathname === '/api/aurora/state') return handleAuroraState(req, res, user);

      // Acciones de administración: solo admin autenticado.
      if (pathname === '/admin' || pathname.startsWith('/admin/') || pathname === '/audit/verify') {
        if (!requireAdmin(res, user)) return;
      }

      const form = await readForm(req);

      if (pathname === '/register') {
        const email = String(form.get('email') || '').trim().toLowerCase();
        const password = String(form.get('password') || '');

        if (!EMAIL_RE.test(email)) {
          return html(res, 400, pageRegister({ error: 'Poné un email válido.', email }));
        }
        if (password.length < 6) {
          return html(
            res,
            400,
            pageRegister({ error: 'La contraseña necesita al menos 6 caracteres.', email }),
          );
        }
        if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
          return html(res, 409, pageRegister({ error: 'Ese email ya tiene una cuenta.', email }));
        }

        const { salt, hash } = hashPassword(password);
        const createdAt = nowIso();
        let userId;
        try {
          userId = ledger.tx(() => {
            const info = db
              .prepare(
                'INSERT INTO users (email, password_hash, salt, balance_cents, created_at) VALUES (?, ?, ?, ?, ?)',
              )
              .run(email, hash, salt, 0, createdAt);
            const id = Number(info.lastInsertRowid);
            // El bono de alta es un asiento del ledger, no un UPDATE de saldo.
            grantSignupBonus(id);
            return id;
          });
        } catch {
          // Carrera contra el UNIQUE del email.
          return html(res, 409, pageRegister({ error: 'Ese email ya tiene una cuenta.', email }));
        }

        const cookie = issueSession(userId);
        return redirect(res, '/', { 'Set-Cookie': cookie });
      }

      if (pathname === '/login') {
        const email = String(form.get('email') || '').trim().toLowerCase();
        const password = String(form.get('password') || '');
        const row = db
          .prepare('SELECT id, email, password_hash, salt, role, frozen FROM users WHERE email = ?')
          .get(email);

        if (!row || !verifyPassword(password, row.salt, row.password_hash)) {
          return html(
            res,
            401,
            pageLogin({ error: 'Email o contraseña incorrectos.', email }),
          );
        }

        if (Number(row.frozen) === 1) {
          return html(
            res,
            401,
            pageLogin({ error: 'Cuenta congelada, contactá a soporte.', email }),
          );
        }

        const cookie = issueSession(row.id);
        return redirect(res, row.role === 'admin' ? '/admin' : '/', { 'Set-Cookie': cookie });
      }

      // A partir de acá todo exige sesión.
      if (!user) return redirect(res, '/login');

      if (pathname === '/logout') {
        const raw = parseCookies(req.headers.cookie || '')[COOKIE_NAME] || '';
        const token = raw.slice(0, Math.max(0, raw.lastIndexOf('.')));
        if (token) db.prepare('DELETE FROM sessions WHERE id = ?').run(token);
        return redirect(res, '/login', { 'Set-Cookie': clearCookie });
      }

      // Los jugadores ya no pueden cargar ni retirar fichas ellos mismos.
      if (pathname === '/wallet/deposit' || pathname === '/wallet/withdraw') {
        if (user.role !== 'admin') {
          return html(res, 403, pageForbidden(user));
        }
        return redirect(
          res,
          `/admin?err=${encodeURIComponent('Las cargas y retiros se gestionan desde la ficha de cada jugador.')}`,
        );
      }

      const adminActionMatch = /^\/admin\/user\/(\d+)\/(deposit|withdraw|adjust|freeze|unfreeze)$/.exec(pathname);
      if (adminActionMatch) {
        const targetId = Number(adminActionMatch[1]);
        const action = adminActionMatch[2];
        const target = db.prepare('SELECT id, email, role, frozen FROM users WHERE id = ?').get(targetId);
        if (!target) return html(res, 404, pageNotFound());

        const backBase = `/admin/user/${targetId}`;
        const reason = String(form.get('reason') || '').trim();
        if (reason.length < 3) {
          return redirect(
            res,
            `${backBase}?err=${encodeURIComponent('El motivo es obligatorio (mínimo 3 caracteres).')}`,
          );
        }
        const adminMeta = { adminUserId: user.id, adminEmail: user.email };

        try {
          if (action === 'deposit' || action === 'withdraw' || action === 'adjust') {
            let amountCents;
            let targetField = 'real';
            if (action === 'adjust') {
              amountCents = parseSignedMoneyToCents(form.get('amount'));
              targetField = form.get('target') === 'bonus' ? 'bonus' : 'real';
              if (amountCents === null || amountCents === 0) {
                return redirect(
                  res,
                  `${backBase}?err=${encodeURIComponent('Monto inválido: usá un número con signo como 100 o -25.50.')}`,
                );
              }
            } else {
              amountCents = parseMoneyToCents(form.get('amount'));
              targetField = action === 'deposit' && form.get('target') === 'bonus' ? 'bonus' : 'real';
              if (!amountCents) {
                return redirect(
                  res,
                  `${backBase}?err=${encodeURIComponent('Monto inválido: usá un número como 100 o 25.50.')}`,
                );
              }
            }

            ledger.tx(() => {
              if (action === 'deposit') {
                ledger.deposit({
                  playerId: targetId,
                  amountCents,
                  ref: `dep:${crypto.randomUUID()}`,
                  note: reason,
                  target: targetField,
                });
                ledger.recordAdminAction({
                  action: 'deposit',
                  userId: targetId,
                  amountCents,
                  reason,
                  ...adminMeta,
                });
              } else if (action === 'withdraw') {
                ledger.withdraw({
                  playerId: targetId,
                  amountCents,
                  ref: `wd:${crypto.randomUUID()}`,
                  note: reason,
                });
                ledger.recordAdminAction({
                  action: 'withdrawal',
                  userId: targetId,
                  amountCents,
                  reason,
                  ...adminMeta,
                });
              } else {
                ledger.adjustment({
                  playerId: targetId,
                  amountCents,
                  ref: `adj:${crypto.randomUUID()}`,
                  note: reason,
                  target: targetField,
                });
                ledger.recordAdminAction({
                  action: 'adjustment',
                  userId: targetId,
                  amountCents,
                  reason,
                  ...adminMeta,
                });
              }
            });

            const okMsg =
              action === 'deposit'
                ? `Cargaste ${money(amountCents)} en el saldo ${targetField === 'bonus' ? 'bono' : 'real'}.`
                : action === 'withdraw'
                  ? `Retiraste ${money(amountCents)} del saldo real.`
                  : `Aplicaste un ajuste de ${signedMoney(amountCents)} en el saldo ${targetField === 'bonus' ? 'bono' : 'real'}.`;
            return redirect(res, `${backBase}?ok=${encodeURIComponent(okMsg)}`);
          }

          if (action === 'freeze' || action === 'unfreeze') {
            const frozen = action === 'freeze' ? 1 : 0;
            ledger.tx(() => {
              db.prepare('UPDATE users SET frozen = ? WHERE id = ?').run(frozen, targetId);
              ledger.recordAdminAction({
                action,
                userId: targetId,
                amountCents: null,
                reason,
                ...adminMeta,
              });
            });
            return redirect(
              res,
              `${backBase}?ok=${encodeURIComponent(frozen === 1 ? 'Cuenta congelada.' : 'Cuenta descongelada.')}`,
            );
          }
        } catch (err) {
          const msg = err instanceof WalletError ? err.message : 'No se pudo completar la operación.';
          return redirect(res, `${backBase}?err=${encodeURIComponent(msg)}`);
        }
      }

      if (pathname === '/audit/verify') {
        const result = ledger.verifyIntegrity();
        const parts = [
          result.ok ? 'Verificación OK: todo cuadra.' : 'La verificación encontró diferencias.',
          `Suma global: ${money(result.globalSumCents)}.`,
          `Asientos desbalanceados: ${result.unbalancedGroups.length}.`,
          `Usuarios con caché ≠ ledger: ${result.badUsers.length}.`,
        ].join(' ');
        const key = result.ok ? 'ok' : 'err';
        return redirect(res, `/audit?verified=1&${key}=${encodeURIComponent(parts)}`);
      }

      return html(res, 404, pageNotFound());
    }

    return send(res, 405, 'Method Not Allowed', { 'Content-Type': 'text/plain; charset=utf-8' });
  } catch (err) {
    console.error('[error]', req.method, req.url, err);
    if (!res.headersSent) {
      send(res, 500, 'Error interno', { 'Content-Type': 'text/plain; charset=utf-8' });
    } else {
      res.end();
    }
  }
});

/* ------------------------------------------------------------------ */
/* Seed + arranque                                                    */
/* ------------------------------------------------------------------ */

function seed() {
  const demoEmail = 'demo@demo.com';
  if (!db.prepare('SELECT id FROM users WHERE email = ?').get(demoEmail)) {
    const password = 'demo1234';
    const { salt, hash } = hashPassword(password);
    const createdAt = nowIso();
    const userId = ledger.tx(() => {
      const info = db
        .prepare(
          `INSERT OR IGNORE INTO users (email, password_hash, salt, balance_cents, created_at, role)
           VALUES (?, ?, ?, ?, ?, 'player')`,
        )
        .run(demoEmail, hash, salt, 0, createdAt);
      if (Number(info.changes) === 0) return null;
      const id = Number(info.lastInsertRowid);
      grantSignupBonus(id);
      return id;
    });
    if (userId) console.log(`  Usuario de prueba creado: ${demoEmail} / ${password} (id ${userId})`);
  }

  // Admin sembrado de forma idempotente. Si ya existe, no se toca su clave.
  const adminEmail = 'admin@demo.com';
  const adminPassword = 'admin1234';
  const existingAdmin = db.prepare('SELECT id, role FROM users WHERE email = ?').get(adminEmail);
  if (!existingAdmin) {
    const { salt, hash } = hashPassword(adminPassword);
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO users (email, password_hash, salt, balance_cents, created_at, role)
         VALUES (?, ?, ?, ?, ?, 'admin')`,
      )
      .run(adminEmail, hash, salt, 0, nowIso());
    if (Number(info.changes) > 0) {
      console.log(`  Admin creado: ${adminEmail} / ${adminPassword} (id ${info.lastInsertRowid})`);
    }
  } else if (existingAdmin.role !== 'admin') {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(existingAdmin.id);
  }
}

seed();

server.listen(PORT, () => {
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : PORT;
  listeningPort = port;
  console.log(`Casino Demo escuchando en http://localhost:${port}`);
  // Crash multijugador: primero recuperar rondas abiertas de una corrida
  // anterior (void + rollback de apuestas placed) y recién después arrancar
  // el motor global. Necesita el server ya escuchando para el wallet API.
  (async () => {
    try {
      await crashRecoverOnStartup();
    } catch (err) {
      console.error('[crash] recuperación al arrancar falló:', err);
    }
    try {
      crashEngineStart();
      if (CRASH_BOTS > 0) console.log(`Crash multijugador: WAITING ${CRASH_MULTI_WAIT_MS} ms · CRASHED ${CRASH_MULTI_CRASHED_MS} ms · k ${CRASH_MULTI_K} · bots ${CRASH_BOTS}`);
    } catch (err) {
      console.error('[crash] no se pudo arrancar el motor:', err);
    }
  })();
  console.log(`DB: ${DB_PATH}`);
  console.log(`Catálogo: ${GAMES.length} juegos desde ${CATALOG_PATH}`);
  if (GAMES.length === 0) console.warn('  Ojo: el catálogo está vacío. Revisá data/games.json.');
  const rtpPct = (OWN_GAME.rtp * 100).toFixed(2);
  console.log(
    `Juego propio: ${OWN_GAME_NAME} · RTP ${rtpPct}% (objetivo ${(OWN_GAME.targetRtp * 100).toFixed(2)}%, ` +
      `peso campana ${OWN_GAME.weights.campana}/${OWN_GAME.totalWeight}) · wallet ${walletBaseUrl()}`,
  );
  console.log(
    `Juego propio: ${AURORA_GAME_NAME} · RTP ${(AURORA.rtp * 100).toFixed(2)}% (objetivo ${(AURORA.targetRtp * 100).toFixed(2)}%, ` +
      `scatter ${AURORA.scatterWeight}/${AURORA.totalWeight.toFixed(1)}, 6×5 cascada, bonus ${AURORA_FREE_SPINS} giros)`,
  );
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try {
      crashEngineShutdown();
    } catch {}
    server.close(() => {
      try {
        db.close();
      } catch {}
      process.exit(0);
    });
    // Si quedan conexiones keep-alive abiertas, no colgar el apagado.
    setTimeout(() => {
      try {
        db.close();
      } catch {}
      process.exit(0);
    }, 1500).unref();
  });
}
