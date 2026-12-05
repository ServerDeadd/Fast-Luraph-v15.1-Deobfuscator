'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const HERE = __dirname;
const BIN = path.join(HERE, '..', 'bin');

// On Linux, run luau under a hard virtual-memory limit so a runaway trace
// (a loop that balloons the capture tables/buffers) dies with a clean ENOMEM
// instead of being OOM-killed and taking the whole service down with a 502.
// Default 4 GB stays under a typical 6 GB service cgroup with room for node+python.
// DEOB_LUAU_MEM_KB=0 disables it. No-op off Linux (Windows/mac have RAM to spare).
function luauCmd(luau, args) {
  const memKb = process.env.DEOB_LUAU_MEM_KB || '4194304';
  if (process.platform === 'linux' && memKb !== '0') {
    const q = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
    const line = `ulimit -v ${parseInt(memKb, 10)} 2>/dev/null; exec ${[luau, ...args].map(q).join(' ')}`;
    return ['/bin/bash', ['-c', line]];
  }
  return [luau, args];
}
const LUAU_URL = 'https://github.com/luau-lang/luau/releases/latest/download/luau-windows.zip';

// Protocol constants shared with the Python core and the Luau runtime (see
// protocol.json at the repo root and runtime/envlog.luau's PROTO table).
const PROTO = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'protocol.json'), 'utf8'));
const HEARTBEAT = PROTO.heartbeat_seconds;
const STALL = PROTO.stall_seconds;

function protoLua() {
  const ch = PROTO.chunk_hash;
  return `local PROTO = { hash_mult = ${ch.multiplier}, hash_mod = ${ch.modulus}, hash_stride = ${ch.stride}, chunk_min = ${ch.min_len} }`;
}
const PROTO_LINE_RE = /local PROTO = \{[^}]*\}/;

// Per-run protocol nonce: buildHarness generates it and prepends `local
// __MARK` before envlog.luau; every \0 marker the runtime prints carries it.
// The analyzed script never learns it, so it cannot forge protocol lines.
let MARK = '';
function mark(s) { return '\x00' + MARK + s; }

function _ensureExec(p) {
  if (process.platform !== 'win32' && fs.existsSync(p)) {
    try { fs.accessSync(p, fs.constants.X_OK); }
    catch (_) { try { fs.chmodSync(p, 0o755); } catch (_2) {} }
  }
  return p;
}

let _luauExe = null;
function findLuau() {
  if (_luauExe) return _ensureExec(_luauExe);
  const exe = process.platform === 'win32' ? 'luau.exe' : 'luau';
  const local = path.join(BIN, exe);
  if (fs.existsSync(local)) { _luauExe = _ensureExec(local); return _luauExe; }
  const pathEnv = process.env.PATH || '';
  for (const d of pathEnv.split(path.delimiter)) {
    const p = path.join(d, exe);
    if (fs.existsSync(p)) { _luauExe = _ensureExec(p); return _luauExe; }
  }
  if (process.platform !== 'win32') {
    throw new Error('luau not found: build it with build_luau.py or put it in ' + BIN);
  }
  process.stderr.write('[*] downloading Luau runtime...\n');
  process.stderr.write('[!] stock Luau lacks Vector3 members: build the patched runtime with build_luau.py\n');
  fs.mkdirSync(BIN, { recursive: true });
  const zipPath = path.join(BIN, 'luau.zip');
  _downloadSync(LUAU_URL, zipPath);
  _extractZip(zipPath, BIN, ['luau.exe', 'luau-ast.exe']);
  fs.unlinkSync(zipPath);
  _luauExe = local;
  return local;
}

function luauAst() {
  const exe = process.platform === 'win32' ? 'luau-ast.exe' : 'luau-ast';
  const local = path.join(BIN, exe);
  if (fs.existsSync(local)) return _ensureExec(local);
  const pathEnv = process.env.PATH || '';
  for (const d of pathEnv.split(path.delimiter)) {
    const p = path.join(d, exe);
    if (fs.existsSync(p)) return _ensureExec(p);
  }
  throw new Error('luau-ast not found: build it with `python build_luau.py` (needs git, cmake, a C++ compiler) or put it in ' + BIN);
}

function _downloadSync(url, dest) {
  const out = fs.openSync(dest, 'w');
  const cmd = process.platform === 'win32'
    ? ['powershell', '-Command', `Invoke-WebRequest -Uri '${url}' -OutFile '${dest}'`]
    : ['curl', '-sL', url, '-o', dest];
  execFileSync(cmd[0], cmd.slice(1), { stdio: 'inherit' });
  fs.closeSync(out);
}

function _extractZip(zipPath, destDir, names) {
  if (process.platform === 'win32') {
    const cmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead('${zipPath}'); foreach($e in $z.Entries){if(${names.map(n => `'${n}'`).join(',')}.Contains($e.Name)){[System.IO.Compression.ZipFileExtensions]::ExtractToFile($e,'${destDir}\\\\'+$e.Name,$true)}};$z.Dispose()`;
    execFileSync('powershell', ['-Command', cmd]);
  } else {
    execFileSync('unzip', ['-o', zipPath, ...names, '-d', destDir]);
  }
}

function longString(s) {
  let level = 0;
  while (s.includes(']' + '='.repeat(level) + ']')) level++;
  const eq = '='.repeat(level);
  return '[' + eq + '[\n' + s + ']' + eq + ']';
}

function luaValue(v) {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (Array.isArray(v)) return '{' + v.map(luaValue).join(', ') + '}';
  if (typeof v === 'string')
    return '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r') + '"';
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'object')
    return '{' + Object.entries(v).map(([k, val]) => `[${luaValue(k)}] = ${luaValue(val)}`).join(', ') + '}';
  return String(v);
}

function chunkKey(src) {
  const bytes = Buffer.from(src, 'latin1');
  let h = 0;
  for (const b of bytes) h = ((h * PROTO.chunk_hash.multiplier + b) % PROTO.chunk_hash.modulus);
  return `${bytes.length}_${h}`;
}

const P2D_CACHE = new Map();

function p2dCachePath(inputPath) {
  return inputPath.replace(/\.(luau?|txt)?$/, '.path2d');
}

function loadP2dCache(inputPath) {
  const cp = p2dCachePath(inputPath);
  P2D_CACHE.clear();
  if (fs.existsSync(cp)) {
    const lines = fs.readFileSync(cp, 'utf8').split('\n');
    for (const line of lines) {
      const tab = line.indexOf('\t');
      if (tab > 0) P2D_CACHE.set(line.slice(0, tab), line.slice(tab + 1));
    }
    process.stderr.write(`[*] replaying ${P2D_CACHE.size} recorded Path2D results from ${cp}\n`);
  }
  return cp;
}

function takeP2d(body) {
  const p2d = [];
  body = body.replace(new RegExp(mark('P2D ') + '([^\\t\\n]+)\\t([^\\n]*)\\n', 'g'), (_, k, v) => {
    p2d.push([k, v]);
    return '';
  });
  const nmodel = p2d.filter(([, v]) => v.endsWith('\tmodel')).length;
  if (nmodel) process.stderr.write(`[*] ${nmodel} Path2D answers computed by the offline engine model\n`);
  return body;
}

function p2dMiss(body, cachePath) {
  if (!body.includes(mark('P2DMISS'))) return body;
  process.stderr.write(`[!] Path2D call outside the offline model; replay data can be read from ${cachePath}\n`);
  return body.replace(new RegExp(mark('P2DMISS') + '\\n', 'g'), '');
}

// The analyzed script can climb the Lua stack with getfenv(2+) from inside any
// callback the harness calls into (and from the runner coroutine body), so
// every harness closure it can reach must not carry the real globals: a shield
// environment (stdlib only, no loadstring/getfenv/setfenv/_G) is set on the
// function wrapping the runtime below. Sensitive values (__MARK, __SOURCE, ...)
// are parameters of that wrapper, i.e. upvalues -- getfenv only hands out
// environment tables, so they stay invisible. The outer chunk's own frames are
// unreachable: getfenv levels cannot cross the coroutine resume boundary.
const SHIELD_STDLIB = `{
        string = string, math = math, table = table, os = os, debug = debug,
        coroutine = coroutine, bit32 = bit32, buffer = buffer, utf8 = utf8, vector = vector,
        type = type, typeof = typeof, pairs = pairs, ipairs = ipairs, next = next,
        select = select, rawget = rawget, rawset = rawset, rawequal = rawequal,
        rawlen = rawlen, setmetatable = setmetatable, getmetatable = getmetatable,
        tostring = tostring, tonumber = tonumber, error = error, assert = assert, print = print,
        pcall = pcall, xpcall = xpcall, unpack = table.unpack, newproxy = newproxy,
}`;

let runtimeCode;
function getRuntimeCode() {
  if (runtimeCode !== undefined) return runtimeCode;
  const runtimeFile = path.join(HERE, '..', 'runtime', 'envlog.luau');
  let runtime = fs.readFileSync(runtimeFile, 'utf8').replace('--!nocheck', '');

  // PROTO constants: always inject the current protocol.json values so the
  // runtime can never drift from the drivers.
  if (!PROTO_LINE_RE.test(runtime)) {
    throw new Error("runtime/envlog.luau lost its `local PROTO = {...}` line; restore it (see protocol.json)");
  }
  runtime = runtime.replace(PROTO_LINE_RE, protoLua());

  const unicodeFile = path.join(HERE, '..', 'runtime', 'unicode_data.luau');
  const robloxFile = path.join(HERE, '..', 'runtime', 'roblox_api.luau');
  const dtypesFile = path.join(HERE, '..', 'runtime', 'datatypes.luau');

  const udata = fs.existsSync(unicodeFile) ? fs.readFileSync(unicodeFile, 'ascii').replace('--!nocheck', '') : '';
  const rdata = fs.existsSync(robloxFile) ? fs.readFileSync(robloxFile, 'ascii').replace('--!nocheck', '') : '';
  const dtypes = fs.existsSync(dtypesFile) ? fs.readFileSync(dtypesFile, 'utf8').replace('--!nocheck', '') : '';
  // EncodingService's Zstd/Base64 (zstd.luau), computed for real
  const zstdFile = path.join(HERE, '..', 'runtime', 'zstd.luau');
  const zstd = fs.existsSync(zstdFile) ? fs.readFileSync(zstdFile, 'utf8').replace('--!nocheck', '') : '';

  runtimeCode = (
    'local __STDLIB = ' + SHIELD_STDLIB + '\n' +
    'local __SHIELD = setmetatable({}, { __index = __STDLIB })\n' +
    'local __UNICODE = (function()\n' + udata + '\nend)()\n' +
    'local __ROBLOX = (function()\n' + rdata + '\nend)()\n' +
    '__ROBLOX.datatypes = (function()\n' + dtypes + '\nend)()\n' +
    (zstd ? '__ROBLOX.zstd = (function()\n' + zstd + '\nend)()\n' : '') +
    'local __RAW = { getfenv = getfenv, setfenv = setfenv, loadstring = loadstring, collectgarbage = collectgarbage }\n' +
    'local __RUN = function(__MARK, __SOURCE, __CONFIG, __P2D, __CHUNKS, __UNICODE, __ROBLOX, __RAW)\n' +
    runtime + '\n' +
    'end\n' +
    'setfenv(__RUN, __SHIELD)\n'
  );
  return runtimeCode;
}

function buildHarness(source, cfg, chunks = {}) {
  MARK = crypto.randomBytes(PROTO.nonce_hex_bytes).toString('hex');
  const chunksLua = '{' + Object.entries(chunks).map(([key, value]) =>
    `[${luaValue(key)}] = ${longString(value)},\n`).join('') + '}';
  const p2dLua = luaValue(Object.fromEntries(P2D_CACHE));
  return getRuntimeCode() + 'return __RUN(' + luaValue(MARK) + ', ' + longString(source) + ', ' +
    luaValue(cfg) + ',\n  ' + p2dLua + ', ' + chunksLua + ', __UNICODE, __ROBLOX, __RAW)\n';
}

let LAST_RAW = '';

async function runOnce(luau, source, cfg, hpath, timeoutSec, keepHarness, chunks = {}) {
  cfg = Object.assign({ heartbeat: HEARTBEAT }, cfg);
  const harness = buildHarness(source, cfg, chunks);
  fs.writeFileSync(hpath, harness, 'latin1');

  const { body, err } = await _communicate([luau, hpath], timeoutSec * 1000, STALL * 1000);

  if (!keepHarness && fs.existsSync(hpath)) {
    try { fs.unlinkSync(hpath); } catch {}
  }

  let stdout = body.replace(new RegExp(mark('HB') + '\\r?\\n {16384}\\r?\\n', 'g'), '').replace(/\r\n/g, '\n');
  LAST_RAW = stdout + err;
  // DEOB_RAW=<file>: keep the harness's whole output (debug prints outside the trace)
  if (process.env.DEOB_RAW) { try { fs.appendFileSync(process.env.DEOB_RAW, LAST_RAW, 'latin1'); } catch {} }
  const m = new RegExp(mark('ENVLOG-BEGIN') + '\\n([\\s\\S]*?)' + mark('ENVLOG-END')).exec(stdout);
  if (!m) {
    return { body: null, err: stdout.slice(-3000) + '\n' + err.slice(-3000) };
  }
  let result = m[1];
  for (const hp of [hpath, hpath.replace(/\\/g, '/')]) {
    if (result.includes(hp + ':')) {
      result = result.replace(new RegExp(hp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':\\d+: ', 'g'), '');
    }
  }
  return { body: result, err: null };
}

function _communicate(cmd, timeoutMs, stallMs) {
  return new Promise((resolve) => {
    const [c0, cargs] = luauCmd(cmd[0], cmd.slice(1));
    const proc = spawn(c0, cargs, { stdio: ['ignore', 'pipe', 'pipe'] });
    const outBufs = [], errBufs = [];
    let lastOutput = Date.now();
    let done = false;

    function finish() {
      if (done) return;
      done = true;
      clearInterval(watchdog);
      resolve({
        body: Buffer.concat(outBufs).toString('utf8', 0, undefined),
        err: Buffer.concat(errBufs).toString('utf8', 0, undefined),
      });
    }

    proc.stdout.on('data', b => { outBufs.push(b); lastOutput = Date.now(); });
    proc.stderr.on('data', b => { errBufs.push(b); lastOutput = Date.now(); });
    proc.on('close', finish);
    proc.on('error', err => { errBufs.push(Buffer.from(err.message)); finish(); });

    const start = Date.now();
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now - start > timeoutMs || (stallMs && now - lastOutput > stallMs)) {
        proc.kill('SIGKILL');
        errBufs.push(Buffer.from(`\ntimed out after ${Math.round((now - start) / 1000)}s`));
        finish();
      }
    }, 200);
  });
}

function takeChunks(body) {
  const found = [];
  const incomplete = [];
  const segmented = new Map();
  const kept = [];
  const legacyPrefix = mark('CHUNK ');
  const dataPrefix = mark('CHUNKDATA ');
  if (!body.includes(legacyPrefix) && !body.includes(dataPrefix)) return { chunks: found, incomplete, body };
  const lines = body.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith(legacyPrefix)) {
      const fields = line.slice(legacyPrefix.length).trim().split(/\s+/);
      if (fields.length === 3 &&
          /^\d+$/.test(fields[1]) && /^\d+$/.test(fields[2])) {
        const expectedBytes = Number(fields[1]);
        const expectedParts = Number(fields[2]);
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 ||
            !Number.isSafeInteger(expectedParts) || expectedParts < 1 || expectedParts > 100000) {
          incomplete.push({ key: fields[0], reason: 'invalid chunk header' });
          continue;
        }
        segmented.set(fields[0], {
          expectedBytes,
          expectedParts,
          parts: new Array(expectedParts),
        });
        continue;
      }

      // Backward compatibility with the previous single-line hex protocol.
      if (fields.length === 1 && i + 1 < lines.length) {
        const hex = lines[i + 1];
        if (/^[0-9a-f]*$/i.test(hex) && hex.length % 2 === 0) {
          found.push([fields[0], Buffer.from(hex, 'hex').toString('latin1')]);
          i++;
          continue;
        }
        incomplete.push({ key: fields[0], reason: 'legacy hex payload was truncated or malformed' });
        continue;
      }
    }

    if (line.startsWith(dataPrefix)) {
      const payload = line.slice(dataPrefix.length);
      const match = payload.match(/^(\S+) (\d+) ([0-9a-f]+)$/i);
      if (!match) {
        incomplete.push({ key: 'unknown', reason: 'malformed chunk data record' });
        continue;
      }
      const entry = segmented.get(match[1]);
      const part = Number(match[2]);
      if (!entry || !Number.isSafeInteger(part) || part < 1 || part > entry.expectedParts) {
        incomplete.push({ key: match[1], reason: 'chunk data arrived without a matching header' });
        continue;
      }
      if (entry.parts[part - 1] !== undefined) {
        incomplete.push({ key: match[1], reason: 'duplicate chunk data record ' + part });
        continue;
      }
      entry.parts[part - 1] = match[3];
      continue;
    }

    kept.push(line);
  }

  for (const [key, entry] of segmented) {
    const missing = [];
    for (let i = 0; i < entry.parts.length; i++) {
      if (entry.parts[i] === undefined) missing.push(i + 1);
    }
    if (missing.length) {
      incomplete.push({ key, reason: 'missing chunk data record(s): ' + missing.slice(0, 12).join(', ') });
      continue;
    }
    const hex = entry.parts.join('');
    if (hex.length % 2 !== 0) {
      incomplete.push({ key, reason: 'chunk data ended on a partial byte' });
      continue;
    }
    const bytes = Buffer.from(hex, 'hex');
    if (bytes.length !== entry.expectedBytes) {
      incomplete.push({
        key,
        reason: 'captured ' + bytes.length + ' bytes, expected ' + entry.expectedBytes,
      });
      continue;
    }
    found.push([key, bytes.toString('latin1')]);
  }

  return { chunks: found, incomplete, body: kept.join('\n') };
}

function traceText(body) {
  body = body.replace(/\x00[0-9a-f]{8,32}[^\n]*\n?/g, '');
  body = body.replace(/(?<=[ \t])(?=\S)(?:[A-Za-z]:)?[^:\n]*?\.luau:/g, 'harness:');
  body = body.replace(/harness:\d+: /g, '');
  body = body.replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  // the sign too: random offsets trace as "-3" in one run and "5" in the next
  // (must match core/harness.py trace_text: the long-lived harness compares both)
  return body.replace(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/g, '0');
}

class Runner {
  constructor(job, luau) {
    this.job = job;
    this.luau = luau || findLuau();
    this.hpath = job.tracePath + '.harness.luau';
  }

  async run(source, cfg, chunks = {}) {
    return runOnce(this.luau, source, cfg, this.hpath, this.job.args.timeout, this.job.args.keepHarness, chunks);
  }

}

module.exports = {
  findLuau, luauAst, chunkKey, longString, luaValue,
  buildHarness, runOnce, takeChunks, takeP2d, p2dMiss,
  loadP2dCache, p2dCachePath, traceText,
  Runner,
  getMark: () => MARK,
  useMark: value => { MARK = value; },
  getP2dCache: () => Object.fromEntries(P2D_CACHE),
  mark,
  HEARTBEAT, STALL,
};
