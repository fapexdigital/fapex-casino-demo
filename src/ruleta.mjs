// Juego propio "Ruleta europea": 37 números (0 a 36), un solo cero.
//
// Este módulo es PURO (no toca DB ni red): números y colores, validación de
// apuestas, multiplicadores de pago, evaluación de un giro y simulación de RTP.
//
// Payouts estándar (incluyen la apuesta devuelta → multiplicador total):
//   pleno (straight)      35:1  → ×36   (1 número)
//   rojo / negro          1:1   → ×2    (18 números)
//   par / impar           1:1   → ×2    (18 números)
//   falta / pasa          1:1   → ×2    (18 números)
//   docena                2:1   → ×3    (12 números)
//   columna               2:1   → ×3    (12 números)
// RTP = 36/37 = 97,297 % en todas las apuestas.
//
// El cliente arma la lista de fichas; el server valida todo y sortea el número
// con crypto.randomInt(37).

import crypto from 'node:crypto';

export const GAME_ID = 'ruleta';
export const GAME_NAME = 'Ruleta europea';
export const GAME_PROVIDER = 'Demo Studio (propio)';
export const RTP = 36 / 37;

export const MIN_CHIP_CENTS = 10; // USD 0,10 por ficha
export const MAX_CHIP_CENTS = 5000; // USD 50,00 por ficha
export const MAX_BETS = 20; // fichas por giro
export const MAX_TOTAL_CENTS = 100_000; // tope total del giro (20 × 5.000)

export const RED_NUMBERS = Object.freeze([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const RED_SET = new Set(RED_NUMBERS);

export const BET_TYPES = Object.freeze([
  'straight',
  'red',
  'black',
  'even',
  'odd',
  'low',
  'high',
  'dozen',
  'column',
]);

// Tipos que exigen `value` (número, docena o columna).
const VALUE_TYPES = new Set(['straight', 'dozen', 'column']);

// Orden clásico de la ruleta europea (horario), usado por la UI para la rueda.
export const WHEEL_ORDER = Object.freeze([
  0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9,
  22, 18, 29, 7, 28, 12, 35, 3, 26,
]);

export function isValidNumber(n) {
  return Number.isInteger(n) && n >= 0 && n <= 36;
}

export function colorOf(n) {
  if (!isValidNumber(n)) throw new RangeError(`Número de ruleta inválido: ${JSON.stringify(n)}`);
  if (n === 0) return 'green';
  return RED_SET.has(n) ? 'red' : 'black';
}

export const redNumbers = () => [...RED_NUMBERS];
export const blackNumbers = () => {
  const out = [];
  for (let n = 1; n <= 36; n++) if (!RED_SET.has(n)) out.push(n);
  return out;
};

// Valida la lista de fichas que manda el cliente.
// Cada ficha: { type, value?, amountCents }, amountCents entero 10..5000.
// Hasta 20 fichas y total ≤ 100.000 centavos.
export function validateBets(bets) {
  if (!Array.isArray(bets) || bets.length === 0) {
    return { ok: false, message: 'Mandá al menos una ficha en bets[].' };
  }
  if (bets.length > MAX_BETS) {
    return { ok: false, message: `Máximo ${MAX_BETS} fichas por giro (llegaron ${bets.length}).` };
  }
  const normalized = [];
  let totalBetCents = 0;
  for (let i = 0; i < bets.length; i++) {
    const bet = bets[i];
    const label = `Ficha ${i + 1}`;
    if (!bet || typeof bet !== 'object' || Array.isArray(bet)) {
      return { ok: false, message: `${label}: tiene que ser un objeto { type, value?, amountCents }.` };
    }
    const type = bet.type;
    if (typeof type !== 'string' || !BET_TYPES.includes(type)) {
      return { ok: false, message: `${label}: tipo de apuesta inválido (${JSON.stringify(type)}).` };
    }
    const amountCents = bet.amountCents;
    if (typeof amountCents !== 'number' || !Number.isInteger(amountCents)) {
      return { ok: false, message: `${label}: amountCents tiene que ser un entero de centavos.` };
    }
    if (amountCents < MIN_CHIP_CENTS || amountCents > MAX_CHIP_CENTS) {
      return {
        ok: false,
        message: `${label}: el monto tiene que estar entre ${MIN_CHIP_CENTS} y ${MAX_CHIP_CENTS} centavos.`,
      };
    }
    const out = { type, amountCents };
    if (VALUE_TYPES.has(type)) {
      const value = bet.value;
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return { ok: false, message: `${label}: la apuesta ${type} necesita un value entero.` };
      }
      if (type === 'straight' && (value < 0 || value > 36)) {
        return { ok: false, message: `${label}: pleno inválido (${value}); tiene que ser un número entre 0 y 36.` };
      }
      if ((type === 'dozen' || type === 'column') && (value < 1 || value > 3)) {
        return { ok: false, message: `${label}: ${type} inválida (${value}); tiene que ser 1, 2 o 3.` };
      }
      out.value = value;
    } else if (bet.value !== undefined && bet.value !== null) {
      return { ok: false, message: `${label}: la apuesta ${type} no lleva value.` };
    }
    totalBetCents += amountCents;
    normalized.push(out);
  }
  if (totalBetCents > MAX_TOTAL_CENTS) {
    return { ok: false, message: `El total apostado supera el máximo permitido (${MAX_TOTAL_CENTS} centavos).` };
  }
  return { ok: true, bets: normalized, totalBetCents };
}

// Multiplicador total (incluye la apuesta) que paga una ficha si sale `n`.
// 0 = pierde. Pleno ×36, docena/columna ×3, chances simples ×2.
export function betMultiplier(bet, n) {
  if (!isValidNumber(n)) throw new RangeError(`Número de ruleta inválido: ${JSON.stringify(n)}`);
  switch (bet.type) {
    case 'straight':
      return bet.value === n ? 36 : 0;
    case 'red':
      return colorOf(n) === 'red' ? 2 : 0;
    case 'black':
      return colorOf(n) === 'black' ? 2 : 0;
    case 'even':
      return n !== 0 && n % 2 === 0 ? 2 : 0;
    case 'odd':
      return n !== 0 && n % 2 === 1 ? 2 : 0;
    case 'low':
      return n >= 1 && n <= 18 ? 2 : 0;
    case 'high':
      return n >= 19 && n <= 36 ? 2 : 0;
    case 'dozen':
      return n >= 1 && Math.ceil(n / 12) === bet.value ? 3 : 0;
    case 'column':
      return n >= 1 && ((n - 1) % 3) + 1 === bet.value ? 3 : 0;
    default:
      return 0;
  }
}

// Evalúa todas las fichas contra el número sorteado.
export function evaluateBets(bets, number) {
  if (!isValidNumber(number)) throw new RangeError(`Número de ruleta inválido: ${JSON.stringify(number)}`);
  let totalWinCents = 0;
  const payouts = bets.map((bet) => {
    const multiplier = betMultiplier(bet, number);
    const winCents = bet.amountCents * multiplier;
    totalWinCents += winCents;
    return {
      type: bet.type,
      ...(bet.value !== undefined ? { value: bet.value } : {}),
      amountCents: bet.amountCents,
      multiplier,
      winCents,
    };
  });
  return { number, color: colorOf(number), payouts, totalWinCents };
}

export function drawNumber(randInt = crypto.randomInt) {
  return randInt(37);
}

// Simula `spins` giros apostando 1 unidad a una apuesta fija (type, value).
export function simulateRouletteRtp({ type, value, spins = 100_000, randInt } = {}) {
  if (!BET_TYPES.includes(type)) throw new RangeError(`Tipo de apuesta inválido: ${JSON.stringify(type)}`);
  if (!Number.isSafeInteger(spins) || spins <= 0) throw new RangeError('spins inválido');
  const draw = randInt || (() => crypto.randomInt(37));
  const bet = { type, ...(value !== undefined ? { value } : {}) };
  let wins = 0;
  let totalWin = 0;
  for (let i = 0; i < spins; i++) {
    const n = draw(37);
    const m = betMultiplier(bet, n);
    if (m > 0) wins++;
    totalWin += m;
  }
  return {
    spins,
    type,
    ...(value !== undefined ? { value } : {}),
    wins,
    totalStaked: spins,
    totalWin,
    hitRate: wins / spins,
    measuredRtp: totalWin / spins,
    theoreticalRtp: RTP,
  };
}
