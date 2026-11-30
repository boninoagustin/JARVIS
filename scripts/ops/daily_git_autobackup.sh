#!/bin/bash
# daily_git_autobackup.sh — Backup local diario seguro en Git (sin spam de commits vacíos
# ni interferencia durante las ventanas activas del ciclo semanal).
#
# Reemplaza el one-liner de cron que usaba `--allow-empty` (365 commits vacíos/año) y corría
# `git add -A` a ciegas incluso con jarvis-periodic-opt / detection-tune activos.
# Push a origin sigue DESACTIVADO por diseño (decisión explícita del operador).
set -uo pipefail

REPO_DIR="${JARVIS_REPO_DIR:-/opt/JARVIS}"
TS="$(date '+%F %T')"

if [ ! -d "$REPO_DIR/.git" ]; then
  echo "[$TS] error: $REPO_DIR no es un repositorio git"
  exit 1
fi

# 1. No tocar el árbol de trabajo ni el índice mientras corre algún servicio del ciclo semanal
if [ "${JARVIS_FORCE_WEEKLY_ACTIVE:-0}" = "1" ]; then
  echo "[$TS] skip: ciclo semanal en ejecución (forzado por entorno)"
  exit 0
fi

if [ "${JARVIS_SKIP_SYSTEMD_CHECK:-0}" != "1" ] && command -v systemctl >/dev/null 2>&1; then
  WEEKLY_UNITS=(
    "jarvis-periodic-opt.service"
    "jarvis-detection-tune.service"
    "jarvis-health-weekly.service"
    "jarvis-scout.service"
  )
  for unit in "${WEEKLY_UNITS[@]}"; do
    state="$(systemctl is-active "$unit" 2>/dev/null || true)"
    if [ "$state" = "active" ] || [ "$state" = "activating" ]; then
      echo "[$TS] skip: ciclo semanal en ejecución ($unit=$state)"
      exit 0
    fi
  done
fi

cd "$REPO_DIR" || exit 1

# 2. Respetar cualquier operación git concurrente
if [ -e ".git/index.lock" ]; then
  echo "[$TS] skip: .git/index.lock presente"
  exit 0
fi

# 3. Si el árbol está limpio, no crear commits vacíos
if [ -z "$(git status --porcelain)" ]; then
  echo "[$TS] noop: árbol limpio (sin cambios)"
  exit 0
fi

git add -A
if git diff --cached --quiet; then
  echo "[$TS] noop: sin cambios indexables tras git add"
  exit 0
fi

if git commit -q -m "auto-backup $(date +%F)"; then
  echo "[$TS] commit ok ($(git rev-parse --short HEAD))"
else
  echo "[$TS] error: git commit falló"
  exit 1
fi
