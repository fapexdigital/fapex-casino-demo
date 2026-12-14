# Fapex Digital — Casino Demo

Demo educativa de una plataforma de casino online hecha **de cero**, sin dependencias externas.
NO es un casino real: no hay dinero real, ni pagos, ni licencia. Marca de trabajo: **Fapex Digital**.

## Cómo correr

```powershell
cd C:\Users\Facu\demos\casino-demo
node server.mjs
# http://localhost:3000
# o doble click en iniciar.bat
```

- Node **v26** (usa `node:sqlite`, `node:crypto`, `node:test`, `node:http`).
- **CERO dependencias**: NO correr `npm install`. No hay package.json.
- La DB (`casino.db`) se crea/migra sola.

## Credenciales de prueba

| Rol | Email | Password |
|---|---|---|
| Admin | `admin@demo.com` | `admin1234` |
| Jugador | `demo@demo.com` | `demo1234` |

## Arquitectura (de un vistazo)

- `server.mjs` — HTTP + rutas + render HTML (todo server-rendered).
- `src/db.mjs` — conexión SQLite y migraciones (PRAGMA user_version).
- `src/ledger.mjs` — **motor de fichas**: ledger append-only de doble entrada.
  - Cuentas: `system:house`, `system:bonus_pool`, `user:<id>:real`, `user:<id>:bonus`.
  - `saldo(cuenta) = SUM(credits) - SUM(debits)`; invariante global: `SUM(todos los saldos) = 0`.
  - `ref`/`transaction_id` UNIQUE → idempotencia. `BEGIN IMMEDIATE` + chequeo dentro del UPDATE.
  - `wallets` es CACHÉ: se reconstruye del ledger. Triggers bloquean UPDATE/DELETE en el ledger.
- `src/wallet.mjs` — HMAC de los endpoints del wallet API (`X-Signature`) y secret.
- `src/own-game.mjs` — Frutas 3x3 (slot 3 rodillos, RTP 95%, RNG server).
- `src/crash.mjs` — Crash (RTP ~99%, multiplicador server-side).
- `src/ruleta.mjs` — Ruleta europea (RTP 97,3%).
- `data/games.json` — catálogo de 71 juegos Pragmatic (iframe demo).
- `public/` — styles.css, app.js, favicon.svg, covers/ (71 portadas), symbols/ (SVG del juego propio).
- `tests/` — `node --test tests/` (34 tests).
- `tools/mock-provider.mjs` — simula al proveedor firmando requests al wallet API.
- `tools/simulate-own-game.mjs` — simulación de RTP.

## Rutas principales

- Jugador: `/login`, `/register`, `/` (lobby), `/casino?game=<symbol>` (iframe Pragmatic demo),
  `/juego` (Frutas 3x3), `/crash`, `/ruleta`, `/wallet` (solo lectura).
- Admin: `/admin` (dashboard), `/admin/user/:id`, `/admin/reports`, `/admin/reports.csv`, `/audit`.
- Wallet API (HMAC, respuesta 200 siempre):
  `POST /api/wallet/balance`, `/api/wallet/bet`, `/api/wallet/win`, `/api/wallet/rollback`.
- Juegos propios:
  `POST /api/own-game/spin`, `POST /api/crash/bet`, `POST /api/crash/cashout`,
  `GET /api/crash/state`, `POST /api/ruleta/spin`.
- Roles: `users.role` (`player`|`admin`), `users.frozen`. Todas las rutas admin exigen rol admin (403 si no).

## Reglas del proyecto (no romper)

1. **Cero dependencias** — solo módulos nativos de Node.
2. `node --test tests/` tiene que seguir en verde (34/34). No aflojar aserciones.
3. Nada de CDN externos (el único recurso externo permitido es el iframe de Pragmatic).
4. No tocar la lógica del ledger sin tests que prueben el invariante global = 0.
5. Los juegos de Pragmatic (iframe) usan saldo DEMO del proveedor: no mueven la wallet.
6. Todo dinero en centavos enteros (nunca float).
7. Idioma de la UI: español rioplatense.

## El modelo de la integración con un proveedor real (contexto)

Seamless wallet: el proveedor llama a NUESTRO wallet API en cada giro (bet/win/rollback firmados).
`tools/mock-provider.mjs` simula eso. El juego propio y Crash/Ruleta hacen exactamente el mismo
circuito: cliente → endpoint del juego → `signedWalletCall` → `POST /api/wallet/bet` + `/win`.
Para el proveedor real falta: contrato, `agent_code`, sandbox, launch token + HTTPS público.

## Roadmap pendiente (acordado)

1. **Launch token de un uso + gameConfig** (`POST /api/launch` → `…?t=<token>`, `/api/game/config?game=`),
   y contrato único de respuesta `{ result, winCents, balanceCents, transactionId, game }`.
2. **Pagos manuales**: solicitud de carga del jugador (monto, método, comprobante) → cola en
   `/admin/payments` → aprobar/rechazar → asiento `deposit`. Retiro: reserva (`withdrawal_hold`),
   aprobar → `withdrawal`, rechazar → libera. Settings de alias/CBU editables.
3. Después: PSP real (requiere empresa + licencia) — no hacerlo todavía.
4. Opcional: proxy de BTC/ETH, juegos de proveedores reales (requiere contrato/licencia).
