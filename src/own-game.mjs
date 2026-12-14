// Juego propio "Frutas 3x3": slot de 3 carretes, 1 línea de pago.
//
// Este módulo es PURO (no toca DB ni red): probabilidades, sorteo, pago y RTP.
// El server lo usa para resolver el giro; el giro se cobra/paga por el wallet API.
//
// Reglas:
//   - 3 carretes independientes, 6 símbolos con peso entero.
//   - 3 iguales  → paga el multiplicador de la tabla (pay3) × apuesta.
//   - 2 iguales  → devuelve la apuesta (×1).
//   - distinto   → no paga.
//   - Tope de ganancia por giro: 50× la apuesta (con esta tabla el máximo es 20×).
//
// RTP configurable (OWN_GAME_RTP, default 0.95):
//   Los cinco símbolos "chicos" tienen peso fijo 1.000 y el peso de la campana
//   se calibra por búsqueda entera para que el RTP teórico dé lo más cerca
//   posible del objetivo. El RTP teórico se calcula con la fórmula exacta:
//     RTP = Σ p_i³ · pay3_i  +  Σ 3·p_i²·(1−p_i) · 1
// donde p_i = peso_i / Σ pesos.

import crypto from 'node:crypto';

export const GAME_ID = 'frutas3x3';
export const GAME_NAME = 'Frutas 3x3';
export const GAME_PROVIDER = 'Demo Studio (propio)';
export const GAME_RTP_ENV = 'OWN_GAME_RTP';

export const MIN_BET_CENTS = 10; // USD 0,10
export const MAX_BET_CENTS = 5000; // USD 50,00
export const MAX_WIN_MULTIPLIER = 50; // tope de ganancia por giro
export const PAIR_PAY = 1; // dos iguales: devuelve la apuesta

export const RTP_MIN = 0.93;
export const RTP_MAX = 0.97;
export const DEFAULT_RTP = 0.95;

// pay3 = multiplicador cuando salen los 3 iguales.
export const PAYTABLE = {
  cereza: { id: 'cereza', name: 'Cereza', emoji: '🍒', pay3: 10 },
  limon: { id: 'limon', name: 'Limón', emoji: '🍋', pay3: 5 },
  naranja: { id: 'naranja', name: 'Naranja', emoji: '🍊', pay3: 4 },
  uva: { id: 'uva', name: 'Uva', emoji: '🍇', pay3: 3 },
  sandia: { id: 'sandia', name: 'Sandía', emoji: '🍉', pay3: 2 },
  campana: { id: 'campana', name: 'Campana', emoji: '🔔', pay3: 20 },
};

export const SYMBOL_IDS = Object.keys(PAYTABLE);

// Pesos base de los 5 símbolos chicos. La campana se calibra según el RTP.
const BASE_WEIGHTS = { cereza: 1000, limon: 1000, naranja: 1000, uva: 1000, sandia: 1000 };
const CALIBRATED_SYMBOL = 'campana';

// RTP teórico exacto para una tabla de pesos entera.
export function rtpForWeights(weights) {
  const total = SYMBOL_IDS.reduce((sum, id) => sum + weights[id], 0);
  if (!(total > 0)) throw new RangeError('Los pesos tienen que sumar más que 0');
  let rtp = 0;
  for (const id of SYMBOL_IDS) {
    const p = weights[id] / total;
    rtp += p ** 3 * PAYTABLE[id].pay3 + 3 * p ** 2 * (1 - p) * PAIR_PAY;
  }
  return rtp;
}

// Lee OWN_GAME_RTP. Acepta fracción (0.94) o porcentaje (94 o "94%").
// Si falta o está fuera de [0.93, 0.97], cae al default y avisa.
export function resolveRtp(raw = process.env.OWN_GAME_RTP) {
  if (raw == null || String(raw).trim() === '') return { rtp: DEFAULT_RTP, warning: null, source: 'default' };
  const text = String(raw).trim().replace(/%$/, '');
  let n = Number(text);
  if (Number.isFinite(n) && n > 1) n /= 100;
  if (!Number.isFinite(n) || n < RTP_MIN - 1e-9 || n > RTP_MAX + 1e-9) {
    return {
      rtp: DEFAULT_RTP,
      warning: `${GAME_RTP_ENV}=${JSON.stringify(raw)} fuera de rango [${RTP_MIN}, ${RTP_MAX}]; se usa ${DEFAULT_RTP}`,
      source: 'default',
    };
  }
  return { rtp: n, warning: null, source: 'env' };
}

// Calibra el peso entero de la campana para acercar el RTP al objetivo.
// Devuelve la configuración completa y determinística del juego.
export function createGame(targetRtp = DEFAULT_RTP) {
  if (typeof targetRtp !== 'number' || !Number.isFinite(targetRtp) || targetRtp < RTP_MIN - 1e-9 || targetRtp > RTP_MAX + 1e-9) {
    throw new RangeError(`RTP objetivo fuera de rango [${RTP_MIN}, ${RTP_MAX}]: ${targetRtp}`);
  }
  let best = null;
  // El RTP crece de forma monótona con el peso de la campana en este rango.
  for (let bell = 1; bell <= 100000; bell++) {
    const weights = { ...BASE_WEIGHTS, [CALIBRATED_SYMBOL]: bell };
    const rtp = rtpForWeights(weights);
    const diff = Math.abs(rtp - targetRtp);
    if (!best || diff < best.diff) best = { bell, rtp, diff };
    if (rtp > targetRtp && best.diff < 1e-6) break;
    if (rtp > targetRtp + 0.01) break;
  }
  const weights = { ...BASE_WEIGHTS, [CALIBRATED_SYMBOL]: best.bell };
  const totalWeight = SYMBOL_IDS.reduce((sum, id) => sum + weights[id], 0);
  const table = SYMBOL_IDS.map((id) => ({
    ...PAYTABLE[id],
    weight: weights[id],
    prob: weights[id] / totalWeight,
  }));
  return {
    id: GAME_ID,
    name: GAME_NAME,
    provider: GAME_PROVIDER,
    targetRtp,
    rtp: best.rtp, // RTP teórico exacto con los pesos enteros
    rtpError: best.rtp - targetRtp,
    weights,
    totalWeight,
    table,
    minBetCents: MIN_BET_CENTS,
    maxBetCents: MAX_BET_CENTS,
    maxWinMultiplier: MAX_WIN_MULTIPLIER,
    pairPay: PAIR_PAY,
  };
}

// Valida la apuesta: entero en centavos entre 10 y 5000 inclusive.
export function validateBet(betCents) {
  if (typeof betCents !== 'number' || !Number.isInteger(betCents)) {
    return { ok: false, message: 'La apuesta tiene que ser un número entero de centavos (sin decimales).' };
  }
  if (betCents < MIN_BET_CENTS || betCents > MAX_BET_CENTS) {
    return {
      ok: false,
      message: `La apuesta tiene que estar entre ${MIN_BET_CENTS} y ${MAX_BET_CENTS} centavos (USD 0,10 a USD 50,00).`,
    };
  }
  return { ok: true };
}

// Sortea un carrete con el RNG del servidor (crypto.randomInt por defecto).
// randInt(limit) tiene que devolver un entero en [0, limit). Se puede inyectar
// en tests/simulaciones; el cliente NUNCA elige el resultado.
export function drawSymbol(game, randInt = crypto.randomInt) {
  const roll = randInt(game.totalWeight);
  let acc = 0;
  for (const sym of game.table) {
    acc += sym.weight;
    if (roll < acc) return sym.id;
  }
  return game.table[game.table.length - 1].id;
}

// Un giro: tres carretes independientes.
export function spinResult(game, randInt = crypto.randomInt) {
  return [drawSymbol(game, randInt), drawSymbol(game, randInt), drawSymbol(game, randInt)];
}

// Pago de una combinación para una apuesta en centavos.
export function payoutFor(reels, betCents) {
  if (!Array.isArray(reels) || reels.length !== 3) throw new RangeError('reels tiene que tener 3 símbolos');
  if (!Number.isSafeInteger(betCents) || betCents < 0) throw new RangeError('betCents inválido');
  const [a, b, c] = reels;
  for (const s of reels) {
    if (!PAYTABLE[s]) throw new RangeError(`Símbolo desconocido: ${JSON.stringify(s)}`);
  }
  let multiplier = 0;
  let kind = 'none';
  if (a === b && b === c) {
    multiplier = PAYTABLE[a].pay3;
    kind = 'three';
  } else if (a === b || a === c || b === c) {
    multiplier = PAIR_PAY;
    kind = 'pair';
  }
  const rawWinCents = betCents * multiplier;
  const capCents = betCents * MAX_WIN_MULTIPLIER;
  const winCents = Math.min(rawWinCents, capCents);
  return { multiplier, kind, winCents, capCents, capped: rawWinCents > capCents };
}

// PRNG rápido y determinístico para simulaciones (mulberry32). No se usa en
// producción: el server sortea con crypto.randomInt.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Simula `spins` giros con la misma función de sorteo/pago que usa el server.
// Devuelve el RTP medido y datos de control.
export function simulateRtp(game, spins = 1_000_000, { betCents = 100, randInt = crypto.randomInt } = {}) {
  if (!Number.isSafeInteger(spins) || spins <= 0) throw new RangeError('spins inválido');
  let totalBetCents = 0;
  let totalWinCents = 0;
  let winningSpins = 0;
  let maxWinCents = 0;
  for (let i = 0; i < spins; i++) {
    const reels = spinResult(game, randInt);
    const { winCents } = payoutFor(reels, betCents);
    totalBetCents += betCents;
    totalWinCents += winCents;
    if (winCents > 0) winningSpins++;
    if (winCents > maxWinCents) maxWinCents = winCents;
  }
  return {
    spins,
    betCents,
    totalBetCents,
    totalWinCents,
    measuredRtp: totalWinCents / totalBetCents,
    theoreticalRtp: game.rtp,
    hitRate: winningSpins / spins,
    maxWinCents,
  };
}
