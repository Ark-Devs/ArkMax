const { app, BrowserWindow, ipcMain, dialog, clipboard } = require('electron');
const pty = require('@lydell/node-pty');
const { execFile } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (!app.requestSingleInstanceLock()) app.quit();
app.setAppUserModelId('com.arkmax.app'); // needed for Windows toast notifications

const ptys = new Map();
let nextId = 1;
let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 720,
    minHeight: 460,
    backgroundColor: '#0B0B0B',
    autoHideMenuBar: true,
    title: 'ArkMax',
    icon: path.join(__dirname, 'icon.ico'), // taskbar + alt-tab icon
    titleBarStyle: 'hidden', // own top bar; Windows keeps native min/max/close
    titleBarOverlay: { color: '#0B0B0B', symbolColor: '#EAEAEA', height: 44 },
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.loadFile('index.html');
}

const send = (...a) => win && !win.isDestroyed() && win.webContents.send(...a);

// ---------- local server: Claude Code hooks + the `arkmax` control API ----------
const hookToken = crypto.randomBytes(16).toString('hex');
let hookPort = 0;
const apiTokens = new Map(); // per-pane token -> pane id; a token only ever acts as its own pane

const readBody = (req, limit, done) => {
  let body = '';
  req.on('data', (c) => { if (body.length < limit) body += c; });
  req.on('end', () => done(body));
};

const hookServer = http.createServer((req, res) => {
  if (req.url.startsWith('/v1/')) return api(req, res);
  const [, token, id, event] = req.url.split('/');
  if (token !== hookToken) { res.writeHead(403).end(); return; }
  readBody(req, 65536, (body) => {
    let msg = '';
    let session = '';
    let prompt = '';
    try { const j = JSON.parse(body); msg = j.message || ''; session = j.session_id || ''; prompt = j.prompt || ''; } catch { /* plain curl */ }
    send('agent:event', Number(id), event, msg, session, prompt);
    res.writeHead(204).end();
  });
});

// The renderer owns workspaces and panes, so API calls are forwarded there and answered over IPC.
let reqSeq = 0;
const pendingApi = new Map();
ipcMain.on('api:reply', (_e, rid, result) => { const r = pendingApi.get(rid); if (r) { pendingApi.delete(rid); r(result); } });
const askRenderer = (paneId, cmd, args, ms) => new Promise((resolve) => {
  const rid = ++reqSeq;
  pendingApi.set(rid, resolve);
  send('api:req', rid, paneId, cmd, args);
  setTimeout(() => { if (pendingApi.delete(rid)) resolve({ error: 'ArkMax did not answer in time' }); }, ms);
});

const API_CMDS = new Set(['panes', 'new-pane', 'send', 'read', 'notify', 'context', 'close']);
function api(req, res) {
  const reply = (code, obj) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
  // only local CLI calls: no browser pages (Origin) and no DNS-rebinding tricks (Host)
  if (req.headers.origin || req.headers.host !== `127.0.0.1:${hookPort}`) return reply(403, { error: 'forbidden' });
  const paneId = apiTokens.get((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!paneId) return reply(401, { error: 'not an ArkMax pane (missing or stale ARKMAX_TOKEN)' });
  const cmd = req.url.slice(4).split('?')[0];
  if (req.method !== 'POST' || !API_CMDS.has(cmd)) return reply(404, { error: 'unknown command: ' + cmd });
  readBody(req, 1 << 20, async (body) => {
    let args = {};
    try { args = body ? JSON.parse(body) : {}; } catch { return reply(400, { error: 'body must be JSON' }); }
    const result = await askRenderer(paneId, cmd, args, cmd === 'read' || cmd === 'new-pane' ? 190000 : 30000);
    reply(result && result.error ? 400 : 200, result || {});
  });
}
hookServer.listen(0, '127.0.0.1', () => { hookPort = hookServer.address().port; });

const hookUrl = (id, event) => `http://127.0.0.1:${hookPort}/${hookToken}/${id}/${event}`;
const tmpDir = path.join(os.tmpdir(), 'ArkMax');

function claudeSettings(id) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const curl = (event) => [{ hooks: [{ type: 'command', command: `curl -s -m 2 -X POST --data-binary @- ${hookUrl(id, event)}` }] }];
  const file = path.join(tmpDir, `claude-${process.pid}-${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: curl('running'), Notification: curl('notify'), Stop: curl('done') } }));
  return file;
}

const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";

// Wrap whatever prompt the user's profile set: tab title = folder, OSC 7 = full cwd for the sidebar.
// UTF-8 in and out, so text from agents and the arkmax CLI isn't mangled by the legacy console code page.
const PROMPT_HOOK =
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8; " +
  "$__arkPrompt = $function:prompt; function global:prompt { $p = (Get-Location).Path; " +
  "$Host.UI.RawUI.WindowTitle = Split-Path -Leaf $p; " +
  "[Console]::Write([char]27 + ']7;file:///' + ($p -replace '\\\\','/') + [char]7); & $__arkPrompt }";

// The `arkmax` CLI ships unpacked next to the app; every pane gets it on PATH.
const cliDir = path.join(__dirname, 'cli').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
const MANUAL = path.join(cliDir, 'arkmax-agent.md');
const CODEX_NOTE = 'You are running inside ArkMax, a multi-pane terminal for coding agents. Run `arkmax help` once to learn how to open new agent panes, read or message other panes in this workspace, and share notes with them.';

// resume: Claude session id to reopen, or true for "the agent's last session" (restored workspaces)
// prompt: first message for the new agent (Claude and Codex take it as an argument)
function agentCommand(agent, id, resume, prompt) {
  const first = prompt ? ' ' + psQuote(prompt) : '';
  if (agent === 'claude') {
    const r = typeof resume === 'string' && /^[\w-]+$/.test(resume) ? ' --resume ' + resume : resume ? ' --continue' : '';
    return '& claude' + r + ' --settings ' + psQuote(claudeSettings(id)) + ' --append-system-prompt-file ' + psQuote(MANUAL) + first;
  }
  if (agent === 'codex') {
    const base = resume ? '& codex resume --last' : '& codex';
    return base + ' -c tui.notifications=true -c ' + psQuote('developer_instructions=' + CODEX_NOTE) + (resume ? '' : first);
  }
  if (agent && agent !== 'shell') return '& ' + agent;
  return '';
}
const TAKES_PROMPT_ARG = new Set(['claude', 'codex']);

ipcMain.handle('pty:create', (_e, { cols, rows, cwd, agent, run, resume, prompt }) => {
  const id = nextId++;
  const shell = process.env.ARKMAX_SHELL || 'powershell.exe';
  const isPs = /powershell|pwsh/i.test(shell);
  const start = [PROMPT_HOOK, run || agentCommand(agent, id, resume, prompt)].filter(Boolean).join('; ');
  const token = crypto.randomBytes(24).toString('hex');
  apiTokens.set(token, id);
  const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  // don't let a parent Claude Code session's vars leak into agents started here
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE_?CODE/i.test(k)));
  const p = pty.spawn(shell, isPs ? ['-NoLogo', '-NoExit', '-Command', start] : [], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: dir,
    useConptyDll: true, // bundled modern ConPTY (as in Windows Terminal); Windows 10's built-in one misplaces the cursor
    env: {
      ...env,
      TERM_PROGRAM: 'arkmax',
      ARKMAX_PANE_ID: String(id),
      ARKMAX_HOOK: hookUrl(id, 'notify'),
      ARKMAX_PORT: String(hookPort),
      ARKMAX_TOKEN: token,
      ARKMAX_NODE: process.execPath, // the CLI runs on ArkMax's own runtime, no Node install needed
      PATH: cliDir + path.delimiter + (env.PATH || env.Path || ''),
    },
  });
  p.onData((d) => send('pty:data', id, d));
  p.onExit(() => {
    ptys.delete(id);
    apiTokens.delete(token);
    fs.rm(path.join(tmpDir, `claude-${process.pid}-${id}.json`), { force: true }, () => {});
    send('pty:exit', id);
  });
  ptys.set(id, p);
  return { id, cwd: dir, promptSent: !!prompt && !run && TAKES_PROMPT_ARG.has(agent) };
});
ipcMain.on('win:fullscreen', () => win && win.setFullScreen(!win.isFullScreen()));
ipcMain.on('pty:write', (_e, id, d) => ptys.get(id)?.write(d));
ipcMain.on('pty:resize', (_e, id, c, r) => {
  try { ptys.get(id)?.resize(c, r); } catch { /* pty already gone */ }
});
ipcMain.on('pty:kill', (_e, id) => ptys.get(id)?.kill());

// ---------- environment ----------
const which = (bin) => new Promise((res) =>
  execFile('where.exe', [bin], { timeout: 3000, windowsHide: true }, (err, out) => res(err ? null : out.split(/\r?\n/)[0].trim() || null)));

ipcMain.handle('host:info', () => ({ hostName: os.hostname(), home: os.homedir(), version: app.getVersion() }));
ipcMain.handle('agents:detect', async (_e, bins) => {
  const found = {};
  await Promise.all(bins.map(async (b) => { found[b] = await which(b); }));
  return found;
});
ipcMain.handle('git:branch', (_e, cwd) => new Promise((res) =>
  execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 1500, windowsHide: true }, (err, out) => res(err ? null : out.trim()))));
ipcMain.handle('dialog:folder', async (_e, start) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: start });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('inventory', () => inventory());
ipcMain.handle('clip:read', () => clipboard.readText());
ipcMain.on('clip:write', (_e, t) => clipboard.writeText(String(t || '')));

// ---------- saved workspaces ----------
const stateFile = () => path.join(app.getPath('userData'), 'workspaces.json');
function saveState(json) {
  try {
    const tmp = stateFile() + '.tmp';
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, stateFile()); // atomic: a crash mid-write never leaves a half file
  } catch { /* disk full or locked: keep the previous save */ }
}
ipcMain.handle('state:load', () => { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return null; } });
ipcMain.on('state:save', (_e, json) => saveState(json));
ipcMain.on('state:saveSync', (e, json) => { saveState(json); e.returnValue = true; });
ipcMain.on('win:flash', () => win && !win.isFocused() && win.flashFrame(true));

// ---------- installed plugins and skills (read-only) ----------
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
const count = (d, ext) => { try { return fs.readdirSync(d).filter((f) => f.endsWith(ext)).length; } catch { return 0; } };

function frontmatter(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').slice(0, 4000); } catch { return null; }
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return null;
  const get = (k) => {
    const m = new RegExp('^' + k + ':\\s*(.*)$', 'm').exec(fm[1]);
    if (!m) return '';
    let v = m[1].trim();
    if (v === '>' || v === '|' || v === '>-' || v === '|-') { // folded block: take the indented lines after it
      const rest = fm[1].slice(m.index + m[0].length).split(/\r?\n/);
      v = rest.filter((l, i) => i > 0 && /^\s+/.test(l)).slice(0, 3).map((l) => l.trim()).join(' ');
    }
    return v.replace(/^["']|["']$/g, '');
  };
  return { name: get('name'), description: get('description') };
}

function skillsIn(root) {
  return dirs(root).filter((d) => !d.startsWith('.') || d === '.system').flatMap((d) => {
    if (d === '.system') return skillsIn(path.join(root, d));
    const fm = frontmatter(path.join(root, d, 'SKILL.md'));
    return fm ? [{ name: fm.name || d, description: fm.description }] : [];
  });
}

function inventory() {
  const claudeDir = path.join(os.homedir(), '.claude');
  const installed = readJson(path.join(claudeDir, 'plugins', 'installed_plugins.json'))?.plugins || {};
  const enabled = readJson(path.join(claudeDir, 'settings.json'))?.enabledPlugins || {};
  const plugins = Object.entries(installed).map(([key, installs]) => {
    const inst = installs[installs.length - 1] || {};
    const [name, marketplace] = key.split('@');
    const meta = readJson(path.join(inst.installPath || '', '.claude-plugin', 'plugin.json')) || {};
    return {
      key, name, marketplace,
      version: inst.version || meta.version || '',
      enabled: enabled[key] === true,
      description: meta.description || '',
      skills: skillsIn(path.join(inst.installPath || '', 'skills')),
      commands: count(path.join(inst.installPath || '', 'commands'), '.md'),
      agents: count(path.join(inst.installPath || '', 'agents'), '.md'),
    };
  }).sort((a, b) => (b.enabled - a.enabled) || a.name.localeCompare(b.name));
  return {
    plugins,
    claudeSkills: skillsIn(path.join(claudeDir, 'skills')),
    codexSkills: skillsIn(path.join(os.homedir(), '.codex', 'skills')),
  };
}

app.whenReady().then(createWindow);
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => {
  for (const p of ptys.values()) p.kill();
  app.quit();
});
