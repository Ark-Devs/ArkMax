// window.pty for the Tauri build: the same API the Electron preload gave the UI, backed by Rust commands.
// Also the window chrome Electron drew natively: drag regions, min / max / close, and saving on close.
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const win = window.__TAURI__.window.getCurrentWindow();
  const on = (name, fn) => { listen(name, (e) => fn(e.payload)); };
  let lastSave = Promise.resolve();
  const dropFns = [];

  // 0.x builds kept UI settings (groups, project names, pins, sort, imported chats) in Electron's localStorage.
  // Copy them over once. The UI's boot waits on hostInfo(), so it starts only after this, and a reload makes the
  // values it read at load time current.
  const migrated = (async () => {
    if (localStorage.getItem('__arkmax1')) return;
    let items = {};
    try { items = (await invoke('legacy_local_storage')) || {}; } catch { /* no old data */ }
    const keys = Object.keys(items).filter((k) => localStorage.getItem(k) === null);
    for (const k of keys) localStorage.setItem(k, items[k]);
    localStorage.setItem('__arkmax1', String(Date.now()));
    if (keys.length) { location.reload(); await new Promise(() => {}); } // never resolves: the page is reloading
  })();

  window.pty = {
    create: (opts) => invoke('pty_create', { opts }),
    write: (id, data) => { invoke('pty_write', { id, data }); },
    resize: (id, cols, rows) => { invoke('pty_resize', { id, cols, rows }); },
    kill: (id) => { invoke('pty_kill', { id }); },
    onData: (fn) => on('pty:data', ([id, d]) => fn(id, d)),
    onExit: (fn) => on('pty:exit', (id) => fn(id)),
    onAgent: (fn) => on('agent:event', ([id, ev, msg, session, prompt]) => fn(id, ev, msg, session, prompt)),
    onApi: (fn) => on('api:req', ([rid, paneId, cmd, args]) => fn(rid, paneId, cmd, args)),
    apiReply: (rid, result) => { invoke('api_reply', { rid, result: result ?? null }); },
    fullscreen: () => { invoke('win_fullscreen'); },
    historyList: () => invoke('history_list'),
    historyTitle: (id) => invoke('history_title', { id }),
    usageScan: () => invoke('usage_scan'),
    onUsageProgress: (fn) => on('usage:progress', ([done, total]) => fn(done, total)),
    clipRead: () => invoke('clip_read'),
    clipWrite: (text) => { invoke('clip_write', { text: String(text || '') }); },
    filePath: () => '', // dropped files arrive with their paths through onDrop
    onDrop: (fn) => dropFns.push(fn),
    loadState: () => invoke('state_load'),
    saveState: (json) => { lastSave = invoke('state_save', { json }); },
    saveStateSync: (json) => { lastSave = invoke('state_save', { json }); return true; },
    hostInfo: () => migrated.then(() => invoke('host_info')),
    detectAgents: (bins) => invoke('agents_detect', { bins }),
    gitBranch: (cwd) => invoke('git_branch', { cwd }),
    pickFolder: (start) => invoke('dialog_folder', { start: start || null }),
    inventory: () => invoke('inventory'),
    pluginSet: (key, on) => invoke('plugin_set', { key, on }),
    skillsShareStatus: (plugins) => invoke('skills_share_status', { plugins: !!plugins }),
    skillsShare: (target, on, plugins) => invoke('skills_share', { target, on, plugins: !!plugins }),
    skillsExport: () => invoke('skills_export'),
    // chat view
    chatOpen: (cwd) => invoke('chat_open', { cwd: cwd || null }),
    chatStartClaude: (id, cwd, resume, model, mode, effort) => invoke('chat_start_claude', { id, cwd, resume: resume || null, model: model || null, mode: mode || null, effort: effort || null }),
    chatWrite: (id, line) => invoke('chat_write', { id, line }),
    chatCodexTurn: (id, cwd, thread, prompt, images, sandbox, model, effort) => invoke('chat_codex_turn', { id, cwd, thread: thread || null, prompt, images: images || [], sandbox, model: model || null, effort: effort || null }),
    chatStop: (id) => invoke('chat_stop', { id }),
    chatClose: (id) => invoke('chat_close', { id }),
    chatHistory: (agent, id) => invoke('chat_history', { agent, id, limit: 300 }),
    onChatLine: (fn) => on('chat:line', ([id, line]) => fn(id, line)),
    onChatExit: (fn) => on('chat:exit', ([id, code]) => fn(id, code)),
    onChatErr: (fn) => on('chat:err', ([id, text]) => fn(id, text)),
    fsList: (dir) => invoke('fs_list', { dir }),
    fsRead: (path) => invoke('fs_read', { path }),
    pickFiles: (start) => invoke('pick_files', { start: start || null }),
    openUrl: (url) => invoke('open_url', { url }),
    updateCheck: () => invoke('update_check'),
    updateDownload: (url) => invoke('update_download', { url }),
    updateInstall: (path) => invoke('update_install', { path }),
    skillsImport: () => invoke('skills_import'),
    flash: () => { invoke('win_flash'); },
  };

  // Files dropped from Explorer: Tauri gives their paths and the drop point.
  listen('tauri://drag-drop', (e) => {
    const { paths, position } = e.payload || {};
    if (!paths || !paths.length) return;
    const r = window.devicePixelRatio || 1;
    for (const fn of dropFns) fn(paths, position.x / r, position.y / r);
  });

  // Closing: the UI saves its workspaces on 'beforeunload', then the app exits.
  const quit = async () => {
    window.dispatchEvent(new Event('beforeunload'));
    try { await lastSave; } catch { /* keep the previous save */ }
    invoke('app_exit');
  };
  window.pty.quit = quit;
  listen('app:closing', quit);


  // Window chrome: Electron drew min / max / close over the top bar; here the page does.
  const DRAG = '.drag, .sh, #settings nav .brand';
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !e.target.closest(DRAG) || e.target.closest('button, input, a, select, textarea, [contenteditable]')) return;
    if (e.detail === 2) win.toggleMaximize(); else win.startDragging();
  });
  const svg = (d) => `<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2">${d}</svg>`;
  const css = document.createElement('style');
  css.textContent = `
    #winctl { position: fixed; top: 0; right: 0; z-index: 40; display: flex; height: 44px; }
    #winctl button { width: 46px; height: 44px; display: grid; place-items: center; border: 0; background: transparent; color: var(--fg); cursor: default; }
    #winctl button:hover { background: var(--panel-2); }
    #winctl button.x:hover { background: #E81123; color: #fff; }
    #top { padding-right: 150px !important; }`;
  document.addEventListener('DOMContentLoaded', () => {
    document.head.append(css);
    const box = document.createElement('div');
    box.id = 'winctl';
    const btn = (cls, title, path, fn) => { const b = document.createElement('button'); b.className = cls; b.title = title; b.innerHTML = svg(path); b.onclick = fn; box.append(b); };
    btn('min', 'Minimize', '<path d="M1 6h10"/>', () => win.minimize());
    btn('max', 'Maximize', '<rect x="1.5" y="1.5" width="9" height="9"/>', () => win.toggleMaximize());
    btn('x', 'Close', '<path d="M1.5 1.5l9 9M10.5 1.5l-9 9"/>', () => win.close());
    document.body.append(box);
  });
})();
