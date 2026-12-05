'use strict';

const fs = require('fs');
const vmmap = require('./vmmap');
const vmmap14 = require('./vmmap14');
const harness = require('./harness');
const trace = require('./traceout');
const tidy = require('./tidy');
const { runCandidates } = require('./parallel');

const SPIN_CHECKS = 24;

function isBootstrapFailureBeforePayload(body) {
  const lines = String(body || '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*--\s*run status:/i.test(line));
  if (start < 0) return false;
  const statusLines = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*--\s*\d+\s+statements recorded\b/i.test(line)) break;
    if (!/^\s*--/.test(line)) break;
    statusLines.push(line);
  }
  const status = statusLines.join('\n');
  return /\bscript error\b/i.test(status)
    && /Environment compatibility check failed\s*\(PC-R01\)/i.test(status);
}

function patchChunk(src, file, chunkTag, mapper) {
  try {
    return mapper.patchEntries(src, file, chunkTag);
  } catch (e) {
    process.stderr.write(`[!] could not instrument chunk (${e.message})\n`);
    return src;
  }
}

async function run(job) {
  const { args } = job;
  const devirtOn = !args.noDevirt;
  const fullCapture = process.env.DEOB_FULL_CAPTURE === '1'
    || (job.debug && process.env.DEOB_FULL_CAPTURE !== '0');
  const source = job.source;
  const mapper = job.obfuscator === 'Luraph v14.x' ? vmmap14 : vmmap;

  let patched;
  try {
    patched = args.noHooks ? source : mapper.patchEntries(source, job.sourcePath, harness.chunkKey(source));
  } catch (e) {
    process.stderr.write(`[!] AST parse failed: ${e.message}\n`);
    throw e;
  }

  patched = mapper.patchSpin(patched);

  const cachePath = harness.loadP2dCache(job.input);
  const runner = new harness.Runner(job);

  const skip = [];
  const chunks = {};
  const chunkPaths = [];
  let body = null;
  let trapped = null;
  const prelude = args.preludeFile ? fs.readFileSync(args.preludeFile, 'latin1') : undefined;
  let cfg = null;

  for (let attempt = 1; attempt <= args.maxRuns; attempt++) {
    cfg = {
      time_budget: args.budget,
      dump_strings: args.strings || fullCapture,
      executor: args.executor,
      skip_protos: skip,
      devirt: devirtOn,
      defer_protos_for_chunks: attempt < args.maxRuns,
      full_capture: fullCapture,
      call_log: fullCapture,
      call_log_full: fullCapture,
      spin: SPIN_CHECKS,
    };
    if (args.inputText) cfg.input_text = args.inputText;
    if (prelude !== undefined) cfg.prelude = prelude;
    if (args.noFold) cfg.fold = false;
    if (args.cfgJson) Object.assign(cfg, args.cfgJson);

    process.stderr.write(`[*] tracing ${job.input} (run ${attempt})...\n`);
    const res = await runner.run(patched, cfg, chunks);
    body = res.body;

    if (!body) {
      throw new Error(res.err || 'Trace failed without output');
    }

    body = harness.takeP2d(body);

    const { chunks: found, incomplete, body: cleanBody } = harness.takeChunks(body);
    for (const item of incomplete) process.stderr.write(`[!] dynamic VM chunk ${item.key} was not reconstructed: ${item.reason}\n`);
    body = cleanBody;
    let added = 0;
    for (const [key, src] of found) {
      if (!chunks[key]) {
        const file = job.write(job.path(`.chunk_${key}.luau`), src, 'latin1');
        chunkPaths.push(file);
        chunks[key] = mapper.patchSpin(args.noHooks ? src : patchChunk(src, file, key, mapper));
        added++;
      }
    }
    if (added > 0) {
      process.stderr.write(`[*] script loadstring'd ${added} new VM chunk(s); instrumenting and re-running\n`);
      continue;
    }

    const trig = new RegExp(harness.mark('TRIGGER ') + '(\\d+)').exec(body);
    if (trapped !== null && trace.stmtCount(body) < trace.stmtCount(trapped.body)) {
      process.stderr.write(`[*] disabling function #${skip[skip.length - 1]} made script stop earlier: keeping run ${attempt - 1}\n`);
      body = trapped.body;
      harness.useMark(trapped.mark);
      skip.pop();
      break;
    }
    if (!trig) break;

    trapped = { body, mark: harness.getMark() };
    const pid = parseInt(trig[1], 10);
    if (skip.includes(pid)) {
      process.stderr.write(`[!] anti-tamper trigger ${pid} fired again; giving up on reruns\n`);
      break;
    }
    process.stderr.write(`[*] anti-tamper trap reached through function #${pid}; disabling it and re-running\n`);
    if (attempt < args.maxRuns) skip.push(pid);
  }

  body = harness.p2dMiss(body, cachePath);
  body = body.replace(new RegExp(harness.mark('TRIGGER ') + '\\d+\\n?', 'g'), '');

  const [protosJson, b1] = trace.takeLine(body, 'PROTOS');
  body = b1;
  const [force, b2] = trace.takeLine(body, 'FORCE');
  body = b2;
  if (force && devirtOn) process.stderr.write(`[*] constants decoded on request: ${force}\n`);

  const [unscrambled, b3] = trace.takeLine(body, 'UNSCRAMBLED');
  body = b3;
  if (unscrambled && devirtOn)
    process.stderr.write(`[*] ${unscrambled} function(s) scrambled by LPH_CRASH(): dumped as created\n`);

  const [b4, strings] = trace.takeStrings(body);
  body = b4;
  trace.statusLine(body);

  function writeTrace() {
    const bootstrapError = isBootstrapFailureBeforePayload(body);
    const cleaned = tidy.tidy(body, {
      preamble: !args.keepPreamble && !bootstrapError,
      preserveDiagnostics: bootstrapError,
    });
    const header = devirtOn ? '-- Devirtualization unavailable. Runtime trace follows.\n' : '';
    const skipped = skip.length ? `-- anti-tamper trap functions disabled: ${skip.map(p => '#' + p).join(', ')}\n` : '';
    return job.write(job.tracePath, header + skipped + cleaned);
  }

  if (strings) job.write(job.path('.strings.txt'), strings);

  const dpath = job.path('.devirt.luau');
  if (protosJson && (devirtOn || job.debug)) {
    const ppath = job.path('.protos.json');
    if (protosJson.startsWith('error:')) {
      process.stderr.write(`[!] proto capture failed: ${protosJson}\n`);
    } else {
      job.write(ppath, protosJson);
      if (devirtOn) {
        const cfgData = {
          source_path: job.sourcePath,
          trace_path: job.tracePath,
          debug: job.debug,
          obfuscator: job.obfuscator,
          luau_exe: runner.luau,
          patched: patched,
          cfg: cfg,
          chunks: chunks,
          path2d: harness.getP2dCache(),
          run_text: harness.traceText(body),
          ppath: ppath,
          dpath: dpath,
          chunk_paths: chunkPaths,
          args: {
            timeout: args.timeout,
            devirt_rounds: args.devirtRounds,
          },
        };
        try {
          await runCandidates(cfgData, job);
        } catch (e) {
          process.stderr.write('[!] devirtualization failed: ' + (e.message || e) + '\n');
          return writeTrace();
        }
      }
    }
  }

  if (devirtOn && fs.existsSync(dpath)) {
    const lifted = fs.readFileSync(dpath, 'utf8');
    const nilCalls = (lifted.match(/\(nil\)\(/g) || []).length;
    const lines = lifted.split('\n').length;
    if (nilCalls < 50 || nilCalls * 100 < lines) {
      return dpath;
    }
    process.stderr.write(`[!] the devirtualized output is broken (${nilCalls} calls of nil); writing behaviour trace instead\n`);
    if (!job.debug) { try { fs.unlinkSync(dpath); } catch {} }
    return writeTrace();
  }

  if (devirtOn) {
    process.stderr.write('[!] devirtualization produced no output; writing behaviour trace\n');
  }
  return writeTrace();
}

async function runGeneric(job) {
  const { args } = job;
  const cachePath = harness.loadP2dCache(job.input);
  const runner = new harness.Runner(job);
  const cfg = {
    time_budget: args.budget,
    executor: args.executor,
    dump_strings: args.strings,
  };
  if (args.inputText) cfg.input_text = args.inputText;
  if (args.noFold) cfg.fold = false;
  if (args.cfgJson) Object.assign(cfg, args.cfgJson);

  process.stderr.write(`[*] tracing ${job.input}...\n`);
  const res = await runner.run(job.source, cfg);
  if (!res.body) {
    throw new Error(res.err || 'Trace failed without output');
  }
  let body = harness.takeP2d(res.body);
  body = harness.p2dMiss(body, cachePath);
  const { body: cleanBody } = harness.takeChunks(body);
  body = cleanBody;
  const [b2, strings] = trace.takeStrings(body);
  body = b2;

  job.write(job.tracePath, tidy.tidy(body, { preamble: false }));
  if (strings) job.write(job.path('.strings.txt'), strings);
  trace.statusLine(body);
  return job.tracePath;
}

module.exports = { run, runGeneric, isBootstrapFailureBeforePayload };
