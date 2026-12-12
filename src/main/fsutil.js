import fs from 'node:fs'
import path from 'node:path'

/** Читает JSON-файл. Если файла нет или он повреждён, возвращает fallback. */
export function readJson (file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** Атомарная запись: сначала во временный файл, затем переименование. */
export function writeJsonAtomic (file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(data))
    fs.renameSync(tmp, file)
    return true
  } catch (err) {
    console.error('[fs] не удалось записать', file, err.message)
    return false
  }
}

/** Лежит ли target внутри папки base (защита от выхода через "..") */
export function isInside (base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}
