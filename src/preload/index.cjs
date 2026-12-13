// Мост между интерфейсом и main-процессом. Наружу отдаются только явно перечисленные методы.
const { contextBridge, ipcRenderer } = require('electron')

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args)

/** Подписка на событие из main. Возвращает функцию отписки. */
function on (channel, callback) {
  const handler = (_event, ...args) => callback(...args)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('electronAPI', {
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggleMaximize'),
  close: () => ipcRenderer.send('win:close'),

  torrents: {
    list: () => invoke('torrents:list'),
    addMagnet: uri => invoke('torrents:addMagnet', uri),
    addFile: (name, data) => invoke('torrents:addFile', name, data),
    pick: () => invoke('torrents:pick'),
    confirm: (id, opts) => invoke('torrents:confirm', id, opts),
    cancel: id => invoke('torrents:cancel', id),
    details: id => invoke('torrents:details', id),
    pause: id => invoke('torrents:pause', id),
    resume: id => invoke('torrents:resume', id),
    stopSeeding: id => invoke('torrents:stopSeeding', id),
    pauseAll: () => invoke('torrents:pauseAll'),
    resumeAll: () => invoke('torrents:resumeAll'),
    remove: (id, deleteFiles) => invoke('torrents:remove', id, !!deleteFiles),
    clearCompleted: () => invoke('torrents:clearCompleted'),
    reveal: id => invoke('torrents:reveal', id)
  },

  settings: {
    getAll: () => invoke('settings:getAll'),
    set: (key, value) => invoke('settings:set', key, value),
    setMany: obj => invoke('settings:setMany', obj),
    reset: () => invoke('settings:reset')
  },

  dialog: {
    folder: () => invoke('dialog:folder'),
    file: () => invoke('dialog:file'),
    diskFree: p => invoke('dialog:diskFree', p)
  },

  app: {
    info: () => invoke('app:info'),
    openData: () => invoke('app:openData'),
    assocMagnet: () => invoke('app:assocMagnet'),
    ready: () => invoke('app:ready'),
    checkUpdate: () => invoke('updates:check'),
    downloadUpdate: () => invoke('updates:download'),
    assocTorrent: () => invoke('app:assocTorrent'),
    openLog: () => invoke('app:openLog'),
    cancelPending: () => invoke('app:cancelPending'),
    installUpdate: () => invoke('updates:install'),
    updateStatus: () => invoke('updates:status')
  },

  on: {
    update: cb => on('torrents:update', cb),
    toast: cb => on('app:toast', cb),
    beep: cb => on('app:beep', cb),
    maximized: cb => on('win:maximized', cb),
    updateStatus: cb => on('update:status', cb),
    pending: cb => on('app:pending', cb),
    addOpen: cb => on('add:open', cb),
    addMeta: cb => on('add:meta', cb)
  }
})
