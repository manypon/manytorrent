import fs from 'node:fs'
import path from 'node:path'

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 }

/** Простой журнал событий в файле с ограничением размера (старый файл уходит в .old) */
export class Logger {
  constructor (file, getSettings) {
    this.file = file
    this.getSettings = getSettings
    this.size = -1
  }

  write (level, message) {
    const s = this.getSettings()
    if (s.logOn === false) return
    if ((LEVELS[level] ?? 2) > (LEVELS[s.logLevel] ?? 2)) return
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      if (this.size < 0) this.size = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0
      const max = Math.max(1, Number(s.logSize) || 10) * 1048576
      if (this.size > max) {
        fs.rmSync(this.file + '.old', { force: true })
        fs.renameSync(this.file, this.file + '.old')
        this.size = 0
      }
      const line = `${new Date().toISOString().replace('T', ' ').slice(0, 19)} [${level.toUpperCase()}] ${String(message).replace(/\s+/g, ' ')}\n`
      fs.appendFileSync(this.file, line)
      this.size += Buffer.byteLength(line)
    } catch {}
  }

  error (m) { this.write('error', m) }
  warn (m) { this.write('warn', m) }
  info (m) { this.write('info', m) }
  debug (m) { this.write('debug', m) }

  /** Гарантирует, что файл есть, и возвращает путь (для «Открыть журнал») */
  ensure () {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      if (!fs.existsSync(this.file)) fs.writeFileSync(this.file, '')
    } catch {}
    return this.file
  }
}
