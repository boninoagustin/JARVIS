#!/usr/bin/env tsx
/**
 * Selección determinista del roster semanal para `jarvis-detection-tune.service` (A.1).
 *
 * Reglas de prioridad:
 *   1. OBLIGATORIOS (100%): todos los activos actualmente operando en vivo
 *      (`enabled === true`, sin `disabledReason`, excluyendo `GLOBAL` y `USDCAD` WATCH-only).
 *   2. Veredictos `TRADE` vigentes en `roster_proposals` (dentro de `active_tickers`), por `score` desc.
 *   3. Mejores `WATCH` en `roster_proposals` (dentro de `active_tickers`), por `score` desc,
 *      completando con referencias clásicas activas hasta `maxTickers` (default 18).
 *
 * Nunca excluye un activo que esté operando en vivo aunque supere `maxTickers`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isWatchOnlyTicker } from '../../src/engine/AssetConfigGovernance.js';

const REPO = '/opt/JARVIS';

export const FALLBACK_DETECTION_ROSTER: readonly string[] = [
    'EURUSD', 'FRA40', 'GBPAUD', 'GBPJPY', 'ITALY40', 'JP225', 'NZDUSD', 'XAGUSD',
    'AUDCAD', 'AUDJPY', 'EUROPE50', 'GBPUSD', 'NL25', 'USDJPY', 'USOIL', 'XAUUSD',
];

export interface DetectionRosterInput {
    assetConfigs: ReadonlyMap<string, Record<string, any>>;
    rosterProposals: ReadonlyMap<string, Record<string, any>>;
    activeTickers: readonly string[];
    maxTickers?: number;
}

export function selectDetectionRoster(input: DetectionRosterInput): string[] {
    const maxTickers = Math.max(1, Math.trunc(input.maxTickers ?? 18));
    const activeSet = new Set(
        input.activeTickers
            .map((t) => String(t || '').trim().toUpperCase())
            .filter((t) => t && t !== 'GLOBAL'),
    );

    // 1. Todos los activos operando en vivo (jamás pueden quedar sin calibración de detección).
    const liveEnabled: string[] = [];
    for (const [rawId, cfg] of input.assetConfigs.entries()) {
        const ticker = String(rawId || '').trim().toUpperCase();
        if (!ticker || ticker === 'GLOBAL' || isWatchOnlyTicker(ticker)) continue;
        const reason = typeof cfg?.disabledReason === 'string' ? cfg.disabledReason.trim() : '';
        if (cfg?.enabled === true && reason.length === 0) {
            liveEnabled.push(ticker);
        }
    }
    liveEnabled.sort();

    const selected: string[] = [...liveEnabled];
    const seen = new Set<string>(selected);
    const inScope = (ticker: string) => activeSet.size === 0 || activeSet.has(ticker);

    const tryAdd = (ticker: string): boolean => {
        if (selected.length >= Math.max(maxTickers, liveEnabled.length)) return false;
        if (!ticker || ticker === 'GLOBAL' || seen.has(ticker) || !inScope(ticker)) return false;
        seen.add(ticker);
        selected.push(ticker);
        return true;
    };

    // 2. Propuestas TRADE ordenadas por score descendente
    const proposals = [...input.rosterProposals.entries()]
        .map(([id, doc]) => ({
            ticker: String(doc?.ticker || id || '').trim().toUpperCase(),
            verdict: String(doc?.verdict || '').toUpperCase(),
            score: Number.isFinite(Number(doc?.score)) ? Number(doc?.score) : -Infinity,
        }))
        .filter((p) => p.ticker && p.ticker !== '_SUMMARY' && p.ticker !== 'GLOBAL');

    const tradeCandidates = proposals
        .filter((p) => p.verdict === 'TRADE' && !isWatchOnlyTicker(p.ticker))
        .sort((a, b) => (b.score - a.score) || a.ticker.localeCompare(b.ticker));
    for (const p of tradeCandidates) tryAdd(p.ticker);

    // 3. Mejores WATCH ordenados por score descendente
    const watchCandidates = proposals
        .filter((p) => p.verdict === 'WATCH')
        .sort((a, b) => (b.score - a.score) || a.ticker.localeCompare(b.ticker));
    for (const p of watchCandidates) tryAdd(p.ticker);

    // 4. Relleno determinista con clásicos vigentes si aún queda cupo
    for (const classic of FALLBACK_DETECTION_ROSTER) tryAdd(classic);

    return selected;
}

async function main() {
    const maxIdx = process.argv.indexOf('--max');
    const maxTickers = maxIdx >= 0 && process.argv[maxIdx + 1]
        ? Number(process.argv[maxIdx + 1])
        : Number(process.env.DETECTION_MAX_TICKERS || 18);
    const repoRoot = process.env.JARVIS_REPO_ROOT || REPO;

    try {
        const adminModule = await import('firebase-admin');
        const admin: any = (adminModule as any).default ?? adminModule;
        const keyPath = fs.existsSync(path.join(repoRoot, 'firebase-key.json'))
            ? path.join(repoRoot, 'firebase-key.json')
            : path.join(repoRoot, 'service-account.json');
        const sa = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
        if (admin.apps.length === 0) admin.initializeApp({ credential: admin.credential.cert(sa) });
        const db = admin.firestore();

        const [cfgsSnap, propsSnap, activeSnap] = await Promise.all([
            db.collection('asset_configs').get(),
            db.collection('roster_proposals').get(),
            db.collection('optimization_config').doc('active_tickers').get(),
        ]);

        const assetConfigs = new Map<string, Record<string, any>>();
        for (const d of cfgsSnap.docs) assetConfigs.set(d.id, d.data() as Record<string, any>);

        const rosterProposals = new Map<string, Record<string, any>>();
        for (const d of propsSnap.docs) rosterProposals.set(d.id, d.data() as Record<string, any>);

        const activeTickers: string[] = Array.isArray(activeSnap.data()?.tickers) ? activeSnap.data()!.tickers : [];

        const roster = selectDetectionRoster({ assetConfigs, rosterProposals, activeTickers, maxTickers });
        process.stdout.write((roster.length > 0 ? roster : FALLBACK_DETECTION_ROSTER).join(' ') + '\n');
    } catch {
        process.stdout.write(FALLBACK_DETECTION_ROSTER.join(' ') + '\n');
    }
    process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main();
}
