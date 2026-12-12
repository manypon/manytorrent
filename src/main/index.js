import {
  app, BrowserWindow, ipcMain, dialog, shell, Notification, Tray, Menu, nativeImage, powerSaveBlocker, screen
} from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Engine } from './engine.js'
import { SettingsStore, DEFAULTS } from './settings.js'
import { readJson, writeJsonAtomic } from './fsutil.js'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const RENDERER_DIR = path.join(ROOT, 'src', 'renderer')
const RENDERER_URL = pathToFileURL(RENDERER_DIR).href
const ICON_PATH = path.join(ROOT, 'assets', 'icon.png')
const MAX_TORRENT_BYTES = 20 * 1024 * 1024

// Для тестов можно подменить папку данных: MANYTORRENT_DATA=/tmp/xxx
if (process.env.MANYTORRENT_DATA) app.setPath('userData', process.env.MANYTORRENT_DATA)

let win = null
let tray = null
let engine = null
let settings = null
let quitting = false
let engineClosed = false
let sleepBlocker = null
let lastAggregate = ''

/* ---------- одно окно приложения ---------- */

if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

app.on('second-instance', (_event, argv) => {
  showWindow()
  handleArgs(argv)
})

// macOS: ссылки magnet: и файлы .torrent
app.on('open-url', (event, url) => { event.preventDefault(); engine?.addMagnet(url).then(r => reportAdd(r)) })
app.on('open-file', (event, file) => { event.preventDefault(); addFromPath(file) })

/* ---------- запуск ---------- */

app.whenReady().then(async () => {
  const userData = app.getPath('userData')
  settings = new SettingsStore(path.join(userData, 'settings.json'), {
    ...DEFAULTS,
    path: app.getPath('downloads')
  })
  if (!String(settings.data.path || '').trim()) settings.data.path = app.getPath('downloads')

  engine = new Engine({
    stateFile: path.join(userData, 'torrents.json'),
    getSettings: () => settings.data
  })
  wireEngine()
  await engine.init()

  createWindow()
  applyMainSettings(['trayIcon', 'onTop', 'autostart', 'noSleep'], { toEngine: false })
  registerIpc()
  handleArgs(process.argv)

  app.on('activate', () => showWindow())
})

// Корректное завершение: останавливаем торренты и сохраняем состояние
app.on('before-quit', event => {
  quitting = true
  if (engineClosed || !engine) return
  event.preventDefault()
  engineClosed = true
  Promise.resolve(engine.destroy()).catch(() => {}).finally(() => {
    settings?.flush()
    app.quit()
  })
})

app.on('window-all-closed', () => { /* закрытием управляет обработчик close */ })

/* ---------- окно ---------- */

function windowFile () { return path.join(app.getPath('userData'), 'window.json') }

function createWindow () {
  const saved = readJson(windowFile(), {})
  const area = screen.getPrimaryDisplay().workAreaSize
  win = new BrowserWindow({
    width: saved.width || Math.min(1440, area.width - 60),
    height: saved.height || Math.min(900, area.height - 60),
    x: saved.x,
    y: saved.y,
    minWidth: 1100,
    minHeight: 640,
    frame: false,
    show: false,
    backgroundColor: '#09090c',
    title: 'manytorrent',
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    alwaysOnTop: !!settings.data.onTop,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload', 'index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })
  win.removeMenu()
  if (saved.maximized) win.maximize()

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', event => event.preventDefault())

  win.once('ready-to-show', () => {
    const hidden = settings.data.startMin && tray
    if (!hidden) win.show()
  })

  win.on('maximize', () => send('win:maximized', true))
  win.on('unmaximize', () => send('win:maximized', false))

  win.on('close', event => {
    saveWindowState()
    if (quitting) return
    event.preventDefault()
    if (tray && settings.data.closeToTray !== false) win.hide()
    else requestQuit()
  })

  win.loadFile(path.join(RENDERER_DIR, 'index.html'))
}

function saveWindowState () {
  if (!win || win.isDestroyed()) return
  const maximized = win.isMaximized()
  const b = maximized ? (readJson(windowFile(), {})) : win.getBounds()
  writeJsonAtomic(windowFile(), { ...b, maximized })
}

function showWindow () {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function send (channel, ...args) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, ...args)
}

async function requestQuit () {
  if (quitting) return
  if (settings.data.confirmExit !== false && engine.hasActiveDownloads()) {
    showWindow()
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Выйти', 'Отмена'],
      defaultId: 1,
      cancelId: 1,
      title: 'manytorrent',
      message: 'Есть активные загрузки',
      detail: 'Загрузки остановятся и продолжатся при следующем запуске.'
    })
    if (response !== 0) return
  }
  quitting = true
  app.quit()
}

/* ---------- трей ---------- */

function setTray (enabled) {
  if (enabled && !tray) {
    try {
      const image = nativeImage.createFromPath(ICON_PATH).resize({ width: 18, height: 18 })
      tray = new Tray(image)
      tray.setToolTip('manytorrent')
      tray.on('click', () => (win?.isVisible() && !win.isMinimized() ? win.hide() : showWindow()))
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Открыть manytorrent', click: showWindow },
        { type: 'separator' },
        { label: 'Возобновить все', click: () => engine.resumeAll() },
        { label: 'Приостановить все', click: () => engine.pauseAll() },
        { type: 'separator' },
        { label: 'Выход', click: requestQuit }
      ]))
    } catch (err) {
      console.error('[tray]', err.message)
      tray = null
    }
  } else if (!enabled && tray) {
    tray.destroy()
    tray = null
    if (win && !win.isVisible()) showWindow()
  }
}

/* ---------- настройки, которые применяет main ---------- */

function applyMainSettings (changed, { toEngine = true } = {}) {
  const keys = new Set(changed)
  const s = settings.data
  if (keys.has('path') && !String(s.path || '').trim()) s.path = app.getPath('downloads')
  if (keys.has('onTop')) win?.setAlwaysOnTop(!!s.onTop)
  if (keys.has('trayIcon')) setTray(s.trayIcon !== false)
  if (keys.has('autostart')) {
    try { app.setLoginItemSettings({ openAtLogin: !!s.autostart }) } catch {}
  }
  if (keys.has('n_taskbar') && s.n_taskbar === false) win?.setProgressBar(-1)
  if (keys.has('titleSpeed') && !s.titleSpeed) win?.setTitle('manytorrent')
  if (keys.has('noSleep')) updateSleepBlocker()
  if (toEngine) engine?.applySettings(changed)
}

function updateSleepBlocker () {
  const need = settings.data.noSleep !== false && engine.hasActiveDownloads()
  if (need && sleepBlocker === null) sleepBlocker = powerSaveBlocker.start('prevent-app-suspension')
  if (!need && sleepBlocker !== null) {
    powerSaveBlocker.stop(sleepBlocker)
    sleepBlocker = null
  }
}

/* ---------- события движка → интерфейс и уведомления ---------- */

const fmtSpeed = b => {
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' МБ/с'
  if (b >= 1024) return (b / 1024).toFixed(0) + ' КБ/с'
  return Math.round(b) + ' Б/с'
}

function wireEngine () {
  engine.on('update', list => {
    send('torrents:update', list)
    // дальше только лёгкая работа раз в секунду: индикаторы окна
    const s = settings.data
    const active = list.filter(t => t.state === 'downloading' || t.state === 'metadata')
    const { down, up } = engine.totals()
    const key = `${active.length}|${Math.round(down / 1024)}|${Math.round(up / 1024)}`
    if (key !== lastAggregate) {
      lastAggregate = key
      const text = `↓ ${fmtSpeed(down)}  ↑ ${fmtSpeed(up)}`
      tray?.setToolTip(`manytorrent\n${text}`)
      if (s.titleSpeed && win) win.setTitle(`manytorrent  ${text}`)
    }
    if (win && s.n_taskbar !== false) {
      const sized = active.filter(t => t.size > 0)
      win.setProgressBar(sized.length ? sized.reduce((a, t) => a + t.progress, 0) / sized.length / 100 : -1)
    }
    updateSleepBlocker()
  })
  engine.on('added', t => notify('added', 'Торрент добавлен', t.name))
  engine.on('done', t => notify('done', 'Загрузка завершена', t.name))
  engine.on('torrent-error', (t, message) => notify('error', `Ошибка: ${t.name}`, message))
  engine.on('limit', t => notify('limit', 'Достигнут лимит раздачи', t.name))
  engine.on('warning', message => send('app:toast', message))
}

function inQuietHours (s) {
  if (!s.dndOn) return false
  const toMin = v => { const [h, m] = String(v).split(':').map(Number); return (h || 0) * 60 + (m || 0) }
  const now = new Date()
  const cur = now.getHours() * 60 + now.getMinutes()
  const from = toMin(s.dndFrom)
  const to = toMin(s.dndTo)
  return from <= to ? cur >= from && cur < to : cur >= from || cur < to
}

function notify (kind, title, body) {
  const s = settings.data
  const flag = { added: 'n_added', done: 'n_done', error: 'n_err', limit: 'n_limit' }[kind]
  if (!s[flag] || inQuietHours(s)) return
  if (s.n_minOnly && win?.isVisible() && !win.isMinimized()) return
  if (s.n_sys !== false && Notification.isSupported()) {
    const n = new Notification({ title, body, silent: true })
    n.on('click', showWindow)
    n.show()
  }
  if (s.n_sound) send('app:beep')
}

/* ---------- добавление торрентов ---------- */

function reportAdd (result) {
  if (!result) return
  if (!result.ok) send('app:toast', result.error || 'Не удалось добавить торрент')
  else if (result.duplicate) send('app:toast', `Такой торрент уже есть: ${result.name}`)
}

async function addFromPath (file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_TORRENT_BYTES) return { ok: false, error: 'Файл слишком большой или не найден' }
    const result = await engine.addTorrentFile(fs.readFileSync(file))
    if (result.ok && !result.duplicate && settings.data.delTorrent) {
      try { fs.unlinkSync(file) } catch {}
    }
    reportAdd(result)
    return result
  } catch (err) {
    return { ok: false, error: `Не удалось прочитать файл: ${err.message}` }
  }
}

function handleArgs (argv) {
  for (const arg of argv.slice(1)) {
    if (/^magnet:/i.test(arg)) engine.addMagnet(arg).then(reportAdd)
    else if (/\.torrent$/i.test(arg) && fs.existsSync(arg)) addFromPath(arg)
  }
}

/* ---------- IPC ---------- */

function registerIpc () {
  // Принимаем вызовы только от нашей страницы
  const decode = s => { try { return decodeURIComponent(s) } catch { return s } }
  const trustedPrefix = decode(RENDERER_URL)
  const trusted = event => decode(String(event.senderFrame?.url || '')).startsWith(trustedPrefix)
  const handle = (channel, fn) => ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error('Недоверенный источник вызова')
    return fn(...args)
  })
  const on = (channel, fn) => ipcMain.on(channel, (event) => { if (trusted(event)) fn() })
  const isId = id => typeof id === 'string' && id.length > 0 && id.length <= 64

  on('win:minimize', () => win?.minimize())
  on('win:toggleMaximize', () => (win?.isMaximized() ? win.unmaximize() : win?.maximize()))
  on('win:close', () => win?.close())

  handle('torrents:list', () => engine.list())
  handle('torrents:addMagnet', async uri => {
    if (typeof uri !== 'string' || uri.length > 8192) return { ok: false, error: 'Некорректная ссылка' }
    return engine.addMagnet(uri)
  })
  handle('torrents:addFile', async (name, data) => {
    const bytes = data instanceof ArrayBuffer ? data.byteLength : data?.byteLength
    if (!bytes || bytes > MAX_TORRENT_BYTES) return { ok: false, error: 'Файл пустой или слишком большой' }
    return engine.addTorrentFile(Buffer.from(data))
  })
  handle('torrents:pick', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Выберите .torrent файлы',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Torrent', extensions: ['torrent'] }]
    })
    if (canceled) return []
    const results = []
    for (const file of filePaths) results.push(await addFromPath(file))
    return results
  })
  handle('torrents:pause', id => isId(id) && engine.pause(id))
  handle('torrents:resume', id => isId(id) && engine.resume(id))
  handle('torrents:stopSeeding', id => isId(id) && engine.stopSeeding(id))
  handle('torrents:pauseAll', () => engine.pauseAll())
  handle('torrents:resumeAll', () => engine.resumeAll())
  handle('torrents:remove', (id, deleteFiles) => isId(id) && engine.remove(id, { deleteFiles: deleteFiles === true }))
  handle('torrents:clearCompleted', () => engine.clearCompleted())
  handle('torrents:reveal', async id => {
    if (!isId(id)) return false
    const target = await engine.locate(id)
    if (!target) return false
    if (fs.existsSync(target)) shell.showItemInFolder(target)
    else shell.openPath(path.dirname(target))
    return true
  })

  handle('settings:getAll', () => ({ ...settings.data }))
  handle('settings:set', (key, value) => {
    if (typeof key !== 'string') return false
    const changed = settings.setMany({ [key]: value })
    if (changed.length) applyMainSettings(changed)
    return true
  })
  handle('settings:setMany', obj => {
    if (!obj || typeof obj !== 'object') return false
    const changed = settings.setMany(obj)
    if (changed.length) applyMainSettings(changed)
    return true
  })
  handle('settings:reset', () => {
    const keys = settings.reset()
    settings.data.path = app.getPath('downloads')
    settings.flush()
    applyMainSettings(keys)
    return { ...settings.data }
  })

  handle('dialog:folder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
    return canceled ? null : filePaths[0]
  })
  handle('dialog:file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openFile'] })
    return canceled ? null : filePaths[0]
  })

  handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, data: app.getPath('userData') }))
  handle('app:openData', () => shell.openPath(app.getPath('userData')))
  handle('app:assocMagnet', () => {
    try { return app.setAsDefaultProtocolClient('magnet') } catch { return false }
  })
}
