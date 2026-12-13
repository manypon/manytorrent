import electronUpdater from 'electron-updater'

const { autoUpdater } = electronUpdater
const SIX_HOURS = 6 * 3600 * 1000

/**
 * Автообновление через GitHub Releases (electron-updater читает latest.yml).
 * Работает только в установленной программе; при запуске из исходников ничего не делает.
 */
export function setupUpdater ({ app, getSettings, send }) {
  let status = { state: 'idle' }
  let manual = false
  let timer = null
  const enabled = () => app.isPackaged
  const push = next => { status = next; send('update:status', status) }

  autoUpdater.logger = null
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false
  const configure = byUser => {
    const s = getSettings()
    const auto = s.updAuto !== false
    autoUpdater.autoDownload = auto
    autoUpdater.autoInstallOnAppQuit = auto
    autoUpdater.allowPrerelease = s.updChannel === 'beta'
    autoUpdater.allowDowngrade = false
    return auto
  }

  autoUpdater.on('checking-for-update', () => push({ state: 'checking' }))
  autoUpdater.on('update-available', info => push({ state: autoUpdater.autoDownload ? 'downloading' : 'available', version: info.version, percent: 0 }))
  autoUpdater.on('update-not-available', () => { push({ state: 'none' }); manual = false })
  autoUpdater.on('download-progress', p => push({ state: 'downloading', version: status.version, percent: Math.round(p.percent || 0) }))
  autoUpdater.on('update-downloaded', info => { push({ state: 'ready', version: info.version }); manual = false })
  autoUpdater.on('error', err => {
    const message = String(err?.message || err).split('\n')[0].slice(0, 160)
    push({ state: 'error', message })
    manual = false
  })

  async function check ({ byUser = false } = {}) {
    if (!enabled()) return { state: 'dev' }
    if (status.state === 'downloading' || status.state === 'ready' || status.state === 'available') return status
    manual = byUser
    configure(byUser)
    try {
      await autoUpdater.checkForUpdates()
    } catch (err) {
      push({ state: 'error', message: String(err?.message || err).split('\n')[0].slice(0, 160) })
    }
    return status
  }

  function start () {
    if (!enabled() || process.env.MANYTORRENT_NO_UPDATE) return
    setTimeout(() => { if (getSettings().updCheck !== false) check() }, 15000)
    timer = setInterval(() => { if (getSettings().updCheck !== false) check() }, SIX_HOURS)
    timer.unref?.()
  }

  async function download () {
    if (status.state !== 'available') return false
    push({ state: 'downloading', version: status.version, percent: 0 })
    try { await autoUpdater.downloadUpdate() } catch (err) { push({ state: 'error', message: String(err?.message || err).split('\n')[0].slice(0, 160) }) }
    return true
  }

  function install () {
    if (status.state !== 'ready') return false
    autoUpdater.quitAndInstall(false, true)
    return true
  }

  return { check, install, download, start, getStatus: () => status, stop: () => clearInterval(timer) }
}
