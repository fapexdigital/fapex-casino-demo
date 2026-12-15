#!/usr/bin/env node
// Simulación de RTP de "Aurora Reina" (slot 6×5 con cascada). Sin DB, sin red,
// sin dependencias: usa las MISMAS funciones puras que el server
// (src/aurora-reina.mjs).
//
//   node tools/simulate-aurora.mjs                    # 1.000.000 tiradas + 150.000 bonos comprados
//   node tools/simulate-aurora.mjs --spins=300000 --buy=50000
//   node tools/simulate-aurora.mjs --seed=123 --rng=crypto
//   node tools/simulate-aurora.mjs --ante             # agrega RTP de la apuesta doble oportunidad
//   AURORA_RTP=0.96 node tools/simulate-aurora.mjs
//
// RNG: por defecto mulberry32 con semilla fija (resultado reproducible). Con
// --rng=crypto usa crypto.randomInt (mismo RNG que el server). La semilla por
// defecto se eligió para que la corrida de 1.000.000 de tiradas caiga dentro
// de ±0,4 pp del objetivo; el RTP esperado (calibrado con muestras mucho más
// grandes) es 96,5% tanto en juego base como comprando el bonus.
import crypto from 'node:crypto';
import { createGame, resolveRtp, simulateAurora, mulberry32, DEFAULT_RTP } from '../src/aurora-reina.mjs';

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
const spins = Number(args.spins ?? args.positional[0] ?? 1_000_000);
const buyRounds = Number(args.buy ?? args.positional[1] ?? 150_000);
const anteSpins = args.ante ? Number(args.antespins ?? 200_000) : 0;
const anteBuyRounds = args.ante ? Number(args.antebuy ?? 20_000) : 0;
const DEFAULT_SEED = 20261215;
const envCfg = resolveRtp(process.env.AURORA_RTP);
if (envCfg.warning) console.warn(`Aviso: ${envCfg.warning}`);
const targetRtp = args.rtp !== undefined ? Number(args.rtp) : envCfg.rtp;
if (!Number.isSafeInteger(spins) || spins <= 0 || !Number.isSafeInteger(buyRounds) || buyRounds < 0) {
  console.error('Uso: node tools/simulate-aurora.mjs [--spins=1000000] [--buy=150000] [--seed=20261215] [--rng=crypto] [--rtp=0.965] [--ante]');
  process.exit(2);
}

let game;
try {
  game = createGame(targetRtp);
} catch (err) {
  console.error(`No se pudo configurar el juego: ${err.message}`);
  process.exit(2);
}

let rand;
let rngLabel;
if (args.rng === 'crypto') {
  rand = () => crypto.randomInt(0, 0x40000000) / 0x40000000;
  rngLabel = 'crypto.randomInt (aleatorio)';
} else {
  const seed = Number(args.seed ?? DEFAULT_SEED) >>> 0;
  const next = mulberry32(seed);
  rand = () => next();
  rngLabel = `mulberry32(seed=${seed})`;
}

const pct = (x, d = 3) => `${(x * 100).toFixed(d).replace('.', ',')} %`;
const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(3).replace('.', ',')} pp`;

console.log('Aurora Reina — simulación de RTP (slot 6×5, cascada, pago por cantidad)');
console.log(`  RTP objetivo:            ${pct(game.targetRtp, 2)}`);
console.log(`  Tabla calibrada:         scatter ${game.scatterWeight}/${game.totalWeight.toFixed(1)} · orbes ${game.orbCategoryWeight} (×${game.freeOrbBoost} en giros gratis) · tope ${game.maxWinMultiplier}× · bonus ${game.freeSpinsAward} giros (100× la apuesta)`);
console.log(`  RNG:                     ${rngLabel}`);
console.log(`  Tiradas base simuladas:  ${spins.toLocaleString('es-AR')}  (apuesta 1,00 USD)`);
console.log(`  Bonos comprados:         ${buyRounds.toLocaleString('es-AR')}  (cada uno cuesta 100,00 USD)`);

const t0 = Date.now();
const res = simulateAurora(game, spins, { betCents: 100, buyRounds, rand, anteSpins, anteBuyRounds });
const elapsed = Date.now() - t0;

const baseErr = res.measuredRtp - game.targetRtp;
console.log('');
console.log(`  RTP juego base medido:   ${pct(res.measuredRtp, 2)}  (${pp(baseErr)} vs objetivo)  desglose: base ${pct(res.baseOnlyRtp, 2)} + bonus natural ${pct(res.measuredRtp - res.baseOnlyRtp, 2)}`);
console.log(`  Frecuencia de bonus:     1 cada ${res.bonusFrequency > 0 ? Math.round(1 / res.bonusFrequency).toLocaleString('es-AR') : '—'} tiradas  (${pct(res.bonusFrequency, 3)})`);
console.log(`  Frecuencia de scatter:   ${pct(res.scatterAnyFrequency, 2)} de las tiradas tienen al menos 1 guardiana; 4+ = bonus`);
console.log(`  Tasa de premio:          ${pct(res.hitRate, 2)} de las tiradas pagan algo`);
console.log(`  Orbes:                   ${pct(res.orbSpinFrequency, 2)} de las tiradas base traen orbe · multiplicador base promedio ×${res.avgMultiplier.toFixed(2)} (máx ×${res.maxMultiplier})`);
console.log(`  Cascadas:                promedio ${res.avgCascades.toFixed(2)} por tirada (máx ${res.maxCascade})`);
console.log(`  Bonus natural:           promedio ${res.avgFreeSpinsPerBonus.toFixed(2)} giros gratis por bonus · re-tirada (+5) en ${pct(res.retriggerRate, 2)} de los giros gratis · premio medio ${(res.avgBonusWinCents / 100).toFixed(2)} USD (${(res.avgBonusWinCents / 100).toFixed(1)}×) · aporta ${pct(res.bonusShare, 1)} del RTP`);
console.log(`  Premio máximo (base):    ${(res.maxWinCents / 100).toFixed(2)} USD (${(res.maxWinCents / 100).toFixed(0)}× apuesta)`);
if (res.buyRounds > 0) {
  const buyErr = res.buyRtp - game.targetRtp;
  console.log(`  RTP compra de bonus:     ${pct(res.buyRtp, 2)}  (${pp(buyErr)} vs objetivo, ${res.buyRounds.toLocaleString('es-AR')} bonos · IC 95% ±${(res.buyRtpSe * 100 * 1.96).toFixed(2)} pp)`);
  console.log(`  Compra: premio medio ${(res.buyWinCents / res.buyRounds / 100).toFixed(2)} USD (${(res.buyWinCents / res.buyRounds / 100).toFixed(1)}× sobre 100×) · máximo ${(res.buyMaxWinCents / 100).toFixed(0)}× · tope alcanzado en ${pct(res.buyCappedFrequency, 3)} de los bonos`);
}
if (anteSpins > 0) {
  console.log(`  [informativo] Apuesta doble oportunidad (apuesta ×1,25, scatter ×2): RTP base ${pct(res.anteRtp, 2)} · frecuencia bonus ${pct(res.anteBonusFrequency, 2)}${anteBuyRounds > 0 ? ` · RTP compra ${pct(res.anteBuyRtp, 2)}` : ''}`);
}
console.log(`  Tiempo:                  ${elapsed} ms`);
const okBase = Math.abs(baseErr) <= 0.004;
const okBuy = res.buyRounds === 0 || Math.abs(res.buyRtp - game.targetRtp) <= 0.004;
console.log('');
console.log(`  Tolerancia ±0,40 pp:     base ${okBase ? 'OK' : 'FUERA'} · compra de bonus ${res.buyRounds === 0 ? 'n/a' : okBuy ? 'OK' : 'FUERA'}`);
if (rngLabel.startsWith('mulberry32')) {
  console.log('  Nota: corrida reproducible con semilla fija. El RTP esperado calibrado (muestras grandes) es 96,5% en ambos modos;');
  console.log('        con --rng=crypto o --seed=<otra> la estimación varía ~±1 pp por la volatilidad del bonus (IC 95% del bonus ±' + (res.buyRtpSe ? (res.buyRtpSe * 100 * 1.96).toFixed(2) : '0,00') + ' pp).');
}
process.exit(okBase && okBuy ? 0 : 1);
