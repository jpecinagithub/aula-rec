#!/usr/bin/env bash
# Instalador de AulaRec en el servidor Oracle de Jon (ruta Docker).
#
# Qué hace, y qué NO hace:
#   - Comprueba Docker + Compose.
#   - Si no existe .env, te pide la contraseña (oculta) y guarda solo su hash.
#   - Construye y levanta el contenedor en 127.0.0.1:8787.
#   - Verifica /api/health en local.
#   - NO toca tu proxy inverso ni tus otros servicios: al final te recuerda
#     el bloque de nginx/Caddy que hay que añadir (deploy/nginx-aula-rec.conf).
#   - Es idempotente: volver a ejecutarlo actualiza la app y conserva el
#     historial (./data) y la contraseña (.env).
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker no está instalado. Instálalo primero (o usa la ruta systemd: deploy/aula-rec.service)." >&2
  exit 1
fi
if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  echo "Falta Docker Compose." >&2
  exit 1
fi

mkdir -p data
# El contenedor corre como usuario `node` (uid 1000): la carpeta del
# historial debe pertenecerle o no podrá crear data/videos.
if [ "$(stat -c %u data)" != "1000" ]; then
  sudo chown -R 1000:1000 data 2>/dev/null || docker run --rm -v "$PWD/data:/data" node:22-alpine chown -R 1000:1000 /data
fi

if [ ! -f .env ]; then
  echo "Primera instalación: elige la contraseña de AulaRec (solo la usarás tú)."
  read -r -s -p "Contraseña (mínimo 8 caracteres): " PASS1; echo
  read -r -s -p "Repítela: " PASS2; echo
  if [ "$PASS1" != "$PASS2" ]; then echo "Las contraseñas no coinciden." >&2; exit 1; fi
  if [ "${#PASS1}" -lt 8 ]; then echo "Contraseña demasiado corta." >&2; exit 1; fi
  # Hash scrypt con Node dentro de un contenedor efímero (sin instalar nada).
  HASH="$(printf '%s\n' "$PASS1" | docker run --rm -i node:22-alpine node -e '
    const { scrypt, randomBytes } = require("crypto");
    let data = "";
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => {
      const password = data.split("\n")[0];
      const salt = randomBytes(16);
      scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
        if (err) { console.error(err); process.exit(1); }
        console.log("scrypt:16384:8:1:" + salt.toString("base64url") + ":" + key.toString("base64url"));
      });
    });
  ')"
  unset PASS1 PASS2
  umask 077
  {
    echo "AULAREC_PASSWORD_HASH=$HASH"
    echo "AULAREC_COOKIE_SECURE=1"
  } > .env
  chmod 600 .env
  echo "Contraseña guardada como hash en .env (permisos 600)."
else
  echo "Ya existe .env: conservo tu contraseña actual."
fi

echo "Construyendo y levantando AulaRec…"
$COMPOSE up -d --build

echo "Esperando a que responda en local…"
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8787/api/health >/dev/null 2>&1; then
    echo "AulaRec responde: $(curl -fsS http://127.0.0.1:8787/api/health)"
    echo
    echo "Falta solo el HTTPS de tu proxy inverso (la grabación de pantalla"
    echo "exige https://). Añade el bloque de deploy/nginx-aula-rec.conf"
    echo "(o deploy/Caddyfile.example) y recarga el proxy. Por ejemplo:"
    echo "  https://jpecina.duckdns.org/aula-rec/"
    exit 0
  fi
  sleep 2
done

echo "AulaRec no respondió en 60 s. Revisa: $COMPOSE logs aula-rec" >&2
exit 1
