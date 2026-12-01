// ArkMax: agent launcher, vertical workspaces with live status, splits, QR-paired phone remote.
const $ = (s) => document.querySelector(s);
const { el } = UI;

const SCROLLBACK_BYTES = 64 * 1024; // replayed to the phone when it opens a session
const PHONE_ONLINE_MS = 90 * 1000;  // phones heartbeat every 30s

let host = { hostName: 'PC', home: '' };
let installed = {};                 // bin -> path|null
const workspaces = [];              // {id, custom, el, dir, panes:[], launchCwd}
const panes = new Map();            // ptyId -> pane
let activeWs = null;
let focusedPane = null;
let wsCounter = 0;
let pairing = null;                 // {topic, key, hostName}
let relay = 'off';                  // off | connecting | live | error
const phones = {};                  // device -> lastSeen

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* blocked */ } },
};

// ======================= workspaces =======================
function newWorkspace(opts) {
  const ws = makeWs('', (opts && opts.cwd) || focusedPane?.cwd || store.get('lastCwd', host.home));
  workspaces.push(ws);
  selectWs(ws);
  if (opts && opts.agent) addPane(ws, opts);
  else showLauncher(ws);
  renderTabs();
  return ws;
}

// Close a whole workspace (a group of agents). Live agents need a second click so a slip can't kill their work.
function closeGroup(ws) {
  const live = ws.panes.some((p) => p.agent !== 'shell' || p.status === 'running');
  if (live && !ws.armed) {
    ws.armed = true;
    renderTabs();
    setTimeout(() => { if (ws.armed) { ws.armed = false; renderTabs(); } }, 3000);
    return;
  }
  ws.armed = false;
  if (ws.launcher) { ws.launcher.remove(); ws.launcher = null; }
  if (!ws.panes.length) return closeWorkspace(ws);
  for (const p of ws.panes) closePane(p); // onExit removes the workspace once its last pane is gone
}

function closeWorkspace(ws) {
  ws.el.remove();
  workspaces.splice(workspaces.indexOf(ws), 1);
  if (activeWs === ws) selectWs(workspaces[workspaces.length - 1] || null);
  renderTabs();
  announce();
}

function selectWs(ws) {
  activeWs = ws;
  for (const w of workspaces) w.el.classList.toggle('active', w === ws);
  $('#empty').classList.toggle('on', !ws);
  if (ws) {
    const p = ws.panes.includes(focusedPane) ? focusedPane : ws.panes[0];
    if (p) { focusPane(p); setTimeout(() => { p.fit.fit(); p.term.focus(); }); }
    else ws.launcher && ws.launcher.focus();
  }
  renderTabs();
}

// A workspace = an auto-tiling grid of panes (+ a launcher overlay while picking an agent).
function makeWs(custom, launchCwd) {
  const ws = { id: ++wsCounter, custom: custom || '', el: el('div', 'ws'), grid: el('div', 'grid'), panes: [], zoom: null, launchCwd };
  ws.el.append(ws.grid);
  $('#main').appendChild(ws.el);
  return ws;
}

// Grid: rows of equal panes, columns = ceil(sqrt(n)), the last row stretches to full width.
//   1 [  ]   2 [][]   3 [][] / [  ]   4 [][] / [][]   5 [][][] / [][]   7 [][][] / [][][] / [    ]
function layoutWs(ws) {
  if (ws.zoom && !ws.panes.includes(ws.zoom)) ws.zoom = null;
  const shown = ws.zoom ? [ws.zoom] : ws.panes;
  const cols = Math.max(1, Math.ceil(Math.sqrt(shown.length)));
  const rows = [];
  for (let i = 0; i < shown.length; i += cols) {
    const row = el('div', 'grow-row');
    row.append(...shown.slice(i, i + cols).map((p) => p.el));
    rows.push(row);
  }
  const stash = el('div', 'stash'); // zoomed-out panes stay alive, just hidden
  stash.append(...ws.panes.filter((p) => !shown.includes(p)).map((p) => p.el));
  ws.grid.replaceChildren(...rows, stash);
  ws.el.classList.toggle('zoomed', !!ws.zoom);
  requestAnimationFrame(() => {
    for (const p of shown) { if (!p.remote) try { p.fit.fit(); } catch { /* hidden */ } p.term.refresh(0, p.term.rows - 1); }
    if (focusedPane && shown.includes(focusedPane) && ws === activeWs) focusedPane.term.focus();
  });
  for (const p of ws.panes) renderPaneHead(p);
}

function addPaneToActive() {
  if (!activeWs || !activeWs.panes.length) return newWorkspace();
  activeWs.zoom = null;
  layoutWs(activeWs);
  showLauncher(activeWs, true);
}

function toggleZoom(p) {
  if (!p) return;
  p.ws.zoom = p.ws.zoom ? null : p;
  layoutWs(p.ws);
  renderCrumb();
}

const wsAgent = (ws) => agentById(ws.panes[0]?.agent || 'shell');
const wsTitle = (ws) => ws.custom || (ws.panes[0] ? ws.panes[0].title : 'New workspace');

// ======================= launcher =======================
function showLauncher(ws, asSplit) {
  ws.launcher && ws.launcher.remove();
  const L = el('div', 'launch');
  L.tabIndex = 0;
  ws.launcher = L;
  ws.el.appendChild(L);

  const head = el('div', 'lh');
  head.append(el('span', 'micro bracket', asSplit ? 'split pane' : 'new workspace'),
    el('span', 'micro', 'unit / ws-' + String(ws.id).padStart(2, '0') + ' · ' + host.hostName));
  const body = el('div', 'body');
  const left = el('div');
  const h = el('h1', 'display');
  h.append('Launch', el('br'), 'agent', el('em', null, '_'));
  left.append(h, el('p', 'sub', 'Pick a coding agent. It starts in the folder below, wired for live status and phone alerts.'));

  const grid = el('div', 'agents');
  ARKMAX_AGENTS.forEach((a, i) => {
    const has = !a.bin || installed[a.bin];
    const b = el('button', 'agent rise' + (has ? '' : ' missing'));
    b.style.setProperty('--c', a.color);
    b.style.setProperty('--i', i);
    b.append(el('span', 'k', String(i + 1)), el('span', 'nm', a.name));
    b.append(el('span', 'micro', a.vendor + ' · ' + (has ? 'ready' : 'not installed')));
    if (!has) b.append(el('span', 'inst', '> ' + a.install));
    b.onclick = () => launch(a, has);
    grid.append(b);
  });

  const dir = el('div', 'dirrow');
  const pathEl = el('span', 'path', ws.launchCwd);
  const change = el('button', 'btn', 'Change');
  change.prepend(UI.icon('folder'));
  change.onclick = async () => {
    const f = await window.pty.pickFolder(ws.launchCwd);
    if (f) { ws.launchCwd = f; pathEl.textContent = f; }
    L.focus();
  };
  dir.append(el('span', 'micro', 'dir'), pathEl, change);
  const rec = el('div', 'recents');
  for (const r of store.get('recentDirs', []).filter((r) => r !== ws.launchCwd).slice(0, 6)) {
    const b = el('button', null, UI.shortPath(r, host.home));
    b.title = r;
    b.onclick = () => { ws.launchCwd = r; pathEl.textContent = r; L.focus(); };
    rec.append(b);
  }
  const right = el('div');
  right.style.display = 'grid';
  right.style.gap = '14px';
  right.append(grid, dir, rec);
  body.append(left, right);

  const foot = el('div', 'lf micro');
  foot.append(el('span', null, '1-6 launch'), el('span', null, 'esc cancel'), el('span', null, 'ctrl+, settings'));
  L.append(head, body, foot);

  function launch(a, has) {
    L.remove();
    ws.launcher = null;
    remember(ws.launchCwd);
    if (has) addPane(ws, { agent: a.id, cwd: ws.launchCwd });
    else addPane(ws, { agent: 'shell', cwd: ws.launchCwd, run: a.install, note: 'Installing ' + a.name });
  }
  L.onkeydown = (e) => {
    const n = Number(e.key);
    if (n >= 1 && n <= ARKMAX_AGENTS.length) {
      const a = ARKMAX_AGENTS[n - 1];
      launch(a, !a.bin || installed[a.bin]);
    } else if (e.key === 'Escape') {
      L.remove();
      ws.launcher = null;
      if (!ws.panes.length) closeWorkspace(ws);
      else focusedPane && focusedPane.term.focus();
    }
  };
  setTimeout(() => L.focus());
}

function remember(dir) {
  store.set('lastCwd', dir);
  store.set('recentDirs', [dir, ...store.get('recentDirs', []).filter((d) => d !== dir)].slice(0, 8));
}

// ======================= panes =======================
async function addPane(ws, { agent = 'shell', cwd, run, note, resume, restore, sessionId, armed }) {
  const a = agentById(agent);
  const box = el('div', 'pane');
  box.style.setProperty('--c', a.color);
  const ph = el('div', 'ph');
  const tb = el('div', 'tb');
  box.append(ph, tb);
  ws.grid.appendChild(box); // layoutWs() moves it into its grid row once the pane exists
  const cs = getComputedStyle(document.documentElement);
  const term = new Terminal({
    fontFamily: cs.getPropertyValue('--font-mono'),
    fontSize: parseInt(cs.getPropertyValue('--term-size'), 10) || 13,
    lineHeight: 1.2,
    cursorBlink: true,
    cursorStyle: 'block',
    allowProposedApi: true,
    scrollback: 10000,
    theme: UI.termTheme(),
  });
  const fit = new FitAddon.FitAddon();
  const ser = new SerializeAddon.SerializeAddon(); // clean screen snapshots for the phone
  term.loadAddon(fit);
  term.loadAddon(ser);
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11'; // same character widths ConPTY uses, so the cursor stays where the agent thinks it is
  term.open(tb);
  fit.fit();
  if (restore) term.write(restore + '\r\n\x1b[0m\x1b[2m──── restored ' + new Date().toLocaleString() + ' ────\x1b[0m\r\n');
  const r = await window.pty.create({ cols: term.cols, rows: term.rows, cwd, agent, run, resume });
  const pane = {
    ptyId: r.id, id: host.hostName + ':' + pairingTag() + ':' + r.id, ws, term, fit, ser, el: box, ph, remote: null,
    agent: a.id, title: folderName(r.cwd), cwd: r.cwd, branch: null,
    status: 'idle', note: note || '', attention: false, tail: [], buf: '', pending: '',
    sessionId: sessionId || '', armed: !!armed,
  };
  panes.set(r.id, pane);
  ws.panes.push(pane);

  term.onData((d) => {
    window.pty.write(pane.ptyId, d);
    if (d.includes('\r')) pane.armed = true; // first prompt submitted: activity now means the agent is working
    if (pane.status === 'input') setStatus(pane, 'idle', '');
  });
  term.onResize(({ cols, rows }) => { window.pty.resize(pane.ptyId, cols, rows); announce(); });
  term.onTitleChange((t) => { if (t && !/\.exe$/i.test(t)) { pane.title = t.replace(/^Administrator:\s*/, ''); renderTabs(); announce(); } });
  term.onBell(() => { if (pane.agent !== 'shell') setStatus(pane, 'input', 'Bell'); });
  // OSC 7: cwd for the sidebar + git branch
  term.parser.registerOscHandler(7, (d) => {
    const m = /^file:\/\/[^/]*\/(.*)$/.exec(d);
    if (m) setCwd(pane, decodeURIComponent(m[1]).replace(/\//g, '\\'));
    return true;
  });
  // OSC 9 (iTerm2 / Codex), OSC 777 notify;title;body, OSC 99 (kitty)
  const osc = (body) => setStatus(pane, /complete|finished|done/i.test(body) ? 'done' : 'input', body);
  term.parser.registerOscHandler(9, (d) => { if (!/^\d;/.test(d)) osc(d); return true; });
  term.parser.registerOscHandler(777, (d) => { const [k, , ...b] = d.split(';'); if (k === 'notify') osc(b.join(';')); return true; });
  term.parser.registerOscHandler(99, (d) => { osc(d.split(';').pop()); return true; });
  term.textarea.addEventListener('focus', () => focusPane(pane));
  term.attachCustomKeyEventHandler(keyHandler);
  new ResizeObserver(() => { if (!pane.remote) try { fit.fit(); } catch { /* hidden */ } }).observe(tb);
  // a real click or key press on the PC takes the pane back from the phone (not terminal auto-replies)
  box.addEventListener('mousedown', () => releaseRemote(pane));
  // right-click: copy if something is selected, otherwise paste (Windows Terminal behavior)
  box.addEventListener('contextmenu', (e) => { e.preventDefault(); copyOrPaste(pane); });
  term.textarea.addEventListener('keydown', () => releaseRemote(pane));

  ws.zoom = null;
  layoutWs(ws);
  ph.addEventListener('dblclick', () => toggleZoom(pane));
  setCwd(pane, r.cwd);
  renderPaneHead(pane);
  focusPane(pane);
  term.focus();
  renderTabs();
  announce();
  return pane;
}

const folderName = (p) => (p || '').split('\\').filter(Boolean).pop() || p || 'shell';

async function setCwd(p, cwd) {
  if (!cwd) return;
  const changed = cwd !== p.cwd || p.branch === null;
  p.cwd = cwd;
  if (p.agent !== 'shell' || !p.title) p.title = folderName(cwd);
  if (changed) p.branch = (await window.pty.gitBranch(cwd)) || '';
  renderPaneHead(p);
  renderTabs();
  announce();
}

function renderPaneHead(p) {
  const a = agentById(p.agent);
  p.ph.replaceChildren(el('span', 'sq'), el('span', null, '[' + String(p.ptyId).padStart(2, '0') + '] ' + a.name),
    el('span', 'pp', '· ' + UI.shortPath(p.cwd, host.home) + (p.branch ? '  ⎇ ' + p.branch : '')));
  if (p.remote) p.ph.append(el('span', 'phone', 'phone view ' + p.remote.cols + '×' + p.remote.rows + ' · click to take back'));
  else if (p.ws.zoom === p && p.ws.panes.length > 1) p.ph.append(el('span', 'phone', 'zoom · ' + p.ws.panes.length + ' panes · ctrl+shift+enter'));
  p.el.classList.toggle('input', p.status === 'input');
  p.el.classList.toggle('remote', !!p.remote);
}

// Phone "fit" mode: the phone asks for a phone-sized grid (like a small tmux client); the agent redraws to fit.
function claimRemote(p, cols, rows) {
  p.remote = { cols: Math.max(20, Math.min(cols, 300)), rows: Math.max(8, Math.min(rows, 200)) };
  p.term.resize(p.remote.cols, p.remote.rows); // onResize forwards to the pty
  renderPaneHead(p);
}
function releaseRemote(p) {
  if (!p.remote) return;
  p.remote = null;
  try { p.fit.fit(); } catch { /* hidden */ }
  renderPaneHead(p);
  announce();
}

function closePane(pane) { window.pty.kill(pane.ptyId); }

window.pty.onData((id, d) => {
  const p = panes.get(id);
  if (!p) return;
  p.term.write(d);
  p.buf = (p.buf + d).slice(-SCROLLBACK_BYTES);
  // non-Claude agents have no hooks: treat a burst of output as "running", silence as "done"
  // ponytail: activity heuristic, echoes of your own typing count too; swap for real hooks per agent when they exist
  if (p.armed && p.agent !== 'shell' && p.agent !== 'claude' && p.status !== 'input') {
    if (p.status !== 'running') setStatus(p, 'running');
    clearTimeout(p.idleT);
    p.idleT = setTimeout(() => setStatus(p, 'done', '', true), 6000);
  }
  scheduleTail(p);
  if (pairing && relay === 'live') {
    // ponytail: batch output every 40ms to stay under Realtime rate limits; tune if typing feels laggy on the phone
    if (!p.pending) setTimeout(() => { rc('out', { id: p.id, data: p.pending }); p.pending = ''; }, 40);
    p.pending += d;
  }
});

window.pty.onExit((id) => {
  const p = panes.get(id);
  if (!p) return;
  panes.delete(id);
  p.term.dispose();
  p.el.remove();
  const ws = p.ws;
  ws.panes = ws.panes.filter((x) => x !== p);
  if (ws.panes.length) layoutWs(ws); // re-tile the remaining panes
  if (!ws.panes.length && !ws.launcher) closeWorkspace(ws);
  else if (focusedPane === p && ws.panes[0]) { focusPane(ws.panes[0]); ws.panes[0].term.focus(); }
  renderTabs();
  announce();
});

window.pty.onAgent((id, ev, msg, session) => {
  const p = panes.get(id);
  if (!p) return;
  if (session && session !== p.sessionId) { p.sessionId = session; p.armed = true; scheduleSave(); } // lets a restart resume this exact chat
  if (ev === 'running') setStatus(p, 'running');
  else if (ev === 'notify') setStatus(p, 'input', msg || 'Needs your input');
  else if (ev === 'done') setStatus(p, 'done', '', false);
});

function focusPane(p) {
  if (focusedPane) focusedPane.el.classList.remove('focused');
  focusedPane = p;
  p.el.classList.add('focused');
  if (p.attention) { p.attention = false; renderTabs(); }
  renderCrumb();
}

// ======================= status, notifications, live tail =======================
function setStatus(p, status, note, quiet) {
  const prev = p.status;
  p.status = status;
  if (note !== undefined) p.note = note;
  renderPaneHead(p);
  renderTabs();
  announce();
  if (quiet || status === prev) return;
  if (status === 'input' || status === 'done') {
    const a = agentById(p.agent);
    const title = a.name + ' · ' + wsTitle(p.ws);
    const body = status === 'input' ? (p.note || 'Needs your input') : (p.tail[p.tail.length - 1] || 'Finished');
    const visible = document.hasFocus() && p === focusedPane && p.ws === activeWs;
    if (!visible) {
      p.attention = true;
      window.pty.flash();
      const n = new Notification(title, { body });
      n.onclick = () => { selectWs(p.ws); focusPane(p); p.term.focus(); };
    }
    rc('notify', { id: p.id, title, body, status });
  }
}

// Read the last meaningful lines off the rendered screen (not the raw stream), so TUI redraws come out clean.
// ponytail: heuristic skips box-drawing and prompt chrome; tune BOXY if an agent's UI leaks into the tail
const BOXY = /^[\s─━│┃┌┐└┘├┤┬┴┼╭╮╰╯═║╔╗╚╝▔▁▏▕>❯›»·•*✻✳⏵⎿-]*$/;
function readTail(term) {
  const b = term.buffer.active;
  const text = (y) => { const l = b.getLine(y); return l ? l.translateToString(true) : ''; };
  let bottom = b.baseY + term.rows - 1;
  while (bottom > b.baseY && !text(bottom).trim()) bottom--; // start from the last row with content
  // Agent TUIs end with an input box between two horizontal rules, then a footer: read only above the box.
  let start = bottom;
  for (let y = bottom, rules = 0; y >= Math.max(0, bottom - 15); y--) {
    if (/[─━═]{20,}/.test(text(y)) && !/[A-Za-z0-9]/.test(text(y)) && ++rules === 2) { start = y - 1; break; }
  }
  const out = [];
  for (let y = start; y >= Math.max(0, start - 60) && out.length < 3; y--) {
    const line = b.getLine(y);
    if (!line) continue;
    const s = line.translateToString(true).replace(/^[\s│┃║>❯›]+|[\s│┃║]+$/g, '').trim();
    if (!s || BOXY.test(s) || !/[A-Za-z]{2,}/.test(s) || /^(\? for shortcuts|esc to interrupt|PS [A-Z]:\\|Try ")|shift\+tab|Transcript saving|for PR status|hook failed|command not found/i.test(s)) continue;
    out.unshift(s.slice(0, 140));
  }
  return out;
}
function scheduleTail(p) {
  if (p.tailT) return;
  p.tailT = setTimeout(() => {
    p.tailT = null;
    const t = readTail(p.term);
    if (t.join('\n') === p.tail.join('\n')) return;
    p.tail = t;
    const row = document.querySelector(`.tab[data-ws="${p.ws.id}"] .tail`);
    if (row && p === p.ws.panes[0]) row.textContent = t[t.length - 1] || '';
    rc('tail', { id: p.id, lines: t, status: p.status });
  }, 400);
}

// ======================= sidebar + crumb =======================
let renaming = false;
function renderTabs() {
  if (renaming) return;
  scheduleSave(); // every structural change (open, close, rename, cwd, status) is saved
  const box = $('#tabs');
  box.replaceChildren();
  $('#wsCount').textContent = String(workspaces.length).padStart(2, '0');
  workspaces.forEach((ws, i) => {
    const lead = ws.panes.find((p) => p.status === 'input') || ws.panes[0];
    const a = wsAgent(ws);
    const t = el('div', 'tab' + (ws === activeWs ? ' active' : '') + (lead && lead.status === 'input' ? ' input' : ''));
    t.dataset.ws = ws.id;
    t.style.setProperty('--c', a.color);
    t.style.setProperty('--i', i);
    const r1 = el('div', 'r1');
    const tag = el('span', 'tag', a.id === 'shell' ? 'sh' : a.id);
    tag.style.setProperty('--c', a.color);
    r1.append(tag, el('span', 'name', wsTitle(ws)));
    t.append(r1, el('span', 'idx', String(i + 1).padStart(2, '0')));
    if (lead) {
      const meta = el('div', 'meta');
      meta.append(el('span', null, UI.shortPath(lead.cwd, host.home)));
      if (lead.branch) meta.append(el('span', 'br', '⎇ ' + lead.branch));
      if (ws.panes.length > 1) meta.append(el('span', null, ws.panes.length + 'P'));
      const [cls, label] = UI.status(lead.status);
      const st = el('div', 'st');
      st.append(el('span', 'status ' + cls, label));
      if (lead.status === 'input' && lead.note) st.append(el('span', 'micro', lead.note));
      t.append(meta, st);
      if (lead.agent !== 'shell') t.append(el('div', 'tail', lead.tail[lead.tail.length - 1] || ''));
    } else {
      t.append(el('div', 'meta', 'choosing agent…'));
    }
    const x = el('button', 'x' + (ws.armed ? ' armed' : ''));
    x.title = 'Close workspace  Ctrl+Shift+X';
    if (ws.armed) x.textContent = 'Kill';
    else x.append(UI.icon('x'));
    x.onclick = (e) => { e.stopPropagation(); closeGroup(ws); };
    t.append(x);
    t.onclick = () => selectWs(ws);
    t.ondblclick = () => rename(ws, r1);
    t.onauxclick = (e) => { if (e.button === 1) closeGroup(ws); }; // middle-click, like browser tabs
    box.appendChild(t);
  });
  renderCrumb();
}

function rename(ws, row) {
  renaming = true;
  const input = el('input');
  input.value = wsTitle(ws);
  row.replaceChildren(input);
  input.focus();
  input.select();
  const done = (save) => {
    if (!renaming) return;
    renaming = false;
    if (save) ws.custom = input.value.trim();
    renderTabs();
    announce();
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); };
  input.onblur = () => done(true);
}

function renderCrumb() {
  const c = $('#crumb');
  c.replaceChildren();
  if (!activeWs) return;
  const a = wsAgent(activeWs);
  const tag = el('span', 'tag', a.name);
  tag.style.setProperty('--c', a.color);
  c.append(el('span', 'micro', 'ws-' + String(activeWs.id).padStart(2, '0')), tag, el('b', null, wsTitle(activeWs)));
  if (focusedPane && focusedPane.ws === activeWs) c.append(el('span', 'p', UI.shortPath(focusedPane.cwd, host.home)));
}

function renderRemote() {
  const b = $('#remote');
  b.replaceChildren();
  const online = Object.values(phones).filter((t) => Date.now() - t < PHONE_ONLINE_MS).length;
  const cls = !pairing ? 'idle' : relay !== 'live' ? 'input' : online ? 'running' : 'done';
  const label = !configured() ? 'relay not set' : relay === 'connecting' ? 'connecting' : relay === 'error' ? 'relay offline'
    : online ? online + ' phone' + (online > 1 ? 's' : '') + ' live' : 'pair phone';
  b.append(UI.icon('qr'), el('span', 'status ' + cls, label));
}
setInterval(renderRemote, 15000);

// ======================= keys =======================
const SHORTCUTS = [
  ['New workspace (agent launcher)', 'Ctrl Shift T'],
  ['Add pane (auto grid)', 'Ctrl Shift D'],
  ['Zoom pane / back to grid', 'Ctrl Shift Enter'],
  ['Pin or auto-hide sidebar', 'Ctrl Shift B'],
  ['Close pane', 'Ctrl Shift W'],
  ['Close workspace (all its agents)', 'Ctrl Shift X'],
  ['Next / previous workspace', 'Ctrl Shift ] / ['],
  ['Jump to workspace', 'Ctrl 1-9'],
  ['Paste', 'Ctrl V'],
  ['Copy selection (no selection: interrupt)', 'Ctrl C'],
  ['Copy or paste', 'Right-click'],
  ['Settings', 'Ctrl ,'],
  ['Rename workspace', 'Double-click'],
];

// ---------- clipboard ----------
function paste(p) {
  window.pty.clipRead().then((t) => { if (t && p) p.term.paste(t); }); // term.paste honors bracketed-paste mode
}
function copySel(p) {
  const s = p.term.getSelection();
  if (s) { window.pty.clipWrite(s); p.term.clearSelection(); }
  return !!s;
}
function copyOrPaste(p) { if (!copySel(p)) paste(p); }

function keyHandler(e) {
  if (e.type !== 'keydown') return true;
  const p = focusedPane;
  // Ctrl+V pastes; Ctrl+C copies only when text is selected (otherwise it still interrupts). Alt+V is left alone for agents' image paste.
  if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'v' || e.key === 'V')) { e.preventDefault(); paste(p); return false; }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'C') && p && p.term.hasSelection()) { e.preventDefault(); copySel(p); return false; }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
    const ws = workspaces[Number(e.key) - 1];
    if (ws) selectWs(ws);
    return false;
  }
  if (e.ctrlKey && !e.shiftKey && e.key === ',') { openSettings(); return false; }
  if (!e.ctrlKey || !e.shiftKey) return true;
  const k = e.key.toUpperCase();
  if (k === 'T') newWorkspace();
  else if (k === 'D' || k === 'E') addPaneToActive();
  else if (k === 'ENTER') toggleZoom(p);
  else if (k === 'B') toggleSidebar();
  else if (k === 'W') focusedPane && closePane(focusedPane);
  else if (k === 'X') activeWs && closeGroup(activeWs);
  else if (k === 'C') p && copySel(p);
  else if (k === 'V') paste(p);
  else if (k === ']' || k === '}') cycle(1);
  else if (k === '[' || k === '{') cycle(-1);
  else return true;
  e.preventDefault();
  return false;
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#settings').classList.contains('on')) closeSettings();
  else if (e.target === document.body || e.target.id === 'remote') keyHandler(e);
});
function cycle(n) {
  if (!workspaces.length) return;
  selectWs(workspaces[(workspaces.indexOf(activeWs) + n + workspaces.length) % workspaces.length]);
}

$('#newTab').append(UI.icon('plus'));
$('#splitR').append(UI.icon('splitRight'));
$('#splitD').append(UI.icon('zoom'));
$('#settingsBtn').append(UI.icon('gear'));
$('#newTab').onclick = () => newWorkspace();
$('#emptyNew').onclick = () => newWorkspace();
$('#splitR').onclick = () => addPaneToActive();
$('#splitD').onclick = () => toggleZoom(focusedPane);

// ---------- sidebar: pinned, or auto-hide that slides in when the mouse touches the left edge ----------
function applySidebar() {
  const auto = store.get('sidebar', 'pinned') === 'auto';
  document.body.classList.toggle('autohide', auto);
  document.body.classList.remove('peek');
  $('#sideBtn').replaceChildren(UI.icon('side'));
  $('#sideBtn').title = (auto ? 'Pin sidebar' : 'Auto-hide sidebar') + '  Ctrl+Shift+B';
  $('#sideBtn').classList.toggle('on', auto);
  requestAnimationFrame(() => activeWs && layoutWs(activeWs)); // panes get the freed width
}
function toggleSidebar() {
  store.set('sidebar', store.get('sidebar', 'pinned') === 'auto' ? 'pinned' : 'auto');
  applySidebar();
}
let peekTimer = null;
const peek = (on) => {
  clearTimeout(peekTimer);
  if (on) document.body.classList.add('peek');
  else peekTimer = setTimeout(() => document.body.classList.remove('peek'), 280);
};
$('#edge').addEventListener('mouseenter', () => peek(true));
$('#side').addEventListener('mouseenter', () => { if (document.body.classList.contains('autohide')) peek(true); });
$('#side').addEventListener('mouseleave', () => { if (document.body.classList.contains('autohide')) peek(false); });
$('#sideBtn').onclick = toggleSidebar;
applySidebar();
$('#settingsBtn').onclick = () => openSettings();
$('#remote').onclick = () => openSettings('pairing');

// ======================= remote control (QR pairing) =======================
const configured = () => window.ARKMAX_CONFIG && !/YOUR-/.test(ARKMAX_CONFIG.SUPABASE_URL + ARKMAX_CONFIG.SUPABASE_ANON_KEY);
const pairingTag = () => (pairing ? pairing.topic.slice(0, 4) : 'local');
function rc(e, d) { if (pairing && relay === 'live') ArkRC.send(pairing.topic, e, d); }

let announceTimer = null;
function announce() {
  if (!pairing || relay !== 'live') return;
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    const sessions = [];
    for (const ws of workspaces) for (const p of ws.panes) {
      sessions.push({ id: p.id, title: p.title, tab: wsTitle(ws), agent: p.agent, status: p.status, note: p.note,
        cwd: UI.shortPath(p.cwd, host.home), branch: p.branch, cols: p.term.cols, rows: p.term.rows, tail: p.tail, remote: !!p.remote });
    }
    const agents = ARKMAX_AGENTS.filter((a) => !a.bin || installed[a.bin]).map((a) => a.id);
    ArkRC.send(pairing.topic, 'sessions', { host: pairing.topic, hostName: host.hostName, agents, sessions });
  }, 150);
}

const byRcId = (id) => [...panes.values()].find((p) => p.id === id);
const rcHandlers = {
  hello: ({ device }) => { phones[device || 'phone'] = Date.now(); renderRemote(); announce(); if (settingsTab === 'pairing') renderSettings(); },
  in: ({ id, data }) => { const p = byRcId(id); if (p) { window.pty.write(p.ptyId, data); if (p.status === 'input') setStatus(p, 'idle', ''); } },
  snapreq: ({ id }) => { const p = byRcId(id); if (p) ArkRC.send(pairing.topic, 'snap', { id, data: p.ser.serialize({ scrollback: 300 }) }); },
  resize: ({ id, cols, rows, release }) => {
    const p = byRcId(id);
    if (!p) return;
    if (release) releaseRemote(p);
    else claimRemote(p, cols, rows);
  },
  create: ({ agent }) => newWorkspace({ agent: agent || 'shell', cwd: store.get('lastCwd', host.home) }),
  close: ({ id }) => { const p = byRcId(id); if (p) closePane(p); },
};

async function startRelay() {
  if (!configured()) { renderRemote(); return; }
  pairing = store.get('pairing', null);
  if (!pairing) { pairing = ArkRC.newPairing(host.hostName); store.set('pairing', pairing); }
  relay = 'connecting';
  renderRemote();
  await ArkRC.join(pairing, rcHandlers, (s) => {
    relay = s === 'SUBSCRIBED' ? 'live' : s === 'CLOSED' ? 'off' : s === 'CHANNEL_ERROR' || s === 'TIMED_OUT' ? 'error' : relay;
    renderRemote();
    if (relay === 'live') announce();
    if (settingsTab === 'pairing') renderSettings();
  });
}

function resetPairing() {
  ArkRC.leave(pairing.topic);
  for (const k of Object.keys(phones)) delete phones[k];
  store.set('pairing', null);
  startRelay();
}

// ======================= settings =======================
let settingsTab = null;
let inv = null;
let filterText = '';
const TABS = [['pairing', 'Pairing'], ['agents', 'Agents'], ['plugins', 'Plugins'], ['skills', 'Skills'], ['keys', 'Shortcuts']];

async function openSettings(tab) {
  settingsTab = tab || settingsTab || 'pairing';
  $('#settings').classList.add('on');
  renderSettings();
  if (!inv) { inv = await window.pty.inventory(); renderSettings(); }
}
function closeSettings() {
  $('#settings').classList.remove('on');
  settingsTab = null;
  focusedPane && focusedPane.term.focus();
}
$('#sclose').onclick = closeSettings;

function renderSettings() {
  if (!settingsTab) return;
  const nav = $('#snav');
  nav.replaceChildren();
  for (const [id, label] of TABS) {
    const b = el('button', 'it' + (id === settingsTab ? ' on' : ''));
    const n = id === 'plugins' ? inv?.plugins.length : id === 'skills' && inv ? inv.claudeSkills.length + inv.codexSkills.length + inv.plugins.reduce((s, p) => s + p.skills.length, 0) : null;
    b.append(el('span', null, label), el('span', null, n != null ? String(n).padStart(2, '0') : ''));
    b.onclick = () => { settingsTab = id; filterText = ''; renderSettings(); };
    nav.append(b);
  }
  const body = $('#sbody');
  body.replaceChildren();
  ({ pairing: pagePairing, agents: pageAgents, plugins: pagePlugins, skills: pageSkills, keys: pageKeys })[settingsTab](body);
}

function header(body, title, micro, right) {
  const h = el('div', 'sh');
  const l = el('div');
  l.append(el('div', 'micro bracket', micro), el('h1', 'display', title));
  h.append(l);
  if (right) h.append(right);
  body.append(h);
}

function pagePairing(body) {
  header(body, 'Pair phone', 'remote control');
  if (!configured()) {
    body.append(el('div', 'filter', 'Relay not configured: add your Supabase URL and publishable key to shared/config.js.'));
    return;
  }
  const g = el('div', 'grid2');
  const qb = el('div', 'qrbox');
  const qr = el('div', 'qr');
  const code = ArkRC.encode(pairing);
  const q = qrcode(0, 'M');
  q.addData(code);
  q.make();
  const img = el('img');
  img.src = q.createDataURL(8, 0);
  img.alt = 'Pairing QR code';
  qr.append(img);
  qb.append(qr);

  const info = el('div', 'pinfo');
  info.append(el('p', null, 'Open ArkMax Remote on your Android phone and scan this code. No account: the code carries a private channel id and an encryption key, so every byte between this PC and your phone is end-to-end encrypted. The relay only sees ciphertext.'));
  const dl = el('dl', 'kv');
  const online = Object.entries(phones).filter(([, t]) => Date.now() - t < PHONE_ONLINE_MS);
  const [cls, label] = relay === 'live' ? ['running', 'live'] : relay === 'error' ? ['input', 'offline'] : ['idle', relay];
  const st = el('span', 'status ' + cls, label);
  for (const [k, v] of [['Relay', st], ['Channel', pairing.topic.slice(0, 8) + '…'], ['Encryption', 'AES-256-GCM'], ['This PC', host.hostName],
    ['Phones', online.length ? online.map(([d]) => d).join(', ') : 'none connected']]) {
    dl.append(el('dt', null, k));
    const dd = el('dd');
    dd.append(v);
    dl.append(dd);
  }
  const row = el('div');
  row.style.display = 'flex';
  row.style.gap = '8px';
  const copy = el('button', 'btn', 'Copy code');
  copy.onclick = () => { navigator.clipboard.writeText(code); copy.textContent = 'Copied'; };
  const reset = el('button', 'btn danger', 'Reset pairing');
  reset.onclick = () => {
    if (reset.dataset.armed) { resetPairing(); renderSettings(); return; }
    reset.dataset.armed = '1';
    reset.textContent = 'Confirm: unpair all phones';
  };
  row.append(copy, reset);
  info.append(dl, row);
  g.append(qb, info);
  body.append(g);
}

function pageAgents(body) {
  header(body, 'Agents', 'cli tools on path');
  const rows = el('div', 'rows');
  ARKMAX_AGENTS.forEach((a, i) => {
    const has = !a.bin || installed[a.bin];
    const r = el('div', 'row');
    const t = el('div', 't');
    const tag = el('span', 'tag', a.vendor);
    tag.style.setProperty('--c', a.color);
    t.append(a.name + '  ', tag);
    const go = el('button', has ? 'btn' : 'btn danger', has ? 'Launch' : 'Install');
    go.onclick = () => { closeSettings(); newWorkspace({ agent: has ? a.id : 'shell', run: has ? undefined : a.install, cwd: store.get('lastCwd', host.home) }); };
    r.append(el('span', 'no', String(i + 1).padStart(2, '0')), t, go);
    r.append(el('div', 'd', a.bin ? (installed[a.bin] || 'not installed · ' + a.install) : 'PowerShell, always available'));
    rows.append(r);
  });
  body.append(rows);
}

function filterBox(body, placeholder) {
  const f = el('div', 'filter');
  const input = el('input', 'field');
  input.placeholder = placeholder;
  input.value = filterText;
  input.oninput = () => { filterText = input.value; const pos = input.selectionStart; renderSettings(); const n = $('#sbody .filter input'); n.focus(); n.setSelectionRange(pos, pos); };
  f.append(input);
  body.append(f);
}
const match = (...s) => !filterText || s.join(' ').toLowerCase().includes(filterText.toLowerCase());

function pagePlugins(body) {
  const on = inv ? inv.plugins.filter((p) => p.enabled).length : 0;
  header(body, 'Plugins', 'claude code · read only', el('span', 'micro', inv ? on + ' on / ' + inv.plugins.length + ' installed' : 'scanning…'));
  if (!inv) return;
  filterBox(body, 'Filter plugins…');
  const rows = el('div', 'rows');
  inv.plugins.filter((p) => match(p.name, p.marketplace, p.description, p.skills.map((s) => s.name).join(' '))).forEach((p, i) => {
    const r = el('div', 'row' + (p.enabled ? '' : ' off'));
    const t = el('div', 't');
    t.append(p.name, el('span', 'micro', '  @' + p.marketplace + (p.version ? ' · v' + p.version : '')));
    r.append(el('span', 'no', String(i + 1).padStart(2, '0')), t, el('span', 'status ' + (p.enabled ? 'running' : 'idle'), p.enabled ? 'on' : 'off'));
    if (p.description) r.append(el('div', 'd', p.description));
    const chips = el('div', 'chips');
    for (const s of p.skills.slice(0, 10)) chips.append(el('span', null, s.name));
    if (p.skills.length > 10) chips.append(el('span', null, '+' + (p.skills.length - 10)));
    if (p.commands) chips.append(el('span', null, p.commands + ' commands'));
    if (p.agents) chips.append(el('span', null, p.agents + ' agents'));
    if (chips.childNodes.length) r.append(chips);
    rows.append(r);
  });
  body.append(rows);
}

function pageSkills(body) {
  header(body, 'Skills', 'claude code + codex · read only');
  if (!inv) return;
  filterBox(body, 'Filter skills…');
  const groups = [
    ['Your Claude Code skills · ~/.claude/skills', inv.claudeSkills],
    ...inv.plugins.filter((p) => p.skills.length).map((p) => ['Plugin · ' + p.name + (p.enabled ? '' : ' (off)'), p.skills]),
    ['Codex skills · ~/.codex/skills', inv.codexSkills],
  ];
  for (const [label, skills] of groups) {
    const shown = skills.filter((s) => match(s.name, s.description, label));
    if (!shown.length) continue;
    const g = el('div', 'group micro');
    g.textContent = label + '  (' + shown.length + ')';
    const rows = el('div', 'rows');
    shown.forEach((s, i) => {
      const r = el('div', 'row');
      r.append(el('span', 'no', String(i + 1).padStart(2, '0')), el('div', 't', s.name), el('span'));
      if (s.description) r.append(el('div', 'd', s.description));
      rows.append(r);
    });
    body.append(g, rows);
  }
}

function pageKeys(body) {
  header(body, 'Shortcuts', 'keyboard');
  const rows = el('div', 'rows');
  SHORTCUTS.forEach(([what, keys], i) => {
    const r = el('div', 'row');
    const k = el('span');
    for (const part of keys.split(' ')) k.append(el('kbd', null, part), ' ');
    r.append(el('span', 'no', String(i + 1).padStart(2, '0')), el('div', 't', what), k);
    rows.append(r);
  });
  body.append(rows);
}

// ======================= saved workspaces =======================
// Layout, agents, folders, Claude session ids and visible scrollback survive closing the app.
// ponytail: live processes can't survive a quit (no background daemon); agents restart and resume their chat instead
const SAVE_SCROLLBACK = 400;
let restoring = false;
function snapshotState() {
  return JSON.stringify({
    version: 1,
    active: Math.max(0, workspaces.indexOf(activeWs)),
    workspaces: workspaces.filter((ws) => ws.panes.length).map((ws) => ({
      custom: ws.custom,
      panes: ws.panes.map((p) => {
        let scroll = '';
        try { scroll = p.ser.serialize({ scrollback: SAVE_SCROLLBACK }).slice(-200000); } catch { /* disposed */ }
        return { agent: p.agent, cwd: p.cwd, sessionId: p.sessionId, armed: p.armed, scroll };
      }),
    })),
  });
}
let saveTimer = null;
function scheduleSave() {
  if (restoring) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => window.pty.saveState(snapshotState()), 1500);
}
setInterval(() => { if (!restoring && workspaces.length) window.pty.saveState(snapshotState()); }, 30000); // keeps scrollback fresh
window.addEventListener('beforeunload', () => { if (!restoring) window.pty.saveStateSync(snapshotState()); });

async function restoreState(st) {
  restoring = true;
  for (const w of st.workspaces) {
    const ws = makeWs(w.custom, host.home);
    workspaces.push(ws);
    for (const p of w.panes) {
      // Claude: reopen the exact chat by id, or its latest one in that folder; Codex: its last session
      const resume = p.agent === 'claude' ? (p.sessionId || p.armed) : p.agent === 'codex' ? p.armed : false;
      await addPane(ws, { agent: p.agent, cwd: p.cwd, resume, restore: p.scroll, sessionId: p.sessionId, armed: p.armed });
    }
  }
  restoring = false;
  selectWs(workspaces[st.active] || workspaces[0]);
  renderTabs();
  scheduleSave();
}

// ======================= boot =======================
(async () => {
  host = await window.pty.hostInfo();
  $('#rev').textContent = 'v' + host.version;
  await document.fonts.load('13px "JetBrains Mono"'); // xterm measures the font once, so it must be ready first
  installed = await window.pty.detectAgents(ARKMAX_AGENTS.filter((a) => a.bin).map((a) => a.bin));
  renderRemote();
  if (configured()) ArkRC.init();
  const st = await window.pty.loadState();
  if (st && st.workspaces && st.workspaces.length) await restoreState(st);
  else newWorkspace();
  startRelay();
})();
