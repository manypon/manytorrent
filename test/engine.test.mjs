// Тест движка на настоящей передаче данных: локальный сидер раздаёт файл,
// Engine скачивает его по loopback. Интернет не нужен.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import { Engine, peerBudget } from '../src/main/engine.js'
import { DEFAULTS } from '../src/main/settings.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-test-'))
const dlDir = path.join(tmp, 'downloads')
const stateFile = path.join(tmp, 'state.json')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor (fn, { timeout = 30000, label = 'условие' } = {}) {
  const start = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - start > timeout) throw new Error(`Не дождались: ${label}`)
    await sleep(100)
  }
}

let seeder
let bigData, bigFile, bigPort
let smallData, smallFile
const sha = buf => crypto.createHash('sha1').update(buf).digest('hex')

// Настройки для теста: без DHT, LSD, UPnP и uTP, чтобы всё шло по loopback
const settings = {
  ...DEFAULTS,
  path: dlDir,
  dht: false, lsd: false, upnp: false, utp: false,
  limDlOn: true, limDl: 1024
}
const clientOpts = { tracker: false }
const getSettings = () => settings

function makeEngine (t) {
  const engine = new Engine({ stateFile, getSettings, clientOpts, tickMs: 200 })
  t.after(() => engine.destroy())
  return engine
}

function seedBuffer (data, name) {
  return new Promise(resolve => {
    seeder.seed(data, { name }, torrent => resolve(torrent))
  })
}

before(async () => {
  fs.mkdirSync(dlDir, { recursive: true })
  seeder = new WebTorrent({ dht: false, lsd: false, tracker: false, natUpnp: false, natPmp: false, utp: false })
  await new Promise(resolve => (seeder.listening ? resolve() : seeder.once('listening', resolve)))
  bigData = crypto.randomBytes(8 * 1024 * 1024)
  smallData = crypto.randomBytes(1024 * 1024)
  const big = await seedBuffer(bigData, 'big.bin')
  const small = await seedBuffer(smallData, 'small.bin')
  bigFile = Buffer.from(big.torrentFile)
  smallFile = Buffer.from(small.torrentFile)
  bigPort = seeder.address().port
})

after(async () => {
  await new Promise(resolve => seeder.destroy(() => resolve()))
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('профиль сети: бюджет соединений и ручные настройки', () => {
  assert.equal(peerBudget({ netProfile: 'domru' }, 1), 150)
  assert.equal(peerBudget({ netProfile: 'domru' }, 3), 100)
  assert.equal(peerBudget({ netProfile: 'domru' }, 6), 50)
  assert.equal(peerBudget({ connPer: 55, connAll: 40 }, 1), 40)
  assert.equal(peerBudget({ connPer: 55, connAll: 40 }, 8), 5)
  assert.equal(peerBudget({ connPer: 10000 }, 1), 500)
  assert.equal(peerBudget({ connPer: 'bad' }, 1), 55)
})

test('скачивание, пауза, возобновление и проверка данных', async t => {
  const engine = makeEngine(t)
  const done = []
  engine.on('done', t => done.push(t.id))
  await engine.init()

  const res = await engine.addTorrentFile(bigFile)
  assert.equal(res.ok, true)
  assert.equal(res.name, 'big.bin')
  const id = res.id
  engine.addPeer(id, `127.0.0.1:${bigPort}`)

  const item = () => engine.list().find(t => t.id === id)
  await waitFor(() => item().state === 'downloading' && item().progress > 8, { label: 'начало загрузки' })
  assert.ok(item().down > 0, 'скорость загрузки больше нуля')

  // пауза: прогресс не должен расти
  engine.pause(id)
  await sleep(300)
  assert.equal(item().state, 'paused')
  assert.equal(item().down, 0)
  const frozen = item().progress
  assert.ok(frozen > 0 && frozen < 100, `частичный прогресс сохранён (${frozen.toFixed(1)}%)`)
  await sleep(1500)
  assert.ok(Math.abs(item().progress - frozen) < 0.5, 'во время паузы данные не качаются')

  // возобновление
  engine.resume(id)
  engine.addPeer(id, `127.0.0.1:${bigPort}`)
  await waitFor(() => item().state === 'seeding', { timeout: 60000, label: 'завершение загрузки' })
  assert.equal(Math.round(item().progress), 100)
  assert.equal(done.length, 1, 'событие done сработало один раз')

  const file = path.join(dlDir, 'big.bin')
  assert.equal(sha(fs.readFileSync(file)), sha(bigData), 'содержимое файла совпадает с оригиналом')

  await engine.destroy()
})

test('список переживает перезапуск, завершённый торрент снова раздаётся', async t => {
  const engine = makeEngine(t)
  const done = []
  engine.on('done', t => done.push(t.id))
  await engine.init()

  const list = engine.list()
  assert.equal(list.length, 1)
  assert.equal(list[0].name, 'big.bin')
  assert.equal(Math.round(list[0].progress), 100)
  await waitFor(() => engine.list()[0].state === 'seeding', { label: 'раздача после перезапуска' })
  await sleep(500)
  assert.equal(done.length, 0, 'повторного уведомления о завершении нет')

  // дубликат и некорректные данные
  const dup = await engine.addTorrentFile(bigFile)
  assert.equal(dup.duplicate, true)
  assert.equal((await engine.addMagnet('это не magnet')).ok, false)
  assert.equal((await engine.addTorrentFile(Buffer.from('мусор'))).ok, false)

  // удаление вместе с файлами
  const file = path.join(dlDir, 'big.bin')
  assert.ok(fs.existsSync(file))
  await engine.remove(list[0].id, { deleteFiles: true })
  assert.equal(engine.list().length, 0)
  assert.ok(!fs.existsSync(file), 'файл удалён с диска')

  await engine.destroy()
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(saved.torrents.length, 0, 'удаление записано в файл состояния')
})

test('очередь: при лимите в 1 загрузку второй торрент ждёт', async t => {
  settings.maxDl = 1
  const engine = makeEngine(t)
  await engine.init()

  const a = await engine.addTorrentFile(bigFile)
  const b = await engine.addTorrentFile(smallFile)
  const get = id => engine.list().find(t => t.id === id)
  engine.addPeer(a.id, `127.0.0.1:${bigPort}`)
  await waitFor(() => get(a.id).state === 'downloading', { label: 'первый качается' })
  assert.equal(get(b.id).state, 'queued', 'второй стоит в очереди')

  // пауза первого освобождает слот
  engine.pause(a.id)
  await waitFor(() => get(b.id).state === 'downloading' || get(b.id).state === 'metadata', { label: 'очередь сдвинулась' })
  engine.addPeer(b.id, `127.0.0.1:${bigPort}`)
  await waitFor(() => get(b.id).state === 'seeding', { timeout: 30000, label: 'второй скачан' })
  assert.equal(sha(fs.readFileSync(path.join(dlDir, 'small.bin'))), sha(smallData))

  await engine.remove(a.id, { deleteFiles: true })
  await engine.remove(b.id, { deleteFiles: true })
  await engine.destroy()
})

test('остановка раздачи по достижении лимита времени', async t => {
  settings.maxDl = 5
  settings.limDlOn = false
  settings.seedTimeOn = true
  settings.seedTime = 0.01 // 0,6 секунды
  settings.limitAction = 'stop'
  const engine = makeEngine(t)
  const limits = []
  engine.on('limit', t => limits.push(t.id))
  await engine.init()

  const r = await engine.addTorrentFile(smallFile)
  engine.addPeer(r.id, `127.0.0.1:${bigPort}`)
  const get = () => engine.list().find(t => t.id === r.id)
  await waitFor(() => get().state === 'done', { timeout: 30000, label: 'раздача остановлена по лимиту' })
  assert.equal(limits.length, 1)
  assert.equal(Math.round(get().progress), 100)

  // ручное возобновление снова запускает раздачу
  settings.seedTimeOn = false
  engine.resume(r.id)
  await waitFor(() => get().state === 'seeding', { label: 'раздача возобновлена' })

  await engine.remove(r.id, { deleteFiles: true })
  await engine.destroy()
})

test('окно добавления: свой путь, выбор файлов, отмена, magnet с метаданными', async t => {
  const a = crypto.randomBytes(512 * 1024)
  const b = crypto.randomBytes(512 * 1024)
  const c = crypto.randomBytes(512 * 1024)
  a.name = 'a.bin'; b.name = 'b.bin'; c.name = 'c.bin'
  const multi = await new Promise(resolve => seeder.seed([a, b, c], { name: 'pack' }, resolve))
  const multiFile = Buffer.from(multi.torrentFile)
  const port = seeder.address().port

  const customDir = path.join(tmp, 'custom', 'nested')
  const engine = new Engine({ stateFile: path.join(tmp, 'state2.json'), getSettings, clientOpts, tickMs: 200 })
  t.after(() => engine.destroy())
  await engine.init()

  // предпросмотр .torrent: файлы видны, ничего ещё не добавлено
  const pre = await engine.prepareFile(multiFile)
  assert.equal(pre.ok, true)
  assert.equal(pre.name, 'pack')
  assert.equal(pre.files.length, 3)
  assert.equal(pre.size, 3 * 512 * 1024)
  assert.equal(engine.list().length, 0, 'до подтверждения в списке пусто')

  // отмена
  assert.equal(await engine.cancelPending(pre.id), true)
  assert.equal((await engine.confirm(pre.id, {})).ok, false, 'после отмены подтвердить нельзя')

  // нужно выбрать хотя бы один файл
  const pre2 = await engine.prepareFile(multiFile)
  assert.equal((await engine.confirm(pre2.id, { path: customDir, selected: [] })).ok, false)

  // выбираем только a и c в своей папке
  const idxA = pre2.files.findIndex(f => f.path.endsWith('a.bin'))
  const idxC = pre2.files.findIndex(f => f.path.endsWith('c.bin'))
  const res = await engine.confirm(pre2.id, { path: customDir, selected: [idxA, idxC] })
  assert.equal(res.ok, true)
  const item = () => engine.list().find(x => x.id === res.id)
  assert.equal(item().size, 2 * 512 * 1024, 'размер считается по выбранным файлам')
  assert.equal(item().path, customDir)
  engine.addPeer(res.id, `127.0.0.1:${port}`)
  await waitFor(() => item().state === 'seeding', { timeout: 60000, label: 'завершение частичной загрузки' })
  assert.equal(Math.round(item().progress), 100)
  const root = path.join(customDir, 'pack')
  assert.equal(sha(fs.readFileSync(path.join(root, 'a.bin'))), sha(a))
  assert.equal(sha(fs.readFileSync(path.join(root, 'c.bin'))), sha(c))
  assert.equal(fs.existsSync(path.join(root, 'b.bin')), false, 'снятый файл не скачан')

  // дубликат
  assert.equal((await engine.prepareFile(multiFile)).duplicate, true)

  // magnet: метаданные приходят событием, без добавления в список
  const small = await new Promise(resolve => seeder.seed(crypto.randomBytes(256 * 1024), { name: 'm.bin' }, resolve))
  const magnet = `${small.magnetURI}&x.pe=127.0.0.1:${port}`
  const metas = []
  engine.on('pending-meta', m => metas.push(m))
  const mp = await engine.prepareMagnet(magnet)
  assert.equal(mp.ok, true)
  assert.equal(mp.hasMeta, false)
  await waitFor(() => metas.length, { label: 'метаданные magnet' })
  assert.equal(metas[0].files[0].length, 256 * 1024)
  assert.equal(engine.list().length, 1, 'magnet в списке до подтверждения не появился')
  const dir2 = path.join(tmp, 'custom2')
  const r2 = await engine.confirm(mp.id, { path: dir2, selected: [0], start: true })
  assert.equal(r2.ok, true)
  engine.addPeer(r2.id, `127.0.0.1:${port}`)
  await waitFor(() => engine.list().find(x => x.id === r2.id)?.state === 'seeding', { timeout: 60000, label: 'magnet загружен' })
  assert.ok(fs.existsSync(path.join(dir2, 'm.bin')))

  await engine.destroy()
})

test('планировщик скорости: окна по времени, ночь и дни недели', async () => {
  const { scheduleActive } = await import('../src/main/engine.js')
  const s = { schedOn: true, schFrom: '23:00', schTo: '07:00', schDays: 'work' }
  assert.equal(scheduleActive({ ...s, schedOn: false }, new Date(2026, 11, 14, 23, 30)), false, 'выключен')
  assert.equal(scheduleActive(s, new Date(2026, 11, 14, 23, 30)), true, 'пн 23:30')
  assert.equal(scheduleActive(s, new Date(2026, 11, 14, 12, 0)), false, 'пн днём вне окна')
  assert.equal(scheduleActive(s, new Date(2026, 11, 12, 12, 0)), false, 'сб днём')
  assert.equal(scheduleActive(s, new Date(2026, 11, 12, 2, 0)), true, 'сб 02:00 это ночь пятницы')
  assert.equal(scheduleActive(s, new Date(2026, 11, 13, 2, 0)), false, 'вс 02:00 это ночь субботы')
  assert.equal(scheduleActive({ ...s, schDays: 'weekend' }, new Date(2026, 11, 12, 23, 30)), true, 'сб 23:30 по выходным')
  assert.equal(scheduleActive({ ...s, schDays: 'all' }, new Date(2026, 11, 13, 6, 59)), true)
})

test('подпапка, перенос завершённых, действие после всех загрузок, список торрентов', async t => {
  const data = crypto.randomBytes(300 * 1024)
  const seed = await seedBuffer(data, 'moved.bin')
  const port = seeder.address().port
  const moveDir = path.join(tmp, 'completed')
  const saved = { ...settings }
  t.after(() => { for (const k of Object.keys(settings)) if (!(k in saved)) delete settings[k]; Object.assign(settings, saved) })
  Object.assign(settings, { subfolder: true, moveOn: true, movePath: moveDir, limDlOn: false })

  const engine = new Engine({ stateFile: path.join(tmp, 'state3.json'), getSettings, clientOpts, tickMs: 200 })
  t.after(() => engine.destroy())
  await engine.init()
  let allDone = 0
  engine.on('all-done', () => allDone++)
  const res = await engine.addTorrentFile(Buffer.from(seed.torrentFile), { path: path.join(tmp, 'sub-base') })
  assert.equal(res.ok, true)
  const item = () => engine.list().find(x => x.id === res.id)
  assert.equal(item().path, path.join(tmp, 'sub-base', 'moved'), 'одиночный файл лёг в подпапку')
  engine.addPeer(res.id, `127.0.0.1:${port}`)
  await waitFor(() => item().path === moveDir && item().state === 'seeding', { timeout: 60000, label: 'перенос после завершения' })
  assert.equal(sha(fs.readFileSync(path.join(moveDir, 'moved.bin'))), sha(data))
  assert.equal(fs.existsSync(path.join(tmp, 'sub-base', 'moved', 'moved.bin')), false, 'из старой папки файл ушёл')
  assert.equal(allDone, 1, 'событие «все загрузки завершены»')
  await engine.destroy()

  // список торрентов не восстанавливается, если «помнить список» выключено
  settings.keepList = false
  const again = new Engine({ stateFile: path.join(tmp, 'state3.json'), getSettings, clientOpts, tickMs: 200 })
  t.after(() => again.destroy())
  await again.init()
  assert.equal(again.list().length, 0)
})

/** Минимальный SOCKS5-сервер без авторизации, считает проксированные соединения */
async function startSocks () {
  const net = await import('node:net')
  const state = { connections: 0, targets: [] }
  const server = net.createServer(client => {
    client.on('error', () => {})
    client.once('data', () => {
      client.write(Buffer.from([5, 0]))
      client.once('data', req => {
        let host
        let off
        if (req[3] === 1) { host = [...req.subarray(4, 8)].join('.'); off = 8 } else if (req[3] === 3) { host = req.subarray(5, 5 + req[4]).toString(); off = 5 + req[4] } else { client.destroy(); return }
        const port = req.readUInt16BE(off)
        const up = net.connect(port, host, () => {
          state.connections++
          state.targets.push(`${host}:${port}`)
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          client.pipe(up)
          up.pipe(client)
        })
        up.on('error', () => client.destroy())
        client.on('close', () => up.destroy())
      })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, state, port: server.address().port }
}

test('прокси SOCKS5: трафик пира идёт через прокси', async t => {
  const data = crypto.randomBytes(400 * 1024)
  const seed = await seedBuffer(data, 'proxied.bin')
  const sp = await startSocks()
  t.after(() => sp.server.close())
  const saved = { ...settings }
  t.after(() => { for (const k of Object.keys(settings)) if (!(k in saved)) delete settings[k]; Object.assign(settings, saved) })
  Object.assign(settings, { proxy: 'socks5', pxHost: '127.0.0.1', pxPort: sp.port, pxAuth: false, limDlOn: false })

  const engine = new Engine({ stateFile: path.join(tmp, 'state-proxy.json'), getSettings, clientOpts, tickMs: 200, proxyBypassLocal: false })
  t.after(() => engine.destroy())
  await engine.init()
  const res = await engine.addTorrentFile(Buffer.from(seed.torrentFile), { path: path.join(tmp, 'proxy-dl') })
  engine.addPeer(res.id, `127.0.0.1:${seeder.address().port}`)
  await waitFor(() => engine.list().find(x => x.id === res.id)?.state === 'seeding', { timeout: 60000, label: 'загрузка через прокси' })
  assert.ok(sp.state.connections >= 1, 'соединение прошло через прокси')
  assert.ok(sp.state.targets.some(x => x.endsWith(`:${seeder.address().port}`)))
  assert.equal(sha(fs.readFileSync(path.join(tmp, 'proxy-dl', 'proxied.bin'))), sha(data))
  await engine.destroy()
  const { configureNetwork } = await import('../src/main/netpatch.js')
  configureNetwork({})
})

test('папка неполных и расширение .part', async t => {
  const data = crypto.randomBytes(1024 * 1024)
  const seed = await seedBuffer(data, 'partial.bin')
  const saved = { ...settings }
  t.after(() => { for (const k of Object.keys(settings)) if (!(k in saved)) delete settings[k]; Object.assign(settings, saved) })
  const inc = path.join(tmp, 'incomplete')
  const fin = path.join(tmp, 'final-dir')
  Object.assign(settings, { incOn: true, incPath: inc, partExt: true, limDlOn: true, limDl: 256 })

  const engine = new Engine({ stateFile: path.join(tmp, 'state-part.json'), getSettings, clientOpts, tickMs: 200 })
  t.after(() => engine.destroy())
  await engine.init()
  const res = await engine.addTorrentFile(Buffer.from(seed.torrentFile), { path: fin })
  const item = () => engine.list().find(x => x.id === res.id)
  assert.equal(item().path, inc, 'качается в папку неполных')
  engine.addPeer(res.id, `127.0.0.1:${seeder.address().port}`)
  await waitFor(() => fs.existsSync(path.join(inc, 'partial.bin.part')), { timeout: 30000, label: 'появился .part файл' })
  assert.equal(fs.existsSync(path.join(inc, 'partial.bin')), false, 'пока качается, имени без .part нет')
  settings.limDlOn = false
  engine.applySettings(new Set(['limDlOn']))
  await waitFor(() => item().state === 'seeding' && item().path === fin, { timeout: 60000, label: 'перенос готового' })
  assert.equal(sha(fs.readFileSync(path.join(fin, 'partial.bin'))), sha(data))
  assert.equal(fs.existsSync(path.join(fin, 'partial.bin.part')), false)
  assert.equal(fs.existsSync(path.join(inc, 'partial.bin.part')), false)
  await engine.destroy()
})

test('удалённое управление: пароль, защита от CSRF, команды', async t => {
  const { WebControl } = await import('../src/main/web.js')
  const engine = new Engine({ stateFile: path.join(tmp, 'state-web.json'), getSettings, clientOpts, tickMs: 200 })
  t.after(() => engine.destroy())
  await engine.init()
  const web = new WebControl({ engine })
  t.after(() => web.stop())
  await assert.rejects(web.start({ port: 0, user: 'admin', pass: '', host: '127.0.0.1' }), /пароль/)
  await web.start({ port: 0, user: 'admin', pass: 's3cret', host: '127.0.0.1' })
  const base = `http://127.0.0.1:${web.port}`
  const auth = { authorization: 'Basic ' + Buffer.from('admin:s3cret').toString('base64') }
  const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

  assert.equal((await fetch(base + '/api/torrents')).status, 401, 'без пароля нельзя')
  assert.equal((await fetch(base + '/api/torrents', { headers: { authorization: 'Basic ' + Buffer.from('admin:bad').toString('base64') } })).status, 401)
  assert.equal((await fetch(base + '/', { headers: auth })).status, 200)
  assert.equal((await post('/api/add', { magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40) })).status, 403, 'POST без X-Requested-With запрещён')

  const H = { 'x-requested-with': 'manytorrent' }
  assert.equal((await post('/api/add', { magnet: 'http://evil' }, H)).status, 400)
  const added = await (await post('/api/add', { magnet: 'magnet:?xt=urn:btih:' + 'b'.repeat(40) + '&dn=remote-test' }, H)).json()
  assert.equal(added.ok, true)
  let list = await (await fetch(base + '/api/torrents', { headers: auth })).json()
  assert.equal(list.torrents.length, 1)
  const id = list.torrents[0].id
  assert.equal((await post(`/api/torrent/${id}/pause`, {}, H)).status, 200)
  list = await (await fetch(base + '/api/torrents', { headers: auth })).json()
  assert.equal(list.torrents[0].state, 'paused')
  assert.equal((await post(`/api/torrent/${id}/remove`, {}, H)).status, 200)
  list = await (await fetch(base + '/api/torrents', { headers: auth })).json()
  assert.equal(list.torrents.length, 0)
  assert.equal((await post(`/api/torrent/${'c'.repeat(40)}/pause`, {}, H)).status, 404)
})

test('прокси HTTP CONNECT с логином и паролем', async t => {
  const net = await import('node:net')
  const data = crypto.randomBytes(200 * 1024)
  const seed = await seedBuffer(data, 'httpproxied.bin')
  const seen = { auth: null, target: null }
  const server = net.createServer(client => {
    client.on('error', () => {})
    client.once('data', req => {
      const text = req.toString()
      const m = text.match(/^CONNECT ([^ ]+):(\d+) HTTP/)
      seen.target = m && `${m[1]}:${m[2]}`
      seen.auth = (text.match(/Proxy-Authorization: Basic (\S+)/) || [])[1]
      const up = net.connect(Number(m[2]), m[1], () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n')
        client.pipe(up)
        up.pipe(client)
      })
      up.on('error', () => client.destroy())
      client.on('close', () => up.destroy())
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const saved = { ...settings }
  t.after(() => { for (const k of Object.keys(settings)) if (!(k in saved)) delete settings[k]; Object.assign(settings, saved) })
  Object.assign(settings, { proxy: 'http', pxHost: '127.0.0.1', pxPort: server.address().port, pxAuth: true, pxUser: 'user', pxPass: 'pa:ss', limDlOn: false })
  const engine = new Engine({ stateFile: path.join(tmp, 'state-httpproxy.json'), getSettings, clientOpts, tickMs: 200, proxyBypassLocal: false })
  t.after(() => engine.destroy())
  await engine.init()
  const res = await engine.addTorrentFile(Buffer.from(seed.torrentFile), { path: path.join(tmp, 'httpproxy-dl') })
  engine.addPeer(res.id, `127.0.0.1:${seeder.address().port}`)
  await waitFor(() => engine.list().find(x => x.id === res.id)?.state === 'seeding', { timeout: 60000, label: 'загрузка через HTTP-прокси' })
  assert.equal(Buffer.from(seen.auth, 'base64').toString(), 'user:pa:ss')
  assert.ok(seen.target.endsWith(`:${seeder.address().port}`))
  assert.equal(sha(fs.readFileSync(path.join(tmp, 'httpproxy-dl', 'httpproxied.bin'))), sha(data))
  await engine.destroy()
  const { configureNetwork } = await import('../src/main/netpatch.js')
  configureNetwork({})
})
