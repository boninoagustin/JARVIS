import { SMCEngine } from './SMCEngine.js';
import {buildRolloverFreezeContext, type RolloverRuntimePolicy} from '../RolloverRuntimeContext.js';
import { OHLCV } from './types.js';
import { broadcastCandle, broadcastEvent, broadcastState } from '../../services/ws_server.js';
import { loadOptimizedPreset, readOptimizedPresetFingerprint, type SMCPresetLoadOptions } from './smc_config.js';
class SMCManager {
    private engines: Map<string, SMCEngine> = new Map();
    private rolloverPolicies = new Map<string, RolloverRuntimePolicy>();
    private presetShaByTicker = new Map<string, string>();
    private presetCheckedAtByTicker = new Map<string, number>();
    private presetOptionsByTicker = new Map<string, SMCPresetLoadOptions>();
    private static readonly PRESET_POLL_INTERVAL_MS = 30_000;

    private basePresetNameForPeriod(period: string): string {
        if (['H1', 'H4', 'D1', 'W1'].includes(period) || ['60', '240', 'D'].includes(period)) {
            return 'Forex - 5. Ultra Agresivo';
        }
        return 'Forex - 3. Balanceado';
    }

    /** Permite fijar opciones de archivo de preset en tests aislados o recarga dirigida. */
    public configurePresetOptions(ticker: string, options?: SMCPresetLoadOptions): void {
        if (!options) this.presetOptionsByTicker.delete(ticker);
        else this.presetOptionsByTicker.set(ticker, { ...options });
    }

    /**
     * Recarga en caliente `optimized_preset_<TICKER>.json` para todos los TFs ya instanciados
     * de `ticker` sin reiniciar el proceso ni perder zonas activas/tendencia/historial.
     */
    public reloadTickerPresets(
        ticker: string,
        force = false,
        nowMs = Date.now(),
    ): { ticker: string; reloaded: boolean; updatedPeriods: string[]; sha256: string; skippedReason?: string } {
        const lastCheck = this.presetCheckedAtByTicker.get(ticker) ?? 0;
        if (!force && nowMs - lastCheck < SMCManager.PRESET_POLL_INTERVAL_MS) {
            return { ticker, reloaded: false, updatedPeriods: [], sha256: this.presetShaByTicker.get(ticker) ?? '', skippedReason: 'throttled' };
        }
        this.presetCheckedAtByTicker.set(ticker, nowMs);
        const opts = this.presetOptionsByTicker.get(ticker);
        const fp = typeof readOptimizedPresetFingerprint === 'function'
            ? readOptimizedPresetFingerprint(ticker, opts)
            : { presetPath: '', exists: false, mtimeMs: 0, size: 0, sha256: '' };
        if (fp.sha256 === 'INVALID_JSON') {
            console.warn(`[SMC-MANAGER] ⚠️ Preset inválido/corrupto ignorado en hot-reload para ${ticker} (${fp.presetPath}) — se mantiene preset en memoria.`);
            return { ticker, reloaded: false, updatedPeriods: [], sha256: this.presetShaByTicker.get(ticker) ?? '', skippedReason: 'invalid_json' };
        }
        const prevSha = this.presetShaByTicker.get(ticker);
        if (prevSha !== undefined && prevSha === fp.sha256 && !force) {
            return { ticker, reloaded: false, updatedPeriods: [], sha256: fp.sha256, skippedReason: 'unchanged' };
        }
        this.presetShaByTicker.set(ticker, fp.sha256);

        const updatedPeriods: string[] = [];
        for (const [key, engine] of this.engines.entries()) {
            const sep = key.indexOf(':');
            if (sep < 0 || key.slice(0, sep) !== ticker) continue;
            const period = key.slice(sep + 1);
            const nextPreset = loadOptimizedPreset(ticker, period, this.basePresetNameForPeriod(period), opts);
            const res = engine.reloadPresetHot(nextPreset);
            if (res.changed) {
                updatedPeriods.push(res.rebuiltCalculators.length > 0 ? `${period}(${res.rebuiltCalculators.join(',')})` : period);
            }
        }
        if (updatedPeriods.length > 0) {
            console.log(`[SMC-MANAGER] 🔄 Preset recargado en caliente para ${ticker} [sha=${(fp.sha256 || 'base').slice(0, 8)}] → ${updatedPeriods.join(', ')}`);
        }
        return { ticker, reloaded: updatedPeriods.length > 0, updatedPeriods, sha256: fp.sha256 };
    }

    public reloadAllPresets(force = true): { checkedTickers: number; reloadedTickers: string[]; details: Array<{ ticker: string; updatedPeriods: string[]; sha256: string }> } {
        const tickers = new Set<string>();
        for (const key of this.engines.keys()) {
            const sep = key.indexOf(':');
            if (sep > 0) tickers.add(key.slice(0, sep));
        }
        const reloadedTickers: string[] = [];
        const details: Array<{ ticker: string; updatedPeriods: string[]; sha256: string }> = [];
        const nowMs = Date.now();
        for (const ticker of tickers) {
            const r = this.reloadTickerPresets(ticker, force, nowMs);
            if (r.reloaded) {
                reloadedTickers.push(ticker);
                details.push({ ticker, updatedPeriods: r.updatedPeriods, sha256: r.sha256 });
            }
        }
        return { checkedTickers: tickers.size, reloadedTickers, details };
    }

    /** Explicit runtime opt-in only; never reads Firestore or strategy presets. */
    public configureRolloverPolicy(ticker: string, policy?: RolloverRuntimePolicy): void {
        if (!policy || policy.profile !== 'rollover_triage_v1') this.rolloverPolicies.delete(ticker);
        else this.rolloverPolicies.set(ticker, structuredClone(policy));
    }
    private periodMs(period: string): number {
        return ({M5:300000,M15:900000,M30:1800000,H1:3600000,H4:14400000,D1:86400000,W1:604800000} as Record<string,number>)[period] ?? NaN;
    }
    private targetHtfFor(period: string): string {
        if (period === 'H1') return 'D1';
        if (period === 'M15' || period === 'M30') return 'H4';
        if (period === 'M5') return 'H1';
        return 'W1';
    }
    private applyHTFContext(engine: SMCEngine, ticker: string, targetHTF: string, trend: string, bias: string): void {
        const sources = [this.engines.get(`${ticker}:${targetHTF}`), this.engines.get(`${ticker}:W1`)];
        const timestamps = sources.map(e => e?.lastProcessedTs);
        const interval = timestamps.every(t => Number.isFinite(t)) ? {
            startMs: Math.min(...timestamps as number[]),
            endMs: Math.max(timestamps[0]! + this.periodMs(targetHTF), timestamps[1]! + this.periodMs('W1')),
        } : undefined;
        const freeze = buildRolloverFreezeContext(ticker, interval?.startMs ?? NaN, interval?.endMs ?? NaN, this.rolloverPolicies.get(ticker));
        engine.setHTFContext(trend, bias, freeze, interval);
    }

    constructor() {
        // 🆕 Marca de versión (sep-2026): confirma en el log que el proceso vivo carga
        // el código con la telemetría de gates anti-whipsaw (grep: [SMC-MANAGER]).
        console.log('[SMC-MANAGER] 📡 Telemetría de gates anti-whipsaw ACTIVA (sep-2026)');
    }

    // 🆕 Fase 1: listeners de eventos del motor (SMCBridge los usa para alimentar a JARVIS)
    private listeners: Array<(key: string, candle: OHLCV, events: any[], isHistorical: boolean) => void> = [];
    private forming = new Map<string, OHLCV>();

    public addListener(fn: (key: string, candle: OHLCV, events: any[], isHistorical: boolean) => void) {
        this.listeners.push(fn);
    }

    public getEngines(): ReadonlyMap<string, SMCEngine> {
        return this.engines;
    }

    public getEngine(ticker: string, period: string): SMCEngine {
        const key = `${ticker}:${period}`;
        if (!this.engines.has(key)) {
            const basePresetName = this.basePresetNameForPeriod(period);
            const opts = this.presetOptionsByTicker.get(ticker);
            const fp = typeof readOptimizedPresetFingerprint === 'function'
                ? readOptimizedPresetFingerprint(ticker, opts)
                : { presetPath: '', exists: false, mtimeMs: 0, size: 0, sha256: '' };
            if (fp.sha256 !== 'INVALID_JSON') {
                this.presetShaByTicker.set(ticker, fp.sha256);
                this.presetCheckedAtByTicker.set(ticker, Date.now());
            }
            const preset = loadOptimizedPreset(ticker, period, basePresetName, opts);
            const engine = new SMCEngine(preset, period);
            engine.label = ticker; // 🆕 telemetría de gates: incluir ticker en los logs
            if (['M5', 'M15', 'M30', 'H1', 'H4'].includes(period)) {
                const wBias = this.engines.get(`${ticker}:W1`)?.getState().simpleTrend || 'Neutral';
                const targetHTF = this.targetHtfFor(period);
                const htfTrend = this.engines.get(`${ticker}:${targetHTF}`)?.getState().simpleTrend || 'Neutral';
                this.applyHTFContext(engine, ticker, targetHTF, htfTrend, wBias);
            }
            this.engines.set(key, engine);
        }
        return this.engines.get(key)!;
    }

    public getAllStates(): Record<string, any> {
        const states: Record<string, any> = {};
        for (const [key, engine] of this.engines.entries()) {
            states[key] = engine.getState();
        }
        return states;
    }

    public getScannerStates(): Record<string, any> {
        const states: Record<string, any> = {};
        for (const [key, engine] of this.engines.entries()) {
            const s = engine.getState();
            states[key] = {
                currentTrend: s.currentTrend,
                obCount: s.activeOBs.length,
                topOB: s.activeOBs[0] ?? null,
                fvgCount: s.activeFVGs.length,
                hasIFVG: s.activeFVGs.some(f => f.is_ifvg),
                lastBOS: s.lastBOS ?? null,
                lastCHoCH: s.lastCHoCH ?? null,
                lastSweep: s.lastSweep ?? null,
                lastDivergence: s.lastDivergence ?? null
            };
        }
        return states;
    }

    public processLiveCandles(ticker: string, period: string, newCandles: OHLCV[], isHistorical: boolean = false) {
        const key = `${ticker}:${period}`;
        const engine = this.getEngine(ticker, period);
        if (!isHistorical) {
            this.reloadTickerPresets(ticker, false);
        }

        // Sort chronologically (oldest first). cTrader sends newest-first;
        // processing in that order corrupts `forming` and breaks the loop.
        const sorted = [...newCandles].sort((a, b) => a.timestamp - b.timestamp);
        for (const candle of sorted) {
            const prev = this.forming.get(key);
            if (prev && candle.timestamp > prev.timestamp) {
                // Skip engine call if it already processed this timestamp or newer
                // (avoids eternal dedupe when historical load leaves previousCandle ahead of forming)
                const lastTs = engine.lastProcessedTs;
                const skipEngine = !isHistorical && lastTs !== undefined && prev.timestamp <= lastTs;
                if (!skipEngine) {
                    const freeze = buildRolloverFreezeContext(ticker, prev.timestamp, prev.timestamp + this.periodMs(period), this.rolloverPolicies.get(ticker));
                    const events = engine.nextCandle(prev, freeze);
                    // 🔍 DIAGNÓSTICO: loguear eventos generados por el engine
                    if (!isHistorical && events.length > 0) {
                        const types = [...new Set(events.map((e: any) => e.type))];
                        console.log(`[SMC-MANAGER] 📤 ${key}: ${events.length} eventos (${types.join(',')})`);
                    }
                    // 🔧 FIX (19-ago): llamar a los listeners SIEMPRE (no solo con eventos).
                    // El listener de SMCBridge ingesta la vela cerrada al bridge TimesFM
                    // ANTES de iterar eventos; si solo se llama con eventos, las velas
                    // "silenciosas" (sin CHoCH/BOS/zona) no llegan al bridge y el forecast
                    // envejece → el filtro degrada por stale. Con events=[] no se
                    // despacha ninguna alerta, así que el cambio es seguro.
                    for (const listener of this.listeners) {
                        try {
                            listener(key, prev, events, isHistorical);
                        } catch (err: any) {
                            console.error('[SMC-MANAGER] Error en listener:', err.message);
                        }
                    }
                    if (!isHistorical) {
                        for (const event of events) {
                            broadcastEvent(key, event);
                        }
                    }
                }
            }
            // 🔧 Monotonic forming: solo actualizar si la vela es más nueva.
            // cTrader reenvía el mismo batch → sin esta guarda, forming oscila
            // hacia atrás en cada batch repetido y los eventos nunca se generan.
            const curForming = this.forming.get(key);
            if (!curForming || candle.timestamp >= curForming.timestamp) {
                this.forming.set(key, candle);
            }
            if (!isHistorical) {
                broadcastCandle(key, candle);
            }
        }

        const state = engine.getState();
        broadcastState(key, state);

        const htfMap: Record<string, string[]> = {
            'W1': ['D1', 'H4', 'H1', 'M30', 'M15', 'M5'],
            'D1': ['H1'],
            'H4': ['M30', 'M15'],
            'H1': ['M5']
        };
        if (htfMap[period]) {
            for (const tf of htfMap[period]) {
                const targetEngine = this.engines.get(`${ticker}:${tf}`);
                if (targetEngine) {
                    const wBias = this.engines.get(`${ticker}:W1`)?.getState().simpleTrend || 'Neutral';
                    const targetHTF = this.targetHtfFor(tf);
                    const htfTrend = this.engines.get(`${ticker}:${targetHTF}`)?.getState().simpleTrend || 'Neutral';
                    this.applyHTFContext(targetEngine, ticker, targetHTF, htfTrend, wBias);
                }
            }
        }
    }
}

export type { SMCManager };
export const smcManager = new SMCManager();
