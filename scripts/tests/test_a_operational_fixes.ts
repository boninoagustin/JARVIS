#!/usr/bin/env tsx
/**
 * Suite de regresión — Hallazgos Operativos A (A.1 + A.2 + A.3):
 *   A.1. `selectDetectionRoster`: garantiza el 100% de los activos operando en vivo
 *        (`ITALY40`, `XAGUSD`, etc.), prioriza `TRADE` y `WATCH` por `score`, respeta
 *        la invariante de `USDCAD` (nunca `TRADE` obligatorio) y acota al presupuesto.
 *   A.2. `mapToCTraderSymbol`, `canonicalTickerForSymbol` y `preseedSymbolToTickerFromCatalog`:
 *        idempotencia sin falsos warnings al pasar nombres ya traducidos (`FRANCE 40`, `US 500`,
 *        `JAPAN 225`, `XTIUSD`, `NAT.GAS`), resolución inversa a ticker canónico (`FRA40`, `JP225`)
 *        y precarga inmediata de `symbolToTicker` desde el catálogo al conectar (cero errores
 *        `Broker positions unavailable: unmapped symbol` durante el boot con posiciones abiertas).
 *   A.3. `train_ml_weekly.py --proposal-batch`:
 *        - excluye `BTCUSD` retirado e incluye activos vivos (`ITALY40`, `XAGUSD`, `FRA40`, `JP225`, etc.);
 *        - rechaza combinarse con `--allow-promotion` (fail-closed, solo simulación/propuesta);
 *        - evalúa modelos legacy sin `train_end_ms` en directorio aislado sin tocar `models/`
 *          y devuelve `exit 0` cuando todos terminan en `PROPOSE`/`HOLD` (y `exit 1` ante `ERROR` real).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectDetectionRoster } from '../periodic_opt/get_detection_roster.js';

async function testA1DynamicDetectionRoster() {
    console.log('=== [A.1] Roster dinámico de detección SMC incluye 100% de activos LIVE (ITALY40, XAGUSD) ===');
    const assetConfigs = new Map<string, Record<string, any>>([
        ['GLOBAL', { enabled: true }],
        ['EURUSD', { enabled: true, disabledReason: '' }],
        ['FRA40', { enabled: true, disabledReason: '' }],
        ['GBPAUD', { enabled: true, disabledReason: '' }],
        ['GBPJPY', { enabled: true, disabledReason: '' }],
        ['ITALY40', { enabled: true, disabledReason: '' }],
        ['JP225', { enabled: true, disabledReason: '' }],
        ['NZDUSD', { enabled: true, disabledReason: '' }],
        ['XAGUSD', { enabled: true, disabledReason: '' }],
        // Split-brain o WATCH nunca cuentan como LIVE obligatorio
        ['USDCAD', { enabled: true, disabledReason: '' }],
        ['GBPUSD', { enabled: false, disabledReason: 'watch: edge fino' }],
        ['XAUUSD', { enabled: false, disabledReason: 'desactivado' }],
    ]);

    const rosterProposals = new Map<string, Record<string, any>>([
        ['_SUMMARY', { trade: ['EURUSD'] }],
        ['XPDUSD', { ticker: 'XPDUSD', verdict: 'TRADE', score: 2.4 }],
        ['USDCAD', { ticker: 'USDCAD', verdict: 'TRADE', score: 9.9 }], // jamás entra como TRADE
        ['EURCHF', { ticker: 'EURCHF', verdict: 'WATCH', score: 1.8 }],
        ['AUDCAD', { ticker: 'AUDCAD', verdict: 'WATCH', score: 1.2 }],
        ['BTCUSD', { ticker: 'BTCUSD', verdict: 'WATCH', score: 5.0 }], // fuera de active_tickers → excluido
    ]);

    const activeTickers = [
        'EURUSD', 'FRA40', 'GBPAUD', 'GBPJPY', 'ITALY40', 'JP225', 'NZDUSD', 'XAGUSD',
        'USDCAD', 'GBPUSD', 'XAUUSD', 'XPDUSD', 'EURCHF', 'AUDCAD',
    ];

    const selected = selectDetectionRoster({
        assetConfigs,
        rosterProposals,
        activeTickers,
        maxTickers: 11,
    });

    assert.equal(selected.length, 11);
    for (const liveTk of ['EURUSD', 'FRA40', 'GBPAUD', 'GBPJPY', 'ITALY40', 'JP225', 'NZDUSD', 'XAGUSD']) {
        assert.ok(selected.includes(liveTk), `activo LIVE ${liveTk} debe estar garantizado en el roster`);
    }
    assert.ok(!selected.includes('BTCUSD'), 'activo fuera de active_tickers no debe entrar');
    assert.equal(selected[8], 'XPDUSD', 'candidato TRADE de mayor score entra primero tras los LIVE');
    assert.equal(selected[9], 'EURCHF', 'mejor WATCH entra después de TRADE');
    assert.equal(selected[10], 'AUDCAD', 'segundo mejor WATCH completa hasta maxTickers=11');

    // Si hay más activos LIVE que maxTickers, jamás trunca un activo LIVE
    const tinyCap = selectDetectionRoster({ assetConfigs, rosterProposals, activeTickers, maxTickers: 3 });
    assert.equal(tinyCap.length, 8, 'jamás debe recortar activos operando en vivo aunque maxTickers < liveCount');
    console.log('PASS [A.1]');
}

async function testA2CTraderSymbolMappingAndCatalogPreseed() {
    console.log('=== [A.2] Idempotencia de mapToCTraderSymbol + precarga inmediata de symbolToTicker ===');
    process.env.TELEGRAM_BOT_TOKEN ||= 'offline-unit-test-token';
    process.env.TELEGRAM_ALLOWED_USER_IDS ||= '1';
    const ct = await import('../../src/services/ctrader.js');

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: any[]) => { warnings.push(args.join(' ')); };
    try {
        // Mapeo directo JARVIS -> cTrader
        assert.equal(ct.mapToCTraderSymbol('FRA40'), 'FRANCE 40');
        assert.equal(ct.mapToCTraderSymbol('US500'), 'US 500');
        assert.equal(ct.mapToCTraderSymbol('JP225'), 'JAPAN 225');
        assert.equal(ct.mapToCTraderSymbol('USOIL'), 'XTIUSD');
        assert.equal(ct.mapToCTraderSymbol('NATGAS'), 'NAT.GAS');

        // Idempotencia: pasar nombres YA mapeados NO emite ningún warning
        assert.equal(ct.mapToCTraderSymbol('FRANCE 40'), 'FRANCE 40');
        assert.equal(ct.mapToCTraderSymbol('US 500'), 'US 500');
        assert.equal(ct.mapToCTraderSymbol('JAPAN 225'), 'JAPAN 225');
        assert.equal(ct.mapToCTraderSymbol('US TECH 100'), 'US TECH 100');
        assert.equal(ct.mapToCTraderSymbol('XTIUSD'), 'XTIUSD');
        assert.equal(ct.mapToCTraderSymbol('NAT.GAS'), 'NAT.GAS');
        assert.equal(warnings.length, 0, `no debe loguear falsos warnings en símbolos conocidos, recibió: ${warnings.join(' | ')}`);

        // Resolución inversa a ticker canónico de JARVIS
        assert.equal(ct.canonicalTickerForSymbol('FRANCE 40'), 'FRA40');
        assert.equal(ct.canonicalTickerForSymbol('US 500'), 'US500');
        assert.equal(ct.canonicalTickerForSymbol('JAPAN 225'), 'JP225');
        assert.equal(ct.canonicalTickerForSymbol('XTIUSD'), 'USOIL');
        assert.equal(ct.canonicalTickerForSymbol('NAT.GAS'), 'NATGAS');
        assert.equal(ct.canonicalTickerForSymbol('DE40'), 'GER40');

        // Precarga desde catálogo mockeado al conectar (caso JP225 position 307250464 en el segundo 0)
        const fakeCatalog = new Map<number, any>([
            [101, { symbolId: 101, symbolName: 'EURUSD' }],
            [202, { symbolId: 202, symbolName: 'JAPAN 225' }],
            [303, { symbolId: 303, symbolName: 'FRANCE 40' }],
            [404, { symbolId: 404, symbolName: 'NAT.GAS' }],
        ]);
        const added = ct.preseedSymbolToTickerFromCatalog({ symbols: { idToSymbol: fakeCatalog } });
        assert.equal(added, 4, 'debe precargar los 4 símbolos del catálogo al instante');
    } finally {
        console.warn = origWarn;
    }
    console.log('PASS [A.2]');
}

async function testA3TrainMlWeeklyProposalBatch() {
    console.log('=== [A.3] train_ml_weekly.py --proposal-batch (aislado, sin BTCUSD, exit 0 en HOLD, fail-closed en promoción) ===');
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
    const scriptPath = path.join(repoRoot, 'scripts/periodic_opt/train_ml_weekly.py');
    const pyBin = fs.existsSync(path.join(repoRoot, 'scripts/hyperopt/.venv/bin/python'))
        ? path.join(repoRoot, 'scripts/hyperopt/.venv/bin/python')
        : (fs.existsSync('/opt/JARVIS/scripts/hyperopt/.venv/bin/python')
            ? '/opt/JARVIS/scripts/hyperopt/.venv/bin/python'
            : 'python3');

    // 1. Verificar que TICKERS_ALL ya no contiene BTCUSD e incluye ITALY40 y XAGUSD
    const checkList = spawnSync(pyBin, ['-c', `
import sys; sys.path.insert(0, 'scripts'); sys.path.insert(0, 'scripts/periodic_opt')
import train_ml_weekly as w
assert 'BTCUSD' not in w.TICKERS_ALL, 'BTCUSD debe estar excluido'
for tk in ('ITALY40', 'XAGUSD', 'FRA40', 'JP225', 'GBPAUD', 'GBPJPY'):
    assert tk in w.TICKERS_ALL, f'falta {tk}'
print('TICKERS_OK')
`], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(checkList.status, 0, checkList.stderr || checkList.stdout);
    assert.match(checkList.stdout, /TICKERS_OK/);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-a3-ml-'));
    try {
        const modelsDir = path.join(tmpRoot, 'models');
        const outDir = path.join(tmpRoot, 'proposals_out');
        fs.mkdirSync(modelsDir, { recursive: true });

        // 2. --proposal-batch + --allow-promotion DEBE fallar cerrado (exit 1)
        const forbidden = spawnSync(pyBin, [
            scriptPath, '--tickers', 'EURUSD', '--proposal-batch', '--allow-promotion',
            '--models-dir', modelsDir, '--output-dir', outDir,
        ], { cwd: repoRoot, encoding: 'utf8' });
        assert.equal(forbidden.status, 1, 'combinar --proposal-batch con --allow-promotion debe rechazarse');
        assert.match(forbidden.stderr, /proposal-batch.*allow-promotion/);

        // 3. Con un dataset chico válido (HOLD normal code=2) y un modelo legacy sin train_end_ms,
        //    --proposal-batch guarda latest_summary.json, NO toca models/, y sale con exit 0!
        const featOut = spawnSync(pyBin, ['-c', `import sys, json; sys.path.insert(0, 'scripts'); import train_ml_model as t; print(json.dumps(t.FEATURE_NAMES))`], { cwd: repoRoot, encoding: 'utf8' });
        const featureNames: string[] = JSON.parse(featOut.stdout.trim());
        const mlFeatures = Object.fromEntries(featureNames.map((n) => [n, 1.0]));

        const manifestFile = path.join(tmpRoot, 'manifest.json');
        fs.writeFileSync(manifestFile, JSON.stringify({
            version: 1, ticker: 'EURUSD', from_ms: 100, train_end_ms: 200,
            validation_end_ms: 300, test_end_ms: 300, test_independence: 'unverified',
        }));
        const smallTradesFile = path.join(tmpRoot, 'small_trades.json');
        fs.writeFileSync(smallTradesFile, JSON.stringify({
            provenance: 'declared_synthetic_fixture',
            train: [{ timestamp: 110, closedAt: 120, result: 'WIN', rMultiple: 1.0, mlFeatures }],
            validation: [],
        }));

        const holdRun = spawnSync(pyBin, [
            scriptPath, '--tickers', 'EURUSD', '--proposal-batch',
            '--models-dir', modelsDir, '--output-dir', outDir,
            '--evaluation-manifest', manifestFile, '--trades-file', smallTradesFile,
        ], { cwd: repoRoot, encoding: 'utf8' });
        assert.equal(holdRun.status, 0, `HOLD normal en --proposal-batch debe devolver exit 0: ${holdRun.stderr || holdRun.stdout}`);
        assert.equal(fs.existsSync(path.join(outDir, 'latest_summary.json')), true, 'debe escribir latest_summary.json');
        const latest = JSON.parse(fs.readFileSync(path.join(outDir, 'latest_summary.json'), 'utf8'));
        assert.equal(latest.summary[0].status, 'HOLD');
        assert.equal(latest.summary[0].promoted, false);
        assert.equal(latest.summary[0].legacy_range_bootstrap_simulation, true);
        assert.equal(fs.readdirSync(modelsDir).length, 0, 'jamás debe escribir en models/');

        // 4. Si ocurre un ERROR real (schema inválido -> trainer_exit=1), --proposal-batch SÍ propaga exit 1
        const badTradesFile = path.join(tmpRoot, 'bad_trades.json');
        fs.writeFileSync(badTradesFile, JSON.stringify({
            provenance: 'declared_synthetic_fixture',
            train: [{ timestamp: 110, closedAt: 120, result: 'WIN', rMultiple: 1.0, mlFeatures: {} }],
            validation: [],
        }));
        const errRun = spawnSync(pyBin, [
            scriptPath, '--tickers', 'EURUSD', '--proposal-batch',
            '--models-dir', modelsDir, '--output-dir', outDir,
            '--evaluation-manifest', manifestFile, '--trades-file', badTradesFile,
        ], { cwd: repoRoot, encoding: 'utf8' });
        assert.equal(errRun.status, 1, 'ERROR real en trainer debe devolver exit 1 incluso en --proposal-batch');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    console.log('PASS [A.3]');
}

async function main() {
    await testA1DynamicDetectionRoster();
    await testA2CTraderSymbolMappingAndCatalogPreseed();
    await testA3TrainMlWeeklyProposalBatch();
    console.log('\n✅ SUITE HALLAZGOS OPERATIVOS A COMPLETA: 3/3 PASS');
}

main().catch((err) => {
    console.error('❌ FALLO EN SUITE A:', err);
    process.exit(1);
});
