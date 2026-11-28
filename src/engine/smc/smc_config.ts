// src/engine/smc/smc_config.ts
import { SMCPreset } from './types.js';
import { resolveSignalPolicy } from './signal_profiles.js';

export const PRESETS: Record<string, SMCPreset> = {
    'Forex - 3. Balanceado': {
        name: 'Forex - 3. Balanceado',
        risk_level: 3,
        asset_type: 'forex',
        override_choch: true,
        require_displacement: true,
        require_fvg_after_ob: false, // risk_level <= 2 is true in Pine for this
        strict_breaker: true,
        strict_sweep: false, // risk_level <= 2 is true in Pine
        confirm_close: true,
        min_score: 3
    },
    'Forex - 5. Ultra Agresivo': {
        name: 'Forex - 5. Ultra Agresivo',
        risk_level: 5,
        asset_type: 'forex',
        override_choch: true,
        require_displacement: false,
        require_fvg_after_ob: false,
        strict_breaker: false,
        strict_sweep: false,
        confirm_close: false,
        min_score: 1
    },
    'Forex - 1. Ultra Conservador': {
        name: 'Forex - 1. Ultra Conservador',
        risk_level: 1,
        asset_type: 'forex',
        override_choch: true,
        require_displacement: true,
        require_fvg_after_ob: true,
        strict_breaker: true,
        strict_sweep: true,
        confirm_close: true,
        min_score: 5
    }
};

export function getPreset(name: string): SMCPreset {
    const preset = PRESETS[name] || PRESETS['Forex - 3. Balanceado'];
    // 🛡️ Devolver SIEMPRE una copia: deriveGates() (SMCEngine) muta el preset con
    // los gates derivados por TF; si se devolviera el objeto compartido del mapa,
    // la primera instancia contaminaría el preset global para el resto.
    return { ...preset };
}

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';

export interface SMCPresetLoadOptions {
    presetFile?: string;
    signalOverrides?: Partial<SMCPreset>;
}

export interface PresetFileFingerprint {
    presetPath: string;
    exists: boolean;
    mtimeMs: number;
    size: number;
    sha256: string;
}

export function resolveOptimizedPresetPath(ticker: string, options: SMCPresetLoadOptions = {}): string {
    return options.presetFile ?? path.resolve(process.cwd(), `optimized_preset_${ticker}.json`);
}

export function readOptimizedPresetFingerprint(ticker: string, options: SMCPresetLoadOptions = {}): PresetFileFingerprint {
    const presetPath = resolveOptimizedPresetPath(ticker, options);
    try {
        if (!fs.existsSync(presetPath)) {
            return { presetPath, exists: false, mtimeMs: 0, size: 0, sha256: '' };
        }
        const st = fs.statSync(presetPath);
        const raw = fs.readFileSync(presetPath);
        // Validar JSON sintáctico antes de certificar huella (evita recargar archivo corrupto)
        JSON.parse(raw.toString('utf8'));
        const sha256 = createHash('sha256').update(raw).digest('hex');
        return { presetPath, exists: true, mtimeMs: st.mtimeMs, size: st.size, sha256 };
    } catch {
        return { presetPath, exists: false, mtimeMs: -1, size: -1, sha256: 'INVALID_JSON' };
    }
}

export function applySMCSignalOverrides(preset: SMCPreset, overrides: Partial<SMCPreset> = {}): SMCPreset {
    const allowed = ['signal_profile','signal_ablation','signal_impulse','signal_fvg'];
    if (Object.keys(overrides).some(key => !allowed.includes(key))) throw new Error('Unknown signal override');
    const result = structuredClone({...preset,...overrides});
    const policy = resolveSignalPolicy(result);
    if (policy.experimental) {
        result.fvg_min_atr_factor = policy.fvg.minAtr;
        result.fvg_min_atr = policy.fvg.minAtr;
    }
    return result;
}

export function loadOptimizedPreset(ticker: string, period: string, basePresetName: string = 'Forex - 3. Balanceado', options: SMCPresetLoadOptions = {}): SMCPreset {
    const basePreset = { ...getPreset(basePresetName) };
    let signalBlockSeen = false;
    try {
        const presetPath = options.presetFile ?? path.resolve(process.cwd(), `optimized_preset_${ticker}.json`);
        if (options.presetFile && !fs.existsSync(presetPath)) throw new Error('Frozen preset file missing');
        if (fs.existsSync(presetPath)) {
            const data = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
            
            let tfKey = '';
            const p = period.toUpperCase();
            if (p === '5' || p === 'M5' || p === '5M') tfKey = 'M5';
            else if (p === '15' || p === 'M15' || p === '15M') tfKey = 'M15';
            else if (p === '60' || p === '1H' || p === 'H1') tfKey = 'H1';
            else if (p === '240' || p === '4H' || p === 'H4') tfKey = 'H4';
            else if (p === 'D' || p === '1D' || p === 'D1') tfKey = 'D1';
            
            if (tfKey && data[tfKey]) {
                const opt = data[tfKey];
                if (opt.pivot_len !== undefined) basePreset.pivot_len = opt.pivot_len;
                if (opt.wick_pct !== undefined) basePreset.min_sweep_wick_pct = opt.wick_pct;
                if (opt.div_len !== undefined) basePreset.div_pivot_len = opt.div_len;
                if (opt.z_window !== undefined) basePreset.z_score_window = opt.z_window;
                console.log(`[SMC_CONFIG] Loaded optimized preset for ${ticker} ${tfKey}`);
            }
            // 🆕 detection-tune (oct-2026): umbrales de detección globales optimizados por activo
            // (dueño: run_detection_tune semanal, ex-bruteforcer). Pisan los bloques TF anteriores.
            if (data.Detection) {
                const det = data.Detection;
                const detMap: Record<string, string> = {
                    pivot_len: 'pivot_len',
                    min_sweep_wick_pct: 'min_sweep_wick_pct',
                    div_pivot_len: 'div_pivot_len',
                    z_score_window: 'z_score_window',
                    require_displacement: 'require_displacement',
                    require_fvg_after_ob: 'require_fvg_after_ob',
                    strict_breaker: 'strict_breaker',
                    strict_sweep: 'strict_sweep',
                    confirm_close: 'confirm_close',
                    min_ob_body_pct: 'min_ob_body_pct',
                    use_body_for_ob: 'use_body_for_ob',
                    fvg_min_atr: 'fvg_min_atr',
                    wick_invalidates_ob: 'wick_invalidates_ob',
                };
                let applied = 0;
                for (const [src, dst] of Object.entries(detMap)) {
                    if (det[src] !== undefined) { (basePreset as any)[dst] = det[src]; applied++; }
                }
                // Keep both existing consumers in sync only when Detection supplies
                // the value: legacy ImbalanceEngine reads factor; the OB gate reads min_atr.
                // Omission must retain their distinct historical defaults.
                if (det.fvg_min_atr !== undefined) basePreset.fvg_min_atr_factor = det.fvg_min_atr;
                if (applied > 0) console.log(`[SMC_CONFIG] Applied Detection params for ${ticker} (${applied}/13)`);
            }
            if (data.SignalProfile !== undefined) {
                signalBlockSeen = true;
                if (!data.SignalProfile || typeof data.SignalProfile !== 'object' || Array.isArray(data.SignalProfile)) throw new Error('Invalid SignalProfile');
                Object.assign(basePreset,applySMCSignalOverrides(basePreset,data.SignalProfile));
            }
            // 02-nov-2026: un preset presente pero vacío/sin bloques aplicables (p. ej. `{}`
            // escrito por un tune que no aplicó nada) deja al activo con el preset base sin
            // avisar. Se conserva el fallback, pero queda el rastro en el log.
            const appliedAny = Object.keys(data).some(k => k === 'Detection' || k === 'SignalProfile' || k === 'Risk' || /^(M5|M15|H1|H4|D1)$/.test(k));
            if (!appliedAny) console.warn(`[SMC_CONFIG] ⚠️ ${ticker} ${period}: preset sin parámetros aplicables (${path.basename(presetPath)}) → usando preset base ${basePresetName}`);
        }
    } catch (e) {
        if (options.presetFile || options.signalOverrides || signalBlockSeen) throw e;
        console.error(`[SMC_CONFIG] Error loading optimized preset for ${ticker}:`, e);
    }
    return options.signalOverrides ? applySMCSignalOverrides(basePreset,options.signalOverrides) : basePreset;
}

export function getOptimizedRisk(ticker: string) {
    try {
        const presetPath = path.resolve(process.cwd(), `optimized_preset_${ticker}.json`);
        if (fs.existsSync(presetPath)) {
            const data = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
            if (data.Risk) {
                return data.Risk;
            }
        }
    } catch (e) {
        console.error(`[SMC_CONFIG] Error loading optimized risk for ${ticker}:`, e);
    }
    return null;
}
