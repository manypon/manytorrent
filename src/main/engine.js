import { EventEmitter } from 'node:events'
import fsp from 'node:fs/promises'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import parseTorrent from 'parse-torrent'
import { readJson, writeJsonAtomic, isInside } from './fsutil.js'

/** Настройки, при изменении которых нужно пересоздать клиент WebTorrent */
const NET_KEYS = new Set([
  'port', 'randPort', 'upnp', 'utp', 'dht', 'lsd', 'pex', 'enc', 'connPer', 'blOn', 'blPath', 'blUrl'
])
const SECURE = { off: 0, prefer: 1, require: 2 }
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
const safeName = name => String(name || 'torrent').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120)

/**
 * Движок торрентов: очередь, пауза, лимиты, сохранение списка.
 *
 * Состояния торрента (state):
 *   metadata    получаем метаданные по magnet-ссылке
 *   downloading загружается
 *   seeding     раздаётся
 *   queued      ждёт очереди
 *   paused      остановлен пользователем
 *   done        завершён и раздача остановлена
 *   error       ошибка
 */
export class Engine extends EventEmitter {
  constructor ({ stateFile, getSettings, tickMs = 1000, clientOpts = {} }) {
    super()
    this.stateFile = stateFile
    this.getSettings = getSettings
    this.tickMs = tickMs
    this.extraClientOpts = clientOpts
    this.recs = new Map()
    this.client = null
    this._rebuilding = null
    this._portOverride = null
    this._clientFailures = 0
    this._lastTick = Date.now()
    this._lastSave = 0
    this._saveTimer = null
    this._timers = []
    this.destroyed = false
  }

  /* ---------- запуск и остановка ---------- */

  async init () {
    this._load()
    await this._createClient()
    this._schedule()
    this._lastTick = Date.now()
    this._timers.push(setInterval(() => this._onTick(), this.tickMs))
  }

  async destroy () {
    if (this.destroyed) return
    this.destroyed = true
    this._timers.forEach(clearInterval)
    this._timers = []
    clearTimeout(this._saveTimer)
    for (const rec of this.recs.values()) { this._accumulate(rec); rec.t = null }
    this._saveNow()
    const client = this.client
    this.client = null
    if (client && !client.destroyed) await new Promise(resolve => client.destroy(() => resolve()))
  }

  /* ---------- клиент WebTorrent ---------- */

  _clientOpts () {
    const s = this.getSettings()
    const dl = num(s.limDl, 0)
    const ul = num(s.limUl, 0)
    const opts = {
      torrentPort: this._portOverride ?? (s.randPort ? 0 : num(s.port, 6881)),
      dht: s.dht === false ? false : {},
      lsd: s.lsd !== false,
      utPex: s.pex !== false,
      natUpnp: s.upnp !== false,
      natPmp: s.upnp !== false,
      utp: s.utp !== false,
      maxConns: Math.max(5, num(s.connPer, 55)),
      secure: SECURE[s.enc] ?? 1,
      downloadLimit: s.limDlOn && dl > 0 ? Math.round(dl * 1024) : -1,
      uploadLimit: s.limUlOn && ul > 0 ? Math.round(ul * 1024) : -1
    }
    if (s.blOn) {
      const src = String(s.blPath || '').trim() || String(s.blUrl || '').trim()
      if (src) opts.blocklist = src
    }
    return { ...opts, ...this.extraClientOpts }
  }

  async _createClient () {
    const client = new WebTorrent(this._clientOpts())
    this.client = client
    client.on('error', err => this._onClientError(err, client))
  }

  _onClientError (err, client) {
    if (client !== this.client || this.destroyed) return
    const message = err?.message || String(err)
    if (client.destroyed) {
      // клиент остановился из-за фатальной ошибки (чаще всего порт занят)
      for (const rec of this.recs.values()) { this._accumulate(rec); rec.t = null }
      if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') {
        this._portOverride = 0
        this.emit('warning', 'Порт занят другой программой, использован случайный порт')
      } else {
        this.emit('warning', `Сетевая ошибка: ${message}`)
      }
      if (++this._clientFailures <= 5) setTimeout(() => this._rebuild(), 2000)
    } else {
      this.emit('warning', `Сетевая ошибка: ${message}`)
    }
  }

  async _rebuild () {
    if (this.destroyed) return
    if (this._rebuilding) { this._rebuildAgain = true; return this._rebuilding }
    this._rebuilding = (async () => {
      const old = this.client
      for (const rec of this.recs.values()) { this._accumulate(rec); rec.t = null }
      this.client = null
      if (old && !old.destroyed) await new Promise(resolve => old.destroy(() => resolve()))
      if (!this.destroyed) await this._createClient()
    })()
    try {
      await this._rebuilding
    } finally {
      this._rebuilding = null
    }
    if (this._rebuildAgain) { this._rebuildAgain = false; return this._rebuild() }
    this._schedule()
  }

  /** Вызывается при изменении настроек. changed: массив изменённых ключей */
  applySettings (changed) {
    if (!this.client || this.destroyed) return
    const keys = new Set(changed)
    if (keys.has('port') || keys.has('randPort')) this._portOverride = null
    if ([...keys].some(k => NET_KEYS.has(k))) return this._rebuild()
    const s = this.getSettings()
    if (keys.has('limDlOn') || keys.has('limDl')) {
      const v = num(s.limDl, 0)
      this.client.throttleDownload(s.limDlOn && v > 0 ? Math.round(v * 1024) : -1)
    }
    if (keys.has('limUlOn') || keys.has('limUl')) {
      const v = num(s.limUl, 0)
      this.client.throttleUpload(s.limUlOn && v > 0 ? Math.round(v * 1024) : -1)
    }
    this._schedule()
  }

  /* ---------- добавление ---------- */

  async addMagnet (uri, opts = {}) {
    let parsed
    try {
      parsed = await parseTorrent(String(uri).trim())
    } catch {
      return { ok: false, error: 'Некорректная magnet-ссылка' }
    }
    return this._addParsed(parsed, { magnet: String(uri).trim(), ...opts })
  }

  async addTorrentFile (data, opts = {}) {
    const file = Buffer.from(data)
    let parsed
    try {
      parsed = await parseTorrent(file)
    } catch {
      return { ok: false, error: 'Некорректный .torrent файл' }
    }
    if (!parsed?.infoHash || !parsed.info) return { ok: false, error: 'Некорректный .torrent файл' }
    return this._addParsed(parsed, { file, ...opts })
  }

  async _addParsed (parsed, { magnet = null, file = null, paused } = {}) {
    const id = parsed.infoHash
    if (!id) return { ok: false, error: 'Не удалось определить хеш торрента' }
    if (this.recs.has(id)) return { ok: true, duplicate: true, id, name: this.recs.get(id).name }
    const s = this.getSettings()
    const rec = {
      id,
      name: parsed.name || id,
      magnet: file ? null : magnet,
      torrentFile: file,
      path: s.path,
      userPaused: paused ?? (s.autoStart === false),
      stopped: false,
      error: null,
      addedAt: Date.now(),
      doneAt: null,
      seedMs: 0,
      progress: 0,
      size: parsed.length || 0,
      uploadedBase: 0,
      downloadedBase: 0,
      t: null,
      op: Promise.resolve()
    }
    this.recs.set(id, rec)
    if (file) this._copyTorrentFile(rec)
    this._saveSoon()
    this.emit('added', this._pub(rec))
    this._schedule()
    this.emit('update', this.list())
    return { ok: true, id, name: rec.name }
  }

  async _copyTorrentFile (rec) {
    const s = this.getSettings()
    if (!s.copyOn || !String(s.copyPath || '').trim() || !rec.torrentFile) return
    try {
      await fsp.mkdir(s.copyPath, { recursive: true })
      await fsp.writeFile(path.join(s.copyPath, safeName(rec.name) + '.torrent'), rec.torrentFile)
    } catch (err) {
      this.emit('warning', `Не удалось скопировать .torrent: ${err.message}`)
    }
  }

  /* ---------- управление ---------- */

  pause (id) {
    const rec = this.recs.get(id)
    if (!rec) return false
    rec.userPaused = true
    this._afterChange()
    return true
  }

  resume (id) {
    const rec = this.recs.get(id)
    if (!rec) return false
    rec.userPaused = false
    rec.error = null
    if (rec.stopped) { rec.stopped = false; rec.seedMs = 0; rec.ignoreRatio = true }
    this._afterChange()
    return true
  }

  pauseAll () { for (const rec of this.recs.values()) rec.userPaused = true; this._afterChange() }

  resumeAll () {
    for (const rec of this.recs.values()) {
      rec.userPaused = false
      rec.error = null
      if (rec.stopped) { rec.stopped = false; rec.seedMs = 0; rec.ignoreRatio = true }
    }
    this._afterChange()
  }

  /** Остановить раздачу завершённого торрента (кнопка «стоп») */
  stopSeeding (id) {
    const rec = this.recs.get(id)
    if (!rec || !rec.doneAt) return false
    rec.stopped = true
    this._afterChange()
    return true
  }

  async remove (id, { deleteFiles = false } = {}) {
    const rec = this.recs.get(id)
    if (!rec) return false
    this.recs.delete(id)
    await this._stop(rec)
    if (deleteFiles) await this._deleteFiles(rec)
    this._saveSoon()
    this.emit('update', this.list())
    this._schedule()
    return true
  }

  /** Убрать завершённые торренты из списка (файлы остаются на диске) */
  async clearCompleted () {
    const ids = [...this.recs.values()].filter(r => r.doneAt).map(r => r.id)
    for (const id of ids) await this.remove(id)
    return ids.length
  }

  /** Куда сохранён торрент: файл или корневая папка (для «показать в папке») */
  async locate (id) {
    const rec = this.recs.get(id)
    if (!rec) return null
    const info = await this._infoOf(rec)
    if (info?.files.length > 1) return path.join(rec.path, info.name)
    if (info?.files.length === 1) return path.join(rec.path, info.files[0])
    return rec.path
  }

  /** Список файлов торрента (относительные пути). Кэшируется в записи. */
  async _infoOf (rec) {
    if (rec._info) return rec._info
    if (!rec.torrentFile) return null
    try {
      const parsed = await parseTorrent(rec.torrentFile)
      rec._info = { name: parsed.name, files: (parsed.files || []).map(f => f.path) }
    } catch {
      return null
    }
    return rec._info
  }

  /** Подсказать торренту адрес пира (host:port). Запоминается и применяется после (пере)запуска. */
  addPeer (id, address) {
    const rec = this.recs.get(id)
    if (!rec) return false
    ;(rec.extraPeers ||= []).push(address)
    this._flushPeers(rec)
    return true
  }

  _flushPeers (rec) {
    const t = rec.t
    if (!t || !rec.extraPeers?.length) return
    const go = () => {
      if (rec.t !== t) return
      for (const address of rec.extraPeers) {
        try { t.addPeer(address) } catch {}
      }
    }
    if (t.infoHash) go()
    else t.once('infoHash', go)
  }

  _afterChange () {
    this._saveSoon()
    this._schedule()
    this.emit('update', this.list())
  }

  /* ---------- очередь ---------- */

  _schedule () {
    if (!this.client || this.client.destroyed || this._rebuilding || this.destroyed) return
    const s = this.getSettings()
    const queueOn = s.queueOn !== false
    const maxDl = queueOn ? Math.max(1, num(s.maxDl, 5)) : Infinity
    const maxSeed = queueOn ? Math.max(1, num(s.maxSeed, 5)) : Infinity
    const list = [...this.recs.values()].sort((a, b) => a.addedAt - b.addedAt)
    let dl = 0
    let seed = 0
    for (const rec of list) {
      const wants = !rec.userPaused && !rec.stopped && !rec.error
      if (!wants) { if (rec.t) this._stop(rec); continue }
      if (rec.doneAt) {
        if (seed < maxSeed) { seed++; if (!rec.t) this._start(rec) } else if (rec.t) this._stop(rec)
      } else if (dl < maxDl) { dl++; if (!rec.t) this._start(rec) } else if (rec.t) this._stop(rec)
    }
  }

  _start (rec) {
    rec.op = rec.op.then(() => this._doStart(rec)).catch(() => {})
  }

  _stop (rec, opts) {
    rec.op = rec.op.then(() => this._doStop(rec, opts)).catch(() => {})
    return rec.op
  }

  _doStart (rec) {
    if (rec.t || !this.client || this.client.destroyed || this._rebuilding) return
    if (!this.recs.has(rec.id) || rec.userPaused || rec.stopped) return
    const s = this.getSettings()
    const opts = {
      path: rec.path,
      strategy: s.strategy === 'sequential' ? 'sequential' : 'rarest',
      uploads: Math.max(1, num(s.slots, 10))
    }
    if (s.trkOn) {
      const list = String(s.trackers || '').split(/\s+/).filter(u => /^(udp|https?|wss?):\/\//i.test(u))
      if (list.length) opts.announce = list
    }
    let t
    try {
      t = this.client.add(rec.torrentFile || rec.magnet || rec.id, opts)
    } catch (err) {
      this._fail(rec, err)
      return
    }
    rec.t = t
    t.on('error', err => { if (rec.t === t) { rec.t = null; this._fail(rec, err) } })
    t.on('metadata', () => {
      if (rec.t !== t) return
      rec.name = t.name || rec.name
      rec.size = t.length || rec.size
      if (!rec.torrentFile && t.torrentFile) {
        rec.torrentFile = Buffer.from(t.torrentFile)
        rec._info = null
        this._copyTorrentFile(rec)
      }
      this._saveSoon()
    })
    this._flushPeers(rec)
    t.on('done', () => {
      if (rec.t !== t) return
      const first = !rec.doneAt
      rec.doneAt ||= Date.now()
      rec.progress = 1
      this._saveSoon()
      if (first) this.emit('done', this._pub(rec))
      this._schedule()
    })
  }

  async _doStop (rec, { destroyStore = false } = {}) {
    const t = rec.t
    if (!t) return
    this._accumulate(rec)
    rec.t = null
    const client = this.client
    if (!client || client.destroyed) return
    await new Promise(resolve => {
      try {
        client.remove(t, { destroyStore }, () => resolve()).catch(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  /** Запомнить прогресс и счётчики перед остановкой торрента */
  _accumulate (rec) {
    const t = rec.t
    if (!t) return
    if (t.ready) rec.progress = rec.doneAt ? 1 : Math.max(0, Math.min(1, t.progress))
    rec.uploadedBase += t.uploaded || 0
    rec.downloadedBase += t.downloaded || 0
  }

  _fail (rec, err) {
    rec.error = err?.message || String(err)
    this.emit('torrent-error', this._pub(rec), rec.error)
    this._saveSoon()
    this.emit('update', this.list())
  }

  async _deleteFiles (rec) {
    const info = await this._infoOf(rec)
    if (!info) return
    const base = path.resolve(rec.path)
    const dirs = new Set()
    for (const f of info.files) {
      const p = path.resolve(base, f)
      if (!isInside(base, p)) continue
      await fsp.rm(p, { force: true }).catch(() => {})
      let d = path.dirname(p)
      while (isInside(base, d)) { dirs.add(d); d = path.dirname(d) }
    }
    for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
      await fsp.rmdir(d).catch(() => {})
    }
  }

  /* ---------- такт: скорость, лимиты раздачи, события ---------- */

  _onTick () {
    if (this.destroyed) return
    const now = Date.now()
    const elapsed = now - this._lastTick
    this._lastTick = now
    const s = this.getSettings()
    let changed = false
    for (const rec of this.recs.values()) {
      const t = rec.t
      if (!t) continue
      if (t.ready && !rec.doneAt) rec.progress = Math.max(0, Math.min(1, t.progress))
      if (!rec.doneAt || !t.done) continue
      rec.seedMs += elapsed
      if (s.keepSeed === false) { rec.stopped = true; changed = true; continue }
      const size = rec.size || t.length || 1
      const ratio = (rec.uploadedBase + (t.uploaded || 0)) / size
      const byRatio = s.ratioOn && !rec.ignoreRatio && ratio >= num(s.ratio, 2)
      const byTime = s.seedTimeOn && rec.seedMs >= num(s.seedTime, 120) * 60000
      if (byRatio || byTime) {
        changed = true
        this.emit('limit', this._pub(rec))
        if (s.limitAction === 'remove') this.remove(rec.id)
        else rec.stopped = true
      }
    }
    if (changed) { this._saveSoon(); this._schedule() }
    if (now - this._lastSave > 15000) this._saveNow()
    this.emit('update', this.list())
  }

  /* ---------- данные для интерфейса ---------- */

  _state (rec) {
    if (rec.error) return 'error'
    if (rec.userPaused) return 'paused'
    if (rec.doneAt) return rec.stopped ? 'done' : rec.t ? 'seeding' : 'queued'
    if (!rec.t) return 'queued'
    return rec.t.ready ? 'downloading' : 'metadata'
  }

  _pub (rec) {
    const t = rec.t
    const state = this._state(rec)
    const live = t && t.ready
    const size = (live && t.length) || rec.size || 0
    const progress = rec.doneAt ? 1 : live ? t.progress : rec.progress
    const down = state === 'downloading' ? t.downloadSpeed : 0
    const up = t && (state === 'downloading' || state === 'seeding') ? t.uploadSpeed : 0
    let eta = null
    if (state === 'downloading' && down > 0 && Number.isFinite(t.timeRemaining)) eta = Math.round(t.timeRemaining / 1000)
    const uploaded = rec.uploadedBase + (t ? t.uploaded || 0 : 0)
    return {
      id: rec.id,
      name: rec.name,
      size,
      progress: Math.max(0, Math.min(1, progress)) * 100,
      state,
      down,
      up,
      peers: t ? t.numPeers : 0,
      eta,
      ratio: size ? uploaded / size : 0,
      uploaded,
      path: rec.path,
      addedAt: rec.addedAt,
      error: rec.error
    }
  }

  list () {
    return [...this.recs.values()].sort((a, b) => b.addedAt - a.addedAt).map(r => this._pub(r))
  }

  totals () {
    return { down: this.client?.downloadSpeed || 0, up: this.client?.uploadSpeed || 0 }
  }

  hasActiveDownloads () {
    return [...this.recs.values()].some(r => !r.doneAt && !r.userPaused && !r.error)
  }

  /* ---------- сохранение списка ---------- */

  _load () {
    const data = readJson(this.stateFile, null)
    if (!data || !Array.isArray(data.torrents)) return
    for (const r of data.torrents) {
      if (!r || typeof r.id !== 'string') continue
      this.recs.set(r.id, {
        id: r.id,
        name: r.name || r.id,
        magnet: r.magnet || null,
        torrentFile: r.torrentFile ? Buffer.from(r.torrentFile, 'base64') : null,
        path: r.path,
        userPaused: !!r.userPaused,
        stopped: !!r.stopped,
        error: null,
        addedAt: r.addedAt || Date.now(),
        doneAt: r.doneAt || null,
        seedMs: r.seedMs || 0,
        progress: r.progress || 0,
        size: r.size || 0,
        uploadedBase: r.uploadedBase || 0,
        downloadedBase: r.downloadedBase || 0,
        t: null,
        op: Promise.resolve()
      })
    }
  }

  _saveSoon () {
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this._saveNow() }, 800)
  }

  _saveNow () {
    this._lastSave = Date.now()
    const torrents = [...this.recs.values()].map(r => ({
      id: r.id,
      name: r.name,
      magnet: r.magnet,
      torrentFile: r.torrentFile ? r.torrentFile.toString('base64') : null,
      path: r.path,
      userPaused: r.userPaused,
      stopped: r.stopped,
      addedAt: r.addedAt,
      doneAt: r.doneAt,
      seedMs: r.seedMs,
      progress: r.t?.ready && !r.doneAt ? r.t.progress : r.progress,
      size: r.size,
      uploadedBase: r.uploadedBase + (r.t?.uploaded || 0),
      downloadedBase: r.downloadedBase + (r.t?.downloaded || 0)
    }))
    writeJsonAtomic(this.stateFile, { version: 1, torrents })
  }
}
