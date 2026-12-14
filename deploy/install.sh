#!/usr/bin/env bash
# ============================================================================
# Fapex Digital - Casino Demo | Instalador idempotente para Ubuntu 24.04
# (Oracle Cloud Always Free: Ampere A1 = arm64 / AMD micro = x64)
# ============================================================================
# Uso recomendado, desde la carpeta descomprimida del ZIP (fapex-deploy/):
#   sudo bash ~/fapex-deploy/deploy/install.sh
#   sudo DOMAIN=fapex-demo.duckdns.org bash ~/fapex-deploy/deploy/install.sh
#
# Que hace (se puede correr las veces que quieras; NO pisa casino.db ni secretos):
#   1. Instala dependencias del sistema (curl, xz-utils, tar, sqlite3, ufw, caddy).
#   2. Instala Node 26 (tarball oficial verificado con SHA256) segun uname -m.
#   3. Crea el usuario de sistema "fapex" y el directorio /opt/fapex.
#   4. Copia la app desde dist/ (hermano de deploy/) sin casino.db* ni secretos.
#   5. Instala y arranca el servicio systemd fapex.service.
#   6. Configura Caddy: HTTPS automatico SOLO si se pasa DOMAIN.
#   7. Verifica que el server responda en 127.0.0.1:3000 e imprime los proximos pasos.
# ============================================================================
set -euo pipefail

APP_USER="fapex"
APP_GROUP="fapex"
APP_DIR="/opt/fapex"
SERVICE_NAME="fapex"
NODE_MAJOR="26"

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m[ERROR] %s\033[0m\n' "$*" >&2; exit 1; }

# --- 0. root (re-ejecuta con sudo si hace falta) ----------------------------
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "==> Se necesitan permisos de root. Reejecutando con sudo..."
  exec sudo -E bash "$0" "$@"
fi

export DEBIAN_FRONTEND=noninteractive

# --- 1. Ubicacion de los archivos -------------------------------------------
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# Permite pasar la carpeta fuente como primer argumento:  install.sh /ruta/dist
if [[ $# -ge 1 && "$1" != -* ]]; then
  SRC_DIR="$1"
fi

resolve_src() {
  local c
  for c in "${SRC_DIR:-}" "$SCRIPT_DIR/../dist" "$SCRIPT_DIR/.." "$PWD/dist"; do
    if [[ -n "$c" && -f "$c/server.mjs" ]]; then
      (cd -- "$c" && pwd)
      return 0
    fi
  done
  return 1
}

SRC="$(resolve_src)" || die "No encuentro server.mjs. Descomprimi el ZIP (debe quedar fapex-deploy/dist y fapex-deploy/deploy) y corre: sudo bash ~/fapex-deploy/deploy/install.sh"
[[ -f "$SCRIPT_DIR/fapex.service" ]] || die "Falta $SCRIPT_DIR/fapex.service (corre el install.sh desde la carpeta deploy/ del ZIP)"
[[ -f "$SCRIPT_DIR/Caddyfile" ]]     || die "Falta $SCRIPT_DIR/Caddyfile"

# --- 2. Dominio opcional ------------------------------------------------------
DOMAIN="${DOMAIN:-}"
if [[ -n "$DOMAIN" ]]; then
  DOMAIN="${DOMAIN#http://}"
  DOMAIN="${DOMAIN#https://}"
  DOMAIN="${DOMAIN%%/*}"
  DOMAIN="${DOMAIN,,}"
  if [[ "$DOMAIN" =~ ^[0-9.]+$ || "$DOMAIN" == *:* ]]; then
    die "DOMAIN='$DOMAIN' parece una IP. Let's Encrypt no emite certificados para IPs. Usa un dominio (ej. DuckDNS) o accede por http://IP:3000 sin DOMAIN."
  fi
  if [[ "$DOMAIN" != *.* || ! "$DOMAIN" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]]; then
    die "DOMAIN='$DOMAIN' no parece un dominio valido (ej: fapex-demo.duckdns.org)."
  fi
fi

log "Datos de la instalacion"
info "Origen (dist):  $SRC"
info "Destino:        $APP_DIR"
info "Scripts:        $SCRIPT_DIR"
info "Arquitectura:   $(uname -m)"
info "Dominio:        ${DOMAIN:-(ninguno: modo IP sola, http://IP:3000)}"

if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  if [[ "${ID:-}" != "ubuntu" ]]; then
    warn "Esto esta pensado para Ubuntu 24.04; detecte '${PRETTY_NAME:-desconocido}'. Sigo igual..."
  fi
fi

# --- 3. Paquetes base -----------------------------------------------------------
log "Instalando paquetes base (curl, xz-utils, tar, sqlite3, ufw, caddy)"
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl xz-utils tar sqlite3 ufw

if ! apt-get install -y --no-install-recommends caddy; then
  warn "No se encontro el paquete caddy; habilito el repositorio universe y reintento..."
  apt-get install -y --no-install-recommends software-properties-common || true
  add-apt-repository -y universe || true
  apt-get update -y
  apt-get install -y --no-install-recommends caddy
fi

# --- 4. Node 26 (tarball oficial, verificado con SHA256) ----------------------
install_node() {
  local machine node_arch current base line file sha tarball tmp extract_dir
  machine="$(uname -m)"
  case "$machine" in
    aarch64|arm64) node_arch="arm64" ;;
    x86_64|amd64)  node_arch="x64" ;;
    *) die "Arquitectura no soportada: $machine (se esperaba aarch64 para Ampere o x86_64 para AMD)" ;;
  esac

  current=""
  if command -v node >/dev/null 2>&1; then
    current="$(node -v 2>/dev/null || true)"
  fi
  if [[ "$current" == v${NODE_MAJOR}.* ]]; then
    info "Node $current ya instalado en $(command -v node); no se reinstala."
    return 0
  fi

  info "Descargando Node ${NODE_MAJOR}.x para linux-${node_arch} (detectado: $machine)..."
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN

  curl -fsSL --retry 3 --retry-delay 2 "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  line="$(grep -E "linux-${node_arch}\.tar\.xz$" "$tmp/SHASUMS256.txt" | head -n 1 || true)"
  [[ -n "$line" ]] || die "No encontre el tarball linux-${node_arch} en $base/SHASUMS256.txt"
  sha="$(awk '{print $1}' <<<"$line")"
  file="$(awk '{print $2}' <<<"$line")"
  file="${file#./}"
  tarball="$tmp/$file"

  curl -fL --retry 3 --retry-delay 2 "$base/$file" -o "$tarball"
  echo "$sha  $tarball" | sha256sum -c - >/dev/null || die "El SHA256 del tarball de Node no coincide. No se instala."

  extract_dir="$(basename "$file" .tar.xz)"
  mkdir -p /usr/local/lib/nodejs
  rm -rf "/usr/local/lib/nodejs/$extract_dir"
  tar -xJf "$tarball" -C /usr/local/lib/nodejs

  # Reemplaza symlinks previos de forma atomica (ln -sfn)
  ln -sfn "/usr/local/lib/nodejs/$extract_dir" /usr/local/lib/nodejs/current
  ln -sfn "/usr/local/lib/nodejs/$extract_dir/bin/node" /usr/local/bin/node
  local b
  for b in npm npx corepack; do
    if [[ -x "/usr/local/lib/nodejs/$extract_dir/bin/$b" ]]; then
      ln -sfn "/usr/local/lib/nodejs/$extract_dir/bin/$b" "/usr/local/bin/$b"
    fi
  done
  hash -r 2>/dev/null || true
  trap - RETURN
  info "Node instalado: $(/usr/local/bin/node -v) ($extract_dir)"
}

log "Verificando Node ${NODE_MAJOR}"
install_node

NODE_BIN="$(command -v node || true)"
if [[ -x /usr/local/bin/node ]]; then
  LOCAL_NODE_V="$(/usr/local/bin/node -v 2>/dev/null || true)"
  if [[ "$LOCAL_NODE_V" == v${NODE_MAJOR}.* ]]; then
    NODE_BIN="/usr/local/bin/node"
  fi
fi
[[ -n "$NODE_BIN" ]] || die "No pude resolver el binario de node."
[[ "$("$NODE_BIN" -v)" == v${NODE_MAJOR}.* ]] || die "Se requiere Node ${NODE_MAJOR}.x y se encontro $("$NODE_BIN" -v) en $NODE_BIN"
info "Usando $NODE_BIN ($("$NODE_BIN" -v))"

# --- 5. Usuario y directorio de la app ----------------------------------------
log "Creando usuario de sistema '$APP_USER' y directorio $APP_DIR"
getent group "$APP_GROUP" >/dev/null || groupadd --system "$APP_GROUP"
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  useradd --system --gid "$APP_GROUP" --home-dir /var/lib/fapex --create-home --shell /usr/sbin/nologin "$APP_USER"
fi
install -d -m 0755 -o "$APP_USER" -g "$APP_GROUP" "$APP_DIR"

# --- 6. Copiar la app (sin DB, sin secretos, sin logs) -------------------------
SRC_REAL="$(cd -- "$SRC" && pwd -P)"
APP_REAL="$(cd -- "$APP_DIR" && pwd -P)"
if [[ "$SRC_REAL" == "$APP_REAL" ]]; then
  log "Reconfigurando $APP_DIR (el origen es el mismo directorio: no se recopia la app)"
else
  log "Copiando la aplicacion desde $SRC a $APP_DIR"
  # Los mismos excludes se usan en update.sh. Nunca se copian estado ni secretos.
  tar -C "$SRC" \
    --exclude='./deploy' --exclude='./dist' --exclude='./_descartado' \
    --exclude='./casino.db' --exclude='./casino.db-wal' --exclude='./casino.db-shm' --exclude='./casino.db-journal' \
    --exclude='./session.secret' --exclude='./wallet.secret' \
    --exclude='./*.log' --exclude='./iniciar.bat' \
    --exclude='./node_modules' --exclude='./.git' --exclude='./.git/*' \
    -cf - . | tar -C "$APP_DIR" -xf -
fi

copy_deploy_tools() {
  install -d -m 0755 "$APP_DIR/deploy"
  local f src_f
  for f in install.sh update.sh backup.sh; do
    src_f="$SCRIPT_DIR/$f"
    if [[ -f "$src_f" && ! "$src_f" -ef "$APP_DIR/deploy/$f" ]]; then
      install -m 0755 "$src_f" "$APP_DIR/deploy/$f"
    fi
  done
  for f in fapex.service Caddyfile DEPLOY-ORACLE.md README-DEPLOY.md package-deploy.ps1; do
    src_f="$SCRIPT_DIR/$f"
    if [[ -f "$src_f" && ! "$src_f" -ef "$APP_DIR/deploy/$f" ]]; then
      install -m 0644 "$src_f" "$APP_DIR/deploy/$f"
    fi
  done
  return 0
}
copy_deploy_tools

[[ -f "$APP_DIR/server.mjs" ]] || die "La copia no dejo $APP_DIR/server.mjs. Revisa el contenido de $SRC."
chown -R "$APP_USER:$APP_GROUP" "$APP_DIR"

# --- 7. Servicio systemd --------------------------------------------------------
log "Instalando servicio systemd ($SERVICE_NAME.service)"
TMP_UNIT="$(mktemp)"
sed "s|^ExecStart=.*|ExecStart=${NODE_BIN} server.mjs|" "$SCRIPT_DIR/fapex.service" > "$TMP_UNIT"
if ! cmp -s "$TMP_UNIT" "/etc/systemd/system/${SERVICE_NAME}.service"; then
  install -m 0644 "$TMP_UNIT" "/etc/systemd/system/${SERVICE_NAME}.service"
  systemctl daemon-reload
else
  info "La unidad no cambio."
fi
rm -f "$TMP_UNIT"

systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
systemctl restart "$SERVICE_NAME"

wait_http() {
  local url="$1" tries="${2:-25}" i
  for ((i = 1; i <= tries; i++)); do
    if curl -fsS -o /dev/null --max-time 2 "$url" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

log "Esperando que la app responda en http://127.0.0.1:3000 ..."
if ! wait_http "http://127.0.0.1:3000/" 25; then
  warn "El servicio no respondio. Ultimas lineas del log:"
  journalctl -u "$SERVICE_NAME" -n 40 --no-pager || true
  die "La app no arranco. Revisa: journalctl -u $SERVICE_NAME -n 100 --no-pager"
fi
info "OK: la app responde en 127.0.0.1:3000"

# --- 8. Firewall local (ufw): reglas sin bloquear SSH ---------------------------
if command -v ufw >/dev/null 2>&1; then
  ufw allow OpenSSH >/dev/null 2>&1 || true
  ufw allow 80/tcp  >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  # No se activa ufw automaticamente: en Oracle las imagenes lo traen inactivo.
  # Si esta activo, las reglas ya quedaron aplicadas.
fi

# --- 9. Caddy --------------------------------------------------------------------
log "Configurando Caddy"
if [[ -n "$DOMAIN" ]]; then
  install -m 0644 "$SCRIPT_DIR/Caddyfile" /etc/caddy/Caddyfile
  printf 'DOMAIN=%s\n' "$DOMAIN" > /etc/caddy/fapex.env
  chmod 0644 /etc/caddy/fapex.env
  install -d -m 0755 /etc/systemd/system/caddy.service.d
  cat > /etc/systemd/system/caddy.service.d/fapex-env.conf <<'EOF'
[Service]
EnvironmentFile=/etc/caddy/fapex.env
EOF
  systemctl daemon-reload
  if ! DOMAIN="$DOMAIN" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    DOMAIN="$DOMAIN" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || true
    die "El Caddyfile no valido. Revisa /etc/caddy/Caddyfile"
  fi
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl restart caddy
  info "Caddy activo: https://${DOMAIN} (certificado Let's Encrypt; puede tardar unos segundos)"
else
  if grep -q "Fapex" /etc/caddy/Caddyfile 2>/dev/null || [[ -f /etc/caddy/fapex.env ]]; then
    info "Caddy ya estaba configurado para Fapex; lo dejo como esta."
    if systemctl is-enabled caddy >/dev/null 2>&1; then
      systemctl restart caddy || warn "Caddy no arranco; revisa: journalctl -u caddy -n 50 --no-pager"
    fi
  elif [[ -f /etc/caddy/Caddyfile ]] && ! grep -qE "root \* /usr/share/caddy|^[[:space:]]*:80[[:space:]]*\{" /etc/caddy/Caddyfile; then
    warn "Hay un /etc/caddy/Caddyfile personalizado; no lo toco."
    info "Para activar Fapex con HTTPS: sudo DOMAIN=tu.dominio bash $SCRIPT_DIR/install.sh"
  else
    # Instalacion nueva sin dominio: apagar Caddy para no ocupar el :80 con la pagina de bienvenida.
    systemctl disable --now caddy >/dev/null 2>&1 || true
    cat > /etc/caddy/Caddyfile <<'EOF'
# Fapex Digital - Casino Demo
# Caddy quedo instalado pero SIN dominio configurado (modo IP sola).
# La demo se usa directo en:  http://IP_PUBLICA:3000
#
# Para activar HTTPS automatico con Caddy (DuckDNS o dominio propio):
#   sudo DOMAIN=fapex-demo.duckdns.org bash /opt/fapex/deploy/install.sh
# Ese comando reemplaza este archivo por el Caddyfile de Fapex.
EOF
    info "Caddy instalado pero inactivo (sin DOMAIN). Acceso: http://IP_PUBLICA:3000"
  fi
fi

# --- 10. Resumen y proximos pasos -------------------------------------------------
PUBLIC_IP="$(curl -fsS --max-time 3 https://api.ipify.org 2>/dev/null || true)"
[[ -n "$PUBLIC_IP" ]] || PUBLIC_IP="IP_PUBLICA"

log "INSTALACION COMPLETA"
info "Servicio:   systemctl status $SERVICE_NAME --no-pager"
info "Logs:       sudo journalctl -u $SERVICE_NAME -f"
info "Backup:     sudo bash $APP_DIR/deploy/backup.sh"
echo
if [[ -n "$DOMAIN" ]]; then
  info "URL (HTTPS):  https://${DOMAIN}"
  info "El DNS de ${DOMAIN} tiene que apuntar a ${PUBLIC_IP} y la Security List de Oracle debe permitir 80/tcp y 443/tcp."
  info "Recien despues del primer acesso puede tardar ~30-60 s en emitir el certificado."
else
  info "URL (IP):     http://${PUBLIC_IP}:3000"
  info "Para que entre desde internet: abri 3000/tcp en la Security List de Oracle (y ufw si lo activas)."
  info "Cuando tengas dominio (DuckDNS), activa HTTPS con:"
  info "  sudo DOMAIN=fapex-demo.duckdns.org bash $APP_DIR/deploy/install.sh"
  info "y despues cerra el 3000/tcp en Oracle: solo 22, 80 y 443."
fi
echo
info "Chequeo local:  curl -sI http://127.0.0.1:3000/ | head -n 5"
info "Estado:         systemctl status $SERVICE_NAME --no-pager"
