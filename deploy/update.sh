#!/usr/bin/env bash
# ============================================================================
# Fapex Digital - Casino Demo | Actualizador de codigo (idempotente)
# ============================================================================
# Uso, desde la carpeta de la NUEVA version descomprimida (fapex-deploy/):
#   sudo bash ~/fapex-deploy/deploy/update.sh
#   sudo bash ~/fapex-deploy/deploy/update.sh --no-backup
#
# Que hace:
#   1. Hace un backup de la DB + secretos (salvo --no-backup).
#   2. Copia la version nueva desde dist/ a /opt/fapex SIN tocar:
#        casino.db, casino.db-wal, casino.db-shm, session.secret, wallet.secret
#   3. Actualiza los scripts de deploy/ dentro de /opt/fapex/deploy.
#   4. Si hay dominio configurado y cambio el Caddyfile, lo valida y recarga Caddy.
#   5. Reinicia fapex y verifica que responda en 127.0.0.1:3000.
#
# Nota: si cambio la unidad systemd (fapex.service), volve a correr install.sh.
# ============================================================================
set -euo pipefail

APP_USER="fapex"
APP_GROUP="fapex"
APP_DIR="/opt/fapex"
SERVICE_NAME="fapex"

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m[ERROR] %s\033[0m\n' "$*" >&2; exit 1; }

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "==> Se necesitan permisos de root. Reejecutando con sudo..."
  exec sudo -E bash "$0" "$@"
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

DO_BACKUP=1
SRC_ARG=""
for arg in "$@"; do
  case "$arg" in
    --no-backup) DO_BACKUP=0 ;;
    -*) die "Opcion desconocida: $arg" ;;
    *) SRC_ARG="$arg" ;;
  esac
done
if [[ -n "$SRC_ARG" ]]; then
  SRC_DIR="$SRC_ARG"
fi

resolve_src() {
  local c
  for c in "${SRC_DIR:-}" "$SCRIPT_DIR/../dist" "$SCRIPT_DIR/.."; do
    if [[ -n "$c" && -f "$c/server.mjs" ]]; then
      (cd -- "$c" && pwd)
      return 0
    fi
  done
  return 1
}

SRC="$(resolve_src)" || die "No encuentro server.mjs. Corre update.sh desde la carpeta deploy/ de la version nueva descomprimida (debe existir ../dist/server.mjs)."

wait_http() {
  local url="$1" tries="${2:-25}" i
  for ((i = 1; i <= tries; i++)); do
    if curl -fsS -o /dev/null --max-time 2 "$url" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

[[ -d "$APP_DIR" && -f "/etc/systemd/system/${SERVICE_NAME}.service" ]] \
  || die "Fapex no parece instalado en $APP_DIR. Corre primero install.sh."
[[ -f "$SRC/server.mjs" ]] || die "La version nueva no tiene server.mjs ($SRC)."

log "Actualizando Fapex"
info "Origen (dist): $SRC"
info "Destino:       $APP_DIR"

# --- 1. Backup previo ------------------------------------------------------------
if [[ "$DO_BACKUP" == 1 && -f "$APP_DIR/deploy/backup.sh" ]]; then
  log "Backup previo de la base y secretos"
  if ! bash "$APP_DIR/deploy/backup.sh"; then
    warn "El backup previo fallo. Seguis igual; si queres cancelar, Ctrl+C ahora (tenes 5 segundos)..."
    sleep 5
  fi
fi

# --- 2. Copiar archivos nuevos (sin DB ni secretos) --------------------------------
SRC_REAL="$(cd -- "$SRC" && pwd -P)"
APP_REAL="$(cd -- "$APP_DIR" && pwd -P)"
if [[ "$SRC_REAL" == "$APP_REAL" ]]; then
  warn "El origen es el mismo $APP_DIR: no hay version nueva para copiar. Solo se reinicia el servicio."
else
  log "Copiando archivos nuevos"
  tar -C "$SRC" \
    --exclude='./deploy' --exclude='./dist' --exclude='./_descartado' \
    --exclude='./casino.db' --exclude='./casino.db-wal' --exclude='./casino.db-shm' --exclude='./casino.db-journal' \
    --exclude='./session.secret' --exclude='./wallet.secret' \
    --exclude='./*.log' --exclude='./iniciar.bat' \
    --exclude='./node_modules' --exclude='./.git' --exclude='./.git/*' \
    -cf - . | tar -C "$APP_DIR" -xf -
fi

# Scripts de deploy (el propio update.sh tambien se actualiza)
install -d -m 0755 "$APP_DIR/deploy"
for f in install.sh update.sh backup.sh; do
  if [[ -f "$SCRIPT_DIR/$f" && ! "$SCRIPT_DIR/$f" -ef "$APP_DIR/deploy/$f" ]]; then
    install -m 0755 "$SCRIPT_DIR/$f" "$APP_DIR/deploy/$f"
  fi
done
for f in fapex.service Caddyfile DEPLOY-ORACLE.md README-DEPLOY.md package-deploy.ps1; do
  if [[ -f "$SCRIPT_DIR/$f" && ! "$SCRIPT_DIR/$f" -ef "$APP_DIR/deploy/$f" ]]; then
    install -m 0644 "$SCRIPT_DIR/$f" "$APP_DIR/deploy/$f"
  fi
done

chown -R "$APP_USER:$APP_GROUP" "$APP_DIR"

# --- 3. Caddy (solo si hay dominio configurado y el Caddyfile cambio) --------------
if [[ -f /etc/caddy/fapex.env && -f "$SCRIPT_DIR/Caddyfile" ]]; then
  if ! cmp -s "$SCRIPT_DIR/Caddyfile" /etc/caddy/Caddyfile; then
    # shellcheck disable=SC1091
    . /etc/caddy/fapex.env
    # Validar el template NUEVO antes de reemplazar el que esta en uso.
    if DOMAIN="${DOMAIN:-}" caddy validate --config "$SCRIPT_DIR/Caddyfile" --adapter caddyfile >/dev/null 2>&1; then
      install -m 0644 "$SCRIPT_DIR/Caddyfile" /etc/caddy/Caddyfile
      systemctl reload caddy 2>/dev/null || systemctl restart caddy
      info "Caddyfile actualizado y Caddy recargado."
    else
      warn "El Caddyfile nuevo no valido; no se instala (Caddy sigue con la config actual). Revisa $SCRIPT_DIR/Caddyfile."
    fi
  fi
fi

# --- 4. Reiniciar el servicio y verificar ---------------------------------------------
log "Reiniciando $SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

if ! wait_http "http://127.0.0.1:3000/" 25; then
  warn "El servicio no respondio despues de actualizar. Ultimas lineas del log:"
  journalctl -u "$SERVICE_NAME" -n 40 --no-pager || true
  die "Actualizacion fallida: la app no arranco. Restaura el backup con: sudo bash $APP_DIR/deploy/backup.sh restore <carpeta-backup>"
fi

log "ACTUALIZACION COMPLETA"
info "server.mjs sha256: $(sha256sum "$APP_DIR/server.mjs" | awk '{print $1}')"
info "Estado:  systemctl status $SERVICE_NAME --no-pager"
info "Logs:    sudo journalctl -u $SERVICE_NAME -n 50 --no-pager"
