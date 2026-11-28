import { SESSIONS, type SessionConfig, type SessionKey } from '../components/admin/types';

export const NON_OPERABLE_WATCH_ONLY_TICKERS: ReadonlySet<string> = new Set(['USDCAD']);
export const MAX_UI_ASSET_RISK_PERCENT = 3.0;

export function isWatchOnlyNonOperableTicker(ticker: string): boolean {
  return NON_OPERABLE_WATCH_ONLY_TICKERS.has(String(ticker || '').trim().toUpperCase());
}

/** Convierte cualquier representación (0..1 o 0..100) a fracción canónica [0, 1]. */
export function normalizePartialCloseFraction(value: unknown, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  const frac = num > 1 ? num / 100 : num;
  return Math.min(Math.max(Number(frac.toFixed(4)), 0), 1);
}

/** Convierte valor almacenado (0..1 o legacy >1) a porcentaje [0, 100] para inputs de UI. */
export function fractionToPercentDisplay(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const pct = num <= 1 ? num * 100 : num;
  return Math.min(Math.max(Math.round(pct * 100) / 100, 0), 100);
}

export function buildBrowserDefaultSessions(): Record<string, SessionConfig> {
  const sessions: Record<string, SessionConfig> = {};
  SESSIONS.forEach((s: SessionKey) => {
    const on = s !== 'OFF';
    sessions[s] = {
      choch5m: { enabled: on, minScore: 12 },
      choch15m: { enabled: on, minScore: 12 },
      bos5m: { enabled: on, minScore: 12 },
      bos15m: { enabled: on, minScore: 12 },
      oteChoch5m: { enabled: on, minScore: 8 },
      oteChoch15m: { enabled: on, minScore: 8 },
      oteBos5m: { enabled: on, minScore: 8 },
      oteBos15m: { enabled: on, minScore: 8 },
      maxSellLosses: 0,
      maxBuyLosses: 0,
    };
  });
  return sessions;
}

export function buildBrowserWatchAssetConfig(
  ticker: string,
  reason = 'watch: promovido desde panel (en evaluación, sin operar)',
  source = 'panel_promote_watch',
): Record<string, any> {
  const upper = String(ticker || '').trim().toUpperCase();
  const normalizedReason = /^watch:/i.test(reason.trim()) ? reason.trim() : `watch: ${reason.trim()}`;
  return {
    minPointsForBuy: 5,
    minPointsForSell: 5,
    slBufferPercent: 0.1,
    fixedRR: 2.0,
    oteEntryPercent: 50,
    entryTrigger: 'SMART',
    enabled: false,
    disabledReason: normalizedReason,
    autoTrading: true,
    maxSellsPerDay: 0,
    sellScorePenalty: 0,
    maxBuysPerDay: 0,
    buyScorePenalty: 0,
    maxTradesPerDay: 0,
    maxConsecutiveLosses: 0,
    maxDailyLossR: 0,
    dailyProfitTargetR: 0,
    trailingDrawdownR: 0,
    partialClosePct: 0.5,
    slAfterTp1: 'midpoint',
    tp15BeEnabled: false,
    atrTrailEnabled: false,
    structuralTrailEnabled: false,
    tp1StructuralMinRR: 0,
    minimal_roi: {},
    sessions: buildBrowserDefaultSessions(),
    updatedAt: new Date().toISOString(),
    updatedBy: source,
    ...(upper ? {} : {}),
  };
}

export function validateUiAssetPatch(
  ticker: string,
  current: Record<string, any> | undefined,
  patch: Record<string, any>,
): { ok: true; sanitizedPatch: Record<string, any> } | { ok: false; reason: string } {
  const upper = String(ticker || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{0,20}$/.test(upper) || upper === 'GLOBAL') {
    return { ok: false, reason: `Ticker inválido: ${ticker}` };
  }
  const out: Record<string, any> = { ...patch };

  if (isWatchOnlyNonOperableTicker(upper) && out.enabled === true) {
    return { ok: false, reason: `${upper} está restringido a modo WATCH (sin operar por regla operativa).` };
  }

  if (out.riskPercent !== undefined) {
    const rp = Number(out.riskPercent);
    if (!Number.isFinite(rp) || rp <= 0 || rp > MAX_UI_ASSET_RISK_PERCENT) {
      return { ok: false, reason: `Riesgo inválido (${out.riskPercent}%): debe estar entre 0.01% y ${MAX_UI_ASSET_RISK_PERCENT.toFixed(1)}%.` };
    }
    out.riskPercent = Number(rp.toFixed(4));
  }

  if (out.partialClosePct !== undefined) {
    out.partialClosePct = normalizePartialCloseFraction(out.partialClosePct, 0);
  }

  // Sincronizar enabled <-> disabledReason para impedir split-brain entre motor vivo y Salud de Activos.
  if (out.enabled === true && out.disabledReason === undefined) {
    out.disabledReason = '';
  } else if (out.enabled === false && out.disabledReason === undefined) {
    const curReason = typeof current?.disabledReason === 'string' ? current.disabledReason.trim() : '';
    if (!curReason) {
      out.disabledReason = isWatchOnlyNonOperableTicker(upper)
        ? 'watch: activo reservado para optimizar sin operar'
        : `desactivado desde AdminPanel (${new Date().toISOString().slice(0, 10)})`;
    }
  }

  const numericNonNegative = [
    'fixedRR', 'slBufferPercent', 'minPointsForBuy', 'minPointsForSell',
    'maxSellsPerDay', 'sellScorePenalty', 'maxBuysPerDay', 'buyScorePenalty',
    'maxDailyLossR', 'maxConsecutiveLosses', 'maxTradesPerDay', 'trailingDrawdownR',
    'dailyProfitTargetR', 'oteEntryPercent', 'tp1StructuralMinRR',
  ];
  for (const field of numericNonNegative) {
    if (out[field] !== undefined) {
      const val = Number(out[field]);
      if (!Number.isFinite(val) || val < 0) {
        return { ok: false, reason: `Campo numérico inválido (${field}): debe ser ≥ 0.` };
      }
      out[field] = val;
    }
  }

  if (out.minimal_roi !== undefined) {
    if (!out.minimal_roi || typeof out.minimal_roi !== 'object' || Array.isArray(out.minimal_roi)) {
      return { ok: false, reason: 'minimal_roi debe ser un objeto JSON clave→número.' };
    }
    for (const [k, v] of Object.entries(out.minimal_roi)) {
      if (!Number.isFinite(Number(k)) || typeof v !== 'number' || !Number.isFinite(v)) {
        return { ok: false, reason: `minimal_roi contiene par inválido (${k}: ${String(v)}).` };
      }
    }
  }

  return { ok: true, sanitizedPatch: out };
}
