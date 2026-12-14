// Tests de integración del backoffice y roles. Solo node:test + fetch nativo.
//
//   node --test tests/admin.test.mjs
//
// Levanta un server real en un puerto libre con una base SQLite temporal
// (CASINO_DB) y prueba los flujos HTTP de jugador y admin.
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

import { signBody, loadWalletSecret } from '../src/wallet.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-admin-'));
const DB_PATH = path.join(TMP_ROOT, 'test.db');

let proc = null;
let baseUrl = '';
let port = 0;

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

function readDb(fn) {
  const db = new DatabaseSync(DB_PATH);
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

async function request(pathname, { method = 'GET', cookie = '', form } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  let body;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  return { res, text, cookie: cookieFrom(res) };
}

async function login(email, password) {
  return request('/login', { method: 'POST', form: { email, password } });
}

test.before(async () => {
  port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), CASINO_DB: DB_PATH },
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
      if (res.status === 200) return;
    } catch {
      /* todavía arrancando */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`El server no levantó a tiempo:\n${logs}`);
});

test.after(() => {
  if (proc && proc.exitCode === null) proc.kill();
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
});

/* ------------------------------------------------------------------ */

test('a. un jugador no puede acceder a /admin (403) ni moverse fichas por /wallet/deposit', async () => {
  // Sin sesión: /admin redirige al login.
  const anon = await request('/admin');
  assert.equal(anon.res.status, 303);
  assert.equal(anon.res.headers.get('location'), '/login');

  // Login de jugador: va al lobby.
  const playerLogin = await login('demo@demo.com', 'demo1234');
  assert.equal(playerLogin.res.status, 303);
  assert.equal(playerLogin.res.headers.get('location'), '/');
  assert.ok(playerLogin.cookie, 'la cookie de sesión tiene que venir en Set-Cookie');

  // /admin y /audit con sesión de jugador: 403, sin HTML de admin.
  const adminPage = await request('/admin', { cookie: playerLogin.cookie });
  assert.equal(adminPage.res.status, 403);
  assert.match(adminPage.text, /No tenés permiso/);
  assert.doesNotMatch(adminPage.text, /Dashboard de operador/);

  const auditPage = await request('/audit', { cookie: playerLogin.cookie });
  assert.equal(auditPage.res.status, 403);
  assert.doesNotMatch(auditPage.text, /Invariante global/);

  // POST /wallet/deposit como jugador: 403 y el saldo no se mueve.
  const before = readDb((db) =>
    Number(db.prepare('SELECT real_cents FROM wallets WHERE user_id = 1').get().real_cents),
  );
  const deposit = await request('/wallet/deposit', {
    method: 'POST',
    cookie: playerLogin.cookie,
    form: { amount: '500', target: 'real', reason: 'autocarga prohibida' },
  });
  assert.equal(deposit.res.status, 403);
  const after = readDb((db) =>
    Number(db.prepare('SELECT real_cents FROM wallets WHERE user_id = 1').get().real_cents),
  );
  assert.equal(after, before, 'el jugador no puede moverse fichas');
  const actions = readDb((db) =>
    Number(db.prepare("SELECT COUNT(*) AS n FROM admin_actions WHERE reason = 'autocarga prohibida'").get().n),
  );
  assert.equal(actions, 0);

  // /wallet del jugador es solo lectura: 200, sin formularios de carga/retiro.
  const wallet = await request('/wallet', { cookie: playerLogin.cookie });
  assert.equal(wallet.res.status, 200);
  assert.match(wallet.text, /Las cargas y retiros los gestiona un administrador/);
  assert.doesNotMatch(wallet.text, /action="\/wallet\/deposit"/);
  assert.doesNotMatch(wallet.text, /action="\/wallet\/withdraw"/);
});

test('b. un admin puede cargar fichas y queda asentado con su email en admin_actions', async () => {
  const adminLogin = await login('admin@demo.com', 'admin1234');
  assert.equal(adminLogin.res.status, 303);
  assert.equal(adminLogin.res.headers.get('location'), '/admin');

  const dashboard = await request('/admin', { cookie: adminLogin.cookie });
  assert.equal(dashboard.res.status, 200);
  assert.match(dashboard.text, /Dashboard de operador/);

  const before = readDb((db) =>
    Number(db.prepare('SELECT real_cents FROM wallets WHERE user_id = 1').get().real_cents),
  );

  const deposit = await request('/admin/user/1/deposit', {
    method: 'POST',
    cookie: adminLogin.cookie,
    form: { amount: '123.45', target: 'real', reason: 'carga de prueba admin' },
  });
  assert.equal(deposit.res.status, 303);
  assert.match(deposit.res.headers.get('location') || '', /^\/admin\/user\/1\?ok=/);

  const after = readDb((db) =>
    Number(db.prepare('SELECT real_cents FROM wallets WHERE user_id = 1').get().real_cents),
  );
  assert.equal(after, before + 12345, 'el saldo tiene que subir exactamente 123,45');

  const action = readDb((db) =>
    db
      .prepare("SELECT * FROM admin_actions WHERE action = 'deposit' AND user_id = 1 ORDER BY id DESC LIMIT 1")
      .get(),
  );
  assert.ok(action, 'la acción tiene que quedar registrada');
  assert.equal(action.admin_email, 'admin@demo.com');
  assert.equal(Number(action.amount_cents), 12345);
  assert.equal(action.reason, 'carga de prueba admin');
  assert.ok(Number(action.admin_user_id) > 0, 'guarda el id del admin');

  // El resto del backoffice responde con el admin logueado.
  const userPage = await request('/admin/user/1', { cookie: adminLogin.cookie });
  assert.equal(userPage.res.status, 200);
  assert.match(userPage.text, /admin@demo\.com/);

  const reports = await request('/admin/reports', { cookie: adminLogin.cookie });
  assert.equal(reports.res.status, 200);

  const csv = await request('/admin/reports.csv', { cookie: adminLogin.cookie });
  assert.equal(csv.res.status, 200);
  assert.match(csv.res.headers.get('content-disposition') || '', /attachment/i);

  const audit = await request('/audit', { cookie: adminLogin.cookie });
  assert.equal(audit.res.status, 200);
  assert.match(audit.text, /Invariante global/);
});

test('c. congelar un jugador le impide loguearse y le bloquea las apuestas en el wallet API', async () => {
  const email = `frio-${crypto.randomUUID().slice(0, 8)}@test.local`;
  const password = 'clave1234';
  const reg = await request('/register', { method: 'POST', form: { email, password } });
  assert.equal(reg.res.status, 303);

  const playerId = readDb((db) => Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id));

  const adminLogin = await login('admin@demo.com', 'admin1234');
  assert.equal(adminLogin.res.status, 303);
  const freeze = await request(`/admin/user/${playerId}/freeze`, {
    method: 'POST',
    cookie: adminLogin.cookie,
    form: { reason: 'prueba de congelamiento' },
  });
  assert.equal(freeze.res.status, 303);

  const frozen = readDb((db) => Number(db.prepare('SELECT frozen FROM users WHERE id = ?').get(playerId).frozen));
  assert.equal(frozen, 1);
  const freezeAction = readDb((db) =>
    db
      .prepare("SELECT * FROM admin_actions WHERE action = 'freeze' AND user_id = ? ORDER BY id DESC LIMIT 1")
      .get(playerId),
  );
  assert.ok(freezeAction);
  assert.equal(freezeAction.admin_email, 'admin@demo.com');

  // Login: falla con mensaje claro.
  const tryLogin = await login(email, password);
  assert.equal(tryLogin.res.status, 401);
  assert.match(tryLogin.text, /Cuenta congelada, contactá a soporte/);
  assert.equal(tryLogin.cookie, '');

  // Wallet API: /bet rechazado con ACCOUNT_FROZEN (HTTP 200, error en el body).
  const secret = loadWalletSecret(path.join(ROOT, 'wallet.secret'));
  const rawBet = Buffer.from(
    JSON.stringify({
      transaction_id: `bet-frio-${crypto.randomUUID()}`,
      player_id: playerId,
      round_id: 'r1',
      game: 'vs20fruitsw',
      amount: 500,
    }),
    'utf8',
  );
  const betRes = await fetch(`${baseUrl}/api/wallet/bet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signBody(secret, rawBet) },
    body: rawBet,
  });
  assert.equal(betRes.status, 200);
  const betPayload = await betRes.json();
  assert.equal(betPayload.error?.code, 'ACCOUNT_FROZEN');

  // El saldo no se movió.
  const real = readDb((db) =>
    Number(db.prepare('SELECT real_cents FROM wallets WHERE user_id = ?').get(playerId).real_cents),
  );
  assert.equal(real, 100000);

  // /balance sigue respondiendo para que el proveedor no se cuelgue.
  const rawBalance = Buffer.from(JSON.stringify({ player_id: playerId }), 'utf8');
  const balanceRes = await fetch(`${baseUrl}/api/wallet/balance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signBody(secret, rawBalance) },
    body: rawBalance,
  });
  assert.equal(balanceRes.status, 200);
  const balancePayload = await balanceRes.json();
  assert.equal(balancePayload.balance, '100000');
});
