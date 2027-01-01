import {
  app, BrowserWindow, ipcMain, dialog, shell, Notification, Tray, Menu, nativeImage, powerSaveBlocker, screen
  , net as electronNet
} from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Engine } from './engine.js'
import { SettingsStore, DEFAULTS } from './settings.js'
import { readJson, writeJsonAtomic } from './fsutil.js'
import { setupUpdater } from './updater.js'
import { Logger } from './logger.js'
import { WebControl } from './web.js'
import { execFile } from 'node:child_process'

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
let updater = null
let logger = null
let web = null
let wasOnline = true
let pendingAction = null
let lastDiskWarn = 0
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
app.on('open-url', (event, url) => { event.preventDefault(); intakeMagnet(url) })
app.on('open-file', (event, file) => { event.preventDefault(); addFromPath(file) })

/* ---------- запуск ---------- */

app.whenReady().then(async () => {
  const userData = app.getPath('userData')
  settings = new SettingsStore(path.join(userData, 'settings.json'), {
    ...DEFAULTS,
    path: app.getPath('downloads')
  })
  if (!String(settings.data.path || '').trim()) settings.data.path = app.getPath('downloads')

  logger = new Logger(path.join(userData, 'manytorrent.log'), () => settings.data)
  logger.info(`Запуск manytorrent ${app.getVersion()} (${process.platform})`)
  engine = new Engine({
    stateFile: path.join(userData, 'torrents.json'),
    getSettings: () => settings.data
  })
  wireEngine()
  await engine.init()

  createWindow()
  applyMainSettings(['trayIcon', 'onTop', 'autostart', 'noSleep'], { toEngine: false })
  registerIpc()
  updater = setupUpdater({
    app,
    getSettings: () => settings.data,
    send: (channel, status) => {
      send(channel, status)
      onUpdateStatus(status)
    }
  })
  updater.start()
  setInterval(checkDisk, 60000).unref()
  setInterval(checkOnline, 20000).unref()
  web = new WebControl({ engine, log: m => logger.info(m) })
  syncWeb()
  handleArgs(process.argv)

  app.on('activate', () => showWindow())
})

// Корректное завершение: останавливаем торренты и сохраняем состояние
app.on('before-quit', event => {
  quitting = true
  if (engineClosed || !engine) return
  logger?.info('Выход из программы')
  web?.stop().catch(() => {})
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
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  win.webContents.session.setPermissionCheckHandler(() => false)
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
  if (['webOn', 'webPort', 'webUser', 'webPass'].some(k => keys.has(k))) syncWeb()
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
  engine.on('added', t => { logger.info(`Добавлен торрент: ${t.name}`); notify('added', 'Торрент добавлен', t.name) })
  engine.on('done', t => { logger.info(`Загрузка завершена: ${t.name}`); notify('done', 'Загрузка завершена', t.name) })
  engine.on('torrent-error', (t, message) => { logger.error(`${t.name}: ${message}`); notify('error', `Ошибка: ${t.name}`, message) })
  engine.on('limit', t => { logger.info(`Достигнут лимит раздачи: ${t.name}`); notify('limit', 'Достигнут лимит раздачи', t.name) })
  engine.on('moved', t => logger.info(`Файлы перенесены: ${t.name} → ${t.path}`))
  engine.on('warning', message => { logger.warn(message); send('app:toast', message) })
  engine.on('all-done', startAfterAll)
  engine.on('pending-meta', meta => send('add:meta', meta))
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
  const flag = { added: 'n_added', done: 'n_done', error: 'n_err', limit: 'n_limit', disk: 'n_diskOn', upd: 'n_upd', net: 'n_net' }[kind]
  if (!s[flag] || inQuietHours(s)) return
  if (s.n_minOnly && win?.isVisible() && !win.isMinimized()) return
  if (s.n_sys !== false && Notification.isSupported()) {
    const n = new Notification({ title, body, silent: true })
    n.on('click', showWindow)
    n.show()
  }
  if (s.n_sound) send('app:beep')
}

/* ---------- действие после всех загрузок ---------- */

const AFTER_SECONDS = 30

function startAfterAll () {
  const action = settings.data.afterAll
  if (!action || action === 'none' || pendingAction) return
  logger.info(`Все загрузки завершены, действие через ${AFTER_SECONDS} с: ${action}`)
  const until = Date.now() + AFTER_SECONDS * 1000
  const timer = setTimeout(() => runAfterAll(action), AFTER_SECONDS * 1000)
  pendingAction = { action, until, timer }
  showWindow()
  send('app:pending', { action, until })
}

function cancelAfterAll () {
  if (!pendingAction) return false
  clearTimeout(pendingAction.timer)
  pendingAction = null
  logger.info('Действие после загрузок отменено пользователем')
  send('app:pending', null)
  return true
}

async function runAfterAll (action) {
  pendingAction = null
  send('app:pending', null)
  if (action === 'quit') { logger.info('Закрываю приложение'); quitting = true; app.quit(); return }
  const cmds = {
    win32: { sleep: ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']], shutdown: ['shutdown', ['/s', '/t', '5']] },
    darwin: { sleep: ['pmset', ['sleepnow']], shutdown: ['osascript', ['-e', 'tell app "System Events" to shut down']] },
    linux: { sleep: ['systemctl', ['suspend']], shutdown: ['systemctl', ['poweroff']] }
  }[process.platform]?.[action]
  if (!cmds) return
  logger.info(`Выполняю: ${action}`)
  if (action === 'shutdown') await engine.destroy().catch(() => {})
  execFile(cmds[0], cmds[1], err => { if (err) logger.error(`Не удалось выполнить ${action}: ${err.message}`) })
}

/* ---------- удалённое управление и состояние сети ---------- */

async function syncWeb () {
  if (!web) return
  const s = settings.data
  if (!s.webOn) { await web.stop(); return }
  if (!String(s.webPass || '')) {
    await web.stop()
    send('app:toast', 'Удалённое управление: задайте пароль')
    return
  }
  const port = Number(s.webPort) || 8080
  try {
    await web.start({ port, user: String(s.webUser || 'admin'), pass: String(s.webPass) })
  } catch (err) {
    logger.error(`Удалённое управление не запущено: ${err.message}`)
    send('app:toast', err.code === 'EADDRINUSE' ? `Удалённое управление: порт ${port} занят` : `Удалённое управление: ${err.message}`)
  }
}

function checkOnline () {
  const online = electronNet.isOnline()
  if (online === wasOnline) return
  wasOnline = online
  logger.warn(online ? 'Сеть снова доступна' : 'Нет подключения к сети')
  if (!online && engine.hasActiveDownloads()) notify('net', 'Нет подключения к сети', 'Загрузки продолжатся, когда сеть появится')
}

/* ---------- свободное место и обновления ---------- */

async function checkDisk () {
  const s = settings.data
  if (s.n_diskOn === false || !engine.hasActiveDownloads()) return
  const free = await freeSpace(s.path)
  const need = (Number(s.n_disk) || 10) * 1073741824
  if (free == null || free >= need || Date.now() - lastDiskWarn < 30 * 60000) return
  lastDiskWarn = Date.now()
  const text = `Свободно ${(free / 1073741824).toFixed(1)} ГБ в папке загрузок`
  logger.warn(text)
  notify('disk', 'Мало места на диске', text)
  send('app:toast', 'Мало места на диске. ' + text)
}

let lastUpdNote = ''
function onUpdateStatus (st) {
  logger.info(`Обновление: ${st.state}${st.version ? ' ' + st.version : ''}${st.message ? ' (' + st.message + ')' : ''}`)
  if ((st.state === 'available' || st.state === 'ready') && lastUpdNote !== st.state + st.version) {
    lastUpdNote = st.state + st.version
    notify('upd', 'Доступно обновление', `Версия ${st.version}`)
  }
}

/* ---------- добавление торрентов ---------- */

function reportAdd (result) {
  if (!result) return
  if (!result.ok) send('app:toast', result.error || 'Не удалось добавить торрент')
  else if (result.duplicate) send('app:toast', `Такой торрент уже есть: ${result.name}`)
}

// Предпросмотры, пришедшие до готовности страницы (запуск из командной строки)
let rendererReady = false
const openQueue = []
function openAddDialog (preview) {
  if (rendererReady) send('add:open', preview)
  else openQueue.push(preview)
}

/** Показать окно добавления или добавить сразу — как выбрано в настройках */
function finishIntake (result, { direct, sourcePath = null }) {
  if (!result.ok || result.duplicate) return result
  if (settings.data.addDialog === false) {
    return direct().then(r => {
      if (r.ok && !r.duplicate && sourcePath && settings.data.delTorrent) { try { fs.unlinkSync(sourcePath) } catch {} }
      return r
    })
  }
  return { ok: true, pending: result }
}

async function intakeMagnet (uri) {
  if (typeof uri !== 'string' || uri.length > 8192) return { ok: false, error: 'Некорректная ссылка' }
  const dialogOn = settings.data.addDialog !== false
  const prep = dialogOn ? await engine.prepareMagnet(uri) : await engine.prepareMagnet(uri, { wait: false })
  const result = await finishIntake(prep, { direct: () => engine.confirm(prep.id, {}) })
  return result
}

async function intakeFile (data, sourcePath = null) {
  const prep = await engine.prepareFile(data, { sourcePath })
  return finishIntake(prep, { direct: () => engine.confirm(prep.id, {}), sourcePath })
}

/** Для запусков извне: результат показываем окном или тостом */
function dispatch (result) {
  if (result?.pending) { showWindow(); openAddDialog(result.pending) } else reportAdd(result)
}

function readTorrentFile (file) {
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size > MAX_TORRENT_BYTES) throw new Error('Файл слишком большой или не найден')
  return fs.readFileSync(file)
}

async function addFromPath (file) {
  try {
    const result = await intakeFile(readTorrentFile(file), file)
    dispatch(result)
    return result
  } catch (err) {
    return { ok: false, error: `Не удалось прочитать файл: ${err.message}` }
  }
}

function handleArgs (argv) {
  for (const arg of argv.slice(1)) {
    if (/^magnet:/i.test(arg)) intakeMagnet(arg).then(dispatch)
    else if (/\.torrent$/i.test(arg) && fs.existsSync(arg)) addFromPath(arg)
  }
}

async function freeSpace (target) {
  let dir = path.resolve(String(target || ''))
  for (let i = 0; i < 64; i++) {
    try {
      const st = await fs.promises.statfs(dir)
      return Number(st.bavail) * Number(st.bsize)
    } catch {
      const up = path.dirname(dir)
      if (up === dir) return null
      dir = up
    }
  }
  return null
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
  handle('torrents:addMagnet', uri => intakeMagnet(uri))
  handle('torrents:addFile', async (name, data) => {
    const bytes = data instanceof ArrayBuffer ? data.byteLength : data?.byteLength
    if (!bytes || bytes > MAX_TORRENT_BYTES) return { ok: false, error: 'Файл пустой или слишком большой' }
    return intakeFile(Buffer.from(data))
  })
  handle('torrents:pick', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Выберите .torrent файлы',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Torrent', extensions: ['torrent'] }]
    })
    if (canceled) return []
    const results = []
    for (const file of filePaths) {
      try {
        results.push(await intakeFile(readTorrentFile(file), file))
      } catch (err) {
        results.push({ ok: false, error: `Не удалось прочитать файл: ${err.message}` })
      }
    }
    return results
  })
  handle('torrents:confirm', async (id, opts) => {
    if (!isId(id) || !opts || typeof opts !== 'object') return { ok: false, error: 'Некорректный запрос' }
    const clean = {}
    if (typeof opts.path === 'string' && opts.path.length <= 1024) clean.path = opts.path
    if (Array.isArray(opts.selected) && opts.selected.length <= 100000 && opts.selected.every(Number.isInteger)) clean.selected = opts.selected
    if (typeof opts.start === 'boolean') clean.start = opts.start
    if (opts.top === true) clean.top = true
    const result = await engine.confirm(id, clean)
    if (result.ok && !result.duplicate && result.sourcePath && settings.data.delTorrent) {
      try { fs.unlinkSync(result.sourcePath) } catch {}
    }
    if (result.ok && clean.path && !result.duplicate) {
      const recent = [clean.path, ...(settings.data.recentPaths || []).filter(p => p !== clean.path)].slice(0, 8)
      settings.setMany({ recentPaths: recent })
    }
    delete result.sourcePath
    if (result.ok && result.duplicate) reportAdd(result)
    return result
  })
  handle('torrents:cancel', id => isId(id) && engine.cancelPending(id))
  handle('torrents:details', id => (isId(id) ? engine.details(id) : null))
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
  handle('dialog:diskFree', p => (typeof p === 'string' && p.length <= 1024 ? freeSpace(p) : null))
  handle('updates:check', () => updater.check({ byUser: true }))
  handle('updates:install', () => updater.install())
  handle('updates:status', () => updater.getStatus())
  handle('app:ready', () => {
    rendererReady = true
    while (openQueue.length) send('add:open', openQueue.shift())
    return true
  })
  handle('dialog:file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openFile'] })
    return canceled ? null : filePaths[0]
  })

  handle('app:info', () => ({ version: app.getVersion(), platform: process.platform, data: app.getPath('userData') }))
  handle('app:openData', () => shell.openPath(app.getPath('userData')))
  handle('app:assocTorrent', async () => {
    if (process.platform === 'win32') { await shell.openExternal('ms-settings:defaultapps'); return 'settings' }
    return false
  })
  handle('app:openLog', () => shell.openPath(logger.ensure()))
  handle('app:cancelPending', () => cancelAfterAll())
  handle('app:pendingState', () => (pendingAction ? { action: pendingAction.action, until: pendingAction.until } : null))
  handle('updates:download', () => updater.download())
  handle('app:assocMagnet', () => {
    try { return app.setAsDefaultProtocolClient('magnet') } catch { return false }
  })
}
