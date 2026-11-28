#!/usr/bin/env tsx
/**
 * Suite de regresión integral — Punto 3:
 *   G01. Reconciliación de los 9 activos huérfanos de `active_tickers` → `asset_configs` WATCH
 *        (`enabled: false`, `disabledReason: "watch: ..."`, Zod válido) + reparación de esqueletos
 *        + invariante dura de `USDCAD` (`enabled: false`, jamás operable en vivo ni en UI/roster/rollout).
 *   G02. Contratos multi-escritor de `asset_configs` y `optimization_config/auto_state`:
 *        - normalización de `partialClosePct` (0..100 ↔ 0..1) y bloqueo de split-brain `enabled=true` con `disabledReason`;
 *        - preservación estricta de `OPERATOR_CONTROLS` y tope `riskPercent <= 3.0%`;
 *        - paridad `auto_state` v2 entre `prospective_promote.ts` y `applyWeeklyRollout` (`weekly_rollout.ts`
 *          evalúa y ejecuta `ROLLBACK` automático sobre promociones prospectivas sin perder rastro).
 *   G03. Presets de detección SMC (`optimized_preset_<TICKER>.json`):
 *        - mapeo explícito del bloque `M5` (`'5' | 'M5' | '5M'`) en `loadOptimizedPreset`;
 *        - recarga en caliente (`SMCEngine.reloadPresetHot` + `SMCManager.reloadTickerPresets` / `reloadAllPresets`)
 *          tras escritura atómica en disco sin reiniciar `JARVIS` ni perder zonas activas (OBs/FVGs),
 *          tendencia ni historial procesado;
 *        - tolerancia fail-safe ante JSON corrupto en disco (conserva el preset válido en RAM).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    buildCanonicalWatchAssetConfig,
    ensureWatchAssetConfigDoc,
    isSkeletonAssetConfig,
    isWatchOnlyTicker,
    validateGovernedAssetConfig,
} from '../../src/engine/AssetConfigGovernance.js';
import { computeOrphanSyncPlan } from '../ops/sync_orphan_watch_configs.js';
import { checkWeeklyCandidate, assetFingerprint } from '../periodic_opt/weekly_candidate_safety.js';
import { applyWeeklyRollout } from '../periodic_opt/weekly_rollout.js';
import { mapAssetConfig } from '../periodic_opt/selection_context.js';
import { loadOptimizedPreset, readOptimizedPresetFingerprint } from '../../src/engine/smc/smc_config.js';
import { SMCEngine } from '../../src/engine/smc/SMCEngine.js';
import { applyPresetAtomic, fileSha } from '../ops/preset_apply_core.js';
import {
    fractionToPercentDisplay,
    normalizePartialCloseFraction,
    validateUiAssetPatch,
} from '../../jarvis-os/src/services/assetConfigGovernance.js';

function createInMemoryFirestore(seed: Record<string, Record<string, any>> = {}) {
    const collections = new Map<string, Map<string, any>>();
    for (const [col, docs] of Object.entries(seed)) {
        const m = new Map<string, any>();
        for (const [id, data] of Object.entries(docs)) {
            m.set(id, JSON.parse(JSON.stringify(data)));
        }
        collections.set(col, m);
    }
    const ensureCol = (name: string) => {
        if (!collections.has(name)) collections.set(name, new Map());
        return collections.get(name)!;
    };
    const makeDocRef = (col: string, id: string) => ({
        id,
        path: `${col}/${id}`,
        async get() {
            const c = ensureCol(col);
            const has = c.has(id);
            const val = has ? JSON.parse(JSON.stringify(c.get(id))) : undefined;
            return { exists: has, id, data: () => val };
        },
        async set(data: any, opts?: { merge?: boolean }) {
            const c = ensureCol(col);
            const next = JSON.parse(JSON.stringify(data));
            if (opts?.merge && c.has(id)) {
                c.set(id, { ...JSON.parse(JSON.stringify(c.get(id))), ...next });
            } else {
                c.set(id, next);
            }
        },
        async update(patch: any) {
            const c = ensureCol(col);
            if (!c.has(id)) throw new Error(`NOT_FOUND: ${col}/${id}`);
            c.set(id, { ...JSON.parse(JSON.stringify(c.get(id))), ...JSON.parse(JSON.stringify(patch)) });
        },
    });
    const makeQuery = (col: string, field: string, value: any) => ({
        limit(_n: number) { return this; },
        async get() {
            const c = ensureCol(col);
            const docs = [...c.entries()]
                .filter(([, v]) => v?.[field] === value)
                .map(([id, v]) => ({ id, data: () => JSON.parse(JSON.stringify(v)) }));
            return { empty: docs.length === 0, size: docs.length, docs };
        },
    });
    const db: any = {
        collection(name: string) {
            return {
                doc: (id: string) => makeDocRef(name, id),
                where: (field: string, _op: string, value: any) => makeQuery(name, field, value),
                async get() {
                    const c = ensureCol(name);
                    const docs = [...c.entries()].map(([id, v]) => ({
                        id,
                        exists: true,
                        ref: makeDocRef(name, id),
                        data: () => JSON.parse(JSON.stringify(v)),
                    }));
                    return { size: docs.length, empty: docs.length === 0, docs };
                },
            };
        },
        doc(fullPath: string) {
            const [col, id] = fullPath.split('/');
            return makeDocRef(col, id);
        },
        async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
            const tx = {
                async get(target: any) {
                    return await target.get();
                },
                set(ref: any, data: any, opts?: { merge?: boolean }) {
                    const [col, id] = ref.path.split('/');
                    const c = ensureCol(col);
                    const next = JSON.parse(JSON.stringify(data));
                    if (opts?.merge && c.has(id)) {
                        c.set(id, { ...JSON.parse(JSON.stringify(c.get(id))), ...next });
                    } else {
                        c.set(id, next);
                    }
                },
                update(ref: any, patch: any) {
                    const [col, id] = ref.path.split('/');
                    const c = ensureCol(col);
                    if (!c.has(id)) throw new Error(`NOT_FOUND: ${ref.path}`);
                    c.set(id, { ...JSON.parse(JSON.stringify(c.get(id))), ...JSON.parse(JSON.stringify(patch)) });
                },
            };
            return await fn(tx);
        },
    };
    return db;
}

async function testG01OrphanSyncAndUsdcadInvariants() {
    console.log('=== [G01] Reconciliación de 9 activos huérfanos + invariante dura USDCAD WATCH ===');
    const ORPHANS_9 = ['GBPNZD', 'EURAUD', 'USDCHF', 'AUDCHF', 'NZDJPY', 'EURCAD', 'AUDUSD', 'CADCHF', 'EURCHF'];
    const EXISTING = ['EURUSD', 'GBPUSD', 'USDCAD', 'ITALY40'];
    const activeTickers = [...EXISTING, ...ORPHANS_9];

    const eurDoc = buildCanonicalWatchAssetConfig('EURUSD');
    eurDoc.enabled = true;
    eurDoc.disabledReason = '';

    const usdcadDoc = buildCanonicalWatchAssetConfig('USDCAD', {
        reason: 'watch: recuperado nov-2026 para optimizar sin operar',
        source: 'audit_fixture',
    });

    // GBPUSD como esqueleto histórico apagado; ITALY40 como activo LIVE (enabled=true) con fallback global
    const skeletonGbpusd = { enabled: false, disabledReason: 'watch: skeleton test' };
    const liveSkeletonItaly40 = { enabled: true, disabledReason: '' };

    const db = createInMemoryFirestore({
        optimization_config: { active_tickers: { tickers: activeTickers } },
        asset_configs: {
            GLOBAL: { enabled: false, maxDailyLossR: 0 },
            EURUSD: eurDoc,
            USDCAD: usdcadDoc,
            GBPUSD: skeletonGbpusd,
            ITALY40: liveSkeletonItaly40,
            BTCUSD: { ...buildCanonicalWatchAssetConfig('BTCUSD'), disabledReason: 'retirado ago-2026' },
        },
    });

    const snap = await db.collection('asset_configs').get();
    const map = new Map<string, Record<string, any>>(snap.docs.map((d: any) => [d.id, d.data()]));
    const plan = computeOrphanSyncPlan(activeTickers, map);

    assert.deepEqual(plan.missingTickers, ORPHANS_9, 'debe detectar exactamente los 9 huérfanos');
    assert.deepEqual(plan.skeletonWatchTickers, ['GBPUSD'], 'debe detectar esqueleto apagado reparable');
    assert.deepEqual(plan.liveFallbackSkeletonTickers, ['ITALY40'], 'debe preservar sin tocar activos LIVE con fallback global');
    assert.deepEqual(plan.retiredOutsideActive, ['BTCUSD'], 'debe listar retirados fuera de active_tickers sin borrarlos');
    assert.equal(plan.usdcadStatus.ok, true, 'USDCAD en WATCH debe marcarse ok');

    // Verificar que ensureWatchAssetConfigDoc NO altera un activo LIVE (ITALY40)
    const italyEnsure = await ensureWatchAssetConfigDoc(db, 'ITALY40', { source: 'test_g01' });
    assert.equal(italyEnsure.created, false);
    assert.equal(italyEnsure.upgradedSkeleton, false);
    assert.equal(italyEnsure.doc.enabled, true);
    assert.equal(italyEnsure.doc.sessions, undefined, 'no debe inyectar sessions en un activo LIVE en operación');

    // Materializar los 9 huérfanos + reparar esqueleto apagado GBPUSD
    for (const tk of [...plan.missingTickers, ...plan.skeletonWatchTickers]) {
        const res = await ensureWatchAssetConfigDoc(db, tk, {
            source: 'test_g01',
            reason: 'watch: en evaluación sin operar',
        });
        if (tk === 'GBPUSD') {
            assert.equal(res.upgradedSkeleton, true);
            assert.equal(res.doc.disabledReason, 'watch: skeleton test', 'debe preservar el disabledReason previo');
        } else {
            assert.equal(res.created, true);
        }
        assert.equal(res.doc.enabled, false, `${tk} JAMÁS debe crearse con enabled=true`);
        assert.match(res.doc.disabledReason, /^watch:/i);
        assert.equal(isSkeletonAssetConfig(res.doc), false);
        assert.equal(res.doc.sessions.OFF.choch5m.enabled, false, 'sesión OFF nace apagada');
    }

    // Ahora un candidato semanal sobre EURCHF (recién inicializado en WATCH) SÍ pasa el filtro de estado WATCH
    // mientras preserve enabled=false y disabledReason="watch:..."
    const eurchfWatch = (await db.doc('asset_configs/EURCHF').get()).data();
    assert.equal(isWatchOnlyTicker('USDCAD'), true);
    assert.equal(isWatchOnlyTicker('EURCHF'), false);

    // Verificar invariante dura USDCAD: prohibido enabled=true en backend, rollout y UI
    const badUsdcad = validateGovernedAssetConfig('USDCAD', { ...usdcadDoc, enabled: true, disabledReason: '' });
    assert.equal(badUsdcad.ok, false, 'USDCAD con enabled=true debe ser rechazado por gobernanza');

    const badUiUsdcad = validateUiAssetPatch('USDCAD', usdcadDoc, { enabled: true });
    assert.equal(badUiUsdcad.ok, false, 'UI debe bloquear activación de USDCAD');

    const badRolloutUsdcad = checkWeeklyCandidate(
        { status: 'RECOMMEND', ticker: 'USDCAD', final_asset_config: { ...usdcadDoc, enabled: true, disabledReason: '' } },
        { ...usdcadDoc, enabled: true, disabledReason: '' },
    );
    assert.equal(badRolloutUsdcad.ok, false, 'checkWeeklyCandidate jamás debe aceptar USDCAD enabled=true');

    // Idempotencia: segunda llamada a ensureWatchAssetConfigDoc no sobrescribe sesiones optimizadas
    eurchfWatch.minPointsForBuy = 9;
    await db.doc('asset_configs/EURCHF').set(eurchfWatch);
    const secondEnsure = await ensureWatchAssetConfigDoc(db, 'EURCHF', { source: 'test_g01' });
    assert.equal(secondEnsure.created, false);
    assert.equal(secondEnsure.upgradedSkeleton, false);
    assert.equal(secondEnsure.doc.minPointsForBuy, 9, 'no debe pisar parámetros existentes');
    console.log('PASS [G01]');
}

async function testG02MultiWriterContractsAndV2ProspectiveRollout() {
    console.log('=== [G02] Contratos multi-escritor, escala partialClosePct y seguimiento v2 de prospective_promote ===');

    // 1. Escala partialClosePct (UI 0..100 <-> Firestore 0..1)
    assert.equal(fractionToPercentDisplay(0.5), 50);
    assert.equal(fractionToPercentDisplay(50), 50);
    assert.equal(fractionToPercentDisplay(0), 0);
    assert.equal(normalizePartialCloseFraction(50), 0.5);
    assert.equal(normalizePartialCloseFraction(0.5), 0.5);

    const uiPatch = validateUiAssetPatch('EURUSD', { enabled: false, disabledReason: 'desactivado' }, {
        enabled: true,
        partialClosePct: 50,
        riskPercent: 1.25,
    });
    assert.equal(uiPatch.ok, true);
    if (uiPatch.ok) {
        assert.equal(uiPatch.sanitizedPatch.partialClosePct, 0.5, '50% en AdminPanel se persiste como 0.5');
        assert.equal(uiPatch.sanitizedPatch.disabledReason, '', 'activar en AdminPanel limpia disabledReason (evita split-brain)');
    }

    // 2. Rechazo de riskPercent > 3.0% (Funding Pips cap) y split-brain enabled=true + disabledReason
    const overRisk = validateUiAssetPatch('EURUSD', {}, { riskPercent: 4.5 });
    assert.equal(overRisk.ok, false, 'riskPercent > 3% debe rechazarse');

    const splitBrain = validateGovernedAssetConfig('EURUSD', {
        ...buildCanonicalWatchAssetConfig('EURUSD'),
        enabled: true,
        disabledReason: 'watch: inconcluso',
    });
    assert.equal(splitBrain.ok, false, 'enabled=true con disabledReason no vacío debe rechazarse');

    // 3. Preservación de OPERATOR_CONTROLS en escritores automáticos (mcl_sync / prospective_promote)
    const baseCfg = buildCanonicalWatchAssetConfig('AUDCAD');
    const mutatedControl = validateGovernedAssetConfig(
        'AUDCAD',
        { ...baseCfg, autoTrading: false },
        { current: baseCfg, preserveOperatorControls: true },
    );
    assert.equal(mutatedControl.ok, false, 'escritores automáticos no pueden alterar autoTrading');

    // 4. Paridad v2: una promoción prospectiva registrada en auto_state v2 es supervisada y revertida
    //    automáticamente por applyWeeklyRollout si el followup detecta deterioro!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p3-v2-'));
    try {
        const beforeAsset = { ...buildCanonicalWatchAssetConfig('EURUSD'), enabled: true, disabledReason: '' };
        const appliedAsset = { ...beforeAsset, minPointsForBuy: 8, fixedRR: 2.5 };
        const beforeFp = assetFingerprint(beforeAsset);
        const appliedFp = assetFingerprint(appliedAsset);
        const reportTs = 1_760_000_000_000;
        const confirmedAtMs = reportTs + 5_000;
        const trackingId = `EURUSD_${reportTs}`;
        const prevPath = path.join(tmpDir, `prev_EURUSD_2026-11-28_${reportTs}.json`);
        const trackDir = path.join(tmpDir, 'rollouts');
        const trackPath = path.join(trackDir, `${trackingId}.json`);
        fs.mkdirSync(trackDir, { recursive: true });
        fs.writeFileSync(prevPath, JSON.stringify(beforeAsset, null, 2));

        const track = {
            ticker: 'EURUSD',
            report_timestamp: reportTs,
            beforeAsset,
            appliedAsset,
            live_forecast_ledger: null,
            before_fingerprint: beforeFp,
            applied_asset_fingerprint: appliedFp,
            evaluatedBeforeConfig: mapAssetConfig('EURUSD', beforeAsset),
            evaluatedAppliedConfig: mapAssetConfig('EURUSD', appliedAsset),
            evaluation_end_ms: reportTs,
            cache_files: [],
            broker_calendar: null,
            model_files: [],
            source_compatibility: [],
            original_evaluation_source_files: [],
            source_files: [],
        };
        fs.writeFileSync(trackPath, JSON.stringify(track, null, 2));

        const entryV2 = {
            policy_version: 2,
            at: reportTs + 1_000,
            confirmed_at_ms: confirmedAtMs,
            confirmation_pending: false,
            report_timestamp: reportTs,
            prodOosRef: 0.15,
            metric: 'expectancy_r_per_trade',
            applied_asset_fingerprint: appliedFp,
            prev_path: prevPath,
            track_path: trackPath,
            followup: { status: 'PENDING', reason: 'promoción prospectiva certificada' },
            source: 'prospective_promote',
        };

        const db = createInMemoryFirestore({
            asset_configs: { EURUSD: appliedAsset },
            optimization_config: {
                auto_state: {
                    applied: { EURUSD: entryV2 },
                    reviews: { [trackingId]: { ...entryV2, ticker: 'EURUSD' } },
                    latest: { EURUSD: { status: 'APPLIED', report_timestamp: reportTs, asset_fingerprint: appliedFp } },
                },
            },
            optimization_rollouts: {
                [trackingId]: {
                    ...track,
                    application: { status: 'APPLIED', tracking_id: trackingId, confirmed_at_ms: confirmedAtMs, asset_fingerprint: appliedFp },
                    followup: entryV2.followup,
                },
            },
        });

        const rolloutRes = await applyWeeklyRollout({
            db,
            reportsDir: tmpDir,
            followupOnly: true,
            now: () => confirmedAtMs + 7 * 86_400_000,
            followup: async () => ({
                decision: 'ROLLBACK',
                reason: 'deterioro forward > 0.10 R/tr tras promoción prospectiva',
                beforeCount: 12,
                appliedCount: 12,
                beforeRPerTrade: 0.18,
                appliedRPerTrade: -0.05,
                deteriorationRPerTrade: 0.23,
            }),
        });

        assert.equal(rolloutRes.outcomes.length, 1);
        assert.equal(rolloutRes.outcomes[0].followup.status, 'ROLLBACK');
        const restored = (await db.doc('asset_configs/EURUSD').get()).data();
        assert.equal(assetFingerprint(restored), beforeFp, 'weekly_rollout debe restaurar exactamente beforeAsset de prospective_promote');
        const afterState = (await db.doc('optimization_config/auto_state').get()).data();
        assert.equal(afterState.applied?.EURUSD, undefined, 'debe limpiar applied[EURUSD] tras rollback');
        assert.equal(afterState.latest?.EURUSD?.status, 'ROLLED_BACK');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log('PASS [G02]');
}

async function testG03SmcPresetM5AndHotReload() {
    console.log('=== [G03] Mapeo M5 en smc_config + hot-reload sin reinicio ni pérdida de zonas SMC ===');
    process.env.TELEGRAM_BOT_TOKEN ||= 'offline-unit-test-token';
    process.env.TELEGRAM_ALLOWED_USER_IDS ||= '1';
    const { smcManager } = await import('../../src/engine/smc/SMCManager.js');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p3-smc-'));
    const presetFile = path.join(tmpDir, 'optimized_preset_TESTFX.json');
    const lockFile = path.join(tmpDir, 'preset.lock');

    try {
        // 1. Verificar que el bloque M5 ahora sí se carga para 'M5', '5' y '5M'
        fs.writeFileSync(presetFile, JSON.stringify({
            M5: { pivot_len: 11, wick_pct: 0.42, div_len: 4, z_window: 35 },
            M15: { pivot_len: 8, wick_pct: 0.25, div_len: 3, z_window: 20 },
        }, null, 2));

        for (const alias of ['M5', '5', '5M']) {
            const loaded = loadOptimizedPreset('TESTFX', alias, 'Forex - 3. Balanceado', { presetFile });
            assert.equal(loaded.pivot_len, 11, `alias ${alias} debe leer M5.pivot_len=11`);
            assert.equal(loaded.min_sweep_wick_pct, 0.42, `alias ${alias} debe leer M5.wick_pct=0.42`);
            assert.equal(loaded.div_pivot_len, 4, `alias ${alias} debe leer M5.div_len=4`);
            assert.equal(loaded.z_score_window, 35, `alias ${alias} debe leer M5.z_window=35`);
        }

        // 2. Configurar SMCManager con motor vivo TESTFX:M5 y alimentar velas reales para poblar estado/ATR
        smcManager.configurePresetOptions('TESTFX', { presetFile });
        const engineM5 = smcManager.getEngine('TESTFX', 'M5');
        const engineM15 = smcManager.getEngine('TESTFX', 'M15');
        assert.equal(engineM5.getEffectivePreset().pivot_len, 11);

        const baseTs = 1_760_000_000_000;
        let price = 1.1000;
        for (let i = 0; i < 40; i++) {
            const dir = i % 5 < 3 ? 1 : -1;
            const open = price;
            const close = Number((open + dir * 0.0008).toFixed(5));
            const high = Number((Math.max(open, close) + 0.0004).toFixed(5));
            const low = Number((Math.min(open, close) - 0.0004).toFixed(5));
            price = close;
            engineM5.nextCandle({ timestamp: baseTs + i * 300_000, open, high, low, close, volume: 120 + i });
            engineM15.nextCandle({ timestamp: baseTs + i * 900_000, open, high, low, close, volume: 300 + i });
        }

        // Inyectar un OB activo sintético en el estado vivo para demostrar que el hot-reload NO destruye zonas
        engineM5.orderBlocks.activeOBs.push({
            id: 'ob-live-1',
            direction: 'Bullish',
            top: 1.1010,
            bottom: 1.1002,
            mitigated: false,
            timestamp: baseTs + 30 * 300_000,
            category: 'Oro',
            score: 7,
            touches: 0,
        } as any);
        const atrBefore = engineM5.getState().atr;
        const lastTsBefore = engineM5.lastProcessedTs;
        assert.ok((atrBefore ?? 0) > 0, 'ATR vivo debe estar caliente antes del hot-reload');

        // 3. Sin cambios en disco: reloadTickerPresets no reconstruye nada
        const unchanged = smcManager.reloadTickerPresets('TESTFX', false, Date.now() + 60_000);
        assert.equal(unchanged.reloaded, false);
        assert.equal(unchanged.skippedReason, 'unchanged');

        // 4. Escritura atómica real (igual que jarvis-detection-tune.service) cambiando umbrales booleanos/numéricos
        //    sin cambiar pivot_len -> 0 sub-calculadoras reconstruidas, zonas y ATR intactos!
        const shaBefore = fileSha(presetFile);
        const atomic1 = applyPresetAtomic({
            presetPath: presetFile,
            lockPath: lockFile,
            expectedSha: shaBefore,
            build: (cur) => ({
                ...cur,
                Detection: {
                    pivot_len: 11, // igual en M5, distinto en M15 (8 -> 11)
                    min_sweep_wick_pct: 0.55,
                    require_fvg_after_ob: true,
                    fvg_min_atr: 0.35,
                },
            }),
        });
        assert.equal(atomic1.ok, true);

        const hot1 = smcManager.reloadTickerPresets('TESTFX', false, Date.now() + 120_000);
        assert.equal(hot1.reloaded, true, 'debe detectar nuevo SHA256 y recargar en caliente');
        assert.ok(hot1.updatedPeriods.includes('M5'), 'M5 actualizó gates sin reconstruir pivots');
        assert.ok(hot1.updatedPeriods.some((p) => p.startsWith('M15(pivots(')), 'M15 reconstruyó solo pivots al cambiar 8->11');

        assert.equal(engineM5.getEffectivePreset().require_fvg_after_ob, true);
        assert.equal(engineM5.getEffectivePreset().fvg_min_atr, 0.35);
        assert.equal(engineM5.getEffectivePreset().fvg_min_atr_factor, 0.35);
        assert.equal(engineM5.getState().activeOBs.length, 1, 'las zonas OBs vivas se preservan tras hot-reload');
        assert.equal(engineM5.getState().activeOBs[0].id, 'ob-live-1');
        assert.equal(engineM5.getState().atr, atrBefore, 'el ATR caliente se preserva intacto');
        assert.equal(engineM5.lastProcessedTs, lastTsBefore, 'lastProcessedTs se preserva (sin reprocesar velas)');

        // 5. Tolerancia ante archivo corrupto/truncado: NO tumba el motor ni pisa el preset en RAM
        fs.writeFileSync(presetFile, '{ invalid json truncated...');
        const fpCorrupt = readOptimizedPresetFingerprint('TESTFX', { presetFile });
        assert.equal(fpCorrupt.sha256, 'INVALID_JSON');
        const hotCorrupt = smcManager.reloadTickerPresets('TESTFX', true, Date.now() + 180_000);
        assert.equal(hotCorrupt.reloaded, false);
        assert.equal(hotCorrupt.skippedReason, 'invalid_json');
        assert.equal(engineM5.getEffectivePreset().fvg_min_atr, 0.35, 'preset en RAM permanece intacto ante JSON corrupto');

        // 6. Prueba directa de SMCEngine.reloadPresetHot idempotente
        const directEngine = new SMCEngine('Forex - 3. Balanceado', 'M15');
        const sameReload = directEngine.reloadPresetHot('Forex - 3. Balanceado');
        assert.equal(sameReload.changed, false);
    } finally {
        smcManager.configurePresetOptions('TESTFX', undefined);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    console.log('PASS [G03]');
}

async function main() {
    await testG01OrphanSyncAndUsdcadInvariants();
    await testG02MultiWriterContractsAndV2ProspectiveRollout();
    await testG03SmcPresetM5AndHotReload();
    console.log('\n✅ SUITE PUNTO 3 COMPLETA: 3/3 BLOQUES PASS');
}

main().catch((err) => {
    console.error('❌ FALLO EN SUITE PUNTO 3:', err);
    process.exit(1);
});
