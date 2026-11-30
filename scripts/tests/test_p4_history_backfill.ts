#!/usr/bin/env tsx
/**
 * Suite de regresión — Punto 4 (Homogeneidad e integridad de backfill de historia):
 *   1. `computeFetchWindows` + `readHistoryBounds`:
 *      - Detecta hueco de cabecera (`2026-05-31` → ventana `head_backfill` `[2026-01-01, 2026-06-01]`).
 *      - Respeta tolerancia de feriados de Año Nuevo (`2026-01-02` → `0` ventanas en `--backfill-only`).
 *      - Detecta archivo ausente o vacío (`full`).
 *   2. `mergeCandles` + `isValidCandleRow`:
 *      - Filtra velas corruptas (NaN, precios <= 0, high < low, timestamps inválidos).
 *      - Deduplica solapamiento de frontera y ordena estrictamente creciente.
 *   3. `fetchHistoricalData` + `auditTickerHistory` en directorio temporal aislado:
 *      - Descarga chunks de `M5` (14d) sin huecos, fusiona con historia existente de mayo sin perder
 *        una sola barra previa, escribe atómicamente bajo `withTickerHistoryLock` sin dejar `.tmp`
 *        y pasa `auditTickerHistory` (`needsBackfill: false`).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TrendbarPeriod } from 'ctrader-ts';
import {
    chunkDurationMsForTf,
    computeFetchWindows,
    fetchHistoricalData,
    isValidCandleRow,
    mergeCandles,
    parseFetchArgs,
    readHistoryBounds,
} from '../fetch_history.js';
import { auditTickerHistory } from '../ops/backfill_history_uniform.js';

const JAN_1_2026 = Date.parse('2026-01-01T00:00:00Z');
const JAN_2_2026 = Date.parse('2026-01-02T00:05:00Z');
const MAY_31_2026 = Date.parse('2026-05-31T21:00:00Z');
const NOV_27_2026 = Date.parse('2026-11-27T21:55:00Z');
const NOW_MS = Date.parse('2026-11-30T03:00:00Z');

async function testWindowDetectionAndArgs() {
    console.log('=== [P4.1] Detección de hueco de cabecera (may-2026 → ene-2026) y tolerancia de Año Nuevo ===');

    // Activo truncado por asset_scout en mayo-2026 → requiere head_backfill
    const mayBounds = { exists: true, rows: 36629, firstMs: MAY_31_2026, lastMs: NOV_27_2026 };
    const backfillWins = computeFetchWindows(mayBounds, JAN_1_2026, NOW_MS, { backfillOnly: true });
    assert.equal(backfillWins.length, 1);
    assert.equal(backfillWins[0].kind, 'head_backfill');
    assert.equal(backfillWins[0].fromMs, JAN_1_2026);
    assert.equal(backfillWins[0].toMs, MAY_31_2026 + 86_400_000);

    // En modo normal (semanal), un activo truncado recibe TANTO head_backfill COMO tail_refresh
    const fullWeeklyWins = computeFetchWindows(mayBounds, JAN_1_2026, NOW_MS, { backfillOnly: false });
    assert.deepEqual(fullWeeklyWins.map((w) => w.kind), ['head_backfill', 'tail_refresh']);

    // Activo ya completo desde el viernes 2-ene-2026 → 0 ventanas en backfillOnly
    const janBounds = { exists: true, rows: 66522, firstMs: JAN_2_2026, lastMs: NOV_27_2026 };
    assert.equal(computeFetchWindows(janBounds, JAN_1_2026, NOW_MS, { backfillOnly: true }).length, 0);

    // Archivo ausente → ventana full
    const missingBounds = { exists: false, rows: 0, firstMs: 0, lastMs: 0 };
    const fullWins = computeFetchWindows(missingBounds, JAN_1_2026, NOW_MS, { backfillOnly: true });
    assert.equal(fullWins.length, 1);
    assert.equal(fullWins[0].kind, 'full');

    // Chunks adaptativos bajo el límite de 5000 barras de cTrader
    assert.equal(chunkDurationMsForTf('M5'), 14 * 86_400_000);
    assert.equal(chunkDurationMsForTf('M15'), 30 * 86_400_000);
    assert.equal(chunkDurationMsForTf('H1'), 90 * 86_400_000);
    assert.equal(chunkDurationMsForTf('D1'), 180 * 86_400_000);

    const parsed = parseFetchArgs(['--tickers', 'fra40,xagusd', '--from', '2026-01-01', '--backfill-only', '--throttle-ms=120']);
    assert.deepEqual(parsed.tickers, ['FRA40', 'XAGUSD']);
    assert.equal(parsed.backfillOnly, true);
    assert.equal(parsed.targetFromMs, JAN_1_2026);
    assert.equal(parsed.throttleMs, 120);
    console.log('PASS [P4.1]');
}

async function testCandleValidationAndAtomicBackfillMerge() {
    console.log('=== [P4.2] Validación OHLCV, preservación sin encogimiento y escritura atómica con lock ===');

    assert.equal(isValidCandleRow({ timestamp: 1000, open: 1.1, high: 1.2, low: 1.0, close: 1.15, volume: 10 }), true);
    assert.equal(isValidCandleRow({ timestamp: 1000, open: 1.1, high: 0.9, low: 1.0, close: 1.05, volume: 10 }), false, 'high < low debe rechazarse');
    assert.equal(isValidCandleRow({ timestamp: 0, open: 1.1, high: 1.2, low: 1.0, close: 1.15, volume: 10 }), false);
    assert.equal(isValidCandleRow({ timestamp: 1000, open: -1, high: 1.2, low: 1.0, close: 1.15, volume: 10 }), false);

    const merged = mergeCandles(
        [
            { timestamp: 2000, open: 1.1, high: 1.2, low: 1.0, close: 1.12, volume: 5 },
            { timestamp: 3000, open: 1.12, high: 1.25, low: 1.1, close: 1.2, volume: 8 },
        ],
        [
            { timestamp: 1000, open: 1.05, high: 1.11, low: 1.01, close: 1.1, volume: 4 },
            { timestamp: 2000, open: 1.1, high: 1.21, low: 1.0, close: 1.13, volume: 6 }, // actualización en solapamiento
            { timestamp: 2500, open: 1.1, high: 0.5, low: 1.0, close: 1.1, volume: 1 },   // corrupta → ignorada
        ],
    );
    assert.deepEqual(merged.map((c) => c.timestamp), [1000, 2000, 3000]);
    assert.equal(merged[1].close, 1.13);

    // Prueba integral aislada con cliente cTrader simulado y lock real en directorio temporal
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p4-backfill-'));
    const prevLockDir = process.env.JARVIS_HISTORY_LOCK_DIR;
    process.env.JARVIS_HISTORY_LOCK_DIR = path.join(tmpRoot, 'locks');
    try {
        const logsDir = path.join(tmpRoot, 'logs');
        const histDir = path.join(logsDir, 'fra40', 'history');
        fs.mkdirSync(histDir, { recursive: true });

        // Sembrar las 5 TFs comenzando en mayo-2026 (como dejó asset_scout)
        for (const tf of ['D1', 'H4', 'H1', 'M15', 'M5']) {
            const seedLines = [
                'timestamp,open,high,low,close,volume',
                `${MAY_31_2026},7500,7520,7490,7510,100`,
                `${MAY_31_2026 + 300_000},7510,7530,7505,7525,120`,
            ];
            fs.writeFileSync(path.join(histDir, `history_${tf}.csv`), seedLines.join('\n') + '\n');
        }

        const beforeAudit = auditTickerHistory('FRA40', logsDir, JAN_1_2026, NOW_MS);
        assert.equal(beforeAudit.needsBackfill, true);
        assert.equal(beforeAudit.missingTfs.length, 5);

        const fakeClient = {
            async getSymbolInfo(sym: string) {
                assert.equal(sym, 'FRANCE 40');
                return { symbolId: 777 };
            },
            raw: {
                market: {
                    async getTrendbars(req: { symbolId: number; period: TrendbarPeriod; fromTimestamp: number; toTimestamp: number }) {
                        // Devolver 2 barras válidas por chunk dentro de [fromTimestamp, toTimestamp)
                        const t1 = req.fromTimestamp + 60_000;
                        const t2 = Math.min(req.fromTimestamp + 360_000, req.toTimestamp - 60_000);
                        const mk = (ms: number) => ({
                            utcTimestampInMinutes: Math.floor(ms / 60_000),
                            low: 7400 * 100000,
                            deltaOpen: 10 * 100000,
                            deltaHigh: 30 * 100000,
                            deltaClose: 20 * 100000,
                            volume: 55,
                        });
                        return { trendbars: t2 > t1 ? [mk(t1), mk(t2)] : [mk(t1)] };
                    },
                },
            },
        };

        for (const [tfStr, period] of [
            ['D1', TrendbarPeriod.D1],
            ['H4', TrendbarPeriod.H4],
            ['H1', TrendbarPeriod.H1],
            ['M15', TrendbarPeriod.M15],
            ['M5', TrendbarPeriod.M5],
        ] as const) {
            const p = path.join(histDir, `history_${tfStr}.csv`);
            const b = readHistoryBounds(p);
            const wins = computeFetchWindows(b, JAN_1_2026, NOW_MS, { backfillOnly: true });
            assert.equal(wins.length, 1);
            const res = await fetchHistoricalData(fakeClient, 'FRA40', period, tfStr, wins[0].fromMs, wins[0].toMs, logsDir, {
                throttleMs: 50,
                quiet: true,
            });
            assert.ok(res.afterRows > res.beforeRows, `${tfStr} debe ampliar filas sin perder las existentes`);
            assert.equal(res.lastMs, MAY_31_2026 + 300_000, 'última vela previa intacta');
        }

        // Sin archivos .tmp residuales
        const leftoverTmp = fs.readdirSync(histDir).filter((f) => f.endsWith('.tmp'));
        assert.deepEqual(leftoverTmp, []);

        const afterAudit = auditTickerHistory('FRA40', logsDir, JAN_1_2026, NOW_MS);
        assert.equal(afterAudit.needsBackfill, false, 'tras backfill, las 5 TFs comienzan el 2026-01-01');
        assert.deepEqual(afterAudit.missingTfs, []);
    } finally {
        if (prevLockDir === undefined) delete process.env.JARVIS_HISTORY_LOCK_DIR;
        else process.env.JARVIS_HISTORY_LOCK_DIR = prevLockDir;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    console.log('PASS [P4.2]');
}

async function main() {
    await testWindowDetectionAndArgs();
    await testCandleValidationAndAtomicBackfillMerge();
    console.log('\n✅ SUITE PUNTO 4 COMPLETA: 2/2 BLOQUES PASS');
}

main().catch((err) => {
    console.error('❌ FALLO EN SUITE PUNTO 4:', err);
    process.exit(1);
});
