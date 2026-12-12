/* manytorrent — интерфейс.
   В Electron данные приходят из main-процесса через window.electronAPI.
   В обычном браузере (без API) включается демо-режим с тестовыми данными. */
(function () {
'use strict'

const $ = (s, r = document) => r.querySelector(s)
const $$ = (s, r = document) => [...r.querySelectorAll(s)]
const api = window.electronAPI || null
const GB = 1024 ** 3
const MB = 1024 ** 2
const KB = 1024
const HIST = 60
const S = {} // текущие значения настроек

/* =====================================================================
   Хранилище настроек: main-процесс (Electron) или localStorage (браузер)
   ===================================================================== */
const store = {
  cache: {},
  async load () {
    if (api) { this.cache = (await api.settings.getAll()) || {}; return }
    try {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith('mt.')) this.cache[k.slice(3)] = JSON.parse(localStorage.getItem(k))
      }
    } catch {}
  },
  get (k, d) { return k in this.cache ? this.cache[k] : d },
  set (k, v) {
    this.cache[k] = v
    if (api) { api.settings.set(k, v) } else { try { localStorage.setItem('mt.' + k, JSON.stringify(v)) } catch {} }
  },
  all () { return { ...this.cache } },
  async setMany (obj) {
    Object.assign(this.cache, obj)
    if (api) { await api.settings.setMany(obj); return }
    for (const [k, v] of Object.entries(obj)) { try { localStorage.setItem('mt.' + k, JSON.stringify(v)) } catch {} }
  },
  async reset () {
    if (api) { this.cache = (await api.settings.reset()) || {}; return }
    try { Object.keys(localStorage).filter(k => k.startsWith('mt.')).forEach(k => localStorage.removeItem(k)) } catch {}
    this.cache = {}
  }
}

/* =====================================================================
   Форматирование
   ===================================================================== */
function fmtSize (b) {
  if (!b) return '—'
  if (b >= GB) return (b / GB).toFixed(1) + ' ГБ'
  if (b >= MB) return (b / MB).toFixed(1) + ' МБ'
  if (b >= KB) return (b / KB).toFixed(1) + ' КБ'
  return Math.round(b) + ' Б'
}
function fmtSpeed (b) {
  if (S.units === 'bits') {
    const x = b * 8
    if (x >= 1e6) return (x / 1e6).toFixed(1) + ' Мбит/с'
    if (x >= 1e3) return (x / 1e3).toFixed(0) + ' Кбит/с'
    return Math.round(x) + ' бит/с'
  }
  if (b >= MB) return (b / MB).toFixed(1) + ' МБ/с'
  if (b >= KB) return (b / KB).toFixed(1) + ' КБ/с'
  return Math.round(b) + ' Б/с'
}
function fmtEta (t) {
  if (t.state === 'seeding') return '∞'
  if (t.state !== 'downloading') return '—'
  const s = api ? t.eta : (t.down > 1 ? (t.size * (1 - t.progress / 100)) / t.down : null)
  if (s == null || !Number.isFinite(s)) return '—'
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return d + ' д ' + h + ' ч'
  if (h > 0) return h + ' ч ' + m + ' мин'
  if (m > 0) return m + ' мин'
  return Math.max(1, Math.ceil(s)) + ' сек'
}
const STATE_TEXT = {
  downloading: 'Загружается…', seeding: 'Раздаётся…', paused: 'На паузе', done: 'Завершён',
  metadata: 'Получение метаданных…', queued: 'В очереди', error: 'Ошибка'
}
const CHIP_TEXT = {
  downloading: 'Загружается', seeding: 'Раздаётся', paused: 'На паузе', done: 'Завершён',
  metadata: 'Метаданные', queued: 'В очереди', error: 'Ошибка'
}
const pctText = t => (t.progress >= 100 ? '100' : t.progress.toFixed(1)) + '%'

/* =====================================================================
   Состояние
   ===================================================================== */
let torrents = []
let selected = null
let filter = 'all'
let query = ''
let sortKey = 'speed'
let sortDir = -1
const hist = new Map() // id -> { hd: [], hu: [] }

function histOf (id) {
  let h = hist.get(id)
  if (!h) { h = { hd: Array(HIST).fill(0), hu: Array(HIST).fill(0) }; hist.set(id, h) }
  return h
}
function pushHist (t) {
  const h = histOf(t.id)
  h.hd.push(t.down); h.hd.shift()
  h.hu.push(t.up); h.hu.shift()
}
const byId = id => torrents.find(t => String(t.id) === String(id))

/* =====================================================================
   Вкладки и сайдбар
   ===================================================================== */
function showView (v) {
  $$('.view').forEach(x => x.classList.toggle('active', x.id === 'view-' + v))
  if (v === 'torrents') requestAnimationFrame(drawChart)
}
$$('.nav-item').forEach(b => b.addEventListener('click', () => {
  $$('.nav-item').forEach(x => x.classList.remove('active'))
  b.classList.add('active')
  showView(b.dataset.view)
  if (b.dataset.view === 'torrents') { filter = b.dataset.filter; renderList() }
}))

/* =====================================================================
   Список торрентов
   ===================================================================== */
const tbody = $('#tbody')

function visible () {
  const list = torrents.filter(t => {
    if (query && !t.name.toLowerCase().includes(query)) return false
    if (filter === 'downloading') return t.progress < 100 && ['downloading', 'metadata', 'queued'].includes(t.state)
    if (filter === 'seeding') return t.state === 'seeding'
    if (filter === 'completed') return t.progress >= 100
    return true
  })
  const key = {
    name: t => t.name.toLowerCase(),
    size: t => t.size,
    progress: t => t.progress,
    speed: t => t.down + t.up
  }[sortKey]
  list.sort((a, b) => (key(a) > key(b) ? 1 : key(a) < key(b) ? -1 : 0) * sortDir)
  return list
}

function primaryAction (t) {
  if (t.state === 'downloading' || t.state === 'metadata' || t.state === 'queued') return 'pause'
  if (t.state === 'seeding') return 'stop'
  return 'play'
}
const ACTION_TITLE = { pause: 'Приостановить', stop: 'Остановить раздачу', play: 'Запустить' }

function actIcons (t) {
  const a = primaryAction(t)
  return `<button data-act="toggle" title="${ACTION_TITLE[a]}"><svg class="ic"><use href="#i-${a}"/></svg></button>
          <button data-act="remove" title="Удалить"><svg class="ic"><use href="#i-x"/></svg></button>`
}

function renderList () {
  const list = visible()
  if (!list.length) {
    tbody.innerHTML = torrents.length
      ? '<div class="empty"><div><svg class="ic"><use href="#i-search"/></svg>Здесь пока пусто</div></div>'
      : '<div class="empty"><div><svg class="ic"><use href="#i-download"/></svg><b>Пока нет торрентов</b>Нажмите «+» или перетащите сюда .torrent файл или magnet-ссылку</div></div>'
  } else {
    tbody.innerHTML = list.map(t => `
      <div class="row ${String(t.id) === String(selected) ? 'sel' : ''}" data-id="${t.id}" data-st="${t.state}">
        <div class="cell name" data-col="name"><div class="tile"><svg class="ic"><use href="#i-file"/></svg></div>
          <div style="min-width:0"><div class="t-name"></div><div class="t-state"></div></div></div>
        <div class="cell size" data-col="size"></div>
        <div class="cell prog" data-col="prog"><span class="pct"></span><div class="bar"><i></i></div></div>
        <div class="cell speed" data-col="speed"><div><svg class="ic"><use href="#i-arrow-down"/></svg><span class="sd"></span></div><div class="u"><svg class="ic"><use href="#i-arrow-up"/></svg><span class="su"></span></div></div>
        <div class="cell eta" data-col="eta"></div>
        <div class="cell act" data-col="act">${actIcons(t)}</div>
      </div>`).join('')
  }
  updateRows()
  renderCounts()
}

function updateRows () {
  const list = visible()
  $$('.row', tbody).forEach(r => {
    const t = byId(r.dataset.id)
    if (!t) return
    if (r.dataset.st !== t.state) { r.dataset.st = t.state; $('.act', r).innerHTML = actIcons(t) }
    $('.t-name', r).textContent = t.name
    const st = $('.t-state', r)
    st.textContent = t.state === 'error' && t.error ? t.error : STATE_TEXT[t.state]
    st.classList.toggle('err', t.state === 'error')
    $('.size', r).textContent = fmtSize(t.size)
    $('.pct', r).textContent = t.size || t.progress ? pctText(t) : '—'
    $('.bar i', r).style.width = t.progress + '%'
    $('.sd', r).textContent = fmtSpeed(t.down)
    $('.su', r).textContent = fmtSpeed(t.up)
    $('.eta', r).textContent = fmtEta(t)
  })
  // порядок строк следует сортировке, но без пересоздания элементов
  const rows = new Map($$('.row', tbody).map(r => [r.dataset.id, r]))
  list.forEach((t, i) => {
    const r = rows.get(String(t.id))
    if (r && tbody.children[i] !== r) tbody.insertBefore(r, tbody.children[i] || null)
  })
}

function renderCounts () {
  $('#c-all').textContent = torrents.length
  $('#c-downloading').textContent = torrents.filter(t => t.progress < 100 && ['downloading', 'metadata', 'queued'].includes(t.state)).length
  $('#c-seeding').textContent = torrents.filter(t => t.state === 'seeding').length
  $('#c-completed').textContent = torrents.filter(t => t.progress >= 100).length
}

function selectTorrent (id) {
  selected = id
  $$('.row', tbody).forEach(r => r.classList.toggle('sel', r.dataset.id === String(selected)))
  updateDetails()
  drawChart()
}

tbody.addEventListener('click', e => {
  const row = e.target.closest('.row')
  if (!row) return
  const t = byId(row.dataset.id)
  if (!t) return
  const act = e.target.closest('[data-act]')
  if (act) {
    if (act.dataset.act === 'remove') askRemove(t.id)
    else toggleTorrent(t)
    return
  }
  selectTorrent(t.id)
})
tbody.addEventListener('dblclick', e => {
  const row = e.target.closest('.row')
  if (row && !e.target.closest('[data-act]') && api) api.torrents.reveal(row.dataset.id)
})

/* сортировка, поиск */
$$('.thead [data-sort]').forEach(b => b.addEventListener('click', () => {
  const k = b.dataset.sort
  if (sortKey === k) sortDir = -sortDir
  else { sortKey = k; sortDir = k === 'name' ? 1 : -1 }
  $$('.thead [data-sort]').forEach(x => { x.classList.toggle('sorted', x === b); const i = $('.ic', x); if (i) i.remove() })
  b.insertAdjacentHTML('beforeend', `<svg class="ic sm"><use href="#i-arrow-${sortDir < 0 ? 'down' : 'up'}"/></svg>`)
  updateRows()
}))
$('#q').addEventListener('input', e => { query = e.target.value.trim().toLowerCase(); renderList() })

/* =====================================================================
   Действия над торрентами
   ===================================================================== */
async function toggleTorrent (t) {
  if (!api) return demo.toggle(t)
  const a = primaryAction(t)
  if (a === 'pause') await api.torrents.pause(t.id)
  else if (a === 'stop') await api.torrents.stopSeeding(t.id)
  else await api.torrents.resume(t.id)
}

$('#b-resume').addEventListener('click', () => {
  const t = byId(selected)
  if (t && primaryAction(t) === 'play') toggleTorrent(t)
})
$('#b-pause').addEventListener('click', () => {
  const t = byId(selected)
  if (!t) return
  if (!api) { if (primaryAction(t) !== 'play') demo.toggle(t); return }
  if (t.state !== 'paused' && t.state !== 'done' && t.state !== 'error') api.torrents.pause(t.id)
})
$('#b-del').addEventListener('click', () => { if (selected != null) askRemove(selected) })
$('#d-open').addEventListener('click', () => { if (api && selected != null) api.torrents.reveal(selected) })

$('#b-more').addEventListener('click', e => { e.stopPropagation(); $('#menu').classList.toggle('open') })
document.addEventListener('click', () => $('#menu').classList.remove('open'))
$('#menu').addEventListener('click', async e => {
  const m = e.target.dataset.m
  if (!m) return
  if (api) {
    if (m === 'resume-all') await api.torrents.resumeAll()
    if (m === 'pause-all') await api.torrents.pauseAll()
    if (m === 'clear-done') await api.torrents.clearCompleted()
  } else demo.menu(m)
})

/* удаление с подтверждением */
const modalDel = $('#modal-del')
let pendingDel = null
function askRemove (id) {
  const t = byId(id)
  if (!t) return
  if (S.confirmDel === false) return doRemove(id, false)
  pendingDel = id
  $('#del-name').textContent = t.name
  $('#del-files').checked = false
  $('#del-files').closest('.check').style.display = api ? '' : 'none'
  modalDel.classList.add('open')
  $('#del-ok').focus()
}
function doRemove (id, files) {
  if (api) api.torrents.remove(id, files)
  else demo.remove(id)
}
$('#del-cancel').addEventListener('click', () => modalDel.classList.remove('open'))
modalDel.addEventListener('click', e => { if (e.target === modalDel) modalDel.classList.remove('open') })
$('#del-ok').addEventListener('click', () => {
  modalDel.classList.remove('open')
  if (pendingDel != null) doRemove(pendingDel, $('#del-files').checked)
  pendingDel = null
})

/* =====================================================================
   Добавление: окно, drag-and-drop, вставка из буфера
   ===================================================================== */
const modal = $('#modal')
function openAdd () { modal.classList.add('open'); $('#magnet').value = ''; $('#magnet').focus() }
const closeAdd = () => modal.classList.remove('open')

async function addMagnet (uri) {
  if (!api) return demo.add(demoNameFromMagnet(uri))
  const r = await api.torrents.addMagnet(uri)
  reportAdd(r)
  return r
}
async function addTorrentBlob (file) {
  if (!api) return demo.add(file.name.replace(/\.torrent$/i, ''))
  const r = await api.torrents.addFile(file.name, await file.arrayBuffer())
  reportAdd(r)
  return r
}
function reportAdd (r) {
  if (!r) return
  if (!r.ok) toast(r.error || 'Не удалось добавить торрент')
  else if (r.duplicate) toast('Такой торрент уже есть: ' + (r.name || ''))
  else if (r.id) { selectNewest(r.id); toast('Добавлено: ' + (r.name || 'торрент')) }
}
function selectNewest (id) {
  const pick = () => { if (byId(id)) { selectTorrent(id); return true } return false }
  if (!pick()) setTimeout(pick, 400)
}
function demoNameFromMagnet (v) {
  const m = v.match(/[?&]dn=([^&]+)/)
  if (m) { try { return decodeURIComponent(m[1].replace(/\+/g, ' ')) } catch {} }
  return 'Новый торрент'
}

$('#b-add').addEventListener('click', openAdd)
$('#m-cancel').addEventListener('click', closeAdd)
modal.addEventListener('click', e => { if (e.target === modal) closeAdd() })
$('#m-ok').addEventListener('click', async () => {
  const v = $('#magnet').value.trim()
  if (!v) return
  const r = await addMagnet(v)
  if (!r || r.ok !== false) closeAdd()
})
$('#magnet').addEventListener('keydown', e => { if (e.key === 'Enter') $('#m-ok').click() })
$('#m-file').addEventListener('click', async () => {
  if (!api) { $('#m-input').click(); return }
  const results = await api.torrents.pick()
  if (results.length) { closeAdd(); const ok = results.find(r => r && r.ok && r.id); if (ok) selectNewest(ok.id) }
})
$('#m-input').addEventListener('change', async e => {
  for (const f of e.target.files) await addTorrentBlob(f)
  closeAdd()
  e.target.value = ''
})

// перетаскивание файлов и ссылок на окно
const dropzone = $('#dropzone')
let dragDepth = 0
const hasPayload = e => { const t = e.dataTransfer?.types; return t && (t.includes('Files') || t.includes('text/plain') || t.includes('text/uri-list')) }
window.addEventListener('dragenter', e => { if (hasPayload(e)) { dragDepth++; dropzone.classList.add('on') } })
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropzone.classList.remove('on') })
window.addEventListener('dragover', e => e.preventDefault())
window.addEventListener('drop', async e => {
  e.preventDefault()
  dragDepth = 0
  dropzone.classList.remove('on')
  const dt = e.dataTransfer
  const files = [...(dt.files || [])].filter(f => /\.torrent$/i.test(f.name))
  for (const f of files) await addTorrentBlob(f)
  if (!files.length) {
    const text = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim()
    if (/^magnet:/i.test(text)) await addMagnet(text)
    else if (dt.files?.length) toast('Нужен файл с расширением .torrent')
  }
})
// Ctrl+V с magnet-ссылкой вне полей ввода
document.addEventListener('paste', e => {
  const el = document.activeElement
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return
  const text = (e.clipboardData?.getData('text') || '').trim()
  if (/^magnet:/i.test(text)) { e.preventDefault(); addMagnet(text) }
})
// клавиатура
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeAdd(); modalDel.classList.remove('open') }
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
  const modalOpen = modal.classList.contains('open') || modalDel.classList.contains('open')
  if (e.key === 'Delete' && !typing && !modalOpen && $('#view-torrents').classList.contains('active') && selected != null) askRemove(selected)
})

/* =====================================================================
   Панель деталей и график
   ===================================================================== */
function updateDetails () {
  const t = byId(selected)
  const none = !t
  $('#d-open').style.display = api && !none ? '' : 'none'
  if (none) {
    $('#d-name').textContent = 'Ничего не выбрано'
    $('#d-chip').textContent = '—'
    $('#d-chip').classList.remove('err')
    $('#d-pct').textContent = ''
    $('#d-bar').style.width = '0%'
    ;['#d-down', '#d-up', '#d-eta', '#d-vol', '#d-peers'].forEach(s => { $(s).textContent = '—' })
    return
  }
  $('#d-name').textContent = t.name
  $('#d-chip').textContent = CHIP_TEXT[t.state]
  $('#d-chip').classList.toggle('err', t.state === 'error')
  $('#d-pct').textContent = t.size || t.progress ? pctText(t) : ''
  $('#d-bar').style.width = t.progress + '%'
  $('#d-down').textContent = fmtSpeed(t.down)
  $('#d-up').textContent = fmtSpeed(t.up)
  $('#d-vol').textContent = t.size ? fmtSize(t.size * t.progress / 100) + ' / ' + fmtSize(t.size) : '—'
  $('#d-peers').textContent = t.total ? t.peers + ' / ' + t.total : t.peers + (api ? ' подключено' : '')
  $('#d-eta').textContent = fmtEta(t)
}

const cv = $('#chart')
function drawChart () {
  if (!cv.offsetParent) return
  const dpr = window.devicePixelRatio || 1
  const w = cv.clientWidth
  const h = cv.clientHeight
  if (!w || !h) return
  cv.width = w * dpr
  cv.height = h * dpr
  const ctx = cv.getContext('2d')
  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, w, h)
  const cs = getComputedStyle(document.documentElement)
  const accent = cs.getPropertyValue('--accent').trim() || '#7c5cff'
  const faint = cs.getPropertyValue('--faint').trim() || '#666'
  ctx.strokeStyle = cs.getPropertyValue('--line').trim()
  ctx.lineWidth = 1
  for (let i = 1; i < 4; i++) {
    const y = Math.round(h * i / 4) + 0.5
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke()
  }
  const t = byId(selected)
  if (!t) return
  const hh = histOf(t.id)
  const top = 26
  const bottom = h - 4
  const max = Math.max(1, ...hh.hd, ...hh.hu) * 1.15
  const pts = arr => arr.map((v, i) => [i / (HIST - 1) * w, bottom - (v / max) * (bottom - top)])
  function path (p) {
    ctx.moveTo(p[0][0], p[0][1])
    for (let i = 1; i < p.length; i++) {
      const mx = (p[i - 1][0] + p[i][0]) / 2
      const my = (p[i - 1][1] + p[i][1]) / 2
      ctx.quadraticCurveTo(p[i - 1][0], p[i - 1][1], mx, my)
    }
    ctx.lineTo(p[p.length - 1][0], p[p.length - 1][1])
  }
  function series (arr, color, area) {
    const p = pts(arr)
    if (area) {
      const g = ctx.createLinearGradient(0, top, 0, bottom)
      g.addColorStop(0, color + '55'); g.addColorStop(1, color + '00')
      ctx.beginPath(); path(p); ctx.lineTo(w, bottom); ctx.lineTo(0, bottom); ctx.closePath()
      ctx.fillStyle = g; ctx.fill()
    }
    ctx.beginPath(); path(p)
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke()
  }
  series(hh.hu, faint, false)
  series(hh.hd, accent.length === 7 ? accent : '#7c5cff', true)
}
window.addEventListener('resize', drawChart)

/* =====================================================================
   Обновления от движка (Electron)
   ===================================================================== */
function onUpdate (list) {
  const before = new Set(torrents.map(t => String(t.id)))
  torrents = list
  const now = new Set()
  for (const t of torrents) { pushHist(t); now.add(String(t.id)) }
  for (const id of hist.keys()) if (!now.has(String(id))) hist.delete(id)
  if (selected != null && !byId(selected)) selected = null
  if (selected == null && torrents.length) selected = torrents[0].id
  const same = before.size === now.size && [...now].every(id => before.has(id))
  if (same) { updateRows(); renderCounts() } else renderList()
  updateDetails()
  drawChart()
}

/* =====================================================================
   Настройки
   ===================================================================== */
// Какие настройки уже работают. Остальные помечаются «Скоро».
const LIVE_KEYS = new Set([
  'path', 'limDlOn', 'limDl', 'limUlOn', 'limUl', 'maxDl', 'maxSeed', 'copyOn', 'copyPath',
  'autoStart', 'delTorrent', 'strategy', 'queueOn', 'keepSeed', 'ratioOn', 'ratio',
  'seedTimeOn', 'seedTime', 'limitAction',
  'port', 'randPort', 'upnp', 'utp', 'connPer', 'slots', 'trkOn', 'trackers',
  'theme', 'scale', 'compact', 'anim', 'details', 'zebra', 'col_size', 'col_speed', 'col_eta', 'units',
  'startMin', 'closeToTray', 'trayIcon', 'titleSpeed', 'onTop', 'confirmDel', 'confirmExit',
  'n_done', 'n_err', 'n_added', 'n_limit', 'n_sys', 'n_taskbar', 'n_minOnly', 'n_sound', 'n_tone',
  'dndOn', 'dndFrom', 'dndTo',
  'dht', 'pex', 'lsd', 'enc', 'blOn', 'blPath', 'blUrl',
  'autostart', 'noSleep'
])
const LIVE_ACTS = new Set(['pick', 'rand-port', 'beep', 'clear-history', 'clear-done', 'assoc-magnet', 'open-data', 'export', 'import', 'reset'])
// В демо-режиме (без Electron) часть настроек не влияет ни на что
const ELECTRON_ONLY = new Set(['pick', 'assoc-magnet', 'open-data'])

function setDeps (el, on) {
  (el.dataset.dep || '').split(',').filter(Boolean).forEach(id => {
    const d = document.getElementById(id)
    if (d) d.classList.toggle('off', !on)
  })
}

function applyTheme (v) {
  const dark = v === 'system' ? !matchMedia('(prefers-color-scheme: light)').matches : v !== 'light'
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  drawChart()
}
matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => { if (S.theme === 'system') applyTheme('system') })

const COLW = { name: 'minmax(160px,1fr)', size: '96px', prog: '170px', speed: '150px', eta: '100px', act: '76px' }
function applyCols () {
  const keys = ['name', 'size', 'prog', 'speed', 'eta', 'act']
  const vis = keys.filter(k => !(['size', 'speed', 'eta'].includes(k) && S['col_' + k] === false))
  $('.table').style.setProperty('--cols', vis.map(k => COLW[k]).join(' '))
  keys.forEach(k => document.body.classList.toggle('hide-' + k, !vis.includes(k)))
}

function applySetting (k) {
  switch (k) {
    case 'theme': applyTheme(S.theme); break
    case 'scale':
      document.documentElement.style.setProperty('--zoom', (Number(S.scale) || 100) / 100)
      setTimeout(drawChart, 60)
      break
    case 'compact': document.body.classList.toggle('compact', !!S.compact); break
    case 'anim': document.body.classList.toggle('no-anim', S.anim === false); break
    case 'zebra': document.body.classList.toggle('zebra', !!S.zebra); break
    case 'details': document.body.classList.toggle('no-details', S.details === false); setTimeout(drawChart, 60); break
    case 'units': updateRows(); updateDetails(); break
    case 'col_size': case 'col_speed': case 'col_eta': applyCols(); break
  }
}

function setAccent (c) {
  document.documentElement.style.setProperty('--accent', c)
  $$('#swatches .sw').forEach(s => s.classList.toggle('on', s.dataset.c === c))
  store.set('accent', c)
  drawChart()
}

function bindSettings () {
  $$('[data-k]').forEach(el => {
    const k = el.dataset.k
    if (el.classList.contains('toggle')) {
      const on = !!store.get(k, el.classList.contains('on'))
      el.classList.toggle('on', on)
      S[k] = on
      setDeps(el, on)
      el.addEventListener('click', () => {
        const v = !el.classList.contains('on')
        el.classList.toggle('on', v)
        S[k] = v
        setDeps(el, v)
        store.set(k, v)
        applySetting(k)
      })
    } else {
      const saved = store.get(k, null)
      if (saved !== null && saved !== undefined) {
        // у select значение применяем, только если такой пункт существует
        if (el.tagName !== 'SELECT' || [...el.options].some(o => o.value === String(saved))) el.value = saved
      }
      S[k] = el.value
      el.addEventListener('change', () => { S[k] = el.value; store.set(k, el.value); applySetting(k) })
    }
  })
  $$('.stepper').forEach(s => {
    const inp = $('input', s)
    $$('.arrows button', s).forEach(b => b.addEventListener('click', () => {
      const step = Number(inp.step) || 1
      const min = inp.min !== '' ? Number(inp.min) : -Infinity
      const max = inp.max !== '' ? Number(inp.max) : Infinity
      const next = Math.min(max, Math.max(min, (Number(inp.value) || 0) + step * Number(b.dataset.dir)))
      inp.value = +next.toFixed(2)
      inp.dispatchEvent(new Event('change', { bubbles: true }))
    }))
  })
}

// Отмечаем «Скоро» там, где настройка пока ничего не делает
function markSoon () {
  $$('#cards .set').forEach(row => {
    const keys = $$('[data-k]', row).map(e => e.dataset.k)
    const acts = $$('[data-act]', row).map(e => e.dataset.act)
    const live = keys.some(k => LIVE_KEYS.has(k)) || acts.some(a => LIVE_ACTS.has(a)) || !!row.querySelector('#swatches')
    if (live) return
    row.classList.add('soon')
    const lab = $('.lab', row)
    if (!lab) return
    const chip = document.createElement('span')
    chip.className = 'soon-chip'
    chip.textContent = 'Скоро'
    const small = $('small', lab)
    if (small) lab.insertBefore(chip, small)
    else lab.appendChild(chip)
  })
}

/* папки по умолчанию рядом с основной папкой загрузок */
function fillDefaultFolders (platform) {
  const base = String(store.get('path', '') || '')
  const added = {}
  if (!base) return added
  const sep = platform === 'win32' ? '\\' : '/'
  const join = name => base.replace(/[\\/]+$/, '') + sep + name
  const defaults = { incPath: join('Incomplete'), movePath: join('Completed'), copyPath: join('Torrents') }
  for (const [k, v] of Object.entries(defaults)) {
    if (!(k in store.cache)) { store.cache[k] = v; added[k] = v }
  }
  return added
}

/* кнопки внутри настроек */
function beep () {
  try {
    const A = window.AudioContext || window.webkitAudioContext
    const c = new A()
    const o = c.createOscillator()
    const g = c.createGain()
    o.type = 'sine'
    o.frequency.value = Number(S.n_tone) || 880
    g.gain.setValueAtTime(0.0001, c.currentTime)
    g.gain.exponentialRampToValueAtTime(0.15, c.currentTime + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.45)
    o.connect(g); g.connect(c.destination)
    o.start(); o.stop(c.currentTime + 0.5)
    setTimeout(() => c.close(), 800)
  } catch { toast('Звук недоступен') }
}

const cards = $('#cards')
cards.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]')
  if (!b) return
  const act = b.dataset.act
  if (!api && ELECTRON_ONLY.has(act)) { toast('Эта функция работает в приложении, не в браузере'); return }
  switch (act) {
    case 'pick': {
      const input = $('input', b.parentElement)
      const p = input.dataset.k === 'blPath' ? await api.dialog.file() : await api.dialog.folder()
      if (p) { input.value = p; input.dispatchEvent(new Event('change', { bubbles: true })) }
      break
    }
    case 'rand-port': {
      const p = $('#s-port')
      p.value = 49152 + Math.floor(Math.random() * 16000)
      p.dispatchEvent(new Event('change', { bubbles: true }))
      break
    }
    case 'beep': beep(); break
    case 'clear-history': query = ''; $('#q').value = ''; renderList(); toast('История поиска очищена'); break
    case 'clear-done': {
      if (api) { const n = await api.torrents.clearCompleted(); toast(n ? 'Завершённые торренты убраны из списка' : 'Нет завершённых торрентов') } else demo.menu('clear-done')
      break
    }
    case 'assoc-magnet': toast((await api.app.assocMagnet()) ? 'manytorrent назначен для magnet-ссылок' : 'Не удалось назначить приложение'); break
    case 'open-data': api.app.openData(); break
    case 'export': {
      try {
        const blob = new Blob([JSON.stringify({ app: 'manytorrent', version: '1.0.0', settings: store.all() }, null, 2)], { type: 'application/json' })
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = 'manytorrent-settings.json'
        document.body.appendChild(a); a.click(); a.remove()
        setTimeout(() => URL.revokeObjectURL(a.href), 1000)
        toast('Настройки сохранены в файл')
      } catch { toast('Не удалось сохранить файл') }
      break
    }
    case 'import': $('#imp').click(); break
    default: toast('Эта функция появится в одной из следующих версий'); break
    case 'reset':
      await store.reset()
      toast('Настройки сброшены')
      setTimeout(() => location.reload(), 500)
      break
  }
})
$('#imp').addEventListener('change', e => {
  const f = e.target.files[0]
  if (!f) return
  const r = new FileReader()
  r.onload = async () => {
    try {
      const data = JSON.parse(r.result)
      const s = data.settings
      if (!s || typeof s !== 'object') throw new Error('bad')
      await store.setMany(s)
      toast('Настройки импортированы')
      setTimeout(() => location.reload(), 500)
    } catch { toast('Не удалось прочитать файл настроек') }
  }
  r.readAsText(f)
  e.target.value = ''
})
$('#swatches').addEventListener('click', e => { const b = e.target.closest('.sw'); if (b) setAccent(b.dataset.c) })

/* поиск по настройкам */
$('#s-q').addEventListener('input', e => {
  const q = e.target.value.trim().toLowerCase()
  let any = false
  $$('.sec', cards).forEach(sec => {
    let secAny = false
    $$('.card', sec).forEach(card => {
      let cardAny = false
      const title = $('h2', card).textContent.toLowerCase()
      $$('.set', card).forEach(r => {
        const hit = !q || title.includes(q) || r.textContent.toLowerCase().includes(q)
        r.classList.toggle('hid', !hit)
        if (hit) cardAny = true
      })
      card.classList.toggle('hid', !cardAny)
      if (cardAny) secAny = true
    })
    sec.classList.toggle('hid', !secAny)
    if (secAny) any = true
  })
  $('#s-empty').classList.toggle('hid', any)
})

/* навигация по разделам */
$$('#subnav button').forEach(b => b.addEventListener('click', () => {
  $('#s-q').value = ''
  $('#s-q').dispatchEvent(new Event('input'))
  $$('#subnav button').forEach(x => x.classList.toggle('active', x === b))
  const el = document.getElementById(b.dataset.sec)
  cards.scrollTo({ top: el.offsetTop - cards.offsetTop, behavior: 'smooth' })
}))
cards.addEventListener('scroll', () => {
  const secs = $$('.sec:not(.hid)', cards)
  if (!secs.length) return
  let cur = secs[0]
  const atEnd = cards.scrollTop + cards.clientHeight >= cards.scrollHeight - 4
  if (atEnd) cur = secs[secs.length - 1]
  else secs.forEach(s => { if (s.offsetTop - cards.offsetTop - 30 <= cards.scrollTop) cur = s })
  $$('#subnav button').forEach(x => x.classList.toggle('active', x.dataset.sec === cur.id))
})

/* =====================================================================
   Окно и уведомления в интерфейсе
   ===================================================================== */
$('#w-min').addEventListener('click', () => api?.minimize())
$('#w-max').addEventListener('click', () => api?.toggleMaximize())
$('#w-close').addEventListener('click', () => api?.close())

let toastTimer
function toast (msg) {
  const t = $('#toast')
  t.textContent = msg
  t.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000)
}

/* =====================================================================
   Демо-режим (только в браузере, без Electron)
   ===================================================================== */
const demo = (() => {
  let nextId = 1
  const mk = (name, size, progress, state, base) => ({ id: 'demo' + nextId++, name, size, progress, state, base, down: 0, up: 0, peers: 0, total: 0, eta: null })
  return {
    init () {
      torrents = [
        mk('Debian 12 DVD (amd64)', 3.7 * GB, 42.7, 'downloading', 12.8 * MB),
        mk('Ubuntu 24.04 Desktop', 5.8 * GB, 100, 'seeding', 5.1 * MB),
        mk('Sintel 4K Open Movie', 2.1 * GB, 0, 'paused', 0)
      ]
      torrents[0].total = 1867; torrents[0].peers = 452
      torrents[1].total = 214; torrents[1].peers = 38
      selected = torrents[0].id
      setInterval(() => this.tick(), 1000)
    },
    tick () {
      torrents.forEach(t => {
        if (t.state === 'downloading') {
          t.down = t.base * (0.85 + Math.random() * 0.3)
          t.up = Math.random() * 40 * KB
          t.progress = Math.min(100, t.progress + (t.down / t.size) * 100)
          if (t.progress >= 100) { t.progress = 100; t.state = 'seeding'; t.down = 0 }
        } else if (t.state === 'seeding') {
          t.down = 0; t.up = (t.base || 3 * MB) * (0.8 + Math.random() * 0.4) * 0.9
        } else { t.down = 0; t.up = 0 }
        pushHist(t)
      })
      updateRows(); renderCounts(); updateDetails(); drawChart()
    },
    toggle (t) {
      if (t.state === 'downloading') t.state = 'paused'
      else if (t.state === 'seeding') t.state = 'done'
      else if (t.state === 'paused') t.state = t.progress >= 100 ? 'seeding' : 'downloading'
      else if (t.state === 'done') t.state = 'seeding'
      if (t.state === 'paused' || t.state === 'done') { t.down = 0; t.up = 0 }
      renderList(); updateDetails()
    },
    remove (id) {
      torrents = torrents.filter(t => String(t.id) !== String(id))
      if (String(selected) === String(id)) selected = torrents.length ? torrents[0].id : null
      renderList(); updateDetails(); drawChart()
    },
    add (name) {
      const t = mk(name, (0.5 + Math.random() * 7) * GB, 0, 'downloading', (2 + Math.random() * 10) * MB)
      t.total = 200 + Math.floor(Math.random() * 1500); t.peers = 5 + Math.floor(Math.random() * 40)
      torrents.unshift(t); selected = t.id
      renderList(); updateDetails(); drawChart()
      return { ok: true, id: t.id, name }
    },
    menu (m) {
      if (m === 'resume-all') torrents.forEach(t => { if (t.state === 'paused') t.state = t.progress >= 100 ? 'seeding' : 'downloading' })
      if (m === 'pause-all') torrents.forEach(t => { if (t.state === 'downloading' || t.state === 'seeding') { t.state = 'paused'; t.down = 0; t.up = 0 } })
      if (m === 'clear-done') torrents = torrents.filter(t => t.progress < 100)
      if (!byId(selected)) selected = torrents.length ? torrents[0].id : null
      renderList(); updateDetails(); drawChart()
    }
  }
})()

/* =====================================================================
   Запуск
   ===================================================================== */
async function boot () {
  await store.load()
  let platform = 'browser'
  if (api) {
    const info = await api.app.info()
    platform = info.platform
    $('#ver').textContent = 'v' + info.version
    $('#ver2').textContent = 'v' + info.version
  }
  const folderDefaults = fillDefaultFolders(platform)
  const unknownKeys = $$('[data-k]').map(el => el.dataset.k).filter(k => !(k in store.cache))
  bindSettings()
  markSoon()
  const savedAccent = store.get('accent', '#7c5cff')
  setAccent(savedAccent)
  ;['theme', 'scale', 'compact', 'anim', 'zebra', 'details', 'col_size', 'col_speed', 'col_eta'].forEach(applySetting)

  if (api) {
    // main должен знать значения по умолчанию из интерфейса, поэтому отправляем недостающие
    const fresh = { ...folderDefaults }
    for (const k of unknownKeys) if (!(k in fresh)) fresh[k] = S[k]
    if (Object.keys(fresh).length) await store.setMany(fresh)

    torrents = await api.torrents.list()
    torrents.forEach(pushHist)
    selected = torrents.length ? torrents[0].id : null
    api.on.update(onUpdate)
    api.on.toast(toast)
    api.on.beep(beep)
  } else {
    demo.init()
  }
  renderList()
  updateDetails()
  requestAnimationFrame(drawChart)
}
boot()
})()
