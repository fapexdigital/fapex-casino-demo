/* =========================================================================
   Ruleta Europea 3D · motor v2 reutilizable (WebGL2 + WebAudio, sin dependencias)
   Expone window.RuletaV2Wheel.create(canvas, { background: false }) →
     { spinTo(number, { quick }), estado(), setMuted(), toggleMuted(), isMuted(),
       ensureAudio(), uiClick(), pause(), step(), advance(), resize(), destroy() }
   Si WebGL2 no está disponible o falla la compilación, create() devuelve null
   y la página puede seguir usando su rueda SVG de respaldo.
   ========================================================================= */
(function () {
'use strict';
window.RuletaV2Wheel = {
  create: function create(canvas, options) {
    options = options || {};
    const BG = options.background !== false;
/* =========================================================================
   RULETA EUROPEA 3D · v2
   Render propio con WebGL2 (sin librerías ni CDN). Toda la geometría, las
   texturas procedurales de madera/fieltro y el atlas de números se generan
   acá mismo. Coordenadas: X derecha, Y arriba, Z hacia la cámara.
   ========================================================================= */

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOutCubic = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
/* Curva C2 (derivada y segunda derivada continuas) para rampas de velocidad. */
const smoother = t => { t = clamp(t, 0, 1); return t * t * t * (t * (t * 6 - 15) + 10); };

/* Perfil de velocidad angular de la bola en el surco durante el giro:
   arranque gradual (0.95 s) → velocidad estable (hasta 1.55 s) → desaceleración
   progresiva hasta Torb. Es una función suave y determinística de t, con
   derivada continua: no hay saltos ni variaciones aleatorias de velocidad. */
const ORBIT_PEAK_W = 14.5, ORBIT_DROP_W = 5.2, ORBIT_RAMP_UP = 0.95, ORBIT_DECEL_AT = 1.55;
function orbitBallOmega(t, w0) {
  const up = smoother(t / ORBIT_RAMP_UP);
  const down = smoother((t - ORBIT_DECEL_AT) / (3.35 - ORBIT_DECEL_AT));
  return w0 + (ORBIT_PEAK_W - w0) * up - (ORBIT_PEAK_W - ORBIT_DROP_W) * down;
}

/* Orden real de la ruleta europea (horario, empezando por el 0). */
const NUMBERS = [0,32,15,19,4,21,2,25,17,34,6,27,13,36,11,30,8,23,10,5,24,16,33,1,20,14,31,9,22,18,29,7,28,12,35,3,26];
const RED_NUMBERS = new Set([1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36]);
const POCKET_STEP = TAU / 37;
const POCKET_BASE = 130 * DEG;       // posición del 0 con rotor en 0 (arriba-derecha, como el video)
const SEAM_OFFSET = Math.PI / 8;     // los diamantes caen a 22,5° + k·45° (centro de cada panel)
const DIAMOND_COUNT = 8;
/* Áreas medidas en la imagen de referencia: 113–132 px² (±8%). Como el área
   escala con el cuadrado del lado, variamos el tamaño lineal ±4% por diamante. */
const DIAMOND_SCALE = [1.03, 0.97, 1.01, 0.96, 1.04, 0.98, 1.02, 0.965];
/* Los 8 diamantes van SOBRE EL ARO DE MADERA entre los números y el surco negro,
   centrados a mitad de camino entre el borde exterior de los números (0.638) y
   el borde interior de la pista negra (0.817): radio medio 0.7275. Alternan
   orientación: radiales (pares) y tangentes al aro (impares), y siguen la
   misma pendiente cónica que el anillo de números. */
const DIAMOND_RADIUS = 0.7275;
const DIAMOND_BASE_H = 0.0032;
const DIAMOND_APEX_H = 0.0165;

/* Medidas principales de la rueda (radio exterior de referencia = 1). */
/* Un solo cono para el anillo de números Y el aro de madera con diamantes:
   misma pendiente (0.35 → 19,3°) y continuidad exacta en la unión (r ≈ 0.64).
   y(r) = yIn + (r - rIn) · slope  para 0.425 ≤ r ≤ 0.817. */
const RING_SLOPE = 0.35;
const G = {
  /* Radio interior del anillo de números agrandado ~15% (0.369 → 0.425). */
  rIn: 0.425, rOut: 0.632,
  yIn: 0.122, yOut: 0.122 + (0.632 - 0.425) * RING_SLOPE, slope: RING_SLOPE,
  trackR: 0.847,
};
const BALL_R = 0.028;
/* Radio de la órbita de la bola dentro del surco (lado interior, junto al aro
   de madera). Los diamantes se montan de modo que su borde exterior quede
   exactamente a TRACK_R_POS - BALL_R = 0.819: la bola los toca al pasar. */
const TRACK_R_POS = 0.847;
const R_REST = 0.548;
/* Sentidos vistos desde arriba: la rueda/rotor gira HORARIO (t decreciente) y
   la pelota gira ANTIHORARIO (t creciente), siempre en oposición. */
const IDLE_ROTOR_W = -0.17;  // rad/s (horario)
const IDLE_BALL_W = 1.25;    // rad/s (antihorario)

/* Pista de la bola (surco oscuro) entre el aro de madera con diamantes (0.817)
   y el bowl exterior (0.946). El piso queda a ~0.015 del nivel de los aros:
   se lee como canal pero no como túnel. */
/* Orden de anillos (de adentro hacia afuera):
   cono 0.142–0.421 | números 0.425–0.632 | riel 0.638 |
   ARO DE MADERA con diamantes 0.646–0.817 | riel 0.817 |
   SURCO NEGRO de la bola 0.817–0.946 | riel 0.946 | bowl de madera 0.946–1.092.
   El surco es poco profundo: piso 0.2435, a ~0.015 del nivel del aro. */
const TRACK_PROFILE = [
  [0.817, 0.2590], [0.826, 0.2525], [0.842, 0.2470], [0.864, 0.2440], [0.884, 0.2435],
  [0.904, 0.2450], [0.922, 0.2500], [0.936, 0.2560], [0.946, 0.2610],
];
const CONE_PROFILE = [
  [0.142, 0.183], [0.165, 0.178], [0.215, 0.168], [0.280, 0.154], [0.340, 0.140], [0.390, 0.128], [0.421, 0.122],
];
const BOWL_PROFILE = [
  [0.946, 0.2590], [0.954, 0.2710], [0.966, 0.2800], [0.988, 0.2850], [1.010, 0.2860], [1.040, 0.2835],
  [1.062, 0.2720], [1.080, 0.2520], [1.090, 0.2240], [1.092, 0.1900], [1.090, 0.1600], [1.082, 0.1200],
  [1.070, 0.0880], [1.056, 0.0700],
];
const BASE_PROFILE = [
  [0.955, 0.072], [1.060, 0.072], [1.085, 0.064], [1.100, 0.048], [1.104, 0.028], [1.100, 0.010], [1.085, 0.0],
];
/* Aro de madera con diamantes: continúa exactamente el plano del anillo de
   números (mismo cono) desde r=0.642 hasta r=0.817. */
const RING_PROFILE = [
  [0.642, 0.122 + (0.642 - 0.425) * RING_SLOPE], [0.660, 0.122 + (0.660 - 0.425) * RING_SLOPE],
  [0.700, 0.122 + (0.700 - 0.425) * RING_SLOPE], [0.750, 0.122 + (0.750 - 0.425) * RING_SLOPE],
  [0.790, 0.122 + (0.790 - 0.425) * RING_SLOPE], [0.810, 0.122 + (0.810 - 0.425) * RING_SLOPE],
  [0.817, 0.122 + (0.817 - 0.425) * RING_SLOPE],
];
const TURRET_TOP = [
  /* punta, perilla y platillo superior */
  [0.0010, 0.646], [0.0035, 0.634], [0.008, 0.622], [0.016, 0.612], [0.026, 0.604], [0.031, 0.595],
  [0.026, 0.587], [0.016, 0.581], [0.014, 0.574],
  [0.022, 0.571], [0.044, 0.570], [0.062, 0.565], [0.072, 0.557], [0.071, 0.548], [0.059, 0.543], [0.045, 0.541], [0.040, 0.538],
  /* cuerpo tipo copa / urna */
  [0.048, 0.530], [0.070, 0.514], [0.090, 0.490], [0.102, 0.460], [0.104, 0.433], [0.099, 0.406], [0.088, 0.382],
  [0.071, 0.362], [0.054, 0.347], [0.041, 0.338],
  /* cuello, collar, cúpula y apoyo sobre el tambor acanalado */
  [0.033, 0.331], [0.031, 0.321], [0.037, 0.318],
  [0.050, 0.322], [0.072, 0.319], [0.100, 0.313], [0.126, 0.303], [0.140, 0.293], [0.146, 0.284], [0.140, 0.279], [0.128, 0.276],
];
const TURRET_FLANGE = [
  [0.126, 0.200], [0.144, 0.199], [0.158, 0.194], [0.166, 0.185], [0.168, 0.174],
  [0.162, 0.164], [0.148, 0.158], [0.126, 0.158],
];

function pocketAngle(i) { return POCKET_BASE - i * POCKET_STEP; }
function colorIdOfNumber(n) { return n === 0 ? 2 : (RED_NUMBERS.has(n) ? 0 : 1); }
function colorKeyOfNumber(n) { return n === 0 ? 'green' : (RED_NUMBERS.has(n) ? 'red' : 'black'); }
function colorNameOfNumber(n) { return n === 0 ? 'Verde' : (RED_NUMBERS.has(n) ? 'Rojo' : 'Negro'); }

function sampleProfile(profile, r) {
  if (r <= profile[0][0]) return profile[0][1];
  for (let i = 0; i < profile.length - 1; i++) {
    const a = profile[i], b = profile[i + 1];
    if (r <= b[0]) {
      const t = (r - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return lerp(a[1], b[1], t);
    }
  }
  return profile[profile.length - 1][1];
}
/* Superficie del cono único números + aro de diamantes (válida hasta 0.817). */
function coneSurfaceY(r) { return G.yIn + (r - G.rIn) * G.slope; }
function surfaceYAt(r) {
  if (r >= 0.817) return sampleProfile(TRACK_PROFILE, Math.min(r, 0.946));
  if (r >= G.rIn) return coneSurfaceY(r);
  return sampleProfile(CONE_PROFILE, r);
}
function bowlTopY(r) { return sampleProfile(BOWL_PROFILE, r); }

/* Claves de la caída: radio y saltitos (0..1). */
const DROP_R = [
  [0, 0.847], [0.10, 0.845], [0.18, 0.832], [0.26, 0.812], [0.34, 0.790], [0.42, 0.752],
  [0.50, 0.724], [0.60, 0.682], [0.70, 0.634], [0.80, 0.598], [0.89, 0.568], [0.95, 0.553], [1, 0.548],
];
const DROP_HOP = [
  [0, 0.0], [0.08, 0.003], [0.16, 0.026], [0.24, 0.0], [0.32, 0.036], [0.39, 0.0],
  [0.47, 0.030], [0.54, 0.0], [0.63, 0.020], [0.70, 0.0], [0.80, 0.012], [0.86, 0.0],
  [0.92, 0.005], [0.96, 0.0], [1, 0.0],
];
function sampleKeys(keys, u) {
  u = clamp(u, 0, 1);
  let i = 0;
  while (i < keys.length - 2 && u > keys[i + 1][0]) i++;
  const p0 = keys[Math.max(0, i - 1)], p1 = keys[i], p2 = keys[i + 1], p3 = keys[Math.min(keys.length - 1, i + 2)];
  const h = p2[0] - p1[0];
  const t = clamp((u - p1[0]) / h, 0, 1);
  const m1 = i > 0 ? (p2[1] - p0[1]) / (p2[0] - p0[0]) : (p2[1] - p1[1]) / h;
  const m2 = i + 2 < keys.length ? (p3[1] - p1[1]) / (p3[0] - p1[0]) : (p2[1] - p1[1]) / h;
  const t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * p1[1] + (t3 - 2 * t2 + t) * h * m1 + (-2 * t3 + 3 * t2) * p2[1] + (t3 - t2) * h * m2;
}

/* ============================ MATRICES ==================================== */
function m4identity() { return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]); }
function m4mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}
function m4translation(x, y, z) { const o = m4identity(); o[12] = x; o[13] = y; o[14] = z; return o; }
function m4rotationY(a) { const c = Math.cos(a), s = Math.sin(a), o = m4identity(); o[0] = c; o[2] = -s; o[8] = s; o[10] = c; return o; }
function m4scaling(s) { const o = m4identity(); o[0] = s; o[5] = s; o[10] = s; return o; }
function m4scaling3(x, y, z) { const o = m4identity(); o[0] = x; o[5] = y; o[10] = z; return o; }
function m4perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return new Float32Array([f / aspect,0,0,0, 0,f,0,0, 0,0,(far + near) * nf,-1, 0,0,2 * far * near * nf,0]);
}
function m4lookAt(eye, target, up) {
  let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  let l = Math.hypot(zx, zy, zz); zx /= l; zy /= l; zz /= l;
  let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
  l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  return new Float32Array([
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye[0] + xy * eye[1] + xz * eye[2]), -(yx * eye[0] + yy * eye[1] + yz * eye[2]), -(zx * eye[0] + zy * eye[1] + zz * eye[2]), 1,
  ]);
}
function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

/* ============================ GEOMETRÍA =================================== */
class MeshBuilder {
  constructor() { this.data = []; this.count = 0; }
  v(p, n, uv, info) {
    uv = uv || ZERO2; info = info || ZERO4;
    this.data.push(p[0], p[1], p[2], n[0], n[1], n[2], uv[0], uv[1], info[0], info[1], info[2], info[3]);
    this.count++;
  }
  tri(a, b, c) { this.v(a.p, a.n, a.uv, a.info); this.v(b.p, b.n, b.uv, b.info); this.v(c.p, c.n, c.uv, c.info); }
  quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); }
  build(gl) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(this.data), gl.STATIC_DRAW);
    const stride = 12 * 4;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 24);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 32);
    gl.bindVertexArray(null);
    return { vao, count: this.count, vbo };
  }
}
const ZERO2 = [0, 0];
const ZERO4 = [0, 0, 0, 0];

function addLathe(mb, profile, segs, opts) {
  opts = opts || {};
  const m = profile.length, n2 = [];
  for (let j = 0; j < m; j++) {
    const a = profile[Math.max(0, j - 1)], b = profile[Math.min(m - 1, j + 1)];
    let dr = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dr, dy) || 1;
    let nr = -dy / l, ny = dr / l;
    if (opts.flip) { nr = -nr; ny = -ny; }
    n2.push([nr, ny]);
  }
  const info = opts.info || ZERO4;
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs * TAU, t1 = (i + 1) / segs * TAU;
    const s0 = Math.sin(t0), c0 = Math.cos(t0), s1 = Math.sin(t1), c1 = Math.cos(t1);
    for (let j = 0; j < m - 1; j++) {
      const mk = (t, st, ct, jj) => {
        const r = profile[jj][0], y = profile[jj][1], nr = n2[jj][0], ny = n2[jj][1];
        return {
          p: [r * st, y, r * ct], n: [nr * st, ny, nr * ct],
          uv: [t / TAU, jj / (m - 1)], info: typeof info === 'function' ? info(t, jj / (m - 1)) : info,
        };
      };
      mb.quad(mk(t0, s0, c0, j), mk(t1, s1, c1, j), mk(t1, s1, c1, j + 1), mk(t0, s0, c0, j + 1));
    }
  }
}

function addTorus(mb, R, y0, tube, segs, tubeSegs, info) {
  info = info || ZERO4;
  for (let i = 0; i < segs; i++) {
    const t0 = i / segs * TAU, t1 = (i + 1) / segs * TAU;
    for (let j = 0; j < tubeSegs; j++) {
      const a0 = j / tubeSegs * TAU, a1 = (j + 1) / tubeSegs * TAU;
      const mk = (t, a) => {
        const st = Math.sin(t), ct = Math.cos(t), ca = Math.cos(a), sa = Math.sin(a);
        const rr = R + tube * ca;
        return { p: [rr * st, y0 + tube * sa, rr * ct], n: [ca * st, sa, ca * ct], uv: [t / TAU, j / tubeSegs], info };
      };
      mb.quad(mk(t0, a0), mk(t1, a0), mk(t1, a1), mk(t0, a1));
    }
  }
}

function vsub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function vcross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function vdot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function vnorm(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }

/* Triángulo plano con normal orientada (hacia arriba o hacia afuera). */
function pushFlatTri(mb, A, B, C, info, mode, outwardRef) {
  let n = vnorm(vcross(vsub(B, A), vsub(C, A)));
  if (mode === 'up') { if (n[1] < 0) n = [-n[0], -n[1], -n[2]]; }
  else if (mode === 'out' && outwardRef) { if (vdot(n, outwardRef) < 0) n = [-n[0], -n[1], -n[2]]; }
  mb.v(A, n, ZERO2, info); mb.v(B, n, ZERO2, info); mb.v(C, n, ZERO2, info);
}

function buildPockets(mb) {
  const N_ANG = 4, N_RAD = 5;
  const sinS = G.slope, inv = 1 / Math.hypot(sinS, 1);
  for (let i = 0; i < 37; i++) {
    const num = NUMBERS[i], cid = colorIdOfNumber(num), a0 = pocketAngle(i);
    const mk = (u, v) => {
      const t = a0 + u * POCKET_STEP;
      const r = lerp(G.rIn, G.rOut, v), y = lerp(G.yIn, G.yOut, v);
      const st = Math.sin(t), ct = Math.cos(t);
      return {
        p: [r * st, y, r * ct],
        n: [(-sinS * st) * inv, inv, (-sinS * ct) * inv],
        uv: [u, v], info: [num, cid, 0, 0],
      };
    };
    for (let a = 0; a < N_ANG; a++) {
      const u0 = -0.5 + a / N_ANG, u1 = -0.5 + (a + 1) / N_ANG;
      for (let k = 0; k < N_RAD; k++) {
        const v0 = k / N_RAD, v1 = (k + 1) / N_RAD;
        mb.quad(mk(u0, v0), mk(u1, v0), mk(u1, v1), mk(u0, v1));
      }
    }
  }
}

function buildSeparators(mb) {
  const hw = 0.0033, hh = 0.0090, radSegs = 6;
  const prof = [[-hw, 0.0002], [-hw * 0.58, hh * 0.70], [0, hh], [hw * 0.58, hh * 0.70], [hw, 0.0002]];
  const pn = [];
  for (let j = 0; j < prof.length; j++) {
    const a = prof[Math.max(0, j - 1)], b = prof[Math.min(prof.length - 1, j + 1)];
    const ds = b[0] - a[0], dh = b[1] - a[1], l = Math.hypot(ds, dh) || 1;
    pn.push([-dh / l, ds / l]);
  }
  const r0 = G.rIn + 0.003, r1 = G.rOut - 0.003;
  for (let b = 0; b < 37; b++) {
    const a = POCKET_BASE - (b + 0.5) * POCKET_STEP;
    const eT = [Math.cos(a), 0, -Math.sin(a)];
    const sn = Math.sin(a), cs = Math.cos(a);
    const mk = (ri, pj) => {
      const r = lerp(r0, r1, ri / radSegs), s = prof[pj][0], h = prof[pj][1];
      const yBase = G.yIn + (r - G.rIn) * G.slope + 0.0004;
      return {
        p: [r * sn + eT[0] * s, yBase + h, r * cs + eT[2] * s],
        n: vnorm([eT[0] * pn[pj][0], pn[pj][1], eT[2] * pn[pj][0]]),
        uv: [ri / radSegs, pj / 4], info: [ri, pj, 0, 0],
      };
    };
    for (let i = 0; i < radSegs; i++) for (let j = 0; j < prof.length - 1; j++) {
      mb.quad(mk(i, j), mk(i + 1, j), mk(i + 1, j + 1), mk(i, j + 1));
    }
  }
}

/* 8 diamantes de plata apoyados sobre el aro de MADERA (r ≈ 0.728), entre el
   anillo de números y el surco negro. Ángulos: 22,5° + 45°·k (horario desde
   arriba). Orientación alternada: k par = radial (apunta al centro),
   k impar = tangente al aro (sigue la curva). Tamaño ±4% lineal (±8% área). */
function addDiamondSystems(baseMb, gemMb) {
  const LOW6 = 0.78;
  const outline = (L, W) => [[L, 0], [0.42 * L, LOW6 * W], [-0.42 * L, LOW6 * W], [-L, 0], [-0.42 * L, -LOW6 * W], [0.42 * L, -LOW6 * W]];
  const R0 = DIAMOND_RADIUS;   // centro del aro de madera (0.7275)
  for (let k = 0; k < DIAMOND_COUNT; k++) {
    const t = SEAM_OFFSET + k * Math.PI / 4;
    const s = DIAMOND_SCALE[k];
    const tangential = (k % 2 === 1);
    /* Medidas del rombo (escaladas ±4% lineal ≈ ±8% de área) */
    const Lb = 0.050 * s, Wb = 0.0190 * s;
    const Lg = 0.047 * s, Wg = 0.0160 * s;
    const eR = [Math.sin(t), 0, Math.cos(t)];   // radial hacia afuera
    const eT = [Math.cos(t), 0, -Math.sin(t)];  // tangente al aro
    const ex = tangential ? eT : eR;            // eje mayor del rombo
    const ez = tangential ? eR : eT;            // eje menor
    const cx = R0 * eR[0], cz = R0 * eR[2];
    /* Todos los vértices siguen la pendiente del cono: su altura es la de la
       superficie a su propio radio + el espesor indicado. Así el rombo queda
       apoyado y inclinado como el aro, sin flotar ni atravesarlo. */
    const Pw = (lx, lz, lift) => {
      const wx = cx + ex[0] * lx + ez[0] * lz;
      const wz = cz + ex[2] * lx + ez[2] * lz;
      return [wx, coneSurfaceY(Math.hypot(wx, wz)) + lift, wz];
    };

    /* Engaste dorado oscuro, bajo y apoyado en la madera */
    const baseH = DIAMOND_BASE_H;
    const bo = outline(Lb, Wb);
    const centerTop = Pw(0, 0, baseH);
    for (let i = 0; i < bo.length; i++) {
      const p0 = bo[i], p1 = bo[(i + 1) % bo.length];
      const A = Pw(p0[0], p0[1], baseH), B = Pw(p1[0], p1[1], baseH);
      pushFlatTri(baseMb, centerTop, A, B, ZERO4, 'up');
      const A2 = Pw(p0[0], p0[1], -0.0012), B2 = Pw(p1[0], p1[1], -0.0012);
      const outRef = [(A[0] + B[0]) * 0.5 - cx, 0.10, (A[2] + B[2]) * 0.5 - cz];
      pushFlatTri(baseMb, A2, B2, B, ZERO4, 'out', outRef);
      pushFlatTri(baseMb, A2, B, A, ZERO4, 'out', outRef);
    }

    /* Gema facetada: rombo/hoja de plata con cresta a lo largo del eje mayor */
    const go = outline(Lg, Wg);
    const liftG = baseH + 0.0004;
    const P = go.map(p => Pw(p[0], p[1], liftG));
    const apexR = Pw(Lg * 0.34, 0, liftG + DIAMOND_APEX_H * s);
    const apexL = Pw(-Lg * 0.34, 0, liftG + DIAMOND_APEX_H * s);
    /* corona: 4 facetas grandes + 4 triangulares en las puntas */
    pushFlatTri(gemMb, apexR, P[0], P[1], ZERO4, 'up');
    pushFlatTri(gemMb, apexR, P[1], P[2], ZERO4, 'up');
    pushFlatTri(gemMb, apexR, P[2], apexL, ZERO4, 'up');
    pushFlatTri(gemMb, apexL, P[2], P[3], ZERO4, 'up');
    pushFlatTri(gemMb, apexL, P[3], P[4], ZERO4, 'up');
    pushFlatTri(gemMb, apexL, P[4], P[5], ZERO4, 'up');
    pushFlatTri(gemMb, apexL, P[5], apexR, ZERO4, 'up');
    pushFlatTri(gemMb, apexR, P[5], P[0], ZERO4, 'up');
    /* faldón lateral que une la gema con el engaste */
    for (let i = 0; i < go.length; i++) {
      const p0 = go[i], p1 = go[(i + 1) % go.length];
      const A2 = Pw(p0[0], p0[1], liftG - 0.0024), B2 = Pw(p1[0], p1[1], liftG - 0.0024);
      const B = P[(i + 1) % go.length], A = P[i];
      const outRef = [(A[0] + B[0]) * 0.5 - cx, 0.08, (A[2] + B[2]) * 0.5 - cz];
      pushFlatTri(gemMb, A2, B2, B, ZERO4, 'out', outRef);
      pushFlatTri(gemMb, A2, B, A, ZERO4, 'out', outRef);
    }
  }
}

function buildDrum(mb, R, yTop, yBot, flutes, amp, segs, rows, info) {
  const mk = (i, j) => {
    const th = i / segs * TAU, v = j / rows, y = lerp(yTop, yBot, v);
    const c = Math.cos(flutes * th), s = Math.sin(flutes * th);
    const r = R * (1 + amp * c), dr = -R * amp * flutes * s;
    const st = Math.sin(th), ct = Math.cos(th);
    return {
      p: [r * st, y, r * ct],
      n: vnorm([r * st - dr * ct, 0, r * ct + dr * st]),
      uv: [i / segs, v], info,
    };
  };
  for (let i = 0; i < segs; i++) for (let j = 0; j < rows; j++) {
    mb.quad(mk(i, j), mk(i + 1, j), mk(i + 1, j + 1), mk(i, j + 1));
  }
}

function makeAtlasCanvas() {
  const C = 8, R = 5, CW = 200, CH = 288;
  const cv = document.createElement('canvas'); cv.width = C * CW; cv.height = R * CH;
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (let i = 0; i < 37; i++) {
    const label = String(NUMBERS[i]);
    const col = i % C, row = Math.floor(i / C);
    const cx = col * CW + CW / 2, cy = row * CH + CH / 2;
    const fontPx = 220;
    ctx.save();
    ctx.translate(cx, cy + CH * 0.010);
    ctx.font = '700 ' + fontPx + 'px Arial, "Segoe UI", Helvetica, sans-serif';
    const w = Math.max(1, ctx.measureText(label).width);
    const sx = Math.min(0.74, (CW * 0.84) / w);
    ctx.scale(sx, 1);
    ctx.fillText(label, 0, 0);
    ctx.restore();
  }
  return cv;
}

/* ============================ SHADERS ===================================== */
const VS = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUV;
layout(location=3) in vec4 aInfo;
uniform mat4 uModel, uView, uProj;
out vec3 vWorld; out vec3 vNormal; out vec2 vUV; out vec4 vInfo; out vec3 vLocal; out vec3 vTheta; out vec3 vSlope;
void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorld = wp.xyz;
  mat3 nm = mat3(uModel);
  vNormal = nm * aNormal;
  vLocal = aPos;
  vUV = aUV;
  vInfo = aInfo;
  float t = atan(aPos.x, aPos.z);
  vec3 eT = vec3(cos(t), 0.0, -sin(t));
  vec3 eS = normalize(vec3(sin(t), 0.350, cos(t)));
  vTheta = normalize(nm * eT);
  vSlope = normalize(nm * eS);
  gl_Position = uProj * uView * wp;
}`;

const FS = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec3 vWorld; in vec3 vNormal; in vec2 vUV; in vec4 vInfo; in vec3 vLocal; in vec3 vTheta; in vec3 vSlope;
out vec4 outColor;

uniform int uMat;
uniform float uVariant;
uniform float uRough;
uniform vec3 uTint;
uniform vec3 uCamPos;
uniform vec3 uLightDir;
uniform vec3 uLightDir2;
uniform vec3 uLightColor;
uniform vec3 uFillColor;
uniform float uKeyIntensity;
uniform float uFillIntensity;
uniform float uExposure;
uniform vec3 uBallPos;
uniform float uBallR;
uniform float uBallOn;
uniform sampler2D uAtlas;
uniform vec2 uRes;

const float TAU = 6.28318530718;
const float SEAM_OFF = 0.39269908;   // 22.5°
const float PANEL_ARC = 0.78539816;  // 45°
const float POCKET_SLOPE = 0.350;

vec3 S(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash12(i), b = hash12(i + vec2(1.0, 0.0)), c = hash12(i + vec2(0.0, 1.0)), d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
/* 3 octavas normalizadas (0..1): suficiente para la madera y mucho más barato
   que 5 octavas; clave para mantener 60 fps en GPU integradas. */
float fbm3(vec2 p) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 3; i++) { s += a * vnoise(p); p = p * 2.07 + vec2(5.3, 11.9); a *= 0.5; }
  return s / 0.875;
}

/* ---------- Entorno de estudio (reflejos HDR procedurales) ---------- */
float softPanel(vec3 d, vec3 c, vec2 hs, float feather) {
  vec3 up = abs(c.y) > 0.95 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 ax = normalize(cross(up, c));
  vec3 ay = cross(c, ax);
  float z = dot(d, c);
  if (z <= 0.04) return 0.0;
  vec2 q = abs(vec2(dot(d, ax), dot(d, ay)) / z) - hs;
  return 1.0 - smoothstep(-feather, feather, max(q.x, q.y));
}
vec3 envMap(vec3 d, float rough) {
  d = normalize(d);
  float y = d.y;
  float az = atan(d.x, d.z);
  vec3 top = vec3(0.038, 0.034, 0.042);
  vec3 hor = vec3(0.255, 0.195, 0.165);
  vec3 bot = vec3(0.034, 0.042, 0.030);
  vec3 col = mix(hor, top, smoothstep(0.0, 0.72, y));
  col = mix(col, bot, smoothstep(0.02, -0.55, y));
  col += vec3(0.15, 0.10, 0.07) * smoothstep(-0.25, 0.9, sin(az + 0.7)) * smoothstep(-0.15, 0.25, y);
  col += vec3(0.020, 0.032, 0.050) * smoothstep(0.0, 1.0, sin(az - 2.2));
  /* bandas oscuras de contraste, como en un estudio real */
  col *= 1.0 - 0.45 * softPanel(d, normalize(vec3(-0.55, 0.62, -0.56)), vec2(0.22, 0.50), 0.10) * smoothstep(0.0, 0.5, y);
  vec3 p = vec3(0.0);
  vec3 c;
  c = normalize(vec3(-0.28, 0.80, 0.53));  p += vec3(1.00, 0.95, 0.88) * 7.2 * softPanel(d, c, vec2(0.46, 0.25), 0.08);
  c = normalize(vec3(-0.88, 0.34, 0.32));  p += vec3(0.82, 0.90, 1.00) * 4.8 * softPanel(d, c, vec2(0.14, 0.50), 0.05);
  c = normalize(vec3( 0.82, 0.38, 0.42));  p += vec3(1.00, 0.86, 0.74) * 4.4 * softPanel(d, c, vec2(0.11, 0.44), 0.05);
  c = normalize(vec3( 0.02, 0.48,-0.88));  p += vec3(1.00, 0.82, 0.66) * 3.8 * softPanel(d, c, vec2(0.55, 0.12), 0.07);
  c = normalize(vec3( 0.30, 0.90,-0.30));  p += vec3(1.00, 0.97, 0.93) * 5.2 * softPanel(d, c, vec2(0.085, 0.085), 0.08);
  c = normalize(vec3( 0.05, 0.16, 0.99));  p += vec3(1.00, 0.88, 0.78) * 1.5 * softPanel(d, c, vec2(0.72, 0.085), 0.09);
  float sharp = 1.0 - clamp(rough, 0.0, 1.0) * 0.74;
  col += p * sharp;
  vec3 mean = vec3(0.195, 0.165, 0.150);
  return mix(col, mean, clamp(rough * 0.55, 0.0, 0.55));
}

/* Versión liviana del entorno para superficies poco reflectivas (madera, rieles). */
vec3 envMapSoft(vec3 d) {
  d = normalize(d);
  float y = d.y;
  float az = atan(d.x, d.z);
  vec3 col = mix(vec3(0.27, 0.21, 0.18), vec3(0.050, 0.045, 0.052), smoothstep(0.0, 0.72, y));
  col = mix(col, vec3(0.038, 0.050, 0.034), smoothstep(0.02, -0.55, y));
  col += vec3(0.15, 0.105, 0.075) * smoothstep(-0.25, 0.9, sin(az + 0.7)) * smoothstep(-0.15, 0.25, y);
  vec3 c1 = normalize(vec3(-0.28, 0.80, 0.53));
  col += vec3(1.00, 0.95, 0.88) * 2.4 * softPanel(d, c1, vec2(0.62, 0.40), 0.20);
  vec3 c2 = normalize(vec3(0.82, 0.38, 0.42));
  col += vec3(1.00, 0.86, 0.74) * 1.5 * softPanel(d, c2, vec2(0.22, 0.52), 0.16);
  col = mix(col, vec3(0.20, 0.17, 0.155), 0.22);
  return col;
}

/* Sombra analítica de la pelota (rayo hacia la luz contra esfera). */
float ballLight(vec3 p, vec3 l) {
  if (uBallOn < 0.5) return 1.0;
  vec3 oc = uBallPos - p;
  float t = dot(oc, l);
  if (t <= 0.0) return 1.0;
  float d = length(oc - l * t);
  float pen = 0.005 + t * 0.11;
  return smoothstep(uBallR - pen, uBallR + pen * 1.6, d);
}

/* ---------- Fieltro verde ---------- */
vec3 shadeFelt() {
  vec2 p = vWorld.xz;
  float r = length(p);
  vec2 poolC = vec2(-0.50, 0.22);
  float pool = exp(-dot(p - poolC, p - poolC) * 0.17);
  float pool2 = exp(-dot(p - vec2(-0.15, 0.05), p - vec2(-0.15, 0.05)) * 0.05);
  vec3 dark = S(vec3(0.032, 0.200, 0.080));
  vec3 mid = S(vec3(0.062, 0.405, 0.165));
  vec3 bright = S(vec3(0.092, 0.520, 0.215));
  vec3 col = mix(dark, mid, clamp(pool * 0.78 + pool2 * 0.28, 0.0, 1.0));
  col = mix(col, bright, clamp(pool * pool2 * 0.95, 0.0, 1.0));
  /* trama de paño */
  float f1 = fbm3(p * 13.0);
  float f2 = vnoise(p * vec2(240.0, 190.0));
  float weave = 0.5 + 0.5 * sin(p.x * 290.0 + f1 * 2.0) * sin(p.y * 260.0 + f1 * 1.5);
  col *= 0.90 + 0.14 * f1 + 0.055 * f2 + 0.04 * weave;
  /* sombra proyectada + oclusión de contacto de la rueda */
  vec2 so = vec2(0.17, -0.15);
  vec2 sp = (p - so) / vec2(1.10, 1.06);
  float castSh = smoothstep(0.95, 1.32, length(sp));
  col *= mix(0.28, 1.0, castSh);
  float contact = smoothstep(1.05, 1.25, r);
  col *= mix(0.42, 1.0, contact);
  /* viñeta */
  vec2 uv = gl_FragCoord.xy / uRes;
  float vig = smoothstep(1.34, 0.36, length((uv - vec2(0.42, 0.50)) * vec2(0.86, 1.08)));
  col *= mix(0.50, 1.0, vig);
  return col;
}

/* ---------- Madera procedural (burl / raíz de nogal terracota) ---------- */
vec3 woodRamp(float t, float hi) {
  vec3 cDark   = S(vec3(0.270, 0.095, 0.058));
  vec3 cDeep   = S(vec3(0.555, 0.205, 0.118));
  vec3 cMid    = S(vec3(0.765, 0.335, 0.195));
  vec3 cCopper = S(vec3(0.895, 0.500, 0.300));
  vec3 cLight  = S(vec3(0.975, 0.690, 0.490));
  vec3 col = mix(cDark, cDeep, smoothstep(0.10, 0.42, t));
  col = mix(col, cMid, smoothstep(0.32, 0.66, t));
  col = mix(col, cCopper, smoothstep(0.58, 0.86, t + hi * 0.10));
  col = mix(col, cLight, smoothstep(0.78, 0.995, hi));
  return col;
}
vec3 woodPattern(vec2 p, float seed) {
  vec2 pp = p + vec2(seed * 3.17, seed * 1.91);
  vec2 w1 = vec2(fbm3(pp * 1.25 + vec2(1.3, 5.2)), fbm3(pp * 1.25 + vec2(7.1, 2.6)));
  vec2 q = pp + (w1 - 0.5) * 1.90;
  vec2 w2 = vec2(fbm3(q * 2.0 + vec2(2.2, 8.8)), fbm3(q * 2.0 + vec2(5.5, 1.1)));
  vec2 r = q + (w2 - 0.5) * 0.90;
  float f = fbm3(r * 1.7);
  float g = fbm3(r * 3.6 + 4.0 * w2);
  float h = 0.58 * vnoise(r * 7.8 + 2.0 * w1) + 0.42 * vnoise(r * 15.2 + 3.0 * w2 + 4.0);
  float ringsArg = (r.x * 1.15 + r.y * 0.45) * 2.4 + 6.5 * f + 2.2 * g;
  float ring = 0.5 + 0.5 * sin(ringsArg * TAU);
  float fine = 0.5 + 0.5 * sin(ringsArg * 13.0 + 5.0 * g + 3.0 * h);
  float tone = clamp(f * 0.95 + g * 0.36 - 0.08, 0.0, 1.0);
  float hi = smoothstep(0.58, 0.95, f * 0.55 + g * 0.55);
  vec3 col = woodRamp(tone, hi);
  /* vetas oscuras */
  float vein = smoothstep(0.81, 0.985, ring) * smoothstep(0.25, 0.65, g);
  col *= 1.0 - 0.33 * vein;
  /* poros y pelusa clara */
  col *= 0.86 + 0.21 * fine + 0.10 * (h - 0.5);
  float fleck = smoothstep(0.80, 0.93, h) * smoothstep(0.52, 0.80, f);
  col += S(vec3(0.96, 0.58, 0.38)) * fleck * 0.16;
  return col;
}

vec3 shadeWood() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCamPos - vWorld);
  vec2 xz = vLocal.xz;
  float r = length(xz);
  float ang = atan(xz.x, xz.y);
  vec3 albedo;
  float seam = 0.0;
  /* 8 paneles de 45°: juntas en 0°, 45°, 90°… (horario desde arriba) y centros
     en 22,5° + k·45°, que es donde se montan los 8 diamantes. */
  float panelPos = ang / PANEL_ARC;
  float panel = floor(panelPos);
  float frac = panelPos - panel;
  float wi = mod(panel, 8.0);
  float center = (panel + 0.5) * PANEL_ARC;
  float radial = xz.x * sin(center) + xz.y * cos(center);
  float tang = xz.x * cos(center) - xz.y * sin(center);
  float edge = r * (0.5 - abs(frac - 0.5)) * PANEL_ARC;
  float seed = wi * 1.618 + uVariant * 3.7;
  if (uVariant < 0.5) {
    /* bowl exterior: madera continua, sin juntas (como en el video) */
    albedo = woodPattern(xz * 2.45 + vec2(1.7, 4.1), 2.0);
    albedo = mix(albedo, albedo * vec3(1.06, 0.97, 0.92), smoothstep(0.72, 1.04, r));
    seam = 0.0;
  } else if (uVariant < 1.5) {
    /* ARO DE MADERA con los 8 diamantes, entre los números y el surco */
    albedo = woodPattern(vec2(radial * 3.5, tang * 3.6) + seed, seed);
    seam = 1.0 - smoothstep(0.0012, 0.0058, edge);
    albedo = mix(albedo, S(vec3(0.130, 0.048, 0.032)), seam * 0.88);
  } else {
    /* cono central de madera */
    albedo = woodPattern(vec2(radial * 4.6, tang * 5.1) + seed, seed + 1.3);
    albedo *= 0.70 + 0.30 * smoothstep(0.145, 0.26, r);
    seam = 1.0 - smoothstep(0.0012, 0.0058, edge);
    albedo = mix(albedo, S(vec3(0.130, 0.048, 0.032)), seam * 0.88);
  }

  float sh = ballLight(vWorld, uLightDir);
  float NdotL = max(dot(N, uLightDir), 0.0);
  float NdotV = max(dot(N, V), 0.0);
  vec3 H = normalize(uLightDir + V);
  float NdotH = max(dot(N, H), 0.0);

  float keyK = uKeyIntensity * NdotL * sh;
  float fillK = uFillIntensity * max(dot(N, uLightDir2), 0.0);
  vec3 direct = albedo * uLightColor * keyK;
  direct += albedo * uFillColor * fillK;
  vec3 amb = mix(S(vec3(0.24, 0.17, 0.14)), S(vec3(0.56, 0.47, 0.42)), N.y * 0.5 + 0.5);
  vec3 col = direct + albedo * amb * 0.56;

  /* barniz / brillo */
  vec3 R = reflect(-V, N);
  vec3 env = envMapSoft(R);
  float fres = 0.04 + 0.96 * pow(1.0 - NdotV, 5.0);
  col += env * (0.038 + 0.25 * fres) * (0.55 + 0.45 * (1.0 - uRough));
  float sp = pow(NdotH, mix(240.0, 18.0, uRough));
  col += uLightColor * sp * (0.28 + 0.22 * NdotL) * sh;
  /* las juntas casi no reflejan */
  col *= 1.0 - seam * 0.25;
  return col;
}

/* ---------- Oscuros: pista laqueada (variant 0) y base satinada (variant 1) ---------- */
vec3 shadeDark() {
  vec3 N = normalize(vNormal), V = normalize(uCamPos - vWorld);
  float NdotV = max(dot(N, V), 0.0);
  float sh = ballLight(vWorld, uLightDir);
  float NdotL = max(dot(N, uLightDir), 0.0);
  vec3 amb = mix(S(vec3(0.20, 0.15, 0.13)), S(vec3(0.46, 0.41, 0.39)), N.y * 0.5 + 0.5);
  vec3 H = normalize(uLightDir + V);
  float NdotH = max(dot(N, H), 0.0);
  if (uVariant < 0.5) {
    vec3 albedo = S(vec3(0.058, 0.050, 0.043));
    vec3 col = albedo * uLightColor * (uKeyIntensity * NdotL * sh);
    col += albedo * uFillColor * (uFillIntensity * max(dot(N, uLightDir2), 0.0));
    col += albedo * amb * 0.52;
    vec3 R = reflect(-V, N);
    vec3 env = envMap(R, 0.32);
    float F = 0.055 + 0.945 * pow(1.0 - NdotV, 4.0);
    col += env * (0.040 + 0.36 * F) * (0.50 + 0.50 * sh);
    col += uLightColor * pow(NdotH, mix(420.0, 40.0, uRough)) * (1.2 + 1.4 * uKeyIntensity) * 0.30 * sh;
    return col;
  }
  vec3 albedo = S(vec3(0.100, 0.082, 0.070));
  vec3 col = albedo * uLightColor * (uKeyIntensity * NdotL * sh);
  col += albedo * uFillColor * (uFillIntensity * max(dot(N, uLightDir2), 0.0));
  col += albedo * amb * 0.55;
  col += uLightColor * pow(NdotH, 26.0) * 0.05 * sh;
  return col;
}

/* ---------- Cromo / plata / gema ---------- */
vec3 shadeChrome() {
  vec3 N = normalize(vNormal), V = normalize(uCamPos - vWorld);
  float NdotV = max(dot(N, V), 0.0);
  vec3 R = reflect(-V, N);
  vec3 F0 = uTint;
  vec3 F = F0 + (1.0 - F0) * pow(1.0 - NdotV, 5.0);
  vec3 H = normalize(uLightDir + V);
  float nh = max(dot(N, H), 0.0);
  vec3 H2 = normalize(uLightDir2 + V);
  float nh2 = max(dot(N, H2), 0.0);
  if (uVariant < 0.5) {
    /* rieles de plata pulida: reflejo suave + brillo blanco, sin aliasing */
    vec3 col = envMapSoft(R) * F * 1.32;
    col += vec3(0.36, 0.37, 0.39) * (0.42 + 0.58 * smoothstep(-0.6, 0.3, N.y));
    col += uLightColor * pow(nh, 56.0) * 1.1;
    col += uFillColor * pow(nh2, 24.0) * 0.35;
    return col;
  }
  vec3 col = envMap(R, uRough) * F;
  float sp = mix(900.0, 24.0, clamp(uRough, 0.0, 1.0));
  float keySpec = uVariant > 1.5 ? 1.0 : 1.0; /* gema y cromo comparten la luz clave */
  col += uLightColor * pow(nh, sp) * (1.3 + 1.5 * uKeyIntensity) * keySpec;
  col += uFillColor * pow(nh2, 50.0) * 0.9;
  col *= 0.86 + 0.14 * smoothstep(-0.5, 0.1, N.y);
  return col;
}

/* ---------- Oro (separadores, filetes y engastes) ---------- */
vec3 shadeGold() {
  vec3 N = normalize(vNormal), V = normalize(uCamPos - vWorld);
  float NdotV = max(dot(N, V), 0.0);
  vec3 R = reflect(-V, N);
  vec3 F0 = uTint;
  vec3 F = F0 + (1.0 - F0) * pow(1.0 - NdotV, 5.0);
  vec3 col = envMap(R, uRough) * F;
  vec3 H = normalize(uLightDir + V);
  float nh = max(dot(N, H), 0.0);
  float sp = mix(400.0, 14.0, clamp(uRough, 0.0, 1.0));
  col += uLightColor * F * pow(nh, sp) * (1.2 + 1.2 * uKeyIntensity);
  col += F0 * vec3(0.035, 0.030, 0.025) * (0.6 + 0.4 * N.y);
  return col;
}

/* ---------- Casilleros + números en relieve ---------- */
vec3 shadePocket() {
  vec2 uv = vUV;
  int colorId = int(vInfo.y + 0.5);
  float numIdx = floor(vInfo.x + 0.5);
  vec3 red = S(vec3(0.83, 0.115, 0.065));
  vec3 blk = S(vec3(0.110, 0.110, 0.122));
  vec3 grn = S(vec3(0.045, 0.600, 0.240));
  vec3 albedo = colorId == 0 ? red : (colorId == 1 ? blk : grn);

  /* paño/pintura: variación fina y oscurecimiento junto a los separadores */
  vec2 xz = vLocal.xz;
  float n1 = fbm3(xz * 42.0);
  float n2 = vnoise(xz * 260.0);
  albedo *= 0.86 + 0.22 * n1 + 0.06 * n2;
  float edge = smoothstep(0.5, 0.385, abs(uv.x));
  albedo *= 0.70 + 0.30 * edge;
  albedo *= 0.92 + 0.08 * smoothstep(0.0, 0.2, uv.y);

  vec3 N = normalize(vNormal);
  vec3 Np = N;
  float mask = 0.0;

  const float COLS = 8.0, ROWS = 5.0;
  const float ATW = 200.0, ATH = 288.0;
  float cellCol = mod(numIdx, COLS), cellRow = floor(numIdx / COLS);
  /* El anillo es más angosto (rIn 0.425 → rOut 0.632): el número ocupa algo más
     de su ancho radial, pero conserva el mismo tamaño físico y legibilidad. */
  float uHalf = 0.43, vCenter = 0.680, vHalf = 0.290;
  /* +u (sentido antihorario) se dibuja hacia la izquierda de la celda para
     que el número quede legible con la cabecera hacia afuera. */
  vec2 cellPos = vec2(0.5 - uv.x / (2.0 * uHalf), 0.5 - (uv.y - vCenter) / (2.0 * vHalf));
  if (cellPos.x > 0.0 && cellPos.x < 1.0 && cellPos.y > 0.0 && cellPos.y < 1.0) {
    vec2 auv = vec2((cellCol + cellPos.x) / COLS, (cellRow + cellPos.y) / ROWS);
    vec2 texel = vec2(1.0 / (COLS * ATW), 1.0 / (ROWS * ATH));
    float hC = texture(uAtlas, auv).a;
    float hR = texture(uAtlas, auv + vec2(texel.x * 1.3, 0.0)).a;
    float hL = texture(uAtlas, auv - vec2(texel.x * 1.3, 0.0)).a;
    float hD = texture(uAtlas, auv + vec2(0.0, texel.y * 1.3)).a;
    float hU = texture(uAtlas, auv - vec2(0.0, texel.y * 1.3)).a;
    float gx = hR - hL, gy = hD - hU;
    vec3 T = normalize(vTheta);
    vec3 B = -normalize(vSlope);
    /* La celda se espeja en X para que los números se lean correctos:
       +x de la celda apunta en -T (sentido horario). */
    float physU = 2.0 * uHalf * 0.5658 * 0.1698;  // ancho físico de la celda (unidades rueda)
    float physV = 2.0 * vHalf * 0.1272;           // alto físico de la celda sobre el cono (pendiente 0,35)
    vec3 grad = -T * (gx / physU) + B * (gy / physV);
    Np = normalize(N - grad * 0.00034);
    mask = smoothstep(0.26, 0.68, hC);
  }

  float sh = ballLight(vWorld, uLightDir);
  float NdotL = max(dot(Np, uLightDir), 0.0);
  vec3 V = normalize(uCamPos - vWorld);
  vec3 H = normalize(uLightDir + V);
  float spec = pow(max(dot(Np, H), 0.0), 46.0) * 0.10;

  vec3 white = S(vec3(0.975, 0.955, 0.910));
  vec3 baseCol = mix(albedo, white, mask);
  vec3 direct = baseCol * uLightColor * (uKeyIntensity * NdotL * mix(0.25, 1.0, sh) + uFillIntensity * max(dot(Np, uLightDir2), 0.0));
  vec3 amb = mix(S(vec3(0.23, 0.17, 0.14)), S(vec3(0.55, 0.47, 0.43)), Np.y * 0.5 + 0.5);
  vec3 col = direct + baseCol * amb * 0.52;
  col += uLightColor * spec * sh * mix(0.35, 1.0, mask);
  col += white * mask * 0.055;
  return col;
}

/* ---------- Pelota ---------- */
vec3 shadeBall() {
  vec3 N = normalize(vNormal), V = normalize(uCamPos - vWorld);
  vec3 base = S(vec3(0.935, 0.915, 0.865));
  float ndlW = clamp((dot(N, uLightDir) + 0.22) / 1.22, 0.0, 1.0);
  vec3 direct = base * uLightColor * (1.12 * ndlW);
  vec3 amb = mix(S(vec3(0.25, 0.20, 0.18)), S(vec3(0.64, 0.57, 0.52)), N.y * 0.5 + 0.5);
  vec3 col = direct + base * amb * 0.56;
  vec3 R = reflect(-V, N);
  vec3 env = envMap(R, 0.10);
  float NdotV = max(dot(N, V), 0.0);
  float F = 0.045 + 0.955 * pow(1.0 - NdotV, 5.0);
  col += env * (0.07 + 0.50 * F);
  vec3 H = normalize(uLightDir + V);
  col += uLightColor * pow(max(dot(N, H), 0.0), 240.0) * 2.6;
  vec3 H2 = normalize(vec3(-0.10, -0.55, 0.80) + V);
  col += vec3(0.80, 0.90, 1.0) * pow(max(dot(N, H2), 0.0), 70.0) * 0.32;
  return col;
}

void main() {
  if (uMat == 0) {
    vec3 c = shadeFelt();
    c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
    c += (hash12(gl_FragCoord.xy + 3.7) - 0.5) / 255.0;
    outColor = vec4(c, 1.0);
    return;
  }
  vec3 col;
  if (uMat == 1) col = shadeWood();
  else if (uMat == 2) col = shadeDark();
  else if (uMat == 3) col = shadeChrome();
  else if (uMat == 4) col = shadePocket();
  else if (uMat == 5) col = shadeGold();
  else col = shadeBall();
  col = 1.0 - exp(-max(col, vec3(0.0)) * uExposure);
  col = pow(col, vec3(1.0 / 2.2));
  col += (hash12(gl_FragCoord.xy + 0.5) - 0.5) / 255.0;
  outColor = vec4(col, 1.0);
}`;

/* Destello aditivo: se usa únicamente para el brillo de la absorción de la
   pelota. Los diamantes nunca se iluminan. */
const GLOW_VS = `#version 300 es
layout(location=0) in vec2 aPos;
uniform mat4 uModelG, uView, uProj;
out vec2 vPos;
void main() { vPos = aPos; gl_Position = uProj * uView * uModelG * vec4(aPos, 0.0, 1.0); }`;

const GLOW_FS = `#version 300 es
precision highp float;
in vec2 vPos;
out vec4 outColor;
uniform float uIntensity;
uniform float uRot;
uniform vec3 uColor;
void main() {
  float c = cos(uRot), s = sin(uRot);
  vec2 p = vec2(c * vPos.x - s * vPos.y, s * vPos.x + c * vPos.y);
  float r2 = dot(p, p);
  float core = exp(-r2 * 70.0);
  float rayH = exp(-abs(p.y) * 105.0) * exp(-abs(p.x) * 4.2) * smoothstep(1.0, 0.55, abs(p.x));
  float rayV = exp(-abs(p.x) * 105.0) * exp(-abs(p.y) * 4.2) * smoothstep(1.0, 0.55, abs(p.y));
  float d1 = exp(-abs(p.x - p.y) * 150.0) * exp(-length(p) * 10.0) * 0.55;
  float d2 = exp(-abs(p.x + p.y) * 150.0) * exp(-length(p) * 10.0) * 0.55;
  float halo = exp(-r2 * 9.0) * 0.55;
  float edge = smoothstep(1.0, 0.70, max(abs(vPos.x), abs(vPos.y)));
  float a = (core * 2.3 + (rayH + rayV) * 1.55 + d1 + d2 + halo) * edge;
  vec3 col = mix(uColor, vec3(1.0, 0.98, 0.92), clamp(core * 1.35, 0.0, 1.0));
  outColor = vec4(col * a * uIntensity, 1.0);
}`;

    let gl = null;
    try { gl = canvas.getContext('webgl2', { antialias: true, alpha: !BG, premultipliedAlpha: true, depth: true, powerPreference: 'high-performance' }); } catch (e) { gl = null; }
    if (!gl) return null;
    try {

/* ============================ INICIO WEBGL ================================= */
function compile(type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src); gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('Shader compile error: ' + (gl.getShaderInfoLog(sh) || ''));
  return sh;
}
const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Program link error');
gl.useProgram(prog);

const U = {};
for (const name of ['uModel','uView','uProj','uMat','uVariant','uRough','uTint','uCamPos','uLightDir','uLightDir2','uLightColor','uFillColor','uKeyIntensity','uFillIntensity','uExposure','uBallPos','uBallR','uBallOn','uAtlas','uRes']) {
  U[name] = gl.getUniformLocation(prog, name);
}

/* Programa y quad para el destello de la absorción */
const glowProg = gl.createProgram();
gl.attachShader(glowProg, compile(gl.VERTEX_SHADER, GLOW_VS));
gl.attachShader(glowProg, compile(gl.FRAGMENT_SHADER, GLOW_FS));
gl.linkProgram(glowProg);
if (!gl.getProgramParameter(glowProg, gl.LINK_STATUS)) throw new Error('Glow program link error');
const GU = {};
for (const name of ['uModelG', 'uView', 'uProj', 'uIntensity', 'uRot', 'uColor']) GU[name] = gl.getUniformLocation(glowProg, name);
const glowQuad = (() => {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, 1,1, -1,-1, 1,1, -1,1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  return vao;
})();

/* Atributos estáticos de cámara/luz */
const LIGHT_DIR = vnorm([-0.42, 0.82, 0.55]);
const LIGHT_DIR2 = vnorm([0.75, 0.30, 0.45]);
gl.uniform3fv(U.uLightDir, LIGHT_DIR);
gl.uniform3fv(U.uLightDir2, LIGHT_DIR2);
gl.uniform3f(U.uLightColor, 1.0, 0.94, 0.86);
gl.uniform3f(U.uFillColor, 0.62, 0.72, 0.82);
gl.uniform1f(U.uKeyIntensity, 1.55);
gl.uniform1f(U.uFillIntensity, 0.38);
gl.uniform1f(U.uExposure, 1.0);
gl.uniform1f(U.uBallR, BALL_R);

/* Textura del atlas de números */
const atlasTex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, atlasTex);
gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, makeAtlasCanvas());
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
gl.generateMipmap(gl.TEXTURE_2D);
const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, atlasTex); gl.uniform1i(U.uAtlas, 0);


/* ============================ CONSTRUCCIÓN DE MALLAS ======================= */
function mesh(fn) { const mb = new MeshBuilder(); fn(mb); return mb.build(gl); }

const feltMesh = mesh(mb => {
  const s = 7.5, y = 0;
  mb.quad({ p: [-s, y, s], n: [0,1,0] }, { p: [s, y, s], n: [0,1,0] }, { p: [s, y, -s], n: [0,1,0] }, { p: [-s, y, -s], n: [0,1,0] });
});
const baseMesh = mesh(mb => addLathe(mb, BASE_PROFILE, 192));
const bowlMesh = mesh(mb => addLathe(mb, BOWL_PROFILE, 256));
const trackMesh = mesh(mb => addLathe(mb, TRACK_PROFILE, 256));
const ringMesh = mesh(mb => addLathe(mb, RING_PROFILE, 256));
const railsMesh = mesh(mb => {
  addTorus(mb, 0.946, 0.263, 0.0125, 224, 20);   // riel exterior del surco (borde del bowl de madera)
  addTorus(mb, 0.8135, 0.2572, 0.0026, 224, 16); // filete bajo y fino entre el aro de madera y el surco (no tapa los diamantes)
  addTorus(mb, 0.638, 0.2010, 0.0125, 224, 20);  // riel en la unión números ↔ aro de diamantes (mismo cono)
  addTorus(mb, 0.4215, 0.1275, 0.0105, 224, 20); // riel interior del anillo de números (borde del cono)
});
const diamondBaseMesh = mesh(mb => addDiamondSystems(mb, new MeshBuilder()));
const gemMesh = (() => {
  const mb = new MeshBuilder(); const dummy = new MeshBuilder(); addDiamondSystems(dummy, mb); return mb.build(gl);
})();
const pocketMesh = mesh(mb => buildPockets(mb));
const sepMesh = mesh(mb => {
  buildSeparators(mb);
  const yAt = r => G.yIn + (r - G.rIn) * G.slope;
  addTorus(mb, 0.617, yAt(0.617) + 0.0012, 0.0032, 148, 8);   // filete interior al riel exterior
  addTorus(mb, 0.4405, yAt(0.4405) + 0.0012, 0.0030, 148, 8); // filete exterior al riel interior
});
const coneMesh = mesh(mb => addLathe(mb, CONE_PROFILE, 256));
/* El torreón acompaña el nuevo tamaño del cono: +7,5% radial y +6% de altura. */
const TURRET_Y0 = 0.158, TURRET_SR = 1.075, TURRET_SY = 1.06;
const scaleTurretProfile = (profile) => profile.map(([r, y]) => [r * TURRET_SR, TURRET_Y0 + (y - TURRET_Y0) * TURRET_SY]);
const TURRET_TOP_S = scaleTurretProfile(TURRET_TOP);
const TURRET_FLANGE_S = scaleTurretProfile(TURRET_FLANGE);
const TURRET_DRUM_R = 0.132 * TURRET_SR;
const TURRET_DRUM_TOP = TURRET_Y0 + (0.278 - TURRET_Y0) * TURRET_SY;
const TURRET_DRUM_BOT = TURRET_Y0 + (0.198 - TURRET_Y0) * TURRET_SY;
const turretMesh = mesh(mb => {
  addLathe(mb, TURRET_TOP_S, 160);
  addLathe(mb, TURRET_FLANGE_S, 160);
});
const drumMesh = mesh(mb => buildDrum(mb, TURRET_DRUM_R, TURRET_DRUM_TOP, TURRET_DRUM_BOT, 20, 0.038, 360, 5, ZERO4));
const ballMesh = (() => {
  const mb = new MeshBuilder(); const lat = 28, lon = 40;
  const mk = (i, j) => {
    const th = i / lon * TAU, ph = j / lat * Math.PI;
    const sp = Math.sin(ph), cp = Math.cos(ph), st = Math.sin(th), ct = Math.cos(th);
    return { p: [sp * st, cp, sp * ct], n: [sp * st, cp, sp * ct], uv: [i / lon, j / lat], info: ZERO4 };
  };
  for (let i = 0; i < lon; i++) for (let j = 0; j < lat; j++) mb.quad(mk(i, j), mk(i + 1, j), mk(i + 1, j + 1), mk(i, j + 1));
  return mb.build(gl);
})();

/* ============================ CÁMARA / ENCUADRE =========================== */
const FIT_POINTS = (() => {
  const pts = [];
  const rings = [[1.056, 0.070], [1.082, 0.120], [1.090, 0.160], [1.092, 0.190], [1.090, 0.224], [1.080, 0.252], [1.062, 0.272], [1.040, 0.2835], [1.010, 0.286], [0.988, 0.285], [0.966, 0.280], [1.104, 0.0], [1.102, 0.030]];
  for (let k = 0; k < 48; k++) {
    const t = k / 48 * TAU, st = Math.sin(t), ct = Math.cos(t);
    for (const r of rings) pts.push([r[0] * st, r[1], r[0] * ct]);
  }
  pts.push([0, 0.680, 0], [0, 0.660, 0]);
  return pts;
})();
const CAM_D = 4.9;
const CAM_TARGET_Y = 0.20;

function rawCamera(elevDeg, persp) {
  const e = clamp(elevDeg, 0, 89.3) * DEG;
  const D = CAM_D * (persp / 900);
  const target = [0, CAM_TARGET_Y, 0];
  const eye = [0, target[1] + D * Math.sin(e), target[2] + D * Math.cos(e)];
  const view = m4lookAt(eye, target, [0, 1, 0]);
  return { e, D, target, eye, view };
}
function measureExtents(elevDeg, persp) {
  const { D, view } = rawCamera(elevDeg, persp);
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  const k = D / 1.10;
  for (const p of FIT_POINTS) {
    const v = transformPoint(view, p);
    const inv = 1 / (-v[2]);
    const dx = k * v[0] * inv;
    const dy = -k * v[1] * inv;
    if (dx < minX) minX = dx; if (dx > maxX) maxX = dx;
    if (dy < minY) minY = dy; if (dy > maxY) maxY = dy;
  }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
}
function availRect(W, H) {
  /* La rueda ocupa todo el canvas (el layout de la página ya reserva el lugar). */
  return { left: 2, top: 2, right: Math.max(4, W - 2), bottom: Math.max(4, H - 2) };
}
function fitRadius(elevDeg, persp, avail) {
  const ext = measureExtents(elevDeg, persp);
  return Math.min((avail.right - avail.left) / ext.w, (avail.bottom - avail.top) / ext.h);
}
function computeFrame(elevDeg, state, avail) {
  const ext = measureExtents(elevDeg, state.persp);
  const rFit = Math.min((avail.right - avail.left) / ext.w, (avail.bottom - avail.top) / ext.h);
  const rRef = state.autoFit ? rFit : fitRadius(45, state.persp, avail);
  const Rpx = rRef * state.scale;
  const shiftX = (avail.left + avail.right) / 2 - Rpx * (ext.minX + ext.maxX) / 2;
  const shiftY = (avail.top + avail.bottom) / 2 - Rpx * (ext.minY + ext.maxY) / 2;
  return { Rpx, shiftX, shiftY };
}
function buildCamera(elevDeg, persp, Rpx, W, H, shiftX, shiftY) {
  const { e, D, eye, view } = rawCamera(elevDeg, persp);
  const fpx = Rpx * D / 1.10;
  const fovy = 2 * Math.atan((H / 2) / fpx);
  const proj = m4perspective(fovy, W / H, 0.05, D + 14);
  const offX = (shiftX / W) * 2 - 1;
  const offY = 1 - (shiftY / H) * 2;
  proj[8] = -offX; proj[9] = -offY;
  return { view, proj, eye, fpx, D };
}

/* ============================ ESTADO / SIMULACIÓN ========================= */
const state = { angle: 45, persp: 900, scale: 1.0, autoFit: true, elevCur: 45, W: 1, H: 1, dpr: 1 };
const PACE_QUICK = 0.42;
const sim = {
  mode: 'idle', phase: '', phaseT: 0, winner: -1, lastWinner: -1, pocketJitter: 0,
  Torb: 3.35, Tdrop: 2.5, Tresult: 0.9, Tabsorb: 0.52, launchOmega0: 0,
  delta0: 0, deltaT: 0, lockDelta: 0, absorbFromAngle: 0, absorbToAngle: 0,
  dropHit: false, dropHitK: -1, dropHitT: 0, dropHitU: 0,
  quick: false, cycleT: 0, cycleNum: 0,
};
let rotorAngle = 0, rotorOmega = IDLE_ROTOR_W, ballOmega = IDLE_BALL_W, ballIdleAngle = 58 * DEG;
let pendingResolve = null;

/* Velocidad angular de la bola en el surco (curva C2, determinística).
   En modo rápido se acortan las rampas y se mantiene más velocidad al soltar. */
function wheelOrbitOmega(t, w0) {
  const q = sim.quick;
  const tOrb = q ? 1.25 : 3.35, upT = q ? 0.38 : 0.95, decT = q ? 0.58 : 1.55, dropW = q ? 7.5 : 5.2;
  const up = smoother(t / upT);
  const down = smoother((t - decT) / Math.max(0.05, tOrb - decT));
  return w0 + (ORBIT_PEAK_W - w0) * up - (ORBIT_PEAK_W - dropW) * down;
}
const DROP_HIT_LG = 0.047, DROP_HIT_WG = 0.016, DROP_HIT_LOW6 = 0.78;
const DROP_DECEL_A = 0.75, DROP_DECEL_B = 0.25;
const DROP_DECEL_I = DROP_DECEL_A / 2 + DROP_DECEL_B / 3;   // 0.458333…
const DROP_BUMP_TIME = 0.80, DROP_BUMP_DR = 0.060, DROP_BUMP_DY = 0.060;
const DIAMOND_STEP = Math.PI / 4;

function smoothFade(a, b, x) { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
function dropEaseRemaining(u) {
  const r = 1 - u;
  return (0.5 * DROP_DECEL_A * r * r + (DROP_DECEL_B / 3) * r * r * r) / DROP_DECEL_I;
}
function dropBaseState(u) {
  const settle = Math.sin(Math.PI * clamp((u - 0.86) / 0.14, 0, 1));
  return {
    delta: sim.deltaT - (sim.deltaT - sim.delta0) * dropEaseRemaining(u),
    r: sampleKeys(DROP_R, u),
    hop: Math.max(0, sampleKeys(DROP_HOP, u)) + 0.014 * settle,   // mini asentamiento final
  };
}
/* Test geométrico de impacto contra el rombo (elipse) durante la caída. */
function dropHitTest(px, pz, k) {
  const t = SEAM_OFFSET + k * DIAMOND_STEP, s = DIAMOND_SCALE[k];
  const tangential = (k % 2 === 1);
  const eR = [Math.sin(t), Math.cos(t)], eT = [Math.cos(t), -Math.sin(t)];
  const ex = tangential ? eT : eR, ez = tangential ? eR : eT;
  const cx = DIAMOND_RADIUS * eR[0], cz = DIAMOND_RADIUS * eR[1];
  const dx = px - cx, dz = pz - cz;
  const u = dx * ex[0] + dz * ex[1], v = dx * ez[0] + dz * ez[1];
  const a = DROP_HIT_LG * s + BALL_R, b = DROP_HIT_LOW6 * DROP_HIT_WG * s + BALL_R;
  return (u * u) / (a * a) + (v * v) / (b * b) <= 1.0;
}
/* Rebote en campana suave (radial + salto), sin tocar la velocidad angular. */
function dropOffsets(u) {
  if (!sim.dropHit) return { dr: 0, dy: 0, da: 0 };
  const age = Math.max(0, sim.phaseT - sim.dropHitT);
  const remainingAtHit = Math.max(0.001, (1 - sim.dropHitU) * sim.Tdrop);
  const baseDur = DROP_BUMP_TIME * (sim.quick ? 0.58 : 1);
  const dur = Math.min(baseDur, remainingAtHit * 0.96);
  const t = clamp(age / dur, 0, 1);
  const bell = 0.5 - 0.5 * Math.cos(TAU * t);
  return { dr: DROP_BUMP_DR * bell, dy: DROP_BUMP_DY * bell, da: 0 };
}
function orbitBall() {
  return { angle: ballIdleAngle, r: TRACK_R_POS, y: surfaceYAt(TRACK_R_POS) + BALL_R };
}
function currentBall() {
  if (sim.mode === 'idle') return orbitBall();
  if (sim.mode === 'spin' && sim.phase === 'orbit') return orbitBall();
  if (sim.mode === 'spin') {
    const u = clamp(sim.phaseT / Math.max(0.05, sim.Tdrop), 0, 1);
    const base = dropBaseState(u), off = dropOffsets(u);
    const r = clamp(base.r + off.dr, 0.522, 0.872);
    return { angle: rotorAngle + base.delta + off.da, r, y: surfaceYAt(r) + BALL_R + base.hop + off.dy };
  }
  if (sim.mode === 'result' || sim.mode === 'settled') {
    return { angle: rotorAngle + sim.lockDelta, r: R_REST, y: surfaceYAt(R_REST) + BALL_R };
  }
  /* absorción: del casillero a la pista, con estirón radial y zoom */
  const u = clamp(sim.phaseT / Math.max(0.05, sim.Tabsorb), 0, 1), e = easeInOutCubic(u);
  const r = lerp(R_REST, TRACK_R_POS, e);
  const yRest = surfaceYAt(R_REST) + BALL_R, yTrack = surfaceYAt(TRACK_R_POS) + BALL_R;
  const y = lerp(yRest, yTrack, e) + 0.072 * Math.sin(Math.PI * u) * (1 - 0.10 * u);
  const bulge = Math.sin(Math.PI * u);
  const zoom = 1 + 0.20 * Math.pow(bulge, 1.3);
  const stretch = 1 + 0.36 * Math.pow(bulge, 1.5);
  const lat = zoom / Math.sqrt(stretch);
  return { angle: lerp(sim.absorbFromAngle, sim.absorbToAngle, e), r, y, sx: lat, sy: lat, sz: zoom * stretch };
}

function advanceSim(dt) {
  if (sim.mode === 'idle') {
    rotorAngle += IDLE_ROTOR_W * dt;
    ballOmega = IDLE_BALL_W;
    ballIdleAngle += ballOmega * dt;
    rotorOmega = IDLE_ROTOR_W;
    return;
  }
  if (sim.mode === 'absorb') {
    sim.phaseT += dt;
    rotorOmega += (IDLE_ROTOR_W - rotorOmega) * (1 - Math.exp(-dt * 2.6));
    rotorAngle += rotorOmega * dt;
    if (sim.phaseT >= sim.Tabsorb) {
      ballIdleAngle = sim.absorbToAngle;
      ballOmega = 0;
      sim.launchOmega0 = 0;
      sim.mode = 'spin'; sim.phase = 'orbit'; sim.phaseT = 0;
      sim.cycleT = 0; sim.cycleNum = Math.floor(Math.random() * 37);
    }
    return;
  }
  if (sim.mode === 'spin') {
    sim.phaseT += dt;
    if (sim.phase === 'orbit') {
      const t = sim.phaseT;
      if (t < 0.5) rotorOmega += (-1.35 - rotorOmega) * (1 - Math.exp(-dt * 7.5));
      else rotorOmega = -0.60 + (rotorOmega + 0.60) * Math.exp(-dt * 0.55);
      ballOmega = wheelOrbitOmega(t, sim.launchOmega0);
      rotorAngle += rotorOmega * dt;
      ballIdleAngle += ballOmega * dt;
      if (t >= sim.Torb) {
        const delta0 = ballIdleAngle - rotorAngle;
        const wrel = ballOmega - rotorOmega;
        const wrelAbs = Math.max(0.4, Math.abs(wrel));
        const deltaNominal = sim.quick ? 4.8 : 10.0;
        const target = pocketAngle(sim.winner) + sim.pocketJitter;
        const dT = target + TAU * Math.round(((delta0 + deltaNominal) - target) / TAU);
        const deltaArc = dT - delta0;
        sim.Tdrop = deltaArc / (wrelAbs * DROP_DECEL_I);
        sim.delta0 = delta0; sim.deltaT = dT;
        sim.lockDelta = dT;
        sim.dropHit = false; sim.dropHitK = -1; sim.dropHitT = 0; sim.dropHitU = 0;
        sim.phase = 'drop'; sim.phaseT = 0;
      }
      return;
    }
    /* caída desde el surco al aro de madera y a los números */
    rotorOmega = -0.30 + (rotorOmega + 0.30) * Math.exp(-dt * 0.8);
    rotorAngle += rotorOmega * dt;
    const u = clamp(sim.phaseT / Math.max(0.05, sim.Tdrop), 0, 1);
    if (!sim.dropHit) {
      const base = dropBaseState(u);
      if (base.r < 0.805 && base.r > 0.650) {
        const wa = rotorAngle + base.delta;
        const px = base.r * Math.sin(wa), pz = base.r * Math.cos(wa);
        for (let k = 0; k < DIAMOND_COUNT; k++) {
          if (dropHitTest(px, pz, k)) {
            sim.dropHit = true; sim.dropHitK = k; sim.dropHitT = sim.phaseT; sim.dropHitU = u;
            sfx.diamondHit(k);
            break;
          }
        }
      }
    }
    if (u >= 1) {
      sim.mode = 'result'; sim.phase = 'result'; sim.phaseT = 0;
      sim.lockDelta = sim.deltaT; sim.lastWinner = sim.winner;
      sfx.land();
      sfx.win();
      if (pendingResolve) {
        const done = pendingResolve; pendingResolve = null;
        try { done({ number: NUMBERS[sim.winner], quick: sim.quick, dropHit: sim.dropHit, dropHitK: sim.dropHitK }); } catch (e) {}
      }
    }
    return;
  }
  if (sim.mode === 'result') {
    sim.phaseT += dt;
    rotorOmega += (IDLE_ROTOR_W - rotorOmega) * (1 - Math.exp(-dt * 1.2));
    rotorAngle += rotorOmega * dt;
    if (sim.phaseT >= sim.Tresult) { sim.mode = 'settled'; sim.phase = 'settled'; sim.phaseT = 0; }
    return;
  }
  if (sim.mode === 'settled') {
    rotorOmega += (IDLE_ROTOR_W - rotorOmega) * (1 - Math.exp(-dt * 1.8));
    rotorAngle += rotorOmega * dt;
  }
}

function pickWinner(forcedIndex) {
  let idx = Number.isInteger(forcedIndex) ? ((forcedIndex % 37) + 37) % 37 : Math.floor(Math.random() * 37);
  if (!Number.isInteger(forcedIndex) && idx === sim.lastWinner) idx = (idx + 1 + Math.floor(Math.random() * 36)) % 37;
  return idx;
}
function launchSpin(forcedIndex) {
  sim.winner = pickWinner(forcedIndex);
  sim.pocketJitter = (Math.random() * 2 - 1) * POCKET_STEP * 0.105;
  sim.launchOmega0 = Math.abs(IDLE_BALL_W);
  ballOmega = sim.launchOmega0;
  sim.mode = 'spin'; sim.phase = 'orbit'; sim.phaseT = 0;
  sim.cycleT = 0; sim.cycleNum = Math.floor(Math.random() * 37);
}
function beginAbsorb(forcedIndex) {
  sim.winner = pickWinner(forcedIndex);
  sim.pocketJitter = (Math.random() * 2 - 1) * POCKET_STEP * 0.105;
  const b = currentBall();
  sim.absorbFromAngle = b.angle;
  sim.absorbToAngle = b.angle + 0.34;
  sim.launchOmega0 = 0;
  sim.mode = 'absorb'; sim.phase = 'absorb'; sim.phaseT = 0;
  sim.cycleT = 0; sim.cycleNum = Math.floor(Math.random() * 37);
  sfx.absorb();
}

/* ============================ AUDIO (WebAudio, sin archivos) ============== */
const sfx = (() => {
  const MASTER_VOL = 0.62;
  let ctx = null, master = null, comp = null, white = null, brown = null;
  let ready = false, broken = false, muted = false;
  const plays = { ui: 0, diamond: 0, land: 0, win: 0, absorb: 0 };
  let rollSrc = null, rollFilter = null, rollLow = null, rollGain = null;
  let humSrc = null, humFilter = null, humGain = null, humOsc = null, humOscGain = null;

  function makeNoise(seconds, brownish) {
    const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
    if (!brownish) { for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1; }
    else {
      let b = 0, peak = 0;
      for (let i = 0; i < len; i++) { b = (b + 0.02 * (Math.random() * 2 - 1)) / 1.02; d[i] = b; peak = Math.max(peak, Math.abs(b)); }
      const k = 0.9 / (peak || 1);
      for (let i = 0; i < len; i++) d[i] *= k;
    }
    return buf;
  }
  function build() {
    comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14; comp.knee.value = 18; comp.ratio.value = 3; comp.attack.value = 0.004; comp.release.value = 0.22;
    master = ctx.createGain(); master.gain.value = muted ? 0 : MASTER_VOL;
    master.connect(comp); comp.connect(ctx.destination);
    white = makeNoise(1.6, false); brown = makeNoise(2.4, true);
    rollSrc = ctx.createBufferSource(); rollSrc.buffer = white; rollSrc.loop = true;
    rollFilter = ctx.createBiquadFilter(); rollFilter.type = 'bandpass'; rollFilter.frequency.value = 300; rollFilter.Q.value = 0.8;
    rollLow = ctx.createBiquadFilter(); rollLow.type = 'lowpass'; rollLow.frequency.value = 1700;
    rollGain = ctx.createGain(); rollGain.gain.value = 0;
    rollSrc.connect(rollFilter); rollFilter.connect(rollLow); rollLow.connect(rollGain); rollGain.connect(master);
    rollSrc.start();
    humSrc = ctx.createBufferSource(); humSrc.buffer = brown; humSrc.loop = true; humSrc.playbackRate.value = 0.65;
    humFilter = ctx.createBiquadFilter(); humFilter.type = 'lowpass'; humFilter.frequency.value = 120; humFilter.Q.value = 0.7;
    humGain = ctx.createGain(); humGain.gain.value = 0;
    humSrc.connect(humFilter); humFilter.connect(humGain); humGain.connect(master); humSrc.start();
    humOsc = ctx.createOscillator(); humOsc.type = 'sine'; humOsc.frequency.value = 44;
    humOscGain = ctx.createGain(); humOscGain.gain.value = 0.55;
    humOsc.connect(humOscGain); humOscGain.connect(humGain); humOsc.start();
    ready = true;
  }
  function ensure() {
    if (broken) return null;
    try {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) { broken = true; return null; }
        ctx = new AC(); build();
      }
      if (ctx.state === 'suspended') { const p = ctx.resume(); if (p && p.catch) p.catch(() => {}); }
      return ctx;
    } catch (err) { broken = true; return null; }
  }
  function usable() { const c = ensure(); return (c && !muted) ? c : null; }
  function active() { return (ctx && ready && !muted && !broken) ? ctx : null; }
  function setMuted(m) {
    muted = !!m;
    if (!muted) ensure();
    if (ctx && master) {
      try {
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setTargetAtTime(muted ? 0 : MASTER_VOL, ctx.currentTime, 0.025);
      } catch (err) {}
    }
  }
  function env(g, t0, a, d, peak) {
    g.gain.cancelScheduledValues(t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + a + d);
  }
  function tone(o) {
    if (!ctx) return;
    const t0 = ctx.currentTime + (o.delay || 0), attack = o.attack || 0.004;
    const osc = ctx.createOscillator(); osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(o.freq, t0);
    if (o.slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.slideTo), t0 + attack + o.dur);
    const g = ctx.createGain(); env(g, t0, attack, o.dur, o.gain || 0.05);
    osc.connect(g); g.connect(master);
    osc.start(t0); osc.stop(t0 + attack + o.dur + 0.05);
  }
  function noise(o) {
    if (!ctx) return;
    const t0 = ctx.currentTime + (o.delay || 0), attack = o.attack || 0.002;
    const src = ctx.createBufferSource(); src.buffer = o.brown ? brown : white;
    const f = ctx.createBiquadFilter(); f.type = o.type || 'bandpass';
    f.frequency.setValueAtTime(o.freq, t0); f.Q.value = o.q == null ? 1 : o.q;
    if (o.slideTo) f.frequency.exponentialRampToValueAtTime(Math.max(30, o.slideTo), t0 + attack + o.dur);
    const g = ctx.createGain(); env(g, t0, attack, o.dur, o.gain || 0.08);
    src.connect(f); f.connect(g); g.connect(master);
    src.start(t0, Math.random() * 0.7, attack + o.dur + 0.08);
    src.stop(t0 + attack + o.dur + 0.09);
  }
  function update() {
    if (!ready || !ctx || muted) return;
    const now = ctx.currentTime, bw = Math.abs(ballOmega), rw = Math.abs(rotorOmega);
    let rg = 0, rf = 300;
    if (sim.mode === 'idle') {
      const n = clamp((bw - 0.5) / 14.5, 0, 1);
      rg = lerp(0.050, 0.170, Math.pow(n, 0.72)); rf = lerp(300, 880, Math.pow(n, 0.65));
    } else if (sim.mode === 'spin' && sim.phase === 'orbit') {
      const n = clamp(bw / 14.5, 0, 1);
      rg = 0.008 + 0.170 * Math.pow(n, 0.85); rf = 260 + 640 * Math.pow(n, 0.7);
    } else if (sim.mode === 'spin') {
      const u = clamp(sim.phaseT / Math.max(0.1, sim.Tdrop), 0, 1), rem = Math.pow(1 - u, 1.35);
      rg = 0.105 * rem * (sim.dropHit ? 0.72 : 1.0); rf = 250 + 260 * rem;
    } else if (sim.mode === 'absorb') {
      const u = clamp(sim.phaseT / Math.max(0.05, sim.Tabsorb), 0, 1), b = Math.sin(Math.PI * u);
      rg = 0.022 + 0.040 * b; rf = 320 + 300 * b;
    }
    rollGain.gain.setTargetAtTime(rg, now, 0.045);
    rollFilter.frequency.setTargetAtTime(rf, now, 0.055);
    const hn = clamp((rw - 0.12) / 1.18, 0, 1);
    humGain.gain.setTargetAtTime(lerp(0.010, 0.036, hn), now, 0.12);
    humOsc.frequency.setTargetAtTime(lerp(43, 57, hn), now, 0.15);
    humFilter.frequency.setTargetAtTime(lerp(110, 190, hn), now, 0.15);
  }
  function uiClick(soft) {
    if (!usable()) return;
    plays.ui++;
    const v = soft == null ? 1 : soft;
    tone({ freq: 690, slideTo: 540, type: 'sine', dur: 0.045, gain: 0.05 * v, attack: 0.002 });
    noise({ freq: 2600, q: 2.2, dur: 0.02, gain: 0.035 * v, attack: 0.001 });
  }
  function diamondHit(k) {
    if (!active()) return;
    plays.diamond++;
    const v = ((k * 37) % 11) / 11;
    noise({ freq: 2100 + 700 * v, q: 2.4, dur: 0.05, gain: 0.30, attack: 0.001 });
    tone({ freq: 1250 + 170 * v, type: 'triangle', dur: 0.10, gain: 0.115, attack: 0.002 });
    tone({ freq: 1870 + 240 * v, type: 'sine', dur: 0.085, gain: 0.070, attack: 0.002 });
    tone({ freq: 3100 + 380 * v, type: 'sine', dur: 0.055, gain: 0.045, attack: 0.002 });
    tone({ freq: 190, slideTo: 120, type: 'sine', dur: 0.07, gain: 0.065, attack: 0.002 });
  }
  function land() {
    if (!active()) return;
    plays.land++;
    tone({ freq: 135, slideTo: 62, type: 'sine', dur: 0.20, gain: 0.22, attack: 0.004 });
    noise({ type: 'lowpass', freq: 760, q: 0.8, dur: 0.07, gain: 0.16, attack: 0.002 });
    noise({ freq: 1600, q: 1.7, dur: 0.032, gain: 0.070, delay: 0.085, attack: 0.001 });
    tone({ freq: 520, slideTo: 410, type: 'triangle', dur: 0.055, gain: 0.050, delay: 0.085, attack: 0.002 });
    noise({ freq: 1900, q: 1.8, dur: 0.026, gain: 0.042, delay: 0.150, attack: 0.001 });
    tone({ freq: 600, slideTo: 500, type: 'triangle', dur: 0.040, gain: 0.028, delay: 0.150, attack: 0.002 });
  }
  function win() {
    if (!active()) return;
    plays.win++;
    const notes = [523.25, 659.25, 783.99, 1046.50];
    for (let i = 0; i < notes.length; i++) {
      const d = 0.16 + i * 0.085;
      tone({ freq: notes[i], type: 'sine', dur: 0.55, gain: 0.135, delay: d, attack: 0.008 });
      tone({ freq: notes[i] * 2, type: 'triangle', dur: 0.30, gain: 0.032, delay: d, attack: 0.006 });
    }
  }
  function absorb() {
    if (!active()) return;
    plays.absorb++;
    noise({ type: 'bandpass', freq: 480, slideTo: 2500, q: 1.3, dur: 0.50, gain: 0.085, attack: 0.16 });
    tone({ freq: 660, slideTo: 1320, type: 'sine', dur: 0.36, gain: 0.045, delay: 0.10, attack: 0.05 });
    tone({ freq: 1320, slideTo: 1760, type: 'sine', dur: 0.28, gain: 0.030, delay: 0.20, attack: 0.04 });
  }
  const stats = () => ({ ready, muted, state: ctx ? ctx.state : 'none', plays: Object.assign({}, plays), roll: rollGain ? +rollGain.gain.value.toFixed(4) : 0, hum: humGain ? +humGain.gain.value.toFixed(4) : 0, masterGain: master ? +master.gain.value.toFixed(4) : null });
  return { ensure, update, setMuted, isMuted: () => muted, isReady: () => ready, stats, uiClick, diamondHit, land, win, absorb };
})();

/* ============================ WEBGL: DIBUJO =============================== */
gl.enable(gl.DEPTH_TEST);
gl.depthFunc(gl.LEQUAL);
gl.disable(gl.CULL_FACE);
if (BG) gl.clearColor(0.02, 0.10, 0.055, 1); else gl.clearColor(0, 0, 0, 0);
const IDENT = m4identity();
const drawList = [
  { mesh: feltMesh, mat: 0, variant: 0, rough: 0.9, tint: [1,1,1], rotor: false },
  { mesh: baseMesh, mat: 2, variant: 1, rough: 0.5, tint: [1,1,1], rotor: false },
  { mesh: bowlMesh, mat: 1, variant: 0, rough: 0.30, tint: [1,1,1], rotor: false },
  { mesh: trackMesh, mat: 2, variant: 0, rough: 0.14, tint: [1,1,1], rotor: false },
  { mesh: ringMesh, mat: 1, variant: 1, rough: 0.30, tint: [1,1,1], rotor: false },
  { mesh: railsMesh, mat: 3, variant: 0, rough: 0.075, tint: [0.96, 0.97, 0.99], rotor: false },
  { mesh: diamondBaseMesh, mat: 5, variant: 0, rough: 0.38, tint: [0.62, 0.40, 0.16], rotor: false },
  { mesh: gemMesh, mat: 3, variant: 2, rough: 0.025, tint: [0.96, 0.97, 0.99], rotor: false },
  { mesh: pocketMesh, mat: 4, variant: 0, rough: 0.55, tint: [1,1,1], rotor: true },
  { mesh: sepMesh, mat: 5, variant: 0, rough: 0.22, tint: [1.0, 0.66, 0.22], rotor: true },
  { mesh: coneMesh, mat: 1, variant: 2, rough: 0.28, tint: [1,1,1], rotor: true },
  { mesh: turretMesh, mat: 3, variant: 1, rough: 0.040, tint: [0.89, 0.88, 0.87], rotor: true },
  { mesh: drumMesh, mat: 3, variant: 1, rough: 0.060, tint: [0.88, 0.87, 0.86], rotor: true },
];

let simPaused = false;
function update(dt) {
  advanceSim(dt);
  sfx.update(dt);
}

function draw() {
  const W = state.W, H = state.H;
  if (W < 2 || H < 2) return;
  const avail = availRect(W, H);
  const frame = computeFrame(45, state, avail);
  const cam = buildCamera(45, state.persp, frame.Rpx, W, H, frame.shiftX, frame.shiftY);
  const ball = currentBall();
  const ballPos = [ball.r * Math.sin(ball.angle), ball.y, ball.r * Math.cos(ball.angle)];
  const rotorM = m4rotationY(rotorAngle);

  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.useProgram(prog);
  gl.uniformMatrix4fv(U.uView, false, cam.view);
  gl.uniformMatrix4fv(U.uProj, false, cam.proj);
  gl.uniform3fv(U.uCamPos, cam.eye);
  gl.uniform3fv(U.uBallPos, ballPos);
  gl.uniform1f(U.uBallOn, 1.0);
  for (const d of drawList) {
    if (!BG && d.mat === 0) continue;   // fondo transparente: el fieltro es el de la página
    gl.uniformMatrix4fv(U.uModel, false, d.rotor ? rotorM : IDENT);
    gl.uniform1i(U.uMat, d.mat);
    gl.uniform1f(U.uVariant, d.variant);
    gl.uniform1f(U.uRough, d.rough);
    gl.uniform3fv(U.uTint, d.tint);
    gl.bindVertexArray(d.mesh.vao);
    gl.drawArrays(gl.TRIANGLES, 0, d.mesh.count);
  }
  /* pelota (con estirón/zoom durante la absorción) */
  const bsx = ball.sx ?? 1, bsy = ball.sy ?? 1, bsz = ball.sz ?? 1;
  const ballScale = m4scaling3(BALL_R * bsx, BALL_R * bsy, BALL_R * bsz);
  const ballModel = m4mul(m4translation(ballPos[0], ballPos[1], ballPos[2]), m4mul(m4rotationY(ball.angle), ballScale));
  gl.uniformMatrix4fv(U.uModel, false, ballModel);
  gl.uniform1i(U.uMat, 6);
  gl.uniform1f(U.uVariant, 0);
  gl.uniform1f(U.uRough, 0.12);
  gl.uniform3f(U.uTint, 1, 1, 1);
  gl.uniform1f(U.uBallOn, 0.0);
  gl.bindVertexArray(ballMesh.vao);
  gl.drawArrays(gl.TRIANGLES, 0, ballMesh.count);
  gl.uniform1f(U.uBallOn, 1.0);
  /* destello de absorción */
  const absorbU = sim.mode === 'absorb' ? clamp(sim.phaseT / Math.max(0.05, sim.Tabsorb), 0, 1) : -1;
  const absorbGlow = absorbU >= 0 ? Math.pow(Math.sin(Math.PI * absorbU), 1.5) : 0;
  if (absorbGlow > 0.01) {
    const rx = cam.view[0], ry = cam.view[4], rz = cam.view[8];
    const ux = cam.view[1], uy = cam.view[5], uz = cam.view[9];
    const half = 0.135 * (0.62 + 0.55 * Math.sin(Math.PI * absorbU));
    const c = [ballPos[0], ballPos[1] + 0.015, ballPos[2]];
    const m = new Float32Array([
      rx * half, ry * half, rz * half, 0,
      ux * half, uy * half, uz * half, 0,
      0, 0, 1, 0,
      c[0], c[1], c[2], 1,
    ]);
    gl.useProgram(glowProg);
    gl.uniformMatrix4fv(GU.uView, false, cam.view);
    gl.uniformMatrix4fv(GU.uProj, false, cam.proj);
    gl.uniformMatrix4fv(GU.uModelG, false, m);
    gl.uniform1f(GU.uIntensity, absorbGlow * 2.15);
    gl.uniform1f(GU.uRot, 0.42 + absorbU * 1.1);
    gl.uniform3f(GU.uColor, 1.0, 0.85, 0.58);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.depthMask(false);
    gl.bindVertexArray(glowQuad);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.disable(gl.BLEND); gl.depthMask(true);
    gl.bindVertexArray(null);
    gl.useProgram(prog);
  }
}

/* ============================ CICLO DE VIDA / API ========================= */
let lastT = performance.now(), rafId = 0, destroyed = false;
function resize() {
  const rect = canvas.getBoundingClientRect();
  const cw = Math.max(1, Math.round(rect.width || canvas.clientWidth || 0));
  const ch = Math.max(1, Math.round(rect.height || canvas.clientHeight || 0));
  state.W = cw; state.H = ch;
  const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
  state.dpr = dpr;
  const bw = Math.max(1, Math.round(cw * dpr)), bh = Math.max(1, Math.round(ch * dpr));
  if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.uniform2f(U.uRes, canvas.width, canvas.height);
}
let ro = null;
if (window.ResizeObserver) { ro = new ResizeObserver(function () { resize(); }); ro.observe(canvas); }
window.addEventListener('resize', resize);
resize();

function render(now) {
  if (destroyed) return;
  rafId = requestAnimationFrame(render);
  if (simPaused) { lastT = now; return; }
  const dt = document.hidden ? 0 : Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
  lastT = now;
  if (dt > 0) update(dt);
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  if (canvas.width !== Math.max(1, Math.round(rect.width * state.dpr)) || canvas.height !== Math.max(1, Math.round(rect.height * state.dpr))) resize();
  draw();
}
requestAnimationFrame(render);

/* Audio: se desbloquea con el primer gesto del usuario y los clicks de controles suenan */
function onFirstGesture(ev) {
  if (sfx.isMuted()) return;
  sfx.ensure();
  if (ev.type === 'pointerdown' && ev.target && ev.target.closest) {
    if (ev.target.closest('.rlt-spin-btn, .rlt-chip-btn, .rlt-call-btn, .rlt-actions .btn, .rlt-view-thumb, .rlt-sound-btn, .rlt-tab, .rlt-cell, .rlt-zone')) sfx.uiClick(0.5);
  }
}
window.addEventListener('pointerdown', onFirstGesture, { capture: true, passive: true });
window.addEventListener('keydown', onFirstGesture, { capture: true });

function spinTo(number, opts) {
  opts = opts || {};
  const num = Number(number);
  const idx = NUMBERS.indexOf(num);
  if (idx < 0) return Promise.reject(new Error('Número inválido para la rueda: ' + number));
  if (pendingResolve) return Promise.reject(new Error('La rueda ya está girando'));
  if (sim.mode === 'result') { sim.mode = 'settled'; sim.phase = 'settled'; sim.phaseT = 0; }
  if (sim.mode !== 'settled' && sim.mode !== 'idle') return Promise.reject(new Error('La rueda no está lista para girar'));
  sim.quick = !!opts.quick;
  sim.Torb = sim.quick ? 1.25 : 3.35;
  sim.Tresult = sim.quick ? 0.45 : 0.9;
  sim.Tabsorb = sim.quick ? 0.30 : 0.52;
  return new Promise(function (resolve) {
    pendingResolve = resolve;
    if (sim.mode === 'settled') beginAbsorb(idx); else launchSpin(idx);
  });
}

function estado() {
  return {
    mode: sim.mode, phase: sim.phase, phaseT: +sim.phaseT.toFixed(3), quick: sim.quick, winner: sim.winner, winnerNumber: sim.winner >= 0 ? NUMBERS[sim.winner] : null,
    lastWinnerNumber: sim.lastWinner >= 0 ? NUMBERS[sim.lastWinner] : null,
    Torb: sim.Torb, Tdrop: +sim.Tdrop.toFixed(3), Tabsorb: sim.Tabsorb, dropHit: sim.dropHit, dropHitK: sim.dropHitK,
    dropHitAge: sim.dropHit ? +(sim.phaseT - sim.dropHitT).toFixed(3) : null,
    ball: { angle: ballIdleAngle, rotorAngle, r: +currentBall().r.toFixed(4), y: +currentBall().y.toFixed(4), omega: +ballOmega.toFixed(3) },
    rotorOmega: +rotorOmega.toFixed(3), lockDelta: sim.lockDelta, deltaT: sim.deltaT, delta0: sim.delta0,
    pending: !!pendingResolve, audio: sfx.stats(), paused: simPaused,
  };
}
function setMuted(m) { sfx.setMuted(!!m); }
function toggleMuted() { sfx.setMuted(!sfx.isMuted()); return sfx.isMuted(); }
function ensureAudio() { return sfx.ensure(); }
function uiClick(soft) { sfx.uiClick(soft); }
function pause(v) { simPaused = v !== false; lastT = performance.now(); }
function step(dt) { simPaused = true; update(Math.max(0, Number(dt) || 0)); draw(); return estado(); }
function advance(sec) {
  simPaused = true;
  let rest = Math.max(0, Number(sec) || 0);
  while (rest > 1e-6) { const d = Math.min(1 / 60, rest); update(d); rest -= d; }
  draw();
  return estado();
}
function destroy() {
  destroyed = true; cancelAnimationFrame(rafId);
  if (ro) { try { ro.disconnect(); } catch (e) {} }
  window.removeEventListener('resize', resize);
  window.removeEventListener('pointerdown', onFirstGesture, { capture: true });
  window.removeEventListener('keydown', onFirstGesture, { capture: true });
  if (ctxAudioSafe()) { /* deja el contexto del navegador cerrarse solo */ }
}
function ctxAudioSafe() { return false; }

return {
  version: '2.0', background: BG,
  spinTo, estado, setMuted, toggleMuted, isMuted: sfx.isMuted, ensureAudio, uiClick, stats: sfx.stats,
  pause, step, advance, resize, destroy,
  get canvas() { return canvas; },
};

    } catch (err) {
      return null;
    }
  }
};
})();
