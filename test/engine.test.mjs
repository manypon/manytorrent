// Тест движка на настоящей передаче данных: локальный сидер раздаёт файл,
// Engine скачивает его по loopback. Интернет не нужен.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import { Engine } from '../src/main/engine.js'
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
