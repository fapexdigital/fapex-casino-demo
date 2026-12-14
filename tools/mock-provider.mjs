#!/usr/bin/env node
// Cliente de prueba que simula al PROVEEDOR de juegos llamando al wallet API.
// Firma cada request con HMAC-SHA256 del body crudo (header X-Signature), igual
// que lo haría Pragmatic/el agregador. Usa solo módulos nativos.
//
//   node tools/mock-provider.mjs --scenario=normal --bets=10 --amount=100
//   node tools/mock-provider.mjs --scenario=burst --bets=100 --amount=100
//   node tools/mock-provider.mjs --scenario=retry --transaction-id=abc
//   node tools/mock-provider.mjs --scenario=rollback
//
// Opciones: --base=http://localhost:3000  --player=1  --secret=<ruta>
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (!m) continue;
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const SCENARIO = String(args.scenario || 'normal');
const BASE = String(args.base || 'http://localhost:3000').replace(/\/+$/, '');
const PLAYER = String(args.player || '1');
const AMOUNT = Number(args.amount ?? 100);
const BETS = Number(args.bets ?? (SCENARIO === 'burst' ? 100 : 10));
const SECRET_PATH = args.secret ? String(args.secret) : path.join(ROOT, 'wallet.secret');

function loadSecret() {
  let raw;
  try {
    raw = fs.readFileSync(SECRET_PATH, 'utf8').trim();
  } catch {
    console.error(`No encuentro el secret en ${SECRET_PATH}. Arrancá el server una vez para que lo genere.`);
    process.exit(2);
  }
  if (!/^[0-9a-f]{64}$/i.test(raw)) {
    console.error(`${SECRET_PATH} no tiene un hex de 64 caracteres.`);
    process.exit(2);
  }
  return Buffer.from(raw, 'hex');
}

const SECRET = loadSecret();
const fmt = (cents) => (cents / 100).toFixed(2);
const toCents = (balance) => Number(balance);

async function call(endpoint, body) {
  const raw = JSON.stringify(body);
  const signature = crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
  const res = await fetch(`${BASE}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signature },
    body: raw,
  });
  let payload;
  const text = await res.text();
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { error: { code: 'BAD_JSON', message: text.slice(0, 120) } };
  }
  return { status: res.status, payload };
}

const newId = () => crypto.randomUUID();

async function balance() {
  const { status, payload } = await call('/api/wallet/balance', { player_id: PLAYER });
  if (payload.error) throw new Error(`${payload.error.code}: ${payload.error.message}`);
  if (status !== 200) throw new Error(`HTTP ${status} en balance`);
  return toCents(payload.balance);
}

function classify(result) {
  if (result.payload?.error) return result.payload.error.code;
  if (result.status === 200) return 'OK';
  return `HTTP_${result.status}`;
}

async function main() {
  const start = await balance();
  console.log(`Proveedor mock → ${BASE}`);
  console.log(`Jugador ${PLAYER} · saldo inicial ${fmt(start)} (${start} centavos)\n`);

  if (SCENARIO === 'normal') {
    let oks = 0;
    for (let i = 0; i < BETS; i++) {
      const roundId = newId();
      const bet = await call('/api/wallet/bet', {
        transaction_id: `mock-bet-${newId()}`,
        player_id: PLAYER,
        round_id: roundId,
        game: 'vs20fruitsw',
        amount: AMOUNT,
      });
      const betCode = classify(bet);
      let winLine = '';
      if (betCode === 'OK') {
        oks++;
        const win = await call('/api/wallet/win', {
          transaction_id: `mock-win-${newId()}`,
          player_id: PLAYER,
          round_id: roundId,
          game: 'vs20fruitsw',
          amount: AMOUNT,
        });
        winLine = ` → premio ${classify(win)} · saldo ${fmt(toCents(win.payload.balance))}`;
      }
      console.log(
        `  spin ${String(i + 1).padStart(2)}  apuesta ${betCode.padEnd(18)} saldo ${
          bet.payload.error ? fmt(toCents(bet.payload.balance ?? 0)) : fmt(toCents(bet.payload.balance))
        }${winLine}`,
      );
    }
    const end = await balance();
    console.log(`\n${oks} apuestas aceptadas · saldo final ${fmt(end)} (${end} centavos)`);
    return;
  }

  if (SCENARIO === 'burst') {
    const started = Date.now();
    const requests = Array.from({ length: BETS }, (_, i) =>
      call('/api/wallet/bet', {
        transaction_id: `burst-${started}-${i}-${newId()}`,
        player_id: PLAYER,
        round_id: `round-${i}`,
        game: 'vs20fruitsw',
        amount: AMOUNT,
      }).catch((err) => ({ status: 0, payload: { error: { code: 'NETWORK', message: err.message } } })),
    );
    const results = await Promise.all(requests);
    const tally = new Map();
    for (const r of results) {
      const code = classify(r);
      tally.set(code, (tally.get(code) || 0) + 1);
    }
    const end = await balance();
    console.log(`Burst: ${BETS} apuestas de ${AMOUNT} centavos, todas en paralelo (Promise.all)`);
    for (const [code, n] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${code.padEnd(20)} ${n}`);
    }
    console.log(`  ${'saldo final'.padEnd(20)} ${fmt(end)} (${end} centavos)`);
    console.log(
      `  ${'nunca negativo'.padEnd(20)} ${end >= 0 ? 'sí' : 'NO (¡corrupción!)'}`,
    );
    console.log(
      `  esperado: ${String(Math.min(BETS, Math.floor(start / AMOUNT))).padStart(3)} OK y ${Math.max(0, BETS - Math.floor(start / AMOUNT))} rechazadas`,
    );
    return;
  }

  if (SCENARIO === 'retry') {
    const txid = String(args['transaction-id'] || 'retry-abc');
    console.log(`Mismo transaction_id "${txid}" enviado 5 veces (reintentos del proveedor):`);
    for (let i = 0; i < 5; i++) {
      const r = await call('/api/wallet/bet', {
        transaction_id: txid,
        player_id: PLAYER,
        round_id: 'round-retry',
        game: 'vs20fruitsw',
        amount: AMOUNT,
      });
      const code = classify(r);
      const bal = r.payload.error ? '—' : fmt(toCents(r.payload.balance));
      console.log(`  intento ${i + 1}: ${code.padEnd(6)} saldo que devuelve ${bal}`);
    }
    const end = await balance();
    const moved = start - end;
    console.log(`\nSaldo: ${fmt(start)} → ${fmt(end)} (se movió ${fmt(moved)} una sola vez: ${moved === AMOUNT ? 'sí' : 'NO'})`);
    return;
  }

  if (SCENARIO === 'rollback') {
    const betId = `mock-rb-bet-${newId()}`;
    const bet = await call('/api/wallet/bet', {
      transaction_id: betId,
      player_id: PLAYER,
      round_id: 'round-rb',
      game: 'vs20bowling',
      amount: AMOUNT,
    });
    console.log(`apuesta  ${classify(bet).padEnd(18)} saldo ${bet.payload.balance ?? '—'}`);
    const rb = await call('/api/wallet/rollback', {
      transaction_id: `mock-rb-${newId()}`,
      player_id: PLAYER,
      original_transaction_id: betId,
    });
    console.log(`rollback ${classify(rb).padEnd(18)} saldo ${rb.payload.balance ?? '—'}`);
    const again = await call('/api/wallet/rollback', {
      transaction_id: `mock-rb-${newId()}`,
      player_id: PLAYER,
      original_transaction_id: betId,
    });
    console.log(`rollback 2 ${classify(again).padEnd(17)} ${again.payload.error?.message ?? '¡se revirtió dos veces!'}`);
    const end = await balance();
    console.log(`\nSaldo final ${fmt(end)} (esperado: igual al inicial ${fmt(start)})`);
    return;
  }

  console.error(`Escenario desconocido: ${SCENARIO}. Usá normal, burst, retry o rollback.`);
  process.exit(2);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
