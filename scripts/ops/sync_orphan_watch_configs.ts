#!/usr/bin/env tsx
/**
 * Reconciliación gobernada de activos huérfanos en `optimization_config/active_tickers`.
 *
 * Detecta todo activo presente en `active_tickers` que carezca de documento `asset_configs/{TICKER}`
 * (o tenga un documento esqueleto sin `sessions`) y genera su configuración canónica en modo WATCH:
 *   - `enabled: false` (JAMÁS activa operación en vivo)
 *   - `disabledReason: "watch: ..."` (permite recibir mejoras verificadas del ciclo semanal sin operar)
 *   - Validado contra `AssetSessionConfigSchema` + invariante dura de `USDCAD` (`enabled: false`).
 *
 * Seguridad operativa:
 *   - Por defecto corre en DRY-RUN (solo audita y muestra el plan).
 *   - Con `--apply`, verifica primero `canMutateActiveRoster()` para NO mutar Firestore a mitad de un
 *     ciclo semanal activo (a menos que el operador pase `--allow-during-recovery` explícitamente),
 *     guarda backup completo de `asset_configs` en `scripts/periodic_opt/reports/` y verifica readback.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canMutateActiveRoster } from '../asset_scout.js';
import {
    buildCanonicalWatchAssetConfig,
    ensureWatchAssetConfigDoc,
    isSkeletonAssetConfig,
    isWatchOnlyTicker,
    validateGovernedAssetConfig,
} from '../../src/engine/AssetConfigGovernance.js';

const REPO = '/opt/JARVIS';

export interface OrphanSyncPlan {
    activeTickers: string[];
    existingConfigTickers: string[];
    missingTickers: string[];
    skeletonWatchTickers: string[];
    liveFallbackSkeletonTickers: string[];
    retiredOutsideActive: string[];
    invalidExisting: Array<{ ticker: string; reason: string }>;
    usdcadStatus: { exists: boolean; enabled: boolean; disabledReason: string; ok: boolean };
}

export function computeOrphanSyncPlan(
    activeTickersRaw: readonly string[],
    assetConfigsById: ReadonlyMap<string, Record<string, any>>,
): OrphanSyncPlan {
    const activeTickers = [...new Set(activeTickersRaw.map((t) => String(t || '').trim().toUpperCase()).filter(Boolean))];
    const activeSet = new Set(activeTickers);
    const existingConfigTickers = [...assetConfigsById.keys()].filter((id) => id !== 'GLOBAL').sort();

    const missingTickers: string[] = [];
    const skeletonWatchTickers: string[] = [];
    const liveFallbackSkeletonTickers: string[] = [];
    const invalidExisting: Array<{ ticker: string; reason: string }> = [];

    for (const ticker of activeTickers) {
        const doc = assetConfigsById.get(ticker);
        if (!doc) {
            missingTickers.push(ticker);
            continue;
        }
        if (isSkeletonAssetConfig(doc)) {
            if (doc.enabled === true && !isWatchOnlyTicker(ticker)) {
                liveFallbackSkeletonTickers.push(ticker);
            } else {
                skeletonWatchTickers.push(ticker);
            }
        }
        const check = validateGovernedAssetConfig(ticker, doc);
        if (!check.ok) {
            invalidExisting.push({ ticker, reason: check.reason });
        }
    }

    for (const ticker of existingConfigTickers) {
        if (activeSet.has(ticker)) continue;
        const doc = assetConfigsById.get(ticker)!;
        const check = validateGovernedAssetConfig(ticker, doc);
        if (!check.ok) {
            invalidExisting.push({ ticker, reason: check.reason });
        }
    }

    const retiredOutsideActive = existingConfigTickers.filter((t) => !activeSet.has(t));
    const usdcad = assetConfigsById.get('USDCAD');
    const usdcadReason = typeof usdcad?.disabledReason === 'string' ? usdcad.disabledReason.trim() : '';
    const usdcadOk = !!usdcad && usdcad.enabled === false && /^watch:/i.test(usdcadReason);

    return {
        activeTickers,
        existingConfigTickers,
        missingTickers,
        skeletonWatchTickers,
        liveFallbackSkeletonTickers,
        retiredOutsideActive,
        invalidExisting,
        usdcadStatus: {
            exists: !!usdcad,
            enabled: usdcad?.enabled === true,
            disabledReason: usdcadReason,
            ok: usdcadOk,
        },
    };
}

async function main() {
    const APPLY = process.argv.includes('--apply');
    const ALLOW_DURING_CYCLE = process.argv.includes('--allow-during-recovery');
    const repoRoot = process.env.JARVIS_REPO_ROOT || REPO;

    const adminModule = await import('firebase-admin');
    const admin: any = (adminModule as any).default ?? adminModule;
    const keyPath = fs.existsSync(path.join(repoRoot, 'firebase-key.json'))
        ? path.join(repoRoot, 'firebase-key.json')
        : path.join(repoRoot, 'service-account.json');
    const sa = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
    if (admin.apps.length === 0) admin.initializeApp({ credential: admin.credential.cert(sa) });
    const db = admin.firestore();

    const [activeSnap, cfgsSnap] = await Promise.all([
        db.collection('optimization_config').doc('active_tickers').get(),
        db.collection('asset_configs').get(),
    ]);
    const activeTickers: string[] = Array.isArray(activeSnap.data()?.tickers) ? activeSnap.data()!.tickers : [];
    const cfgMap = new Map<string, Record<string, any>>();
    for (const d of cfgsSnap.docs) cfgMap.set(d.id, d.data() as Record<string, any>);

    const plan = computeOrphanSyncPlan(activeTickers, cfgMap);
    console.log(`=== AUDITORÍA DE GOBERNANZA: active_tickers (${plan.activeTickers.length}) vs asset_configs (${plan.existingConfigTickers.length}) ===`);
    console.log(`• Huérfanos en active_tickers sin asset_configs (${plan.missingTickers.length}): ${plan.missingTickers.join(', ') || '(ninguno)'}`);
    console.log(`• Esqueletos apagados/WATCH reparables (${plan.skeletonWatchTickers.length}): ${plan.skeletonWatchTickers.join(', ') || '(ninguno)'}`);
    console.log(`• Activos LIVE con fallback global preservados sin tocar (${plan.liveFallbackSkeletonTickers.length}): ${plan.liveFallbackSkeletonTickers.join(', ') || '(ninguno)'}`);
    console.log(`• Fuera de active_tickers pero en asset_configs (${plan.retiredOutsideActive.length}): ${plan.retiredOutsideActive.join(', ') || '(ninguno)'}`);
    console.log(`• Estado USDCAD: exists=${plan.usdcadStatus.exists} enabled=${plan.usdcadStatus.enabled} ok=${plan.usdcadStatus.ok} (${plan.usdcadStatus.disabledReason || 'sin motivo'})`);
    if (plan.invalidExisting.length > 0) {
        console.log(`⚠️ Documentos existentes con observaciones de gobernanza (${plan.invalidExisting.length}):`);
        for (const item of plan.invalidExisting) console.log(`   - ${item.ticker}: ${item.reason}`);
    }

    const targets = [...new Set([...plan.missingTickers, ...plan.skeletonWatchTickers])];
    if (targets.length === 0 && plan.usdcadStatus.ok) {
        console.log('\n✅ Universo 100% reconciliado. Nada que materializar.');
        process.exit(0);
    }

    if (!APPLY) {
        console.log(`\n[DRY-RUN] Se inicializarían/repararían ${targets.length} documento(s) WATCH (enabled=false):`);
        for (const t of targets) {
            const preview = buildCanonicalWatchAssetConfig(t, {
                source: 'sync_orphan_watch_configs',
                reason: 'watch: reconciliación de activo en active_tickers (en evaluación, sin operar)',
            });
            console.log(`   + asset_configs/${t}: enabled=${preview.enabled}, entryTrigger=${preview.entryTrigger}, disabledReason="${preview.disabledReason}"`);
        }
        console.log('\nEjecutá con --apply (cuando no haya ciclo semanal en curso) para materializar con backup y readback.');
        process.exit(0);
    }

    const cycleGate = canMutateActiveRoster();
    if (!cycleGate.ok && !ALLOW_DURING_CYCLE) {
        console.error(`❌ Bloqueado por seguridad operativa: ${cycleGate.reason}. Esperá al cierre del ciclo semanal antes de correr --apply.`);
        process.exit(2);
    }

    const backupDir = path.join(repoRoot, 'scripts', 'periodic_opt', 'reports');
    fs.mkdirSync(backupDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const backupFile = path.join(backupDir, `asset_configs_pre_orphan_sync_${nowIso.replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(backupFile, JSON.stringify(Object.fromEntries(cfgMap), null, 2), { mode: 0o600 });
    console.log(`🛡 Backup previo guardado en ${backupFile}`);

    let created = 0;
    let upgraded = 0;
    for (const ticker of targets) {
        const res = await ensureWatchAssetConfigDoc(db, ticker, {
            source: 'sync_orphan_watch_configs',
            reason: 'watch: reconciliación de activo en active_tickers (en evaluación, sin operar)',
            nowIso,
        });
        const readback = (await db.collection('asset_configs').doc(ticker).get()).data() as Record<string, any>;
        const verified = validateGovernedAssetConfig(ticker, readback);
        if (!verified.ok) throw new Error(`Readback inválido para ${ticker}: ${verified.reason}`);
        if (isWatchOnlyTicker(ticker) && readback.enabled !== false) {
            throw new Error(`Violación crítica en readback: ${ticker} quedó con enabled=${readback.enabled}`);
        }
        if (res.created) created++;
        if (res.upgradedSkeleton) upgraded++;
        console.log(`  ✅ ${ticker}: ${res.created ? 'CREADO (WATCH)' : res.upgradedSkeleton ? 'ESQUELETO REPARADO' : 'YA EXISTÍA'} · enabled=${readback.enabled}`);
    }

    console.log(`\n✅ Sincronización completada: ${created} creados, ${upgraded} esqueletos reparados.`);
    process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch((err) => {
        console.error('FATAL:', err);
        process.exit(1);
    });
}
