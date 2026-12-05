'use strict';

const harness = require('./harness');

function stmtCount(body) {
  const m = /-- (\d+) statements recorded/.exec(body);
  return m ? parseInt(m[1], 10) : 0;
}

function takeLine(body, name) {
  const re = new RegExp(`${harness.mark(name + ' ')}([^\\n]*)\\n`);
  const m = re.exec(body);
  if (!m) return [null, body];
  return [m[1], body.slice(0, m.index) + body.slice(m.index + m[0].length)];
}

function takeStrings(body) {
  const marker = harness.mark('ENVLOG-STRINGS\n');
  const idx = body.indexOf(marker);
  if (idx !== -1) {
    return [body.slice(0, idx), body.slice(idx + marker.length)];
  }
  return [body, null];
}

function statusLine(body) {
  const status = /^-- (run status:[^\n]*)/m.exec(body);
  if (status) process.stderr.write('[*] ' + status[1] + '\n');
}

module.exports = { stmtCount, takeLine, takeStrings, statusLine };
