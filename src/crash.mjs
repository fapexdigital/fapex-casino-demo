// Juego propio "Crash": el multiplicador crece con el tiempo y explota en un
// punto decidido por el servidor ANTES de arrancar la ronda.
//
// Este módulo es PURO (no toca DB ni red): punto de crash, curva del
// multiplicador, validación de apuesta, pago y simulación de RTP.
//
// Reglas:
//   - Punto de crash con house edge 1%: U ∈ (0,1] → crash = max(1.00, (1 − 0.01) / U),
//     redondeado a 2 decimales. El RNG de producción es crypto (secureUnitRandom).
//   - Curva: mult(t) = exp(k · t) con k = 0,15 /s → a los ~20 s es ≈ 20,09×.
//     El multiplicador que se paga se trunca a 2 decimales (nunca sobrepaga).
//   - Si el jugador cobra a un objetivo fijo c (≥ 1), gana c× si el crash fue
//     ≥ c. P(crash ≥ c) ≈ (1 − 0.01) / (c − 0.005) → RTP teórico ≈ 99%.
//   - Rango de apuesta: entero en centavos entre 10 y 5000.
//
// El cliente NUNCA manda el multiplicador: el server lo calcula con su reloj.

import crypto from 'node:crypto';

export const GAME_ID = 'crash';
export const GAME_NAME = 'Crash';
export const GAME_PROVIDER = 'Demo Studio (propio)';

export const MIN_BET_CENTS = 10; // USD 0,10
export const MAX_BET_CENTS = 5000; // USD 50,00
export const HOUSE_EDGE = 0.01; // 1 %
export const GROWTH_K = 0.15; // por segundo
export const MIN_CRASH_POINT = 1;

// Punto de crash a partir de un U uniforme en (0,1]. Función pura y determinística.
export function crashPoint(rnd) {
  const u = Number(rnd);
  if (!Number.isFinite(u) || u <= 0 || u > 1) {
    throw new RangeError(`rnd tiene que estar en (0, 1] (llegó ${JSON.stringify(rnd)})`);
  }
  const raw = (1 - HOUSE_EDGE) / u;
  return Math.round(Math.max(MIN_CRASH_POINT, raw) * 100) / 100;
}

// U ∈ (0,1] con RNG criptográfico: 48 bits + 1 sobre 2^48.
export function secureUnitRandom() {
  return (crypto.randomBytes(6).readUIntBE(0, 6) + 1) / 2 ** 48;
}

export function drawCrashPoint() {
  return crashPoint(secureUnitRandom());
}

// --- Provably fair (rondas multijugador) ---------------------------------
// seed = 32 bytes aleatorios en hex (64 caracteres).
// seed_hash = sha256(seed) en hex; se publica ANTES de arrancar la ronda.
// crash = max(1.00, 0.99 / U) con U derivado de sha256(seed) (primeros 48
// bits + 1 sobre 2^48). Al crashear se revela seed y cualquiera puede
// verificar que sha256(seed) == seed_hash y que el crash sale de la seed.
export function generateSeed() {
  return crypto.randomBytes(32).toString('hex');
}

export function seedHash(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest('hex');
}

export function verifySeedHash(seed, hash) {
  const a = Buffer.from(seedHash(seed), 'hex');
  let b;
  try {
    b = Buffer.from(String(hash), 'hex');
  } catch {
    return false;
  }
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function crashPointFromSeed(seed) {
  const s = String(seed ?? '');
  if (!/^[0-9a-f]{64}$/i.test(s)) throw new RangeError('seed inválida: se esperan 32 bytes en hex (64 caracteres)');
  const digest = crypto.createHash('sha256').update(s).digest();
  const u = (digest.readUIntBE(0, 6) + 1) / 2 ** 48;
  return crashPoint(u);
}

// Curva del multiplicador: exp(k · t), con t en milisegundos.
export function rawMultiplierAt(elapsedMs) {
  const t = Math.max(0, Number(elapsedMs) || 0) / 1000;
  return Math.exp(GROWTH_K * t);
}

// Multiplicador pagable: truncado a 2 decimales, mínimo 1.00.
export function multiplierAt(elapsedMs) {
  const raw = rawMultiplierAt(elapsedMs);
  return Math.max(1, Math.floor(raw * 100 + 1e-9) / 100);
}

// Momento (ms desde el inicio) en que la curva alcanza el punto de crash.
export function crashTimeMs(crashPt) {
  const cp = Number(crashPt);
  if (!Number.isFinite(cp) || cp <= 1) return 0;
  return (Math.log(cp) / GROWTH_K) * 1000;
}

// Resuelve una ronda con el reloj del servidor: ¿ya explotó? ¿qué multiplicador
// se paga si el jugador cobra en este instante?
export function evaluateRound({ crashPoint: cp, elapsedMs }) {
  const point = Number(cp);
  if (!Number.isFinite(point) || point < MIN_CRASH_POINT) {
    throw new RangeError(`crashPoint inválido: ${JSON.stringify(cp)}`);
  }
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  const raw = rawMultiplierAt(elapsed);
  const busted = point <= 1 || elapsed > crashTimeMs(point) || raw > point + 1e-9;
  return {
    elapsedMs: elapsed,
    rawMultiplier: raw,
    busted,
    crashPoint: point,
    multiplier: busted ? point : Math.min(multiplierAt(elapsed), point),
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

// Premio de un cobro: round(apuesta × multiplicador), en centavos enteros.
export function payoutForCashout(betCents, multiplier) {
  if (!Number.isSafeInteger(betCents) || betCents <= 0) throw new RangeError('betCents inválido');
  const m = Number(multiplier);
  if (!Number.isFinite(m) || m < 1) throw new RangeError('multiplier inválido');
  return Math.round(betCents * m);
}

// RTP teórico cobrando siempre a `target` (con el redondeo a 2 decimales del
// punto de crash): P(crash ≥ target) = min(1, (1 − edge) / (target − 0,005)).
export function theoreticalCrashRtp(target = 2) {
  const t = Number(target);
  if (!Number.isFinite(t) || t < 1) throw new RangeError('target inválido');
  if (t === 1) return 1;
  const prob = Math.min(1, (1 - HOUSE_EDGE) / (t - 0.005));
  return t * prob;
}

// Simula `spins` rondas cobrando siempre a `target`. rnd() tiene que devolver
// U ∈ (0,1] (en tests se inyecta mulberry32; en producción secureUnitRandom).
export function simulateCrashRtp(rnd, { spins = 200_000, target = 2, betCents = 100 } = {}) {
  if (typeof rnd !== 'function') throw new TypeError('rnd tiene que ser una función');
  if (!Number.isSafeInteger(spins) || spins <= 0) throw new RangeError('spins inválido');
  if (!Number.isFinite(target) || target < 1) throw new RangeError('target inválido');
  let wins = 0;
  let totalBetCents = 0;
  let totalWinCents = 0;
  let maxCrashPoint = 0;
  let instantBusts = 0;
  for (let i = 0; i < spins; i++) {
    const cp = crashPoint(rnd());
    totalBetCents += betCents;
    if (cp >= target) {
      wins++;
      totalWinCents += Math.round(betCents * target);
    }
    if (cp > maxCrashPoint) maxCrashPoint = cp;
    if (cp <= MIN_CRASH_POINT) instantBusts++;
  }
  return {
    spins,
    target,
    betCents,
    wins,
    totalBetCents,
    totalWinCents,
    hitRate: wins / spins,
    measuredRtp: totalWinCents / totalBetCents,
    theoreticalRtp: theoreticalCrashRtp(target),
    maxCrashPoint,
    instantBusts,
  };
}
