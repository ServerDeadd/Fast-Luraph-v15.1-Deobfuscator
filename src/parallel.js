'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { getPythonBin } = require('./pyenv');

const ROOT = path.join(__dirname, '..');
const BRIDGE = path.join(__dirname, 'devirt_bridge.py');
const LARGE_DUMP_BYTES = 2 * 1024 * 1024;

function candidateList(best, dumpBytes) {
  const localAppData = process.env.LOCALAPPDATA;
  const pypy = [
    process.env.DEOB_PYPY,
    path.join(ROOT, 'pypy', 'pypy3.exe'),
    path.join(ROOT, 'pypy', 'bin', 'pypy3'),
    path.join(ROOT, '..', 'pypy', 'bin', 'pypy3'),
    localAppData && path.join(localAppData, 'LuraphUnified', 'PyPy', 'pypy3.exe'),
  ].find(candidate => candidate && fs.existsSync(candidate));
  const race = best || process.env.DEOB_FAST === '0' || process.env.DEOB_PARALLEL === '1';
  const preferPyPy = pypy && (process.env.DEOB_PYPY || (!process.env.PYTHON_BIN &&
    (race || dumpBytes >= LARGE_DUMP_BYTES)));
  const spec = process.env.DEOB_PY_CANDIDATES
    || (preferPyPy ? 'pypy:1,python:1,python:2' : 'python:1,python:2,python:3');
  const labels = spec.split(',').map(label => label.trim()).filter(label => label && (label.split(':')[0] !== 'pypy' || pypy));
  const selected = race && process.env.DEOB_FAST !== '1' ? labels : labels.slice(0, 1);
  return (selected.length ? selected : ['python']).map(label => {
    const [kind, seed] = label.split(':');
    return {
      label,
      exe: kind === 'pypy' ? pypy : getPythonBin(),
      seed: seed || (kind === 'pypy' ? '0' : process.env.PYTHONHASHSEED),
    };
  });
}

function readLimit(name, fallback) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(10000, Math.min(Math.floor(value), 600000));
}

function killTree(proc) {
  if (!proc.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    killer.once('error', () => proc.kill('SIGKILL'));
    killer.once('exit', code => { if (code !== 0 && proc.exitCode === null) proc.kill('SIGKILL'); });
  } else {
    try { process.kill(-proc.pid, 'SIGKILL'); }
    catch { proc.kill('SIGKILL'); }
  }
}

function start(run, hardLimit, idleLimit, multiple) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  if (run.candidate.seed !== undefined) env.PYTHONHASHSEED = run.candidate.seed;
  if (env.DEOB_PROFILE && multiple) env.DEOB_PROFILE += run.tag;
  const proc = spawn(run.candidate.exe, ['-u', BRIDGE, 'pipeline', run.cfgPath], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  let report = '';
  let idle;
  let failure;
  let cancelled = false;
  function stop(reason) {
    failure = reason;
    killTree(proc);
  }
  function resetIdle() {
    clearTimeout(idle);
    idle = setTimeout(() => stop(`no diagnostics for ${idleLimit / 1000}s`), idleLimit);
  }
  const hard = setTimeout(() => stop(`wall-clock limit of ${hardLimit / 1000}s reached`), hardLimit);
  resetIdle();
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', data => { report += data; });
  proc.stderr.on('data', data => {
    if (!failure) resetIdle();
    process.stderr.write(data);
  });
  proc.once('error', err => { failure = err.message; });
  run.cancel = () => {
    cancelled = true;
    stop('another candidate completed');
  };
  run.done = new Promise(resolve => proc.once('close', code => {
    clearTimeout(hard);
    clearTimeout(idle);
    const checkpoint = run.cfg.dpath + '.partial';
    const full = !failure && code === 0 && fs.existsSync(run.cfg.dpath);
    if (full || (!cancelled && fs.existsSync(checkpoint))) {
      try {
        const stats = JSON.parse(report.trimEnd().split('\n').at(-1));
        if (stats.functions > 0) {
          run.stats = stats;
          run.resultPath = full ? run.cfg.dpath : checkpoint;
          run.partial = !full;
        } else {
          failure = 'no functions recovered';
        }
      } catch { failure = 'invalid lift report'; }
    }
    run.failure = failure || `exit ${code}`;
    if (failure && !cancelled) process.stderr.write(`[!] ${run.candidate.label}: ${failure}\n`);
    resolve(run);
  }));
}

async function runCandidates(cfg, job) {
  const candidates = candidateList(job.args.best, fs.statSync(cfg.ppath).size);
  const usingPyPy = candidates.length === 1 && candidates[0].label.split(':')[0] === 'pypy';
  try {
    if (usingPyPy) process.stderr.write('[*] lift runtime: PyPy\n');
    await runRace(cfg, job, candidates);
  } catch (error) {
    if (!usingPyPy || process.env.DEOB_PY_CANDIDATES) throw error;
    process.stderr.write(`[!] PyPy failed (${error.message}); retrying with CPython\n`);
    await runRace(cfg, job, [{ label: 'python:1', exe: getPythonBin(), seed: '1' }]);
  }
}

async function runRace(cfg, job, candidates) {
  const multiple = candidates.length > 1;
  const runs = candidates.map((candidate, index) => {
    const tag = multiple ? `.c${index}` : '';
    return {
      candidate,
      tag,
      cfg: { ...cfg, trace_path: cfg.trace_path + tag, ppath: cfg.ppath + tag, dpath: cfg.dpath + tag },
      cfgPath: job.path(`.cfg${tag}.json`),
    };
  });
  try {
    for (const run of runs) {
      if (multiple) fs.copyFileSync(cfg.ppath, run.cfg.ppath);
      fs.writeFileSync(run.cfgPath, JSON.stringify(run.cfg), 'utf8');
    }
    const hardLimit = readLimit('DEOB_CANDIDATE_TIMEOUT_MS', 300000);
    const idleLimit = readLimit('DEOB_CANDIDATE_IDLE_TIMEOUT_MS', 180000);
    for (const run of runs) start(run, hardLimit, idleLimit, multiple);

    const pending = new Set(runs.map(run => run.done));
    let winner;
    while (pending.size > 0) {
      const run = await Promise.race(pending);
      pending.delete(run.done);
      if (run.stats?.errors === 0 && run.stats.fallbacks === 0 && !run.partial) {
        winner = run;
        for (const other of runs) {
          if (pending.has(other.done)) other.cancel();
        }
        await Promise.all(pending);
        break;
      }
    }
    winner ||= runs.filter(run => run.stats).sort((a, b) =>
      a.stats.errors - b.stats.errors || a.stats.fallbacks - b.stats.fallbacks ||
      b.stats.functions - a.stats.functions || Number(a.partial) - Number(b.partial))[0];
    if (!winner) throw new Error(runs.map(run => `${run.candidate.label}: ${run.failure}`).join(', '));
    if (winner.resultPath !== cfg.dpath) fs.copyFileSync(winner.resultPath, cfg.dpath);
    if (winner.partial) process.stderr.write('[!] using the last completed lift after a candidate interruption\n');
    if (multiple) {
      if (job.debug) fs.copyFileSync(winner.cfg.ppath, cfg.ppath);
      process.stderr.write(`[*] selected ${winner.candidate.label} (${winner.stats.functions} functions, ${winner.stats.errors} unlifted blocks)\n`);
    }
  } finally {
    for (const run of runs) {
      if (multiple) {
        fs.rmSync(run.cfg.ppath, { force: true });
        fs.rmSync(run.cfg.dpath, { force: true });
      }
      if (!job.debug) fs.rmSync(run.cfg.dpath + '.partial', { force: true });
      if (!process.env.DEOB_KEEP_CFG) fs.rmSync(run.cfgPath, { force: true });
    }
  }
}

module.exports = { runCandidates };
