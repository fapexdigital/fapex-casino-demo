# Deploy de Fapex Digital – Casino Demo en Oracle Cloud (Ubuntu 24.04)

Guia paso a paso, desde cero, para dejar la demo online en una VM **Always Free** de Oracle Cloud (Ampere A1 ARM o AMD micro), con Node 26, systemd, HTTPS automático y backups.

Tiempo estimado: **30–45 minutos** la primera vez. Todo lo que copiás y pegás está en bloques de código.

> **Convenciones de esta guía**
> - `IP_PUBLICA` = la IP pública de tu VM (ej. `150.230.10.20`). Reemplazala SIEMPRE por la tuya.
> - `llave.key` = tu clave privada SSH descargada de Oracle. En la guía asumimos que está en `C:\Users\Facu\fapex-vm\llave.key`.
> - Los comandos con `ubuntu@fapex-demo:~$` se corren **dentro de la VM** (por SSH). Los de `PS>` se corren en **Windows PowerShell**.

---

## 0. Cómo queda armado (para entender qué estás haciendo)

```
Internet
   │  https://fapex-demo.duckdns.org  (o http://IP_PUBLICA:3000 si no tenés dominio)
   ▼
Oracle Cloud Security List  →  solo puertos 22 (SSH), 80, 443
   ▼
Ubuntu 24.04 (VM)
   ├─ ufw (firewall local) ......... 22, 80, 443
   ├─ Caddy (systemd) .............. 80/443 → HTTPS automático (Let's Encrypt) → 127.0.0.1:3000
   └─ fapex.service (systemd) ...... Node 26 corriendo /opt/fapex/server.mjs (PORT=3000)
                                        ├─ SQLite: /opt/fapex/casino.db (+ -wal / -shm)
                                        ├─ secretos: /opt/fapex/session.secret, wallet.secret
                                        └─ estáticos: /opt/fapex/src, public, data, tests, tools
```

Datos importantes de la app (ya verificados en el código):

- **El server escucha en todas las interfaces (`0.0.0.0` / `::`)**: `server.mjs` hace `server.listen(PORT, ...)` sin host. **No hay que tocar código** para que entre desde internet. Lo que decide si entra es la Security List de Oracle (+ `ufw`). Se puede comprobar en la VM con `ss -ltnp | grep ':3000'` → tiene que mostrar `*:3000` o `[::]:3000`.
- Si algún día quien mantiene el código cambia eso a `server.listen(PORT, '127.0.0.1')`, **Caddy sigue funcionando** (habla con `127.0.0.1:3000`) pero se cae el acceso directo `http://IP:3000`. No hay que editar `server.mjs` para este deploy.
- **Node v26** es obligatorio: la app usa `node:sqlite` (módulo nativo) y **cero dependencias** (no existe `package.json`, **no** se corre `npm install`).
- Archivos mutables que viven en `/opt/fapex` junto al código: `casino.db`, `casino.db-wal`, `casino.db-shm`, `session.secret`, `wallet.secret` (se crean solos si no existen). El resto es estático.
- **Un solo proceso** (motor de ronda Crash + SSE + SQLite). No usar cluster ni arrancar dos copias.
- Las credenciales de demo (`admin@demo.com / admin1234`, `demo@demo.com / demo1234`) son públicas: es una **demo**, no cargues datos reales.

---

## 0.1 Antes de crear nada: Always Free y alerta de presupuesto en 0

1. Creá la cuenta en <https://cloud.oracle.com> (pide tarjeta sólo para verificar identidad). En "Home Region" elegí una cercana (para Argentina: **Brazil East (São Paulo)** o **Chile (Santiago)**); la región **no se puede cambiar después**.
2. **Elegí SOLO recursos "Always Free eligible"**. Si al crear la instancia el shape no dice *Always Free eligible*, no la crees.
3. No agregues discos extra, ni IPs reservadas sin asociar, ni otros servicios.
4. **Alerta de presupuesto** (hacela apenas entrás, antes de crear la VM):
   - Menú ☰ → **Billing & Cost Management** → **Budgets** → **Create Budget**.
   - Name: `alerta-cero`.
   - Scope: tu compartment raíz (el que tiene el nombre de tu cuenta).
   - Budget type: **Cost** · Monthly · **Budget amount: `1` USD** (Oracle no siempre acepta 0; con 1 USD y alerta al 1% salta con cualquier cargo mínimo; si te deja poner `0.01`, mejor).
   - Alert rule: **Actual spend** `1` % → tu email. Agregá otra con **Forecasted spend** `100` % → tu email.
   - Save.
5. No hagas clic en "Upgrade to Pay As You Go": quedate en **Always Free**.

Límites Always Free relevantes: **2 VM AMD micro** (`VM.Standard.E2.1.Micro`, x64) o **hasta 4 OCPU / 24 GB RAM Ampere A1** (ARM), **200 GB** de disco total, **10 TB/mes** de tráfico saliente.

---

## 1. Crear la instancia (VM)

1. Consola de Oracle → ☰ → **Compute** → **Instances** → **Create instance**.
2. **Name**: `fapex-demo`.
3. **Placement**: dejá el availability domain por defecto (si ARM falla por capacidad, probá otro availability domain o pasá a AMD micro).
4. **Image and shape** → **Edit**:
   - **Image**: Canonical Ubuntu → **Ubuntu 24.04** (la estándar; **no** elijas "Minimal").
   - **Shape**:
     - Opción recomendada (ARM): **Ampere A1 Flex** → `VM.Standard.A1.Flex` con **1 OCPU** y **6 GB** de RAM (sobra para la demo, y entra en "Always Free eligible").
     - Opción alternativa si ARM dice *"Out of host capacity"* (pasa seguido): **AMD micro** → `VM.Standard.E2.1.Micro` (1/8 OCPU, 1 GB RAM, x64, Always Free). Para esta demo alcanza.
     - `install.sh` detecta la arquitectura solo (`uname -m`) e instala Node 26 para `arm64` o `x64`.
   - Verificá que diga **Always Free eligible**.
5. **Networking**:
   - Dejá **Create new virtual cloud network** (o usá una VCN existente).
   - **Public subnet**.
   - **Assign a public IPv4 address**: **Yes**.
6. **Add SSH keys**: **Download a key pair** → descargá el archivo `.key` (ej. `ssh-key-2026-12-14.key`). Guardalo: es tu única forma de entrar. La pública queda cargada en la instancia automáticamente.
7. **Boot volume**: dejá todo por defecto (volumen `50 GB`, "Use in-transit encryption" activado, sin aumentar tamaño).
8. **Create**.
9. Esperá ~1–2 minutos a que el estado sea **RUNNING** (círculo verde). Copiá la **Public IP address** → eso es tu `IP_PUBLICA`.

> Si te sale *"Out of host capacity"* con Ampere: reintentá cambiando de availability domain, o creá la VM con `VM.Standard.E2.1.Micro` (AMD, tarda menos en conseguirse).

---

## 2. Abrir los puertos 80 y 443 (dos firewalls: Oracle y Ubuntu)

Hay **dos** capas de firewall. Las dos tienen que permitir el tráfico.

### 2.1 Firewall de Oracle (Security List)

1. En la consola: ☰ → **Networking** → **Virtual Cloud Networks**.
2. Entrá a la VCN que se creó (ej. `vcn-...`).
3. En **Subnets** → click en la subnet pública (la que dice *Public Subnet*).
4. En **Security Lists** → click en **Default Security List for ...**.
5. **Add Ingress Rules** y cargá la primera regla:
   - **Stateless**: No (destildado).
   - **Source Type**: CIDR.
   - **Source CIDR**: `0.0.0.0/0`
   - **IP Protocol**: TCP.
   - **Source Port Range**: All (dejalo vacío).
   - **Destination Port Range**: `80`
   - **Description**: `HTTP Fapex`
   - **Add Ingress Rules**.
6. Repetí para HTTPS:
   - **Destination Port Range**: `443`
   - **Description**: `HTTPS Fapex`
   - **Add Ingress Rules**.
7. **No toques** la regla que ya existe para el puerto `22` (SSH).

> **¿Y el 3000?** Si vas a usar dominio + Caddy (recomendado, sección 6), **no abras 3000**: sólo 22, 80 y 443. Si querés entrar directo por IP sin dominio (`http://IP_PUBLICA:3000`), agregá una regla igual a las anteriores con **Destination Port Range `3000`**. Si después configurás Caddy, **borrá/cerrá** la regla de 3000 para que el único acceso público sea por HTTPS.

### 2.2 Firewall de Ubuntu (`ufw`)

En Oracle las imágenes de Ubuntu normalmente traen `ufw` **inactivo**. `install.sh` ya agrega las reglas `allow` (sin activarlo). Si lo querés activar, conectate por SSH (sección 3) y corré:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
sudo ufw status verbose
```

> ⚠️ Activa `ufw` **sólo después** de `sudo ufw allow OpenSSH`. Si lo activás sin esa regla, te quedás afuera de la VM.

---

## 3. Conectarse por SSH desde Windows PowerShell

Windows 10/11 ya trae `ssh` y `scp`. Abrí **PowerShell** y hacé esto una sola vez (crea la carpeta `C:\Users\Facu\fapex-vm` con tu llave y le arregla los permisos):

```powershell
# Ajustá el nombre del archivo descargado de Oracle si es distinto:
Rename-Item "$HOME\Downloads\ssh-key-2026-12-14.key" "llave.key" -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path "$HOME\fapex-vm" | Out-Null
Move-Item "$HOME\Downloads\llave.key" "$HOME\fapex-vm\llave.key" -Force

# OpenSSH en Windows exige que la llave sea privada (solo tu usuario puede leerla):
cd "$HOME\fapex-vm"
icacls .\llave.key /inheritance:r
icacls .\llave.key /grant:r "$($env:USERNAME):(R)"
```

Ahora conectate (reemplazá `IP_PUBLICA`):

```powershell
cd "$HOME\fapex-vm"
ssh -i .\llave.key ubuntu@IP_PUBLICA
```

- La primera vez pregunta `Are you sure you want to continue connecting (yes/no/[fingerprint])?` → escribí `yes` y Enter.
- El usuario es **`ubuntu`** (no `root`, no `opc`).
- Si ves `ubuntu@fapex-demo:~$` ya estás adentro. Para salir: `exit`.
- Si dice `WARNING: UNPROTECTED PRIVATE KEY FILE!` → repetí los dos `icacls`.
- Si dice `Permission denied (publickey)` → usuario incorrecto (tiene que ser `ubuntu`) o llave equivocada.
- Si se cuelga en `Connection timed out` → IP mal copiada, instancia no está RUNNING, o falta la regla 22 en la Security List.

---

## 4. Armar el ZIP en Windows y subirlo a la VM

El ZIP incluye la app limpia (sin `casino.db*`, sin `*.log`, sin secretos, sin `_descartado`) y la carpeta `deploy/` con los scripts.

```powershell
cd C:\Users\Facu\demos\casino-demo
powershell -ExecutionPolicy Bypass -File .\deploy\package-deploy.ps1
```

Te tiene que mostrar algo así:

```
ZIP listo para subir por scp:
  Archivo : C:\Users\Facu\demos\casino-demo\deploy\fapex-deploy.zip
  Tamano  : ... bytes (... MB)
  Archivos: ...  (dist/: ..., deploy/: ...)

  fapex-deploy/
    dist/    ...
    deploy/  ...
```

> Cada vez que cambie el código, volvé a correr este script para regenerar el ZIP (el ZIP no se actualiza solo).

Subilo a la VM (desde la carpeta donde está `llave.key`):

```powershell
cd "$HOME\fapex-vm"
scp -i .\llave.key "C:\Users\Facu\demos\casino-demo\deploy\fapex-deploy.zip" ubuntu@IP_PUBLICA:~/
```

---

## 5. Instalar todo en la VM

```powershell
ssh -i .\llave.key ubuntu@IP_PUBLICA
```

Ya adentro de la VM (los comandos siguientes van en la terminal de Ubuntu):

```bash
sudo apt-get update
sudo apt-get install -y unzip
rm -rf ~/fapex-deploy
unzip -q ~/fapex-deploy.zip -d ~
ls ~/fapex-deploy          # tenes que ver:  deploy  dist
```

**Instalación (sin dominio todavía, modo IP sola):**

```bash
sudo bash ~/fapex-deploy/deploy/install.sh
```

Tarda 2–4 minutos (descarga e instala Node 26, sqlite3, Caddy, etc.). Es **idempotente**: lo podés correr de nuevo sin romper nada, y **nunca** pisa `casino.db` ni los secretos.

Qué hace `install.sh`:

1. `apt-get` de `curl`, `xz-utils`, `tar`, `sqlite3`, `ufw`, `caddy`.
2. Instala **Node 26** desde el tarball oficial (`https://nodejs.org/dist/latest-v26.x/`), eligiendo `linux-arm64` (Ampere) o `linux-x64` (AMD) según `uname -m`, **verificando el SHA256**, y deja los symlinks en `/usr/local/bin/node` (y `npm`/`npx`).
3. Crea el usuario de sistema `fapex` y el directorio `/opt/fapex`.
4. Copia la app desde `dist/` a `/opt/fapex` (sin `casino.db*`, sin secretos, sin logs).
5. Instala `/etc/systemd/system/fapex.service` con la ruta real de Node, lo habilita y lo arranca.
6. Agrega reglas `ufw allow` para OpenSSH/80/443 (sin activar `ufw`).
7. Caddy: si **no** pasaste `DOMAIN`, lo deja instalado pero inactivo (modo IP sola). Si pasaste `DOMAIN=...`, configura HTTPS automático (sección 6).
8. Espera a que `http://127.0.0.1:3000/` responda y muestra los próximos pasos.

### 5.1 Verificar que quedó andando

```bash
systemctl status fapex --no-pager
curl -s -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:3000/
ss -ltnp | grep ':3000'
sudo journalctl -u fapex -n 30 --no-pager
```

Qué tenés que ver:

- `fapex.service` → `Active: active (running)`.
- `HTTP 200` o `HTTP 302`/`303` (la app redirige al login). Cualquiera de esos dos está bien.
- `ss` → algo como `LISTEN 0 511 *:3000 *:*` o `[::]:3000` → **está escuchando en todas las interfaces** (no sólo localhost). Si alguna vez ves `127.0.0.1:3000`, alguien cambió `server.mjs` a `listen(PORT, '127.0.0.1')`: Caddy sigue andando, pero `http://IP:3000` deja de funcionar.
- En `journalctl` → `Casino Demo escuchando en http://localhost:3000`, `DB: /opt/fapex/casino.db`, `Catálogo: ... juegos`.

Ahora, **desde Windows**, probá en el navegador:

```
http://IP_PUBLICA:3000
```

> Para que eso funcione **sin dominio** tenés que haber abierto `3000/tcp` en la Security List (sección 2.1) y que `ufw` no lo bloquee (`sudo ufw status`). Si no querés abrir 3000, pasá directo a la sección 6 (DuckDNS + HTTPS) y usá sólo 80/443.

### 5.2 (Opcional) Instalar Node 26 a mano

`install.sh` ya lo hace. Esto es sólo por si querés entenderlo, hacerlo a mano o diagnosticar. **En la VM:**

```bash
uname -m      # aarch64 = Ampere (arm64)  |  x86_64 = AMD micro (x64)
```

Elegí uno de los dos bloques según tu arquitectura:

**Ampere A1 (`aarch64` → `arm64`):**

```bash
NODE_ARCH=arm64
BASE="https://nodejs.org/dist/latest-v26.x"
LINE="$(curl -fsSL "$BASE/SHASUMS256.txt" | grep -E "linux-${NODE_ARCH}\.tar\.xz$" | head -n1)"
FILE="$(basename "$(echo "$LINE" | awk '{print $2}')")"
cd /tmp && curl -fLO "$BASE/$FILE"
echo "$LINE" | sha256sum -c -
sudo mkdir -p /usr/local/lib/nodejs
sudo tar -xJf "$FILE" -C /usr/local/lib/nodejs
sudo ln -sfn "/usr/local/lib/nodejs/${FILE%.tar.xz}/bin/node" /usr/local/bin/node
sudo ln -sfn "/usr/local/lib/nodejs/${FILE%.tar.xz}/bin/npm"  /usr/local/bin/npm
hash -r && node -v        # tiene que decir v26.x.y
```

**AMD micro (`x86_64` → `x64`):** igual que arriba pero cambiando la primera línea por `NODE_ARCH=x64`.

**Alternativa con NodeSource (apt, si preferís):**

```bash
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v        # v26.x.y
```

> Si instalaste Node a mano **después** de correr `install.sh`, volvé a correr `sudo bash /opt/fapex/deploy/install.sh` para que la unidad `fapex.service` apunte al binario correcto (si quedó en `/usr/bin/node`).

---

## 6. Dominio gratis con DuckDNS + HTTPS automático (Caddy)

Con un dominio (gratis con DuckDNS) Caddy saca y renueva el certificado HTTPS solo, y redirige HTTP → HTTPS. **Necesitás los puertos 80 y 443 abiertos en Oracle** (sección 2.1).

### 6.1 Crear el dominio en DuckDNS

1. Entrá a <https://www.duckdns.org> e iniciá sesión (Google/GitHub/Twitter/etc.).
2. En **add domain**, escribí un nombre, ej. `fapex-demo` → **add domain**.
3. Te queda `fapex-demo.duckdns.org`. Copiá tu **token** (arriba de la página).
4. En la fila del dominio, en **current ip**, pegá tu `IP_PUBLICA` y apretá **update ip**.

Opcional, por URL (reemplazá `fapex-demo`, `TU_TOKEN` e `IP_PUBLICA`):

```powershell
curl.exe "https://www.duckdns.org/update?domains=fapex-demo&token=TU_TOKEN&ip=IP_PUBLICA"
```

5. Comprobá desde Windows que el DNS ya resuelve a tu IP (puede tardar 1–2 minutos):

```powershell
nslookup fapex-demo.duckdns.org 8.8.8.8
```

Tiene que aparecer `Address: IP_PUBLICA`. **No sigas hasta que coincida.**

### 6.2 Activar Caddy con tu dominio

En la VM (por SSH):

```bash
sudo DOMAIN=fapex-demo.duckdns.org bash /opt/fapex/deploy/install.sh
```

(Podés correrlo desde `~/fapex-deploy/deploy/install.sh` también; es el mismo archivo. Usá el dominio **sin** `https://` y **sin** barra final.)

Qué hace con `DOMAIN`:

- Copia `Caddyfile` a `/etc/caddy/Caddyfile` (reverse proxy a `127.0.0.1:3000`, con `flush_interval -1` para que el SSE del Crash no se bufferee, y redirección HTTP→HTTPS).
- Guarda `DOMAIN=...` en `/etc/caddy/fapex.env` y agrega el drop-in `/etc/systemd/system/caddy.service.d/fapex-env.conf` (`EnvironmentFile=/etc/caddy/fapex.env`) para que systemd le pase la variable a Caddy.
- Valida el Caddyfile con `caddy validate`, habilita y reinicia `caddy`.
- Reinicia `fapex` (1 segundo de corte) y verifica que responda.

### 6.3 Verificar HTTPS

Esperá ~30–60 segundos la primera vez (Caddy pide el certificado a Let's Encrypt) y mirá el log:

```bash
sudo journalctl -u caddy -n 60 --no-pager
```

Buscá `certificate obtained successfully` para tu dominio. Después, desde Windows:

```powershell
curl.exe -I http://fapex-demo.duckdns.org
curl.exe -I https://fapex-demo.duckdns.org
```

- La primera tiene que devolver `308` con `Location: https://fapex-demo.duckdns.org/`.
- La segunda `HTTP/2 200` (o `302`/`303` redirigiendo a `/login`).
- Abrí en el navegador: **`https://fapex-demo.duckdns.org`** 🔒.

### 6.4 Cerrar el puerto 3000 (si lo habías abierto)

Si en la sección 2.1 abriste `3000/tcp` para probar por IP, **borrá esa regla** de la Security List: ahora el único acceso público es Caddy (443) y el 3000 queda sólo interno. (El server sigue escuchando en todas las interfaces, pero Oracle ya no deja entrar por 3000.)

### 6.5 Mantener la IP de DuckDNS actualizada (opcional)

La IP pública de Oracle puede cambiar si recreás la instancia. Para que DuckDNS se actualice solo, en la VM:

```bash
crontab -e
```

Agregá esta línea al final (reemplazá `fapex-demo` y `TU_TOKEN`) y guardá:

```
*/5 * * * * curl -fsS "https://www.duckdns.org/update?domains=fapex-demo&token=TU_TOKEN&ip=" >/dev/null 2>&1
```

### 6.6 Dominio propio (opcional, en vez de DuckDNS)

Si tenés un dominio (Namecheap, Cloudflare, etc.): creá un registro **A** `demo.tudominio.com` → `IP_PUBLICA`, esperá a que propague (`nslookup demo.tudominio.com 8.8.8.8`) y corré:

```bash
sudo DOMAIN=demo.tudominio.com bash /opt/fapex/deploy/install.sh
```

---

## 7. Operación diaria

### 7.1 Logs

```bash
sudo journalctl -u fapex -f                  # en vivo (Ctrl+C para salir)
sudo journalctl -u fapex -n 200 --no-pager   # últimas 200 líneas
sudo journalctl -u fapex --since "1 hour ago" --no-pager
sudo journalctl -u caddy -f                  # logs de Caddy (HTTPS, errores de proxy)
sudo journalctl --disk-usage                 # cuánto ocupan los logs
sudo journalctl --vacuum-time=7d             # borrar logs de más de 7 días
```

Bajar los últimos logs a Windows (desde PowerShell, carpeta de la llave):

```powershell
ssh -i .\llave.key ubuntu@IP_PUBLICA "sudo journalctl -u fapex -n 500 --no-pager" > fapex.log
```

### 7.2 Estado del servicio

```bash
sudo systemctl status fapex --no-pager
sudo systemctl restart fapex
sudo systemctl stop fapex
sudo systemctl start fapex
```

Caddy (sólo si usás dominio):

```bash
sudo systemctl reload caddy      # recargar config sin cortar
sudo systemctl restart caddy
sudo systemctl status caddy --no-pager
sudo DOMAIN=fapex-demo.duckdns.org caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

### 7.3 Actualizar el código

**En Windows** (cuando el código nuevo esté listo):

```powershell
cd C:\Users\Facu\demos\casino-demo
powershell -ExecutionPolicy Bypass -File .\deploy\package-deploy.ps1
cd "$HOME\fapex-vm"
scp -i .\llave.key "C:\Users\Facu\demos\casino-demo\deploy\fapex-deploy.zip" ubuntu@IP_PUBLICA:~/
ssh -i .\llave.key ubuntu@IP_PUBLICA
```

**En la VM:**

```bash
rm -rf ~/fapex-deploy-nueva
unzip -q ~/fapex-deploy.zip -d ~/fapex-deploy-nueva
sudo bash ~/fapex-deploy-nueva/fapex-deploy/deploy/update.sh
```

`update.sh`:

1. Hace un **backup previo** de `casino.db` + secretos (como `backup.sh`; se puede saltear con `--no-backup`).
2. Copia los archivos nuevos desde `dist/` a `/opt/fapex` **sin tocar** `casino.db*`, `session.secret` ni `wallet.secret`.
3. Actualiza los scripts de `/opt/fapex/deploy/` y, si hay dominio y cambió el `Caddyfile`, lo valida y recarga Caddy.
4. Reinicia `fapex` y verifica que responda en `127.0.0.1:3000`. Si no arranca, te muestra el log y te dice cómo restaurar.

Notas:
- No borra archivos viejos que ya no existen en la versión nueva (no molesta; si querés limpieza total, reinstalá con `install.sh`, que tampoco toca DB ni secretos).
- Si cambió `fapex.service`, volvé a correr `sudo bash ~/fapex-deploy-nueva/fapex-deploy/deploy/install.sh` (es seguro: no pisa DB ni secretos).
- Después podés borrar la carpeta vieja: `rm -rf ~/fapex-deploy-nueva`.

### 7.4 Backup (base + secretos)

```bash
sudo bash /opt/fapex/deploy/backup.sh
```

- Usa `sqlite3 .backup` (Online Backup API): snapshot **consistente** aunque el server esté escribiendo y la DB esté en modo WAL. No hace falta parar el servicio.
- Verifica `PRAGMA integrity_check` antes de guardar.
- Copia `casino.db`, `session.secret`, `wallet.secret` y un `manifest.txt` (fecha, hash de `server.mjs`, `user_version` del schema, cantidad de usuarios) a:

```
/home/ubuntu/fapex-backups/AAAA-MM-DD/
```

- Si ya hay un backup de hoy, el nuevo va a `AAAA-MM-DD_HHMMSS/` para no pisar el anterior.
- La carpeta queda con permisos `700` a nombre de `ubuntu` (los secretos son material sensible: permiten firmar sesiones y el wallet API).

Bajarlo a Windows (desde PowerShell, en `C:\Users\Facu\fapex-vm`):

```powershell
New-Item -ItemType Directory -Force -Path .\backups | Out-Null
scp -i .\llave.key -r "ubuntu@IP_PUBLICA:~/fapex-backups/2026-12-14" .\backups\
# o todo el historial:
scp -i .\llave.key -r "ubuntu@IP_PUBLICA:~/fapex-backups" .\
```

**Backup automático diario (opcional)** — en la VM, como usuario `ubuntu`:

```bash
sudo -n true && echo "sudo sin password OK"    # en Oracle ubuntu tiene sudo sin password
crontab -e
```

Agregá:

```
15 4 * * * sudo /opt/fapex/deploy/backup.sh >/dev/null 2>&1
```

### 7.5 Restaurar un backup

```bash
ls ~/fapex-backups/                       # elegí la carpeta (AAAA-MM-DD o AAAA-MM-DD_HHMMSS)
sudo bash /opt/fapex/deploy/backup.sh restore /home/ubuntu/fapex-backups/2026-12-14
```

Qué hace el restore:

1. Valida `integrity_check` del backup **antes** de tocar nada.
2. Para `fapex`.
3. Borra `casino.db-wal`, `casino.db-shm` y `casino.db-journal` viejos (si quedaran, SQLite intentaría replayar el journal anterior).
4. Reemplaza `/opt/fapex/casino.db` y los secretos que traiga el backup, con dueño `fapex` y permisos `600`.
5. Arranca `fapex` y verifica que responda en `127.0.0.1:3000`.

> ⚠️ Restaurar **pisa** la base actual con la del backup (se pierde lo posterior a ese backup). Si el backup tiene un `session.secret` distinto, las sesiones abiertas se invalidan y hay que volver a loguearse.

**Restore a mano** (equivalente, si preferís hacerlo paso a paso):

```bash
sudo systemctl stop fapex
sudo rm -f /opt/fapex/casino.db-wal /opt/fapex/casino.db-shm /opt/fapex/casino.db-journal
sudo install -o fapex -g fapex -m 600 ~/fapex-backups/2026-12-14/casino.db /opt/fapex/casino.db
sudo install -o fapex -g fapex -m 600 ~/fapex-backups/2026-12-14/session.secret /opt/fapex/session.secret
sudo install -o fapex -g fapex -m 600 ~/fapex-backups/2026-12-14/wallet.secret /opt/fapex/wallet.secret
sudo chown -R fapex:fapex /opt/fapex
sudo systemctl start fapex
curl -s -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:3000/
```

### 7.6 Cambiar de dominio o volver a modo IP sola

- **Cambiar dominio:** `sudo DOMAIN=nuevo.dominio.com bash /opt/fapex/deploy/install.sh` (con el DNS nuevo ya apuntando a la IP).
- **Volver a IP sola (sin HTTPS):**

```bash
sudo systemctl disable --now caddy
```

  y abrí `3000/tcp` en la Security List. Entrás por `http://IP_PUBLICA:3000`. (`install.sh` sin `DOMAIN` **no** apaga Caddy si ya estaba configurado para Fapex, a propósito.)

---

## 8. Problemas frecuentes

| Síntoma | Causa probable | Solución |
|---|---|---|
| `ssh: connect to host ... port 22: Connection timed out` | IP mal, instancia apagada, o falta regla 22 | Revisá la IP pública, que esté **RUNNING**, y la Security List (la regla de 22 viene por defecto). |
| `WARNING: UNPROTECTED PRIVATE KEY FILE!` | Permisos amplios en `llave.key` | Repetí los `icacls` de la sección 3. |
| `Permission denied (publickey)` | Usuario o llave incorrectos | Usá `ubuntu@IP_PUBLICA` y la llave con la que creaste ESA instancia. |
| Al crear la VM: *Out of host capacity* | No hay lugar para Ampere en ese momento | Probá otro availability domain, reintentá más tarde, o creá `VM.Standard.E2.1.Micro` (AMD x64). `install.sh` anda igual en las dos. |
| `bash: $'\r': command not found` o `^M` | Se editaron los `.sh` en Windows y quedaron con CRLF | En la VM: `sed -i 's/\r$//' ~/…/deploy/*.sh` y volvé a correr. (El ZIP que arma `package-deploy.ps1` sale con LF.) |
| `fapex` en `failed` | Ver el log | `sudo journalctl -u fapex -n 100 --no-pager`. Causas típicas abajo. |
| `No such built-in module: node:sqlite` (o similar) | Node viejo (no v26) | `node -v` → tiene que ser `v26.x`. Volvé a correr `sudo bash /opt/fapex/deploy/install.sh`. |
| `EADDRINUSE` en el log | Hay otro proceso en el 3000 (ej. un `node server.mjs` a mano) | `ss -ltnp \| grep ':3000'`; matá el proceso manual (`sudo pkill -f "node server.mjs"` si es tuyo) y `sudo systemctl restart fapex`. |
| `EACCES` escribiendo `casino.db`/secretos | Dueño incorrecto en `/opt/fapex` | `sudo chown -R fapex:fapex /opt/fapex && sudo systemctl restart fapex`. |
| No carga `http://IP_PUBLICA:3000` desde el navegador | Falta abrir 3000 en Oracle o `ufw` lo bloquea | Security List → Ingress `3000/tcp`; `sudo ufw status` (permitir 3000/tcp) — o mejor pasá a HTTPS con DuckDNS y usá 443. |
| Caddy devuelve **502 Bad Gateway** | `fapex` no está corriendo | `systemctl status fapex --no-pager`; `sudo journalctl -u fapex -n 50 --no-pager`; `curl -sI http://127.0.0.1:3000/`. |
| `https://...` no carga / error de certificado | DNS todavía no apunta a la IP, o 80/443 cerrados en Oracle | `nslookup tu.dominio 8.8.8.8` debe dar `IP_PUBLICA`; abrí 80 y 443 en la Security List; esperá 30–60 s y mirá `sudo journalctl -u caddy -n 80 --no-pager`. |
| `install.sh` dice `El Caddyfile no valido` | `DOMAIN` con `https://`, barra, o dominio mal escrito | Usá sólo el dominio: `sudo DOMAIN=fapex-demo.duckdns.org bash /opt/fapex/deploy/install.sh`. |
| DuckDNS sigue con la IP vieja | No se actualizó en DuckDNS | Actualizá la IP en duckdns.org o usá la URL `/update?...`; comprobá con `nslookup`. |
| La app anda por HTTPS pero no por `http://IP:3000` y `ss` muestra `127.0.0.1:3000` | Alguien cambió `server.mjs` a `listen(PORT, '127.0.0.1')` | No es un problema si usás Caddy. Si necesitás acceso directo por IP, que quien mantiene el código lo vuelva a `server.listen(PORT, ...)`. |
| Quiero ver si el server escucha para afuera | — | `ss -ltnp \| grep ':3000'` → `*:3000` o `[::]:3000` significa todas las interfaces. |
| `database is locked` (raro) | Dos procesos usando la misma DB | Un solo proceso: no corras `node server.mjs` a mano junto al servicio. |

---

## 9. Seguridad y límites (leer una vez)

- **Es una demo pública**: las credenciales de admin están en el README (`admin@demo.com / admin1234`). Cualquiera que entre puede usar el backoffice. No cargues datos reales ni personales, no la presentes como casino real.
- Dejá abiertos en Oracle **sólo 22, 80 y 443** (con Caddy). No expongas 3000 si tenés dominio.
- El backup contiene `session.secret` y `wallet.secret`: tratalo como material sensible y no lo subas a repositorios públicos.
- **Un solo proceso** y una sola instancia contra la misma base.
- Actualizá el sistema de vez en cuando: `sudo apt-get update && sudo apt-get upgrade -y` y reiniciá si hace falta (`sudo reboot`).
- Si querés borrar todo: en Oracle **Terminate** la instancia y borrá el boot volume; y borrá el dominio de DuckDNS.

---

## 10. Resumen de un vistazo (chuleta)

```powershell
# WINDOWS — armar ZIP y subir (desde C:\Users\Facu\fapex-vm con llave.key)
cd C:\Users\Facu\demos\casino-demo
powershell -ExecutionPolicy Bypass -File .\deploy\package-deploy.ps1
cd "$HOME\fapex-vm"
scp -i .\llave.key "C:\Users\Facu\demos\casino-demo\deploy\fapex-deploy.zip" ubuntu@IP_PUBLICA:~/
ssh -i .\llave.key ubuntu@IP_PUBLICA
```

```bash
# VM — instalar
sudo apt-get update && sudo apt-get install -y unzip
rm -rf ~/fapex-deploy && unzip -q ~/fapex-deploy.zip -d ~
sudo bash ~/fapex-deploy/deploy/install.sh
#    con dominio DuckDNS apuntando a la IP:
# sudo DOMAIN=fapex-demo.duckdns.org bash /opt/fapex/deploy/install.sh

# VM — verificar
systemctl status fapex --no-pager
ss -ltnp | grep ':3000'
curl -s -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:3000/
sudo journalctl -u fapex -f

# VM — actualizar (con el ZIP nuevo ya subido)
rm -rf ~/fapex-deploy-nueva && unzip -q ~/fapex-deploy.zip -d ~/fapex-deploy-nueva
sudo bash ~/fapex-deploy-nueva/fapex-deploy/deploy/update.sh

# VM — backup / restore
sudo bash /opt/fapex/deploy/backup.sh
sudo bash /opt/fapex/deploy/backup.sh restore /home/ubuntu/fapex-backups/AAAA-MM-DD
```
