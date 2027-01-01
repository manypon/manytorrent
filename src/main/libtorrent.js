import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

class Transfer extends EventEmitter {
  constructor (client, id) {
    super()
    this.client = client
    this.id = id
    this.discovery = { tracker: new EventEmitter() }
    this.wires = []
  }

  addPeer (address) {
    const split = address.lastIndexOf(':')
    const host = address.slice(0, split).replace(/^\[|\]$/g, '')
    this.client.send({ op: 'peer', id: this.id, host, port: Number(address.slice(split + 1)) })
  }

  update (data) {
    if (data.error) {
      this.client.remove(this, {}, () => {})
      this.emit('error', new Error(data.error))
      return
    }
    if (data.tracker) return this.discovery.tracker.emit('update', data.tracker)
    if (data.metadata) {
      const { name, length, files, announce, pieceLength } = data
      Object.assign(this, { name, length, files, announce, pieceLength, ready: true })
      this.torrentFile = Buffer.from(data.metadata, 'base64')
      this.emit('metadata')
      return
    }
    const finished = data.done && !this.done
    Object.assign(this, data)
    this.bitfield = { get: index => this.pieces[index] }
    this.wires = data.wires.map(peer => ({
      ...peer,
      peerPieces: { get: index => peer.pieces[index] },
      downloadSpeed: () => peer.down,
      uploadSpeed: () => peer.up
    }))
    this.files?.forEach((file, index) => {
      file.downloaded = data.fileProgress[index] || 0
      file.done = file.downloaded >= file.length
    })
    this.timeRemaining = this.downloadSpeed ? 1000 * this.length * (1 - this.progress) / this.downloadSpeed : Infinity
    if (finished) this.emit('done')
  }
}

export class Libtorrent extends EventEmitter {
  transfers = new Map()
  removals = new Map()
  nextId = 0

  async start (options) {
    const packaged = process.resourcesPath && !process.defaultApp
    const executable = packaged
      ? path.join(process.resourcesPath, 'libtorrent', 'libtorrent_worker.exe')
      : process.env.MANYTORRENT_PYTHON || 'python'
    const args = packaged ? [] : [fileURLToPath(new URL('./libtorrent_worker.py', import.meta.url))]
    const child = this.child = spawn(executable, args, { windowsHide: true })
    child.stdin.on('error', () => {})
    let stderr = ''
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    child.on('error', error => this.emit('error', error))
    child.on('close', () => {
      const unexpected = !this.destroyed
      this.destroyed = true
      for (const resolve of this.removals.values()) resolve()
      this.removals.clear()
      if (unexpected) this.emit('error', new Error(stderr || 'libtorrent завершился'))
    })
    createInterface({ input: child.stdout }).on('line', line => {
      const data = JSON.parse(line)
      if (data.started) this.emit('started')
      else if (data.warning) this.emit('warning', data.warning)
      else if (data.removed) {
        this.removals.get(data.id)?.()
        this.removals.delete(data.id)
      } else this.transfers.get(data.id)?.update(data)
    })
    const started = once(this, 'started')
    this.send(options)
    await started
    this.maxConns = options.maxConns
  }

  send (message) {
    if (!this.destroyed) this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  add (source, options) {
    const id = ++this.nextId
    const transfer = new Transfer(this, id)
    this.transfers.set(id, transfer)
    const input = Buffer.isBuffer(source) ? { file: source.toString('base64') } : { magnet: source }
    this.send({ op: 'add', id, options, ...input })
    return transfer
  }

  remove (transfer, options, callback) {
    this.transfers.delete(transfer.id)
    this.removals.set(transfer.id, callback)
    this.send({ op: 'remove', id: transfer.id })
    return Promise.resolve()
  }

  destroy (callback) {
    this.destroyed = true
    this.child.once('close', callback)
    this.child.stdin.end()
  }

  throttleDownload (value) {
    this.send({ op: 'limits', settings: { download_rate_limit: Math.max(0, value) } })
  }

  throttleUpload (value) {
    this.send({ op: 'limits', settings: { upload_rate_limit: Math.max(0, value) } })
  }

  set maxConns (limit) {
    if (limit === this.limit) return
    this.limit = limit
    this.send({ op: 'connections', limit })
  }
}
