import { AssetSessionConfigSchema, normalizePartialClosePct } from './Types.js';

export const NON_OPERABLE_WATCH_ONLY_TICKERS: ReadonlySet<string> = new Set(['USDCAD']);

export const OPERATOR_CONTROLS = [
    'enabled',
    'disabledReason',
    'entryTrigger',
    'autoTrading',
    'maxSmartRiskPercent',
    'riskPercent',
    'executionPolicy',
    'executionInstrument',
    'rolloverPolicy',
    'mlGateEnabled',
    'correlationFilter',
] as const;

export const MAX_ASSET_RISK_PERCENT = 3.0;

const SESSIONS_ACTIVE = ['ALL', 'ASIA', 'LONDON', 'NY'] as const;
const TRIGGERS_5M_15M = [
    'choch5m',
    'choch15m',
    'bos5m',
    'bos15m',
    'oteChoch5m',
    'oteChoch15m',
    'oteBos5m',
    'oteBos15m',
] as const;

export function isWatchOnlyTicker(ticker: string): boolean {
    return NON_OPERABLE_WATCH_ONLY_TICKERS.has(String(ticker || '').trim().toUpperCase());
}

export function buildDefaultSessionsConfig(): Record<string, any> {
    const buildSession = (enabled: boolean) => ({
        choch5m: { enabled, minScore: 12 },
        choch15m: { enabled, minScore: 12 },
        bos5m: { enabled, minScore: 12 },
        bos15m: { enabled, minScore: 12 },
        oteChoch5m: { enabled, minScore: 8 },
        oteChoch15m: { enabled, minScore: 8 },
        oteBos5m: { enabled, minScore: 8 },
        oteBos15m: { enabled, minScore: 8 },
        maxSellLosses: 0,
        maxBuyLosses: 0,
    });
    const sessions: Record<string, any> = {};
    for (const s of SESSIONS_ACTIVE) sessions[s] = buildSession(true);
    sessions.OFF = buildSession(false);
    return sessions;
}

export function ensureWatchReasonPrefix(reason?: string, fallbackDetail = 'en evaluación sin operar'): string {
    const trimmed = String(reason || '').trim();
    if (!trimmed) return `watch: ${fallbackDetail}`;
    return /^watch:/i.test(trimmed) ? trimmed : `watch: ${trimmed}`;
}

export function buildCanonicalWatchAssetConfig(
    ticker: string,
    options: { reason?: string; source?: string; nowIso?: string } = {},
): Record<string, any> {
    const upper = String(ticker || '').trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{0,20}$/.test(upper) || upper === 'GLOBAL') {
        throw new Error(`Ticker inválido para WATCH config: ${ticker}`);
    }
    const nowIso = options.nowIso ?? new Date().toISOString();
    const defaultReason = isWatchOnlyTicker(upper)
        ? 'watch: activo reservado para optimizar sin operar (regla operativa)'
        : `watch: promovido al universo de optimización (${options.source ?? 'governance'}) — sin operar`;
    const doc: Record<string, any> = {
        minPointsForBuy: 5,
        minPointsForSell: 5,
        slBufferPercent: 0.1,
        fixedRR: 2.0,
        oteEntryPercent: 50,
        entryTrigger: 'SMART',
        enabled: false,
        disabledReason: ensureWatchReasonPrefix(options.reason, defaultReason.replace(/^watch:\s*/i, '')),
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
        sessions: buildDefaultSessionsConfig(),
        updatedAt: nowIso,
        updatedBy: options.source ?? 'asset_config_governance',
    };
    const parsed = AssetSessionConfigSchema.safeParse(doc);
    if (!parsed.success) {
        throw new Error(`Canonical WATCH config falló validación Zod para ${upper}: ${parsed.error.message}`);
    }
    return doc;
}

export function normalizeAssetConfigNumbers(raw: Record<string, any>): Record<string, any> {
    const clone: Record<string, any> = JSON.parse(JSON.stringify(raw ?? {}));
    if (clone.partialClosePct !== undefined && clone.partialClosePct !== null) {
        clone.partialClosePct = normalizePartialClosePct(Number(clone.partialClosePct), 0.5);
    }
    if (clone.sessions && typeof clone.sessions === 'object' && !Array.isArray(clone.sessions)) {
        for (const sess of Object.values<any>(clone.sessions)) {
            if (!sess || typeof sess !== 'object') continue;
            for (const trigKey of TRIGGERS_5M_15M) {
                const trig = sess[trigKey];
                if (trig && typeof trig === 'object' && trig.partialClosePct !== undefined && trig.partialClosePct !== null) {
                    trig.partialClosePct = normalizePartialClosePct(Number(trig.partialClosePct), 0.5);
                }
            }
        }
    }
    return clone;
}

export interface AssetGovernanceValidationOptions {
    current?: Record<string, any> | null;
    preserveOperatorControls?: boolean;
    normalizeNumbers?: boolean;
}

export function validateGovernedAssetConfig(
    ticker: string,
    candidate: Record<string, any>,
    options: AssetGovernanceValidationOptions = {},
): { ok: true; data: Record<string, any> } | { ok: false; reason: string } {
    const upper = String(ticker || '').trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{0,20}$/.test(upper) || upper === 'GLOBAL') {
        return { ok: false, reason: `ticker inválido para asset_configs: ${ticker}` };
    }
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        return { ok: false, reason: 'documento candidato debe ser un objeto JSON' };
    }
    const next = options.normalizeNumbers !== false
        ? normalizeAssetConfigNumbers(candidate)
        : JSON.parse(JSON.stringify(candidate));

    if (next.ticker !== undefined && String(next.ticker).toUpperCase() !== upper) {
        return { ok: false, reason: `ticker interno (${next.ticker}) no coincide con documento (${upper})` };
    }

    // Invariante dura: USDCAD jamás puede habilitarse a operar en vivo.
    if (isWatchOnlyTicker(upper)) {
        if (next.enabled === true) {
            return { ok: false, reason: `${upper} tiene restricción operativa WATCH-only: enabled=true está prohibido` };
        }
        const reasonStr = typeof next.disabledReason === 'string' ? next.disabledReason.trim() : '';
        if (reasonStr && !/^watch:/i.test(reasonStr)) {
            return { ok: false, reason: `${upper} debe permanecer en WATCH (disabledReason debe iniciar con "watch:")` };
        }
    }

    // Consistencia enabled <-> disabledReason (evita split-brain entre motor vivo y panel).
    const disabledReason = typeof next.disabledReason === 'string' ? next.disabledReason.trim() : '';
    if (next.enabled === true && disabledReason.length > 0) {
        return { ok: false, reason: `estado inconsistente en ${upper}: enabled=true con disabledReason="${disabledReason}"` };
    }

    if (next.riskPercent !== undefined && next.riskPercent !== null) {
        const rp = Number(next.riskPercent);
        if (!Number.isFinite(rp) || rp <= 0 || rp > MAX_ASSET_RISK_PERCENT) {
            return { ok: false, reason: `riskPercent fuera de rango seguro (0, ${MAX_ASSET_RISK_PERCENT}%]: ${next.riskPercent}` };
        }
    }

    if (options.preserveOperatorControls && options.current) {
        const cur = options.current;
        for (const key of OPERATOR_CONTROLS) {
            const a = JSON.stringify(cur[key] ?? null);
            const b = JSON.stringify(next[key] ?? null);
            if (a !== b) {
                return { ok: false, reason: `control operativo protegido alterado (${key})` };
            }
        }
    }

    const parsed = AssetSessionConfigSchema.safeParse(next);
    if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const where = firstIssue?.path?.join('.') || 'root';
        return { ok: false, reason: `falló AssetSessionConfigSchema en ${where}: ${firstIssue?.message ?? 'inválido'}` };
    }

    return { ok: true, data: next };
}

export function isSkeletonAssetConfig(doc: Record<string, any> | null | undefined): boolean {
    if (!doc || typeof doc !== 'object') return true;
    if (!doc.sessions || typeof doc.sessions !== 'object' || Object.keys(doc.sessions).length === 0) return true;
    return doc.entryTrigger === undefined && doc.fixedRR === undefined && doc.slBufferPercent === undefined;
}

/**
 * Asegura transaccionalmente que `asset_configs/{ticker}` exista como documento WATCH completo
 * y válido antes o durante una promoción a `optimization_config/active_tickers`.
 * - Si no existe: crea el documento canónico WATCH (`enabled: false`, `disabledReason: 'watch: ...'`).
 * - Si existe como esqueleto sin `sessions` (p.ej. creado históricamente con merge parcial):
 *   completa los defaults preservando `enabled: false` y el `disabledReason` previo.
 * - Si ya existe completo: no pisa ningún parámetro evaluado ni controles del operador.
 */
export async function ensureWatchAssetConfigDoc(
    db: any,
    ticker: string,
    options: { reason?: string; source?: string; nowIso?: string } = {},
): Promise<{ created: boolean; upgradedSkeleton: boolean; doc: Record<string, any> }> {
    const upper = String(ticker || '').trim().toUpperCase();
    const ref = db.collection('asset_configs').doc(upper);
    return await db.runTransaction(async (tx: any) => {
        const snap = await tx.get(ref);
        const existing = snap.exists ? (snap.data() as Record<string, any>) : null;
        if (!existing) {
            const fresh = buildCanonicalWatchAssetConfig(upper, options);
            tx.set(ref, fresh);
            return { created: true, upgradedSkeleton: false, doc: fresh };
        }
        if (isSkeletonAssetConfig(existing)) {
            // 🛡️ Seguridad operativa: si el activo YA está operando en vivo (enabled=true, ej. ITALY40/XAGUSD),
            // JAMÁS inyectar sessions por defecto que cambiarían sus umbrales vivos (minScore 12 vs fallback global).
            if (existing.enabled === true && !isWatchOnlyTicker(upper)) {
                return { created: false, upgradedSkeleton: false, doc: existing };
            }
            const base = buildCanonicalWatchAssetConfig(upper, options);
            const prevReason = typeof existing.disabledReason === 'string' ? existing.disabledReason.trim() : '';
            const merged: Record<string, any> = {
                ...base,
                ...existing,
                enabled: false,
                disabledReason: prevReason
                    ? (isWatchOnlyTicker(upper) ? ensureWatchReasonPrefix(prevReason) : prevReason)
                    : base.disabledReason,
                sessions: existing.sessions && Object.keys(existing.sessions).length > 0 ? existing.sessions : base.sessions,
                updatedAt: options.nowIso ?? new Date().toISOString(),
                updatedBy: options.source ?? existing.updatedBy ?? 'asset_config_governance',
            };
            const checked = validateGovernedAssetConfig(upper, merged);
            if (!checked.ok) throw new Error(`No se pudo sanear esqueleto ${upper}: ${checked.reason}`);
            tx.set(ref, checked.data);
            return { created: false, upgradedSkeleton: true, doc: checked.data };
        }
        return { created: false, upgradedSkeleton: false, doc: existing };
    });
}
