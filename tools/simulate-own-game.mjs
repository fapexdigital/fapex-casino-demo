#!/usr/bin/env node
// Simulación de RTP de "Frutas 3x3" (juego propio). Sin DB, sin red, sin dependencias.
//
//   node tools/simulate-own-game.mjs
//   node tools/simulate-own-game.mjs 1000000 0.95
//   OWN_GAME_RTP=0.94 node tools/simulate-own-game.mjs 2000000
//   node tools/simulate-own-game.mjs --seed=12345
//
// Usa la MISMA función pura de sorteo y pago que el server (src/own-game.mjs).
// El RNG por defecto es crypto.randomInt (el mismo del server). Con --seed usa
// mulberry32 para que el resultado sea reproducible.
import crypto from 'node:crypto';
import { createGame, resolveRtp, simulateRtp, mulberry32, DEFAULT_RTP } from '../src/own-game.mjs';

function parseArgs(argv) {
  const out = { positional: [] };
  for (const arg of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (m) out[m[1]] = m[2] === undefined ? true : m[2];
    else out.positional.push(arg);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const spins = Number(args.positional[0] ?? 1_000_000);
const envCfg = resolveRtp(process.env.OWN_GAME_RTP);
const targetRtp = args.positional[1] !== undefined ? Number(args.positional[1]) : envCfg.rtp;
if (envCfg.warning && args.positional[1] === undefined) console.warn(`Aviso: ${envCfg.warning}`);
if (!Number.isSafeInteger(spins) || spins <= 0) {
  console.error('Uso: node tools/simulate-own-game.mjs [giros=1000000] [rtp=0.95] [--seed=12345]');
  process.exit(2);
}

let game;
try {
  game = createGame(targetRtp);
} catch (err) {
  console.error(`No se pudo configurar el juego: ${err.message}`);
  process.exit(2);
}

let randInt = crypto.randomInt;
let rngLabel = 'crypto.randomInt';
if (args.seed !== undefined) {
  const seed = Number(args.seed) >>> 0;
  const next = mulberry32(seed);
  randInt = (limit) => Math.floor(next() * limit);
  rngLabel = `mulberry32(seed=${seed})`;
}

console.log(`Frutas 3x3 — simulación de RTP`);
console.log(`  RTP objetivo:   ${(game.targetRtp * 100).toFixed(2)} %`);
console.log(`  RTP teórico:    ${(game.rtp * 100).toFixed(4)} %  (peso campana = ${game.weights.campana} de ${game.totalWeight})`);
console.log(`  Giros:          ${spins.toLocaleString('es-AR')}`);
console.log(`  RNG:            ${rngLabel}`);
const t0 = Date.now();
const res = simulateRtp(game, spins, { betCents: 100, randInt });
const elapsed = Date.now() - t0;
const diffPct = (res.measuredRtp - game.rtp) * 100;
console.log(`  RTP medido:     ${(res.measuredRtp * 100).toFixed(4)} %  (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(4)} pp vs teórico)`);
console.log(`  Tasa de premio: ${(res.hitRate * 100).toFixed(2)} % de giros pagan algo`);
console.log(`  Premio máximo:  ${(res.maxWinCents / 100).toFixed(2)} USD (apuesta 1,00 USD)`);
console.log(`  Tiempo:         ${elapsed} ms`);
const ok = Math.abs(res.measuredRtp - game.rtp) <= 0.005;
console.log(`  Tolerancia ±0,50 pp: ${ok ? 'OK' : 'FUERA DE TOLERANCIA'}`);
process.exit(ok ? 0 : 1);
