// Página /aurora (Aurora Reina). Genera el HTML con el layout de la maqueta
// (fondo aurora, marco dorado 6×5, Aurora a la derecha, panel del orbe a la
// izquierda, controles abajo) y el JS del cliente inline.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  GEM_IDS,
  SYMBOL_META,
  BUY_BONUS_MULT,
  FREE_SPINS_AWARD,
  RETRIGGER_SPINS,
  SCATTER_TRIGGER,
  MAX_WIN_MULTIPLIER,
  ANTE_NUM,
  ANTE_DEN,
  ANTE_SCATTER_MULT,
  MIN_BET_CENTS,
  MAX_BET_CENTS,
} from './aurora-reina.mjs';

const CLIENT_JS = fs.readFileSync(fileURLToPath(new URL('./aurora-client.js', import.meta.url)), 'utf8');

const SHOWCASE_GRID = [
  'luna_amatista', 'cuarzo', 'topacio', 'zafiro', 'sol_alba', 'corazon_rubi',
  'zafiro', 'guardiana', 'turquesa', 'cuarzo', 'estrella_plata', 'luna_amatista',
  'topacio', 'corazon_rubi', 'estrella_plata', 'orbe:5', 'cuarzo', 'sol_alba',
  'turquesa', 'sol_alba', 'luna_amatista', 'turquesa', 'guardiana', 'zafiro',
  'corazon_rubi', 'topacio', 'cuarzo', 'estrella_plata', 'luna_amatista', 'topacio',
];

const SYM_FILE = {
  cuarzo: 'cuarzo',
  zafiro: 'zafiro',
  topacio: 'topacio',
  turquesa: 'turquesa',
  corazon_rubi: 'corazon',
  estrella_plata: 'estrella',
  luna_amatista: 'luna',
  sol_alba: 'sol',
  guardiana: 'guardiana',
};

const SPIN_SVG = `<svg class="ico-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.6 4.2v15.6L20 12z" fill="currentColor"/></svg>`;
const SPIN_WAIT_SVG = `<svg class="ico-wait" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.1-6.8"/><path d="M21 3.4V9h-5.6"/></svg>`;
const CHIP_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><circle cx="12" cy="12" r="3.6"/><path d="M12 3.4v2.1M12 18.5v2.1M3.4 12h2.1M18.5 12h2.1"/></svg>`;
const BOLT_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z"/></svg>`;
const AUTO_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 15.5-6.2"/><path d="M19 3v4h-4"/><path d="M21 12a9 9 0 0 1-15.5 6.2"/><path d="M5 21v-4h4"/></svg>`;
const BUY_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2L12 3z"/></svg>`;
const COIN_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.2l2.5 6.1 6.5 2.5-6.5 2.5L12 19.4l-2.5-6.1L3 10.8l6.5-2.5L12 2.2z"/></svg>`;
const BET_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 9-7 9-7-9 7-9z"/><path d="M5 12h14M12 3l-2.4 9L12 21l2.4-9L12 3z"/></svg>`;
const SOUND_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.2v5.6h3.7l4.6 3.7V5.5L7.7 9.2H4z" fill="currentColor"/><path class="aur-snd-wave" d="M15.4 8.7c1.2 1 1.2 5.6 0 6.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path class="aur-snd-wave" d="M18.1 6.2c2.5 2.2 2.5 9.4 0 11.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path class="aur-snd-slash" d="M5 5l14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;

function cellHtml(tok) {
  let cls = '';
  let inner = '';
  const label = tok.startsWith('orbe:')
    ? `Orbe multiplicador ×${tok.slice(5)}`
    : SYMBOL_META[tok]?.name || tok;
  if (tok.startsWith('orbe:')) {
    cls = ' is-orb';
    inner = `<span class="aur-sym aur-s-orbe"></span><b class="aur-orb-val">${tok.slice(5)}</b>`;
  } else {
    if (tok === 'guardiana') cls = ' is-scatter';
    inner = `<span class="aur-sym aur-s-${SYM_FILE[tok] || 'cuarzo'}"></span>`;
  }
  return `<div class="aur-cell${cls}" role="img" aria-label="${label}">${inner}</div>`;
}

export function renderAuroraPage({ user, game, bonus, money, recent }) {
  const bonusActive = !!(bonus && bonus.active && bonus.spinsLeft > 0);
  const betShown = bonusActive ? bonus.betCents : 100;
  const multShown = bonusActive ? Math.max(1, bonus.mult) : 1;
  const spinsShown = bonusActive ? bonus.spinsLeft : FREE_SPINS_AWARD;
  const totalShown = bonusActive ? bonus.totalWinCents || 0 : 0;
  const heroSrc = bonusActive ? '/public/aurora/cut/aurora-celebracion.png' : '/public/aurora/cut/aurora-principal.png';
  const names = { ...Object.fromEntries(GEM_IDS.map((id) => [id, SYMBOL_META[id].name])), guardiana: SYMBOL_META.guardiana.name };
  const boot = {
    balanceCents: Number(user.balance_cents) || 0,
    bonus: bonusActive
      ? {
          active: true,
          spinsLeft: bonus.spinsLeft,
          mult: bonus.mult,
          betCents: bonus.betCents,
          ante: !!bonus.ante,
          totalWinCents: bonus.totalWinCents || 0,
          source: bonus.source || 'natural',
        }
      : null,
    config: {
      minBetCents: MIN_BET_CENTS,
      maxBetCents: MAX_BET_CENTS,
      buyBonusMult: BUY_BONUS_MULT,
      freeSpins: FREE_SPINS_AWARD,
      retriggerSpins: RETRIGGER_SPINS,
      scatterTrigger: SCATTER_TRIGGER,
      maxWinMultiplier: MAX_WIN_MULTIPLIER,
      anteNum: ANTE_NUM,
      anteDen: ANTE_DEN,
      anteScatterMult: ANTE_SCATTER_MULT,
      rtp: game.rtp,
    },
    names,
  };
  const bootJson = JSON.stringify(boot).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  const introSub = 'La Guardiana del Amanecer te acompaña';
  const topbarBet = money(betShown * 100);
  const body = `
<div class="aur-app${bonusActive ? ' is-bonus' : ''}" id="aur-app" data-mode="${bonusActive ? 'bonus' : 'base'}">
  <div class="aur-bg" aria-hidden="true"></div>
  <div class="aur-fx aur-fx-teal" aria-hidden="true"></div>
  <div class="aur-fx aur-fx-violet" aria-hidden="true"></div>
  <div class="aur-fx aur-fx-gold" aria-hidden="true"></div>
  <div class="aur-stars" aria-hidden="true"></div>

  <header class="aur-topbar">
    <div class="aur-brand">
      <a class="aur-brand-link" href="/" title="Volver al lobby" aria-label="Fapex Digital — volver al lobby">
        <img class="aur-brand-logo" src="/public/aurora/logo.png" alt="Fapex Digital" width="1065" height="350" />
      </a>
      <span class="aur-brand-sep" aria-hidden="true"></span>
      <span class="aur-brand-tag">SLOTS<br><b>ORIGINALES</b></span>
    </div>

    <div class="aur-title-block">
      <span class="aur-title-orn left" aria-hidden="true"></span>
      <div class="aur-title-text">
        <img class="aur-title-logo" src="/public/aurora/logo-titulo.png" alt="Aurora Reina" draggable="false" />
        <h1>AURORA REINA</h1>
        <p>LA GUARDIANA DEL AMANECER</p>
      </div>
      <span class="aur-title-orn right" aria-hidden="true"></span>
    </div>

    <div class="aur-wallet">
      <div class="aur-chip aur-chip-balance" title="Saldo real de tu billetera demo">
        <span class="aur-chip-ico aur-coin" aria-hidden="true">${COIN_SVG}</span>
        <div><span class="aur-chip-cap">SALDO</span><strong id="aur-balance" class="num" data-balance-cents="${boot.balanceCents}">${money(boot.balanceCents)}</strong></div>
      </div>
      <div class="aur-chip aur-chip-bet" title="Apuesta por tirada">
        <span class="aur-chip-ico aur-bet-ico" aria-hidden="true">${BET_SVG}</span>
        <div><span class="aur-chip-cap">APUESTA</span><strong id="aur-bet-top" class="num">${money(betShown)}</strong></div>
      </div>
      <button type="button" class="aur-sound-btn aur-sound-top" aria-label="Silenciar sonidos" aria-pressed="true" title="Sonido activado · clic para silenciar">${SOUND_SVG}</button>
    </div>
  </header>

  <main class="aur-table">
    <aside class="aur-panel" aria-label="Multiplicador total">
      <div class="aur-panel-cap">ORBE MULTIPLICADOR</div>
      <div class="aur-orb-stage" aria-hidden="true">
        <span class="aur-orb-img" id="aur-orb-img"></span>
      </div>
      <div class="aur-mult-total" id="aur-mult-box">
        <span class="aur-mult-label">MULTIPLICADOR TOTAL</span>
        <div class="aur-mult-value" id="aur-mult" aria-live="polite"><span class="x">×</span><span id="aur-mult-num">${multShown}</span></div>
      </div>
      <p class="aur-panel-note" id="aur-panel-note">${bonusActive ? 'El poder del amanecer multiplica cada premio.' : 'Recogé los orbes en cascada para elevar tus premios.'}</p>
      <div class="aur-panel-foot">
        <div class="aur-stat-row"><span>CASCADA</span><span class="aur-pips" id="aur-pips" aria-hidden="true"><i class="off"></i><i class="off"></i><i class="off"></i></span><b id="aur-cascade">×0</b></div>
        <div class="aur-stat-row"><span>ORBES</span><b id="aur-orbs">0</b></div>
        <div class="aur-stat-row"><span>PAGO</span><b>8+ IGUALES</b></div>
      </div>
    </aside>

    <section class="aur-center" aria-label="Grilla de juego 6 por 5">
      <div class="aur-game-bar">
        <div class="aur-base-bar" id="aur-base-bar"${bonusActive ? ' hidden' : ''}>
          <span class="aur-bar-chip"><i class="dot"></i> RONDA BASE</span>
          <span class="aur-bar-win" aria-live="polite"><i class="mini-spark"></i> <span id="aur-bar-text">ELEGÍ TU APUESTA Y GIRÁ</span> <b id="aur-bar-amount"></b></span>
          <span class="aur-bar-chip">PAGO 8+</span>
        </div>
        <div class="aur-bonus-bar" id="aur-bonus-bar"${bonusActive ? '' : ' hidden'} aria-live="polite">
          <span class="aur-bar-free"><i>✦</i> ¡TIRADAS GRATIS! <i>✦</i></span>
          <span class="aur-bar-sep" aria-hidden="true"></span>
          <span class="aur-bar-counter">RESTANTES: <b id="aur-spins-left">${spinsShown}</b></span>
          <span class="aur-bar-sep aur-bar-sep-acc" aria-hidden="true"></span>
          <span class="aur-bar-counter aur-bar-acc">ACUMULADO: <b id="aur-bonus-total">${money(totalShown)}</b></span>
        </div>
      </div>

      <div class="aur-frame" id="aur-frame">
        <div class="aur-grid" id="aur-grid" role="group" aria-label="Grilla de 6 columnas por 5 filas">
          ${SHOWCASE_GRID.map(cellHtml).join('')}
        </div>
        <div class="aur-fly-layer" id="aur-fly-layer" aria-hidden="true"></div>
      </div>
    </section>

    <aside class="aur-hero" aria-label="Aurora, la Guardiana del Amanecer">
      <div class="aur-hero-title" aria-hidden="true">
        <img class="aur-hero-logo" src="/public/aurora/logo-titulo.png" alt="" draggable="false" />
        <span class="aur-hero-name">AURORA REINA</span>
        <span class="aur-hero-sub">LA GUARDIANA DEL AMANECER</span>
      </div>
      <div class="aur-hero-glow" aria-hidden="true"></div>
      <img class="aur-hero-img pose-${bonusActive ? 'celebracion' : 'principal'}" id="aur-hero-img" src="${heroSrc}" alt="Aurora, la Guardiana del Amanecer" draggable="false" decoding="async" />
      <i class="aur-h-spark p1" aria-hidden="true"></i><i class="aur-h-spark p2" aria-hidden="true"></i><i class="aur-h-spark p3" aria-hidden="true"></i>
    </aside>
  </main>

  <footer class="aur-controls">
    <div class="aur-controls-inner">
      <div class="aur-ctl-left">
        <div class="aur-bet-box" aria-label="Apuesta">
          <button class="aur-round minus" id="aur-minus" type="button" aria-label="Bajar apuesta"><i aria-hidden="true"></i></button>
          <button class="aur-bet-info" id="aur-bet-open" type="button" aria-label="Ajustar apuesta" aria-haspopup="dialog"><span class="aur-bet-chip" aria-hidden="true">${CHIP_SVG}</span><strong id="aur-bet" class="num">${money(betShown)}</strong></button>
          <button class="aur-round plus" id="aur-plus" type="button" aria-label="Subir apuesta"><i aria-hidden="true"></i></button>
        </div>
        <div class="aur-tools">
          <button class="aur-info-btn" id="aur-info" type="button" aria-label="Reglas y tabla de pagos" aria-haspopup="dialog" title="Reglas y tabla de pagos"><span aria-hidden="true">i</span></button>
          <button class="aur-toggle aur-toggle-ico" id="aur-turbo" type="button" aria-pressed="false" aria-label="Turbo" title="Turbo: animaciones y auto más rápidos"><span class="t-ico">${BOLT_SVG}</span></button>
          <button class="aur-toggle" id="aur-auto" type="button" aria-pressed="false" aria-haspopup="dialog" aria-label="Tiradas automáticas" title="Tiradas automáticas"><span class="t-ico">${AUTO_SVG}</span><span id="aur-auto-label">AUTO</span><span class="aur-auto-count" id="aur-auto-count" hidden></span></button>
        </div>
      </div>

      <div class="aur-ctl-center">
        <button class="aur-spin" id="aur-spin" type="button" aria-label="Girar"><span class="aur-spin-ico" aria-hidden="true">${SPIN_SVG}${SPIN_WAIT_SVG}</span><span class="aur-spin-badge" id="aur-spin-badge"${bonusActive ? '' : ' hidden'}>GRATIS</span></button>
        <div class="aur-loading" id="aur-loading"><div class="aur-spin-loader"></div></div>
      </div>

      <div class="aur-ctl-right">
        <button class="aur-buy" id="aur-buy" type="button"${bonusActive ? ' disabled aria-disabled="true"' : ''}><span class="buy-ico">${BUY_SVG}</span><span class="buy-txt"><span class="buy-cap">COMPRAR BONUS</span><span class="buy-val">100×</span></span></button>
      </div>
    </div>
  </footer>

  <section class="aur-history-panel" id="aur-history-panel" aria-label="Historial de tiradas">
    <div class="aur-history-head"><span>HISTORIAL</span><span class="aur-history-count" id="aur-history-count">0 de 10</span></div>
    <ul class="aur-history-list" id="aur-history-list">
      <li class="aur-history-empty muted small" id="aur-history-empty">Sin tiradas aún</li>
    </ul>
    <div class="aur-build">build historial-1</div>
  </section>

  <div class="aur-toast" id="aur-toast" role="alert" hidden></div>

  <div class="aur-bonus-intro" id="aur-bonus-intro" hidden aria-hidden="true">
    <div class="aur-intro-inner">
      <span class="aur-intro-kicker">✦ ¡TIRADAS GRATIS! ✦</span>
      <strong class="aur-intro-count" id="aur-intro-count">${FREE_SPINS_AWARD}</strong>
      <span class="aur-intro-sub" id="aur-intro-sub">${introSub}</span>
    </div>
  </div>

  <div class="aur-splash" id="aur-splash-inicio" hidden aria-hidden="true">
    <img class="aur-splash-img" src="/public/aurora/bonus-inicio.webp" alt="¡Tiradas gratis!" draggable="false" />
  </div>

  <div class="aur-splash aur-splash-finish" id="aur-splash-finish" hidden aria-hidden="true">
    <img class="aur-splash-img" src="/public/aurora/bonus-finish.webp" alt="Bonus completado" draggable="false" />
    <div class="aur-splash-scrim" aria-hidden="true"></div>
    <div class="aur-finish-card" role="status" aria-live="polite">
      <span class="aur-finish-kicker">✦ BONUS COMPLETADO ✦</span>
      <div class="aur-finish-row"><span>MULTIPLICADOR TOTAL</span><b id="aur-splash-mult">×1</b></div>
      <div class="aur-finish-row big"><span>GANANCIA TOTAL</span><b id="aur-splash-total">$ 0,00</b></div>
      <div class="aur-finish-row small"><span id="aur-splash-spins">12 TIRADAS GRATIS finalizadas</span></div>
    </div>
  </div>

  <div class="aur-modal-backdrop" id="aur-buy-modal" hidden>
    <div class="aur-modal" role="dialog" aria-modal="true" aria-labelledby="aur-buy-title">
      <span class="aur-mc mc-tl" aria-hidden="true"></span><span class="aur-mc mc-tr" aria-hidden="true"></span>
      <span class="aur-mc mc-bl" aria-hidden="true"></span><span class="aur-mc mc-br" aria-hidden="true"></span>
      <div class="aur-modal-emblem" aria-hidden="true"><span class="aur-orb"></span></div>
      <p class="aur-modal-kicker">OFERTA ESPECIAL DEL AMANECER</p>
      <h2 id="aur-buy-title">COMPRAR TIRADAS GRATIS</h2>
      <p class="aur-modal-sub">Despertá el poder de Aurora y multiplicá tus premios</p>
      <div class="aur-price"><span class="aur-price-x">100×</span><span class="aur-price-label">tu apuesta</span></div>
      <p class="aur-modal-cost">Equivale a <b id="aur-buy-cost">${money(betShown * BUY_BONUS_MULT)}</b> · se descuenta de tu saldo</p>
      <ul class="aur-perks" id="aur-buy-perks">
        <li>${FREE_SPINS_AWARD} TIRADAS GRATIS</li>
        <li>MULTIPLICADOR ACUMULADO</li>
        <li>4+ GUARDIANAS = +${RETRIGGER_SPINS} TIRADAS</li>
      </ul>
      <div class="aur-modal-actions">
        <button class="aur-mbtn cancel" id="aur-buy-cancel" type="button"><span class="glyph">✕</span><span>CANCELAR</span></button>
        <button class="aur-mbtn confirm" id="aur-buy-confirm" type="button"><span class="glyph">✓</span><span>COMPRAR</span></button>
      </div>
      <button class="aur-modal-x" id="aur-buy-close" type="button" aria-label="Cerrar">✕</button>
    </div>
  </div>

  <div class="aur-modal-backdrop" id="aur-auto-modal" hidden>
    <div class="aur-modal aur-modal-auto" role="dialog" aria-modal="true" aria-labelledby="aur-auto-title">
      <span class="aur-mc mc-tl" aria-hidden="true"></span><span class="aur-mc mc-tr" aria-hidden="true"></span>
      <span class="aur-mc mc-bl" aria-hidden="true"></span><span class="aur-mc mc-br" aria-hidden="true"></span>
      <p class="aur-modal-kicker">TIRADAS AUTOMÁTICAS</p>
      <h2 id="aur-auto-title">AUTO GIRO</h2>
      <p class="aur-modal-sub">Elegí cuántas tiradas querés jugar seguidas</p>
      <div class="aur-auto-opts" role="group" aria-label="Cantidad de tiradas automáticas">
        <button class="aur-auto-opt" type="button" data-auto="10" aria-pressed="false">10</button>
        <button class="aur-auto-opt is-active" type="button" data-auto="25" aria-pressed="true">25</button>
        <button class="aur-auto-opt" type="button" data-auto="50" aria-pressed="false">50</button>
        <button class="aur-auto-opt" type="button" data-auto="100" aria-pressed="false">100</button>
      </div>
      <label class="aur-auto-check"><input type="checkbox" id="aur-auto-turbo-chk" /> <span>Modo turbo (animaciones más rápidas)</span></label>
      <p class="aur-auto-note">Se detiene si comprás un bonus, si abrís este menú o si te quedás sin saldo. Con el botón PARAR lo cancelás al instante.</p>
      <div class="aur-modal-actions">
        <button class="aur-mbtn cancel" id="aur-auto-cancel" type="button"><span class="glyph">✕</span><span>CANCELAR</span></button>
        <button class="aur-mbtn confirm" id="aur-auto-confirm" type="button"><span class="glyph">✓</span><span>INICIAR</span></button>
      </div>
      <button class="aur-modal-x" id="aur-auto-close" type="button" aria-label="Cerrar">✕</button>
    </div>
  </div>

  <div class="aur-modal-backdrop" id="aur-info-modal" hidden>
    <div class="aur-modal aur-modal-info" role="dialog" aria-modal="true" aria-labelledby="aur-info-title">
      <span class="aur-mc mc-tl" aria-hidden="true"></span><span class="aur-mc mc-tr" aria-hidden="true"></span>
      <span class="aur-mc mc-bl" aria-hidden="true"></span><span class="aur-mc mc-br" aria-hidden="true"></span>
      <h2 id="aur-info-title">REGLAS DEL JUEGO</h2>
      <p class="aur-info-lead">Los símbolos pagan en cualquier lugar de la pantalla. El número total del mismo símbolo en la pantalla al final de una partida determina el valor del premio.</p>
      <div class="aur-info-scroll">
        <div class="aur-pay-grid" id="aur-pay-grid"></div>
        <div class="aur-scatter-row">
          <div class="aur-scatter-pays" id="aur-scatter-pays"></div>
          <img class="aur-scatter-img" src="/public/aurora/cut/guardiana.png" alt="Símbolo scatter: Guardiana del Amanecer" draggable="false" />
          <div class="aur-scatter-txt">
            <b>Este es el símbolo SCATTER</b>
            <p>La Guardiana está presente en todos los rodillos y paga en cualquier posición. <b>4 o más activan ${FREE_SPINS_AWARD} TIRADAS GRATIS</b> con multiplicador acumulado.</p>
          </div>
        </div>
        <ul class="aur-info-extra">
          <li><b>Cascada:</b> las gemas ganadoras explotan, las de arriba caen y entran nuevas. Se sigue pagando mientras haya 8 o más gemas iguales en pantalla.</li>
          <li><b>Orbes de poder (×2 a ×1000):</b> cada orbe que cae suma su valor a un multiplicador que se aplica al premio de la tirada. En las tiradas gratis el multiplicador se acumula hasta el final del bonus.</li>
        </ul>
      </div>
      <div class="aur-modal-actions">
        <button class="aur-mbtn cancel" id="aur-info-cancel" type="button"><span class="glyph">✕</span><span>CERRAR</span></button>
      </div>
      <button class="aur-modal-x" id="aur-info-close" type="button" aria-label="Cerrar">✕</button>
    </div>
  </div>

  <div class="aur-modal-backdrop" id="aur-bet-modal" hidden>
    <div class="aur-modal aur-modal-bet" role="dialog" aria-modal="true" aria-labelledby="aur-bet-title">
      <span class="aur-mc mc-tl" aria-hidden="true"></span><span class="aur-mc mc-tr" aria-hidden="true"></span>
      <span class="aur-mc mc-bl" aria-hidden="true"></span><span class="aur-mc mc-br" aria-hidden="true"></span>
      <p class="aur-modal-kicker">VALOR DE LA FICHA</p>
      <h2 id="aur-bet-title">AJUSTAR APUESTA</h2>
      <p class="aur-modal-sub">Elegí cuánto vale cada ficha</p>
      <div class="aur-bet-opts" id="aur-bet-opts" role="group" aria-label="Valor de la ficha"></div>
      <p class="aur-bet-note" id="aur-bet-note"></p>
      <div class="aur-modal-actions">
        <button class="aur-mbtn cancel" id="aur-bet-cancel" type="button"><span class="glyph">✕</span><span>CERRAR</span></button>
      </div>
      <button class="aur-modal-x" id="aur-bet-close" type="button" aria-label="Cerrar">✕</button>
    </div>
  </div>
</div>
<script>
window.__AURORA_BOOT__ = ${bootJson};
${CLIENT_JS}
</script>`;
  return body;
}
