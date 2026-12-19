#!/usr/bin/env bash
# Copia de seguridad del historial de AulaRec (vídeos + índice).
# Uso:  ./scripts/backup.sh [carpeta-destino]   (def. ./backups)
# Programa en cron si quieres, p. ej. diario a las 04:30:
#   30 4 * * *  cd /ruta/a/aula-rec && ./scripts/backup.sh /ruta/backups
set -euo pipefail
cd "$(dirname "$0")/.."
DEST="${1:-./backups}"
mkdir -p "$DEST"
STAMP="$(date +%Y%m%d-%H%M%S)"
FILE="$DEST/aula-rec-historial-$STAMP.tar.gz"
# El secreto de sesión no hace falta en la copia (se regenera solo).
tar --exclude='data/.session-secret' -czf "$FILE" data
echo "Copia creada: $FILE ($(du -h "$FILE" | cut -f1))"
echo "Restaurar:  tar -xzf $FILE   (con AulaRec parado)"
