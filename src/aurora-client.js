/* Aurora Reina — cliente del juego (se inyecta inline en /aurora).
   Sin dependencias externas. El servidor decide todo: acá solo se pide el
   giro, se anima la respuesta y se actualiza la UI. */
(function () {
  'use strict';
  var BOOT = window.__AURORA_BOOT__ || {};
  // FIX CRÍTICO: Asegurar que window.__AURORA_BOOT__ tenga valores por defecto
  // si el servidor no los envía, para que los controles no se bloqueen
  BOOT.initialBetCents = BOOT.initialBetCents || MIN_BET;
  BOOT.auto = BOOT.auto !== undefined ? BOOT.auto : false;
  BOOT.spinning = BOOT.spinning !== undefined ? BOOT.spinning : false;
  BOOT.bonus = BOOT.bonus !== undefined ? BOOT.bonus : false;
  BOOT.busy = BOOT.busy !== undefined ? BOOT.busy : false;
  BOOT.prevMultiplier = BOOT.prevMultiplier !== undefined ? BOOT.prevMultiplier : 1;
  var CFG = BOOT.config || {};
  var SYM_FILE = {
    cuarzo: 'cuarzo', zafiro: 'zafiro', topacio: 'topacio', turquesa: 'turquesa',
    corazon_rubi: 'corazon', estrella_plata: 'estrella', luna_amatista: 'luna', sol_alba: 'sol',
    guardiana: 'guardiana'
  };
  var SYM_NAME = BOOT.names || {};
  var HERO_SRC = {
    principal: '/public/aurora/cut/aurora-principal.png',
    celebracion: '/public/aurora/cut/aurora-celebracion.png',
    lanzando: '/public/aurora/cut/aurora-lanzando.png'
  };
  var BET_STEPS = [10, 20, 30, 50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000];
  var MIN_BET = CFG.minBetCents || 10;
  var MAX_BET = CFG.maxBetCents || 5000;
  var BUY_MULT = CFG.buyBonusMult || 100;
  var FREE_SPINS = CFG.freeSpins || 12;
  var RETRIGGER = CFG.retriggerSpins || 5;
  var COLS = 6, ROWS = 5, CELLS = 30;
  var LS = { bet: 'fapex.aurora.bet', turbo: 'fapex.aurora.turbo' };

  var $ = function (id) { return document.getElementById(id); };
  var appEl = $('aur-app');
  var gridEl = $('aur-grid');
  var flyEl = $('aur-fly-layer');
  var loadingEl = $('aur-loading');
  var frameEl = $('aur-frame');
  var heroEl = $('aur-hero-img');
  var toastEl = $('aur-toast');
  var baseBar = $('aur-base-bar');
  var bonusBar = $('aur-bonus-bar');
  var barText = $('aur-bar-text');
  var barAmount = $('aur-bar-amount');
  var multNumEl = $('aur-mult-num');
  var multBoxEl = $('aur-mult-box');
  var orbImgEl = $('aur-orb-img');
  var cascadeEl = $('aur-cascade');
  var orbsEl = $('aur-orbs');
  var pipsEl = $('aur-pips');
  var noteEl = $('aur-panel-note');
  var spinsLeftEl = $('aur-spins-left');
  var bonusTotalEl = $('aur-bonus-total');
  var balanceEls = [$('aur-balance'), $('aur-balance-top')].filter(Boolean);
  var betEls = [$('aur-bet'), $('aur-bet-top')].filter(Boolean);
  var btnMinus = $('aur-minus'), btnPlus = $('aur-plus');
  var btnTurbo = $('aur-turbo'), btnAuto = $('aur-auto'), btnSpin = $('aur-spin'), btnBuy = $('aur-buy');
  var spinBadge = $('aur-spin-badge'), autoLabel = $('aur-auto-label'), autoCountEl = $('aur-auto-count');
  var buyModal = $('aur-buy-modal'), autoModal = $('aur-auto-modal');
  var betModal = $('aur-bet-modal'), betOpenBtn = $('aur-bet-open'), betOptsEl = $('aur-bet-opts'), betNoteEl = $('aur-bet-note');
  var infoModal = $('aur-info-modal'), infoBtn = $('aur-info'), payGridEl = $('aur-pay-grid'), scatterPaysEl = $('aur-scatter-pays');
  var buyCostEl = $('aur-buy-cost'), buyPerksEl = $('aur-buy-perks'), buyConfirmBtn = $('aur-buy-confirm');
  var introEl = $('aur-bonus-intro'), introCountEl = $('aur-intro-count'), introSubEl = $('aur-intro-sub');
  var splashInicioEl = $('aur-splash-inicio'), splashFinishEl = $('aur-splash-finish');
  var splashMultEl = $('aur-splash-mult'), splashTotalEl = $('aur-splash-total'), splashSpinsEl = $('aur-splash-spins');
  var soundBtns = Array.prototype.slice.call(document.querySelectorAll('.aur-sound-btn'));
  var autoOptBtns = Array.prototype.slice.call(document.querySelectorAll('.aur-auto-opt'));
  var autoTurboChk = $('aur-auto-turbo-chk');

  var savedStateKey = 'aurora-saved-state';

// Inicializar state.history como array vacío (seguridad)
state.history = state.history || [];

// Asegurar que todo el estado venga del BOOT del servidor (previene controles rotos)
// Si el servidor no provee valores, usamos seguros por defecto
state.spinning = BOOT.spinning || false;
state.auto = BOOT.auto || false;
state.bonus = BOOT.bonus || false;
state.busy = BOOT.busy || false;
state.betCents = BOOT.initialBetCents || MIN_BET;
state.autoCount = BOOT.autoCount || 0;
state.prevMultiplier = BOOT.prevMultiplier || 1;

// Cargar estado guardado del localStorage.
 // Esta función es la fuente principal de balance: si hay un balance guardado
 // en localStorage, se usa en lugar del valor que envíe el server (evita que
 // un server con balance demo 0 borre el balance real del usuario al recargar).
 function loadSavedState() {
   try {
     const saved = localStorage.getItem(savedStateKey);
     if (saved) {
       const parsed = JSON.parse(saved);
       // Solo restaurar balance y configuraciones si el server no provee uno activo
       if (parsed.balanceCents != null && Number.isInteger(parsed.balanceCents)) {
         // Prioridad: localStorage sobre server
         state.balanceCents = Number(parsed.balanceCents);
       }
       if (parsed.turbo !== undefined) {
         state.turbo = Boolean(parsed.turbo);
       }
       if (parsed.ante !== undefined) {
         state.ante = Boolean(parsed.ante);
       }
     }
   } catch (e) {}
 }

// Guardar estado actual en localStorage cada vez que cambia el balance
 function saveStateToLocalStorage() {
   try {
     const toSave = {
       balanceCents: state.balanceCents,
       turbo: state.turbo,
       ante: state.ante
     };
     localStorage.setItem(savedStateKey, JSON.stringify(toSave));
   } catch (e) {}
 }

// Cargar estado guardado al iniciar
 // Siempre corremos esto primero para que el localStorage tenga prioridad
 loadSavedState();
  var animating = false;

  /* ---------------- utilidades ---------------- */
  var moneyFmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });
  function money(cents) { return moneyFmt.format(cents / 100); }
  function wait(ms) { return new Promise(function (res) { setTimeout(res, Math.max(0, ms)); }); }
  function animK() { return state.turbo ? 0.5 : 1.4; }
  function loadBool(key, def) {
    try { var v = localStorage.getItem(key); if (v === '1') return true; if (v === '0') return false; } catch (e) {}
    return def;
  }
  function saveBool(key, v) { try { localStorage.setItem(key, v ? '1' : '0'); } catch (e) {} }
  function loadBet() {
    var v = 100;
    try { var raw = Number(localStorage.getItem(LS.bet)); if (Number.isInteger(raw) && raw >= MIN_BET && raw <= MAX_BET) v = raw; } catch (e) {}
    return v;
  }
  function saveBet() { try { localStorage.setItem(LS.bet, String(state.betCents)); } catch (e) {} }
  // Historial de tiradas (máx 10 más recientes)
  function renderHistory() {
    var historyEl = $('aur-history');
    var historyCount = $('aur-history-count');
    if (!historyEl || !historyCount) return;
    // Limpiar contenido previo para evitar duplicados
    historyEl.innerHTML = '';
    // Asegurar que el historial sea visible en pantalla (no oculto por controles)
    if (historyEl) {
      historyEl.style.display = 'block';
      historyEl.style.overflow = 'auto';
      historyEl.style.maxHeight = '200px';
      historyEl.style.position = 'relative';
      historyEl.style.top = '0';
      historyEl.style.left = '0';
    }
    historyCount.textContent = 'HISTORIAL: ' + state.history.length + ' de 10';
    state.history = state.history.slice(0, 10); // mantener solo las 10 más recientes
    if (!state.history.length) {
      var empty = document.createElement('li');
      empty.className = 'muted small';
      empty.textContent = 'Sin tiradas aún';
      historyEl.appendChild(empty);
      return;
    }
    state.history.forEach(function (h) {
      var li = document.createElement('li');
      li.className = 'aur-history-item' + (h.winCents > 0 ? ' is-win' : '');
      var reelsSpan = document.createElement('span');
      reelsSpan.className = 'aur-history-reels';
      h.reels.forEach(function (id) {
        var tok = AURORA.gems[id] || AURORA.symbols[id] || id;
        var img = document.createElement('img');
        img.className = 'aur-history-sym';
        img.src = '/public/aurora/cut/' + tok + '.png';
        img.alt = tok;
        img.width = 20;
        img.height = 20;
        reelsSpan.appendChild(img);
      });
      var detail = document.createElement('span');
      detail.className = 'aur-history-detail';
      var time = new Date(h.at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      var mode = h.mode || 'base';
      detail.textContent = mode + ' · ' + (h.winCents > 0 ? 'ganó ' + money(h.winCents) : 'sin premio') + ' · ' + time;
      li.appendChild(reelsSpan);
      li.appendChild(detail);
      historyEl.appendChild(li);
    });
  }
  function addHistory(p) {
    state.history.unshift({ reels: p.reels, winCents: p.winCents, mode: p.mode || 'base', at: new Date() });
    renderHistory();
  }
  function activeBetCents() { return state.bonus ? state.bonus.betCents : state.betCents; }
  function clampBet(v) { return Math.max(MIN_BET, Math.min(MAX_BET, v)); }
  function fmtMult(n) { return '×' + String(n); }

  function setBalance(cents) {
    state.balanceCents = cents;
    for (var i = 0; i < balanceEls.length; i++) {
      balanceEls[i].textContent = money(cents);
      balanceEls[i].dataset.balanceCents = String(cents);
    }
    saveStateToLocalStorage();
  }

  var toastTimer = null;
  function showToast(msg, kind) {
    if (!msg) { hideToast(); return; }
    toastEl.textContent = msg;
    toastEl.className = 'aur-toast' + (kind ? ' is-' + kind : '');
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 3600);
  }
  function hideToast() { if (toastTimer) clearTimeout(toastTimer); toastEl.hidden = true; }

  /* ---------------- sonido (WebAudio sintetizado) ---------------- */
  var Sound = (function () {
    var KEY = 'fapex.aurora.sound';
    var on = true;
    try { if (localStorage.getItem(KEY) === 'off') on = false; } catch (e) {}
    var ctx = null, master = null, noiseBuf = null;

    function ensure() {
      if (ctx) {
        if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
        return ctx;
      }
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = on ? 1 : 0;
        master.connect(ctx.destination);
        var len = Math.floor(ctx.sampleRate * 0.6);
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        var data = noiseBuf.getChannelData(0);
        for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
        if (ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
      } catch (e) { ctx = null; master = null; noiseBuf = null; }
      return ctx;
    }
    function unlock() {
      ensure();
      if (ctx && ctx.state === 'suspended') { try { ctx.resume(); } catch (e) {} }
    }
    function syncBtns() {
      for (var i = 0; i < soundBtns.length; i++) {
        var b = soundBtns[i];
        b.classList.toggle('is-muted', !on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.setAttribute('aria-label', on ? 'Silenciar sonidos' : 'Activar sonidos');
        b.title = on ? 'Sonido activado · clic para silenciar' : 'Sonido silenciado · clic para activar';
      }
    }
    function setOn(v) {
      on = !!v;
      try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch (e) {}
      if (on) ensure();
      if (master) master.gain.value = on ? 1 : 0;
      syncBtns();
    }
    function toggle() { setOn(!on); if (on) { unlock(); fx('click'); } }
    function isOn() { return on; }

    function tone(type, f0, f1, dur, peak, delay, when) {
      if (!on || !ctx) return;
      var t0 = (when || ctx.currentTime) + (delay || 0);
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(Math.max(1, f0), t0);
      if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak || 0.1), t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(master);
      o.start(t0); o.stop(t0 + dur + 0.03);
    }
    function noise(dur, peak, delay, f0, f1, q) {
      if (!on || !ctx || !noiseBuf) return;
      var t0 = ctx.currentTime + (delay || 0);
      var src = ctx.createBufferSource();
      src.buffer = noiseBuf;
      src.loop = true;
      var flt = ctx.createBiquadFilter();
      flt.type = 'bandpass';
      flt.Q.value = q || 0.8;
      flt.frequency.setValueAtTime(f0 || 800, t0);
      if (f1) flt.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak || 0.08), t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(flt); flt.connect(g); g.connect(master);
      src.start(t0); src.stop(t0 + dur + 0.03);
    }
    var fx = {
      click: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        tone('triangle', 760, 520, 0.06, 0.09, 0, t);
      },
      spin: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        noise(0.34, 0.07, 0, 360, 1500, 0.9);
        tone('sine', 150, 260, 0.3, 0.05, 0, t);
      },
      drop: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        noise(0.07, 0.045, 0, 1500, 500, 0.7);
        tone('sine', 170, 85, 0.1, 0.08, 0, t);
      },
      orb: function (value) {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        var base = 660 + Math.min(500, Math.log2(Math.max(2, value) + 1) * 110);
        tone('sine', base, base, 0.1, 0.1, 0, t);
        tone('sine', base * 1.25, base * 1.25, 0.1, 0.09, 0.055, t);
        tone('triangle', base * 1.5, base * 1.5, 0.16, 0.09, 0.11, t);
        noise(0.22, 0.035, 0.02, 3200, 5200, 1.4);
      },
      cascade: function (n) {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        var scale = [523.25, 659.25, 783.99, 1046.5, 1318.5, 1568, 2093];
        var idx = Math.min(scale.length - 1, Math.max(0, (n || 1) - 1));
        tone('triangle', scale[idx], scale[idx], 0.13, 0.09, 0, t);
        tone('triangle', scale[Math.min(scale.length - 1, idx + 1)], scale[Math.min(scale.length - 1, idx + 1)], 0.16, 0.08, 0.07, t);
        noise(0.2, 0.03, 0, 2400, 4200, 1.2);
      },
      scatter: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        [1318.5, 1568, 1975.5, 2637].forEach(function (f, i) {
          tone('sine', f, f, 0.22, 0.09, i * 0.07, t);
        });
        noise(0.4, 0.045, 0.02, 4200, 6400, 1.6);
      },
      bonus: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach(function (f, i) {
          tone('triangle', f, f, 0.3, 0.11, i * 0.09, t);
          tone('sine', f * 2, f * 2, 0.22, 0.045, i * 0.09, t);
        });
        noise(0.7, 0.05, 0.1, 2800, 5600, 1.2);
        tone('sine', 130.8, 130.8, 0.6, 0.12, 0, t);
      },
      win: function (big) {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        var seq = big ? [523.25, 659.25, 783.99, 1046.5, 1318.5, 1568] : [987.77, 1318.5];
        seq.forEach(function (f, i) {
          tone('triangle', f, f, big ? 0.22 : 0.15, 0.1, i * (big ? 0.085 : 0.08), t);
          tone('sine', f * 1.5, f * 1.5, 0.12, 0.04, i * (big ? 0.085 : 0.08), t);
        });
        if (big) noise(0.6, 0.04, 0.15, 3400, 6000, 1.3);
      },
      buy: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        noise(0.12, 0.06, 0, 1800, 900, 0.8);
        tone('triangle', 880, 880, 0.1, 0.1, 0.04, t);
        tone('triangle', 1174.7, 1174.7, 0.12, 0.1, 0.12, t);
        tone('sine', 1568, 1568, 0.24, 0.08, 0.2, t);
      },
      lose: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        tone('sine', 220, 160, 0.16, 0.045, 0, t);
      },
      retrigger: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        [1046.5, 1318.5, 1568, 2093].forEach(function (f, i) {
          tone('triangle', f, f, 0.18, 0.09, i * 0.06, t);
        });
      },
      error: function () {
        if (!on || !ensure()) return;
        var t = ctx.currentTime;
        tone('square', 180, 140, 0.14, 0.05, 0, t);
        tone('square', 150, 110, 0.16, 0.05, 0.12, t);
      }
    };
    function play(name, arg) { if (fx[name]) { try { fx[name](arg); } catch (e) {} } }
    syncBtns();
    return { unlock: unlock, toggle: toggle, setOn: setOn, isOn: isOn, play: play };
  })();
  function sfx(name, arg) { Sound.play(name, arg); }
  soundBtns.forEach(function (b) { b.addEventListener('click', function () { Sound.toggle(); }); });

  /* ---------------- render de la grilla ---------------- */
  function isOrb(tok) { return typeof tok === 'string' && tok.indexOf('orbe:') === 0; }
  function cellClass(tok) {
    if (isOrb(tok)) return ' is-orb';
    if (tok === 'guardiana') return ' is-scatter';
    return '';
  }
  function cellInner(tok) {
    if (isOrb(tok)) {
      return '<span class="aur-sym aur-s-orbe"></span><b class="aur-orb-val">' + tok.slice(5) + '</b>';
    }
    return '<span class="aur-sym aur-s-' + (SYM_FILE[tok] || 'cuarzo') + '"></span>';
  }
  function labelFor(tok) {
    if (isOrb(tok)) return 'Orbe multiplicador ×' + tok.slice(5);
    return SYM_NAME[tok] || tok;
  }
  function fallStyle(f, col) {
    return '--fall:' + f.toFixed(2) + ';--col:' + col;
  }
  // Caída de la grilla inicial: todas las celdas entran desde arriba.
  function initialFalls() {
    var f = new Array(CELLS);
    for (var i = 0; i < CELLS; i++) f[i] = 5 + (i % ROWS) + 1.2;
    return f;
  }
  // Caída tras eliminar las celdas ganadoras: sobrevivientes bajan lo que
  // bajaron y las celdas nuevas entran desde arriba de la columna.
  function computeFalls(prev, removed, next) {
    var falls = new Array(CELLS);
    for (var i = 0; i < CELLS; i++) falls[i] = 0;
    for (var c = 0; c < COLS; c++) {
      var surv = [];
      for (var r = ROWS - 1; r >= 0; r--) { if (!removed[r * COLS + c]) surv.push(r); }
      var n = surv.length;
      for (var r2 = ROWS - 1; r2 >= 0; r2--) {
        var idx = r2 * COLS + c;
        if (r2 >= ROWS - n) {
          var k = (ROWS - 1) - r2;
          falls[idx] = Math.max(0, r2 - surv[k]);
        } else {
          falls[idx] = ROWS - n + 1.6;
        }
      }
    }
    return falls;
  }
  function buildGrid(tokens, falls) {
    var html = '';
    for (var i = 0; i < CELLS; i++) {
      var tok = tokens[i];
      var f = falls ? (falls[i] || 0) : 0;
      html += '<div class="aur-cell' + cellClass(tok) + (f > 0.001 ? ' is-drop' : '') + '" data-i="' + i + '" data-tok="' + tok +
        '" role="img" aria-label="' + labelFor(tok) + '" style="' + fallStyle(f, i % COLS) + '">' + cellInner(tok) + '</div>';
    }
    gridEl.innerHTML = html;
  }
  function clearWins() {
    var cells = gridEl.children;
    for (var i = 0; i < cells.length; i++) {
      cells[i].classList.remove('is-win', 'is-pop');
      var sp = cells[i].querySelectorAll('.aur-spark');
      for (var j = 0; j < sp.length; j++) sp[j].parentNode.removeChild(sp[j]);
    }
  }
  function highlightWins(cellsIdx) {
    for (var k = 0; k < cellsIdx.length; k++) {
      var el = gridEl.children[cellsIdx[k]];
      if (!el) continue;
      el.classList.add('is-win');
      var sp = document.createElement('i');
      sp.className = 'aur-spark ' + (k % 2 ? 'b' : 'a');
      el.appendChild(sp);
    }
  }
  function pulseOrbs() {
    var cells = gridEl.children;
    for (var i = 0; i < cells.length; i++) {
      if (cells[i].classList.contains('is-orb')) cells[i].classList.add('is-orb-hit');
    }
  }
  function popCells(cellsIdx) {
    for (var k = 0; k < cellsIdx.length; k++) {
      var el = gridEl.children[cellsIdx[k]];
      if (el) el.classList.add('is-pop');
    }
  }
  function showFloat(text, cls) {
    var d = document.createElement('div');
    d.className = 'aur-float' + (cls ? ' ' + cls : '');
    d.textContent = text;
    flyEl.appendChild(d);
    setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 1350);
  }

  /* ---------------- panel multiplicador / barra ---------------- */
  var lastMultShown = 1;
  function setMult(n, pulse) {
    multNumEl.textContent = String(n);
    if (pulse || n !== lastMultShown) {
      multBoxEl.classList.remove('is-pulse');
      void multBoxEl.offsetWidth;
      if (pulse) multBoxEl.classList.add('is-pulse');
      if (orbImgEl) {
        orbImgEl.classList.remove('is-pulse');
        void orbImgEl.offsetWidth;
        if (pulse) orbImgEl.classList.add('is-pulse');
      }
    }
    lastMultShown = n;
  }
  function setOrbs(n) { orbsEl.textContent = String(n); }
  function setCascade(n) {
    cascadeEl.textContent = '×' + n;
    var pips = pipsEl.children;
    for (var i = 0; i < pips.length; i++) pips[i].classList.toggle('off', i >= n);
  }
  function setHero(pose) {
    if (!heroEl) return;
    var src = HERO_SRC[pose] || HERO_SRC.principal;
    if (heroEl.getAttribute('src') !== src) heroEl.setAttribute('src', src);
    heroEl.className = 'aur-hero-img pose-' + pose;
  }
  function setBar(text, amountHtml) {
    barText.textContent = text;
    barAmount.innerHTML = amountHtml || '';
  }
  function countUp(el, toCents, durMs, prefix) {
    var start = performance.now();
    var from = 0;
    function step(now) {
      var t = Math.min(1, (now - start) / Math.max(1, durMs));
      var eased = 1 - Math.pow(1 - t, 3);
      var v = Math.round(from + (toCents - from) * eased);
      el.textContent = (prefix || '') + money(v);
      if (t < 1) requestAnimationFrame(step);
      else el.textContent = (prefix || '') + money(toCents);
    }
    requestAnimationFrame(step);
  }
  function resetPanelBase() {
    setMult(1, false);
    setOrbs(0);
    setCascade(0);
    noteEl.textContent = 'Recogé los orbes en cascada para elevar tus premios.';
  }
  function resetPanelBonus() {
    var m = state.bonus ? Math.max(1, state.bonus.mult) : 1;
    setMult(m, false);
    setOrbs(0);
    setCascade(0);
    noteEl.textContent = 'El poder del amanecer multiplica cada premio.';
  }

  /* ---------------- UI general ---------------- */
  function totalBetNow() { return state.bonus ? state.bonus.betCents : state.betCents; }
  function setBuyEnabled(enabled) {
    if (btnBuy) {
      btnBuy.disabled = !enabled;
      btnBuy.classList.toggle('is-disabled', !enabled);
      btnBuy.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    }
  }
  function updateUI() {
    var inBonus = !!state.bonus;
    appEl.classList.toggle('is-bonus', inBonus);
    appEl.style.setProperty('--aur-k', String(animK()));
    // saldo
    for (var i = 0; i < balanceEls.length; i++) {
      balanceEls[i].textContent = money(state.balanceCents);
      balanceEls[i].dataset.balanceCents = String(state.balanceCents);
    }
    // apuesta
    var bet = totalBetNow();
    for (var j = 0; j < betEls.length; j++) betEls[j].textContent = money(bet);
    btnMinus.disabled = btnPlus.disabled = inBonus || state.spinning || !!state.auto;
    btnMinus.classList.toggle('is-disabled', btnMinus.disabled);
    btnPlus.classList.toggle('is-disabled', btnPlus.disabled);
    btnMinus.setAttribute('aria-disabled', btnMinus.disabled ? 'true' : 'false');
    btnPlus.setAttribute('aria-disabled', btnPlus.disabled ? 'true' : 'false');
    // turbo
    btnTurbo.classList.toggle('on', state.turbo);
    btnTurbo.setAttribute('aria-pressed', state.turbo ? 'true' : 'false');
    // auto
    var autoOn = !!state.auto;
    btnAuto.classList.toggle('on', autoOn);
    btnAuto.setAttribute('aria-pressed', autoOn ? 'true' : 'false');
    if (autoCountEl) {
      autoCountEl.hidden = !autoOn;
      autoCountEl.textContent = autoOn ? String(state.auto.left) : '';
    }
    if (autoLabel) autoLabel.textContent = autoOn ? 'PARAR' : 'AUTO';
    // spin
    btnSpin.disabled = state.spinning || state.busy;
    btnSpin.classList.toggle('is-spinning', state.spinning);
    btnSpin.setAttribute('aria-label', state.spinning ? 'Girando' : 'Girar');
    if (betOpenBtn) betOpenBtn.disabled = !!inBonus || !!state.spinning || !!state.busy || !!state.auto;
    spinBadge.hidden = !inBonus;
    setBuyEnabled(!inBonus && !state.spinning && !state.busy);
    // barra
    baseBar.hidden = inBonus;
    bonusBar.hidden = !inBonus;
    if (inBonus) {
      spinsLeftEl.textContent = String(state.bonus.spinsLeft);
      bonusTotalEl.textContent = money(state.bonus.totalWinCents || 0);
    }
  }
  function syncBonus(bonus) {
    state.bonus = bonus && bonus.active ? {
      active: true,
      spinsLeft: Number(bonus.spinsLeft),
      mult: Number(bonus.mult),
      betCents: Number(bonus.betCents),
      ante: !!bonus.ante,
      totalWinCents: Number(bonus.totalWinCents || 0),
      source: bonus.source || 'natural'
    } : null;
  }

  /* ---------------- animación de una tirada ---------------- */
  function shownSpinTotalCents(data, frame, lineMilliSoFar) {
    var mult = Math.max(1, frame.runningMult);
    var cents = Math.round((lineMilliSoFar * mult * data.betCents) / 1000);
    var cap = Math.max(0, data.capCents - (data.mode === 'free' ? (data.bonusTotalBeforeCents || 0) : 0));
    return Math.min(cents, cap);
  }
  async function animateSpin(data) {
    animating = true;
    var k = animK();
    var frames = data.frames || [];
    var isFree = data.mode === 'free';
    var betCents = data.betCents;
    var lineMilli = 0;

    // Panel al inicio de la tirada
    if (isFree) {
      setMult(Math.max(1, data.multBefore || 0), false);
      setOrbs(0);
      setCascade(0);
      noteEl.textContent = 'El poder del amanecer multiplica cada premio.';
    } else {
      resetPanelBase();
    }
    updateUI();
    barAmount.innerHTML = '';
    setBar(isFree ? 'TIRADA GRATIS…' : 'GIRANDO…', isFree ? '' : '<span class="aur-ghost">– ' + money(data.chargedCents) + '</span>');

    // Reparto inicial
    buildGrid(frames[0].grid, initialFalls());
    await wait(440 * k);

    for (var fi = 0; fi < frames.length; fi++) {
      var frame = frames[fi];
      var isLast = fi === frames.length - 1;
      // Orbes nuevos → multiplicador
      if (frame.droppedOrbs > 0) {
        pulseOrbs();
        setMult(Math.max(1, frame.runningMult), true);
        setOrbs(frame.orbSumSoFar);
        sfx('orb', frame.droppedOrbs);
        showFloat('+' + fmtMult(frame.droppedOrbs) + ' ORBE', 'is-orb');
        await wait(180 * k);
      }
      if (frame.wins && frame.wins.length) {
        lineMilli += frame.winMilli;
        highlightWins(frame.winCells);
        setCascade(fi + 1);
        setHero(isFree ? 'celebracion' : 'lanzando');
        var shown = shownSpinTotalCents(data, frame, lineMilli);
        sfx('cascade', fi + 1);
        if (!isFree) {
          setBar(fi === 0 ? '¡CASCADA GANADORA!' : '¡CASCADA ×' + (fi + 1) + '!', '');
          animateBarAmount(shown, Math.min(650, 420 * k + 140));
        } else {
          showFloat('+' + money(shown), 'is-win');
        }
        await wait(700 * k);
      }
      if (isLast) break;

      // Eliminar ganadores y rellenar
      var removed = {};
      var wc = frame.winCells || [];
      for (var w = 0; w < wc.length; w++) removed[wc[w]] = true;
      var nextFrame = frames[fi + 1];
      // Guardar referencia al elemento de la barra para el conteo (se recrea en cada setBar)
      popCells(wc);
      sfx('drop');
      await wait(70 * k);
      var falls = computeFalls(frame.grid, removed, nextFrame.grid);
      buildGrid(nextFrame.grid, falls);
      await wait(390 * k);
      if (!isFree) setHero('principal');
    }

    // Cierre de la tirada
    var last = frames[frames.length - 1];
    var finalGrid = last.grid.slice();
    if (data.mode === 'base') {
      if (data.scatterPayMilli > 0) sfx('scatter');
      if (data.triggered) {
        // Scatter 4+ → intro de tiradas gratis
        setBar('¡TIRADAS GRATIS!', '');
        sfx('bonus');
        showFloat('¡GUARDIANAS ×' + data.maxScatters + '!', 'is-big');
        await wait(260 * k);
        await showSplash(splashInicioEl, 2300);
        state.bonus = data.bonus;
        setHero('celebracion');
        resetPanelBonus();
        updateUI();
        setBar('¡TIRADAS GRATIS!', '');
        // --- AUTO-PLAY DEL BONUS: gira automáticamente mientras queden spins ---
        if (state.bonus && state.bonus.spinsLeft > 0) {
          runBonusAutoplay();
        }
        await wait(60);
      } else if (data.winCents > 0) {
        var big = data.winCents >= betCents * 20;
        sfx('win', big);
        setBar(data.cascadeCount > 0 ? '¡GANANCIA!' : '¡PREMIO!', '');
        animateBarAmount(data.winCents, 620 * k);
        if (data.multiplier > 1) showFloat('×' + data.multiplier + ' ORBES', 'is-orb');
        if (big) showFloat('¡GRAN PREMIO!', 'is-big');
        await wait(520 * k);
      } else {
        sfx('lose');
        setBar('SIN PREMIO · ¡SUERTE EN LA PRÓXIMA!', '');
        await wait(200 * k);
      }
      setHero('principal');
    } else {
      // Tirada gratis
      if (data.scatterPayMilli > 0) sfx('scatter');
      if (data.retrigger) {
        sfx('retrigger');
        showFloat('+' + (data.freeSpinsAwarded || RETRIGGER) + ' TIRADAS GRATIS', 'is-big');
      }
      if (data.winCents > 0) {
        sfx('win', data.winCents >= betCents * 20);
        showFloat('+' + money(data.winCents), 'is-win is-big');
        spinsLeftEl.textContent = String(data.spinsLeftAfter);
        bonusTotalEl.textContent = money(data.bonusTotalWinCents);
      } else {
        spinsLeftEl.textContent = String(data.spinsLeftAfter);
        bonusTotalEl.textContent = money(data.bonusTotalWinCents);
      }
      await wait((data.winCents > 0 ? 620 : 260) * k);
      if (data.ended) {
        // Fin del bonus: pantalla de finalización con multiplicador y ganancia reales
        var endMult = Math.max(1, Number(data.multAfter || 1));
        var endTotal = Number(data.bonusTotalWinCents || 0);
        state.bonus = null;
        setHero('principal');
        updateUI();
        resetPanelBase();
        setCascade(0);
        if (splashMultEl) splashMultEl.textContent = '×' + endMult;
        if (splashTotalEl) splashTotalEl.textContent = money(endTotal);
        if (splashSpinsEl) splashSpinsEl.textContent = FREE_SPINS + ' TIRADAS GRATIS finalizadas';
        sfx('win', true);
        await showSplash(splashFinishEl, 3200);
        if (endTotal > 0) {
          setBar('¡BONUS COMPLETADO!', '');
          animateBarAmount(endTotal, 700 * k);
        } else {
          setBar('BONUS COMPLETADO', '');
        }
        await wait(400 * k);
      } else {
        state.bonus = data.bonus;
        spinsLeftEl.textContent = String(state.bonus.spinsLeft);
        bonusTotalEl.textContent = money(state.bonus.totalWinCents || 0);
      }
    }
    // Dejar la grilla final limpia
    buildGrid(finalGrid, null);
    animating = false;
  }
  function animateBarAmount(cents, dur) {
    barAmount.innerHTML = '<span id="aur-tmp-amt"></span>';
    var el = $('aur-tmp-amt');
    if (el) countUp(el, cents, Math.max(200, dur || 500), '+');
  }
  async function showBonusIntro(count, ante) {
    if (introCountEl) introCountEl.textContent = String(count);
    if (introSubEl) introSubEl.textContent = ante ? 'Con doble oportunidad: más guardianas en camino' : 'La Guardiana del Amanecer te acompaña';
    introEl.hidden = false;
    introEl.classList.remove('is-on');
    void introEl.offsetWidth;
    introEl.classList.add('is-on');
    await wait(1500 * animK());
    introEl.classList.remove('is-on');
    await wait(240 * animK());
    introEl.hidden = true;
  }
  async function showSplash(el, holdMs) {
    if (!el) return;
    el.hidden = false;
    el.classList.remove('is-on');
    void el.offsetWidth;
    el.classList.add('is-on');
    await wait(holdMs || 2200);
    el.classList.remove('is-on');
    await wait(360);
    el.hidden = true;
  }

  /* ---------------- giro ---------------- */
  function handleError(err) {
    var msg = (err && err.message) || 'Ocurrió un error. Intentá de nuevo.';
    var data = err && err.data;
    if (data && typeof data.balanceCents === 'number') setBalance(data.balanceCents);
    if (data && 'bonus' in data) syncBonus(data.bonus);
    if (err && err.code === 'INSUFFICIENT_FUNDS') stopAutoSilent();
    showToast(msg, 'error');
    sfx('error');
    updateUI();
  }
  async function requestSpin() {
    var res = await fetch('/api/aurora/spin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ betCents: state.betCents, ante: false })
    });
    var data = null;
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) {
      var err = new Error((data && data.error && data.error.message) || 'No se pudo completar el giro.');
      err.code = data && data.error && data.error.code;
      err.data = data;
      throw err;
    }
    return data;
  }
  async function doSpin() {
    if (state.spinning) return false;
    hideToast();
    if (!state.bonus) {
      if (state.balanceCents < state.betCents) {
        showToast('Saldo insuficiente para esta apuesta.', 'error');
        stopAutoSilent();
        updateUI();
        return;
      }
    } else if (state.bonus.spinsLeft <= 0) {
      syncBonus(null);
    }
    state.spinning = true;
    if (loadingEl) loadingEl.classList.add('active');
    updateUI();
    Sound.unlock();
    sfx('spin');
    var ok = false;
    try {
      var data = await requestSpin();
      if (typeof data.balanceCents === 'number') setBalance(data.balanceCents);
      await animateSpin(data);
      // Si no hay premio, resetear el multiplicador para que no se quede visible "SIN PREMIO"
      if (data.winCents <= 0) setMult(1, false);
      syncBonus(data.bonus);
      addHistory(data);  // Agregado: guardar el giro en el historial
      if (!data.bonus) updateUI();
      ok = true;
    } catch (err) {
      animating = false;
      handleError(err);
    } finally {
      state.spinning = false;
      animating = false;
      updateUI();
    }
    return ok;
  }

  /* ---------------- auto ---------------- */
  function stopAutoSilent() { state.auto = null; }
  function stopAuto() {
    if (!state.auto) return;
    state.auto = null;
    sfx('click');
    updateUI();
  }
  async function runAuto() {
    if (state.autoRunning) return;
    state.autoRunning = true;
    try {
      while (state.auto && state.auto.left > 0) {
        if (!state.bonus && state.balanceCents < state.betCents) {
          showToast('Saldo insuficiente: se detuvo el auto.', 'error');
          state.auto = null;
          break;
        }
        state.auto.left--;
        updateUI();
        var ok = await doSpin();
        if (state.bonus) break; // el bonus toma el control con su propio autoplay
        if (!ok || !state.auto) break;
        if (state.auto.left > 0) await wait(230 * animK());
      }
    } finally {
      var done = state.auto && state.auto.left <= 0 && !state.bonus;
      state.auto = null;
      state.autoRunning = false;
      updateUI();
      if (done) showToast('Tiradas automáticas completadas.', 'info');
    }
  }

  /* ---------------- bonus autoplay (12 giros gratis automáticos) ---------------- */
  var bonusAutoRunning = false;
  async function runBonusAutoplay() {
    if (bonusAutoRunning) return;
    bonusAutoRunning = true;
    try {
      // Si hay un giro en curso (el que disparó el bonus o uno tocado a mano), esperar
      var guard = 0;
      while (state.spinning && guard++ < 400) await wait(50);
      while (state.bonus && state.bonus.spinsLeft > 0) {
        guard = 0;
        while (state.spinning && guard++ < 400) await wait(50);
        if (!state.bonus || state.bonus.spinsLeft <= 0) break;
        // Hacer un spin normal; el server decrementa spins_left y devuelve el estado actualizado
        var ok = await doSpin();
        if (!ok) {
          // Si devolvió false porque hay otro giro en curso, reintentar; si falló de verdad, cortar
          if (state.spinning) { await wait(120); continue; }
          break;
        }
        if (!state.bonus) break;
        // Pequeña pausa entre giros (más rápido si turbo está activado)
        var pause = state.turbo ? 100 : 300;
        await wait(pause);
      }
    } catch (e) {
      console.error('[aurora] error en runBonusAutoplay:', e);
    } finally {
      bonusAutoRunning = false;
    }
  }
  function startAuto(count) {
    if (state.spinning || state.busy) return;
    var n = Math.max(1, Number(count) || 10);
    state.auto = { left: n, total: n };
    hideToast();
    updateUI();
    runAuto();
  }

  /* ---------------- modales ---------------- */
  var lastFocus = null;
  function openModal(modal) {
    if (!modal) return;
    lastFocus = document.activeElement;
    closeAutoMenuOnly();
    modal.hidden = false;
    appEl.classList.add('has-modal');
    document.body.classList.add('aur-modal-open');
    var btn = modal.querySelector('.aur-bet-opt.is-active, .aur-auto-opt.is-active, .aur-mbtn, button');
    if (btn && btn.focus) { try { btn.focus({ preventScroll: true }); } catch (e) {} }
  }
  function closeModal(modal) {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if (buyModal.hidden && autoModal.hidden && betModal.hidden && infoModal.hidden) {
      appEl.classList.remove('has-modal');
      document.body.classList.remove('aur-modal-open');
    }
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus({ preventScroll: true }); } catch (e) {} }
  }
  function closeAutoMenuOnly() {}

  function openBuyModal() {
    if (state.bonus || state.spinning || state.busy) return;
    sfx('click');
    Sound.unlock();
    var bet = state.betCents;
    var cost = bet * BUY_MULT;
    if (buyCostEl) buyCostEl.innerHTML = money(cost) + ' <span class="aur-buy-per">(' + money(bet) + ' × ' + BUY_MULT + ')</span>';
    if (buyPerksEl) {
      buyPerksEl.innerHTML =
        '<li>' + FREE_SPINS + ' TIRADAS GRATIS</li>' +
        '<li>MULTIPLICADOR ACUMULADO</li>' +
        '<li>4+ GUARDIANAS = +' + RETRIGGER + ' TIRADAS</li>';
    }
    openModal(buyModal);
  }
  // Animación de compra de bonus: giro simulado en el que caen 4 guardianas
  // (scatter) antes de la pantalla de inicio de tiradas gratis.
  var GEM_TOKENS = ['cuarzo', 'zafiro', 'topacio', 'turquesa', 'corazon_rubi', 'estrella_plata', 'luna_amatista', 'sol_alba'];
  function fakeSpinTokens() {
    var pool = [];
    for (var i = 0; i < 4; i++) for (var g = 0; g < GEM_TOKENS.length; g++) pool.push(GEM_TOKENS[g]);
    for (var j = pool.length - 1; j > 0; j--) {
      var r = Math.floor(Math.random() * (j + 1));
      var tmp = pool[j]; pool[j] = pool[r]; pool[r] = tmp;
    }
    return pool.slice(0, CELLS);
  }
  async function playScatterIntro() {
    var k = animK();
    var tokens = fakeSpinTokens();
    var spots = [3, 12, 17, 24];
    clearWins();
    resetPanelBase();
    setCascade(0);
    setBar('GIRANDO…', '');
    updateUI();
    buildGrid(tokens, initialFalls());
    await wait(640 * k);
    for (var s = 0; s < spots.length; s++) {
      var idx = spots[s];
      tokens[idx] = 'guardiana';
      var falls = new Array(CELLS);
      for (var f = 0; f < CELLS; f++) falls[f] = 0;
      falls[idx] = 2.4;
      buildGrid(tokens, falls);
      sfx('scatter');
      await wait(280 * k);
    }
    highlightWins(spots);
    sfx('bonus');
    showFloat('¡GUARDIANAS ×' + spots.length + '!', 'is-big');
    setBar('¡TIRADAS GRATIS!', '');
    await wait(1000 * k);
  }

  async function confirmBuy() {
    if (state.busy) return;
    if (state.bonus) { closeModal(buyModal); return; }
    state.busy = true;
    if (buyConfirmBtn) { buyConfirmBtn.disabled = true; buyConfirmBtn.classList.add('is-busy'); }
    Sound.unlock();
    sfx('click');
    try {
      var res = await fetch('/api/aurora/buy-bonus', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ betCents: state.betCents })
      });
      var data = null;
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) {
        var err = new Error((data && data.error && data.error.message) || 'No se pudo comprar el bonus.');
        err.code = data && data.error && data.error.code;
        err.data = data;
        throw err;
      }
      closeModal(buyModal);
      stopAutoSilent();
      if (typeof data.balanceCents === 'number') setBalance(data.balanceCents);
      syncBonus(data.bonus);
      sfx('buy');
      state.busy = false;
      if (buyConfirmBtn) { buyConfirmBtn.disabled = false; buyConfirmBtn.classList.remove('is-busy'); }
      // Entrar en modo bonus: primero caen las 4 guardianas, después la pantalla de inicio
      state.spinning = true;
      setHero('lanzando');
      updateUI();
      await playScatterIntro();
      setHero('celebracion');
      await showSplash(splashInicioEl, 2300);
      setHero('celebracion');
      resetPanelBonus();
      buildGrid(showcaseGrid(), null);
      setBar('¡TIRADAS GRATIS!', '');
      state.spinning = false;
      if (loadingEl) loadingEl.classList.remove('active');
      updateUI();
      // Auto-play del bonus comprado
      if (state.bonus && state.bonus.spinsLeft > 0) runBonusAutoplay();
      return;
    } catch (err) {
      handleError(err);
      if (err.code === 'BONUS_ACTIVE') {
        closeModal(buyModal);
        if (err.data && err.data.bonus) syncBonus(err.data.bonus);
      }
    } finally {
      state.busy = false;
      if (buyConfirmBtn) { buyConfirmBtn.disabled = false; buyConfirmBtn.classList.remove('is-busy'); }
      updateUI();
    }
  }

  function setSelectedAuto(n) {
    state.selectedAuto = n;
    autoOptBtns.forEach(function (b) { b.classList.toggle('is-active', Number(b.dataset.auto) === n); b.setAttribute('aria-pressed', Number(b.dataset.auto) === n ? 'true' : 'false'); });
  }
  function openAutoModal() {
    if (state.spinning || state.busy) return;
    sfx('click');
    closeModal(buyModal);
    setSelectedAuto(state.selectedAuto || 25);
    if (autoTurboChk) autoTurboChk.checked = state.turbo;
    openModal(autoModal);
  }
  function confirmAuto() {
    if (autoTurboChk) setTurbo(autoTurboChk.checked, true);
    var n = state.selectedAuto || 25;
    closeModal(autoModal);
    startAuto(n);
  }

  /* ---------------- modal de apuesta ---------------- */
  function pickBet(cents) {
    if (state.bonus || state.spinning || state.busy || state.auto) return;
    state.betCents = clampBet(cents);
    saveBet();
    sfx('click');
    updateUI();
    closeModal(betModal);
  }
  function formatBetCents(cents) {
  // Formatea solo el número sin símbolo de moneda
  // Usa el formato es-AR sin la parte de moneda para que sea solo el número
  const fm = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return fm.format(cents / 100);
}

function buildBetOptions() {
    if (!betOptsEl) return;
    betOptsEl.textContent = '';
    BET_STEPS.forEach(function (v) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'aur-bet-opt';
      b.setAttribute('data-bet', String(v));
      b.setAttribute('aria-pressed', 'false');
      b.textContent = formatBetCents(v);
      b.addEventListener('click', function () { pickBet(v); });
      betOptsEl.appendChild(b);
    });
  }
  function openBetModal() {
    if (state.bonus || state.spinning || state.busy || state.auto) return;
    sfx('click');
    Sound.unlock();
    buildBetOptions();
    var opts = betOptsEl ? betOptsEl.children : [];
    for (var i = 0; i < opts.length; i++) {
      var on = Number(opts[i].getAttribute('data-bet')) === state.betCents;
      opts[i].classList.toggle('is-active', on);
      opts[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (betNoteEl) betNoteEl.textContent = 'Apuesta actual: ' + money(state.betCents);
    openModal(betModal);
  }

  /* ---------------- modal de información / tabla de pagos ---------------- */
  // Pagos en milésimas de la apuesta (1000 = ×1), igual que src/aurora-reina.mjs.
  var PAYTABLE = [
    { id: 'sol_alba', name: 'Sol del alba', img: 'sol.png', pays: { 8: 927, 10: 3861, 12: 9266 } },
    { id: 'luna_amatista', name: 'Luna de amatista', img: 'luna.png', pays: { 8: 463, 10: 1544, 12: 3861 } },
    { id: 'estrella_plata', name: 'Estrella de plata', img: 'estrella.png', pays: { 8: 309, 10: 927, 12: 2316 } },
    { id: 'corazon_rubi', name: 'Corazón de rubí', img: 'corazon.png', pays: { 8: 185, 10: 618, 12: 1544 } },
    { id: 'turquesa', name: 'Turquesa', img: 'turquesa.png', pays: { 8: 124, 10: 309, 12: 772 } },
    { id: 'topacio', name: 'Topacio', img: 'topacio.png', pays: { 8: 93, 10: 232, 12: 618 } },
    { id: 'zafiro', name: 'Zafiro', img: 'zafiro.png', pays: { 8: 77, 10: 193, 12: 463 } },
    { id: 'cuarzo', name: 'Cuarzo', img: 'cuarzo.png', pays: { 8: 62, 10: 154, 12: 386 } }
  ];
  var SCATTER_PAYS = { 4: 309, 5: 772, 6: 2316 };
  function payMoney(milli, bet) { return money(Math.max(0, Math.round((milli * bet) / 1000))); }
  function buildInfo() {
    var bet = state.betCents;
    if (payGridEl) {
      var html = '';
      PAYTABLE.forEach(function (s) {
        html +=
          '<div class="aur-pay-card">' +
            '<img class="aur-pay-img" src="/public/aurora/cut/' + s.img + '" alt="' + s.name + '" draggable="false" />' +
            '<ul class="aur-pay-list">' +
              '<li><span>12+</span><b>' + payMoney(s.pays[12], bet) + '</b></li>' +
              '<li><span>10-11</span><b>' + payMoney(s.pays[10], bet) + '</b></li>' +
              '<li><span>8-9</span><b>' + payMoney(s.pays[8], bet) + '</b></li>' +
            '</ul>' +
          '</div>';
      });
      payGridEl.innerHTML = html;
    }
    if (scatterPaysEl) {
      scatterPaysEl.innerHTML =
        '<span><i>6</i><b>' + payMoney(SCATTER_PAYS[6], bet) + '</b></span>' +
        '<span><i>5</i><b>' + payMoney(SCATTER_PAYS[5], bet) + '</b></span>' +
        '<span><i>4</i><b>' + payMoney(SCATTER_PAYS[4], bet) + '</b></span>';
    }
  }
  function openInfoModal() {
    sfx('click');
    Sound.unlock();
    buildInfo();
    openModal(infoModal);
  }

  /* ---------------- apuesta / turbo ---------------- */
  function setTurbo(v, silent) {
    state.turbo = !!v;
    saveBool(LS.turbo, state.turbo);
    if (!silent) sfx('click');
    updateUI();
  }
  function stepBet(dir) {
    if (state.bonus || state.spinning || state.auto) return;
    var cur = state.betCents;
    var next = cur;
    if (dir > 0) {
      next = MAX_BET;
      for (var i = 0; i < BET_STEPS.length; i++) { if (BET_STEPS[i] > cur) { next = BET_STEPS[i]; break; } }
    } else {
      next = MIN_BET;
      for (var j = BET_STEPS.length - 1; j >= 0; j--) { if (BET_STEPS[j] < cur) { next = BET_STEPS[j]; break; } }
    }
    if (next === cur) return;
    state.betCents = clampBet(next);
    saveBet();
    sfx('click');
    updateUI();
  }

  /* ---------------- grilla de muestra (sin tirada) ---------------- */
  function showcaseGrid() {
    return [
      'luna_amatista', 'cuarzo', 'topacio', 'zafiro', 'sol_alba', 'corazon_rubi',
      'zafiro', 'guardiana', 'turquesa', 'cuarzo', 'estrella_plata', 'luna_amatista',
      'topacio', 'corazon_rubi', 'estrella_plata', 'orbe:5', 'cuarzo', 'sol_alba',
      'turquesa', 'sol_alba', 'luna_amatista', 'turquesa', 'guardiana', 'zafiro',
      'corazon_rubi', 'topacio', 'cuarzo', 'estrella_plata', 'luna_amatista', 'topacio'
    ];
  }

  /* ---------------- sincronización con el servidor ---------------- */
  async function refreshState(silent) {
    if (state.spinning || state.busy || animating) return;
    try {
      var res = await fetch('/api/aurora/state', { headers: { 'Accept': 'application/json' }, cache: 'no-store' });
      if (!res.ok) return;
      var data = await res.json();
      var changedBonus = JSON.stringify(state.bonus || null) !== JSON.stringify(data.bonus || null);
      // Solo setear balance del server si no hay uno guardado en localStorage
      // (evita que el server con balance demo 0 borre el balance real del usuario)
      var hasSavedBalance = localStorage.getItem(savedStateKey) !== null;
      if (typeof data.balanceCents === 'number' && !hasSavedBalance) setBalance(data.balanceCents);
      syncBonus(data.bonus);
      if (changedBonus) {
        if (state.bonus) { setHero('celebracion'); resetPanelBonus(); } else { setHero('principal'); resetPanelBase(); }
      }
      updateUI();
    } catch (e) { if (!silent) { /* silencioso */ } }
  }

  /* ---------------- eventos ---------------- */
  // Para que el botón GIRAR funcione con clicks simples y toque.
// Uso Pointer Events para funcionar con mouse y dedo, y evitar que la capa
// decorativa intercepte el puntero (ya tiene pointer-events: none en ::before/::after).

// Click simple en el botón GIRAR: un giro.
// Usa Pointer Events para funcionar con mouse y dedo.

btnSpin.addEventListener('click', function (ev) {
  if (state.spinning || state.bonus || state.busy || state.auto) return;
  ev.preventDefault();
  Sound.unlock();
  doSpin();
});
  btnMinus.addEventListener('click', function () { stepBet(-1); });
  btnPlus.addEventListener('click', function () { stepBet(1); });
  btnTurbo.addEventListener('click', function () { setTurbo(!state.turbo); });
  btnAuto.addEventListener('click', function () {
    if (state.auto) { stopAuto(); return; }
    openAutoModal();
  });
  btnBuy.addEventListener('click', openBuyModal);
  if (betOpenBtn) betOpenBtn.addEventListener('click', openBetModal);
  if (infoBtn) infoBtn.addEventListener('click', openInfoModal);
  if (infoModal) {
    $('aur-info-close').addEventListener('click', function () { sfx('click'); closeModal(infoModal); });
    $('aur-info-cancel').addEventListener('click', function () { sfx('click'); closeModal(infoModal); });
    infoModal.addEventListener('click', function (ev) { if (ev.target === infoModal) closeModal(infoModal); });
  }
  $('aur-bet-close').addEventListener('click', function () { sfx('click'); closeModal(betModal); });
  $('aur-bet-cancel').addEventListener('click', function () { sfx('click'); closeModal(betModal); });
  betModal.addEventListener('click', function (ev) { if (ev.target === betModal) closeModal(betModal); });
  $('aur-buy-close').addEventListener('click', function () { sfx('click'); closeModal(buyModal); });
  $('aur-buy-cancel').addEventListener('click', function () { sfx('click'); closeModal(buyModal); });
  buyConfirmBtn.addEventListener('click', confirmBuy);
  buyModal.addEventListener('click', function (ev) { if (ev.target === buyModal) closeModal(buyModal); });
  $('aur-auto-close').addEventListener('click', function () { sfx('click'); closeModal(autoModal); });
  $('aur-auto-cancel').addEventListener('click', function () { sfx('click'); closeModal(autoModal); });
  $('aur-auto-confirm').addEventListener('click', function () { sfx('click'); confirmAuto(); });
  autoModal.addEventListener('click', function (ev) { if (ev.target === autoModal) closeModal(autoModal); });
  autoOptBtns.forEach(function (b) {
    b.addEventListener('click', function () { sfx('click'); setSelectedAuto(Number(b.dataset.auto)); });
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      if (!buyModal.hidden) { closeModal(buyModal); return; }
      if (!infoModal.hidden) { closeModal(infoModal); return; }
      if (!betModal.hidden) { closeModal(betModal); return; }
      if (!autoModal.hidden) { closeModal(autoModal); return; }
      if (state.auto) stopAuto();
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refreshState(true);
  });

  /* ---------------- init ---------------- */
  function init() {
    // Logo del título: si existe el PNG, reemplaza el texto (topbar y banda móvil)
    try {
      var logoProbe = new Image();
      logoProbe.onload = function () {
        var els = document.querySelectorAll('.aur-title-text, .aur-hero-title');
        for (var li = 0; li < els.length; li++) els[li].classList.add('has-logo');
      };
      logoProbe.src = '/public/aurora/logo-titulo.png';
    } catch (e) {}
    // Precargar las poses de Aurora para que el cambio al ganar (lanzando /
    // celebracion) no provoque un flash ni saltos de layout.
    Object.keys(HERO_SRC).forEach(function (k) {
      try { var im = new Image(); im.decoding = 'async'; im.src = HERO_SRC[k]; } catch (e) {}
    });
    // Grilla de muestra
    var tokens = showcaseGrid();
    if (state.bonus) {
      // En bonus, mostrar algún orbe extra para ambientar
      tokens = tokens.slice();
      tokens[4] = 'orbe:8';
      tokens[10] = 'orbe:3';
      tokens[20] = 'orbe:10';
      tokens[7] = 'guardiana';
      tokens[22] = 'guardiana';
      setHero('celebracion');
      resetPanelBonus();
      spinsLeftEl.textContent = String(state.bonus.spinsLeft);
      bonusTotalEl.textContent = money(state.bonus.totalWinCents || 0);
    } else {
      setHero('principal');
      resetPanelBase();
    }
    buildGrid(tokens, null);
    setCascade(0);
    updateUI();
    setBalance(state.balanceCents);
    // Sonido: reflejar preferencia guardada
    updateUI();
    refreshState(true);
    // Si la página se recargó en medio de un bonus, retomar el autoplay solo
    if (state.bonus && state.bonus.spinsLeft > 0) {
      setTimeout(function () {
        if (state.bonus && state.bonus.spinsLeft > 0) runBonusAutoplay();
      }, 600);
    }
  }
  init();
  // Exponer hooks mínimos para verificación (no afectan el juego).
  window.__aurora = {
    state: state,
    spin: doSpin,
    refresh: refreshState,
    sound: Sound
  };
})();
