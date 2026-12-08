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

// ---------- themes: CSS variable sets in shared/theme.css (html[data-theme]); terminals take theirs from --t-* ----------
const THEMES = [
  { id: 'brutal', name: 'Brutal', sw: ['#0B0B0B', '#EAEAEA', '#FF2A2A'] },
  { id: 'minimal', name: 'Minimal dark', sw: ['#141414', '#E8E8E8', '#61AFEF'] },
  { id: 'light', name: 'Light', sw: ['#FAFAF7', '#18181B', '#D7263D'] },
  { id: 'brutal-light', name: 'Brutal light', sw: ['#F4F1E8', '#0B0B0B', '#FF2A2A'] },
  { id: 'midnight', name: 'Midnight blue', sw: ['#0A0F1F', '#DCE5FF', '#7AA2FF'] },
];
function applyTheme(id) {
  const t = THEMES.find((x) => x.id === id) ? id : 'brutal';
  if (t === 'brutal') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  store.set('theme', t);
  const th = UI.termTheme();
  for (const p of panes.values()) p.term.options.theme = th; // open terminals recolor live
}
applyTheme(store.get('theme', 'brutal'));

// A chat pane (chat.js) takes typed input and focus in its message box; a terminal pane gets them directly.
const ptyWrite = (id, d) => { const p = panes.get(id); if (p && p.chat) p.chat.input(d); else window.pty.write(id, d); };
const focusInput = (p) => { if (!p) return; if (p.chat) p.chat.focus(); else p.term.focus(); };

const MAX_PANES = 8; // main agents per workspace; subagents an agent runs inside its own pane don't count

// ======================= workspaces =======================
function newWorkspace(opts) {
  const dir = (opts && (opts.project || opts.cwd)) || activeWs?.project || focusedPane?.cwd || store.get('lastCwd', host.home);
  const ws = makeWs('', dir, { project: dir });
  workspaces.unshift(ws); // newest on top, older ones move down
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
  if (activeWs === ws) selectWs(firstLive());
  renderTabs();
  announce();
}

const firstLive = () => workspaces.find((w) => !w.dormant) || null; // auto-selection must not resume an imported chat
// Imported chats sit dormant (no process) until opened; opening resumes that exact chat as the workspace's pane.
function wake(ws) {
  if (!ws || !ws.dormant) return;
  const d = ws.dormant;
  ws.dormant = null;
  addPane(ws, { agent: d.agent, cwd: d.cwd, resume: d.id, sessionId: d.agent === 'claude' ? d.id : '', chatName: shorten(d.title || ''), view: store.get('defaultView', 'terminal') });
}

function selectWs(ws, pick) { // pick: the pane to focus (else the last focused one in that workspace)
  if (ws && ws.dormant) setTimeout(() => wake(ws));
  // clicking a chat, or the workspace you're already on, leaves a split-pane picker and shows the panes again
  if (ws && ws.launcher && ws.panes.length && (pick || ws === activeWs)) { ws.launcher.remove(); ws.launcher = null; }
  activeWs = ws;
  for (const w of workspaces) w.el.classList.toggle('active', w === ws);
  $('#empty').classList.toggle('on', !ws);
  if (ws) {
    const p = pick && ws.panes.includes(pick) ? pick : ws.panes.includes(focusedPane) ? focusedPane : ws.panes[0];
    if (p) { focusPane(p); setTimeout(() => { p.fit.fit(); focusInput(p); }); }
    else ws.launcher && ws.launcher.focus();
  }
  renderTabs();
}

// A workspace = an auto-tiling grid of panes (+ a launcher overlay while picking an agent).
// saved: {num, custom, auto, ratios, notes, allowAgents}
let wsNum = 0;
function makeWs(custom, launchCwd, saved) {
  const s = saved || {};
  const ws = {
    id: ++wsCounter, num: s.num || ++wsNum, custom: custom || '', auto: s.auto || '', el: el('div', 'ws'), grid: el('div', 'grid'),
    panes: [], zoom: null, launchCwd, nextN: 1, ratios: s.ratios || null, notes: s.notes || '', allowAgents: !!s.allowAgents,
    project: s.project || launchCwd, pinned: !!s.pinned, // project = the folder this workspace belongs to
  };
  wsNum = Math.max(wsNum, ws.num);
  ws.el.append(ws.grid);
  $('#main').appendChild(ws.el);
  return ws;
}

// Grid: rows of panes, columns = ceil(sqrt(n)), the last row stretches to full width.
//   1 [  ]   2 [][]   3 [][] / [  ]   4 [][] / [][]   5 [][][] / [][]   7 [][][] / [][][] / [    ]
// Drag the lines between panes to resize; sizes are kept per pane count and reset when it changes.
const shapeOf = (n) => { const cols = Math.max(1, Math.ceil(Math.sqrt(n))); const rows = []; for (let i = 0; i < n; i += cols) rows.push(Math.min(cols, n - i)); return rows; };
function ratiosFor(ws, shape) {
  const key = shape.join('-');
  if (!ws.ratios || ws.ratios.key !== key) ws.ratios = { key, rows: shape.map(() => 1), cols: shape.map((c) => Array(c).fill(1)) };
  return ws.ratios;
}

function layoutWs(ws) {
  if (ws.zoom && !ws.panes.includes(ws.zoom)) ws.zoom = null;
  const shown = ws.zoom ? [ws.zoom] : ws.panes;
  const shape = shapeOf(shown.length);
  const r = ws.zoom ? { rows: [1], cols: [[1]] } : ratiosFor(ws, shape);
  const parts = [];
  let i = 0;
  shape.forEach((count, ri) => {
    const row = el('div', 'grow-row');
    row.style.flex = r.rows[ri] + ' 1 0';
    shown.slice(i, i + count).forEach((p, ci) => {
      if (ci) row.append(gutter(ws, 'col', ri, ci - 1));
      p.el.style.flex = r.cols[ri][ci] + ' 1 0';
      row.append(p.el);
    });
    i += count;
    if (ri) parts.push(gutter(ws, 'row', ri - 1));
    parts.push(row);
  });
  const stash = el('div', 'stash'); // zoomed-out panes stay alive, just hidden
  stash.append(...ws.panes.filter((p) => !shown.includes(p)).map((p) => p.el));
  ws.grid.replaceChildren(...parts, stash);
  ws.el.classList.toggle('zoomed', !!ws.zoom);
  refitSoon(ws, shown);
  for (const p of ws.panes) renderPaneHead(p);
}
function refitSoon(ws, shown) {
  requestAnimationFrame(() => {
    for (const p of shown || ws.panes) { if (!p.remote) try { p.fit.fit(); } catch { /* hidden */ } p.term.refresh(0, p.term.rows - 1); }
    if (focusedPane && focusedPane.ws === ws && ws === activeWs && !renaming) focusInput(focusedPane);
  });
}

// A draggable line between two rows (axis 'row') or two panes in a row (axis 'col'). Double-click evens them out.
function gutter(ws, axis, a, b) {
  const g = el('div', 'gut g-' + axis); // not "row": Settings already styles .row
  g.title = 'Drag to resize · double-click to even out';
  g.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    g.classList.add('drag');
    const list = axis === 'row' ? ws.ratios.rows : ws.ratios.cols[a];
    const i = axis === 'row' ? a : b;
    const prev = g.previousElementSibling;
    const next = g.nextElementSibling;
    const size = (n) => (axis === 'row' ? n.getBoundingClientRect().height : n.getBoundingClientRect().width);
    const total = size(prev) + size(next);
    const share = list[i] + list[i + 1];
    const start = axis === 'row' ? e.clientY : e.clientX;
    const first = size(prev);
    const MIN = axis === 'row' ? 110 : 180; // keeps every pane usable (about 12 columns x 4 rows)
    let raf = 0;
    const move = (ev) => {
      const px = Math.min(total - MIN, Math.max(MIN, first + (axis === 'row' ? ev.clientY : ev.clientX) - start));
      list[i] = share * (px / total);
      list[i + 1] = share - list[i];
      prev.style.flex = list[i] + ' 1 0';
      next.style.flex = list[i + 1] + ' 1 0';
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; refitSoon(ws); });
    };
    const up = () => {
      g.classList.remove('drag');
      g.removeEventListener('pointermove', move);
      g.removeEventListener('pointerup', up);
      refitSoon(ws);
      scheduleSave();
    };
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerup', up);
  });
  g.addEventListener('dblclick', () => {
    if (axis === 'row') ws.ratios.rows = ws.ratios.rows.map(() => 1);
    else ws.ratios.cols[a] = ws.ratios.cols[a].map(() => 1);
    layoutWs(ws);
    scheduleSave();
  });
  return g;
}

function addPaneToActive() {
  if (!activeWs || !activeWs.panes.length) return newWorkspace();
  if (activeWs.panes.length >= MAX_PANES) { flashNote(activeWs, MAX_PANES + ' agents is the limit for one workspace. Start a new workspace (Ctrl+Shift+T).'); return; }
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
const wsAgents = (ws) => [...new Set(ws.panes.map((p) => p.agent))].map(agentById); // multi-CLI label
// Your rename > a name learned from context > the first agent's name > just the number
const wsTitle = (ws) => ws.custom || ws.auto || (ws.panes[0] ? agentById(ws.panes[0].agent).name : 'Workspace ' + String(ws.num).padStart(2, '0'));

// Auto-name a workspace once it has context: the agent's own conversation title, else your first prompt.
const GENERIC_TITLE = /^(claude code|claude|codex|openai codex|gemini( cli)?|copilot( cli)?|opencode|(windows )?powershell|pwsh|cmd|administrator)$/i;
const cleanAgentTitle = (t) => (t || '').replace(/^[\s✳✻✶✢·•*⠁-⣿◐◓◑◒|/\\-]+/, '').replace(/^Administrator:\s*/i, '')
  .replace(/^claude code[\s:·|-]+(?=\S)/i, '').trim(); // "Claude Code · Fix auth" -> "Fix auth"
const shorten = (t) => (t.length > 46 ? t.slice(0, 46).replace(/\s+\S*$/, '') + '…' : t);
// Names come from context: the agent's own conversation title (best) or your first prompt. A rename always wins.
// Every chat gets its own name; the workspace takes its first chat's name.
function learnName(p, text, fromTitle) {
  const ws = p.ws;
  let t = cleanAgentTitle(text).replace(/\s+/g, ' ');
  if (!t || t.length < 3 || GENERIC_TITLE.test(t) || /\.exe$/i.test(t) || /^[A-Z]:\\|^~/.test(t) || t === folderName(p.cwd)) return;
  t = shorten(t);
  let changed = false;
  if (fromTitle || !p.chatName) { if (p.chatName !== t) { p.chatName = t; changed = true; } }
  if (!ws.custom && p === ws.panes[0] && (fromTitle || !ws.auto) && ws.auto !== t) { ws.auto = t; changed = true; }
  if (changed) { renderPaneHead(p); renderTabs(); announce(); }
}

// ======================= launcher =======================
function showLauncher(ws, asSplit) {
  ws.launcher && ws.launcher.remove();
  const L = el('div', 'launch');
  L.tabIndex = 0;
  ws.launcher = L;
  ws.el.appendChild(L);

  const head = el('div', 'lh');
  const tag = el('span', null);
  tag.append(el('span', 'micro bracket', asSplit ? 'split pane' : 'new workspace'));
  if (ws.panes.length) { // a way back that doesn't depend on keyboard focus
    const back = el('button', 'back', 'Back to panes');
    back.prepend(UI.icon('back'));
    back.title = 'Back to this workspace’s panes  Esc';
    back.onclick = () => closeLauncher(ws);
    tag.append(back);
  }
  head.append(tag, el('span', 'micro', 'unit / ws-' + String(ws.id).padStart(2, '0') + ' · ' + host.hostName));
  const body = el('div', 'body');
  const left = el('div');
  const h = el('h1', 'display');
  h.append('Launch', el('br'), 'agent', el('em', null, '_'));
  left.append(h, el('p', 'sub', 'Pick a coding agent. It starts in the folder below, wired for live status and phone alerts.'));

  const right = el('div');
  right.style.display = 'grid';
  right.style.gap = '14px';
  const dir = el('div', 'dirrow');
  const pathEl = el('span', 'path', ws.launchCwd);
  const setDir = (d) => { ws.launchCwd = d; pathEl.textContent = d; drawFolders(); L.focus(); };

  // agents: the built-in ones, your own, and a tile to add one
  const grid = el('div', 'agents');
  function drawAgents() {
    grid.replaceChildren();
    ARKMAX_AGENTS.forEach((a, i) => {
      const has = !a.bin || installed[a.bin];
      const b = el('button', 'agent rise' + (has ? '' : ' missing') + (a.custom ? ' custom' : ''));
      b.style.setProperty('--c', a.color);
      b.style.setProperty('--i', i);
      b.append(el('span', 'k', i < 9 ? String(i + 1) : '·'), el('span', 'nm', a.name));
      b.append(el('span', 'micro', a.custom ? '> ' + a.cmd : a.vendor + ' · ' + (has ? 'ready' : 'not installed')));
      if (!has) b.append(el('span', 'inst', '> ' + a.install));
      if (a.custom) {
        const ed = el('span', 'aedit');
        ed.append(UI.icon('edit'));
        ed.title = 'Edit ' + a.name;
        ed.onclick = (e) => { e.stopPropagation(); agentForm(a); };
        b.append(ed);
      }
      b.onclick = () => launch(a, has);
      b.title = 'Click to start · drag onto another tile to move it there';
      makeDraggable(b, { agent: a.id }, drawAgents);
      dropTarget(b, (x) => { if (x.agent && x.agent !== a.id) moveAgent(x.agent, a.id); });
      grid.append(b);
    });
    const add = el('button', 'agent add');
    add.append(el('span', 'k', '+'), el('span', 'nm', 'Add agent'), el('span', 'micro', 'your own CLI · a name and the command that starts it'));
    add.onclick = () => agentForm(null);
    grid.append(add);
  }

  // add / edit one of your own agents in place of the grid
  function agentForm(a) {
    const f = buildAgentForm(a, ws.launchCwd, () => { f.replaceWith(grid); drawAgents(); L.focus(); });
    grid.replaceWith(f);
    f.querySelector('input').focus();
  }

  const change = el('button', 'btn', 'Change');
  change.prepend(UI.icon('folder'));
  change.onclick = async () => { const f = await window.pty.pickFolder(ws.launchCwd); if (f) setDir(f); else L.focus(); };
  const pinBtn = el('button', 'btn');
  pinBtn.onclick = () => { const p = pinnedDirs(); savePinned(p.includes(ws.launchCwd) ? p.filter((d) => d !== ws.launchCwd) : [...p, ws.launchCwd]); drawFolders(); L.focus(); };
  // how Claude Code and Codex open: the terminal (CLI) or the chat view (app)
  const viewBtn = el('button', 'btn');
  const drawView = () => { viewBtn.textContent = store.get('defaultView', 'terminal') === 'chat' ? 'View: Chat' : 'View: Terminal'; };
  viewBtn.title = 'Open Claude Code and Codex as a terminal or as a chat app (switch any pane later from its header)';
  viewBtn.onclick = () => { store.set('defaultView', store.get('defaultView', 'terminal') === 'chat' ? 'terminal' : 'chat'); drawView(); L.focus(); };
  drawView();
  if (window.ArkChat) dir.append(el('span', 'micro', 'dir'), pathEl, viewBtn, pinBtn, change);
  else dir.append(el('span', 'micro', 'dir'), pathEl, pinBtn, change);

  // folders: pinned (drag to reorder), recent, most used
  const folders = el('div', 'folders');
  function drawFolders() {
    const pinned = pinnedDirs();
    pinBtn.textContent = pinned.includes(ws.launchCwd) ? '★ Pinned' : '☆ Pin';
    folders.replaceChildren();
    const chip = (d, extra) => {
      const b = el('button', 'fchip' + (d === ws.launchCwd ? ' on' : '') + (extra ? ' ' + extra : ''), UI.shortPath(d, host.home));
      b.title = d;
      b.onclick = () => setDir(d);
      return b;
    };
    const row = (label, list, make) => {
      if (!list.length) return;
      const r = el('div', 'frow');
      r.append(el('span', 'micro', label), ...list.map(make));
      folders.append(r);
    };
    row('pinned', pinned, (d) => {
      const b = chip(d, 'pin');
      b.title = d + '  (drag to reorder)';
      makeDraggable(b, { dir: d }, drawFolders);
      dropTarget(b, (x) => { // drop a pinned folder on another: it moves in front of it
        if (!x.dir || x.dir === d) return;
        const list = pinnedDirs().filter((p) => p !== x.dir);
        list.splice(list.indexOf(d), 0, x.dir);
        savePinned(list);
      });
      const x = el('span', 'fx', '×');
      x.title = 'Unpin';
      x.onclick = (e) => { e.stopPropagation(); savePinned(pinnedDirs().filter((p) => p !== d)); drawFolders(); };
      b.append(x);
      return b;
    });
    const recent = store.get('recentDirs', []).filter((d) => !pinned.includes(d)).slice(0, 6);
    row('recent', recent, (d) => chip(d));
    row('most used', mostUsedDirs().filter((d) => !pinned.includes(d) && !recent.includes(d)).slice(0, 6), (d) => chip(d));
  }

  right.append(grid, dir, folders);
  drawAgents();
  drawFolders();
  body.append(left, right);

  const foot = el('div', 'lf micro');
  foot.append(el('span', null, '1-9 launch'), el('span', null, 'esc cancel'), el('span', null, 'ctrl+, settings'));
  L.append(head, body, foot);

  function launch(a, has) {
    L.remove();
    ws.launcher = null;
    const cwd = a.custom && a.cwd ? a.cwd : ws.launchCwd; // your agent's own folder, if you gave it one
    remember(cwd);
    if (!ws.panes.length) ws.project = cwd; // the first agent's folder decides the project
    if (has) addPane(ws, { agent: a.id, cwd, view: store.get('defaultView', 'terminal') });
    else addPane(ws, { agent: 'shell', cwd, run: a.install, note: 'Installing ' + a.name });
  }
  L.onkeydown = (e) => {
    const n = Number(e.key);
    if (n >= 1 && n <= Math.min(9, ARKMAX_AGENTS.length)) {
      const a = ARKMAX_AGENTS[n - 1];
      launch(a, !a.bin || installed[a.bin]);
    } else if (e.key === 'Escape') closeLauncher(ws);
  };
  setTimeout(() => L.focus());
}

// Leave the agent picker: back to the panes, or drop the workspace if it never got one.
function closeLauncher(ws) {
  if (!ws || !ws.launcher) return;
  ws.launcher.remove();
  ws.launcher = null;
  if (!ws.panes.length) return closeWorkspace(ws);
  const p = ws.panes.includes(focusedPane) ? focusedPane : ws.panes[0];
  focusPane(p);
  focusInput(p);
  renderTabs();
}

// The add / edit form for your own agents (launcher and Settings > Agents). onDone runs after save, cancel or delete.
function buildAgentForm(a, startDir, onDone) {
    const f = el('form', 'aform');
    const field = (label, input) => { const w = el('label', 'af'); w.append(el('span', 'micro', label), input); return w; };
    const name = el('input'); name.value = a ? a.name : ''; name.placeholder = 'Llama'; name.required = true; name.maxLength = 24;
    const cmd = el('input'); cmd.value = a ? a.cmd : ''; cmd.placeholder = 'ollama run llama3.2'; cmd.required = true;
    cmd.spellcheck = false;
    const fdir = el('input'); fdir.value = a ? a.cwd || '' : ''; fdir.placeholder = 'Optional: always start in this folder';
    fdir.spellcheck = false;
    const pick = el('button', 'btn', 'Browse');
    pick.type = 'button';
    pick.onclick = async () => { const d = await window.pty.pickFolder(fdir.value || startDir); if (d) fdir.value = d; };
    const drow = el('div', 'arow'); drow.append(fdir, pick);
    let color = a ? a.color : GCOLORS[customAgents.length % GCOLORS.length];
    const sw = el('div', 'aswatch');
    for (const c of GCOLORS) {
      const s = el('button', 'pc sw' + (c === color ? ' on' : ''));
      s.type = 'button'; s.style.background = c;
      s.onclick = () => { color = c; sw.querySelectorAll('.sw').forEach((x) => x.classList.toggle('on', x === s)); };
      sw.append(s);
    }
    const acts = el('div', 'aacts');
    const save = el('button', 'btn solid', a ? 'Save' : 'Add agent'); save.type = 'submit';
    const cancel = el('button', 'btn', 'Cancel'); cancel.type = 'button';
    cancel.onclick = () => onDone();
    acts.append(save, cancel);
    if (a) {
      const del = el('button', 'btn danger', 'Delete'); del.type = 'button';
      del.onclick = () => { saveCustomAgents(customAgents.filter((x) => x.id !== a.id)); cancel.onclick(); };
      acts.append(del);
    }
    f.append(el('div', 'micro bracket', a ? 'edit agent' : 'new agent'),
      field('Name', name), field('Command to start it (typed into PowerShell)', cmd), field('Folder', drow), field('Color', sw), acts);
    f.onsubmit = (e) => {
      e.preventDefault();
      const entry = { id: a ? a.id : 'c-' + (name.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent') + '-' + Date.now().toString(36).slice(-4),
        name: name.value.trim(), cmd: cmd.value.trim(), cwd: fdir.value.trim(), color };
      saveCustomAgents(a ? customAgents.map((x) => (x.id === a.id ? entry : x)) : [...customAgents, entry]);
      cancel.onclick();
    };
    f.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Escape') cancel.onclick(); }; // typing here never launches
    return f;
}

// ---------- your own agents (launcher tiles that type a command into a new pane) ----------
let customAgents = store.get('customAgents', []); // [{id, name, cmd, cwd, color}]
function syncCustomAgents() {
  // keep Shell last: agentById falls back to the last entry
  for (let i = ARKMAX_AGENTS.length - 1; i >= 0; i--) if (ARKMAX_AGENTS[i].custom) ARKMAX_AGENTS.splice(i, 1);
  ARKMAX_AGENTS.splice(ARKMAX_AGENTS.length - 1, 0, ...customAgents.map((c) => ({
    id: c.id, name: c.name, vendor: 'Custom', bin: null, color: c.color, install: null, cmd: c.cmd, cwd: c.cwd, custom: true })));
  applyAgentOrder();
}
// Your tile order (drag in the launcher). Agents you haven't placed keep their default spot after the placed ones.
const DEFAULT_RANK = new Map(ARKMAX_AGENTS.map((a, i) => [a.id, i]));
function applyAgentOrder() {
  const order = store.get('agentOrder', []);
  const rank = (a) => { const i = order.indexOf(a.id); return i >= 0 ? i : order.length + (DEFAULT_RANK.has(a.id) ? DEFAULT_RANK.get(a.id) : 50); };
  ARKMAX_AGENTS.sort((a, b) => rank(a) - rank(b));
}
function moveAgent(id, beforeId) {
  const ids = ARKMAX_AGENTS.map((a) => a.id).filter((x) => x !== id);
  ids.splice(ids.indexOf(beforeId), 0, id);
  store.set('agentOrder', ids);
  applyAgentOrder();
}
function saveCustomAgents(list) { customAgents = list; store.set('customAgents', list); syncCustomAgents(); renderTabs(); }
syncCustomAgents();

// ---------- folders: pinned (your order), recent, most used ----------
const pinnedDirs = () => store.get('pinnedDirs', []);
const savePinned = (list) => store.set('pinnedDirs', list);
function mostUsedDirs() {
  const use = { ...store.get('dirUse', {}) };
  for (const w of workspaces) if (w.project && w.project !== 'No folder') use[w.project] = (use[w.project] || 0) + 1; // projects you have chats in
  return Object.entries(use).sort((a, b) => b[1] - a[1]).map(([d]) => d).filter((d) => d && d !== host.home);
}

function remember(dir) {
  store.set('lastCwd', dir);
  const use = store.get('dirUse', {});
  use[dir] = (use[dir] || 0) + 3; // a launch counts more than an old chat
  store.set('dirUse', use);
  store.set('recentDirs', [dir, ...store.get('recentDirs', []).filter((d) => d !== dir)].slice(0, 8));
}

// ======================= panes =======================
async function addPane(ws, { agent = 'shell', cwd, run, note, resume, restore, sessionId, armed, prompt, name, spawnedBy, n, chatName, view }) {
  const asChat = view === 'chat' && !run && window.ArkChat && ArkChat.supports(agent); // chat view: Claude Code / Codex only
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
  if (!run && a.custom) run = a.cmd; // your own agent: type its command (also when a saved workspace restores it)
  const r = asChat ? await window.pty.chatOpen(cwd) : await window.pty.create({ cols: term.cols, rows: term.rows, cwd, agent, run, resume, prompt });
  const pane = {
    ptyId: r.id, n: n || ws.nextN, id: host.hostName + ':' + pairingTag() + ':' + r.id, ws, term, fit, ser, el: box, ph, remote: null,
    agent: a.id, title: folderName(r.cwd), cwd: r.cwd, branch: null, label: name || '',
    status: 'idle', note: note || '', attention: false, tail: [], buf: '', pending: '',
    sessionId: sessionId || '', armed: !!armed, spawnedBy: spawnedBy || null, lastPrompt: '', typed: '', chatName: chatName || '',
    view: asChat ? 'chat' : 'terminal',
  };
  ws.nextN = Math.max(ws.nextN, pane.n) + 1;
  panes.set(r.id, pane);
  ws.panes.push(pane);
  if (asChat) { // the terminal stays hidden as a plain-text mirror; the chat UI is what you see
    box.classList.add('chatmode');
    const sid = typeof resume === 'string' && resume ? resume : sessionId || '';
    pane.chat = ArkChat.create(pane, { agent: a.id, cwd: r.cwd, resume: sid });
    box.append(pane.chat.el);
    pane.armed = true;
  }

  term.onData((d) => {
    ptyWrite(pane.ptyId, d);
    trackTyping(pane, d);
    if (d.includes('\r')) pane.armed = true; // first prompt submitted: activity now means the agent is working
    if (pane.status === 'input') setStatus(pane, 'idle', '');
  });
  term.onResize(({ cols, rows }) => { window.pty.resize(pane.ptyId, cols, rows); announce(); });
  term.onTitleChange((t) => {
    if (!t || /\.exe$/i.test(t)) return;
    pane.title = t.replace(/^Administrator:\s*/, '');
    if (pane.agent !== 'shell') learnName(pane, t, true); // e.g. Claude Code titles the window after the conversation
    renderTabs();
    announce();
  });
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
  ph.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) toggleZoom(pane); });
  setCwd(pane, r.cwd);
  renderPaneHead(pane);
  if (!spawnedBy) { focusPane(pane); focusInput(pane); } // agent-opened panes never steal your cursor
  if (prompt && pane.chat) pane.chat.send(prompt, []);
  else if (prompt) {
    pane.lastPrompt = prompt;
    learnName(pane, prompt, false);
    if (!r.promptSent) pasteWhenReady(pane, prompt); // agents without a prompt argument get it typed in once ready
  }
  renderTabs();
  announce();
  return pane;
}

// Remember what you submit in a pane: names the workspace and shows other agents what this pane is on.
function trackTyping(p, d) {
  if (d.startsWith('\x1b[200~')) d = d.slice(6).replace(/\x1b\[201~$/, ''); // bracketed paste
  if (d.startsWith('\x1b')) return; // arrows, function keys
  for (const ch of d) {
    if (ch === '\r') {
      const line = p.typed.trim();
      p.typed = '';
      if (line.length >= 3) { p.lastPrompt = line.slice(0, 300); if (p.agent !== 'shell') learnName(p, line, false); }
    } else if (ch === '\x7f' || ch === '\b') p.typed = p.typed.slice(0, -1);
    else if (ch === '\x03' || ch === '\x15') p.typed = '';
    else if (ch >= ' ') p.typed = (p.typed + ch).slice(-600);
  }
}

// Wait until the agent's UI has started and gone quiet, then type the prompt and press Enter.
function pasteWhenReady(p, text) {
  let quietT = null;
  const started = Date.now();
  const fire = () => {
    if (!panes.has(p.ptyId)) return;
    if (Date.now() - started < 4000) { quietT = setTimeout(fire, 4000 - (Date.now() - started)); return; }
    p.onOutput = null;
    p.term.paste(text);
    setTimeout(() => ptyWrite(p.ptyId, '\r'), 150);
  };
  const check = () => {
    clearTimeout(quietT);
    quietT = setTimeout(fire, 2500); // 2.5s of quiet = the agent's UI is up and waiting
  };
  p.onOutput = () => { if (Date.now() - started < 45000) check(); else p.onOutput = null; };
  check();
  setTimeout(() => { p.onOutput = null; }, 46000);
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
  const [cls] = UI.status(p.status);
  p.ph.replaceChildren(el('span', 'sq'), el('span', 'pn', '[' + String(p.n).padStart(2, '0') + '] ' + a.name + (p.label ? ' · ' + p.label : '')),
    el('span', 'pp', '· ' + UI.shortPath(p.cwd, host.home) + (p.branch ? '  ⎇ ' + p.branch : '')));
  if (p.spawnedBy) p.ph.append(el('span', 'by', 'by [' + String(p.spawnedBy).padStart(2, '0') + ']'));
  if (p.remote) p.ph.append(el('span', 'phone', 'phone view ' + p.remote.cols + '×' + p.remote.rows + ' · click to take back'));
  else if (p.ws.zoom === p && p.ws.panes.length > 1) p.ph.append(el('span', 'phone', 'zoom · ' + p.ws.panes.length + ' panes'));
  const tools = el('span', 'tools');
  tools.append(el('span', 'status ' + cls, ''));
  if (window.ArkChat && ArkChat.supports(p.agent)) { // same session, other view
    const v = el('button', 'pb vsw', p.view === 'chat' ? 'Terminal' : 'Chat');
    v.title = p.view === 'chat' ? 'Show this chat as the terminal (CLI)' : 'Show this chat as an app (messages, files, previews)';
    v.onclick = (e) => { e.stopPropagation(); switchView(p); };
    tools.append(v);
  }
  const z = el('button', 'pb', null);
  z.title = (p.ws.zoom === p ? 'Back to grid' : 'Zoom') + '  Ctrl+Shift+Enter';
  z.append(UI.icon('zoom'));
  z.onclick = (e) => { e.stopPropagation(); toggleZoom(p); };
  const x = el('button', 'pb close' + (p.closeArmed ? ' armed' : ''), p.closeArmed ? 'Kill' : null);
  x.title = 'Close pane  Ctrl+Shift+W';
  if (!p.closeArmed) x.append(UI.icon('x'));
  x.onclick = (e) => { e.stopPropagation(); closePaneUI(p); };
  tools.append(z, x);
  p.ph.append(tools);
  p.el.classList.toggle('input', p.status === 'input');
  p.el.classList.toggle('remote', !!p.remote);
}

// Terminal <-> Chat: open the same session in the other view at the same spot, then close the old pane.
async function switchView(p) {
  if (p.status === 'running' || (p.chat && p.chat.running)) { flashNote(p.ws, 'It’s working on something. Let it finish (or stop it), then switch.'); return; }
  const ws = p.ws;
  const to = p.view === 'chat' ? 'terminal' : 'chat';
  let sid = p.chat ? p.chat.sessionId : p.sessionId;
  if (!sid && p.agent === 'codex') { // terminal Codex doesn't report its session: take the newest one in this folder
    try { const h = await window.pty.historyList(); sid = (h.find((s) => s.agent === 'codex' && projKey(s.cwd) === projKey(p.cwd)) || {}).id || ''; } catch { /* new chat */ }
  }
  const idx = ws.panes.indexOf(p);
  const np = await addPane(ws, { agent: p.agent, cwd: p.cwd, view: to, resume: sid || (to === 'terminal' && p.armed ? true : ''),
    sessionId: p.agent === 'claude' ? sid : '', n: p.n, name: p.label, chatName: p.chatName });
  np.lastPrompt = p.lastPrompt;
  ws.panes.splice(ws.panes.indexOf(np), 1);
  ws.panes.splice(idx, 0, np);
  closePane(p);
  layoutWs(ws);
  focusPane(np);
  focusInput(np);
  if (to === 'chat') store.set('defaultView', 'chat'); else store.set('defaultView', 'terminal'); // new Claude/Codex panes follow your last choice
}

// Mouse close: a pane with a live agent needs a second click within 3s.
function closePaneUI(p) {
  const live = p.agent !== 'shell' || p.status === 'running';
  if (live && !p.closeArmed) {
    p.closeArmed = true;
    renderPaneHead(p);
    setTimeout(() => { if (p.closeArmed) { p.closeArmed = false; renderPaneHead(p); } }, 3000);
    return;
  }
  closePane(p);
}

// Short message over the active workspace (limits, denials, agent actions).
function flashNote(ws, text) {
  const t = el('div', 'toast', text);
  ws.el.append(t);
  setTimeout(() => t.classList.add('out'), 3800);
  setTimeout(() => t.remove(), 4300);
}
const toast = (text) => activeWs && flashNote(activeWs, text);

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

function closePane(pane) {
  if (pane.chat) { pane.chat.close(); dropPane(pane.ptyId); return; }
  window.pty.kill(pane.ptyId);
}

window.pty.onData((id, d) => {
  const p = panes.get(id);
  if (!p) return;
  p.term.write(d);
  p.buf = (p.buf + d).slice(-SCROLLBACK_BYTES);
  p.lastOut = Date.now();
  if (p.onOutput) p.onOutput();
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

window.pty.onExit((id) => dropPane(id));
function dropPane(id) {
  const p = panes.get(id);
  if (!p) return;
  panes.delete(id);
  p.term.dispose();
  p.el.remove();
  const ws = p.ws;
  ws.panes = ws.panes.filter((x) => x !== p);
  if (ws.panes.length) layoutWs(ws); // re-tile the remaining panes
  if (!ws.panes.length && !ws.launcher) closeWorkspace(ws);
  else if (focusedPane === p && ws.panes[0]) { focusPane(ws.panes[0]); focusInput(ws.panes[0]); }
  renderTabs();
  announce();
}

window.pty.onAgent((id, ev, msg, session, prompt) => {
  const p = panes.get(id);
  if (!p) return;
  if (prompt) { p.lastPrompt = String(prompt).slice(0, 300); learnName(p, prompt, false); }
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
      n.onclick = () => { selectWs(p.ws); focusPane(p); focusInput(p); };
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
// Sidebar: PINNED workspaces, then PROJECTS (a folder) > WORKSPACES (a group of agents) > CHATS (its panes).
let renaming = false;
let sideFilter = '';
const projMeta = store.get('projects', {}); // project key -> {name, collapsed}
const saveProj = () => store.set('projects', projMeta);
const projKey = (path) => String(path || host.home || '').replace(/[\\/]+$/, '').toLowerCase();
const projName = (path) => (projMeta[projKey(path)] && projMeta[projKey(path)].name) || folderName(path) || 'Home';
const RANK = { input: 3, running: 2, done: 1, idle: 0 };
const worst = (list) => list.reduce((s, x) => (RANK[x] > RANK[s] ? x : s), 'idle');
const wsStatus = (ws) => worst(ws.panes.map((p) => p.status));
const paneLabel = (p) => p.label || p.chatName || p.lastPrompt || agentById(p.agent).name;

function projectGroups() {
  const groups = new Map(); // workspaces are newest first, so projects come out by latest activity
  for (const ws of workspaces) {
    const key = projKey(ws.project);
    if (!groups.has(key)) groups.set(key, { key, path: ws.project, list: [] });
    groups.get(key).list.push(ws);
  }
  const out = [...groups.values()];
  const recent = (g) => Math.max(...g.list.map((w) => (w.dormant ? w.dormant.updated : Date.now()))); // open workspaces count as now
  const name = (g) => projName(g.path).toLowerCase();
  const ord = (g) => { const o = (projMeta[g.key] || {}).order; return o == null ? 1e9 : o; };
  if (projSort === 'custom') out.sort((a, b) => ord(a) - ord(b) || recent(b) - recent(a));
  else if (projSort === 'recent') out.sort((a, b) => recent(b) - recent(a));
  else if (projSort === 'name') out.sort((a, b) => name(a).localeCompare(name(b)));
  else if (projSort === 'chats') out.sort((a, b) => b.list.length - a.list.length);
  return out;
}
const SORTS = { recent: 'Last updated', name: 'Name', chats: 'Most chats', custom: 'Custom (drag)' };
const SHOWS = { all: 'All chats', open: 'Open only (hide imported)' };
let projSort = store.get('projSort', 'recent');
let showMode = store.get('showMode', 'all');

// Drag a project onto another (reorder / join its group), onto a group header (move in), or onto "Projects" (ungroup).
// Drag a group header onto another to reorder groups. Any drag switches sorting to Custom.
// Mouse-tracked drag (not HTML5 drag-and-drop, which the Tauri build turns off so files can be dropped on panes).
// Press on a draggable row and move 6px: the row follows as a drag; release over a drop target to drop.
let dragging = null; // {proj: key} | {pg: id} | {dir: path}
const dropHandlers = new WeakMap(); // element -> onDrop(data)
function makeDraggable(row, data, after) {
  row.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('button:not(.fchip):not(.agent), input, .aedit, .fx')) return;
    const x0 = e.clientX, y0 = e.clientY;
    let over = null;
    const move = (m) => {
      if (!dragging && Math.hypot(m.clientX - x0, m.clientY - y0) < 6) return;
      if (!dragging) { dragging = data; row.classList.add('dragging'); document.body.classList.add('dragmode'); }
      const t = document.elementFromPoint(m.clientX, m.clientY);
      let hit = t;
      while (hit && !dropHandlers.has(hit)) hit = hit.parentElement;
      if (hit !== over) { over?.classList.remove('dropon'); over = hit; over?.classList.add('dropon'); }
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up, true);
      if (!dragging) return;
      const d = dragging;
      dragging = null;
      row.classList.remove('dragging');
      document.body.classList.remove('dragmode');
      over?.classList.remove('dropon');
      // swallow the click that follows a drag, so dropping doesn't also open or collapse the row
      // (only the click that comes with this release: the guard expires right after, so it can't eat a later click)
      const swallow = (c) => { c.stopPropagation(); c.preventDefault(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }));
      if (over && over !== row) dropHandlers.get(over)(d);
      (after || renderTabs)();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up, true);
  });
}
function dropTarget(row, onDrop) { dropHandlers.set(row, onDrop); }
function moveProject(key, beforeKey, groupId) { // groupId: target group id, or null = ungrouped
  const flat = sections().flatMap((s) => s.projs.map((g) => g.key)).filter((k) => k !== key);
  const i = beforeKey ? flat.indexOf(beforeKey) : -1;
  flat.splice(i < 0 ? flat.length : i, 0, key);
  flat.forEach((k, n) => { (projMeta[k] || (projMeta[k] = {})).order = n; });
  const m = projMeta[key];
  if (groupId) m.group = groupId; else delete m.group;
  projSort = 'custom'; store.set('projSort', projSort);
  saveProj();
}
function moveGroup(id, beforeId) {
  const from = pgroups.findIndex((p) => p.id === id);
  const [pg] = pgroups.splice(from, 1);
  const to = pgroups.findIndex((p) => p.id === beforeId);
  pgroups.splice(to < 0 ? pgroups.length : to, 0, pg);
  savePg();
}
function sectionMenu(anchor) {
  popMenu(anchor, (m, close) => {
    const pick = (fn) => () => { fn(); close(); renderTabs(); };
    m.append(el('div', 'micro ph', 'Sort projects by'));
    for (const [k, v] of Object.entries(SORTS)) m.append(popItem(v, pick(() => { projSort = k; store.set('projSort', k); }), projSort === k ? '✓' : '', null, projSort === k));
    m.append(el('div', 'micro ph', 'Show'));
    for (const [k, v] of Object.entries(SHOWS)) m.append(popItem(v, pick(() => { showMode = k; store.set('showMode', k); }), showMode === k ? '✓' : '', null, showMode === k));
    m.append(el('div', 'sep'), popItem('New group', () => { close(); newGroup([]); }, '+'));
    m.append(popItem('Collapse all projects', pick(() => { for (const g of projectGroups()) (projMeta[g.key] || (projMeta[g.key] = {})).collapsed = true; saveProj(); }), '▸'));
    m.append(popItem('Reset to defaults', pick(() => { projSort = 'recent'; showMode = 'all'; store.set('projSort', projSort); store.set('showMode', showMode); for (const v of Object.values(projMeta)) delete v.order; saveProj(); }), '↺'));
  });
}
const matches = (ws) => !(ws.dormant && showMode === 'open') && (!sideFilter ||
  [wsTitle(ws), projName(ws.project), ...ws.panes.map(paneLabel)].join(' ').toLowerCase().includes(sideFilter));
const filtering = () => !!sideFilter || showMode !== 'all';
// ---------- custom groups of projects (your own sections, each with a glyph and a color) ----------
const GLYPHS = ['◆', '●', '▲', '■', '★', '✦', '⬢', '◉', '⚑', '⚡', '♥', '☀', '⌘', '✚', '☰', '♦'];
const GCOLORS = ['#FF5A1F', '#22D3A6', '#3B82F6', '#A855F7', '#FACC15', '#F43F5E', '#14B8A6', '#EAEAEA'];
const pgroups = store.get('pgroups', []); // [{id, name, icon, color, collapsed}]
const savePg = () => store.set('pgroups', pgroups);
function sections() { // [{pg, projs}] : each custom group, then the ungrouped projects (pg = null)
  const all = projectGroups();
  const gid = (g) => { const id = (projMeta[g.key] || {}).group; return pgroups.some((p) => p.id === id) ? id : null; };
  const pin = (g) => !!(projMeta[g.key] || {}).pinned;
  return [...pgroups.map((pg) => ({ pg, projs: all.filter((g) => !pin(g) && gid(g) === pg.id) })), { pg: null, projs: all.filter((g) => !pin(g) && !gid(g)) }];
}
const pinnedProjects = () => projectGroups().filter((g) => (projMeta[g.key] || {}).pinned);
function newGroup(projKeys) {
  const n = pgroups.length;
  const pg = { id: 'g' + Date.now().toString(36), name: 'Group ' + (n + 1), icon: GLYPHS[n % GLYPHS.length], color: GCOLORS[n % GCOLORS.length], collapsed: false };
  pgroups.push(pg);
  for (const k of projKeys) (projMeta[k] || (projMeta[k] = {})).group = pg.id;
  savePg(); saveProj(); renderTabs();
  setTimeout(() => renameRow($('#tabs [data-pg="' + pg.id + '"]')));
}
// small anchored menu; closes on any outside click
function popMenu(anchor, fill) {
  document.querySelector('.pop')?.remove();
  const m = el('div', 'pop');
  const close = () => m.remove();
  fill(m, close);
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8)) + 'px';
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { close(); document.removeEventListener('mousedown', off); } }));
}
const popItem = (label, fn, glyph, color, on) => {
  const b = el('button', 'pi' + (on ? ' on' : ''));
  const g = el('span', 'pg', glyph || '');
  if (color) g.style.color = color;
  b.append(g, el('span', null, label));
  b.onclick = (e) => { e.stopPropagation(); fn(); };
  return b;
};
function groupMenu(anchor, key) {
  popMenu(anchor, (m, close) => {
    const cur = (projMeta[key] || {}).group;
    m.append(el('div', 'micro ph', 'Move project to'));
    for (const pg of pgroups) m.append(popItem(pg.name, () => { (projMeta[key] || (projMeta[key] = {})).group = pg.id; saveProj(); close(); renderTabs(); }, pg.icon, pg.color, cur === pg.id));
    if (cur) m.append(popItem('No group', () => { delete projMeta[key].group; saveProj(); close(); renderTabs(); }, '○'));
    m.append(popItem('New group…', () => { close(); newGroup([key]); }, '+'));
  });
}
function styleMenu(anchor, pg, save = savePg, clear) { // pick a glyph and color (groups and projects)
  popMenu(anchor, (m, close) => {
    const set = (k, v) => () => { pg[k] = v; if (!pg.color) pg.color = GCOLORS[0]; save(); close(); renderTabs(); };
    m.append(el('div', 'micro ph', 'Icon'));
    const gl = el('div', 'pgrid');
    for (const g of GLYPHS) { const b = el('button', 'pc' + (g === pg.icon ? ' on' : ''), g); b.style.color = pg.color || 'var(--fg)'; b.onclick = set('icon', g); gl.append(b); }
    m.append(gl, el('div', 'micro ph', 'Color'));
    const cl = el('div', 'pgrid');
    for (const c of GCOLORS) { const b = el('button', 'pc sw' + (c === pg.color ? ' on' : '')); b.style.background = c; b.onclick = set('color', c); cl.append(b); }
    m.append(cl);
    if (clear) m.append(popItem('Default folder icon', () => { clear(); save(); close(); renderTabs(); }, '↺'));
  });
}
function groupRow(pg, projs) {
  const r = el('div', 'grow-h' + (pg.collapsed ? ' closed' : ''));
  r.dataset.pg = pg.id;
  r.style.setProperty('--c', pg.color);
  const chev = UI.icon('chev');
  chev.classList.add('chev');
  const ic = el('button', 'gico', pg.icon);
  ic.title = 'Change icon and color';
  ic.onclick = (e) => { e.stopPropagation(); styleMenu(ic, pg); };
  const acts = el('span', 'acts');
  acts.append(rowBtn('edit', 'Rename group', () => renameRow(r)),
    rowBtn('x', 'Remove group (its projects stay)', () => { pgroups.splice(pgroups.indexOf(pg), 1); savePg(); renderTabs(); }));
  r.append(chev, ic, el('span', 'gname', pg.name), el('span', 'cnt', String(projs.length)), acts);
  r.onclick = () => { pg.collapsed = !pg.collapsed; savePg(); renderTabs(); };
  makeDraggable(r, { pg: pg.id });
  dropTarget(r, (d) => { if (d.pg && d.pg !== pg.id) moveGroup(d.pg, pg.id); if (d.proj) moveProject(d.proj, null, pg.id); });
  return r;
}

// what Ctrl+1..9 counts: the workspaces you can see, top to bottom
function sidebarOrder() {
  const out = workspaces.filter((w) => w.pinned);
  for (const g of pinnedProjects()) if (!(projMeta[g.key] || {}).collapsed) out.push(...g.list.filter((w) => !w.pinned));
  for (const s of sections()) if (!s.pg || !s.pg.collapsed) for (const g of s.projs) if (!(projMeta[g.key] || {}).collapsed) out.push(...g.list.filter((w) => !w.pinned));
  return out;
}

function renderTabs() {
  if (renaming || dragging) return; // re-drawing mid-drag would cancel the drag
  scheduleSave(); // every structural change (open, close, rename, cwd, status) is saved
  const box = $('#tabs');
  box.replaceChildren();
  $('#wsCount').textContent = String(workspaces.length).padStart(2, '0');
  const pinned = workspaces.filter((w) => w.pinned && matches(w));
  const pinP = pinnedProjects();
  if (pinned.length || pinP.length) box.append(el('div', 'side-label', 'Pinned'));
  for (const ws of pinned) box.append(...wsRows(ws, 0));
  const pl = el('div', 'side-label', 'Projects');
  const sortBtn = el('button', 'sortb', SORTS[projSort].split(' (')[0]);
  sortBtn.title = 'Sort, filter and group projects';
  sortBtn.onclick = (e) => { e.stopPropagation(); sectionMenu(sortBtn); };
  const addG = el('button', 'sortb', '+ Group');
  addG.title = 'New custom group for projects';
  addG.onclick = () => newGroup([]);
  pl.append(addG, sortBtn);
  dropTarget(pl, (d) => { if (d.proj) moveProject(d.proj, null, null); }); // drop here = take it out of its group
  const projRows = (projs, into) => {
    for (const g of projs) {
      const list = g.list.filter((w) => !w.pinned && matches(w));
      if (filtering() && !list.length) continue;
      into.append(projectRow(g, list));
      if (!(projMeta[g.key] || {}).collapsed || sideFilter) for (const ws of list) into.append(...wsRows(ws, 1));
    }
  };
  projRows(pinP, box);
  const secs = sections();
  for (const { pg, projs } of secs.filter((s) => s.pg)) {
    if (filtering() && !projs.some((g) => g.list.some(matches))) continue;
    box.append(groupRow(pg, projs));
    if (!pg.collapsed || sideFilter) {
      const body = el('div', 'gbody');
      body.style.setProperty('--gc', pg.color);
      projRows(projs, body);
      if (!projs.length) body.append(el('div', 'side-empty', 'Empty. Use a project’s group button to move it here.'));
      box.append(body);
    }
  }
  box.append(pl);
  projRows(secs[secs.length - 1].projs, box);
  if (!workspaces.length) box.append(el('div', 'side-empty', 'No workspaces yet. Ctrl+Shift+T starts one.'));
  renderCrumb();
}

function statusDot(status) {
  const d = el('span', 'sdot ' + UI.status(status)[0]);
  d.title = UI.status(status)[1];
  return d;
}
function rowBtn(icon, title, fn, extra) {
  const b = el('button', 'rb' + (extra ? ' ' + extra : ''));
  b.title = title;
  if (icon) b.append(UI.icon(icon));
  b.onclick = (e) => { e.stopPropagation(); fn(b); };
  return b;
}

function projectRow(g, list) {
  const meta = projMeta[g.key] || (projMeta[g.key] = {});
  const r = el('div', 'prow' + (meta.collapsed ? ' closed' : ''));
  r.title = g.path || '';
  const chev = UI.icon('chev');
  chev.classList.add('chev');
  const name = el('span', 'pname', projName(g.path));
  const st = worst(g.list.flatMap((w) => w.panes.map((p) => p.status)));
  const ic = el('button', 'picon');
  if (meta.icon) { ic.textContent = meta.icon; ic.style.color = meta.color; } else ic.append(UI.icon('folder'));
  ic.title = 'Change icon and color';
  ic.onclick = (e) => { e.stopPropagation(); styleMenu(ic, meta, saveProj, () => { delete meta.icon; delete meta.color; }); };
  if (meta.color) r.style.setProperty('--pc', meta.color);
  r.append(chev, ic, name, el('span', 'cnt', String(g.list.length)));
  if (st === 'input' || st === 'running') r.append(statusDot(st)); // a collapsed project still shows red / green
  const acts = el('span', 'acts');
  acts.append(rowBtn('plus', 'New workspace in ' + projName(g.path), () => newWorkspace({ project: g.path, cwd: g.path })));
  const x = rowBtn(meta.armed ? null : 'x', 'Close project (all its workspaces)', () => closeProject(g, meta), meta.armed ? 'armed' : '');
  if (meta.armed) x.textContent = 'Kill';
  acts.append(x);
  r.append(acts);
  r.onclick = () => { meta.collapsed = !meta.collapsed; saveProj(); renderTabs(); };
  r.dataset.proj = g.key;
  acts.prepend(rowBtn('pin', meta.pinned ? 'Unpin project' : 'Pin project to top', () => { meta.pinned = !meta.pinned; saveProj(); renderTabs(); }, meta.pinned ? 'on' : ''),
    rowBtn('edit', 'Rename project', () => renameRow(r)), rowBtn('group', 'Move to a group', (b) => groupMenu(b, g.key)));
  makeDraggable(r, { proj: g.key });
  dropTarget(r, (d) => { if (d.proj && d.proj !== g.key) moveProject(d.proj, g.key, (projMeta[g.key] || {}).group || null); });
  return r;
}

function closeProject(g, meta) {
  const live = g.list.some((w) => w.panes.some((p) => p.agent !== 'shell' || p.status === 'running'));
  if (live && !meta.armed) {
    meta.armed = true;
    renderTabs();
    setTimeout(() => { if (meta.armed) { meta.armed = false; renderTabs(); } }, 3000);
    return;
  }
  meta.armed = false;
  for (const ws of [...g.list]) { ws.armed = true; closeGroup(ws); }
}

function wsRows(ws, level) {
  const open = ws === activeWs || ws.open;
  const st = wsStatus(ws);
  const r = el('div', 'wrow lv' + level + (ws === activeWs ? ' active' : '') + (st === 'input' ? ' input' : '') + (ws.dormant ? ' dormant' : ''));
  r.dataset.ws = ws.id;
  r.style.setProperty('--c', (ws.dormant ? agentById(ws.dormant.agent) : wsAgent(ws)).color);
  if (ws.dormant) r.title = 'Imported chat · click to resume it · ' + new Date(ws.dormant.updated).toLocaleString();
  const chev = UI.icon('chev');
  chev.classList.add('chev');
  if (open) chev.classList.add('open');
  chev.onclick = (e) => { e.stopPropagation(); ws.open = !open; if (ws === activeWs && open) ws.open = false; renderTabs(); };
  const name = el('span', 'wname' + (ws.custom || ws.auto ? '' : ' unnamed'), wsTitle(ws));
  const tags = el('span', 'mini');
  for (const a of (ws.panes.length ? wsAgents(ws) : ws.dormant ? [agentById(ws.dormant.agent)] : [])) {
    const t = el('span', 'mt', a.id === 'shell' ? 'sh' : (a.custom ? a.name : a.id).slice(0, 2));
    t.style.setProperty('--c', a.color);
    t.title = a.name;
    tags.append(t);
  }
  r.append(chev, statusDot(st), name, tags, el('span', 'num', String(ws.num).padStart(2, '0')));
  const acts = el('span', 'acts');
  acts.append(rowBtn('pin', ws.pinned ? 'Unpin' : 'Pin to top', () => { ws.pinned = !ws.pinned; renderTabs(); }, ws.pinned ? 'on' : ''));
  const x = rowBtn(ws.armed ? null : 'x', 'Close workspace  Ctrl+Shift+X', () => closeGroup(ws), ws.armed ? 'armed' : '');
  if (ws.armed) x.textContent = 'Kill';
  acts.append(x);
  r.append(acts);
  r.onclick = () => selectWs(ws);
  acts.prepend(rowBtn('edit', 'Rename  F2', () => renameRow(r)));
  r.onauxclick = (e) => { if (e.button === 1) closeGroup(ws); }; // middle-click, like browser tabs
  const rows = [r];
  if (open) {
    if (!ws.panes.length) rows.push(el('div', 'crow lv' + (level + 1) + ' muted', ws.dormant ? 'resuming…' : 'choosing agent…'));
    for (const p of ws.panes) {
      const a = agentById(p.agent);
      const c = el('div', 'crow lv' + (level + 1) + (p === focusedPane ? ' on' : '') + (p.status === 'input' ? ' input' : ''));
      c.style.setProperty('--c', a.color);
      c.title = a.name + ' · ' + (p.cwd || '');
      const label = p.status === 'input' && p.note ? p.note : paneLabel(p);
      c.append(el('span', 'bar'), el('span', 'cn', String(p.n).padStart(2, '0')), el('span', 'cl', label), statusDot(p.status));
      c.dataset.pane = p.ptyId;
      c.onclick = (e) => { e.stopPropagation(); selectWs(ws, p); }; // one focus, no flicker back to the old pane
      rows.push(c);
    }
  }
  return rows;
}

// Rename in place: Enter saves, Esc cancels, empty hands naming back to auto.
function inlineEdit(target, value, save) {
  renaming = true;
  const input = el('input', 'inline');
  input.value = value;
  target.replaceWith(input);
  input.focus();
  input.select();
  const done = (ok) => {
    if (!renaming) return;
    renaming = false;
    if (ok) save(input.value.trim());
    renderTabs();
  };
  input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); };
  input.onclick = (e) => e.stopPropagation();
  input.onblur = () => done(true);
}

// Rename any row: workspace, chat or project. Works from double-click (even though the first click re-draws the
// row, the handler lives on the list), the ✎ button, or F2 for the active workspace.
function renameRow(row) {
  if (!row || renaming) return;
  if (row.dataset.pane) {
    const p = panes.get(Number(row.dataset.pane));
    if (p) inlineEdit(row.querySelector('.cl'), paneLabel(p), (v) => { p.label = v; renderPaneHead(p); announce(); });
  } else if (row.dataset.ws) {
    const ws = workspaces.find((w) => String(w.id) === row.dataset.ws);
    if (ws) inlineEdit(row.querySelector('.wname'), wsTitle(ws), (v) => { ws.custom = v; announce(); });
  } else if (row.dataset.proj) {
    const meta = projMeta[row.dataset.proj] || (projMeta[row.dataset.proj] = {});
    const g = projectGroups().find((x) => x.key === row.dataset.proj);
    inlineEdit(row.querySelector('.pname'), projName(g && g.path), (v) => { meta.name = v; saveProj(); });
  } else if (row.dataset.pg) {
    const pg = pgroups.find((x) => x.id === row.dataset.pg);
    if (pg) inlineEdit(row.querySelector('.gname'), pg.name, (v) => { if (v) pg.name = v; savePg(); });
  }
}
$('#tabs').addEventListener('dblclick', (e) => {
  if (e.target.closest('button, input')) return;
  e.preventDefault();
  renameRow(e.target.closest('[data-pane], [data-ws], [data-proj], [data-pg]'));
});

$('#sideSearch').addEventListener('input', (e) => { sideFilter = e.target.value.trim().toLowerCase(); renderTabs(); });
$('#sideSearch').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; sideFilter = ''; renderTabs(); e.target.blur(); } });

function renderCrumb() {
  const c = $('#crumb');
  c.replaceChildren();
  if (!activeWs) return;
  c.append(el('span', 'micro', 'ws-' + String(activeWs.num).padStart(2, '0')));
  for (const a of (activeWs.panes.length ? wsAgents(activeWs) : [wsAgent(activeWs)])) {
    const tag = el('span', 'tag', a.name);
    tag.style.setProperty('--c', a.color);
    c.append(tag);
  }
  c.append(el('b', null, wsTitle(activeWs)));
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
  ['Move between panes', 'Ctrl Alt Arrows'],
  ['Resize panes (double-click a line to even out)', 'Drag'],
  ['Zen mode (only panes)', 'Ctrl Shift F'],
  ['Full screen', 'F11'],
  ['Pin or auto-hide sidebar', 'Ctrl Shift B'],
  ['Close pane (or click its ✕)', 'Ctrl Shift W'],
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
// Paths go in quoted when they have spaces; agents turn image paths into attachments.
const quotePaths = (list) => list.map((f) => (/\s/.test(f) ? '"' + f + '"' : f)).join(' ') + ' ';
function paste(p) {
  window.pty.clipRead().then((c) => {
    if (!p || !c) return;
    if (c.files) p.term.paste(quotePaths(c.files));
    else if (c.text) p.term.paste(c.text); // term.paste honors bracketed-paste mode
  });
}
// Drop files from Explorer onto a pane: their paths are typed in, like a paste
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); // never navigate the app to a dropped file
  const box = e.target.closest && e.target.closest('.pane');
  const p = box && [...panes.values()].find((x) => x.el === box);
  const files = [...(e.dataTransfer.files || [])].map((f) => window.pty.filePath(f)).filter(Boolean);
  if (p && files.length) { p.term.paste(quotePaths(files)); focusPane(p); focusInput(p); }
});
// The Tauri build hands over dropped files as paths plus the drop point instead of DOM drop events.
if (window.pty.onDrop) window.pty.onDrop((paths, x, y) => {
  const box = document.elementFromPoint(x, y)?.closest('.pane');
  const p = box && [...panes.values()].find((q) => q.el === box);
  if (p && p.chat) { p.chat.attach(paths); focusPane(p); return; } // chat: dropped files become attachments
  if (p) { p.term.paste(quotePaths(paths)); focusPane(p); focusInput(p); }
});
function copySel(p) {
  const s = p.term.getSelection();
  if (s) { window.pty.clipWrite(s); p.term.clearSelection(); }
  return !!s;
}
function copyOrPaste(p) { if (!copySel(p)) paste(p); }

// Move focus to the nearest pane in a direction, by on-screen position.
function focusDir(dir) {
  const ws = activeWs;
  if (!ws || !focusedPane || ws.zoom) return;
  const c = (p) => { const r = p.el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, r }; };
  const from = c(focusedPane);
  let best = null;
  for (const p of ws.panes) {
    if (p === focusedPane) continue;
    const to = c(p);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const ok = dir === 'ArrowLeft' ? to.r.right <= from.r.left + 2 : dir === 'ArrowRight' ? to.r.left >= from.r.right - 2
      : dir === 'ArrowUp' ? to.r.bottom <= from.r.top + 2 : to.r.top >= from.r.bottom - 2;
    if (!ok) continue;
    const along = dir === 'ArrowLeft' || dir === 'ArrowRight' ? Math.abs(dx) : Math.abs(dy);
    const across = dir === 'ArrowLeft' || dir === 'ArrowRight' ? Math.abs(dy) : Math.abs(dx);
    const score = along + across * 2;
    if (!best || score < best.score) best = { p, score };
  }
  if (best) { focusPane(best.p); focusInput(best.p); }
}

// Zen: only the panes, nothing else. A pane that needs input still shows its red border.
function toggleZen() {
  document.body.classList.toggle('zen');
  const on = document.body.classList.contains('zen');
  if (on && activeWs) flashNote(activeWs, 'Zen mode · Ctrl+Shift+F to exit · F11 full screen');
  requestAnimationFrame(() => activeWs && layoutWs(activeWs));
}

function keyHandler(e) {
  if (e.type !== 'keydown') return true;
  const p = focusedPane;
  if (e.key === 'F11') { e.preventDefault(); window.pty.fullscreen(); return false; }
  if (e.key === 'F2') { e.preventDefault(); renameRow(document.querySelector('#tabs .wrow.active')); return false; }
  if (e.ctrlKey && e.altKey && !e.shiftKey && /^Arrow/.test(e.key)) { e.preventDefault(); focusDir(e.key); return false; }
  // Ctrl+V pastes; Ctrl+C copies only when text is selected (otherwise it still interrupts). Alt+V is left alone for agents' image paste.
  if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'v' || e.key === 'V')) { e.preventDefault(); paste(p); return false; }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'C') && p && p.term.hasSelection()) { e.preventDefault(); copySel(p); return false; }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
    const ws = sidebarOrder()[Number(e.key) - 1];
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
  else if (k === 'F') toggleZen();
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
  else if (e.key === 'Escape' && activeWs && activeWs.launcher) closeLauncher(activeWs); // Esc works even when focus is elsewhere
  else if (e.target === document.body || e.target.id === 'remote') keyHandler(e);
});
function cycle(n) {
  const live = workspaces.filter((w) => !w.dormant || w === activeWs); // cycling never wakes imported chats
  if (!live.length) return;
  selectWs(live[(live.indexOf(activeWs) + n + live.length) % live.length]);
}

$('#newTab').prepend(UI.icon('plus'));
$('#newProject').prepend(UI.icon('folder'));
$('#searchRow').prepend(UI.icon('search'));
$('#newProject').onclick = async () => {
  const f = await window.pty.pickFolder(activeWs?.project || store.get('lastCwd', host.home));
  if (f) newWorkspace({ project: f, cwd: f });
};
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
$('#themeBtn').append(UI.icon('theme'));
$('#themeBtn').onclick = (e) => {
  e.stopPropagation();
  popMenu($('#themeBtn'), (m, close) => {
    m.append(el('div', 'micro ph', 'Theme · also recolors the terminals'));
    const cur = store.get('theme', 'brutal');
    for (const t of THEMES) {
      const b = popItem(t.name, () => { applyTheme(t.id); close(); }, '', null, t.id === cur);
      const sw = el('span', 'tsw');
      for (const c of t.sw) { const i = el('i'); i.style.background = c; sw.append(i); }
      b.querySelector('.pg').replaceWith(sw);
      m.append(b);
    }
  });
};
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
      sessions.push({ id: p.id, title: paneLabel(p), n: p.n, tab: wsTitle(ws), ws: ws.num, pinned: ws.pinned,
        project: projName(ws.project), projectKey: projKey(ws.project), agent: p.agent, status: p.status, note: p.note,
        cwd: UI.shortPath(p.cwd, host.home), branch: p.branch, cols: p.term.cols, rows: p.term.rows, tail: p.tail, remote: !!p.remote });
    }
    const agents = ARKMAX_AGENTS.filter((a) => !a.bin || installed[a.bin]).map((a) => a.id);
    ArkRC.send(pairing.topic, 'sessions', { host: pairing.topic, hostName: host.hostName, agents, sessions });
  }, 150);
}

const byRcId = (id) => [...panes.values()].find((p) => p.id === id);
const rcHandlers = {
  hello: ({ device }) => { phones[device || 'phone'] = Date.now(); renderRemote(); announce(); if (settingsTab === 'pairing') renderSettings(); },
  in: ({ id, data }) => { const p = byRcId(id); if (p) { ptyWrite(p.ptyId, data); if (p.status === 'input') setStatus(p, 'idle', ''); } },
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

// ======================= agent control API (the `arkmax` command inside panes) =======================
// Each call arrives with the calling pane's id (main derived it from the pane's private token), so a pane
// can only ever see and act on its own workspace.
const MUTATING = new Set(['new-pane', 'send', 'close']);
const RATE = 10; // mutating calls per minute per pane

function resolvePane(ws, ref) {
  const s = String(ref || '').trim().toLowerCase();
  const byN = ws.panes.find((p) => String(p.n) === s.replace(/^\[?0*/, '').replace(/\]$/, ''));
  if (byN) return byN;
  const hits = ws.panes.filter((p) => p.agent === s || (p.label && p.label.toLowerCase() === s));
  if (hits.length === 1) return hits[0];
  throw new Error(hits.length ? `"${ref}" matches ${hits.length} panes, use its number (arkmax panes)` : `no pane "${ref}" in this workspace (arkmax panes)`);
}

const paneText = (p, lines) => {
  const b = p.term.buffer.active;
  const all = [];
  for (let y = 0; y < b.length; y++) all.push(b.getLine(y).translateToString(true));
  while (all.length && !all[all.length - 1].trim()) all.pop();
  return all.slice(-Math.max(1, Math.min(lines || 60, 2000))).join('\n');
};

// First agent action in a workspace asks you once; "Allow" is remembered for that workspace.
function askAllow(ws, caller, what) {
  if (ws.allowAgents) return Promise.resolve(true);
  ws.askQ = (ws.askQ || Promise.resolve()).then(() => new Promise((resolve) => {
    if (ws.allowAgents) return resolve(true);
    const bar = el('div', 'ask');
    const a = agentById(caller.agent);
    const who = el('span', 'tag', '[' + String(caller.n).padStart(2, '0') + '] ' + a.name);
    who.style.setProperty('--c', a.color);
    const yes = el('button', 'btn solid', 'Allow in this workspace');
    const no = el('button', 'btn', 'Deny');
    bar.append(who, el('span', null, 'wants to ' + what + '. Let agents here open and message panes?'), yes, no);
    ws.el.append(bar);
    if (ws !== activeWs) flashNote(activeWs || ws, 'Workspace ' + String(ws.num).padStart(2, '0') + ': an agent is asking to control panes');
    const done = (ok) => {
      bar.remove();
      if (ok) { ws.allowAgents = true; scheduleSave(); }
      if (focusedPane) focusInput(focusedPane); // hand the keyboard straight back to your pane
      resolve(ok);
    };
    yes.onclick = () => done(true);
    no.onclick = () => done(false);
  }));
  return ws.askQ;
}

function rateCheck(p) {
  const now = Date.now();
  p.calls = (p.calls || []).filter((t) => now - t < 60000);
  if (p.calls.length >= RATE) throw new Error(`slow down: at most ${RATE} pane actions per minute`);
  p.calls.push(now);
}

const API = {
  panes(caller) {
    const ws = caller.ws;
    return {
      workspace: wsTitle(ws), max: MAX_PANES,
      panes: ws.panes.map((p) => ({
        n: p.n, agent: p.agent, name: p.label || agentById(p.agent).name, status: UI.status(p.status)[1].toLowerCase(),
        cwd: p.cwd, branch: p.branch || '', lastPrompt: p.lastPrompt || '', self: p === caller, openedBy: p.spawnedBy || null,
      })),
    };
  },

  async 'new-pane'(caller, { agent, prompt, cwd, name }) {
    const ws = caller.ws;
    const want = String(agent || 'shell').toLowerCase();
    const a = ARKMAX_AGENTS.find((x) => x.id === want) || ARKMAX_AGENTS.find((x) => x.custom && x.name.toLowerCase() === want); // your agents by name too
    if (!a) throw new Error('unknown agent "' + agent + '"; use one of: ' + ARKMAX_AGENTS.map((x) => (x.custom ? x.name.toLowerCase() : x.id)).join(', '));
    if (a.bin && !installed[a.bin]) throw new Error(a.name + ' is not installed on this PC (' + a.install + ')');
    if (ws.panes.length >= MAX_PANES) throw new Error(`workspace is full (${MAX_PANES} agent panes); close one first`);
    if (!(await askAllow(ws, caller, 'open a ' + a.name + ' pane'))) throw new Error('denied by the user');
    const p = await addPane(ws, { agent: a.id, cwd: cwd || caller.cwd, prompt: String(prompt || '').slice(0, 8000), name: String(name || '').slice(0, 30), spawnedBy: caller.n });
    flashNote(ws, `[${String(caller.n).padStart(2, '0')}] opened [${String(p.n).padStart(2, '0')}] ${a.name}`);
    return { n: p.n, agent: p.agent, cwd: p.cwd };
  },

  async send(caller, { pane, text, enter }) {
    const ws = caller.ws;
    const t = resolvePane(ws, pane);
    if (t === caller) throw new Error('that is your own pane');
    if (!text) throw new Error('nothing to send');
    if (!(await askAllow(ws, caller, 'message pane [' + String(t.n).padStart(2, '0') + ']'))) throw new Error('denied by the user');
    // agents get a label so they know another agent is talking; a shell gets the bare command
    const body = String(text).slice(0, 8000);
    t.term.paste(t.agent === 'shell' ? body : `[from pane ${caller.n}] ${body}`);
    if (enter !== false) setTimeout(() => ptyWrite(t.ptyId, '\r'), 150);
    return { n: t.n };
  },

  async read(caller, { pane, lines, waitIdle }) {
    const t = resolvePane(caller.ws, pane);
    const deadline = Date.now() + Math.min(Number(waitIdle) || 0, 180) * 1000;
    // idle = not running and no new output for 4s
    while (Date.now() < deadline && panes.has(t.ptyId) && (t.status === 'running' || Date.now() - (t.lastOut || 0) < 4000)) {
      await new Promise((r) => setTimeout(r, 500));
    }
    return { n: t.n, agent: t.agent, status: UI.status(t.status)[1].toLowerCase(), text: paneText(t, lines) };
  },

  context(caller, { op, text }) {
    const ws = caller.ws;
    if (op === 'add') {
      const stamp = new Date().toTimeString().slice(0, 5);
      ws.notes = (ws.notes + `[pane ${caller.n} | ${caller.agent} | ${stamp}] ${String(text).slice(0, 4000)}\n`).slice(-20000);
      scheduleSave();
    } else if (op === 'clear') {
      ws.notes = '';
      scheduleSave();
    }
    return { notes: ws.notes };
  },

  notify(caller, { text }) {
    setStatus(caller, 'input', String(text || 'Needs your attention').slice(0, 200));
    return { ok: true };
  },

  close(caller, { pane }) {
    const t = resolvePane(caller.ws, pane);
    if (t !== caller && t.spawnedBy !== caller.n) throw new Error('you can only close panes you opened');
    closePane(t);
    return { n: t.n };
  },
};

window.pty.onApi(async (rid, paneId, cmd, args) => {
  let result;
  try {
    const caller = panes.get(paneId);
    if (!caller) throw new Error('your pane is gone');
    if (MUTATING.has(cmd)) rateCheck(caller);
    result = await API[cmd](caller, args || {});
  } catch (e) {
    result = { error: e.message || String(e) };
  }
  window.pty.apiReply(rid, result);
});

// ======================= settings =======================
let settingsTab = null;
let inv = null;
let filterText = '';
const TABS = [['history', 'Import'], ['usage', 'Usage'], ['pairing', 'Pairing'], ['agents', 'Agents'], ['plugins', 'Plugins'], ['skills', 'Skills'], ['keys', 'Shortcuts']];

async function openSettings(tab) {
  settingsTab = tab || settingsTab || 'pairing';
  $('#settings').classList.add('on');
  renderSettings();
  if (!inv) { inv = await window.pty.inventory(); renderSettings(); }
}
function closeSettings() {
  $('#settings').classList.remove('on');
  settingsTab = null;
  focusedPane && focusInput(focusedPane);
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
  ({ history: pageHistory, usage: pageUsage, pairing: pagePairing, agents: pageAgents, plugins: pagePlugins, skills: pageSkills, keys: pageKeys })[settingsTab](body);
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

let agentFormOpen = null; // Settings > Agents: null, 'new', or the id being edited
function pageAgents(body) {
  const add = el('button', 'btn solid', '+ Add agent');
  add.onclick = () => { agentFormOpen = 'new'; renderSettings(); };
  header(body, 'Agents', 'drag to reorder · same order as the launcher', add);
  if (agentFormOpen) {
    const a = agentFormOpen === 'new' ? null : ARKMAX_AGENTS.find((x) => x.id === agentFormOpen && x.custom);
    const f = buildAgentForm(a, store.get('lastCwd', host.home), () => { agentFormOpen = null; renderSettings(); });
    f.classList.add('inset');
    body.append(f);
    setTimeout(() => f.querySelector('input').focus());
  }
  const rows = el('div', 'rows');
  ARKMAX_AGENTS.forEach((a, i) => {
    const has = !a.bin || installed[a.bin];
    const r = el('div', 'row agrow');
    r.title = 'Drag to reorder';
    const t = el('div', 't');
    const tag = el('span', 'tag', a.vendor);
    tag.style.setProperty('--c', a.color);
    t.append(a.name + '  ', tag);
    const btns = el('span', 'abtns');
    if (a.custom) {
      const ed = el('button', 'btn', 'Edit');
      ed.onclick = () => { agentFormOpen = a.id; renderSettings(); };
      btns.append(ed);
    }
    const go = el('button', has ? 'btn' : 'btn danger', has ? 'Launch' : 'Install');
    go.onclick = () => { closeSettings(); newWorkspace({ agent: has ? a.id : 'shell', run: has ? undefined : a.install, cwd: a.custom && a.cwd ? a.cwd : store.get('lastCwd', host.home) }); };
    btns.append(go);
    r.append(el('span', 'no', String(i + 1).padStart(2, '0')), t, btns);
    const desc = a.custom ? '> ' + a.cmd + (a.cwd ? '  ·  starts in ' + a.cwd : '')
      : a.bin ? (installed[a.bin] || 'not installed · ' + a.install) : 'PowerShell, always available';
    r.append(el('div', 'd', desc));
    makeDraggable(r, { agent: a.id }, renderSettings);
    dropTarget(r, (x) => { if (x.agent && x.agent !== a.id) moveAgent(x.agent, a.id); });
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

// Share your Claude skills with Codex, Copilot and Gemini (Tauri build only: links are made by the Rust side).
let shareState = null;
let shareBusy = '';
let lastImport = null; // {added, skipped, plugins} from the last import, to show plugin reinstall commands
function shareSkillsPanel(body) {
  if (!window.pty.skillsShareStatus) return;
  const plugins = store.get('shareSkillPlugins', false);
  const box = el('div', 'share');
  const head = el('div', 'shh');
  const io = el('span', 'abtns shio');
  const exp = el('button', 'btn', 'Export all skills');
  exp.title = 'Every skill on this PC (Claude, Codex, Copilot, Gemini) plus your plugin list, in one .zip for a new device';
  exp.onclick = async () => {
    try { const r = await window.pty.skillsExport(); if (r) toast('Exported ' + r.skills + ' skills and ' + r.plugins + ' plugins to ' + r.file); }
    catch (e) { toast('Export failed: ' + e); }
  };
  const imp = el('button', 'btn solid', 'Import skills');
  imp.title = 'Unpack an ArkMax skills .zip into your Claude skills, then share them with every agent';
  imp.onclick = async () => {
    try {
      const r = await window.pty.skillsImport();
      if (!r) return;
      for (const t of (shareState ? shareState.targets : [{ id: 'agents' }, { id: 'gemini' }])) await window.pty.skillsShare(t.id, true, store.get('shareSkillPlugins', false));
      lastImport = r;
      toast('Imported ' + r.added.length + ' skills' + (r.skipped.length ? ' (' + r.skipped.length + ' already here, kept yours)' : '') + ' and shared them with every agent');
    } catch (e) { toast('Import failed: ' + e); }
    shareState = null;
    inv = await window.pty.inventory(); // the imported skills now show in the list below
    renderSettings();
  };
  io.append(exp, imp);
  const htxt = el('div', 'sht');
  htxt.append(el('b', null, 'Share with other agents'),
    el('span', 'micro', 'links your Claude skills into each agent’s skills folder · edits stay in one place · never overwrites a skill an agent already has'));
  head.append(htxt, io);
  box.append(head);
  if (lastImport && lastImport.plugins.length) { // plugins can't travel in a zip: show how to reinstall them
    const pl = el('div', 'shplug');
    pl.append(el('span', 'micro', 'Plugins from your other device · run these in Claude Code to reinstall them'));
    const cmds = [];
    for (const p of lastImport.plugins) {
      const src = p.source && (p.source.repo || p.source.url || p.source.path);
      if (src && !cmds.includes('/plugin marketplace add ' + src)) cmds.push('/plugin marketplace add ' + src);
    }
    for (const p of lastImport.plugins) cmds.push('/plugin install ' + p.key);
    const pre = el('pre', null, cmds.join('\n'));
    const copy = el('button', 'btn', 'Copy');
    copy.onclick = () => { window.pty.clipWrite(cmds.join('\n')); copy.textContent = 'Copied'; };
    pl.append(pre, copy);
    box.append(pl);
  }
  if (!shareState) {
    box.append(el('div', 'micro', 'checking…'));
    window.pty.skillsShareStatus(plugins).then((st) => { shareState = st; if (settingsTab === 'skills') renderSettings(); });
    body.append(box);
    return;
  }
  const inc = el('label', 'shinc');
  const cb = el('input'); cb.type = 'checkbox'; cb.checked = plugins;
  cb.onchange = () => { store.set('shareSkillPlugins', cb.checked); shareState = null; renderSettings(); };
  inc.append(cb, ' Also share the skills inside your enabled Claude plugins  ·  ' + shareState.sources + ' skills to share now');
  box.append(inc);
  for (const t of shareState.targets) {
    const r = el('div', 'shrow');
    const txt = el('div', 'sht');
    txt.append(el('b', null, t.name), el('span', 'micro', UI.shortPath(t.dir, host.home) + ' · ' + t.total + ' skills there' + (t.on ? ' · ' + t.linked + ' shared by ArkMax' : '')));
    const run = async (on) => {
      shareBusy = t.id; renderSettings();
      try {
        const res = await window.pty.skillsShare(t.id, on, store.get('shareSkillPlugins', false));
        const sk = res.skipped.length ? ' · ' + res.skipped.length + ' skipped (already there: ' + res.skipped.slice(0, 4).join(', ') + (res.skipped.length > 4 ? '…' : '') + ')' : '';
        toast(on ? t.name + ': ' + res.linked + ' skills shared' + sk : t.name + ': stopped sharing (' + res.removed + ' links removed)');
      } catch (e) { toast('Sharing failed: ' + e); }
      shareBusy = ''; shareState = null; renderSettings();
    };
    const btns = el('span', 'abtns');
    if (shareBusy === t.id) btns.append(el('span', 'micro', 'working…'));
    else if (t.on) {
      const sync = el('button', 'btn', 'Sync'); sync.title = 'Add new skills, drop links to deleted ones'; sync.onclick = () => run(true);
      const off = el('button', 'btn', 'Stop sharing'); off.onclick = () => run(false);
      btns.append(sync, off);
    } else {
      const on = el('button', 'btn solid', 'Share'); on.onclick = () => run(true);
      btns.append(on);
    }
    r.append(txt, btns);
    box.append(r);
  }
  body.append(box);
}

function pageSkills(body) {
  header(body, 'Skills', 'claude code + codex · share them with every agent');
  shareSkillsPanel(body);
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

// ---------- Import: your Claude Code + Codex history, opened as resumable chats ----------
let hist = null;
const showAll = new Set();
const fmtDate = (ms) => { const d = new Date(ms); const today = new Date().toDateString() === d.toDateString(); return today ? d.toTimeString().slice(0, 5) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }); };

function openFromHistory(s) {
  closeSettings();
  const open = [...panes.values()].find((p) => p.sessionId === s.id);
  if (open) return selectWs(open.ws, open); // already open: just go there
  const dormant = workspaces.find((w) => w.dormant && w.dormant.id === s.id);
  if (dormant) return selectWs(dormant); // in the sidebar, not started yet: wake it
  const ws =newWorkspace({ agent: s.agent, cwd: s.cwd, project: s.cwd, resume: s.id, sessionId: s.agent === 'claude' ? s.id : '', chatName: shorten(s.title || '') });
  if (s.title) ws.auto = shorten(s.title);
  renderTabs();
}

const projOf = (s) => (s.noFolder ? 'No folder' : s.cwd); // Claude app chats started without a folder share one project, like in the app
// Every Claude/Codex chat becomes a dormant workspace in its project; each id is imported once, so a chat you close stays closed.
function importChats(list, force) {
  const seen = new Set(store.get('imported', []));
  for (const p of panes.values()) if (p.sessionId) seen.add(p.sessionId);
  for (const w of workspaces) if (w.dormant) seen.add(w.dormant.id);
  const fresh = list.filter((s) => force ? ![...panes.values()].some((p) => p.sessionId === s.id) && !workspaces.some((w) => w.dormant && w.dormant.id === s.id) : !seen.has(s.id));
  for (const s of fresh.sort((a, b) => b.updated - a.updated)) {
    const ws = makeWs('', s.cwd, { project: projOf(s), auto: shorten(s.title || '') || (agentById(s.agent).name + ' · ' + fmtDate(s.updated)) });
    ws.dormant = { agent: s.agent, id: s.id, cwd: s.cwd, title: s.title || '', updated: s.updated };
    workspaces.push(ws);
    const k = projKey(projOf(s));
    if (s.noFolder && !projMeta[k]) projMeta[k] = { name: 'No folder' };
    else if (!projMeta[k] &&!workspaces.some((w) => w !== ws && !w.dormant && projKey(w.project) === k)) projMeta[k] = { collapsed: true };
    seen.add(s.id);
  }
  store.set('imported', [...seen]);
  saveProj();
  // chats imported before their title was readable: name them now (a rename by the user is kept)
  const byId = new Map(list.map((s) => [s.id, s]));
  let named = 0;
  for (const w of workspaces) {
    const s = w.dormant && !w.dormant.title && byId.get(w.dormant.id);
    if (!s || !s.title) continue;
    w.dormant.title = s.title;
    if (!w.custom) w.auto = shorten(s.title);
    named++;
  }
  if (fresh.length || named) { renderTabs(); scheduleSave(); }
  return fresh.length;
}
const notImported = () => (hist || []).filter((s) => ![...panes.values()].some((p) => p.sessionId === s.id) && !workspaces.some((w) => w.dormant && w.dormant.id === s.id));

function pageHistory(body) {
  const missing = hist ? notImported() : [];
  const addAll = el('button', 'btn solid', missing.length ? 'Add all to sidebar (' + missing.length + ')' : 'All in sidebar');
  addAll.disabled = !missing.length;
  addAll.onclick = () => { const n = importChats(missing, true); toast(n + ' chats added to the sidebar'); renderSettings(); };
  header(body, 'Import', 'claude code + codex history · every chat sits in the sidebar, click one to resume it', hist ? addAll : el('span', 'micro', 'scanning…'));
  if (!hist) { window.pty.historyList().then((h) => { hist = h; renderSettings(); }); return; }
  filterBox(body, 'Search history by title or folder…');
  const groups = new Map();
  for (const s of hist) {
    if (!match(s.title, s.cwd, s.agent)) continue;
    const k = projKey(projOf(s));
    if (!groups.has(k)) groups.set(k, { path: s.cwd, name: s.noFolder ? 'No folder' : projName(s.cwd), list: [] });
    groups.get(k).list.push(s);
  }
  if (!groups.size) { body.append(el('div', 'filter muted', 'Nothing found.')); return; }
  for (const [k, g] of groups) {
    const gh = el('div', 'group hist-g');
    const openProj = el('button', 'btn', 'New workspace here');
    openProj.onclick = () => { closeSettings(); newWorkspace({ project: g.path, cwd: g.path }); };
    gh.append(UI.icon('folder'), el('span', 'hn', g.name), el('span', 'micro', g.list.length + ' · ' + UI.shortPath(g.path, host.home)), openProj);
    body.append(gh);
    const rows = el('div', 'rows');
    const shown = filterText || showAll.has(k) ? g.list : g.list.slice(0, 5);
    for (const s of shown) {
      const a = agentById(s.agent);
      const r = el('div', 'row hist');
      const tag = el('span', 'tag', a.id === 'claude' ? 'claude' : a.id);
      tag.style.setProperty('--c', a.color);
      const isOpen = [...panes.values()].some((p) => p.sessionId === s.id);
      const go = el('button', isOpen ? 'btn solid' : 'btn', isOpen ? 'Go to' : 'Open');
      go.onclick = () => openFromHistory(s);
      const t = el('div', 't');
      t.append(tag, ' ', s.title || a.name + ' session · ' + new Date(s.updated).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
      r.append(el('span', 'no', fmtDate(s.updated)), t, go);
      r.append(el('div', 'd', [s.branch && '⎇ ' + s.branch, (s.size / 1048576).toFixed(1) + ' MB', s.id.slice(0, 8)].filter(Boolean).join(' · ')));
      rows.append(r);
    }
    if (shown.length < g.list.length) {
      const more = el('button', 'more', 'Show all ' + g.list.length);
      more.onclick = () => { showAll.add(k); renderSettings(); };
      rows.append(more);
    }
    body.append(rows);
  }
}

// ---------- Usage: tokens per provider / model / project / day, plus limits where the provider writes them ----------
let usage = null;
let usageProgress = '';
window.pty.onUsageProgress((done, total) => { usageProgress = done + ' / ' + total + ' files'; if (settingsTab === 'usage' && !usage) renderSettings(); });
const fmtN = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n));

function pageUsage(body) {
  const rescan = el('button', 'btn', 'Rescan');
  rescan.onclick = () => { usage = null; usageProgress = ''; renderSettings(); };
  header(body, 'Usage', 'tokens per provider · from local session files', rescan);
  if (!usage) {
    body.append(el('div', 'filter muted', 'Reading session files… ' + usageProgress + ' (first scan reads everything, later scans only new files)'));
    if (!usage && !pageUsage.busy) {
      pageUsage.busy = true;
      window.pty.usageScan().then((u) => { usage = u; pageUsage.busy = false; renderSettings(); });
    }
    return;
  }
  const since = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const prov = {};
  for (const f of usage) {
    const P = (prov[f.kind] = prov[f.kind] || { total: 0, today: 0, models: {}, projects: {}, days: {}, limits: null, sessions: 0 });
    P.sessions++;
    if (f.limits && (!P.limits || f.limits.at > P.limits.at)) P.limits = f.limits;
    for (const [day, models] of Object.entries(f.days || {})) {
      if (day < since) continue;
      for (const [m, t] of Object.entries(models)) {
        const n = t.in + t.out + t.cw + t.cr;
        P.total += n;
        if (day === today) P.today += n;
        const M = (P.models[m] = P.models[m] || { in: 0, out: 0, cache: 0 });
        M.in += t.in; M.out += t.out; M.cache += t.cw + t.cr;
        P.projects[f.cwd || '?'] = (P.projects[f.cwd || '?'] || 0) + n;
        P.days[day] = (P.days[day] || 0) + n;
      }
    }
  }
  const cards = el('div', 'ucards');
  for (const kind of ['claude', 'codex', 'gemini']) {
    const a = agentById(kind);
    const P = prov[kind];
    const c = el('div', 'ucard');
    c.style.setProperty('--c', a.color);
    const h = el('div', 'uh');
    const tag = el('span', 'tag', a.name);
    tag.style.setProperty('--c', a.color);
    h.append(tag, el('span', 'micro', P ? P.sessions + ' sessions' : 'no local data'));
    c.append(h);
    if (!P) {
      c.append(el('p', 'muted', kind === 'gemini' ? 'Gemini CLI does not write token counts to disk that ArkMax can read yet.' : 'No sessions found on this PC.'));
      cards.append(c);
      continue;
    }
    const big = el('div', 'ubig');
    big.append(el('b', null, fmtN(P.total)), el('span', 'micro', 'tokens · 30 days'), el('b', 'sm', fmtN(P.today)), el('span', 'micro', 'today'));
    c.append(big);
    // 14-day bars
    const bars = el('div', 'ubars');
    const days = [...Array(14)].map((_, i) => new Date(Date.now() - (13 - i) * 864e5).toISOString().slice(0, 10));
    const max = Math.max(1, ...days.map((d) => P.days[d] || 0));
    for (const d of days) {
      const b = el('span', 'ub');
      b.style.height = Math.max(2, Math.round(((P.days[d] || 0) / max) * 100)) + '%';
      b.title = d + ' · ' + fmtN(P.days[d] || 0) + ' tokens';
      bars.append(b);
    }
    c.append(bars, el('div', 'micro ubl', '14 days'));
    if (P.limits && P.limits.primary) {
      for (const [lbl, w] of [['primary', P.limits.primary], ['secondary', P.limits.secondary]]) {
        if (!w) continue;
        const win = w.window_minutes >= 1440 ? Math.round(w.window_minutes / 1440) + 'd' : Math.round(w.window_minutes / 60) + 'h';
        const lim = el('div', 'ulim');
        const fill = el('span', 'f');
        fill.style.width = Math.min(100, w.used_percent) + '%';
        const track = el('span', 'tr');
        track.append(fill);
        lim.append(el('span', 'micro', win + ' limit'), track, el('b', null, Math.round(w.used_percent) + '%'),
          el('span', 'micro', w.resets_at ? 'resets ' + new Date(w.resets_at * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''));
        c.append(lim);
      }
      if (P.limits.plan_type) c.append(el('div', 'micro', 'plan: ' + P.limits.plan_type));
    } else if (kind === 'claude') {
      c.append(el('div', 'micro unote', 'Plan limits (5h / 7d) are only visible inside Claude Code, so ArkMax shows exact tokens instead.'));
    }
    const tbl = el('div', 'utbl');
    for (const [m, t] of Object.entries(P.models).sort((x, y) => (y[1].in + y[1].out + y[1].cache) - (x[1].in + x[1].out + x[1].cache)).slice(0, 5)) {
      tbl.append(el('span', 'um', m), el('span', null, fmtN(t.in) + ' in'), el('span', null, fmtN(t.out) + ' out'), el('span', null, fmtN(t.cache) + ' cache'));
    }
    c.append(el('div', 'micro', 'models · 30 days'), tbl);
    const top = Object.entries(P.projects).sort((x, y) => y[1] - x[1]).slice(0, 5);
    const pt = el('div', 'utbl two');
    for (const [p, n] of top) pt.append(el('span', 'um', projName(p)), el('span', null, fmtN(n)));
    c.append(el('div', 'micro', 'top projects · 30 days'), pt);
    cards.append(c);
  }
  body.append(cards);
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
    workspaces: workspaces.filter((ws) => ws.panes.length || ws.dormant).map((ws) => ({
      dormant: ws.dormant || null,
      num: ws.num, custom: ws.custom, auto: ws.auto, ratios: ws.ratios, notes: ws.notes, allowAgents: ws.allowAgents,
      project: ws.project, pinned: ws.pinned,
      panes: ws.panes.map((p) => {
        let scroll = '';
        try { scroll = p.ser.serialize({ scrollback: SAVE_SCROLLBACK }).slice(-200000); } catch { /* disposed */ }
        const sid = p.chat ? p.chat.sessionId : p.sessionId;
        return { agent: p.agent, cwd: p.cwd, sessionId: sid, armed: p.armed, scroll: p.chat ? '' : scroll, n: p.n, label: p.label, spawnedBy: p.spawnedBy, lastPrompt: p.lastPrompt, chatName: p.chatName, view: p.view };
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
    const ws = makeWs(w.custom, host.home, { ...w, project: w.project || (w.panes[0] && w.panes[0].cwd) || host.home }); // 0.5 saves had no project: use the first pane's folder
    workspaces.push(ws); // saved newest-first already
    const ratios = w.ratios; // addPane re-tiles as panes arrive; put the saved sizes back once all are in
    if (w.dormant) { ws.dormant = w.dormant; continue; } // imported chat, still not opened
    for (const p of w.panes) {
      // Claude: reopen the exact chat by id, or its latest one in that folder; Codex: its last session
      // (a chat pane resumes its session id; Codex chat ids are kept in sessionId too)
      const resume = p.view === 'chat' ? (p.sessionId || '') : p.agent === 'claude' ? (p.sessionId || p.armed) : p.agent === 'codex' ? p.armed : false;
      const np = await addPane(ws, { agent: p.agent, cwd: p.cwd, resume, restore: p.scroll, sessionId: p.sessionId, armed: p.armed, n: p.n, name: p.label, spawnedBy: p.spawnedBy, view: p.view });
      np.lastPrompt = p.lastPrompt || '';
      np.chatName = p.chatName || '';
      // older saves had no chat names: a resumed Claude chat takes its real title from its session file
      if (!np.chatName && np.sessionId) window.pty.historyTitle(np.sessionId).then((t) => { if (t) learnName(np, t, false); });
    }
    if (ratios && ratios.key === shapeOf(ws.panes.length).join('-')) { ws.ratios = ratios; layoutWs(ws); }
  }
  restoring = false;
  const last = workspaces[st.active];
  selectWs(last && !last.dormant ? last : firstLive());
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
  hist = await window.pty.historyList();
  const n = importChats(hist); // new chats since last launch (all of them on first launch)
  if (n) toast(n + ' Claude / Codex chats imported to the sidebar');
  if (window.pty.updateCheck) { setTimeout(checkUpdate, 5000); setInterval(checkUpdate, 6 * 3600e3); }
})();

// ======================= updates =======================
// A banner above the footer: new version -> Download -> Restart to install (silent installer, ArkMax reopens).
let upd = null; // {version, url, page, notes, state: 'new'|'downloading'|'ready'|'failed', path, err}
async function checkUpdate() {
  if (upd && upd.state !== 'new') return; // already downloading or ready
  let r;
  try { r = await window.pty.updateCheck(); } catch { return; } // offline: try again next time
  if (!r.available || store.get('updSkip', '') === r.version) return;
  upd = { ...r, state: 'new' };
  renderUpdate();
}
async function downloadUpdate() {
  upd.state = 'downloading'; renderUpdate();
  try { upd.path = await window.pty.updateDownload(upd.url); upd.state = 'ready'; }
  catch (e) { upd.state = 'failed'; upd.err = String(e); }
  renderUpdate();
}
async function installUpdate() {
  try { await window.pty.updateInstall(upd.path); }
  catch (e) { upd.state = 'failed'; upd.err = String(e); renderUpdate(); return; }
  window.pty.quit(); // saves the workspaces, then exits; the installer starts a few seconds later
}
function renderUpdate() {
  const box = $('#upd');
  box.hidden = !upd;
  if (!upd) return;
  const btn = (label, fn, solid) => { const b = document.createElement('button'); b.className = 'btn' + (solid ? ' solid' : ''); b.textContent = label; b.onclick = fn; return b; };
  const head = document.createElement('div'); head.className = 'uh';
  const sub = document.createElement('div'); sub.className = 'us';
  const row = document.createElement('div'); row.className = 'ub';
  const notes = btn("What's new", () => window.pty.openUrl(upd.page));
  if (upd.state === 'new') {
    head.textContent = 'Update available · v' + upd.version;
    sub.textContent = 'You have v' + upd.current + '. Your workspaces and settings are kept.';
    row.append(btn('Download', downloadUpdate, true), notes, btn('Skip', () => { store.set('updSkip', upd.version); upd = null; renderUpdate(); }));
  } else if (upd.state === 'downloading') {
    head.textContent = 'Downloading v' + upd.version + '…';
    sub.textContent = 'Keep working. This takes a few seconds.';
    row.append(notes);
  } else if (upd.state === 'ready') {
    head.textContent = 'v' + upd.version + ' is ready';
    sub.textContent = 'Restart to install. Running agents stop; your workspaces reopen.';
    row.append(btn('Restart to install', installUpdate, true), btn('Later', () => { box.hidden = true; }));
  } else {
    head.textContent = 'Update failed';
    sub.textContent = (upd.err || '').slice(0, 140);
    row.append(btn('Retry', downloadUpdate, true), btn('Download page', () => window.pty.openUrl(upd.page)));
  }
  box.replaceChildren(head, sub, row);
}
