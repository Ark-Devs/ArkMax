#!/usr/bin/env node
// `arkmax` command-line client. Runs inside ArkMax panes (env: ARKMAX_PORT, ARKMAX_TOKEN) on ArkMax's own runtime.
// usage: arkmax help
const http = require('http');
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const args = argv.filter((a) => a !== '--json');
const cmd = args.shift();

function flag(name, fallback) {
  const i = args.indexOf('--' + name);
  if (i === -1) return fallback;
  const v = args[i + 1];
  args.splice(i, v === undefined || v.startsWith('--') ? 1 : 2);
  return v === undefined || v.startsWith('--') ? true : v;
}

function fail(msg, code = 1) {
  process.stderr.write('arkmax: ' + msg + '\n');
  process.exit(code);
}

function call(name, body) {
  const port = process.env.ARKMAX_PORT;
  const token = process.env.ARKMAX_TOKEN;
  if (!port || !token) fail('not inside an ArkMax pane (ARKMAX_PORT / ARKMAX_TOKEN missing)');
  const data = JSON.stringify(body || {});
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: Number(port), path: '/v1/' + name, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: 'Bearer ' + token },
    }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        let r;
        try { r = JSON.parse(out || '{}'); } catch { r = { error: out || 'bad response' }; }
        if (res.statusCode >= 400 || r.error) fail(r.error || ('HTTP ' + res.statusCode));
        resolve(r);
      });
    });
    req.on('error', (e) => fail('cannot reach ArkMax: ' + e.message));
    req.end(data);
  });
}

const print = (r, human) => process.stdout.write((json ? JSON.stringify(r, null, 2) : human(r)) + '\n');

(async () => {
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(fs.readFileSync(path.join(__dirname, 'arkmax-agent.md'), 'utf8'));
      return;

    case 'panes': {
      const r = await call('panes');
      print(r, () => r.panes.map((p) =>
        `${p.self ? '*' : ' '} ${p.n}  ${p.agent.padEnd(8)} ${p.status.padEnd(7)} ${p.name}  ${p.cwd}` +
        (p.lastPrompt ? `\n      last prompt: ${p.lastPrompt}` : '')).join('\n') +
        `\n(${r.panes.length}/${r.max} panes in workspace "${r.workspace}"; * = you)`);
      return;
    }

    case 'new-pane': {
      const agent = flag('agent', 'shell');
      const prompt = flag('prompt');
      const cwd = flag('cwd');
      const name = flag('name');
      const r = await call('new-pane', { agent, prompt: typeof prompt === 'string' ? prompt : '', cwd: typeof cwd === 'string' ? path.resolve(cwd) : '', name: typeof name === 'string' ? name : '' });
      print(r, () => `opened pane ${r.n} (${r.agent}) in ${r.cwd}`);
      return;
    }

    case 'send': {
      const noEnter = flag('no-enter', false) === true;
      const [n, ...text] = args;
      if (!n || !text.length) fail('usage: arkmax send <pane> "text" [--no-enter]');
      const r = await call('send', { pane: n, text: text.join(' '), enter: !noEnter });
      print(r, () => `sent to pane ${r.n}`);
      return;
    }

    case 'read': {
      const lines = Number(flag('lines', 60));
      const wait = flag('wait-idle');
      const [n] = args;
      if (!n) fail('usage: arkmax read <pane> [--lines 60] [--wait-idle <seconds>]');
      const r = await call('read', { pane: n, lines, waitIdle: wait === true ? 120 : Number(wait || 0) });
      print(r, () => `--- pane ${r.n} (${r.agent}, ${r.status}) ---\n${r.text}`);
      return;
    }

    case 'context': {
      const sub = args.shift() || 'get';
      if (sub === 'add') {
        const text = args.join(' ');
        if (!text) fail('usage: arkmax context add "text"');
        const r = await call('context', { op: 'add', text });
        print(r, () => 'noted');
      } else if (sub === 'clear') {
        const r = await call('context', { op: 'clear' });
        print(r, () => 'cleared');
      } else {
        const r = await call('context', { op: 'get' });
        print(r, () => r.notes || '(no shared notes yet)');
      }
      return;
    }

    case 'notify': {
      const text = args.join(' ');
      if (!text) fail('usage: arkmax notify "text"');
      const r = await call('notify', { text });
      print(r, () => 'notified');
      return;
    }

    case 'close': {
      const [n] = args;
      if (!n) fail('usage: arkmax close <pane>');
      const r = await call('close', { pane: n });
      print(r, () => `closed pane ${r.n}`);
      return;
    }

    default:
      fail(`unknown command "${cmd}". Run: arkmax help`);
  }
})();
