// Сквозной тест: запускает настоящий Electron, управляет интерфейсом через CDP.
// Запуск на сервере без экрана: xvfb-run -a node test/ui.test.mjs
// Скриншоты сохраняются в SHOT_DIR (по умолчанию во временную папку).
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')

const ROOT = path.resolve(import.meta.dirname, '..')
// MT_BIN: путь к собранному приложению (проверка упаковки); MT_DEFAULT_NET=1: не отключать DHT, uTP и UPnP
const BIN = process.env.MT_BIN
const ELECTRON = BIN || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron')
const SHOTS = process.env.SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mt-shots-'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ui-'))
const dataDir = path.join(tmp, 'data')
const dlDir = path.join(tmp, 'downloads')
const PORT = 9333
fs.mkdirSync(dataDir, { recursive: true })
fs.mkdirSync(dlDir, { recursive: true })
fs.mkdirSync(SHOTS, { recursive: true })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha = b => crypto.createHash('sha1').update(b).digest('hex')
const log = msg => console.log('  ' + msg)
let step = 0
const stage = name => console.log(`\n[${++step}] ${name}`)

// Настройки для теста: всё по loopback, закрытие окна завершает приложение
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
  path: dlDir,
  ...(process.env.MT_DEFAULT_NET ? {} : { dht: false, lsd: false, upnp: false, utp: false }),
  closeToTray: false, confirmExit: false, trayIcon: false, n_sys: false
}))

// Локальный сидер
const seeder = new WebTorrent({ dht: false, lsd: false, tracker: false, natUpnp: false, natPmp: false, utp: false })
await new Promise(resolve => (seeder.listening ? resolve() : seeder.once('listening', resolve)))
const payload = crypto.randomBytes(6 * 1024 * 1024)
const seeded = await new Promise(resolve => seeder.seed(payload, { name: 'ubuntu-test.iso' }, resolve))
const magnet = `${seeded.magnetURI}&x.pe=127.0.0.1:${seeder.address().port}`
const torrentBytes = Buffer.from(seeded.torrentFile)

let proc = null
let browser = null
const pageErrors = []

async function launch () {
  proc = spawn(ELECTRON, [...(BIN ? [] : ['.']), '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${PORT}`], {
    cwd: ROOT,
    env: { ...process.env, MANYTORRENT_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  proc.stderr.on('data', d => { const s = String(d); if (/error/i.test(s) && !/NODE_OPTION|dbus|gpu|vaapi|libva|gbm|egl|viz|sandbox/i.test(s)) log('[electron] ' + s.trim().slice(0, 200)) })
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break } catch {}
    await sleep(200)
  }
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
  let page
  for (let i = 0; i < 50 && !page; i++) {
    page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('index.html'))
    if (!page) await sleep(200)
  }
  assert.ok(page, 'окно приложения открылось')
  page.on('pageerror', e => pageErrors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error') pageErrors.push(m.text()) })
  await page.waitForSelector('#tbody')
  await page.waitForFunction(() => window.electronAPI && document.querySelector('#ver').textContent.startsWith('v'))
  return page
}

async function quit (page) {
  const exited = new Promise(resolve => proc.once('exit', resolve))
  await page.evaluate(() => window.electronAPI.close()).catch(() => {})
  await Promise.race([exited, sleep(15000)])
  await browser.close().catch(() => {})
  if (proc.exitCode === null) { proc.kill('SIGKILL'); throw new Error('Приложение не завершилось само') }
}

const rowText = (page, sel) => page.locator(`.row ${sel}`).first().innerText()

try {
  stage('Запуск приложения')
  let page = await launch()
  assert.equal(await page.evaluate(() => typeof window.electronAPI.torrents.addMagnet), 'function')
  assert.equal(await page.evaluate(() => typeof require), 'undefined', 'в странице нет Node (изоляция включена)')
  assert.match(await page.locator('#tbody .empty').innerText(), /Пока нет торрентов/)
  await page.screenshot({ path: path.join(SHOTS, '1-empty.png') })
  log('окно открылось, пустой список показывает подсказку')

  stage('Ошибочные данные')
  await page.click('#b-add')
  await page.fill('#magnet', 'это не magnet-ссылка')
  await page.click('#m-ok')
  await page.waitForSelector('#toast.show')
  assert.match(await page.locator('#toast').innerText(), /Некорректная/)
  assert.ok(await page.locator('#modal.open').count(), 'окно добавления осталось открытым при ошибке')
  log('некорректная ссылка отклонена с понятным сообщением')

  stage('Добавление magnet-ссылки и загрузка')
  await page.fill('#magnet', magnet)
  await page.click('#m-ok')
  await page.waitForSelector('.row')
  await page.waitForFunction(() => /100%/.test(document.querySelector('.row .pct')?.textContent || ''), null, { timeout: 60000 })
  await page.waitForFunction(() => /Раздаётся/.test(document.querySelector('.row .t-state')?.textContent || ''), null, { timeout: 15000 })
  assert.match(await rowText(page, '.t-name'), /ubuntu-test\.iso/)
  const file = path.join(dlDir, 'ubuntu-test.iso')
  assert.equal(sha(fs.readFileSync(file)), sha(payload), 'файл на диске совпадает с оригиналом')
  assert.match(await page.locator('#d-name').innerText(), /ubuntu-test/)
  await sleep(1000) // дать закончиться анимации полосы прогресса
  assert.equal(await page.evaluate(() => document.querySelector('.row .bar i').style.width), '100%')
  assert.ok(await page.evaluate(() => { const b = document.querySelector('.row .bar i'); return b.offsetWidth >= b.parentElement.offsetWidth - 1 }), 'полоса заполнена целиком')
  await page.screenshot({ path: path.join(SHOTS, '2-seeding.png') })
  log('6 МБ скачаны через интерфейс, хеш файла совпал, торрент раздаётся')

  stage('Остановка и запуск кнопкой в строке')
  await page.click('.row [data-act="toggle"]')
  await page.waitForFunction(() => /Завершён/.test(document.querySelector('.row .t-state')?.textContent || ''))
  await page.click('.row [data-act="toggle"]')
  await page.waitForFunction(() => /Раздаётся/.test(document.querySelector('.row .t-state')?.textContent || ''))
  log('остановка раздачи и возобновление работают')

  stage('Повторное добавление и .torrent через IPC')
  const dup = await page.evaluate(b64 => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
    return window.electronAPI.torrents.addFile('dup.torrent', bytes.buffer)
  }, torrentBytes.toString('base64'))
  assert.equal(dup.duplicate, true, 'дубликат распознан по хешу')
  log('дубликат распознан')

  stage('Настройки сохраняются в файл')
  await page.click('.nav-item[data-view="settings"]')
  await page.click('#subnav button[data-sec="sec-interface"]')
  await sleep(600)
  await page.click('button[data-k="zebra"]')
  await page.selectOption('select[data-k="strategy"]', 'sequential').catch(() => {})
  await page.fill('input[data-k="maxDl"]', '3')
  await page.dispatchEvent('input[data-k="maxDl"]', 'change')
  await sleep(900)
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
  assert.equal(saved.zebra, true)
  assert.equal(String(saved.maxDl), '3')
  assert.ok(await page.locator('.soon-chip').count() > 10, 'нереализованные опции помечены «Скоро»')
  await page.screenshot({ path: path.join(SHOTS, '3-settings.png') })
  await page.click('#subnav button[data-sec="sec-downloads"]')
  await sleep(700)
  await page.screenshot({ path: path.join(SHOTS, '4-settings-downloads.png') })
  log('значения записаны в settings.json, метки «Скоро» на месте')
  await page.click('.nav-item[data-filter="all"]')

  stage('Перезапуск: список торрентов сохраняется')
  await quit(page)
  assert.ok(fs.existsSync(path.join(dataDir, 'torrents.json')), 'файл состояния создан')
  page = await launch()
  await page.waitForSelector('.row')
  assert.match(await rowText(page, '.t-name'), /ubuntu-test\.iso/)
  await page.waitForFunction(() => /Раздаётся/.test(document.querySelector('.row .t-state')?.textContent || ''), null, { timeout: 30000 })
  assert.match(await rowText(page, '.pct'), /100%/)
  assert.equal(await page.evaluate(() => document.body.classList.contains('zebra')), true, 'настройки интерфейса восстановлены')
  log('после перезапуска торрент на месте и снова раздаётся')

  stage('Удаление вместе с файлами')
  await page.click('.row')
  await page.click('#b-del')
  await page.waitForSelector('#modal-del.open')
  assert.match(await page.locator('#del-name').innerText(), /ubuntu-test/)
  await page.screenshot({ path: path.join(SHOTS, '5-delete.png') })
  await page.check('#del-files')
  await page.click('#del-ok')
  await page.waitForFunction(() => !document.querySelector('.row'))
  await sleep(500)
  assert.ok(!fs.existsSync(path.join(dlDir, 'ubuntu-test.iso')), 'файл удалён с диска')
  log('торрент и файл удалены, список пуст')

  stage('Итог')
  const real = pageErrors.filter(e => !/Autofill|favicon/i.test(e))
  assert.deepEqual(real, [], 'в консоли интерфейса нет ошибок (включая CSP)')
  log('ошибок в консоли интерфейса нет')
  await quit(page)
  console.log(`\nВсе проверки пройдены. Скриншоты: ${SHOTS}`)
} catch (err) {
  console.error('\nПРОВАЛ:', err.message)
  console.error(pageErrors.length ? 'Ошибки страницы:\n' + pageErrors.join('\n') : '')
  process.exitCode = 1
} finally {
  try { proc?.exitCode === null && proc.kill('SIGKILL') } catch {}
  await new Promise(resolve => seeder.destroy(() => resolve()))
  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(process.exitCode || 0)
}
