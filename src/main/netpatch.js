import net from 'node:net'
import os from 'node:os'
import { Duplex } from 'node:stream'
import { SocksClient } from 'socks'

/**
 * Исходящие TCP-соединения WebTorrent идут через net.connect. Здесь он подменяется один раз:
 * по настройкам соединение идёт через HTTP/SOCKS5-прокси и/или с адреса выбранного сетевого интерфейса.
 */
const origConnect = net.connect
const state = { proxy: null, bypassLocal: true, localAddress: null }
const PATCHED = Symbol.for('manytorrent.netpatch')

export function configureNetwork ({ proxy = null, bypassLocal = true, localAddress = null } = {}) {
  state.proxy = proxy
  state.bypassLocal = bypassLocal
  state.localAddress = localAddress
  if (!net.connect[PATCHED]) {
    patched[PATCHED] = true
    net.connect = patched
    net.createConnection = patched
  }
}

export function isLocalHost (host) {
  const h = String(host || '').toLowerCase()
  return h === 'localhost' || h === '::1' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^169\.254\./.test(h) || /^f[cd]/.test(h) || /^fe80:/.test(h)
}

/** IPv4-адрес первого подходящего интерфейса: 'eth' (проводной) или 'wifi' */
export function interfaceAddress (kind) {
  const rules = { eth: /^(eth|en\d|enp|eno|ethernet)/i, wifi: /(wi-?fi|wlan|wlp|wl\d|wireless|беспровод)/i }
  const re = rules[kind]
  if (!re) return null
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!re.test(name)) continue
    const v4 = (list || []).find(a => a.family === 'IPv4' && !a.internal)
    if (v4) return v4.address
  }
  return null
}

function patched (...args) {
  const opts = args[0] && typeof args[0] === 'object' ? args[0] : null
  if (!opts || !opts.port || (!state.proxy && !state.localAddress)) return origConnect.apply(net, args)
  const host = opts.host || 'localhost'
  const local = isLocalHost(host)
  if (state.proxy && !(state.bypassLocal && local)) {
    return new ProxiedSocket({ host, port: Number(opts.port) }, state.proxy, local ? null : state.localAddress)
  }
  if (state.localAddress && !local && !opts.localAddress) {
    return origConnect.call(net, { ...opts, localAddress: state.localAddress }, ...args.slice(1))
  }
  return origConnect.apply(net, args)
}

/** Поток, который сначала проходит рукопожатие с прокси, а потом ведёт себя как обычный сокет */
class ProxiedSocket extends Duplex {
  constructor (target, proxy, localAddress) {
    super({ allowHalfOpen: false })
    this.remoteAddress = target.host
    this.remotePort = target.port
    this.connecting = true
    this._raw = null
    this._waiting = []
    this._open(target, proxy, localAddress)
  }

  async _open (target, proxy, localAddress) {
    try {
      let raw
      if (proxy.type === 'socks5') {
        const r = await SocksClient.createConnection({
          proxy: { host: proxy.host, port: proxy.port, type: 5, userId: proxy.user || undefined, password: proxy.pass || undefined },
          command: 'connect',
          destination: { host: target.host, port: target.port },
          timeout: 15000,
          socket_options: localAddress ? { localAddress } : undefined
        })
        raw = r.socket
      } else {
        raw = await httpConnect(target, proxy, localAddress)
      }
      if (this.destroyed) { raw.destroy(); return }
      this._raw = raw
      raw.on('data', d => { if (!this.push(d)) raw.pause() })
      raw.on('end', () => this.push(null))
      raw.on('error', err => this.destroy(err))
      raw.on('close', () => this.destroy())
      this.connecting = false
      this.emit('connect')
      for (const fn of this._waiting.splice(0)) fn()
    } catch (err) {
      this.destroy(err)
    }
  }

  _read () { this._raw?.resume() }

  _write (chunk, enc, cb) {
    if (this._raw) this._raw.write(chunk, cb)
    else this._waiting.push(() => this._raw.write(chunk, cb))
  }

  _final (cb) { this._raw?.end(); cb() }

  _destroy (err, cb) { this._raw?.destroy(); cb(err) }

  setTimeout () { return this }
  setKeepAlive () { return this }
  setNoDelay () { return this }
  ref () { return this }
  unref () { return this }
}

function httpConnect (target, proxy, localAddress) {
  return new Promise((resolve, reject) => {
    const raw = origConnect.call(net, { host: proxy.host, port: proxy.port, localAddress: localAddress || undefined })
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => fail(new Error('прокси не отвечает')), 15000)
    const fail = err => { clearTimeout(timer); raw.destroy(); reject(err) }
    raw.once('error', fail)
    raw.once('connect', () => {
      const auth = proxy.user ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${proxy.pass || ''}`).toString('base64')}\r\n` : ''
      raw.write(`CONNECT ${target.host}:${target.port} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\n${auth}\r\n`)
    })
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) { if (buf.length > 16384) fail(new Error('слишком длинный ответ прокси')); return }
      raw.removeListener('data', onData)
      raw.removeListener('error', fail)
      clearTimeout(timer)
      const status = buf.subarray(0, buf.indexOf('\r\n')).toString()
      if (!/^HTTP\/1\.[01] 200/.test(status)) { raw.destroy(); reject(new Error(`прокси отказал: ${status}`)); return }
      const rest = buf.subarray(end + 4)
      if (rest.length) raw.unshift(rest)
      resolve(raw)
    }
    raw.on('data', onData)
  })
}
