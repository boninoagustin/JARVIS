#!/bin/bash
# Optimización de detección A DEMANDA para un activo (botón "Optimizar" del panel).
# 03-nov-2026: el endpoint inline no pasaba NODE_OPTIONS al tune (OOM con historias
# grandes) ni actualizaba el bot cuando aplicaba (preset inerte). Tampoco guardaba stderr.
# 30-nov-2026 (Punto 5): recarga en caliente vía POST :3691/reload-presets sin cortar WS
# de JARVIS; fallback a pm2 restart JARVIS + oom_score_adj=-1000 solo si el endpoint falla.
#
# Uso: optimize_ticker.sh TICKER
set -u
TICKER="${1:?ticker requerido}"
if [[ ! "$TICKER" =~ ^[A-Z0-9]{1,24}$ ]]; then
  echo "Ticker inválido: $TICKER" >&2
  exit 2
fi
JARVIS_ROOT="${JARVIS_ROOT:-/opt/JARVIS}"
cd "$JARVIS_ROOT" || exit 1
case ":${PATH:-}:" in
  *":/root/.nvm/versions/node/v24.19.0/bin:"*) ;;
  *) export PATH="/root/.nvm/versions/node/v24.19.0/bin:${PATH:-}" ;;
esac
PM2_BIN="${PM2_BIN:-pm2}"
LOG="${OPTIMIZE_LOG_PATH:-/tmp/detection_opt_${TICKER}.log}"
ERR="${OPTIMIZE_ERR_PATH:-/tmp/detection_opt_${TICKER}_err.log}"
LOCK_FILE="${DETECTION_LOCK_FILE:-/tmp/detection_tune.lock}"
TUNE_TRIALS="${DETECTION_TUNE_TRIALS:-60}"
SMC_SEARCH_CMD="${SMC_SEARCH_CMD:-npx tsx scripts/periodic_opt/smc_detection_search.ts}"

# Anti-duplicados con el tune semanal / otras corridas
exec 9>"$LOCK_FILE"
flock 9

echo "=== $(date +%H:%M:%S) TUNE $TICKER ($TUNE_TRIALS trials) ===" >>"$LOG"
OUT=$(NODE_OPTIONS="--max-old-space-size=2560" $SMC_SEARCH_CMD "$TICKER" tune "$TUNE_TRIALS" 2>>"$ERR" \
  | grep -aE "TUNE_RESULT|DECISI|CANDIDATO|ACTUAL|Δ" || true)
[ -n "$OUT" ] && echo "$OUT" >>"$LOG"

if printf '%s\n' "$OUT" | grep -qa "TUNE_RESULT: APPLIED"; then
  RELOAD_URL="${JARVIS_RELOAD_URL:-http://127.0.0.1:3691/reload-presets}"
  RELOAD_OUT=$(curl -fsS -m 10 -X POST "$RELOAD_URL" 2>&1 || true)
  if printf '%s' "$RELOAD_OUT" | grep -q '"ok":true'; then
    echo "HOT_RELOAD_OK $(date +%H:%M:%S) $RELOAD_OUT" >>"$LOG"
  else
    echo "HOT_RELOAD_FALLBACK $(date +%H:%M:%S) ($RELOAD_OUT) -> pm2 restart JARVIS" >>"$LOG"
    "$PM2_BIN" restart JARVIS --update-env >>"$LOG" 2>&1
    NEWPID=$("$PM2_BIN" pid JARVIS 2>/dev/null || true)
    if [ -n "$NEWPID" ] && [ -w "/proc/$NEWPID/oom_score_adj" ]; then
      echo -1000 > "/proc/$NEWPID/oom_score_adj" 2>/dev/null
    fi
    echo "RESTART_OK $(date +%H:%M:%S)" >>"$LOG"
  fi
else
  echo "TUNE_RESULT: NOT_APPLIED" >>"$LOG"
fi

# Refrescar la salud del activo para el panel
echo "=== $(date +%H:%M:%S) HEALTH $TICKER ===" >>"$LOG"
NODE_OPTIONS="--max-old-space-size=2560" $SMC_SEARCH_CMD "$TICKER" health 0 2>>"$ERR" \
  | grep -a "HEALTH_" >>"$LOG" || true
echo "=== $(date +%H:%M:%S) FIN $TICKER ===" >>"$LOG"
