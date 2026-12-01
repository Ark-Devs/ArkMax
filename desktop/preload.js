const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pty', {
  create: (opts) => ipcRenderer.invoke('pty:create', opts),
  write: (id, d) => ipcRenderer.send('pty:write', id, d),
  resize: (id, c, r) => ipcRenderer.send('pty:resize', id, c, r),
  kill: (id) => ipcRenderer.send('pty:kill', id),
  onData: (fn) => ipcRenderer.on('pty:data', (_e, id, d) => fn(id, d)),
  onExit: (fn) => ipcRenderer.on('pty:exit', (_e, id) => fn(id)),
  onAgent: (fn) => ipcRenderer.on('agent:event', (_e, id, ev, msg, session) => fn(id, ev, msg, session)),
  clipRead: () => ipcRenderer.invoke('clip:read'),
  clipWrite: (t) => ipcRenderer.send('clip:write', t),
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (json) => ipcRenderer.send('state:save', json),
  saveStateSync: (json) => ipcRenderer.sendSync('state:saveSync', json),
  hostInfo: () => ipcRenderer.invoke('host:info'),
  detectAgents: (bins) => ipcRenderer.invoke('agents:detect', bins),
  gitBranch: (cwd) => ipcRenderer.invoke('git:branch', cwd),
  pickFolder: (start) => ipcRenderer.invoke('dialog:folder', start),
  inventory: () => ipcRenderer.invoke('inventory'),
  flash: () => ipcRenderer.send('win:flash'),
});
