import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { evaluateConfigsHealth, evaluateKronosHealthPayload } from '../health_check.js';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function testEvaluateKronosHealthPayload() {
  const passItem = evaluateKronosHealthPayload({
    status: 'online',
    model_loaded: false,
    device: 'N/A',
    started_at: '2026-11-30T06:40:00Z',
    boot_git_head: 'abc1234',
    boot_main_sha256: '112233445566',
    disk_main_sha256: '112233445566',
    code_in_sync: true,
  });
  assert.equal(passItem.status, 'PASS');
  assert.match(passItem.detail, /sincronizado con disco/);

  const staleItem = evaluateKronosHealthPayload({
    status: 'online',
    boot_main_sha256: 'aaaa11112222',
    disk_main_sha256: 'bbbb33334444',
    started_at: '2026-11-26T05:10:15Z',
    code_in_sync: false,
  });
  assert.equal(staleItem.status, 'WARN');
  assert.match(staleItem.detail, /RAM desactualizado/);

  const legacyItem = evaluateKronosHealthPayload({
    status: 'online',
    model_loaded: false,
    device: 'N/A',
  });
  assert.equal(legacyItem.status, 'WARN');
  assert.match(legacyItem.detail, /sin telemetría code_in_sync/);

  const failItem = evaluateKronosHealthPayload({ status: 'degraded' });
  assert.equal(failItem.status, 'FAIL');
}

function testKronosMainPythonHealthAndValidation() {
  const pythonBin = fs.existsSync('/opt/JARVIS/kronos_api/venv/bin/python')
    ? '/opt/JARVIS/kronos_api/venv/bin/python'
    : 'python3';
  const mainPyPath = path.join(REPO_ROOT, 'kronos_api', 'main.py');

  const pyTest = `
import json, os, sys, tempfile
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'kronos_api'))})
import main as km
from fastapi import HTTPException

# 1. In-sync payload on real main.py
p1 = km.build_health_payload()
assert p1["status"] == "online", p1
assert p1["code_in_sync"] is True, p1
assert len(p1["boot_main_sha256"]) == 12, p1
assert p1["boot_main_sha256"] == p1["disk_main_sha256"], p1

# 2. Drift detection when on-disk file differs from boot hash
with tempfile.NamedTemporaryFile("w", delete=False) as tf:
    tf.write("# modified main.py on disk\\n")
    tmp_path = tf.name
try:
    p2 = km.build_health_payload(main_file_path=tmp_path, boot_sha=km._BOOT_MAIN_SHA256)
    assert p2["code_in_sync"] is False, p2
    assert p2["boot_main_sha256"] != p2["disk_main_sha256"], p2
finally:
    os.unlink(tmp_path)

# 3. Strict ticker validation rejects shell metacharacters / traversal
assert km._validate_ticker(" eurusd ") == "EURUSD"
assert km._validate_ticker("ITALY40") == "ITALY40"
for bad in ["", "../etc", "EURUSD;id", "EUR_USD", "A" * 25]:
    failed = False
    try:
        km._validate_ticker(bad)
    except HTTPException as exc:
        assert exc.status_code == 400
        failed = True
    assert failed, f"Expected rejection for {bad!r}"

print("PYTHON_KRONOS_OK")
`;
  const out = execFileSync(pythonBin, ['-c', pyTest], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.match(out, /PYTHON_KRONOS_OK/);

  // Static check: zero leaked inline stdout=open(...) or bash -c interpolation in main.py
  const src = fs.readFileSync(mainPyPath, 'utf8');
  assert.ok(!src.includes('stdout=open('), 'main.py no debe dejar descriptores abiertos con stdout=open(...)');
  assert.ok(!src.includes('["/bin/bash", "-c"'), 'main.py no debe interpolar comandos con /bin/bash -c');
}

async function testOptimizeTickerHotReloadFirst() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-opt-ticker-'));
  let reloadHits = 0;

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/reload-presets') {
      reloadHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, updatedEngines: 4 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  try {
    const mockSmc = path.join(tmpDir, 'mock_smc_search.sh');
    const mockPm2Log = path.join(tmpDir, 'pm2_invocations.log');
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });

    fs.writeFileSync(
      mockSmc,
      `#!/bin/bash
MODE="$2"
if [ "$MODE" = "tune" ]; then
  echo "[SMC-ENGINE] vela ruidosa ignorada"
  echo "TUNE_RESULT: APPLIED"
else
  echo "HEALTH_OK EURUSD"
fi
`,
      { mode: 0o755 },
    );

    // Mock pm2 that records if restart was ever called
    fs.writeFileSync(
      path.join(binDir, 'pm2'),
      `#!/bin/bash
echo "PM2_CALLED $*" >> "${mockPm2Log}"
exit 0
`,
      { mode: 0o755 },
    );

    const optLog = path.join(tmpDir, 'opt.log');
    const optErr = path.join(tmpDir, 'opt_err.log');
    const lockFile = path.join(tmpDir, 'tune.lock');
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'ops', 'optimize_ticker.sh');

    const mockPm2Bin = path.join(binDir, 'pm2');
    await execFileAsync('/bin/bash', [scriptPath, 'EURUSD'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ''}`,
        PM2_BIN: mockPm2Bin,
        JARVIS_ROOT: REPO_ROOT,
        JARVIS_RELOAD_URL: `http://127.0.0.1:${port}/reload-presets`,
        OPTIMIZE_LOG_PATH: optLog,
        OPTIMIZE_ERR_PATH: optErr,
        DETECTION_LOCK_FILE: lockFile,
        SMC_SEARCH_CMD: mockSmc,
      },
    });

    assert.equal(reloadHits, 1, 'optimize_ticker.sh debe llamar POST /reload-presets cuando TUNE_RESULT: APPLIED');
    const logTxt = fs.readFileSync(optLog, 'utf8');
    assert.match(logTxt, /HOT_RELOAD_OK/);
    assert.match(logTxt, /HEALTH_OK EURUSD/);
    assert.ok(!fs.existsSync(mockPm2Log), 'pm2 restart NO debe invocarse si hot-reload responde ok:true');

    // Fallback test: when hot-reload endpoint fails, mock PM2_BIN IS called (never real pm2)
    const fallbackLog = path.join(tmpDir, 'opt_fallback.log');
    await execFileAsync('/bin/bash', [scriptPath, 'EURUSD'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ''}`,
        PM2_BIN: mockPm2Bin,
        JARVIS_ROOT: REPO_ROOT,
        JARVIS_RELOAD_URL: `http://127.0.0.1:${port}/not-found-404`,
        OPTIMIZE_LOG_PATH: fallbackLog,
        OPTIMIZE_ERR_PATH: optErr,
        DETECTION_LOCK_FILE: lockFile,
        SMC_SEARCH_CMD: mockSmc,
      },
    });
    const fbTxt = fs.readFileSync(fallbackLog, 'utf8');
    assert.match(fbTxt, /HOT_RELOAD_FALLBACK/);
    assert.match(fbTxt, /RESTART_OK/);
    assert.ok(fs.existsSync(mockPm2Log), 'pm2 restart DEBE invocarse como fallback si hot-reload falla');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testDailyGitAutobackup() {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-autobackup-'));
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'ops', 'daily_git_autobackup.sh');

  try {
    execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.email', 'test@jarvis.local'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.name', 'Jarvis Test'], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpRepo });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: tmpRepo });

    const baseEnv = {
      ...process.env,
      JARVIS_REPO_DIR: tmpRepo,
      JARVIS_SKIP_SYSTEMD_CHECK: '1',
    };

    // 1. Clean working tree -> noop, ZERO empty commits added!
    const outClean = execFileSync('/bin/bash', [scriptPath], { env: baseEnv, encoding: 'utf8' });
    assert.match(outClean, /noop: árbol limpio/);
    const countAfterClean = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim(),
    );
    assert.equal(countAfterClean, 1, 'No debe crear commits vacíos cuando el árbol está limpio');

    // 2. Dirty tree DURING weekly cycle -> skip without committing!
    fs.writeFileSync(path.join(tmpRepo, 'state.json'), '{"updated":1}\n');
    const outWeekly = execFileSync('/bin/bash', [scriptPath], {
      env: { ...baseEnv, JARVIS_FORCE_WEEKLY_ACTIVE: '1' },
      encoding: 'utf8',
    });
    assert.match(outWeekly, /skip: ciclo semanal en ejecución/);
    const countDuringWeekly = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim(),
    );
    assert.equal(countDuringWeekly, 1, 'No debe commitear mientras corre el ciclo semanal');

    // 3. Dirty tree outside weekly cycle -> commits once, next run is noop again!
    const outDirty = execFileSync('/bin/bash', [scriptPath], { env: baseEnv, encoding: 'utf8' });
    assert.match(outDirty, /commit ok/);
    const countAfterDirty = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim(),
    );
    assert.equal(countAfterDirty, 2, 'Debe crear exactamente 1 commit cuando hay cambios reales');

    const outSecondClean = execFileSync('/bin/bash', [scriptPath], { env: baseEnv, encoding: 'utf8' });
    assert.match(outSecondClean, /noop: árbol limpio/);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
}

function testBotDepsAndEcosystem() {
  const depsOut = execFileSync('/bin/bash', [path.join(REPO_ROOT, 'scripts/ops/check_bot_deps.sh')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(depsOut, /BOT_DEPS_CHECK OK/);

  const ecoTxt = fs.readFileSync(path.join(REPO_ROOT, 'ecosystem.config.cjs'), 'utf8');
  assert.match(ecoTxt, /\/root\/\.nvm\/versions\/node\/v24\.19\.0\/bin/);
}

function testEvaluateConfigsHealthProposalVsApplied() {
  const cfgs = {
    JP225: { enabled: true },
    USDCAD: { enabled: false },
    AUDCHF: {
      enabled: false,
      sessions: { ASIA: { oteChoch15m: { enabled: false, minScore: 8 } } },
    },
    EURUSD: {
      enabled: true,
      sessions: { NY: { bos5m: { enabled: true, minScore: 4 } } },
    },
  };

  // Unapplied PROPUESTA (Golden Rule default from run_weekly.py) must NOT fail health_check
  const propRes = evaluateConfigsHealth(cfgs, {
    status: 'PROPUESTA',
    disables: [
      { ticker: 'AUDCHF', session: 'ASIA', trigger: 'oteChoch15m' },
      { ticker: 'EURUSD', session: 'NY', trigger: 'bos5m' },
    ],
    enables: [],
  });
  assert.equal(propRes.status, 'PASS');
  assert.match(propRes.detail, /propuesta semanal sin auto-apply/);

  // USDCAD enabled=true MUST fail immediately
  const badUsdcad = evaluateConfigsHealth({ ...cfgs, USDCAD: { enabled: true } }, null);
  assert.equal(badUsdcad.status, 'FAIL');
  assert.match(badUsdcad.detail, /USDCAD/);

  // Applied trigger-state with live enabled=true ticker still active MUST fail, while WATCH (enabled=false) is ignored
  const appliedFail = evaluateConfigsHealth(cfgs, {
    status: 'APPLIED',
    applied: true,
    disables: [
      { ticker: 'AUDCHF', session: 'ASIA', trigger: 'oteChoch15m' },
      { ticker: 'EURUSD', session: 'NY', trigger: 'bos5m' },
    ],
    enables: [],
  });
  assert.equal(appliedFail.status, 'FAIL');
  assert.match(appliedFail.detail, /EURUSD\/NY\/bos5m/);
}

async function main() {
  testEvaluateKronosHealthPayload();
  testEvaluateConfigsHealthProposalVsApplied();
  testKronosMainPythonHealthAndValidation();
  await testOptimizeTickerHotReloadFirst();
  testDailyGitAutobackup();
  testBotDepsAndEcosystem();
  console.log('TEST_P5_KRONOS_AND_HYGIENE_OK (6/6 suites passed)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
