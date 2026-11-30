#!/usr/bin/env tsx
/**
 * Punto 4 — Homogeneización controlada de historia de velas y eventos SMC (ene-2026 → presente).
 *
 * Objetivo:
 *   Llevar los 34 activos que `asset_scout` inicializó desde mayo/junio-2026 a la misma
 *   profundidad histórica (`2026-01-01T00:00:00Z`) que los 11 activos originales en las
 *   5 temporalidades (`D1`, `H4`, `H1`, `M15`, `M5`), y re-exportar atómicamente sus CSVs
 *   de eventos SMC (`pine-logs-SMC Master_<TF>.csv`) bajo `withTickerHistoryLock`.
 *
 * Garantías de seguridad:
 *   - Dry-run por defecto (`npx tsx scripts/ops/backfill_history_uniform.ts`).
 *   - Con `--apply`, verifica `canMutateActiveRoster()` para jamás interferir con un ciclo semanal activo.
 *   - Abre UNA sola sesión read-only contra cTrader (`withReadOnlyCTraderClient`) con throttle suave
 *     (default 220 ms entre chunks) para no competir con las órdenes/cotizaciones vivas de `JARVIS`.
 *   - Nunca encoge ni trunca archivos existentes (`afterRows >= beforeRows`, escritura atómica + fsync).
 *   - Re-exporta `export_smc_csv.ts` con `nice -n 15` únicamente en los activos cuya historia se amplió
 *     (o con `--reexport-all`), validando post-export las 5 temporalidades y registrando auditoría JSON.
 */
import { TrendbarPeriod } from 'ctrader-ts';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canMutateActiveRoster } from '../asset_scout.js';
import {
    computeFetchWindows,
    fetchHistoricalData,
    HEAD_HOLIDAY_TOLERANCE_MS,
    readHistoryBounds,
} from '../fetch_history.js';
import { atomicWriteFileSync } from '../history_lock.js';

const REPO = '/opt/JARVIS';
const TFS = [
    { p: TrendbarPeriod.D1, str: 'D1' },
    { p: TrendbarPeriod.H4, str: 'H4' },
    { p: TrendbarPeriod.H1, str: 'H1' },
    { p: TrendbarPeriod.M15, str: 'M15' },
    { p: TrendbarPeriod.M5, str: 'M5' },
] as const;

export interface TickerAuditEntry {
    ticker: string;
    needsBackfill: boolean;
    missingTfs: string[];
    before: Record<string, { rows: number; firstDate: string | null; lastDate: string | null }>;
    after?: Record<string, { rows: number; addedRows: number; firstDate: string | null; lastDate: string | null }>;
    exportedOk?: boolean;
    error?: string;
}

function fmtDate(ms: number): string | null {
    return ms > 0 ? new Date(ms).toISOString().slice(0, 10) : null;
}

export function auditTickerHistory(
    ticker: string,
    logsRoot: string,
    targetFromMs: number,
    nowMs = Date.now(),
): TickerAuditEntry {
    const before: TickerAuditEntry['before'] = {};
    const missingTfs: string[] = [];
    for (const tf of TFS) {
        const csvPath = path.join(logsRoot, ticker.toLowerCase(), 'history', `history_${tf.str}.csv`);
        const b = readHistoryBounds(csvPath);
        before[tf.str] = { rows: b.rows, firstDate: fmtDate(b.firstMs), lastDate: fmtDate(b.lastMs) };
        const wins = computeFetchWindows(b, targetFromMs, nowMs, {
            backfillOnly: true,
            toleranceMs: HEAD_HOLIDAY_TOLERANCE_MS,
        });
        if (wins.length > 0) missingTfs.push(tf.str);
    }
    return {
        ticker,
        needsBackfill: missingTfs.length > 0,
        missingTfs,
        before,
    };
}

function verifyExportedFiles(ticker: string, logsRoot: string): { ok: boolean; details: Record<string, number>; reason?: string } {
    const expDir = path.join(logsRoot, ticker.toLowerCase(), 'history_exported');
    const details: Record<string, number> = {};
    for (const tf of TFS) {
        const f = path.join(expDir, `pine-logs-SMC Master_${tf.str}.csv`);
        if (!fs.existsSync(f)) return { ok: false, details, reason: `falta ${path.basename(f)}` };
        const content = fs.readFileSync(f, 'utf8');
        const lineCount = content.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
        details[tf.str] = lineCount;
        if ((tf.str === 'M5' || tf.str === 'M15') && lineCount < 10) {
            return { ok: false, details, reason: `${path.basename(f)} vacío o truncado (${lineCount} líneas)` };
        }
    }
    return { ok: true, details };
}

async function resolveActiveTickers(repoRoot: string): Promise<string[]> {
    const adminModule = await import('firebase-admin');
    const admin: any = (adminModule as any).default ?? adminModule;
    const keyPath = fs.existsSync(path.join(repoRoot, 'firebase-key.json'))
        ? path.join(repoRoot, 'firebase-key.json')
        : path.join(repoRoot, 'service-account.json');
    const sa = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
    if (admin.apps.length === 0) admin.initializeApp({ credential: admin.credential.cert(sa) });
    const snap = await admin.firestore().collection('optimization_config').doc('active_tickers').get();
    const list: string[] = Array.isArray(snap.data()?.tickers) ? snap.data()!.tickers : [];
    return [...new Set(list.map((t) => String(t || '').trim().toUpperCase()).filter(Boolean))].sort();
}

async function main() {
    const APPLY = process.argv.includes('--apply');
    const ALLOW_DURING_CYCLE = process.argv.includes('--allow-during-cycle');
    const SKIP_EXPORT = process.argv.includes('--skip-export');
    const REEXPORT_ALL = process.argv.includes('--reexport-all');
    const fromIdx = process.argv.indexOf('--from');
    const fromStr = fromIdx >= 0 && process.argv[fromIdx + 1] ? process.argv[fromIdx + 1] : '2026-01-01';
    const targetFromMs = Date.parse(`${fromStr}T00:00:00Z`);
    if (!Number.isFinite(targetFromMs) || targetFromMs <= 0) throw new Error(`--from inválido: ${fromStr}`);

    const tickersIdx = process.argv.indexOf('--tickers');
    const explicitTickers = tickersIdx >= 0 && process.argv[tickersIdx + 1]
        ? process.argv[tickersIdx + 1].split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
        : null;
    const throttleIdx = process.argv.indexOf('--throttle-ms');
    const throttleMs = throttleIdx >= 0 && process.argv[throttleIdx + 1] ? Number(process.argv[throttleIdx + 1]) : 220;

    const repoRoot = process.env.JARVIS_REPO_ROOT || REPO;
    const logsRoot = path.join(repoRoot, 'logs');
    const nowMs = Date.now();

    const tickers = explicitTickers && explicitTickers.length > 0
        ? explicitTickers
        : await resolveActiveTickers(repoRoot);

    const audits = tickers.map((t) => auditTickerHistory(t, logsRoot, targetFromMs, nowMs));
    const pending = audits.filter((a) => a.needsBackfill);
    const complete = audits.filter((a) => !a.needsBackfill);

    console.log(`=== AUDITORÍA DE HISTORIA UNIFORME (target=${fromStr}, activos=${audits.length}) ===`);
    console.log(`• Ya completos desde ~${fromStr} (${complete.length}): ${complete.map((c) => c.ticker).join(', ') || '(ninguno)'}`);
    console.log(`• Requieren backfill de cabecera (${pending.length}):`);
    for (const p of pending) {
        const m5 = p.before.M5;
        console.log(`   - ${p.ticker.padEnd(13)} M5=${m5.firstDate ?? 'MISSING'}..${m5.lastDate ?? 'MISSING'} (${String(m5.rows).padStart(6)} filas) | TFs pendientes: ${p.missingTfs.join(',')}`);
    }

    if (!APPLY) {
        console.log(`\n[DRY-RUN] Se rellenarían ${pending.length} activo(s) hasta ${fromStr} y se re-exportarían sus CSVs SMC.`);
        process.exit(0);
    }

    const gate = canMutateActiveRoster();
    if (!gate.ok && !ALLOW_DURING_CYCLE) {
        console.error(`❌ Bloqueado por seguridad operativa: ${gate.reason}. No ejecutar backfill masivo durante un ciclo semanal activo.`);
        process.exit(2);
    }

    const expandedTickers = new Set<string>();
    const failures: string[] = [];

    if (pending.length > 0) {
        const { withReadOnlyCTraderClient } = await import('../../src/services/ctrader_readonly_client.js');
        console.log(`\n🔌 Conectando cliente cTrader read-only único para ${pending.length} activo(s) (throttle=${throttleMs}ms)...`);
        await withReadOnlyCTraderClient(async (client) => {
            let idx = 0;
            for (const entry of pending) {
                idx++;
                console.log(`\n[${idx}/${pending.length}] 📥 Backfill ${entry.ticker} → ${fromStr}...`);
                entry.after = {};
                let addedAny = false;
                try {
                    for (const tf of TFS) {
                        const csvPath = path.join(logsRoot, entry.ticker.toLowerCase(), 'history', `history_${tf.str}.csv`);
                        const bounds = readHistoryBounds(csvPath);
                        const wins = computeFetchWindows(bounds, targetFromMs, nowMs, {
                            backfillOnly: true,
                            toleranceMs: HEAD_HOLIDAY_TOLERANCE_MS,
                        });
                        if (wins.length === 0) {
                            entry.after[tf.str] = {
                                rows: bounds.rows,
                                addedRows: 0,
                                firstDate: fmtDate(bounds.firstMs),
                                lastDate: fmtDate(bounds.lastMs),
                            };
                            continue;
                        }
                        let lastRes = { beforeRows: bounds.rows, afterRows: bounds.rows, addedRows: 0, firstMs: bounds.firstMs, lastMs: bounds.lastMs };
                        for (const w of wins) {
                            lastRes = await fetchHistoricalData(client, entry.ticker, tf.p, tf.str, w.fromMs, w.toMs, logsRoot, {
                                throttleMs,
                                quiet: true,
                            });
                        }
                        entry.after[tf.str] = {
                            rows: lastRes.afterRows,
                            addedRows: lastRes.afterRows - bounds.rows,
                            firstDate: fmtDate(lastRes.firstMs),
                            lastDate: fmtDate(lastRes.lastMs),
                        };
                        if (lastRes.afterRows > bounds.rows) addedAny = true;
                        console.log(`   • ${tf.str.padEnd(3)}: ${bounds.rows} → ${lastRes.afterRows} (+${lastRes.afterRows - bounds.rows}) | inicio=${fmtDate(lastRes.firstMs)}`);
                    }
                    if (addedAny) expandedTickers.add(entry.ticker);
                } catch (err: any) {
                    const msg = String(err?.message || err);
                    entry.error = msg;
                    failures.push(`${entry.ticker} (fetch): ${msg}`);
                    console.error(`   ❌ Error en ${entry.ticker}: ${msg}`);
                }
            }
        });
    }

    const toExport = REEXPORT_ALL
        ? tickers
        : [...expandedTickers];

    if (!SKIP_EXPORT && toExport.length > 0) {
        console.log(`\n⚙️ Re-exportando eventos SMC con lock atómico para ${toExport.length} activo(s)...`);
        const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
        const exportScript = path.join(repoRoot, 'scripts', 'export_smc_csv.ts');
        let eIdx = 0;
        for (const ticker of toExport) {
            eIdx++;
            const entry = audits.find((a) => a.ticker === ticker);
            const t0 = Date.now();
            try {
                execFileSync('nice', ['-n', '15', tsxBin, exportScript, ticker, '--quiet'], {
                    cwd: repoRoot,
                    stdio: 'inherit',
                    timeout: 900_000,
                });
                const check = verifyExportedFiles(ticker, logsRoot);
                if (!check.ok) {
                    throw new Error(check.reason || 'verificación post-export falló');
                }
                if (entry) entry.exportedOk = true;
                const sec = ((Date.now() - t0) / 1000).toFixed(1);
                console.log(`   [${eIdx}/${toExport.length}] ✅ ${ticker} exportado en ${sec}s (M5=${check.details.M5} líneas, M15=${check.details.M15} líneas)`);
            } catch (err: any) {
                const msg = String(err?.message || err);
                if (entry) { entry.exportedOk = false; entry.error = msg; }
                failures.push(`${ticker} (export): ${msg}`);
                console.error(`   [${eIdx}/${toExport.length}] ❌ Falló export SMC de ${ticker}: ${msg}`);
            }
        }
    }

    const reportOut = {
        generatedAt: new Date().toISOString(),
        targetFrom: fromStr,
        totalTickers: audits.length,
        initiallyCompleteCount: complete.length,
        backfilledCount: expandedTickers.size,
        exportedCount: audits.filter((a) => a.exportedOk === true).length,
        failures,
        audits,
    };
    const reportPath = path.join(repoRoot, 'scripts', 'periodic_opt', 'reports', 'history_backfill_report.json');
    atomicWriteFileSync(reportPath, JSON.stringify(reportOut, null, 2) + '\n');
    console.log(`\n📄 Reporte de auditoría guardado en ${reportPath}`);

    if (failures.length > 0) {
        console.error(`❌ Finalizó con ${failures.length} fallo(s): ${failures.join(' | ')}`);
        process.exit(1);
    }
    console.log(`✅ Backfill y re-exportación completados sin errores (${expandedTickers.size} activos ampliados).`);
    process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch((err) => {
        console.error('FATAL:', err);
        process.exit(1);
    });
}
