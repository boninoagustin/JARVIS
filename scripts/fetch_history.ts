import { TrendbarPeriod } from 'ctrader-ts';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'node:url';
import { atomicWriteFileSync, withTickerHistoryLock } from './history_lock.js';

export const CTRADER_SYMBOL_MAP: Record<string, string> = {
    'EURUSD': 'EURUSD',
    'GBPUSD': 'GBPUSD',
    'USDCAD': 'USDCAD',
    'USDJPY': 'USDJPY',
    'AUDCAD': 'AUDCAD',
    'NZDUSD': 'NZDUSD',
    'GBPJPY': 'GBPJPY',
    'AUDJPY': 'AUDJPY',
    'EURGBP': 'EURGBP',
    'AUDUSD': 'AUDUSD',
    'USDCHF': 'USDCHF',
    'EURCHF': 'EURCHF',
    'CHFJPY': 'CHFJPY',
    'EURAUD': 'EURAUD',
    'CADJPY': 'CADJPY',
    'GBPAUD': 'GBPAUD',
    'EURCAD': 'EURCAD',
    'GBPCAD': 'GBPCAD',
    'AUDCHF': 'AUDCHF',
    'GBPNZD': 'GBPNZD',
    'CADCHF': 'CADCHF',
    'GBPCHF': 'GBPCHF',
    'NZDCHF': 'NZDCHF',
    'NZDCAD': 'NZDCAD',
    'EURNZD': 'EURNZD',
    'AUDNZD': 'AUDNZD',
    'NZDJPY': 'NZDJPY',
    'XAUUSD': 'XAUUSD',
    'XAGUSD': 'XAGUSD',
    'XPTUSD': 'XPTUSD',
    'XPDUSD': 'XPDUSD',
    'USOIL': 'XTIUSD',
    'XBRUSD': 'XBRUSD',
    'NATGAS': 'NAT.GAS',
    'BTCUSD': 'BTCUSD',
    'US500': 'US 500',
    'US30': 'US 30',
    'USTECH100': 'US TECH 100',
    'GER40': 'GERMANY 40',
    'FRA40': 'FRANCE 40',
    'UK100': 'UK 100',
    'SPAIN35': 'SPAIN 35',
    'NL25': 'NETHERLANDS 25',
    'ITALY40': 'ITALY 40',
    'EUROPE50': 'EUROPE 50',
    'AUSTRALIA200': 'AUSTRALIA 200',
    'JP225': 'JAPAN 225',
    'NIKKEI225': 'JAPAN 225',
};

export interface CandleRow {
    timestamp: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

export interface HistoryBounds {
    exists: boolean;
    rows: number;
    firstMs: number;
    lastMs: number;
}

export interface FetchWindow {
    kind: 'full' | 'head_backfill' | 'tail_refresh';
    fromMs: number;
    toMs: number;
}

const DAY_MS = 24 * 3600 * 1000;
// Tolerancia de feriado de Año Nuevo + primer fin de semana de enero (ej. 1..6 ene).
export const HEAD_HOLIDAY_TOLERANCE_MS = 7 * DAY_MS;

export function mapToCTraderSymbol(ticker: string): string {
    const key = String(ticker || '').trim().toUpperCase();
    return CTRADER_SYMBOL_MAP[key] || key;
}

export function isValidCandleRow(c: any): c is CandleRow {
    if (!c || typeof c !== 'object') return false;
    const { timestamp, open, high, low, close, volume } = c;
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return false;
    if (![open, high, low, close].every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)) return false;
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0) return false;
    if (high < Math.max(open, close, low) - 1e-9) return false;
    if (low > Math.min(open, close, high) + 1e-9) return false;
    return true;
}

export function mergeCandles(existing: any[], incoming: any[]): CandleRow[] {
    const uniqueMap = new Map<number, CandleRow>();
    for (const c of existing) {
        if (isValidCandleRow(c)) uniqueMap.set(c.timestamp, c);
    }
    for (const c of incoming) {
        if (isValidCandleRow(c)) uniqueMap.set(c.timestamp, c);
    }
    return Array.from(uniqueMap.values()).sort((a, b) => a.timestamp - b.timestamp);
}

export function readHistoryBounds(filePath: string): HistoryBounds {
    if (!fs.existsSync(filePath)) {
        return { exists: false, rows: 0, firstMs: 0, lastMs: 0 };
    }
    try {
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length < 2) return { exists: true, rows: 0, firstMs: 0, lastMs: 0 };
        const firstMs = Number(lines[1].split(',')[0]) || 0;
        const lastMs = Number(lines[lines.length - 1].split(',')[0]) || 0;
        if (firstMs <= 0 || lastMs <= 0 || lastMs < firstMs) {
            return { exists: true, rows: 0, firstMs: 0, lastMs: 0 };
        }
        return { exists: true, rows: lines.length - 1, firstMs, lastMs };
    } catch {
        return { exists: true, rows: 0, firstMs: 0, lastMs: 0 };
    }
}

export function computeFetchWindows(
    bounds: HistoryBounds,
    targetFromMs: number,
    nowMs: number,
    options: { backfillOnly?: boolean; skipHeadBackfill?: boolean; toleranceMs?: number } = {},
): FetchWindow[] {
    const toleranceMs = options.toleranceMs ?? HEAD_HOLIDAY_TOLERANCE_MS;
    if (!bounds.exists || bounds.rows === 0 || bounds.firstMs <= 0 || bounds.lastMs <= 0) {
        return [{ kind: 'full', fromMs: targetFromMs, toMs: nowMs }];
    }
    const windows: FetchWindow[] = [];
    if (!options.skipHeadBackfill && bounds.firstMs > targetFromMs + toleranceMs) {
        windows.push({
            kind: 'head_backfill',
            fromMs: targetFromMs,
            toMs: Math.min(nowMs, bounds.firstMs + DAY_MS),
        });
    }
    if (!options.backfillOnly) {
        windows.push({
            kind: 'tail_refresh',
            fromMs: Math.max(targetFromMs, bounds.lastMs - DAY_MS),
            toMs: nowMs,
        });
    }
    return windows;
}

export function chunkDurationMsForTf(periodStr: string): number {
    switch (periodStr.toUpperCase()) {
        case 'M5': return 14 * DAY_MS;   // ~2.8k barras FX por chunk (siempre bajo el tope de 5k de cTrader)
        case 'M15': return 30 * DAY_MS;  // ~2.1k barras FX por chunk
        case 'H1': return 90 * DAY_MS;   // ~1.5k barras FX por chunk
        case 'H4':
        case 'D1': return 180 * DAY_MS;  // <= 800 barras por chunk
        default: return 30 * DAY_MS;
    }
}

export async function fetchHistoricalData(
    ctClient: any,
    ticker: string,
    period: TrendbarPeriod,
    periodStr: string,
    fromTimestamp: number,
    toTimestamp: number,
    logsRoot = path.join(process.cwd(), 'logs'),
    options: { throttleMs?: number; quiet?: boolean } = {},
): Promise<{ beforeRows: number; afterRows: number; addedRows: number; firstMs: number; lastMs: number }> {
    const throttleMs = Math.max(50, options.throttleMs ?? 200);
    if (!options.quiet) {
        console.log(`[Fetch] Fetching ${ticker} ${periodStr} from ${new Date(fromTimestamp).toISOString()} to ${new Date(toTimestamp).toISOString()}`);
    }

    const ctraderSymbol = mapToCTraderSymbol(ticker);
    const info = await ctClient.getSymbolInfo(ctraderSymbol);
    if (!info || !info.symbolId) throw new Error(`Symbol no encontrado: ${ctraderSymbol} (ticker=${ticker})`);

    let currentFrom = fromTimestamp;
    let downloaded: CandleRow[] = [];
    const chunkMs = chunkDurationMsForTf(periodStr);

    while (currentFrom < toTimestamp) {
        const currentTo = Math.min(currentFrom + chunkMs, toTimestamp);
        if (!options.quiet) {
            console.log(`  -> Fetching chunk ${new Date(currentFrom).toISOString()} to ${new Date(currentTo).toISOString()}`);
        }

        const res = await ctClient.raw.market.getTrendbars({
            symbolId: info.symbolId,
            period,
            fromTimestamp: currentFrom,
            toTimestamp: currentTo,
        });

        if (res && res.trendbars) {
            const divider = 100000;
            const newCandles: CandleRow[] = res.trendbars.map((tb: any) => {
                const lowRaw = tb.low || 0;
                return {
                    timestamp: Math.trunc((tb.utcTimestampInMinutes || 0) * 60000),
                    open: (lowRaw + (tb.deltaOpen || 0)) / divider,
                    high: (lowRaw + (tb.deltaHigh || 0)) / divider,
                    low: lowRaw / divider,
                    close: (lowRaw + (tb.deltaClose || 0)) / divider,
                    volume: tb.volume || 0,
                };
            }).filter(isValidCandleRow);
            downloaded = downloaded.concat(newCandles);
            if (!options.quiet) console.log(`  -> Got ${newCandles.length} candles.`);
        }

        currentFrom = currentTo;
        await new Promise((r) => setTimeout(r, throttleMs));
    }

    return await withTickerHistoryLock(ticker, () => {
        const outDir = path.join(logsRoot, ticker.toLowerCase(), 'history');
        fs.mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `history_${periodStr}.csv`);
        let existing: CandleRow[] = [];
        if (fs.existsSync(outPath)) {
            existing = fs.readFileSync(outPath, 'utf8').split(/\r?\n/).slice(1)
                .filter((l) => l.trim())
                .map((l) => {
                    const c = l.split(',');
                    return {
                        timestamp: Math.trunc(Number(c[0])),
                        open: Number(c[1]),
                        high: Number(c[2]),
                        low: Number(c[3]),
                        close: Number(c[4]),
                        volume: Number(c[5]),
                    };
                })
                .filter(isValidCandleRow);
        }
        const sortedCandles = mergeCandles(existing, downloaded);
        if (sortedCandles.length === 0) {
            throw new Error(`No valid candles available to write for ${ticker} ${periodStr}`);
        }
        if (existing.length > 0 && sortedCandles.length < existing.length) {
            throw new Error(`Refusing history shrinkage for ${ticker} ${periodStr} (${sortedCandles.length} < ${existing.length})`);
        }
        for (let i = 1; i < sortedCandles.length; i++) {
            if (sortedCandles[i].timestamp <= sortedCandles[i - 1].timestamp) {
                throw new Error(`Non-monotonic candle timestamp in ${ticker} ${periodStr} at index ${i}`);
            }
        }
        const csvLines = ['timestamp,open,high,low,close,volume'];
        for (const c of sortedCandles) {
            csvLines.push(`${c.timestamp},${c.open},${c.high},${c.low},${c.close},${c.volume}`);
        }
        atomicWriteFileSync(outPath, csvLines.join('\n') + '\n');
        const result = {
            beforeRows: existing.length,
            afterRows: sortedCandles.length,
            addedRows: sortedCandles.length - existing.length,
            firstMs: sortedCandles[0].timestamp,
            lastMs: sortedCandles[sortedCandles.length - 1].timestamp,
        };
        if (!options.quiet) {
            console.log(`[Fetch] Saved ${result.afterRows} candles (+${result.addedRows}) to ${outPath}`);
        }
        return result;
    }, { timeoutSec: 300, shared: false });
}

async function resolveTickers(): Promise<string[]> {
    const base = ['EURUSD', 'GBPUSD', 'US500', 'XAUUSD', 'USDCAD', 'USDJPY', 'AUDCAD', 'NZDUSD', 'USOIL', 'AUDJPY', 'GBPJPY', 'JP225'];
    try {
        const adminMod: any = await import('firebase-admin');
        const admin = adminMod.default ?? adminMod;
        if (!admin.apps.length) {
            const sa = JSON.parse(fs.readFileSync('/opt/JARVIS/service-account.json', 'utf8'));
            admin.initializeApp({ credential: admin.credential.cert(sa) });
        }
        const d = await admin.firestore().collection('optimization_config').doc('active_tickers').get();
        const list: string[] = d.exists ? (d.data()?.tickers ?? []) : [];
        if (list.length > 0) return [...new Set(list.map((t) => t.trim().toUpperCase()).filter(Boolean))];
        return base;
    } catch {
        return base;
    }
}

export function parseFetchArgs(argv: string[]) {
    let tickers: string[] | null = null;
    let strict = false;
    let backfillOnly = false;
    let fromIso = '2026-01-01';
    let throttleMs = 200;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--strict') {
            strict = true;
        } else if (a === '--backfill-only') {
            backfillOnly = true;
        } else if (a === '--from') {
            fromIso = argv[++i] || fromIso;
        } else if (a.startsWith('--from=')) {
            fromIso = a.slice('--from='.length) || fromIso;
        } else if (a === '--throttle-ms') {
            throttleMs = Number(argv[++i]) || throttleMs;
        } else if (a.startsWith('--throttle-ms=')) {
            throttleMs = Number(a.slice('--throttle-ms='.length)) || throttleMs;
        } else if (a === '--tickers') {
            const val = argv[++i] || '';
            tickers = val.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
        } else if (a.startsWith('--tickers=')) {
            tickers = a.slice('--tickers='.length).split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
        } else if (!a.startsWith('--') && !tickers) {
            tickers = a.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
        }
    }
    const targetFromMs = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(fromIso) ? `${fromIso}T00:00:00Z` : fromIso);
    if (!Number.isFinite(targetFromMs) || targetFromMs <= 0) {
        throw new Error(`Invalid --from date: ${fromIso}`);
    }
    return { tickers, strict, backfillOnly, targetFromMs, throttleMs };
}

async function main() {
    const { tickers: explicitTickers, strict, backfillOnly, targetFromMs, throttleMs } = parseFetchArgs(process.argv.slice(2));
    const { withReadOnlyCTraderClient } = await import('../src/services/ctrader_readonly_client.js');
    console.log('Connecting to cTrader (read-only session)...');

    const toDate = Date.now();
    const timeframes = [
        { p: TrendbarPeriod.M15, str: 'M15' },
        { p: TrendbarPeriod.H1, str: 'H1' },
        { p: TrendbarPeriod.H4, str: 'H4' },
        { p: TrendbarPeriod.D1, str: 'D1' },
        { p: TrendbarPeriod.M5, str: 'M5' },
    ];

    const tickers = explicitTickers && explicitTickers.length > 0 ? explicitTickers : await resolveTickers();
    console.log(`[Fetch] tickers (${tickers.length}): ${tickers.join(', ')} | targetFrom=${new Date(targetFromMs).toISOString().slice(0, 10)}${backfillOnly ? ' [backfill-only]' : ''}`);

    const failures: string[] = [];
    await withReadOnlyCTraderClient(async (client) => {
        console.log('Connected (read-only).');
        for (const ticker of tickers) {
            for (const tf of timeframes) {
                try {
                    const csvPath = path.join(process.cwd(), 'logs', ticker.toLowerCase(), 'history', `history_${tf.str}.csv`);
                    const bounds = readHistoryBounds(csvPath);
                    const windows = computeFetchWindows(bounds, targetFromMs, toDate, { backfillOnly });
                    for (const win of windows) {
                        await fetchHistoricalData(client, ticker, tf.p, tf.str, win.fromMs, win.toMs, path.join(process.cwd(), 'logs'), { throttleMs });
                    }
                } catch (err: any) {
                    const msg = `${ticker}/${tf.str}: ${err?.message || err}`;
                    failures.push(msg);
                    console.error(`Error fetching ${msg}`);
                }
            }
        }
    });

    if (failures.length > 0) {
        console.error(`[Fetch] ${failures.length} failure(s): ${failures.join(' | ')}`);
        if (strict) process.exit(1);
    }
    console.log('Done fetching historical data.');
    process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch((err) => {
        console.error('Fatal error:', err);
        process.exit(1);
    });
}
