// Aurora Reina — slot original 6×5 (30 celdas) con cascada (tumble), pago por
// cantidad, orbes multiplicadores, scatter (Guardiana) y giros gratis.
//
// Este módulo es PURO (no toca DB ni red): configuración, sorteo, evaluación,
// cascada, giros gratis, compra de bonus y simulación de RTP. El server lo usa
// para resolver cada giro; la plata se mueve por el wallet API firmado.
//
// Reglas (resumen):
//   - Grilla 6 columnas × 5 filas. 8 gemas (bajas: cuarzo, zafiro, topacio,
//     turquesa; medias: corazón de rubí, estrella de plata, luna de amatista;
//     alta: sol del alba) + scatter (guardiana) + orbe multiplicador.
//   - Pago por cantidad, sin líneas: 8-9, 10-11 y 12+ símbolos iguales en
//     cualquier lugar de la grilla pagan según la tabla (en milésimas de la
//     apuesta: 1000 = ×1 la apuesta).
//   - Cascada: tras pagar, TODAS las celdas de las gemas ganadoras se eliminan,
//     lo de arriba cae y se rellena desde arriba con símbolos nuevos. Se repite
//     hasta que no haya premios. Sin límite de cascadas.
//   - Orbes: cada orbe que aparece (en la grilla inicial o en cualquier
//     reposición de la cascada) SUMA su valor al multiplicador de la tirada.
//     La tirada paga (total de la cascada + scatter) × multiplicador; si no
//     aparecieron orbes el multiplicador es ×1. Los orbes NO se eliminan por
//     ganar: caen con la gravedad como cualquier símbolo no ganador y quedan
//     en la grilla hasta el final de la tirada.
//   - Scatter: se cuentan las guardianas presentes en la grilla en cada paso
//     de la cascada (son sticky: no se eliminan, caen con la gravedad). Con el
//     máximo de la tirada (≥4) se paga la tabla de scatter (4+, 5+, 6+) una vez
//     por tirada y se activan 12 giros gratis. En giros gratis, 4+ guardianas
//     en una tirada suman +5 giros (una vez por tirada).
//   - Giros gratis: no se paga apuesta; el multiplicador acumulado NO se
//     reinicia entre giros (arranca en 0 → ×1 efectivo y suma los orbes de
//     cada giro; el multiplicador del giro es max(1, acumulado)). Al terminar
//     se vuelve al juego base.
//   - Comprar bonus: cuesta 100× la apuesta y entra directo a los 12 giros
//     gratis (mismo estado que el bonus natural, multiplicador en 0).
//   - Apuesta "doble oportunidad" (ante): apuesta ×1,25 (redondeada hacia
//     arriba al centavo) y peso del scatter ×2.
//   - Tope de premio: 15.000× la apuesta por tirada (base) y por bonus
//     completo (giros gratis). El tope se aplica al pago acreditado.
//   - RTP objetivo 96,5% configurable con AURORA_RTP. La tabla de pagos y el
//     peso del scatter están calibrados por Monte Carlo (ver
//     tools/simulate-aurora.mjs) para que el juego base dé ~96,5% y comprar
//     el bonus (100×) también ~96,5%.

import crypto from 'node:crypto';

export const GAME_ID = 'aurora-reina';
export const GAME_NAME = 'Aurora Reina';
export const GAME_PROVIDER = 'Demo Studio (propio)';
export const GAME_RTP_ENV = 'AURORA_RTP';

export const COLS = 6;
export const ROWS = 5;
export const CELLS = COLS * ROWS; // 30

export const MIN_BET_CENTS = 10; // USD 0,10
export const MAX_BET_CENTS = 5000; // USD 50,00
export const MAX_WIN_MULTIPLIER = 15000; // tope por tirada / bonus
export const BUY_BONUS_MULT = 100; // comprar bonus = 100× la apuesta
export const FREE_SPINS_AWARD = 12;
export const RETRIGGER_SPINS = 5;
export const SCATTER_TRIGGER = 4;
export const PAY_COUNT = 8;

export const ANTE_NUM = 5; // apuesta × 5/4 = ×1,25
export const ANTE_DEN = 4;
export const ANTE_SCATTER_MULT = 2; // peso del scatter ×2

export const DEFAULT_RTP = 0.965;
export const RTP_MIN = 0.9;
export const RTP_MAX = 0.99;

export const SCATTER_ID = 'guardiana';
export const ORB_PREFIX = 'orbe:';

export const GEM_IDS = [
  'cuarzo',
  'zafiro',
  'topacio',
  'turquesa',
  'corazon_rubi',
  'estrella_plata',
  'luna_amatista',
  'sol_alba',
];

export const SYMBOL_META = {
  cuarzo: { name: 'Cuarzo', tier: 'baja' },
  zafiro: { name: 'Zafiro', tier: 'baja' },
  topacio: { name: 'Topacio', tier: 'baja' },
  turquesa: { name: 'Turquesa', tier: 'baja' },
  corazon_rubi: { name: 'Corazón de rubí', tier: 'media' },
  estrella_plata: { name: 'Estrella de plata', tier: 'media' },
  luna_amatista: { name: 'Luna de amatista', tier: 'media' },
  sol_alba: { name: 'Sol del alba', tier: 'alta' },
  [SCATTER_ID]: { name: 'Guardiana del Amanecer', tier: 'scatter' },
};

// Pesos de sorteo por celda (los comunes a todos los objetivos de RTP).
export const SYMBOL_WEIGHTS = {
  cuarzo: 200,
  zafiro: 185,
  topacio: 170,
  turquesa: 155,
  corazon_rubi: 105,
  estrella_plata: 88,
  luna_amatista: 72,
  sol_alba: 55,
};

// Orbes multiplicadores: valores y pesos decrecientes.
export const ORB_TABLE = [
  { value: 2, weight: 450 },
  { value: 3, weight: 250 },
  { value: 5, weight: 140 },
  { value: 8, weight: 80 },
  { value: 10, weight: 45 },
  { value: 25, weight: 20 },
  { value: 50, weight: 10 },
  { value: 100, weight: 4 },
  { value: 250, weight: 2 },
  { value: 500, weight: 1 },
  { value: 1000, weight: 1 },
];
export const ORB_WEIGHT = 30;
export const ORB_WEIGHT_TOTAL = ORB_TABLE.reduce((a, o) => a + o.weight, 0);

// Modelo calibrado por Monte Carlo (ver tools/simulate-aurora.mjs).
//   - scatterWeight: peso de la guardiana por celda (calibra la frecuencia de
//     bonus para que base y compra de bonus compartan el mismo RTP).
  //   - freeOrbBoost: en giros gratis los orbes pesan ×6 ("el poder del
//     amanecer"): hace que el multiplicador acumulado crezca más rápido.
//   - pays: milésimas de apuesta (1000 = ×1 la apuesta) para 8, 10 y 12+.
//   - scatterPays: milésimas de apuesta para 4, 5 y 6+ guardianas.
export const DEFAULT_MODEL = {
  // Calibrado por Monte Carlo (ver tools/simulate-aurora.mjs):
  //   RTP base ~96,5% (base 60,2% + bonus natural 36,3%; bonus 1 cada ~266
  //   tiradas) y RTP comprando el bonus (100×) ~96,5%.
  //   Pago por cantidad en milésimas de la apuesta (1000 = ×1 apuesta).
  scatterWeight: 17.989,
  freeOrbBoost: 6,
  orbWeight: 18,
  pays: {
    cuarzo: { 8: 62, 10: 154, 12: 386 },
    zafiro: { 8: 77, 10: 193, 12: 463 },
    topacio: { 8: 93, 10: 232, 12: 618 },
    turquesa: { 8: 124, 10: 309, 12: 772 },
    corazon_rubi: { 8: 185, 10: 618, 12: 1544 },
    estrella_plata: { 8: 309, 10: 927, 12: 2316 },
    luna_amatista: { 8: 463, 10: 1544, 12: 3861 },
    sol_alba: { 8: 927, 10: 3861, 12: 9266 },
  },
  scatterPays: { 4: 309, 5: 772, 6: 2316 },
};

export const GEM_INDEX = new Map(GEM_IDS.map((id, i) => [id, i]));

/* ------------------------------------------------------------------ */
/* Helpers de tokens                                                  */
/* ------------------------------------------------------------------ */

export function isOrbToken(token) {
  return typeof token === 'string' && token.startsWith(ORB_PREFIX);
}
export function orbValueOf(token) {
  return isOrbToken(token) ? Number(token.slice(ORB_PREFIX.length)) : 0;
}
export function orbToken(value) {
  return `${ORB_PREFIX}${value}`;
}
export function isGemToken(token) {
  return GEM_INDEX.has(token);
}
export function tokenLabel(token) {
  if (isOrbToken(token)) return `Orbe ×${orbValueOf(token)}`;
  return SYMBOL_META[token]?.name || String(token);
}

/* ------------------------------------------------------------------ */
/* RTP configurable                                                   */
/* ------------------------------------------------------------------ */

export function resolveRtp(raw = process.env.AURORA_RTP) {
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

/* ------------------------------------------------------------------ */
/* Configuración del juego                                            */
/* ------------------------------------------------------------------ */

function buildDrawTable(game, { ante = false, free = false } = {}) {
  const entries = [];
  for (const s of game.symbols) {
    entries.push({ token: s.id, kind: 'gem', weight: s.weight, value: 0, index: s.index });
  }
  entries.push({
    token: SCATTER_ID,
    kind: 'scatter',
    weight: game.scatterWeight * (ante ? ANTE_SCATTER_MULT : 1),
    value: 0,
    index: -1,
  });
  const orbBoost = free ? game.freeOrbBoost : 1;
  // Los pesos de ORB_TABLE están en una escala propia: se normalizan para que
  // la categoría "orbe" pese ORB_WEIGHT (× boost en giros gratis).
  for (const o of game.orbTable) {
    entries.push({
      token: orbToken(o.value),
      kind: 'orb',
      weight: (o.weight / ORB_WEIGHT_TOTAL) * game.orbCategoryWeight * orbBoost,
      value: o.value,
      index: -2,
    });
  }
  const cum = [];
  let total = 0;
  for (const e of entries) {
    total += e.weight;
    cum.push(total);
  }
  return { entries, cum, total };
}

// Construye la configuración completa. `createGame(targetRtp)` usa el modelo
// calibrado; para otros objetivos escala la tabla de pagos en forma
// proporcional (misma frecuencia de bonus y de orbes).
export function buildGame({
  targetRtp = DEFAULT_RTP,
  scatterWeight = DEFAULT_MODEL.scatterWeight,
  freeOrbBoost = DEFAULT_MODEL.freeOrbBoost,
  pays = DEFAULT_MODEL.pays,
  scatterPays = DEFAULT_MODEL.scatterPays,
  orbWeight = DEFAULT_MODEL.orbWeight,
  rtpOverride = null,
} = {}) {
  if (typeof targetRtp !== 'number' || !Number.isFinite(targetRtp) || targetRtp < RTP_MIN - 1e-9 || targetRtp > RTP_MAX + 1e-9) {
    throw new RangeError(`RTP objetivo fuera de rango [${RTP_MIN}, ${RTP_MAX}]: ${targetRtp}`);
  }
  const symbols = GEM_IDS.map((id, index) => ({
    id,
    index,
    name: SYMBOL_META[id].name,
    tier: SYMBOL_META[id].tier,
    weight: SYMBOL_WEIGHTS[id],
    pays: { 8: pays[id][8], 10: pays[id][10], 12: pays[id][12] },
  }));
  const gemWeight = symbols.reduce((a, s) => a + s.weight, 0);
  const totalWeight = gemWeight + scatterWeight;
  for (const s of symbols) s.prob = s.weight / totalWeight;
  const scatterProb = scatterWeight / totalWeight;
  const orbTable = ORB_TABLE.map((o) => ({ value: o.value, weight: o.weight, prob: o.weight / ORB_WEIGHT_TOTAL }));
  const orbProb = orbWeight / (totalWeight + orbWeight);
  const game = {
    id: GAME_ID,
    name: GAME_NAME,
    provider: GAME_PROVIDER,
    targetRtp,
    rtp: rtpOverride ?? targetRtp, // RTP calibrado esperado (base y compra de bonus)
    rtpIsCalibrated: rtpOverride != null,
    cols: COLS,
    rows: ROWS,
    cells: CELLS,
    symbols,
    scatter: {
      id: SCATTER_ID,
      name: SYMBOL_META[SCATTER_ID].name,
      weight: scatterWeight,
      prob: scatterProb,
      pays: { 4: scatterPays[4], 5: scatterPays[5], 6: scatterPays[6] },
    },
    orbTable,
    orbCategoryWeight: orbWeight,
    orbProb,
    scatterWeight,
    gemWeight,
    totalWeight,
    freeOrbBoost,
    freeSpinsAward: FREE_SPINS_AWARD,
    retriggerSpins: RETRIGGER_SPINS,
    scatterTrigger: SCATTER_TRIGGER,
    payCount: PAY_COUNT,
    maxWinMultiplier: MAX_WIN_MULTIPLIER,
    buyBonusMult: BUY_BONUS_MULT,
    anteNum: ANTE_NUM,
    anteDen: ANTE_DEN,
    anteScatterMult: ANTE_SCATTER_MULT,
    minBetCents: MIN_BET_CENTS,
    maxBetCents: MAX_BET_CENTS,
  };
  // Tablas de sorteo precomputadas para cada modo.
  game.tables = {
    base: buildDrawTable(game, { ante: false, free: false }),
    ante: buildDrawTable(game, { ante: true, free: false }),
    free: buildDrawTable(game, { ante: false, free: true }),
    freeAnte: buildDrawTable(game, { ante: true, free: true }),
  };
  return game;
}

export function createGame(targetRtp = DEFAULT_RTP) {
  if (typeof targetRtp !== 'number' || !Number.isFinite(targetRtp) || targetRtp < RTP_MIN - 1e-9 || targetRtp > RTP_MAX + 1e-9) {
    throw new RangeError(`RTP objetivo fuera de rango [${RTP_MIN}, ${RTP_MAX}]: ${targetRtp}`);
  }
  if (Math.abs(targetRtp - DEFAULT_RTP) < 1e-12) {
    // Modelo calibrado: el RTP esperado es el objetivo (validado por Monte Carlo).
    return buildGame({ targetRtp, rtpOverride: null });
  }
  // Otro objetivo: se escala la tabla de pagos en forma proporcional.
  const k = targetRtp / DEFAULT_RTP;
  const scale = (v) => Math.max(1, Math.round(v * k));
  const pays = {};
  for (const id of GEM_IDS) {
    pays[id] = { 8: scale(DEFAULT_MODEL.pays[id][8]), 10: scale(DEFAULT_MODEL.pays[id][10]), 12: scale(DEFAULT_MODEL.pays[id][12]) };
  }
  const scatterPays = {
    4: scale(DEFAULT_MODEL.scatterPays[4]),
    5: scale(DEFAULT_MODEL.scatterPays[5]),
    6: scale(DEFAULT_MODEL.scatterPays[6]),
  };
  return buildGame({
    targetRtp,
    pays,
    scatterPays,
    scatterWeight: DEFAULT_MODEL.scatterWeight,
    freeOrbBoost: DEFAULT_MODEL.freeOrbBoost,
    orbWeight: DEFAULT_MODEL.orbWeight,
    rtpOverride: null,
  });
}

/* ------------------------------------------------------------------ */
/* Apuestas                                                           */
/* ------------------------------------------------------------------ */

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

// Apuesta "doble oportunidad": ×1,25 redondeado hacia arriba al centavo.
export function anteBetCents(betCents) {
  return Math.ceil((betCents * ANTE_NUM) / ANTE_DEN);
}

// Costo de comprar el bonus: 100× la apuesta base.
export function buyBonusCostCents(betCents) {
  return betCents * BUY_BONUS_MULT;
}

/* ------------------------------------------------------------------ */
/* Sorteo y evaluación                                                */
/* ------------------------------------------------------------------ */

const defaultRand = () => crypto.randomInt(0, 0x40000000) / 0x40000000;

function drawToken(table, rand) {
  if (table.entries.length === 1) return table.entries[0];
  const roll = rand() * table.total;
  const cum = table.cum;
  for (let i = 0; i < cum.length; i++) {
    if (roll < cum[i]) return table.entries[i];
  }
  return table.entries[table.entries.length - 1];
}

// Evalúa una grilla: devuelve las gemas con 8+ (y sus celdas) y las guardianas.
export function evaluateGrid(grid, game) {
  if (!Array.isArray(grid) || grid.length !== CELLS) throw new RangeError(`grid tiene que tener ${CELLS} celdas`);
  const counts = new Int32Array(game.symbols.length);
  let scatterCount = 0;
  for (let i = 0; i < CELLS; i++) {
    const t = grid[i];
    const gi = GEM_INDEX.get(t);
    if (gi !== undefined) counts[gi]++;
    else if (t === SCATTER_ID) scatterCount++;
  }
  const wins = [];
  const winCells = [];
  let winMilli = 0;
  for (let s = 0; s < game.symbols.length; s++) {
    const n = counts[s];
    if (n < PAY_COUNT) continue;
    const sym = game.symbols[s];
    const tier = n >= 12 ? 12 : n >= 10 ? 10 : PAY_COUNT;
    const payMilli = sym.pays[tier];
    const cells = [];
    for (let i = 0; i < CELLS; i++) {
      if (grid[i] === sym.id) cells.push(i);
    }
    wins.push({ symbol: sym.id, count: n, tier, payMilli, cells });
    for (const c of cells) winCells.push(c);
    winMilli += payMilli;
  }
  return { wins, winCells, winMilli, scatterCount };
}

// Motor de una tirada con cascada. Devuelve el detalle completo (frames para
// animar) o solo el resultado (detail=false, para simulaciones rápidas).
function spinCascade(game, table, rand, { free, orbBefore, capAvailableCents, betCents, detail, forcedGrid = null }) {
  const grid = new Array(CELLS);
  let orbSoFar = 0;
  let orbThisDrop = 0;
  if (forcedGrid) {
    // Grilla inicial inyectada (tests / hooks): no se sortea la primera tirada.
    for (let i = 0; i < CELLS; i++) {
      const t = forcedGrid[i];
      grid[i] = t;
      if (isOrbToken(t)) {
        const v = orbValueOf(t);
        orbSoFar += v;
        orbThisDrop += v;
      }
    }
  } else {
    for (let i = 0; i < CELLS; i++) {
      const e = drawToken(table, rand);
      grid[i] = e.token;
      if (e.kind === 'orb') {
        orbSoFar += e.value;
        orbThisDrop += e.value;
      }
    }
  }
  const frames = detail ? [] : null;
  let lineMilli = 0;
  let cascadeCount = 0;
  let maxScatters = 0;
  let cur = grid;

  for (;;) {
    const counts = new Int32Array(game.symbols.length);
    let scatters = 0;
    for (let i = 0; i < CELLS; i++) {
      const t = cur[i];
      const gi = GEM_INDEX.get(t);
      if (gi !== undefined) counts[gi]++;
      else if (t === SCATTER_ID) scatters++;
    }
    if (scatters > maxScatters) maxScatters = scatters;

    let winMilli = 0;
    let any = false;
    const removed = new Uint8Array(CELLS);
    const wins = detail ? [] : null;
    const winCells = detail ? [] : null;
    for (let s = 0; s < game.symbols.length; s++) {
      const n = counts[s];
      if (n < PAY_COUNT) continue;
      any = true;
      const sym = game.symbols[s];
      const tier = n >= 12 ? 12 : n >= 10 ? 10 : PAY_COUNT;
      const payMilli = sym.pays[tier];
      winMilli += payMilli;
      if (detail) {
        const cells = [];
        for (let i = 0; i < CELLS; i++) {
          if (cur[i] === sym.id) {
            removed[i] = 1;
            cells.push(i);
            winCells.push(i);
          }
        }
        wins.push({ symbol: sym.id, count: n, tier, payMilli, cells });
      } else {
        for (let i = 0; i < CELLS; i++) if (cur[i] === sym.id) removed[i] = 1;
      }
    }
    lineMilli += winMilli;

    if (detail) {
      frames.push({
        grid: cur.slice(),
        droppedOrbs: orbThisDrop,
        orbSumSoFar: orbSoFar,
        runningMult: Math.max(1, orbBefore + orbSoFar),
        wins,
        winCells,
        winMilli,
        scatterCount: scatters,
      });
    }
    if (!any) break;
    cascadeCount++;

    // Cascada: por columna, los sobrevivientes caen al fondo y se rellena
    // desde arriba con símbolos nuevos (los orbes nuevos suman al multiplicador).
    const next = new Array(CELLS);
    orbThisDrop = 0;
    for (let c = 0; c < COLS; c++) {
      let writeR = ROWS - 1;
      for (let r = ROWS - 1; r >= 0; r--) {
        const idx = r * COLS + c;
        if (!removed[idx]) {
          next[writeR * COLS + c] = cur[idx];
          writeR--;
        }
      }
      for (let r = writeR; r >= 0; r--) {
        const e = drawToken(table, rand);
        next[r * COLS + c] = e.token;
        if (e.kind === 'orb') {
          orbSoFar += e.value;
          orbThisDrop += e.value;
        }
      }
    }
    cur = next;
  }

  const orbSum = orbSoFar;
  const multAfter = orbBefore + orbSum;
  const multiplier = multAfter > 1 ? multAfter : 1;
  const scatterTier = maxScatters >= 6 ? 6 : maxScatters >= 5 ? 5 : maxScatters >= 4 ? 4 : 0;
  const scatterPayMilli = scatterTier ? game.scatter.pays[scatterTier] : 0;
  const grossMilli = lineMilli + scatterPayMilli;
  // Redondeo al centavo más cercano; si hubo premio, mínimo 1 centavo (con
  // apuestas chicas las gemas bajas pueden quedar por debajo de medio centavo).
  const rawCents = grossMilli > 0 ? Math.max(1, Math.round((grossMilli * multiplier * betCents) / 1000)) : 0;
  const winCents = Math.min(rawCents, capAvailableCents);

  return {
    frames,
    finalGrid: detail ? cur.slice() : cur,
    cascadeCount,
    orbSum,
    multBefore: orbBefore,
    multAfter,
    multiplier,
    maxScatters,
    scatterTier,
    scatterPayMilli,
    lineWinMilli: lineMilli,
    grossMilli,
    winCents,
    rawCents,
    capped: rawCents > capAvailableCents,
  };
}

// Tirada en juego base. Si salen 4+ guardianas, triggered=true y bonus trae el
// estado inicial de los 12 giros gratis (el server lo persiste).
export function playBaseSpin(game, betCents, { ante = false, rand = defaultRand, detail = true, grid = null } = {}) {
  const chargedCents = ante ? anteBetCents(betCents) : betCents;
  const table = ante ? game.tables.ante : game.tables.base;
  const capCents = betCents * MAX_WIN_MULTIPLIER;
  const core = spinCascade(game, table, rand, {
    free: false,
    orbBefore: 0,
    capAvailableCents: capCents,
    betCents,
    detail,
    forcedGrid: grid,
  });
  const triggered = core.maxScatters >= SCATTER_TRIGGER;
  const out = {
    type: 'base',
    mode: 'base',
    betCents,
    chargedCents,
    ante: !!ante,
    baseBetCents: betCents,
    capCents,
    ...core,
    triggered,
    freeSpinsAwarded: triggered ? FREE_SPINS_AWARD : 0,
    bonus: triggered
      ? { active: true, spinsLeft: FREE_SPINS_AWARD, mult: 0, betCents, ante: !!ante, totalWinCents: 0, source: 'natural' }
      : null,
  };
  if (detail) {
    out.frames = core.frames.map((f) => ({
      ...f,
      grossWinCents:
        f.winMilli > 0 ? Math.max(1, Math.round((f.winMilli * Math.max(1, f.orbSumSoFar) * betCents) / 1000)) : 0,
    }));
  }
  return out;
}

// Un giro gratis. `state`: { spinsLeft, mult, betCents, ante, totalWinCents }.
// No cobra apuesta; el multiplicador acumulado sigue creciendo entre giros.
export function playFreeSpin(game, state, { rand = defaultRand, detail = true, grid = null } = {}) {
  const spinsLeftBefore = state.spinsLeft;
  const multBefore = state.mult;
  const betCents = state.betCents;
  const totalBefore = state.totalWinCents || 0;
  const ante = !!state.ante;
  const capTotalCents = betCents * MAX_WIN_MULTIPLIER;
  const capAvailableCents = Math.max(0, capTotalCents - totalBefore);
  const table = ante ? game.tables.freeAnte : game.tables.free;
  const core = spinCascade(game, table, rand, {
    free: true,
    orbBefore: multBefore,
    capAvailableCents,
    betCents,
    detail,
    forcedGrid: grid,
  });
  const retrigger = core.maxScatters >= SCATTER_TRIGGER;
  const spinsLeftAfter = spinsLeftBefore - 1 + (retrigger ? RETRIGGER_SPINS : 0);
  const bonusTotalWinCents = totalBefore + core.winCents;
  const ended = spinsLeftAfter <= 0;
  const out = {
    type: 'free',
    mode: 'free',
    betCents,
    chargedCents: 0,
    ante,
    baseBetCents: betCents,
    capCents: capTotalCents,
    spinsLeftBefore,
    spinsLeftAfter,
    ...core,
    retrigger,
    freeSpinsAwarded: retrigger ? RETRIGGER_SPINS : 0,
    bonusTotalBeforeCents: totalBefore,
    bonusTotalWinCents,
    ended,
    bonus: ended
      ? null
      : { active: true, spinsLeft: spinsLeftAfter, mult: core.multAfter, betCents, ante, totalWinCents: bonusTotalWinCents },
  };
  if (detail) {
    out.frames = core.frames.map((f) => ({
      ...f,
      grossWinCents:
        f.winMilli > 0
          ? Math.max(1, Math.round((f.winMilli * Math.max(1, multBefore + f.orbSumSoFar) * betCents) / 1000))
          : 0,
    }));
  }
  return out;
}


/* ------------------------------------------------------------------ */
/* Simulación / calibración                                           */
/* ------------------------------------------------------------------ */

// PRNG rápido y determinístico para simulaciones (mulberry32).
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

// Núcleo de un bonus completo (12 giros + re-tiradas) sin detalle, para
// simulaciones. Devuelve el premio total del bonus y estadísticas opcionales.
function bonusCore(game, rand, betCents, { ante = false, betTable, stats = null } = {}) {
  const capCents = betCents * MAX_WIN_MULTIPLIER;
  const table = ante ? game.tables.freeAnte : game.tables.free;
  let spinsLeft = FREE_SPINS_AWARD;
  let mult = 0;
  let totalBefore = 0;
  let total = 0;
  let freeSpins = 0;
  let retriggers = 0;
  let guard = 0;
  while (spinsLeft > 0 && guard < 1000) {
    guard++;
    const f = spinCascade(game, table, rand, {
      free: true,
      orbBefore: mult,
      capAvailableCents: Math.max(0, capCents - totalBefore),
      betCents,
      detail: false,
    });
    freeSpins++;
    total += f.winCents;
    totalBefore += f.winCents;
    mult = f.multAfter;
    const retrig = f.maxScatters >= SCATTER_TRIGGER;
    if (retrig) retriggers++;
    spinsLeft = spinsLeft - 1 + (retrig ? RETRIGGER_SPINS : 0);
    if (stats) {
      stats.cascadeTotal += f.cascadeCount;
      if (f.cascadeCount > stats.maxCascade) stats.maxCascade = f.cascadeCount;
      if (f.multiplier > stats.maxMult) stats.maxMult = f.multiplier;
    }
  }
  if (stats) {
    stats.freeSpins += freeSpins;
    stats.retriggers += retriggers;
  }
  return { totalWinCents: total, freeSpins, retriggers, capped: totalBefore >= capCents && total >= capCents };
}

// Juega un bonus completo desde cero (compra de bonus o uso en tests).
export function playBonusRound(game, betCents, { ante = false, rand = defaultRand, detail = false } = {}) {
  if (!detail) {
    const r = bonusCore(game, rand, betCents, { ante });
    return {
      totalWinCents: r.totalWinCents,
      betCents,
      ante: !!ante,
      costCents: buyBonusCostCents(betCents),
      freeSpins: r.freeSpins,
      retriggers: r.retriggers,
      capped: r.capped,
    };
  }
  let state = { spinsLeft: FREE_SPINS_AWARD, mult: 0, betCents, ante: !!ante, totalWinCents: 0 };
  const spins = [];
  let guard = 0;
  while (state && guard < 1000) {
    guard++;
    const r = playFreeSpin(game, state, { rand, detail: true });
    spins.push(r);
    state = r.bonus;
  }
  return {
    totalWinCents: spins.reduce((a, s) => a + s.winCents, 0),
    spins,
    betCents,
    ante: !!ante,
    costCents: buyBonusCostCents(betCents),
  };
}

// Medición de RTP por Monte Carlo. Devuelve estadísticas completas para la
// herramienta tools/simulate-aurora.mjs y para los tests.
//   - `spins`: tiradas base simuladas (cada bonus natural se juega completo).
//   - `buyRounds`: bonos comprados simulados (cuestan 100× la apuesta).
//   - `anteSpins` / `anteBuyRounds`: idem para la apuesta "doble oportunidad".
export function simulateAurora(
  game,
  spins = 1_000_000,
  { betCents = 100, rand = defaultRand, buyRounds = 0, anteSpins = 0, anteBuyRounds = 0 } = {},
) {
  if (!Number.isSafeInteger(spins) || spins < 0) throw new RangeError('spins inválido');
  if (!Number.isSafeInteger(buyRounds) || buyRounds < 0) throw new RangeError('buyRounds inválido');
  if (!Number.isSafeInteger(anteSpins) || anteSpins < 0) throw new RangeError('anteSpins inválido');
  if (!Number.isSafeInteger(anteBuyRounds) || anteBuyRounds < 0) throw new RangeError('anteBuyRounds inválido');

  const capCents = betCents * MAX_WIN_MULTIPLIER;
  const baseTable = game.tables.base;
  const anteTable = game.tables.ante;

  let totalBetCents = 0;
  let totalWinCents = 0;
  let winSpins = 0;
  let bonusCount = 0;
  let scatterAnyCount = 0;
  let orbSpins = 0;
  let cascadeTotal = 0;
  let maxCascade = 0;
  let multSum = 0;
  let maxMult = 0;
  let maxWinCents = 0;
  let baseOnlyWin = 0;
  let baseOnlyWinSq = 0;
  let bonusWinTotal = 0;
  let freeSpinsPlayed = 0;
  let retriggerCount = 0;
  let bonusSpinCount = 0;

  for (let i = 0; i < spins; i++) {
    totalBetCents += betCents;
    const core = spinCascade(game, baseTable, rand, {
      free: false,
      orbBefore: 0,
      capAvailableCents: capCents,
      betCents,
      detail: false,
    });
    cascadeTotal += core.cascadeCount;
    if (core.cascadeCount > maxCascade) maxCascade = core.cascadeCount;
    multSum += core.multiplier;
    if (core.multiplier > maxMult) maxMult = core.multiplier;
    if (core.orbSum > 0) orbSpins++;
    if (core.maxScatters > 0) scatterAnyCount++;
    baseOnlyWin += core.winCents;
    baseOnlyWinSq += core.winCents * core.winCents;
    let spinWin = core.winCents;
    if (core.maxScatters >= SCATTER_TRIGGER) {
      bonusCount++;
      const st = { freeSpins: 0, retriggers: 0, cascadeTotal: 0, maxCascade: 0, maxMult: 0 };
      const b = bonusCore(game, rand, betCents, { ante: false, stats: st });
      freeSpinsPlayed += st.freeSpins;
      retriggerCount += st.retriggers;
      bonusSpinCount++;
      bonusWinTotal += b.totalWinCents;
      spinWin += b.totalWinCents;
    }
    totalWinCents += spinWin;
    if (spinWin > 0) winSpins++;
    if (spinWin > maxWinCents) maxWinCents = spinWin;
  }

  // Compra de bonus (100× la apuesta, sin ante).
  const costCents = buyBonusCostCents(betCents);
  let buyWin = 0;
  let buyWinSq = 0;
  let buyMax = 0;
  let buyCapped = 0;
  for (let i = 0; i < buyRounds; i++) {
    const b = bonusCore(game, rand, betCents, { ante: false });
    buyWin += b.totalWinCents;
    buyWinSq += b.totalWinCents * b.totalWinCents;
    if (b.totalWinCents > buyMax) buyMax = b.totalWinCents;
    if (b.capped) buyCapped++;
  }

  // Apuesta "doble oportunidad" (opcional, informativa).
  let anteTotalBet = 0;
  let anteTotalWin = 0;
  let anteBonuses = 0;
  const anteCharged = anteBetCents(betCents);
  for (let i = 0; i < anteSpins; i++) {
    anteTotalBet += anteCharged;
    const core = spinCascade(game, anteTable, rand, {
      free: false,
      orbBefore: 0,
      capAvailableCents: capCents,
      betCents,
      detail: false,
    });
    let spinWin = core.winCents;
    if (core.maxScatters >= SCATTER_TRIGGER) {
      anteBonuses++;
      const b = bonusCore(game, rand, betCents, { ante: true });
      spinWin += b.totalWinCents;
    }
    anteTotalWin += spinWin;
  }
  let anteBuyWin = 0;
  let anteBuyCost = 0;
  for (let i = 0; i < anteBuyRounds; i++) {
    anteBuyCost += costCents;
    const b = bonusCore(game, rand, betCents, { ante: true });
    anteBuyWin += b.totalWinCents;
  }

  const n = Math.max(1, spins);
  const meanBuy = buyRounds > 0 ? buyWin / buyRounds : 0;
  const varBuy = buyRounds > 0 ? Math.max(0, buyWinSq / buyRounds - meanBuy * meanBuy) : 0;
  const buyRtp = buyRounds > 0 ? buyWin / (buyRounds * costCents) : null;
  const buyRtpSe = buyRounds > 0 ? Math.sqrt(varBuy / buyRounds) / costCents : 0;
  const meanBaseOnly = baseOnlyWin / n;
  const varBaseOnly = Math.max(0, baseOnlyWinSq / n - meanBaseOnly * meanBaseOnly);
  const rtpSe = totalBetCents > 0 ? Math.sqrt((varBaseOnly + (bonusWinTotal > 0 ? 0 : 0)) / n) / betCents : 0;

  return {
    spins,
    betCents,
    totalBetCents,
    totalWinCents,
    measuredRtp: totalBetCents > 0 ? totalWinCents / totalBetCents : 0,
    rtpSeApprox: rtpSe,
    hitRate: spins > 0 ? winSpins / spins : 0,
    bonusCount,
    bonusFrequency: spins > 0 ? bonusCount / spins : 0,
    scatterAnyFrequency: spins > 0 ? scatterAnyCount / spins : 0,
    orbSpinFrequency: spins > 0 ? orbSpins / spins : 0,
    avgMultiplier: spins > 0 ? multSum / spins : 0,
    maxMultiplier: maxMult,
    avgCascades: spins + freeSpinsPlayed > 0 ? cascadeTotal / (spins + freeSpinsPlayed) : 0,
    maxCascade,
    maxWinCents,
    baseOnlyWinCents: baseOnlyWin,
    baseOnlyRtp: totalBetCents > 0 ? baseOnlyWin / totalBetCents : 0,
    bonusWinTotalCents: bonusWinTotal,
    bonusShare: totalWinCents > 0 ? bonusWinTotal / totalWinCents : 0,
    avgBonusWinCents: bonusSpinCount > 0 ? bonusWinTotal / bonusSpinCount : 0,
    avgFreeSpinsPerBonus: bonusSpinCount > 0 ? freeSpinsPlayed / bonusSpinCount : 0,
    retriggerRate: freeSpinsPlayed > 0 ? retriggerCount / freeSpinsPlayed : 0,
    buyRounds,
    buyCostCents: costCents,
    buyWinCents: buyWin,
    buyRtp,
    buyRtpSe,
    buyMaxWinCents: buyMax,
    buyCappedFrequency: buyRounds > 0 ? buyCapped / buyRounds : 0,
    anteSpins,
    anteRtp: anteTotalBet > 0 ? anteTotalWin / anteTotalBet : null,
    anteBonusFrequency: anteSpins > 0 ? anteBonuses / anteSpins : 0,
    anteBuyRounds,
    anteBuyRtp: anteBuyCost > 0 ? anteBuyWin / anteBuyCost : null,
  };
}
