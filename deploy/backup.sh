#!/usr/bin/env bash
# ============================================================================
# Fapex Digital - Casino Demo | Backup y restore
# ============================================================================
# Backup (sin detener el servicio, snapshot consistente con sqlite3 .backup):
#   sudo bash /opt/fapex/deploy/backup.sh
#   -> /home/ubuntu/fapex-backups/AAAA-MM-DD/  (casino.db, secretos, manifest.txt)
#   Si ya hay un backup de hoy, el nuevo va a AAAA-MM-DD_HHMMSS/ para no pisarlo.
#
# Restore (detiene el servicio, reemplaza DB + secretos, lo vuelve a arrancar):
#   sudo bash /opt/fapex/deploy/backup.sh restore /home/ubuntu/fapex-backups/AAAA-MM-DD
#
# Variables opcionales:
#   BACKUP_ROOT=/otra/ruta     (default: ~/fapex-backups del usuario real)
#   CASINO_DB=/ruta/casino.db  (default: /opt/fapex/casino.db)
# ============================================================================
set -euo pipefail

APP_USER="fapex"
APP_GROUP="fapex"
APP_DIR="/opt/fapex"
SERVICE_NAME="fapex"
SECRETS=(session.secret wallet.secret)

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m[ERROR] %s\033[0m\n' "$*" >&2; exit 1; }

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "==> Se necesitan permisos de root. Reejecutando con sudo..."
  exec sudo -E bash "$0" "$@"
fi

MODE="backup"
RESTORE_SRC=""
if [[ "${1:-}" == "restore" ]]; then
  MODE="restore"
  RESTORE_SRC="${2:-}"
elif [[ -n "${1:-}" ]]; then
  die "Uso: backup.sh [restore <carpeta-backup>]"
fi

# Usuario dueno de la carpeta de backups: el que invoco sudo (ubuntu), no root.
TARGET_USER="${SUDO_USER:-}"
if [[ -z "$TARGET_USER" || "$TARGET_USER" == "root" ]]; then
  if id -u ubuntu >/dev/null 2>&1; then TARGET_USER="ubuntu"; else TARGET_USER="root"; fi
fi
TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6 || true)"
[[ -n "$TARGET_HOME" && -d "$TARGET_HOME" ]] || TARGET_HOME="/root"
BACKUP_ROOT="${BACKUP_ROOT:-$TARGET_HOME/fapex-backups}"
DB_PATH="${CASINO_DB:-$APP_DIR/casino.db}"

command -v sqlite3 >/dev/null 2>&1 || die "Falta sqlite3. Instalalo con: sudo apt-get install -y sqlite3"

wait_http() {
  local url="$1" tries="${2:-25}" i
  for ((i = 1; i <= tries; i++)); do
    if curl -fsS -o /dev/null --max-time 2 "$url" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

do_backup() {
  local date_str dest ts tmpdb chk s node_bin
  date_str="$(date +%F)"
  dest="$BACKUP_ROOT/$date_str"
  ts="$(date +%H%M%S)"
  if [[ -e "$dest" && -n "$(ls -A "$dest" 2>/dev/null || true)" ]]; then
    dest="$BACKUP_ROOT/${date_str}_${ts}"
  fi

  [[ -f "$DB_PATH" ]] || die "No existe la base $DB_PATH. Nada para respaldar."
  [[ -d "$APP_DIR" ]] || die "No existe $APP_DIR."

  umask 077
  mkdir -p "$dest"
  chmod 700 "$BACKUP_ROOT" "$dest" 2>/dev/null || true

  log "Backup de la base ($DB_PATH)"
  tmpdb="$dest/casino.db.tmp"
  rm -f "$tmpdb"
  # .backup usa la Online Backup API de SQLite: snapshot consistente aunque el
  # server este escribiendo y la DB este en modo WAL.
  sqlite3 "$DB_PATH" ".timeout 5000" ".backup '$tmpdb'"
  chk="$(sqlite3 "$tmpdb" "PRAGMA integrity_check;" | head -n 1)"
  if [[ "$chk" != "ok" ]]; then
    rm -f "$tmpdb"
    die "El backup no paso integrity_check ('$chk'). No se guarda."
  fi
  mv -f "$tmpdb" "$dest/casino.db"
  # Si el backup se corrio con el servicio detenido, sqlite3 (como root) pudo
  # crear -wal/-shm con dueno root: devolverlos a fapex para que el server pueda abrir la DB.
  if id -u "$APP_USER" >/dev/null 2>&1; then
    for s in "$DB_PATH" "$DB_PATH-wal" "$DB_PATH-shm"; do
      if [[ -e "$s" ]]; then chown "$APP_USER:$APP_GROUP" "$s" 2>/dev/null || true; fi
    done
  fi
  info "casino.db OK ($(stat -c '%s' "$dest/casino.db") bytes, integrity_check=ok)"

  log "Copiando secretos"
  for s in "${SECRETS[@]}"; do
    if [[ -f "$APP_DIR/$s" ]]; then
      install -m 600 "$APP_DIR/$s" "$dest/$s"
      info "$s OK"
    else
      warn "$APP_DIR/$s no existe; no se copia."
    fi
  done

  log "Escribiendo manifest"
  node_bin="$(command -v node || true)"
  {
    echo "backup: $dest"
    echo "fecha: $(date -Is)"
    echo "host: $(hostname)"
    echo "node: $([[ -n "$node_bin" ]] && "$node_bin" -v 2>/dev/null || echo 'n/a')"
    echo "server.mjs sha256: $(sha256sum "$APP_DIR/server.mjs" | awk '{print $1}')"
    echo "casino.db sha256: $(sha256sum "$dest/casino.db" | awk '{print $1}')"
    echo "casino.db bytes: $(stat -c '%s' "$dest/casino.db")"
    echo "schema user_version: $(sqlite3 "$dest/casino.db" 'PRAGMA user_version;')"
    echo "usuarios: $(sqlite3 "$dest/casino.db" 'SELECT COUNT(*) FROM users;' 2>/dev/null || echo 'n/a')"
  } > "$dest/manifest.txt"

  # El backup queda del usuario real (ubuntu) para poder descargarlo por scp.
  if [[ "$TARGET_USER" != "root" ]]; then
    chown -R "$TARGET_USER" "$BACKUP_ROOT" 2>/dev/null || true
  fi

  log "BACKUP COMPLETO"
  info "Carpeta: $dest"
  ls -lh "$dest" || true
  echo
  warn "Los secretos (session.secret, wallet.secret) permiten firmar sesiones y el wallet API: guarda el backup como material sensible."
  info "Para bajarlo a tu PC (desde PowerShell):"
  info "  scp -i llave.key -r ubuntu@IP_PUBLICA:~/fapex-backups/$(basename "$dest") .\\backups\\"
}

do_restore() {
  local src="$1" chk s
  [[ -n "$src" ]] || die "Uso: sudo bash backup.sh restore <carpeta-backup>"
  [[ -d "$src" ]] || die "No existe la carpeta de backup: $src"
  [[ -f "$src/casino.db" ]] || die "Falta $src/casino.db"
  [[ -d "$APP_DIR" ]] || die "No existe $APP_DIR (Fapex no esta instalado)."

  chk="$(sqlite3 "$src/casino.db" "PRAGMA integrity_check;" | head -n 1)"
  [[ "$chk" == "ok" ]] || die "El backup no pasa integrity_check ('$chk'). No se restaura nada."

  log "Restaurando desde $src"
  systemctl stop "$SERVICE_NAME" || true

  # Sacar WAL/SHM viejos: si quedan, SQLite intentaria replayar el journal anterior.
  rm -f "$APP_DIR/casino.db-wal" "$APP_DIR/casino.db-shm" "$APP_DIR/casino.db-journal"
  install -o "$APP_USER" -g "$APP_GROUP" -m 600 "$src/casino.db" "$APP_DIR/casino.db"
  info "casino.db restaurado"

  for s in "${SECRETS[@]}"; do
    if [[ -f "$src/$s" ]]; then
      install -o "$APP_USER" -g "$APP_GROUP" -m 600 "$src/$s" "$APP_DIR/$s"
      info "$s restaurado"
    else
      warn "El backup no trae $s; se conserva el secreto actual."
    fi
  done

  chown -R "$APP_USER:$APP_GROUP" "$APP_DIR"
  systemctl start "$SERVICE_NAME"

  if ! wait_http "http://127.0.0.1:3000/" 25; then
    warn "La app no respondio despues de restaurar. Log:"
    journalctl -u "$SERVICE_NAME" -n 40 --no-pager || true
    die "Restore incompleto: la app no arranco."
  fi

  log "RESTORE COMPLETO"
  info "La app responde en 127.0.0.1:3000."
  info "Si cambio session.secret, las sesiones abiertas se invalidan: hay que volver a loguearse."
}

case "$MODE" in
  backup)  do_backup ;;
  restore) do_restore "$RESTORE_SRC" ;;
esac
