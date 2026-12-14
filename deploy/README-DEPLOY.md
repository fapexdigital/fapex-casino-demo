# Deploy de Fapex Digital – Casino Demo (mapa rapido)

Guia completa paso a paso: **[DEPLOY-ORACLE.md](DEPLOY-ORACLE.md)**.

## Archivos de esta carpeta (`deploy\`)

| Archivo | Para que sirve | Donde se corre |
|---|---|---|
| `DEPLOY-ORACLE.md` | Guia completa desde cero (crear VM, puertos, SSH, Node 26, HTTPS, backups, restore, problemas) | Leer en Windows |
| `package-deploy.ps1` | Arma `deploy\fapex-deploy.zip` con el proyecto limpio (`dist/` + `deploy/`) | Windows PowerShell |
| `fapex-deploy.zip` | ZIP generado por el script anterior, listo para `scp` | Se sube a la VM |
| `install.sh` | Instalador idempotente: dependencias, Node 26 (arm64/x64), usuario `fapex`, `/opt/fapex`, systemd, Caddy | VM (Ubuntu 24.04), con `sudo` |
| `fapex.service` | Unidad systemd del server (`node server.mjs`, `PORT=3000`, `Restart=always`, logs a journald) | La instala `install.sh` en `/etc/systemd/system/` |
| `Caddyfile` | Reverse proxy `{$DOMAIN}` → `127.0.0.1:3000` con HTTPS automatico y HTTP→HTTPS | Lo instala `install.sh` en `/etc/caddy/Caddyfile` (solo con `DOMAIN`) |
| `update.sh` | Actualiza codigo sin pisar `casino.db` ni secretos, backup previo, reinicia y verifica | VM, desde la version nueva descomprimida |
| `backup.sh` | Backup consistente de `casino.db` + secretos a `~/fapex-backups/AAAA-MM-DD/`; `restore <carpeta>` para restaurar | VM, con `sudo` |
| `README-DEPLOY.md` | Este archivo | — |

## Orden de uso (resumen)

```powershell
# 1) En Windows: armar el ZIP
cd C:\Users\Facu\demos\casino-demo
powershell -ExecutionPolicy Bypass -File .\deploy\package-deploy.ps1

# 2) Subirlo a la VM (parado en la carpeta donde tenes llave.key)
scp -i .\llave.key "C:\Users\Facu\demos\casino-demo\deploy\fapex-deploy.zip" ubuntu@IP_PUBLICA:~/
```

```bash
# 3) En la VM (ssh -i llave.key ubuntu@IP_PUBLICA)
sudo apt-get update && sudo apt-get install -y unzip
unzip -q ~/fapex-deploy.zip -d ~
sudo bash ~/fapex-deploy/deploy/install.sh

# 3b) Opcional, con dominio DuckDNS apuntando a la IP de la VM (HTTPS automatico)
sudo DOMAIN=fapex-demo.duckdns.org bash /opt/fapex/deploy/install.sh

# 4) Operacion diaria
sudo journalctl -u fapex -f                 # logs
sudo bash /opt/fapex/deploy/backup.sh       # backup
sudo bash /opt/fapex/deploy/backup.sh restore /home/ubuntu/fapex-backups/AAAA-MM-DD
```

## Datos utiles

- **Escucha en todas las interfaces**: `server.mjs` hace `server.listen(PORT, ...)` sin host ⇒ `0.0.0.0` / `::`. No hay que tocar codigo para que entre desde internet; lo que controla el acceso es la Security List de Oracle (+ `ufw`).
- **Directorio en la VM**: `/opt/fapex` (dueno `fapex`). Ahi viven `server.mjs`, `src/`, `public/`, `data/`, `tests/`, `tools/` y los mutables `casino.db` (+ `-wal`/`-shm`), `session.secret`, `wallet.secret`.
- **Servicio**: `fapex.service` (systemd, usuario `fapex`). Logs: `journalctl -u fapex`.
- **HTTPS**: Caddy en 80/443 → `127.0.0.1:3000`. Sin dominio no se configura Caddy: se usa `http://IP:3000` (hay que abrir 3000/tcp en Oracle).
- **Nunca** se copian al actualizar/instalar: `casino.db`, `casino.db-wal`, `casino.db-shm`, `session.secret`, `wallet.secret`, `*.log`.
- **Un solo proceso**: no arranques un `node server.mjs` a mano en paralelo al servicio.
