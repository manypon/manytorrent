import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import WebTorrent from 'webtorrent'
import FSChunkStore from 'fs-chunk-store'
import { SocksProxyAgent } from 'socks-proxy-agent'
import { HttpProxyAgent } from 'http-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { configureNetwork, interfaceAddress } from './netpatch.js'
import parseTorrent from 'parse-torrent'
import { readJson, writeJsonAtomic, isInside } from './fsutil.js'

/** Настройки, при изменении которых нужно пересоздать клиент WebTorrent */
const NET_KEYS = new Set([
  'port', 'randPort', 'upnp', 'utp', 'dht', 'lsd', 'pex', 'enc', 'connPer', 'blOn', 'blPath', 'blUrl', 'anon',
  'proxy', 'pxHost', 'pxPort', 'pxAuth', 'pxUser', 'pxPass', 'iface'
])
const LIMIT_KEYS = new Set(['limDlOn', 'limDl', 'limUlOn', 'limUl', 'schedOn', 'schFrom', 'schTo', 'schDays', 'schDl', 'schUl'])
const SECURE = { off: 0, prefer: 1, require: 2 }
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
/** Бюджет исходящих соединений, а не жёсткий лимит входящих пиров.
 * Профиль рассчитан на обычный домашний Ethernet; это стартовые значения для замеров. */
export function peerBudget (s, active = 1) {
  const count = Math.max(1, Math.floor(num(active, 1)))
  const fast = s.netProfile === 'domru'
  const per = fast ? 150 : Math.max(5, Math.min(500, Math.floor(num(s.connPer, 55))))
  const total = fast ? 300 : Math.max(0, Math.min(5000, Math.floor(num(s.connAll, 0))))
  return total > 0 ? Math.max(1, Math.min(per, Math.floor(total / count))) : per
}

/** Входит ли момент now в окно планировщика скорости */
export function scheduleActive (s, now = new Date()) {
  if (!s.schedOn) return false
  const toMin = v => { const [h, m] = String(v || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0) }
  const from = toMin(s.schFrom)
  const to = toMin(s.schTo)
  const cur = now.getHours() * 60 + now.getMinutes()
  let inWin
  let day = now.getDay()
  if (from === to) inWin = true
  else if (from < to) inWin = cur >= from && cur < to
  else {
    inWin = cur >= from || cur < to
    if (cur < to) day = (day + 6) % 7 // ночная часть окна относится к предыдущему дню
  }
  if (!inWin) return false
  const weekend = day === 0 || day === 6
  if (s.schDays === 'work') return !weekend
  if (s.schDays === 'weekend') return weekend
  return true
}
/** Файловое хранилище, которое дописывает .part к именам файлов, пока торрент не скачан */
class PartChunkStore extends FSChunkStore {
  constructor (chunkLength, opts = {}) {
    super(chunkLength, {
      ...opts,
      files: (opts.files || []).map(f => ({ path: f.path + '.part', length: f.length, offset: f.offset }))
    })
  }
}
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
  constructor ({ stateFile, getSettings, tickMs = 1000, clientOpts = {}, proxyBypassLocal = true }) {
    super()
    this.stateFile = stateFile
    this.getSettings = getSettings
    this.tickMs = tickMs
    this.extraClientOpts = clientOpts
    this.proxyBypassLocal = proxyBypassLocal
    this.recs = new Map()
    this.pending = new Map()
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
    for (const pd of this.pending.values()) pd.t = null
    this._saveNow()
    const client = this.client
    this.client = null
    if (client && !client.destroyed) await new Promise(resolve => client.destroy(() => resolve()))
  }

  /* ---------- клиент WebTorrent ---------- */

  _clientOpts () {
    const s = this.getSettings()
    const lim = this._limits()
    const opts = {
      torrentPort: this._portOverride ?? (s.randPort ? 0 : num(s.port, 6881)),
      dht: s.dht === false ? false : {},
      lsd: s.lsd !== false,
      utPex: s.pex !== false,
      natUpnp: s.upnp !== false,
      natPmp: s.upnp !== false,
      utp: s.utp === true,
      maxConns: peerBudget(s, this._activeTorrentCount()),
      secure: SECURE[s.enc] ?? 1,
      downloadLimit: lim.dl,
      uploadLimit: lim.ul
    }
    const px = this._proxyCfg(s)
    if (px) {
      // через прокси идёт только TCP: всё, что утекло бы мимо него, отключаем
      opts.dht = false
      opts.lsd = false
      opts.utp = false
      opts.natUpnp = false
      opts.natPmp = false
      const auth = px.user ? `${encodeURIComponent(px.user)}:${encodeURIComponent(px.pass)}@` : ''
      if (px.type === 'socks5') {
        opts.tracker = { proxyOpts: { socksProxy: new SocksProxyAgent(`socks5h://${auth}${px.host}:${px.port}`) } }
      } else {
        const url = `http://${auth}${px.host}:${px.port}`
        opts.tracker = { proxyOpts: { httpAgent: new HttpProxyAgent(url), httpsAgent: new HttpsProxyAgent(url) } }
      }
    }
    if (s.anon) {
      // анонимный режим: случайный идентификатор без названия клиента, без поиска в локальной сети
      opts.peerId = new Uint8Array(randomBytes(20))
      opts.lsd = false
    }
    if (s.blOn) {
      const src = String(s.blPath || '').trim() || String(s.blUrl || '').trim()
      if (src) opts.blocklist = src
    }
    return { ...opts, ...this.extraClientOpts }
  }

  _activeTorrentCount () {
    return [...this.recs.values(), ...this.pending.values()].filter(r => r.t).length
  }

  _applyPeerBudget (extra = 0) {
    if (this.client && !this.client.destroyed) {
      this.client.maxConns = peerBudget(this.getSettings(), this._activeTorrentCount() + extra)
    }
  }

  _proxyCfg (s) {
    const type = s.proxy === 'http' || s.proxy === 'socks5' ? s.proxy : null
    const host = String(s.pxHost || '').trim()
    const port = num(s.pxPort, 0)
    if (!type || !host || port < 1 || port > 65535) return null
    return { type, host, port, user: s.pxAuth ? String(s.pxUser || '') : '', pass: s.pxAuth ? String(s.pxPass || '') : '' }
  }

  /** Итоговые лимиты (байт/с, -1 без ограничения) с учётом планировщика */
  _limits () {
    const s = this.getSettings()
    const pick = (on, v, sched) => {
      const base = on && num(v, 0) > 0 ? Math.round(num(v, 0) * 1024) : -1
      const sch = sched > 0 ? Math.round(sched * 1024) : -1
      if (base < 0) return sch
      if (sch < 0) return base
      return Math.min(base, sch)
    }
    const active = scheduleActive(s)
    this._schedActive = active
    return {
      dl: pick(s.limDlOn, s.limDl, active ? num(s.schDl, 0) : 0),
      ul: pick(s.limUlOn, s.limUl, active ? num(s.schUl, 0) : 0)
    }
  }

  _applyLimits () {
    if (!this.client || this.client.destroyed) return
    const lim = this._limits()
    this.client.throttleDownload(lim.dl)
    this.client.throttleUpload(lim.ul)
  }

  async _createClient () {
    const sNet = this.getSettings()
    const wanted = sNet.iface === 'eth' || sNet.iface === 'wifi' ? sNet.iface : null
    const localAddress = wanted ? interfaceAddress(wanted) : null
    if (wanted && !localAddress) this.emit('warning', 'Выбранный сетевой интерфейс не найден, используется любой')
    configureNetwork({ proxy: this._proxyCfg(sNet), bypassLocal: this.proxyBypassLocal, localAddress })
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
      for (const pd of this.pending.values()) pd.t = null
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
    if ([...keys].some(k => LIMIT_KEYS.has(k))) this._applyLimits()
    this._applyPeerBudget()
    this._schedule()
  }

  /* ---------- добавление ---------- */

  /** Прямое добавление без окна выбора (путь и файлы по умолчанию) */
  async addMagnet (uri, opts = {}) {
    const pd = await this.prepareMagnet(uri, { wait: false })
    if (!pd.ok || pd.duplicate) return pd
    return this.confirm(pd.id, { selected: null, ...opts })
  }

  async addTorrentFile (data, opts = {}) {
    const pd = await this.prepareFile(data)
    if (!pd.ok || pd.duplicate) return pd
    return this.confirm(pd.id, { selected: null, ...opts })
  }

  /* ---------- предпросмотр перед добавлением ---------- */

  _pubPending (pd) {
    return {
      ok: true,
      id: pd.id,
      name: pd.name,
      size: pd.size,
      files: pd.files,
      created: pd.created,
      comment: pd.comment,
      hasMeta: !!pd.files
    }
  }

  _fillPending (pd, parsed) {
    pd.name = parsed.name || pd.name
    pd.size = parsed.length || 0
    pd.files = (parsed.files || []).map(f => ({ path: f.path, length: f.length }))
    pd.created = parsed.created ? new Date(parsed.created).getTime() : null
    pd.comment = typeof parsed.comment === 'string' ? parsed.comment : ''
  }

  async prepareFile (data, { sourcePath = null } = {}) {
    const file = Buffer.from(data)
    let parsed
    try {
      parsed = await parseTorrent(file)
    } catch {
      return { ok: false, error: 'Некорректный .torrent файл' }
    }
    if (!parsed?.infoHash || !parsed.info) return { ok: false, error: 'Некорректный .torrent файл' }
    const id = parsed.infoHash
    if (this.recs.has(id)) return { ok: true, duplicate: true, id, name: this.recs.get(id).name }
    await this._dropPending(id)
    const pd = { id, name: id, size: 0, files: null, magnet: null, torrentFile: file, sourcePath, ts: Date.now(), t: null }
    this._fillPending(pd, parsed)
    this.pending.set(id, pd)
    return this._pubPending(pd)
  }

  /**
   * Magnet: сразу возвращает имя; список файлов приходит событием 'pending-meta',
   * когда удастся получить метаданные.
   */
  async prepareMagnet (uri, { wait = true } = {}) {
    const magnet = String(uri).trim()
    let parsed
    try {
      parsed = await parseTorrent(magnet)
    } catch {
      return { ok: false, error: 'Некорректная magnet-ссылка' }
    }
    const id = parsed.infoHash
    if (!id) return { ok: false, error: 'Не удалось определить хеш торрента' }
    if (this.recs.has(id)) return { ok: true, duplicate: true, id, name: this.recs.get(id).name }
    await this._dropPending(id)
    const pd = { id, name: parsed.name || id, size: 0, files: null, magnet, torrentFile: null, sourcePath: null, peers: parsed.peerAddresses || [], ts: Date.now(), t: null }
    this.pending.set(id, pd)
    pd.wantMeta = wait
    if (wait && this.client && !this.client.destroyed && !this._rebuilding) this._fetchMeta(pd)
    return this._pubPending(pd)
  }

  _fetchMeta (pd) {
    pd.lastTry = Date.now()
    const s = this.getSettings()
    const opts = { path: path.join(os.tmpdir(), 'manytorrent-preview'), deselect: true }
    if (s.trkOn) {
      const list = String(s.trackers || '').split(/\s+/).filter(u => /^(udp|https?|wss?):\/\//i.test(u))
      if (list.length) opts.announce = list
    }
    let t
    try {
      this._applyPeerBudget(1)
      t = this.client.add(pd.magnet, opts)
    } catch {
      return
    }
    pd.t = t
    t.on('error', () => { if (pd.t === t) pd.t = null })
    t.on('metadata', async () => {
      if (pd.t !== t || !this.pending.has(pd.id)) return
      try {
        pd.torrentFile = Buffer.from(t.torrentFile)
        this._fillPending(pd, await parseTorrent(pd.torrentFile))
      } catch { return }
      await this._dropTemp(pd)
      if (this.pending.get(pd.id) === pd) this.emit('pending-meta', this._pubPending(pd))
    })
  }

  async _dropTemp (pd) {
    const t = pd.t
    pd.t = null
    const client = this.client
    if (!t || !client || client.destroyed) return
    await new Promise(resolve => {
      try { client.remove(t, { destroyStore: true }, () => resolve()).catch(() => resolve()) } catch { resolve() }
    })
  }

  async _dropPending (id) {
    const pd = this.pending.get(id)
    if (!pd) return
    this.pending.delete(id)
    await this._dropTemp(pd)
  }

  async cancelPending (id) {
    const pd = this.pending.get(id)
    await this._dropPending(id)
    return !!pd
  }

  /** Подтвердить добавление. selected: номера файлов или null (все). */
  async confirm (id, { path: folder, selected = null, start, top = false, paused } = {}) {
    const pd = this.pending.get(id)
    if (!pd) return { ok: false, error: 'Окно добавления устарело, добавьте торрент заново' }
    if (this.recs.has(id)) {
      await this._dropPending(id)
      return { ok: true, duplicate: true, id, name: this.recs.get(id).name }
    }
    const s = this.getSettings()
    const dir = String(folder || '').trim() || s.path
    if (!dir) return { ok: false, error: 'Не выбрана папка для загрузки' }
    try {
      await fsp.mkdir(dir, { recursive: true })
    } catch (err) {
      return { ok: false, error: `Не удалось создать папку: ${err.code || err.message}` }
    }
    let dir2 = dir
    if (s.subfolder === true && pd.files?.length === 1) {
      // одиночный файл кладём в отдельную папку с названием торрента
      dir2 = path.join(dir, safeName(pd.name.replace(/\.[^./\\]{1,6}$/, '')))
      try { await fsp.mkdir(dir2, { recursive: true }) } catch { dir2 = dir }
    }
    let finalPath = null
    if (s.incOn && String(s.incPath || '').trim() && path.resolve(s.incPath) !== path.resolve(dir2)) {
      // качаем в папку для неполных, по завершении переедем в dir2
      const inc = String(s.incPath).trim()
      try { await fsp.mkdir(inc, { recursive: true }); finalPath = dir2; dir2 = inc } catch {
        this.emit('warning', 'Не удалось создать папку для неполных файлов, качаю сразу в выбранную')
      }
    }
    let skip = null
    let size = pd.size
    if (pd.files && Array.isArray(selected)) {
      const keep = new Set(selected.filter(i => Number.isInteger(i) && i >= 0 && i < pd.files.length))
      if (keep.size === 0) return { ok: false, error: 'Выберите хотя бы один файл' }
      if (keep.size < pd.files.length) {
        skip = pd.files.map((_, i) => i).filter(i => !keep.has(i))
        size = pd.files.reduce((sum, f, i) => sum + (keep.has(i) ? f.length : 0), 0)
      }
    }
    this.pending.delete(id)
    await this._dropTemp(pd)
    const rec = {
      id,
      name: pd.name,
      magnet: pd.torrentFile ? null : pd.magnet,
      torrentFile: pd.torrentFile,
      path: dir2,
      finalPath,
      usePart: s.partExt === true,
      userPaused: paused ?? (start === undefined ? s.autoStart === false : !start),
      stopped: false,
      error: null,
      addedAt: Date.now(),
      doneAt: null,
      seedMs: 0,
      progress: 0,
      size,
      skip,
      top: !!top,
      uploadedBase: 0,
      downloadedBase: 0,
      t: null,
      op: Promise.resolve()
    }
    if (pd.peers?.length) rec.extraPeers = [...pd.peers]
    this.recs.set(id, rec)
    if (rec.torrentFile) this._copyTorrentFile(rec)
    this._saveSoon()
    this.emit('added', this._pub(rec))
    this._schedule()
    this.emit('update', this.list())
    return { ok: true, id, name: rec.name, sourcePath: pd.sourcePath }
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

  /** Подробности для нижней панели: файлы, информация, пиры, трекеры, карта частей */
  async details (id) {
    const rec = this.recs.get(id)
    if (!rec) return null
    const t = rec.t
    const s = this.getSettings()
    let meta = null
    if (rec.torrentFile) {
      try { rec._meta ||= await parseTorrent(rec.torrentFile) } catch {}
      meta = rec._meta || null
    }
    const live = t && t.ready
    const skip = new Set(rec.skip || [])
    const fileList = live
      ? t.files.map((f, i) => ({ path: f.path, length: f.length, done: f.done ? f.length : Math.min(f.downloaded, f.length), selected: !skip.has(i) }))
      : (meta?.files || []).map((f, i) => ({
          path: f.path,
          length: f.length,
          done: rec.doneAt && !skip.has(i) ? f.length : 0,
          selected: !skip.has(i)
        }))
    const pub = this._pub(rec)
    const num0 = v => (Number.isFinite(v) ? v : 0)
    const downloaded = rec.downloadedBase + (t?.downloaded || 0)
    const uploaded = rec.uploadedBase + (t?.uploaded || 0)
    const wires = t?.wires || []

    // карта частей: до 240 ячеек, доля скачанного в каждой
    let pieces = null
    let avail = null
    const total = live ? t.pieces.length : (meta?.pieces?.length || 0)
    if (live && total) {
      const cells = Math.min(240, total)
      pieces = new Array(cells).fill(0)
      const counts = new Array(cells).fill(0)
      for (let i = 0; i < total; i++) {
        const c = Math.min(cells - 1, Math.floor(i * cells / total))
        counts[c]++
        if (t.bitfield.get(i)) pieces[c]++
      }
      pieces = pieces.map((v, i) => (counts[i] ? v / counts[i] : 0))
      let min = Infinity
      const per = new Array(total)
      for (let i = 0; i < total; i++) {
        let c = t.bitfield.get(i) ? 1 : 0
        for (const w of wires) if (w.peerPieces?.get(i)) c++
        per[i] = c
        if (c < min) min = c
      }
      avail = min + per.filter(c => c > min).length / total
    }

    const clientName = w => {
      let id = ''
      try { id = Buffer.from(String(w.peerId || ''), 'hex').toString('latin1') } catch {}
      const m = id.match(/^-([A-Za-z]{2})(\d{4})-/)
      if (!m) return id ? 'Неизвестный' : ''
      const names = { qB: 'qBittorrent', UT: 'µTorrent', TR: 'Transmission', WW: 'WebTorrent', WD: 'WebTorrent', DE: 'Deluge', LT: 'libtorrent', lt: 'libtorrent', AZ: 'Vuze', BT: 'BitTorrent', KT: 'KTorrent', FD: 'Free Download Manager', BI: 'BiglyBT', LW: 'LimeWire', SD: 'Thunder' }
      const v = m[2].replace(/^0+(?=\d)/, '').split('').join('.')
      return `${names[m[1]] || m[1]} ${v}`
    }
    const peers = wires.map(w => {
      let have = 0
      for (let i = 0; i < total; i++) if (w.peerPieces?.get(i)) have++
      let flags = ''
      if (!w.peerChoking && w.amInterested) flags += 'D'
      else if (w.amInterested) flags += 'd'
      if (!w.amChoking && w.peerInterested) flags += 'U'
      else if (w.peerInterested) flags += 'u'
      if (String(w.type).includes('Incoming')) flags += 'I'
      return {
        ip: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort}` : '',
        client: clientName(w),
        flags,
        progress: total ? have / total * 100 : 0,
        down: num0(w.downloadSpeed()),
        up: num0(w.uploadSpeed()),
        downloaded: w.downloaded || 0,
        uploaded: w.uploaded || 0
      }
    })

    const announce = new Set()
    for (const u of (t?.announce || meta?.announce || [])) announce.add(String(u))
    const live2 = t?.discovery?.tracker?._trackers?.map(x => x.announceUrl) || []
    for (const u of live2) announce.add(String(u).replace(/\/$/, ''))
    const trackers = [...announce].map(url => {
      const r = rec.trk?.[url] || rec.trk?.[url.replace(/\/$/, '')]
      return { name: url, state: !t ? 'остановлен' : r ? 'работает' : 'соединение…', seeds: r?.seeds ?? null, peers: r?.peers ?? null, at: r?.at || null }
    })
    const special = []
    if (s.dht !== false) special.push({ name: '[DHT]', state: t ? 'работает' : 'остановлен', seeds: null, peers: null, at: null })
    if (s.pex !== false) special.push({ name: '[Обмен пирами]', state: t ? 'работает' : 'остановлен', seeds: null, peers: t ? wires.length : null, at: null })
    if (s.lsd !== false) special.push({ name: '[Поиск локальных пиров]', state: t ? 'работает' : 'остановлен', seeds: null, peers: null, at: null })

    const limDl = s.limDlOn && num(s.limDl, 0) > 0 ? num(s.limDl, 0) * 1024 : 0
    const limUl = s.limUlOn && num(s.limUl, 0) > 0 ? num(s.limUl, 0) * 1024 : 0
    const selSize = fileList.reduce((a, f) => a + (f.selected ? f.length : 0), 0)
    return {
      id,
      files: fileList,
      pieces,
      avail,
      peers,
      trackers: [...special, ...trackers],
      info: {
        state: pub.state,
        progress: pub.progress,
        elapsed: Date.now() - rec.addedAt,
        downloaded,
        uploaded,
        down: pub.down,
        up: pub.up,
        limDl,
        limUl,
        eta: pub.eta,
        ratio: pub.ratio,
        peersConnected: wires.length,
        seedsConnected: peers.filter(p => p.progress >= 99.9).length,
        path: rec.path,
        size: meta?.length || t?.length || 0,
        selSize: selSize || pub.size,
        pieceCount: total,
        pieceLength: t?.pieceLength || meta?.pieceLength || 0,
        created: meta?.created ? new Date(meta.created).getTime() : null,
        createdBy: meta?.createdBy || '',
        addedAt: rec.addedAt,
        doneAt: rec.doneAt,
        hash: id.toUpperCase(),
        comment: typeof meta?.comment === 'string' ? meta.comment : '',
        hasMeta: !!meta || !!live
      }
    }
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
    const list = [...this.recs.values()].sort((a, b) => (b.top ? 1 : 0) - (a.top ? 1 : 0) || a.addedAt - b.addedAt)
    const skipIdle = s.skipIdle === true
    let dl = 0
    let seed = 0
    for (const rec of list) {
      const wants = !rec.userPaused && !rec.stopped && !rec.error && !rec.moving
      if (!wants) { if (rec.t) this._stop(rec); continue }
      if (rec.doneAt) {
        if (seed < maxSeed) { seed++; if (!rec.t) this._start(rec) } else if (rec.t) this._stop(rec)
      } else if (skipIdle && rec.idleFlag && rec.t) {
        // неактивный торрент не занимает слот очереди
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
    if (rec.skip?.length) opts.deselect = true
    if (rec.usePart && !rec.doneAt) opts.store = PartChunkStore
    if (s.trkOn) {
      const list = String(s.trackers || '').split(/\s+/).filter(u => /^(udp|https?|wss?):\/\//i.test(u))
      if (list.length) opts.announce = list
    }
    let t
    try {
      this._applyPeerBudget(1)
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
      rec.size = rec.skip ? this._selLength(rec, t) : (t.length || rec.size)
      if (!rec.torrentFile && t.torrentFile) {
        rec.torrentFile = Buffer.from(t.torrentFile)
        rec._info = null
        this._copyTorrentFile(rec)
      }
      this._saveSoon()
    })
    if (rec.skip?.length) {
      const pick = () => {
        if (rec.t !== t) return
        const skip = new Set(rec.skip)
        t.files.forEach((f, i) => { if (!skip.has(i)) f.select() })
      }
      if (t.files?.length) pick()
      else t.once('metadata', pick)
    }
    this._flushPeers(rec)
    t.on('done', () => {
      if (rec.t !== t) return
      const first = !rec.doneAt
      rec.doneAt ||= Date.now()
      rec.progress = 1
      this._saveSoon()
      if (first) { this.emit('done', this._pub(rec)); this._afterDone(rec) }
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

  /** Запоминаем ответы трекеров (сиды/пиры) для вкладки «Трекеры» */
  _hookTrackers (rec, t) {
    const tr = t.discovery?.tracker
    if (!tr || tr === rec._trkHooked) return
    rec._trkHooked = tr
    rec.trk = {}
    tr.on('update', data => {
      if (!data?.announce) return
      rec.trk[data.announce] = { seeds: data.complete ?? 0, peers: data.incomplete ?? 0, at: Date.now(), ok: true }
    })
  }

  /** Размер выбранных файлов */
  _selLength (rec, t) {
    const skip = new Set(rec.skip || [])
    return t.files.reduce((sum, f, i) => sum + (skip.has(i) ? 0 : f.length), 0)
  }

  /** Прогресс 0..1 с учётом снятых файлов */
  _selProgress (rec, t) {
    if (!rec.skip || !t.files?.length) return t.progress
    const skip = new Set(rec.skip)
    let got = 0
    let all = 0
    t.files.forEach((f, i) => { if (!skip.has(i)) { got += f.done ? f.length : Math.min(f.downloaded, f.length); all += f.length } })
    return all ? got / all : 1
  }

  _selDone (rec, t) {
    const skip = new Set(rec.skip || [])
    return t.files.every((f, i) => skip.has(i) || f.done)
  }

  _prog (rec, t) { return rec.skip ? this._selProgress(rec, t) : t.progress }

  /** Запомнить прогресс и счётчики перед остановкой торрента */
  _accumulate (rec) {
    const t = rec.t
    if (!t) return
    if (t.ready) rec.progress = rec.doneAt ? 1 : Math.max(0, Math.min(1, this._prog(rec, t)))
    rec.uploadedBase += t.uploaded || 0
    rec.downloadedBase += t.downloaded || 0
  }

  /** После завершения торрента: перенос файлов, проверка «все загрузки закончены» */
  _afterDone (rec) {
    this._completedAny = true
    const s = this.getSettings()
    let dest = null
    if (s.moveOn && String(s.movePath || '').trim()) dest = String(s.movePath).trim()
    else if (rec.finalPath) dest = rec.finalPath
    if (dest && path.resolve(dest) === path.resolve(rec.path)) dest = null
    if (dest || rec.usePart) this._finalize(rec, dest)
    const left = [...this.recs.values()].some(r => !r.doneAt && !r.userPaused && !r.stopped && !r.error)
    if (!left) this.emit('all-done')
  }

  /** Убрать .part у готовых файлов и/или перенести торрент в целевую папку */
  _finalize (rec, dest) {
    rec.moving = true
    rec.op = rec.op.then(async () => {
      try {
        await this._doStop(rec)
        const info = await this._infoOf(rec)
        if (!info?.name) throw new Error('нет данных о файлах')
        if (rec.usePart) {
          for (const f of info.files) {
            const from = path.resolve(rec.path, f + '.part')
            if (!isInside(path.resolve(rec.path), from)) continue
            await fsp.rename(from, path.resolve(rec.path, f)).catch(err => { if (err.code !== 'ENOENT') throw err })
          }
          rec.usePart = false
        }
        if (dest) {
          await fsp.mkdir(dest, { recursive: true })
          const from = path.join(rec.path, info.name)
          const to = path.join(dest, info.name)
          if (!isInside(path.resolve(rec.path), path.resolve(from))) throw new Error('недопустимое имя')
          if (fs.existsSync(to)) throw new Error('такой файл или папка уже есть в целевой папке')
          try {
            await fsp.rename(from, to)
          } catch (err) {
            if (err.code !== 'EXDEV') throw err
            await fsp.cp(from, to, { recursive: true })
            await fsp.rm(from, { recursive: true, force: true })
          }
          rec.path = dest
          rec.finalPath = null
          this.emit('moved', this._pub(rec))
        }
        this._saveSoon()
      } catch (err) {
        this.emit('warning', `Не удалось завершить «${rec.name}»: ${err.message}`)
      } finally {
        rec.moving = false
        this._schedule()
      }
    }).catch(() => {})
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
      this._hookTrackers(rec, t)
      if (s.skipIdle === true && t.ready && !rec.doneAt) {
        const thr = Math.max(0, num(s.idleKbps, 2)) * 1024
        if (t.downloadSpeed < thr || thr === 0) {
          rec.idleSince ||= now
          if (!rec.idleFlag && now - rec.idleSince > 60000) { rec.idleFlag = true; changed = true }
        } else {
          rec.idleSince = null
          if (rec.idleFlag) { rec.idleFlag = false; changed = true }
        }
      } else if (rec.idleFlag || rec.idleSince) { rec.idleFlag = false; rec.idleSince = null; changed = true }
      if (t.ready && !rec.doneAt) rec.progress = Math.max(0, Math.min(1, this._prog(rec, t)))
      if (rec.skip && t.ready && !rec.doneAt && t.files?.length && this._selDone(rec, t)) {
        // у торрента с частичным выбором событие 'done' не наступает — завершаем сами
        rec.doneAt = Date.now()
        rec.progress = 1
        changed = true
        this.emit('done', this._pub(rec))
        this._afterDone(rec)
        continue
      }
      if (!rec.doneAt || !(t.done || (rec.skip && t.ready))) continue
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
    this._applyPeerBudget()
    if (s.schedOn !== undefined && scheduleActive(s) !== this._schedActive) this._applyLimits()
    for (const pd of [...this.pending.values()]) {
      if (now - pd.ts > 10 * 60000) { this._dropPending(pd.id); continue }
      // метаданные magnet: повторяем попытку, если клиент перезапускался или была ошибка
      if (pd.magnet && !pd.files && !pd.t && pd.wantMeta && now - (pd.lastTry || 0) > 3000 &&
          this.client && !this.client.destroyed && !this._rebuilding) this._fetchMeta(pd)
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
    const size = (rec.skip ? rec.size : live && t.length) || rec.size || 0
    const progress = rec.doneAt ? 1 : live ? this._prog(rec, t) : rec.progress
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
    if (this.getSettings().keepList === false) return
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
        skip: Array.isArray(r.skip) && r.skip.length ? r.skip : null,
        top: !!r.top,
        finalPath: r.finalPath || null,
        usePart: !!r.usePart,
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
      progress: r.t?.ready && !r.doneAt ? this._prog(r, r.t) : r.progress,
      size: r.size,
      skip: r.skip,
      top: r.top,
      finalPath: r.finalPath || null,
      usePart: !!r.usePart,
      uploadedBase: r.uploadedBase + (r.t?.uploaded || 0),
      downloadedBase: r.downloadedBase + (r.t?.downloaded || 0)
    }))
    writeJsonAtomic(this.stateFile, { version: 1, torrents })
  }
}
