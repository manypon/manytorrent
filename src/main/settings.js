import { readJson, writeJsonAtomic } from './fsutil.js'

/**
 * Значения по умолчанию для настроек, которые использует main-процесс.
 * Остальные настройки хранятся как есть и используются только интерфейсом.
 */
export const DEFAULTS = {
  // загрузки
  path: '',
  limDlOn: false, limDl: 2048, limUlOn: false, limUl: 512,
  maxDl: 5, maxSeed: 5,
  copyOn: false,
  addDialog: true, recentPaths: [], autoStart: true, delTorrent: false, strategy: 'rarest',
  queueOn: true,
  keepSeed: true, ratioOn: false, ratio: 2, seedTimeOn: false, seedTime: 120, limitAction: 'stop',
  // сеть
  port: 6881, randPort: false, upnp: true, utp: false,
  netProfile: 'manual', connPer: 55, connAll: 500, slots: 4,
  trkOn: false,
  // конфиденциальность
  dht: true, pex: true, lsd: true, enc: 'prefer',
  blOn: false,
  // окно и система
  startMin: false, closeToTray: true, trayIcon: true, titleSpeed: false, onTop: false,
  confirmExit: true, autostart: false, noSleep: true,
  // уведомления
  n_done: true, n_err: true, n_added: false, n_limit: false, n_sys: true,
  n_taskbar: true, n_minOnly: false, n_sound: false, n_tone: '880',
  dndOn: false, dndFrom: '23:00', dndTo: '08:00'
}

export class SettingsStore {
  constructor (file, defaults = DEFAULTS) {
    this.file = file
    this.defaults = defaults
    this.data = { ...defaults, ...readJson(file, {}) }
    this._timer = null
  }

  get (key) { return this.data[key] }

  /** Возвращает список реально изменившихся ключей */
  setMany (obj) {
    const changed = []
    for (const [k, v] of Object.entries(obj || {})) {
      if (typeof k !== 'string' || k === '__proto__' || k === 'constructor') continue
      if (JSON.stringify(this.data[k]) !== JSON.stringify(v)) {
        this.data[k] = v
        changed.push(k)
      }
    }
    if (changed.length) this._saveSoon()
    return changed
  }

  reset () {
    const keys = Object.keys(this.data)
    this.data = { ...this.defaults }
    this.flush()
    return keys
  }

  _saveSoon () {
    clearTimeout(this._timer)
    this._timer = setTimeout(() => this.flush(), 300)
  }

  flush () {
    clearTimeout(this._timer)
    writeJsonAtomic(this.file, this.data)
  }
}
