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
  'split',
  'street',
  'corner',
  'line',
  'call',
]);

export const SIMPLE_BET_TYPES = Object.freeze(['red', 'black', 'even', 'odd', 'low', 'high']);
const SIMPLE_BET_SET = new Set(SIMPLE_BET_TYPES);

export const NUMBER_BET_MULTIPLIER = Object.freeze({
  split: 18, // 17:1
  street: 12, // 11:1
  corner: 9, // 8:1
  line: 6, // 5:1
});

const NUMBER_BET_ALIASES = Object.freeze({
  sixline: 'line',
  six_line: 'line',
  'six-line': 'line',
});

function canonicalBetType(type) {
  return NUMBER_BET_ALIASES[type] || type;
}

export const NUMBER_BET_COMBOS = (() => {
  const out = { split: [], street: [], corner: [], line: [] };
  const seen = { split: new Set(), street: new Set(), corner: new Set(), line: new Set() };
  const add = (type, nums) => {
    const sorted = [...nums].sort((a, b) => a - b);
    const key = sorted.join(',');
    if (seen[type].has(key)) return;
    seen[type].add(key);
    out[type].push(Object.freeze(sorted));
  };
  // Caballos: dentro de cada columna (1-2, 2-3, 4-5, ...), horizontales
  // (1-4, 2-5, ..., 33-36) y los tres con el 0 (0-1, 0-2, 0-3).
  for (let c = 0; c < 12; c++) {
    const b = 3 * c + 1;
    add('split', [b, b + 1]);
    add('split', [b + 1, b + 2]);
  }
  for (let n = 1; n <= 33; n++) add('split', [n, n + 3]);
  add('split', [0, 1]);
  add('split', [0, 2]);
  add('split', [0, 3]);
  // Calles: las 12 columnas verticales + 0-1-2 y 0-2-3.
  for (let c = 0; c < 12; c++) {
    const b = 3 * c + 1;
    add('street', [b, b + 1, b + 2]);
  }
  add('street', [0, 1, 2]);
  add('street', [0, 2, 3]);
  // Esquinas: intersecciones de dos columnas contiguas y dos filas contiguas
  // + la esquina 0-1-2-3.
  for (let c = 1; c <= 11; c++) {
    const b = 3 * (c - 1) + 1;
    add('corner', [b, b + 1, b + 3, b + 4]);
    add('corner', [b + 1, b + 2, b + 4, b + 5]);
  }
  add('corner', [0, 1, 2, 3]);
  // Líneas: dos calles contiguas (1-6, 7-12, ..., 31-36).
  for (let k = 0; k < 6; k++) {
    add('line', [6 * k + 1, 6 * k + 2, 6 * k + 3, 6 * k + 4, 6 * k + 5, 6 * k + 6]);
  }
  return Object.freeze({
    split: Object.freeze(out.split),
    street: Object.freeze(out.street),
    corner: Object.freeze(out.corner),
    line: Object.freeze(out.line),
  });
})();

function normalizeNumberList(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  const seen = new Set();
  for (const n of raw) {
    if (!Number.isInteger(n) || n < 0 || n > 36 || seen.has(n)) return null;
    seen.add(n);
    out.push(n);
  }
  out.sort((a, b) => a - b);
  return out;
}

export function betNumberList(bet) {
  if (!bet || typeof bet !== 'object') return null;
  const raw = bet.numbers !== undefined ? bet.numbers : bet.value;
  return normalizeNumberList(raw);
}

export function isValidNumbersBet(type, numbers) {
  const kind = canonicalBetType(type);
  const combos = NUMBER_BET_COMBOS[kind];
  if (!combos) return false;
  const nums = normalizeNumberList(numbers);
  if (!nums) return false;
  const key = nums.join(',');
  return combos.some((c) => c.join(',') === key);
}

// Tipos que exigen `value` (número, docena o columna).
const VALUE_TYPES = new Set(['straight', 'dozen', 'column']);

// Orden clásico de la ruleta europea (horario), usado por la UI para la rueda.
export const WHEEL_ORDER = Object.freeze([
  0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9,
  22, 18, 29, 7, 28, 12, 35, 3, 26,
]);

export const CALL_BET_TYPES = Object.freeze(['voisins', 'tiers', 'orphelins', 'jeu_zero', 'neighbors', 'final']);

// Definiciones de las jugadas anunciadas (ruleta francesa). Cada componente
// tiene `chips` fichas sobre `numbers` y paga `multiplier` por ficha (total,
// incluye la apuesta): pleno 35:1 -> x36, caballo 17:1 -> x18, trío 11:1 -> x12,
// esquina 8:1 -> x9. La unidad es `amountCents`.
export const CALL_BET_DEFS = Object.freeze({
  voisins: Object.freeze({
    name: 'Vecinos del 0',
    chips: 9,
    components: Object.freeze([
      Object.freeze({ kind: 'trio', label: 'Trío 0-2-3', numbers: Object.freeze([0, 2, 3]), chips: 2, odds: '11:1', multiplier: 12 }),
      Object.freeze({ kind: 'corner', label: 'Esquina 25-26-28-29', numbers: Object.freeze([25, 26, 28, 29]), chips: 2, odds: '8:1', multiplier: 9 }),
      Object.freeze({ kind: 'split', label: 'Caballo 4-7', numbers: Object.freeze([4, 7]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 12-15', numbers: Object.freeze([12, 15]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 18-21', numbers: Object.freeze([18, 21]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 19-22', numbers: Object.freeze([19, 22]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 32-35', numbers: Object.freeze([32, 35]), chips: 1, odds: '17:1', multiplier: 18 }),
    ]),
  }),
  tiers: Object.freeze({
    name: 'Tercios',
    chips: 6,
    components: Object.freeze([
      Object.freeze({ kind: 'split', label: 'Caballo 5-8', numbers: Object.freeze([5, 8]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 10-11', numbers: Object.freeze([10, 11]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 13-16', numbers: Object.freeze([13, 16]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 23-24', numbers: Object.freeze([23, 24]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 27-30', numbers: Object.freeze([27, 30]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 33-36', numbers: Object.freeze([33, 36]), chips: 1, odds: '17:1', multiplier: 18 }),
    ]),
  }),
  orphelins: Object.freeze({
    name: 'Huérfanos',
    chips: 5,
    components: Object.freeze([
      Object.freeze({ kind: 'straight', label: 'Pleno 1', numbers: Object.freeze([1]), chips: 1, odds: '35:1', multiplier: 36 }),
      Object.freeze({ kind: 'split', label: 'Caballo 6-9', numbers: Object.freeze([6, 9]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 14-17', numbers: Object.freeze([14, 17]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 17-20', numbers: Object.freeze([17, 20]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 31-34', numbers: Object.freeze([31, 34]), chips: 1, odds: '17:1', multiplier: 18 }),
    ]),
  }),
  jeu_zero: Object.freeze({
    name: 'Juego del 0',
    chips: 4,
    components: Object.freeze([
      Object.freeze({ kind: 'split', label: 'Caballo 0-3', numbers: Object.freeze([0, 3]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 12-15', numbers: Object.freeze([12, 15]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'split', label: 'Caballo 32-35', numbers: Object.freeze([32, 35]), chips: 1, odds: '17:1', multiplier: 18 }),
      Object.freeze({ kind: 'straight', label: 'Pleno 26', numbers: Object.freeze([26]), chips: 1, odds: '35:1', multiplier: 36 }),
    ]),
  }),
  neighbors: Object.freeze({ name: 'Vecinos', chips: 5, components: Object.freeze([]), dynamic: 'center' }),
  final: Object.freeze({ name: 'Finales', chips: 0, components: Object.freeze([]), dynamic: 'digit' }),
});

export function isValidNumber(n) {
  return Number.isInteger(n) && n >= 0 && n <= 36;
}

export function isCallBetType(value) {
  return typeof value === 'string' && CALL_BET_TYPES.includes(value);
}

// Devuelve los componentes (fichas) de una jugada anunciada. Para neighbors y
// final se calculan según center/digit; para el resto sale de CALL_BET_DEFS.
export function callBetComponents(bet) {
  if (!bet || bet.type !== 'call') return [];
  const value = bet.value;
  if (value === 'neighbors') {
    if (!isValidNumber(bet.center)) return [];
    const idx = WHEEL_ORDER.indexOf(bet.center);
    const out = [];
    for (let k = -2; k <= 2; k++) {
      const n = WHEEL_ORDER[(idx + k + WHEEL_ORDER.length) % WHEEL_ORDER.length];
      out.push({ kind: 'straight', label: `Pleno ${n}`, numbers: [n], chips: 1, odds: '35:1', multiplier: 36 });
    }
    return out;
  }
  if (value === 'final') {
    if (!Number.isInteger(bet.digit) || bet.digit < 0 || bet.digit > 9) return [];
    const out = [];
    for (let n = 0; n <= 36; n++) {
      if (n % 10 === bet.digit) {
        out.push({ kind: 'straight', label: `Pleno ${n}`, numbers: [n], chips: 1, odds: '35:1', multiplier: 36 });
      }
    }
    return out;
  }
  const def = CALL_BET_DEFS[value];
  if (!def || !def.components) return [];
  return def.components.map((c) => ({ ...c, numbers: [...c.numbers] }));
}

export function callBetComponentCount(bet) {
  let chips = 0;
  for (const c of callBetComponents(bet)) chips += c.chips;
  return chips;
}

export function callBetCostCents(bet) {
  if (!bet || bet.type !== 'call') return 0;
  return callBetComponentCount(bet) * bet.amountCents;
}

export function callBetCoverage(bet) {
  const seen = new Set();
  for (const c of callBetComponents(bet)) for (const n of c.numbers) seen.add(n);
  return [...seen].sort((a, b) => a - b);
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
    const rawType = bet.type;
    if (typeof rawType !== 'string') {
      return { ok: false, message: `${label}: tipo de apuesta inválido (${JSON.stringify(rawType)}).` };
    }
    const type = canonicalBetType(rawType);
    if (!BET_TYPES.includes(type)) {
      return { ok: false, message: `${label}: tipo de apuesta inválido (${JSON.stringify(rawType)}).` };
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
    if (NUMBER_BET_COMBOS[type]) {
      const rawNumbers = bet.numbers !== undefined ? bet.numbers : bet.value;
      const nums = normalizeNumberList(rawNumbers);
      if (!nums || !isValidNumbersBet(type, nums)) {
        return { ok: false, message: `${label}: ${rawType} inválido (${JSON.stringify(rawNumbers)}); no es una combinación válida del paño.` };
      }
      totalBetCents += amountCents;
      normalized.push({ type, numbers: nums, amountCents });
      continue;
    }
    if (type === 'call') {
      if (!isCallBetType(bet.value)) {
        return { ok: false, message: `${label}: jugada anunciada inválida (${JSON.stringify(bet.value)}).` };
      }
      const call = { type: 'call', value: bet.value, amountCents };
      if (bet.value === 'neighbors') {
        if (!isValidNumber(bet.center)) {
          return { ok: false, message: `${label}: neighbors necesita center entero entre 0 y 36.` };
        }
        call.center = bet.center;
        if (bet.digit !== undefined && bet.digit !== null) {
          return { ok: false, message: `${label}: neighbors no lleva digit.` };
        }
      } else if (bet.value === 'final') {
        if (!Number.isInteger(bet.digit) || bet.digit < 0 || bet.digit > 9) {
          return { ok: false, message: `${label}: final necesita digit entero entre 0 y 9.` };
        }
        call.digit = bet.digit;
        if (bet.center !== undefined && bet.center !== null) {
          return { ok: false, message: `${label}: final no lleva center.` };
        }
      } else if ((bet.center !== undefined && bet.center !== null) || (bet.digit !== undefined && bet.digit !== null)) {
        return { ok: false, message: `${label}: la jugada ${bet.value} no lleva center ni digit.` };
      }
      totalBetCents += callBetCostCents(call);
      normalized.push(call);
      continue;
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
  if (bet && bet.type === 'call') {
    let mult = 0;
    for (const c of callBetComponents(bet)) {
      if (c.numbers.includes(n)) mult += c.chips * c.multiplier;
    }
    return mult;
  }
  const canonicalType = canonicalBetType(bet && bet.type);
  if (NUMBER_BET_MULTIPLIER[canonicalType]) {
    const nums = betNumberList(bet);
    return nums && nums.includes(n) ? NUMBER_BET_MULTIPLIER[canonicalType] : 0;
  }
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
// options.laPartage: en 0 devuelve 50% de las apuestas simples (red/black/even/odd/low/high).
export function evaluateBets(bets, number, options = {}) {
  if (!isValidNumber(number)) throw new RangeError(`Número de ruleta inválido: ${JSON.stringify(number)}`);
  const laPartage = options && options.laPartage === true;
  let totalWinCents = 0;
  let totalPartageRefundCents = 0;
  const payouts = bets.map((bet) => {
    if (bet && bet.type === 'call') {
      const components = callBetComponents(bet);
      let multiplier = 0;
      const detail = components.map((c) => {
        const hit = c.numbers.includes(number);
        const cMult = hit ? c.chips * c.multiplier : 0;
        if (hit) multiplier += cMult;
        return {
          kind: c.kind,
          label: c.label,
          numbers: [...c.numbers],
          chips: c.chips,
          odds: c.odds,
          multiplier: c.multiplier,
          winCents: bet.amountCents * cMult,
        };
      });
      const winCents = bet.amountCents * multiplier;
      totalWinCents += winCents;
      return {
        type: 'call',
        value: bet.value,
        ...(bet.center !== undefined ? { center: bet.center } : {}),
        ...(bet.digit !== undefined ? { digit: bet.digit } : {}),
        amountCents: bet.amountCents,
        costCents: callBetCostCents(bet),
        multiplier,
        winCents,
        partageRefundCents: 0,
        components: detail,
      };
    }
    const type = canonicalBetType(bet.type);
    if (NUMBER_BET_MULTIPLIER[type]) {
      const nums = betNumberList(bet) || [];
      const hit = nums.includes(number);
      const multiplier = hit ? NUMBER_BET_MULTIPLIER[type] : 0;
      const winCents = bet.amountCents * multiplier;
      totalWinCents += winCents;
      return {
        type,
        numbers: nums,
        amountCents: bet.amountCents,
        multiplier,
        winCents,
        partageRefundCents: 0,
      };
    }
    const multiplier = betMultiplier(bet, number);
    const winCents = bet.amountCents * multiplier;
    let partageRefundCents = 0;
    if (laPartage && number === 0 && SIMPLE_BET_SET.has(type)) {
      partageRefundCents = Math.floor(bet.amountCents / 2);
    }
    totalWinCents += winCents + partageRefundCents;
    totalPartageRefundCents += partageRefundCents;
    return {
      type,
      ...(bet.value !== undefined ? { value: bet.value } : {}),
      amountCents: bet.amountCents,
      multiplier,
      winCents,
      partageRefundCents,
    };
  });
  return {
    number,
    color: colorOf(number),
    payouts,
    totalWinCents,
    partageRefundCents: totalPartageRefundCents,
    laPartage,
  };
}

export function drawNumber(randInt = crypto.randomInt) {
  return randInt(37);
}

// Simula `spins` giros apostando 1 unidad a una apuesta fija (type, value).
export function simulateRouletteRtp({ type, value, numbers, center, digit, spins = 100_000, randInt, laPartage = false } = {}) {
  if (!BET_TYPES.includes(type)) throw new RangeError(`Tipo de apuesta inválido: ${JSON.stringify(type)}`);
  if (!Number.isSafeInteger(spins) || spins <= 0) throw new RangeError('spins inválido');
  const draw = randInt || (() => crypto.randomInt(37));
  const bet = {
    type,
    ...(value !== undefined ? { value } : {}),
    ...(numbers !== undefined ? { numbers } : {}),
    ...(center !== undefined ? { center } : {}),
    ...(digit !== undefined ? { digit } : {}),
  };
  if (type === 'call' && callBetComponents(bet).length === 0) {
    throw new RangeError(`Jugada anunciada inválida: ${JSON.stringify(value)}`);
  }
  if (NUMBER_BET_MULTIPLIER[canonicalBetType(type)] && !isValidNumbersBet(type, numbers !== undefined ? numbers : value)) {
    throw new RangeError(`Apuesta de números inválida: ${JSON.stringify(numbers !== undefined ? numbers : value)}`);
  }
  const perSpinCost = type === 'call' ? callBetComponentCount(bet) : 1;
  const simpleWithPartage = laPartage && SIMPLE_BET_SET.has(type);
  let wins = 0;
  let totalWin = 0;
  for (let i = 0; i < spins; i++) {
    const n = draw(37);
    const m = betMultiplier(bet, n);
    let spinWin = m;
    if (simpleWithPartage && n === 0) spinWin += 0.5;
    if (spinWin > 0) wins++;
    totalWin += spinWin;
  }
  const totalStaked = spins * perSpinCost;
  return {
    spins,
    type,
    ...(value !== undefined ? { value } : {}),
    ...(numbers !== undefined ? { numbers } : {}),
    ...(center !== undefined ? { center } : {}),
    ...(digit !== undefined ? { digit } : {}),
    ...(laPartage ? { laPartage: true } : {}),
    wins,
    totalStaked,
    totalWin,
    hitRate: wins / spins,
    measuredRtp: totalWin / totalStaked,
    theoreticalRtp: simpleWithPartage ? 36.5 / 37 : RTP,
  };
}
