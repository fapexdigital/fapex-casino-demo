# Fapex Digital — Casino Demo

Demo local y **educativa** de un casino online con **71 juegos** de Pragmatic Play en su modo demo
público: slots, Megaways, Hold & Spin y clásicos. Todo el dinero es **ficticio**: no hay depósitos,
retiros, KYC ni jugadores reales. Sirve para ver las piezas que hay detrás de un casino: registro,
sesión, saldo, historial de movimientos, catálogo de juegos y dónde entraría el proveedor de verdad.

## Marca y estética

- **Marca de trabajo:** `Fapex Digital` (tagline `Casino Demo`, badge `DEMO`). Vive en una sola constante, `BRAND`, al principio de `server.mjs`: cambiando `name`, `short`, `short2`, `tagline` y `badge` se actualiza el header, el logo, el `<title>` de todas las páginas, el login y el footer. El header y el login usan el wordmark `FAPEX DIGITAL` recortado de `public/own-covers/fapex-logo.jpg` (`fapex-logo-crop.png`, con el logo SVG de siempre como fallback si la imagen no carga); el favicon se sirve en `/favicon.svg`.
- **Sistema de diseño:** casino premium oscuro con variables CSS en `:root` (`public/styles.css`): base `#0A0E17`, superficies `#111827`, acento dorado `#F5C451`, verde esmeralda `#22C55E` para éxito y rojo `#EF4444` para error; escalas de radios, sombras, espaciados, tipografías y transiciones (150–250 ms). Tipografía con stack de sistema (`'Segoe UI', system-ui…`) y números con `font-variant-numeric: tabular-nums`.
- **Cero dependencias externas:** sin CDN, sin Google Fonts ni iconos por URL. Los iconos son SVG inline propios (`ICON_PATHS` en `server.mjs`), los 6 símbolos de Frutas 3x3 son SVG locales en `public/symbols/` y la única URL remota es el iframe del modo demo de Pragmatic en `/casino`.
- **Páginas:** login/registro con panel de marca dividido; lobby con hero de Frutas 3x3, cards de los tres juegos propios, carrusel de Populares, buscador y chips de filtro, grilla 4/3/2 columnas con hover; `/juego` con máquina de slot, rodillos animados, línea de pago, resaltado ganador, chips de apuesta e historial de 10 giros; `/crash` multijugador con ronda global compartida por SSE, escenario espacial compacto (base de lanzamiento, nave 3D, vapor, cuenta regresiva 3·2·1, despegue, explosión y fondo de nebulosa), multiplicador gigante, botón APOSTAR/COBRAR, auto-cobro server-side, sala en vivo, historial de pills y provably fair; `/ruleta` con mesa europea completa (37 números), rueda SVG propia con bola animada, selector de fichas, historial de 10 giros y tabla de pagos; `/casino` con barra de juego e iframe; `/wallet` con cards de saldo e historial; backoffice (`/admin`, `/admin/user/:id`, `/admin/reports`, `/audit`) con subnav propio, KPIs, tablas con scroll horizontal y estados vacíos.
- **Responsive y accesibilidad:** de 360 px a 1440 px+, header con menú compacto en móvil (`public/app.js`), foco visible, contraste AA y soporte de `prefers-reduced-motion`. Los avisos legales (+18, saldo ficticio, nota de Pragmatic y solo lectura de la billetera) se mantienen.
- **Saldo del usuario demo** al cierre de esta iteración (14/12/2026, `demo@demo.com`): **US$ 1.099,02** (109.902 centavos en saldo real, US$ 0,00 en bono), partiendo de US$ 1.120,00; la diferencia son apuestas de verificación en los juegos propios (Frutas 3x3, Crash y Ruleta). El Crash multijugador se verificó en vivo con una apuesta de US$ 2,00 que cobró a 1,08× (US$ 2,16): 109.886 → 109.902 centavos, con `/audit` en invariante 0,00 y caché = ledger.

## 1. Cómo correrlo

```bash
node server.mjs
```

Después abrí <http://localhost:3000>.

- No hace falta `npm install`: no hay dependencias. Solo módulos nativos de Node (`http`, `sqlite`, `crypto`, `fs`, `path`).
- Necesitás Node 22+ (usa `node:sqlite`). Probado con Node v26.
- Puerto configurable: `PORT=4000 node server.mjs`.
- La base `casino.db` se crea sola la primera vez, con el usuario de prueba ya sembrado.

**Credenciales de prueba:**
- Jugador: `demo@demo.com` / `demo1234`
- Administrador: `admin@demo.com` / `admin1234`

## Roles y backoffice

- **`player`**: usa el lobby, `/juego` (Frutas 3x3), `/crash` y `/ruleta` (los tres juegos propios, que sí mueven su saldo), `/casino` (iframe demo de Pragmatic) y `/wallet` (solo lectura: saldo real, bono, total e historial). No puede cargar/retirar fichas ni entrar a `/admin`, `/admin/*` o `/audit` (HTTP 403).
- **`admin`**: al loguearse cae en `/admin`. Tiene dashboard con KPIs (jugadores, congelados, saldos, depositado/retirado/apostado/ganado, GGR y margen), ficha de jugador `/admin/user/:id` para cargar, retirar, ajustar (positivo o negativo, nunca deja saldo negativo) y congelar/descongelar, reportes `/admin/reports` con GGR de los últimos 14 días, exportación `/admin/reports.csv` y `/audit`.
- Toda carga, retiro, ajuste o freeze exige un `motivo` de al menos 3 caracteres y se registra en `admin_actions` con `action`, `user_id`, `amount_cents`, `reason`, `admin_user_id`, `admin_email` y `created_at`.
- Una cuenta congelada (`users.frozen = 1`) no puede loguearse ("Cuenta congelada, contactá a soporte") y el wallet API rechaza `/api/wallet/bet` con `ACCOUNT_FROZEN`. `/api/wallet/balance` y `/api/wallet/win` siguen respondiendo.

## 2. Qué hace cada archivo

| Archivo | Para qué sirve |
|---|---|
| `server.mjs` | El backend HTTP: rutas, render de HTML, sesiones, estáticos, `/wallet` (solo lectura), backoffice `/admin` (dashboard, ficha de jugador, reportes y CSV), `/audit` y los 4 endpoints del wallet API. |
| `src/db.mjs` | Conexión SQLite, migraciones versionadas (v1 → v2 → v3: roles, `frozen` y admin de `admin_actions`) y helpers de transacción. Además asegura en cada arranque las tablas idempotentes de los juegos nuevos: `crash_rounds` y `roulette_spins`. |
| `src/ledger.mjs` | **El motor de fichas**: cuentas, asientos de doble entrada, depósito/retiro/ajuste/apuesta/premio/rollback, auditoría, integridad, totales globales y reporte GGR diario. |
| `src/wallet.mjs` | Firma HMAC-SHA256 del body, secret del wallet API y helpers de respuesta. |
| `src/own-game.mjs` | **Juego propio "Frutas 3x3"**: símbolos, pesos, tabla de pagos, calibración de RTP, sorteo con `crypto.randomInt`, pago y simulación. Sin DB ni red. |
| `src/crash.mjs` | **Juego propio "Crash"** (puro, sin DB ni red): punto de crash con house edge 1%, curva `exp(0,15·t)`, `evaluateRound()` con reloj del servidor, validación de apuesta, pago y simulación de RTP. |
| `src/ruleta.mjs` | **Juego propio "Ruleta europea"** (puro, sin DB ni red): 37 números, colores estándar, validación de fichas, multiplicadores de pago (×36/×3/×2), evaluación del giro, orden de la rueda y simulación de RTP. |
| `tests/wallet.test.mjs` | Los 11 tests del motor (incluye el de concurrencia de 100 apuestas). |
| `tests/admin.test.mjs` | 3 tests de integración HTTP: jugador bloqueado en `/admin` (403), admin que carga fichas con registro en `admin_actions`, y jugador congelado sin login ni apuestas (`ACCOUNT_FROZEN`). |
| `tests/own-game.test.mjs` | 8 tests de Frutas 3x3: RTP con 1.000.000 de giros, giro con/sin premio, saldo insuficiente, apuesta fuera de rango, jugador congelado, invariante global tras 50 giros y rollback si falla el `win`. |
| `tests/crash.test.mjs` | **Nuevo.** 6 tests de Crash: RTP con 200.000 rondas, bet + cashout con premio, ronda perdida por crash, rechazos sin mover plata, rollback si falla el `win` e invariante global tras una tanda mixta de Crash + Ruleta. |
| `tests/ruleta.test.mjs` | **Nuevo.** 6 tests de Ruleta: RTP simulado (rojo y pleno, 100.000 giros cada uno), giro con premio, giro perdedor, validación de tipos/valores/montos, rechazos sin saldo/congelado/sin sesión y rollback si falla el `win`. |
| `tests/_bet-worker.mjs` | Worker que usa el test de concurrencia para lanzar apuestas en paralelo. |
| `tools/mock-provider.mjs` | Simulador del proveedor: firma requests y dispara escenarios (`normal`, `burst`, `retry`, `rollback`). |
| `tools/simulate-own-game.mjs` | Simulador de RTP de Frutas 3x3 (1.000.000 de giros por defecto, opcional `--seed` y RTP objetivo). |
| `wallet.secret` | Secreto compartido para firmar los requests del wallet API. Se genera solo. |
| `public/styles.css` | Hoja de estilos única por secciones: variables de diseño (`:root`), base oscura premium (`#0A0E17` / dorado `#F5C451` / verde `#22C55E`), header, auth, lobby, juego propio, billetera, backoffice, auditoría y responsive (360–1440+). |
| `public/app.js` | JS local de UI sin frameworks: menú móvil del header y botones del carrusel "Populares". |
| `public/symbols/` | Los 6 símbolos SVG propios de Frutas 3x3 (`cereza`, `limon`, `naranja`, `uva`, `sandia`, `campana`). |
| `public/favicon.svg` | Favicon SVG propio de Fapex Digital (se sirve en `/favicon.svg`). |
| `data/games.json` | Catálogo de los 71 juegos. El server lo lee una vez al arrancar. |
| `public/covers/` | Portadas locales (`<symbol>.webp` / `<symbol>.svg`) y `fallback/<symbol>.svg` de respaldo. |
| `casino.db` | Base SQLite con `users`, `sessions`, `accounts`, `wallets`, `ledger_entries`, `ledger_lines`, `bets`, `admin_actions`, `crash_rounds` y `roulette_spins`. Se genera y migra sola. |
| `session.secret` | Secreto HMAC de 32 bytes para firmar la cookie. Se genera solo la primera vez y queda en disco para que las sesiones sobrevivan a un reinicio. |
| `README.md` | Este archivo. |

## 3. El catálogo de juegos

Hay **71 juegos cargados** en `data/games.json`, todos del modo demo público de Pragmatic Play:

| Categoría | Juegos |
|---|---|
| Slots | 52 |
| Megaways | 7 |
| Hold & Spin | 6 |
| Clásicos | 6 |

Cada entrada tiene esta forma:

```json
{ "symbol": "vs20fruitsw", "name": "Sweet Bonanza", "provider": "Pragmatic Play",
  "category": "Slots", "cover": "/covers/vs20fruitsw.svg", "rtp": null }
```

**Cómo se armó (verificado, no inventado).** Primero se probaron **407 símbolos** candidatos contra el
modo demo público del proveedor:

```
https://demogamesfree.pragmaticplay.net/gs2c/openGame.do
  ?gameSymbol=<SYMBOL>&websiteUrl=<encoded>&jurisdiction=99&lang=ES
```

Se aceptó un símbolo solo si la respuesta era `200`, pesaba más de 5 KB, no decía
`Sorry, an error has occurred` y traía un `<title>` con el nombre real del juego. Aprobaron **401**.
De esos se eligieron 71 (los más reconocidos, cubriendo las cuatro categorías) y el `name` de cada fila
de `games.json` es exactamente el `<title>` que devolvió el proveedor. Ningún juego del catálogo está
puesto a mano.

**Cómo se descargaron las portadas.** El mapeo nombre → imagen se sacó del JSON de juegos del sitio de
referencia (`maker: "pragmatic"`, campo `image` apuntando a `cdn.content360.games/covers/...`). Cada
portada se descargó a `public/covers/<symbol>.<ext>` y quedó servida localmente por el server: **la demo
no depende de ese CDN para mostrar el lobby**. Se validó que cada archivo respondiera, pesara más de
5 KB y tuviera header de imagen.

- 65 portadas reales del CDN (56 `.webp` + 9 `.svg` vectoriales).
- 6 juegos sin portada en ese CDN (Gates of Aztec, Gates of Gatot Kaca, Gatot Kaca's Fury, Bonanza Gold,
  Mahjong Wins, Money Roll) usan un **SVG de respaldo** generado con el nombre, un degradé y la marca
  del proveedor. Además se genera el respaldo de **todos** los juegos en `public/covers/fallback/`, que es
  lo que muestra el `onerror` si una portada no carga: nunca queda un hueco ni una imagen rota.

### Cómo agregar un juego nuevo (3 pasos)

1. **Buscar el símbolo.** Probá el candidato en el navegador:
   `https://demogamesfree.pragmaticplay.net/gs2c/openGame.do?gameSymbol=<SYMBOL>&websiteUrl=https%3A%2F%2Flocalhost%3A3000&jurisdiction=99&lang=ES`
   Los símbolos de Pragmatic siguen el patrón `vs<líneas><código>` (`vs20…`, `vs243…`, `vs1024…`) o
   `vsways…` para Megaways.
2. **Verificar el demo.** Tiene que devolver `200`, cargar el juego y mostrar su nombre en el `<title>`.
   Si aparece `Sorry, an error has occurred` o pesa ~500 bytes, ese símbolo no sirve.
3. **Agregarlo.** Sumá la fila a `data/games.json` (`symbol`, `name` = título real, `provider`,
   `category`, `cover`, `rtp`) y bajá la portada a `public/covers/<symbol>.webp`. Si no hay portada,
   generá un SVG en `public/covers/fallback/<symbol>.svg`. No hace falta tocar `server.mjs`: el catálogo
   se lee al arrancar, así que reiniciá el proceso y aparece en el lobby, en el buscador y en los filtros.

## 4. Cómo funcionan la sesión y el hash

**Contraseña.** Cuando te registrás, se genera un salt aleatorio de 16 bytes y se corre `scrypt(pass, salt, 64)`,
que es deliberadamente lento y consume memoria para que probar millones de contraseñas sea caro. En la base
se guardan el salt y el hash resultante, **nunca la contraseña**. Al loguearte se repite el cálculo con el salt
guardado y se comparan los dos buffers con `timingSafeEqual`, que tarda lo mismo acierte o falle, así nadie
puede deducir la contraseña midiendo tiempos de respuesta.

**Sesión.** Al entrar se genera un token de 32 bytes aleatorios, se guarda en `sessions` con vencimiento a 24 h
y se manda al navegador en la cookie `demo_session` como `token.firma`, donde la firma es un HMAC-SHA256 del token
con el secreto del server. La cookie es `HttpOnly` (JavaScript no la puede leer, así un XSS no se la roba) y
`SameSite=Lax` (no viaja en POST de otros sitios, lo que frena CSRF). En cada request se verifican dos cosas:
que la firma sea válida (rechaza cookies inventadas) y que el token exista en `sessions` sin estar vencido
(rechaza sesiones revocadas por logout o expiradas). El logout borra la fila, así que el token muere en el server
aunque alguien lo tenga copiado.

## 5. Dónde enchufa el proveedor real

Esta demo muestra la parte "casino" (usuarios, saldo, historial), pero el juego corre en un iframe con el
**modo demo del proveedor**, que trae su propio crédito de prueba. Por eso, cuando jugás, **tu saldo no se mueve**.
Para que se mueva hay que conectar dos cosas: el *launch* autenticado y la *seamless wallet*.

### (a) Autenticación contra el agregador

En vez de una URL fija, el server pide un token de sesión de juego. El `agent_code` y el `secret` viven en
variables de entorno, nunca en el código ni en el repo:

```js
// POST /auth  →  se hace UNA vez al arrancar (o se cachea hasta que venza)
const res = await fetch(`${AGGREGATOR}/auth`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    agent_code: process.env.AGENT_CODE,    // te lo da el agregador
    secret:     process.env.AGGREGATOR_SECRET,
  }),
});
const { token, expires_in } = await res.json();
```

### (b) Launch del juego (reemplaza la URL demo hardcodeada)

En `server.mjs`, la función `demoUrl(symbol)` (que hoy devuelve la URL pública del modo demo) se
reemplaza por una URL que se pide en el momento, atada a **tu** usuario y a **tu** sesión. El proveedor
devuelve una URL con un token de un solo uso: si la reusás o la comparte otro, no abre.

```js
// GET /casino?game=<symbol>
const launch = await fetch(`${AGGREGATOR}/game/launch`, {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    agent_code:    process.env.AGENT_CODE,
    game_symbol:   game.symbol,        // 'vs20fruitsw' (viene del catálogo)
    player_id:     String(user.id),    // el jugador en TU sistema
    currency:      'USD',
    lang:          'es',
    platform:      'web',
    return_url:    'https://tucasino.com/lobby',
  }),
});
const { game_url } = await launch.json();  // <iframe src={game_url}>
```

La diferencia clave: esa `game_url` lleva un token de sesión de juego real, así que el proveedor sabe
**quién** está jugando y a qué wallet pedirle el saldo. La URL demo no tiene dueño: por eso no puede tocar
tu base.

### (c) Seamless wallet: los 4 endpoints que el proveedor te llama

Con wallet seamless, el saldo **sigue viviendo en tu base**. El proveedor no lo copia: cada vez que el jugador
apuesta o gana, te llama por HTTP y espera que vos muevas el saldo y le confirmes. Son cuatro endpoints:

```js
// POST /wallet/balance  →  "¿cuánto tiene el jugador 42?"
{ player_id, currency }
→ { balance: 100000, currency: 'USD' }

// POST /wallet/bet  →  debita la apuesta, ANTES de girar
{ transaction_id, round_id, player_id, amount: 500, currency, game: 'vs20fruitsw', timestamp }
→ { balance: 99500, transaction_id, status: 'ok' }

// POST /wallet/win  →  acredita el premio del giro
{ transaction_id, round_id, player_id, amount: 1250, currency, ... }
→ { balance: 100750, transaction_id, status: 'ok' }

// POST /wallet/rollback  →  deshace una transacción (timeout, error de red, ronda anulada)
{ transaction_id, rollback_transaction_id, player_id, amount, ... }
→ { balance: 99500, transaction_id: rollback_transaction_id, status: 'ok' }
```

Tres reglas que no se pueden saltear:

1. **Firma HMAC.** Cada request trae un header tipo `X-Signature` calculado con el `secret` sobre el body
   crudo. Se recalcula y se compara con `timingSafeEqual`; si no coincide, se responde 401 y no se toca nada.
   Sin esto, cualquiera podría llamar a `/wallet/win` y acreditarse premios.
2. **Idempotencia por `transaction_id`.** El proveedor reintenta si se le corta la red. Hay que guardar cada
   `transaction_id` procesado con un `UNIQUE` en la misma transacción SQL que mueve el saldo: si llega repetido,
   se devuelve la **misma** respuesta sin volver a debitar ni acreditar. Sin esto, un reintento cobra la apuesta
   dos veces o paga el premio dos veces.
3. **Todo en una transacción SQL.** `SELECT balance` + `UPDATE` + `INSERT` del movimiento tienen que ir juntos,
   si no dos requests simultáneos pisan el saldo.

Esos tres puntos explican por qué, en los **juegos de Pragmatic** de esta demo, el saldo no se mueve: el
iframe está en modo demo y nadie llama a `/wallet/bet`. El **juego propio "Frutas 3x3"** (sección 9) sí hace
ese circuito completo: llama a estos cuatro endpoints firmados por HTTP real y por eso cada giro debita y
acredita en el ledger, moviendo la billetera giro a giro.

## 6. Limitaciones de la demo

- **Dos modos de saldo:** los 71 juegos de Pragmatic usan el crédito demo del proveedor (no mueven la billetera); solo los tres juegos propios (Frutas 3x3, Crash y Ruleta europea) juegan contra el saldo ficticio de la billetera.
- **Sin pagos reales:** no hay pasarela ni conciliación. Las cargas y retiros son ficticios y los gestiona únicamente un administrador desde el backoffice.
- **Sin KYC ni control de edad:** solo hay un badge +18 informativo. No hay verificación de identidad, documentos ni listas de sanciones.
- **Sin multiplataforma real:** es un único proceso Node en localhost, sin HTTPS, sin balanceador, sin réplicas de base, sin mobile app.
- **Sin juego responsable real:** no hay límites de depósito, autoexclusión, ni detección de conducta problemática.
- **Backoffice con roles básicos:** `/admin` y `/audit` exigen rol `admin`, pero es una demo local sin 2FA, permisos granular ni separación de funciones. En producción iría detrás de staff autenticado con MFA y auditoría externa.
- **Un solo proveedor:** los 71 juegos son de Pragmatic Play porque es el único modo demo público que se verificó. La arquitectura del catálogo (`data/games.json`) soporta cualquier proveedor que tenga `symbol` y URL de demo, pero acá no hay otros verificados.

## 7. El motor de fichas (doble entrada)

Vive en `src/ledger.mjs`. La regla: **el saldo no se guarda, se calcula**. La verdad son los movimientos
(`ledger_entries` + `ledger_lines`, append-only), y `wallets` es solo un caché que se puede reconstruir.

**Convención:** `saldo(cuenta) = SUM(créditos) − SUM(débitos)`. Con esa convención,
`SUM(saldo de todas las cuentas) = 0` **siempre**. Si alguna vez no da cero, se creó plata de la nada.

Cada movimiento es un asiento con dos líneas que suman cero:

| kind | Débito | Crédito |
|---|---|---|
| `deposit` | `system:house` | `user:<id>:real` o `:bonus` |
| `withdrawal` | `user:<id>:real` | `system:house` |
| `bet` | `user:<id>:real` (y `:bonus` si no alcanza) | `system:house` |
| `win` | `system:house` | `user:<id>:real` |
| `rollback` | `system:house` | `user:<id>:real` |
| `opening_balance` | `system:house` | `user:<id>:real` |

Las cuentas son `system:house`, `system:bonus_pool` y, por jugador, `user:<id>:real` y `user:<id>:bonus`.

**Las reglas que la DB hace cumplir (no dependen de la buena voluntad del código):**

- **Enteros en centavos** en todos lados. Nunca float.
- **Append-only:** triggers en SQLite que hacen `RAISE(ABORT)` si alguien intenta `UPDATE` o `DELETE` sobre
  `ledger_entries` o `ledger_lines`. Un error se corrige con un asiento compensatorio, no borrando.
- **`CHECK (real_cents >= 0)` y `CHECK (bonus_cents >= 0)`** en `wallets`.
- **`ref` / `transaction_id` con `UNIQUE`** → idempotencia. Si llega repetido no mueve plata y devuelve lo mismo.
- **`BEGIN IMMEDIATE` + chequeo dentro del `UPDATE`**:

  ```sql
  UPDATE wallets SET real_cents = real_cents - :m
   WHERE user_id = :u AND real_cents >= :m
  ```

  Si `changes() == 0`, no había saldo → `ROLLBACK`. Nunca se lee el saldo, se decide y después se escribe.

## 8. El wallet API (lo que llamaría el proveedor)

Los 4 endpoints que el agregado/proveedor llama antes y después de cada giro. Todos `POST`, JSON, respuesta
**siempre 200** (el error viaja en el body):

| Endpoint | Body | Qué hace |
|---|---|---|
| `/api/wallet/balance` | `player_id` | devuelve el saldo |
| `/api/wallet/bet` | `transaction_id, player_id, round_id, game, amount` | descuenta; rechaza con `INSUFFICIENT_FUNDS` si no alcanza o `ACCOUNT_FROZEN` si la cuenta está congelada |
| `/api/wallet/win` | `transaction_id, player_id, round_id, amount` | acredita |
| `/api/wallet/rollback` | `transaction_id, player_id, original_transaction_id` | devuelve una apuesta |

**Firma:** header `X-Signature` = `HMAC-SHA256(wallet.secret, rawBody)` en hex. Firma inválida → HTTP 401 y
`INVALID_SIGNATURE`. El secret está en `wallet.secret` (se genera solo la primera vez).

```
OK:    {"balance":"100000","currency":"USD","transaction_id":"..."}
Error: {"error":{"code":"INSUFFICIENT_FUNDS|ACCOUNT_FROZEN|INVALID_SIGNATURE|DUPLICATE_TRANSACTION|PLAYER_NOT_FOUND|INVALID_AMOUNT","message":"..."}}
```

`amount` va en **centavos** y como número. `balance` vuelve como **string** de centavos (así lo esperan los
proveedores). Reintentar el mismo `transaction_id` devuelve el mismo resultado sin mover plata; reusarlo con
otro contenido da `DUPLICATE_TRANSACTION`.

## 9. El juego propio (Frutas 3x3)

Es un slot de **3 carretes y 1 línea de pago** hecho en casa (`src/own-game.mjs` + `server.mjs`) y es uno de los tres juegos propios
(Frutas 3x3, Crash y Ruleta europea) que **mueven tu billetera**: cada giro se cobra y se paga contra el wallet API firmado
con HMAC, igual que lo haría un proveedor externo. Se entra desde el hero del lobby o desde `/juego`.

### Reglas

- 3 carretes independientes, 6 símbolos con peso entero: 🍒 cereza, 🍋 limón, 🍊 naranja, 🍇 uva, 🍉 sandía y 🔔 campana.
- Apuesta: entero en centavos entre **10 y 5.000** (USD 0,10 a USD 50,00). Fuera de rango o no entero → `INVALID_BET` (HTTP 400).
- **3 iguales** → paga la tabla (× apuesta). **2 iguales** → devuelve la apuesta (×1). **3 distintos** → no paga.
- **Tope por giro:** 50× la apuesta (con esta tabla el máximo posible es 20×, campana).
- El resultado lo sortea **siempre el servidor** con `crypto.randomInt`; el cliente solo manda `{ betCents }`.
- Sesión de jugador obligatoria (sin sesión → 401; cuenta congelada → 403 `ACCOUNT_FROZEN`).

### Tabla de premios y RTP

Pesos: los cinco símbolos chicos pesan 1.000 cada uno; el peso de la campana se **calibra automáticamente**
para que el RTP teórico dé el objetivo (`OWN_GAME_RTP`, default 0,95 → campana = 1.952 sobre 6.952).

| Símbolo | Pago 3 iguales | Probabilidad por carrete (RTP 95%) |
|---|---:|---:|
| 🔔 Campana | ×20 | 28,08 % |
| 🍒 Cereza | ×10 | 14,38 % |
| 🍋 Limón | ×5 | 14,38 % |
| 🍊 Naranja | ×4 | 14,38 % |
| 🍇 Uva | ×3 | 14,38 % |
| 🍉 Sandía | ×2 | 14,38 % |

Probabilidad de pagar algo (2 o 3 iguales): 47,30 %. RTP teórico exacto:
`RTP = Σ p_i³ · pago3_i + Σ 3·p_i²·(1−p_i) · 1 = 94,9989 %` para el default 0,95.
Verificado por simulación de 1.000.000 de giros: **94,9427 %** medido (−0,056 pp vs teórico, tolerancia ±0,5 pp;
seed `20261214`).

### Cómo se cambia el RTP

`OWN_GAME_RTP` acepta fracción (`0.94`) o porcentaje (`94` o `94%`), entre **0,93 y 0,97**:

```bash
OWN_GAME_RTP=0.94 node server.mjs
# PowerShell: $env:OWN_GAME_RTP='0.94'; node server.mjs
```

El server recalibra el peso de la campana al arrancar y muestra el RTP teórico en el log. Un valor fuera de
rango se ignora con un aviso y se usa 0,95. El valor actual se ve también en `/juego` y en el lobby.

### Cómo se corre la simulación

```bash
node tools/simulate-own-game.mjs                              # 1.000.000 giros, crypto.randomInt, RTP 0,95
node tools/simulate-own-game.mjs 1000000 --seed=20261214     # reproducible (mulberry32)
node tools/simulate-own-game.mjs 1000000 0.94                 # otro RTP objetivo
OWN_GAME_RTP=0.96 node tools/simulate-own-game.mjs 2000000    # respeta la env
```

El test 1 de `tests/own-game.test.mjs` corre la misma simulación de 1.000.000 de giros (seed fija, ~0,3 s)
con la función pura `simulateRtp()` de `src/own-game.mjs`: exige que el RTP medido quede a ±0,5 pp del teórico
y dentro de 93%–97%.

### El circuito de plata (todo por HTTP real y firmado)

```
cliente (navegador, /juego)
   │  POST /api/own-game/spin  { betCents }   + cookie de sesión
   ▼
server.mjs  ── valida sesión, jugador no congelado y apuesta en rango
   │  transaction_id = own-<random>  (round_id = mismo id)
   │  signedWalletCall('/api/wallet/bet', {...})     X-Signature: HMAC-SHA256(body crudo, wallet.secret)
   ▼  (HTTP real al mismo server: POST /api/wallet/bet)
wallet API ── INSUFFICIENT_FUNDS / ACCOUNT_FROZEN → error al cliente, no se movió nada
   │           OK → debitó la apuesta en el ledger (kind bet)
   ▼
server.mjs  ── sortea 3 carretes con crypto.randomInt (el cliente nunca decide)
   │           calcula el premio con payoutFor(reels, betCents) (tope 50×)
   ├─ premio > 0 → signedWalletCall('/api/wallet/win', { transaction_id: own-w-<random>, amount: premio })
   │                 → kind win en el ledger
   └─ si falla el sorteo, el win o cualquier cosa después del bet:
         signedWalletCall('/api/wallet/rollback', { transaction_id: own-r-<random>, original_transaction_id: own-… })
           → kind rollback en el ledger; la apuesta nunca queda huérfana
   ▼
respuesta: { reels, winCents, balanceCents, betCents, transactionId }
```

`signedWalletCall(path, payload)` usa el mismo `WALLET_SECRET` y la misma URL base (`http://127.0.0.1:<PORT>`)
que el server; no hay secret ni puerto duplicados. `balanceCents` sale de la respuesta del wallet API
(`balance`), así que la UI muestra siempre el saldo real.

Como el juego entra por `/api/wallet/bet` y `/api/wallet/win`, queda en todo el sistema sin tocar el ledger:
historial de `/wallet` (kind `bet` y `win`, refs `own-…` / `own-w-…`), `/audit` (invariante global en 0,00 y
caché = ledger) y los totales/GGR de `/admin` y `/admin/reports` (incluyen los giros del juego propio).

Hooks de test (solo con `OWN_GAME_TEST_HOOKS=1`): `OWN_GAME_TEST_FAIL_WIN=1` hace fallar el `win` después del
`bet` para probar el rollback, y `OWN_GAME_TEST_FORCE_REELS=campana,campana,campana` fuerza un resultado.

## 10. Crash multijugador (juego propio)

Es un juego de **ronda global compartida** (estilo Spaceman) hecho en casa (`src/crash.mjs` + `server.mjs`).
Se entra desde la card "Crash" del lobby, desde el nav o desde `/crash`. Todos los jugadores juegan la misma
ronda, que rota sola con timers del servidor; usa el **saldo real de la demo** a través del mismo wallet API
firmado con HMAC que Frutas 3x3 (los bots de ambiente no tocan el ledger).

### Estados y tiempos

- **WAITING** (`CRASH_WAIT_MS`, por defecto **7000 ms**): se aceptan apuestas y el cliente muestra la base
  espacial con la nave, el vapor, las luces y la cuenta regresiva (3·2·1 en los últimos 3 s).
- **RUNNING**: el multiplicador sube con `mult(t) = exp(k · t)` desde `started_at` (`CRASH_GROWTH_K`, por
  defecto `0.15`; configurable por ej. 0.15–0.18). La duración sale del punto de crash sorteado:
  `t_crash = ln(crash) / k`.
- **CRASHED** (`CRASH_CRASHED_MS`, por defecto **3000 ms**): se muestra la explosión y el crash; las apuestas
  `placed` pasan a `lost`. Después arranca la siguiente ronda WAITING.
- El motor corre en un único `setInterval` (100 ms o menos según el timing configurado) sin solaparse; cada
  request y cada tick sincronizan las fases con el reloj del servidor.

### Provably fair (hash → seed)

- Cada ronda sortea una `seed` de 32 bytes (64 hex) con `crypto.randomBytes(32)`; `seed_hash = sha256(seed)`.
- El punto de crash se deriva determinísticamente de la seed: `U = (primeros 48 bits de sha256(seed) + 1) / 2^48`
  y `crash = max(1.00, 0.99 / U)` redondeado a 2 decimales (mismo house edge 1 %, `crashPointFromSeed()` en
  `src/crash.mjs`).
- Durante WAITING y RUNNING solo se publica `seed_hash` (compromiso). La `seed` se revela **recién** en el
  evento `crashed`; cualquiera puede verificar `sha256(seed) == seed_hash` y recalcular el crash point (la UI
  tiene barra "Provably fair" con verificación WebCrypto en el navegador).

### Apuestas, cobro y auto-cobro

- **Apuesta** (`POST /api/crash/bet`, solo en WAITING): `{ betCents, autoCashoutX100? }`. Valida jugador
  activo (no congelado), apuesta entera entre **10 y 5000 centavos** y auto-cobro opcional entero entre
  **101 (1.01×) y 100000 (1000.00×)**. Debita con `POST /api/wallet/bet` firmado y registra la apuesta en
  `crash_bets` como `placed`. Si el wallet falla, no registra nada; una apuesta por jugador y ronda
  (`ALREADY_BET`, 409) y `UNIQUE(round_id, user_id)` en la DB. Si la ronda deja de estar en WAITING mientras
  se debita, se hace rollback y se responde `BETTING_CLOSED` (409).
- **Cobro** (`POST /api/crash/cashout`, solo en RUNNING con apuesta `placed`): el server calcula `mult` con su
  reloj; si ya pasó el crash point responde `{ busted: true, crashPoint, winCents: 0 }` y marca `lost`; si no,
  acredita `payout = round(apuesta × mult)` vía `POST /api/wallet/win` firmado y marca `cashed_out` con
  `cashout_mult_x100` y `payout_cents`. Es **idempotente**: un segundo POST devuelve el mismo resultado
  persistido sin volver a acreditar.
- **Auto-cobro server-side:** en cada tick del motor, si el multiplicador pagable alcanzó el
  `auto_cashout_x100` de una apuesta `placed`, se cobra por el mismo camino atómico (promesa por apuesta +
  `UPDATE ... WHERE status = 'placed'`): nunca hay dos acreditaciones.
- **Crash:** al crashear, las apuestas `placed` restantes pasan a `lost` (la apuesta ya estaba debitada, no se
  acredita nada); las `cashed_out` quedan.
- **Si falla el `win`:** se llama a `POST /api/wallet/rollback` firmado (con reintentos e idempotencia), la
  apuesta queda `void` y la plata vuelve al jugador (`CASHOUT_ABORTED`, 500, `rolledBack: true`).
- **Reinicio del server en medio de una ronda:** al arrancar, las rondas `waiting`/`running` viejas pasan a
  `void` y a las apuestas reales `placed` se les hace rollback firmado (`crash-r-…`) para devolver la apuesta;
  los bots solo se marcan `void`. Recién después arranca el motor con una ronda nueva. Hay test dedicado.

### Tiempo real (SSE)

- `GET /api/crash/stream` (requiere sesión; 401 sin cookie) responde `text/event-stream` con `retry: 2000`,
  keep-alive `: keep-alive` cada 15 s y clean-up en `req.on('close')` / `res.on('close')`.
- Eventos: `state` (snapshot completo al conectar y en cada transición: `phase`, `round`, `elapsedMs`,
  `multiplier`, `seedHash`, `bets` con jugador enmascarado, `history` de los últimos 15 crashs, `myBet`,
  `myHistory`, `balanceCents`), `waiting` (nueva ronda + `phaseEndsAt`), `tick` (~250 ms en RUNNING con
  `elapsedMs`, `multiplier`, `serverNow`), `bet`, `cashout` (jugador, multiplicador, premio) y `crashed`
  (`crashPoint`, `seed`, `seedHash`, `bets`, `history`).
- Los emails se enmascaran (`d***@demo.com`). La `seed` y el `crashPoint` no aparecen en ningún evento ni
  snapshot antes de `crashed`.
- **Bots de ambiente** (`CRASH_BOTS`, por defecto 6; `0` los apaga): apuestan durante WAITING con montos y
  objetivos random, se guardan en `crash_bets` con `is_bot = 1`, `user_id NULL` y `bot_name`, y se muestran
  con la etiqueta `demo`. No llaman al wallet ni generan asientos en el ledger.
- El cliente (`/crash`) se conecta con `EventSource` (reconexión automática), interpola el multiplicador y la
  posición con `requestAnimationFrame` entre ticks y resincroniza con `state` al reconectar.

### Interfaz (rediseño 14/12/2026)

- Layout compacto pensado para ventana normal: contenedor centrado de hasta 1080 px, escenario arriba y HUD
  debajo en su propia fila (nunca lo tapa); entra completo sin scroll vertical en 1366×650, 1440×780 y
  1920×900, y mantiene tope de tamaño en 1920×1080. En móvil (360–430 px) el escenario queda arriba y los
  paneles apilados abajo, tocables con el pulgar. Botón de pantalla completa opcional.
- Escenario: fondo de nebulosa (`crash-bg.webp`) con deriva lenta, planeta con rayos detrás del multiplicador
  gigante (color gris → dorado → naranja → rojo), nave 3D recortada de la portada real
  (`crash-ship-clean.png`, chroma-key + despill, con el SVG propio como fallback), base hexagonal de
  lanzamiento (`crash-base-clean.png`), vapor y burst de humo (`crash-smoke-clean.png`) y explosión
  (`crash-explosion-clean.png`) al crashear. Todo el arte es local: `public/own-covers/` (portada
  `crash-preview.webp`, título `crash-title.webp` y logo `fapex-logo-crop.png` recortado de `fapex-logo.jpg`).
- Animación: la nave queda **centrada** toda la ronda (con flotación e inclinación sutiles); el avance lo dan
  las estrellas en parallax y la estela dorada que se dibuja por detrás. Secuencia: WAITING (nave apoyada en
  la base, rumble, luces ámbar → verdes, vapor, countdown 3·2·1, "ESPERANDO EL SIGUIENTE VUELO") → RUNNING
  (ease-in de ~750 ms, despegue hacia arriba, "¡DESPEGUE!", humo y parallax) → COBRO (destello verde, estela
  verde, "COBRO A x.xx× · +$…") → CRASHED (explosión en el centro, estela roja, "CRASHED @ x.xx×", seed
  revelada con botón Verificar) → WAITING (la nave aterriza de nuevo en la base).
- HUD: auto-cobro con dos objetivos (se envía el menor activado como `autoCashoutX100`), chips ($0,10 · $0,50 ·
  $1 · $5 · $10), monto, botón APOSTAR → COBRAR con ganancia potencial en vivo, saldo / ganancia potencial /
  última ganancia, tabs "Jugadores" (sala en vivo con bots etiquetados `demo` y tu fila destacada) y "Mis
  rondas", tira de pills con los últimos 15 multiplicadores (rojo/naranja < 2×, amarillo 2–5×, verde 5–10×,
  violeta ≥ 10×), barra provably fair y botones de sonido (WebAudio sintetizado), ayuda y pantalla completa.

### Endpoints (todos con sesión de jugador)

| Método y ruta | Body | Respuesta |
|---|---|---|
| `POST /api/crash/bet` | `{ betCents, autoCashoutX100? }` | `{ roundId, roundNumber, betId, betCents, autoCashoutX100, status: 'placed', phase: 'waiting', phaseEndsAt, balanceCents }` |
| `POST /api/crash/cashout` | (se ignora) | `{ busted: false, roundId, roundNumber, betId, multiplier, winCents, betCents, balanceCents }` o `{ busted: true, roundId, crashPoint, betCents, winCents: 0, balanceCents }` (idempotente) |
| `GET /api/crash/stream` | — | `text/event-stream` (eventos `state`, `waiting`, `tick`, `bet`, `cashout`, `crashed`) |
| `GET /api/crash/state` | — | snapshot JSON de la ronda actual (mismos campos que el evento `state`) |
| `GET /api/crash/history` | — | `{ rounds: [...] }` con las últimas 10 rondas terminadas del jugador |

Errores: `INVALID_BET` / `INSUFFICIENT_FUNDS` (400), `UNAUTHORIZED` (401), `ACCOUNT_FROZEN` (403),
`BETTING_CLOSED` / `ALREADY_BET` / `BET_IN_PROGRESS` / `NO_ACTIVE_ROUND` / `ROUND_NOT_RUNNING` (409),
`CASHOUT_ABORTED` (500 con rollback, `rolledBack: true`) o `ROLLBACK_FAILED` (500).

### Tablas

- `crash_rounds_multi`: `id, round_number UNIQUE, crash_point_x100, seed, seed_hash, status (waiting|running|crashed|void), created_at, started_at, crashed_at`.
- `crash_bets`: `id, round_id, user_id, bet_cents, auto_cashout_x100, status (placed|cashed_out|lost|void), cashout_mult_x100, payout_cents, created_at, cashed_at, is_bot, bot_name, bet_tx_id, win_tx_id` con `UNIQUE(round_id, user_id)`.
- La tabla vieja `crash_rounds` (single-player) queda en la base por compatibilidad, ya no se usa.

### RTP

Cobrando siempre a un objetivo fijo `c` (≥ 1), se gana `c×` cuando `crash ≥ c`. Con el redondeo a 2
decimales, `P(crash ≥ c) = (1 − 0,01) / (c − 0,005)`, así que el RTP teórico es ≈ **99 %** (para 2,00×:
**99,248 %**). Verificado en `tests/crash.test.mjs` test 1: 200.000 rondas a 2,00× → RTP medido dentro de
97–100 %.

### Tests sin esperas reales

`tests/crash.test.mjs` levanta servidores reales en puertos libres con SQLite temporal y timings cortos por
env: `CRASH_WAIT_MS=700`, `CRASH_CRASHED_MS=300`, `CRASH_GROWTH_K=1.5` (o `2.5`), `CRASH_BOTS=0`. Hooks solo
con `CRASH_TEST_HOOKS=1`: `CRASH_TEST_FORCE_CRASH` (ej. `100`, `2.5`, `1.05`) y `CRASH_TEST_FAIL_WIN=1`.
Cubre: RTP + provably fair puro; SSE y flujo WAITING→RUNNING con cashout idempotente y sin seed antes del
crash; provably fair en vivo sin hooks; auto-cashout server-side (una sola acreditación y objetivo no
alcanzado → lost); cobro tarde → busted y `placed → lost`; rechazos (inválidos, RUNNING, doble apuesta, sin
saldo, congelado, sin sesión, sin apuesta); falla del `win` → rollback; reinicio con ronda `running` → void +
rollback; e invariante global `SUM(saldos) = 0` con caché = ledger tras una ronda con 3 jugadores + bots demo
+ Ruleta. `node --test tests/` corre todo en ~35–45 s.

### Circuito de plata

`bet` firmado (`crash-…`, `game: 'crash'`, `round_id: 'crash-m-<id>'`) → apuesta en `crash_bets` → `cashout`
firmado (`crash-w-…`) o `lost`/`void` sin acreditar → si falla el `win`, `rollback` firmado (`crash-r-…`).
Todo queda en el ledger y en `bets`, así que se refleja en `/wallet`, `/audit`, `/admin` y `/admin/reports`.

## 11. Ruleta europea (juego propio)

Ruleta francesa/europea de **37 números (0 a 36), un solo cero**, hecha en casa (`src/ruleta.mjs` +
`server.mjs`). Se entra desde la card "Ruleta" del lobby, desde el nav o desde `/ruleta`. Mueve el
**saldo real de la demo** por el wallet API firmado.

### Reglas y tabla de pagos

- El 0 es **verde**. Rojos: 1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36. El resto
  (1–36) es **negro**. El 0 no paga rojo/negro, par/impar ni falta/pasa.
- El cliente arma `bets[]`: lista de hasta **20 fichas** `{ type, value?, amountCents }`. Cada ficha es un
  entero entre **10 y 5.000 centavos**; total máximo del giro 100.000 centavos. El server valida todo:
  tipos permitidos, `value` obligatorio en `straight` (0–36), `dozen` y `column` (1–3), `value` prohibido
  en el resto, y montos enteros en rango. Cualquier cosa inválida → `INVALID_BET` (400) sin mover plata.
- Sin saldo → `INSUFFICIENT_FUNDS` (400); congelado → `ACCOUNT_FROZEN` (403); sin sesión → `UNAUTHORIZED` (401).

| Apuesta (`type`) | `value` | Paga | Multiplicador total | Números que pagan |
|---|---|---|---|---:|
| Pleno (`straight`) | 0–36 | 35:1 | ×36 | 1 |
| Rojo (`red`) / Negro (`black`) | — | 1:1 | ×2 | 18 |
| Par (`even`) / Impar (`odd`) | — | 1:1 | ×2 | 18 |
| Falta (`low` 1-18) / Pasa (`high` 19-36) | — | 1:1 | ×2 | 18 |
| Docena (`dozen`) | 1, 2 o 3 | 2:1 | ×3 | 12 |
| Columna (`column`) | 1, 2 o 3 | 2:1 | ×3 | 12 |

RTP teórico **36/37 = 97,297 %** en todas las apuestas (cada una paga 36 unidades repartidas sobre 37
números). Verificado en `tests/ruleta.test.mjs` test 1: **100.000 giros a rojo → 97,202 %** (exigido
95 %–99 %) y **100.000 giros a un pleno → 98,352 %** (teórico 97,297 %, tolerancia ±1,5 pp).

### Jugadas anunciadas (call bets)

Se apuesta una **unidad** (`amountCents` de 10 a 5.000) y la jugada multiplica el patrón de fichas.
En `bets[]` van como `{ type: 'call', value, center? (solo neighbors), digit? (solo final), amountCents }`.
El costo total de la jugada es `fichas × unidad`; cuenta para el máximo de 100.000 centavos del giro y
si el saldo no alcanza para el total se rechaza completa (`INSUFFICIENT_FUNDS`), sin fichas a medias.

| `value` | Jugada | Composición (fichas × pago) | Números | Costo |
|---|---|---|---|---:|
| `voisins` | Vecinos del 0 | 2× trío 0-2-3 (11:1) · 2× esquina 25-26-28-29 (8:1) · 1× caballo 4-7, 12-15, 18-21, 19-22, 32-35 (17:1) | 17 | 9 × unidad |
| `tiers` | Tercios | 1× caballo 5-8, 10-11, 13-16, 23-24, 27-30, 33-36 (17:1) | 12 | 6 × unidad |
| `orphelins` | Huérfanos | 1× pleno 1 (35:1) · 1× caballo 6-9, 14-17, 17-20, 31-34 (17:1) — el 17 cobra los dos caballos | 8 | 5 × unidad |
| `jeu_zero` | Juego del 0 | 1× caballo 0-3, 12-15, 32-35 (17:1) · 1× pleno 26 (35:1) | 7 | 4 × unidad |
| `neighbors` | Vecinos de un número (`center` 0–36) | 5 plenos: centro ±2 en el cilindro europeo (35:1) | 5 | 5 × unidad |
| `final` | Finales (`digit` 0–9) | 1 pleno a cada número terminado en el dígito (35:1) | 3 o 4 | 3 o 4 × unidad |

Pagos totales por ficha: pleno 35:1 (×36), caballo 17:1 (×18), trío 11:1 (×12), esquina 8:1 (×9).
Todas dan RTP **36/37 = 97,297 %**; los tests 7 y 8 de `tests/ruleta.test.mjs` cubren pagos por número,
validaciones (`value`, `center`, `digit`, montos y total), RTP simulado (voisins, tiers y el resto) y
el circuito end-to-end con detalle en `payouts[].components` (`label`, `odds`, `winCents`).
En `/ruleta` la sección **Jugadas** permite agregar/quitar estas jugadas con la ficha seleccionada como
unidad, marca en dorado los números cubiertos, muestra el desglose al revelar el resultado y las
incluye en **Repetir apuesta**. La animación de la rueda frena con ángulo aleatorio y recién ahí
revela número, color, premio y desglose; el botón Repetir apuesta guarda la última apuesta en
`sessionStorage` por jugador.

### Apuestas internas del paño, La Partage y consola

Además de las apuestas clásicas, el motor acepta **apuestas internas** con `{ type, numbers: [...], amountCents }`
(también `value: [...]`): `split`/caballo (2 números adyacentes, incluidos 0-1, 0-2, 0-3), `street`/calle
(los 12 tercios verticales + 0-1-2 y 0-2-3), `corner`/esquina (las 22 intersecciones + 0-1-2-3) y `line`/six-line
(1-6, 7-12, …, 31-36). El server valida que la combinación exista en el paño (60 splits, 14 calles, 23 esquinas,
6 líneas) y paga 17:1 (×18), 11:1 (×12), 8:1 (×9) y 5:1 (×6) respectivamente; todas dan RTP 36/37 = 97,297 %.
En la UI las zonas son puntos dorados clicables sobre la grilla y los combos con 0 están en la fila `Cab 0-1…`.

**La Partage (ruleta francesa):** toggle `laPartage: true` en `POST /api/ruleta/spin` (por defecto `false`).
Si sale **0**, las chances simples (`red`, `black`, `even`, `odd`, `low`, `high`) devuelven el 50% de lo
apostado (`partageRefundCents` en cada payout y total; se acredita junto con los premios y suma en
`totalWinCents`). El resto pierde normal. RTP de simples: **36,5/37 = 98,65 %**; general 97,30 %.
El panel muestra ``0 · La Partage: devuelve …``.

**Controles y vistas de `/ruleta`:** consola con rueda SVG grande arriba, paño verde o **vista pista/racetrack**
(cinta ovalada continua con los 37 números como celdas pegadas en orden real de la rueda empezando en 10,
rectángulo central segmentado Tier/Orphelins/Voisins Du Zero y chips abajo bajo el título VECINOS). Toggle **Paño | Pista** conserva las apuestas; indicador
**COBERTURA** (% de números distintos cubiertos sobre 37) y recuadro de límites (MIN $0,10 · MAX $50,00 ·
MAX MESA $1.000,00) visibles en ambas vistas. Herramientas: **Deshacer**, **Borrar**, **Repetir**,
**Giro rápido** (~0,8 s), **Pantalla completa**, **La Partage** y panel **Jugadas** (incluye neighbors/final).
Los últimos números se ven en el historialito superior derecho; la tabla de pagos, probabilidades,
calientes/fríos y últimos giros están debajo del escenario en `<details>` **Más información** (cerrado por
defecto). La rueda frena con ángulo aleatorio y recién ahí revela resultado/sector/desglose; el panel
se limpia durante el giro. Estilos propios sin CDN: fieltro verde, aro metálico, fichas circulares, animaciones
de ficha/confeti y responsive (sin scroll de juego en 1366×650, 1440×780 y 1920×900; móvil con paño/pista
scrolleable horizontalmente sin scroll horizontal de página).

### Endpoint y circuito de plata

`POST /api/ruleta/spin` con `{ bets: [...], laPartage?: boolean }` (sesión obligatoria):

1. Valida las fichas y suma el total. Un solo `POST /api/wallet/bet` firmado por el total
   (`transaction_id` y `round_id` `rul-…`, `game: 'ruleta'`).
2. Sortea el número con `crypto.randomInt(37)`, evalúa cada ficha con `evaluateBets(bets, number, { laPartage })`
   y suma premios/reembolsos.
3. Si hay premio o reembolso, un solo `POST /api/wallet/win` firmado por el total (`rul-w-…`). Si el `win`
   falla, hace `POST /api/wallet/rollback` firmado (`rul-r-…`) y devuelve `SPIN_ABORTED` (500) con el
   saldo devuelto; el giro no queda huérfano.
4. Guarda el giro en `roulette_spins` (`player_id, number, color, total_bet, total_win, bets_json,
   bet_tx_id, win_tx_id, created_at`) y responde
   `{ number, color, payouts, totalWinCents, partageRefundCents, laPartage, bets, betCents, balanceCents, transactionId, roundId }`.

`GET /api/ruleta/history` devuelve los últimos 10 giros (`spins: [{ number, color, totalBetCents,
totalWinCents, at }]`). La verificación está en `tests/ruleta.test.mjs` (RTP puro, giro con premio,
giro perdedor, validación exhaustiva, sin saldo/congelado/sin sesión y rollback) y en el test 6 de
`tests/crash.test.mjs` (invariante global tras una tanda mixta). Hooks solo para tests
(`RULETA_TEST_HOOKS=1`): `RULETA_TEST_FORCE_NUMBER` fuerza el número sorteado y `RULETA_TEST_FAIL_WIN=1`
hace fallar el `win` para probar el rollback.

## 12. Cómo probarlo

```bash
# todos los tests (42: incluye 11 de Ruleta con call bets, apuestas internas y La Partage)
node --test tests/

# solo los tests del motor
node --test tests/wallet.test.mjs

# solo los tests de Frutas 3x3
node --test tests/own-game.test.mjs

# solo los tests de Crash o de Ruleta
node --test tests/crash.test.mjs
node --test tests/ruleta.test.mjs

# simulación de RTP del juego propio
node tools/simulate-own-game.mjs 1000000 --seed=20261214

# simulador del proveedor contra el server levantado
node tools/mock-provider.mjs --scenario=retry --transaction-id=abc123 --amount=100
node tools/mock-provider.mjs --scenario=rollback --amount=250
node tools/mock-provider.mjs --scenario=burst --bets=100 --amount=100
```

### El experimento: romperlo a propósito

Con `NO_IMMEDIATE=1` el motor omite a propósito el `BEGIN IMMEDIATE` (usa `BEGIN` normal). Es un modo
**educativo**: sirve para ver con tus propios ojos qué pasa cuando falta.

```bash
# PowerShell
$env:NO_IMMEDIATE='1'; node --test tests/wallet.test.mjs; Remove-Item Env:NO_IMMEDIATE
# bash
NO_IMMEDIATE=1 node --test tests/wallet.test.mjs
```

**Lo que se ve:** el test de concurrencia (1.000 fichas, 100 apuestas de 100 en paralelo) **falla**:

```
✖ 3. concurrencia: ... (apuestas OK=12 rechazadas=88 | saldo caché=0, saldo reconstruido del ledger=-200 centavos)
  12 !== 10
```

Dos apuestas de más pasaron, y el ledger quedó **−200 centavos**: plata que pusiste vos. Con `BEGIN IMMEDIATE`
el mismo test da 10 OK, 90 rechazadas y saldo exactamente 0. Esa diferencia es la lección.

---

Demo educativa: todo el dinero es ficticio y no hay apuestas reales. Los juegos de Pragmatic son demo del proveedor; Frutas 3x3, Crash y Ruleta europea usan tu saldo ficticio de la billetera. **+18**
