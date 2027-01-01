import http from 'node:http'
import crypto from 'node:crypto'

const MAX_BODY = 64 * 1024
const same = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest()
  const y = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(x, y)
}

/**
 * Удалённое управление: небольшая веб-страница и JSON API за паролем.
 * Запросы, меняющие данные, требуют заголовок X-Requested-With (защита от CSRF).
 */
export class WebControl {
  constructor ({ engine, log = () => {} }) {
    this.engine = engine
    this.log = log
    this.server = null
    this.port = 0
  }

  get running () { return !!this.server }

  async start ({ port, user, pass, host = '0.0.0.0' }) {
    await this.stop()
    if (!pass) throw new Error('задайте пароль для удалённого управления')
    const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000, keepAliveTimeout: 5000, maxHeaderSize: 16384 }, (req, res) => this._handle(req, res, user, pass).catch(err => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
    }))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => { server.removeListener('error', reject); resolve() })
    })
    this.server = server
    this.port = server.address().port
    this.log(`Удалённое управление запущено на порту ${this.port}`)
  }

  async stop () {
    const s = this.server
    this.server = null
    if (!s) return
    s.closeAllConnections?.()
    await new Promise(resolve => s.close(() => resolve()))
    this.log('Удалённое управление остановлено')
  }

  async _handle (req, res, user, pass) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'no-store')
    const header = String(req.headers.authorization || '')
    const m = header.match(/^Basic (.+)$/i)
    const [u = '', ...rest] = m ? Buffer.from(m[1], 'base64').toString('utf8').split(':') : []
    if (!m || !same(u, user) || !same(rest.join(':'), pass)) {
      await new Promise(resolve => setTimeout(resolve, 400)) // замедляем перебор
      res.writeHead(401, { 'www-authenticate': 'Basic realm="manytorrent"', 'content-type': 'text/plain; charset=utf-8' })
      res.end('Требуется вход')
      return
    }
    const url = new URL(req.url, 'http://x')
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        'x-content-type-options': 'nosniff'
      })
      res.end(PAGE)
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/torrents') {
      json(200, { ok: true, torrents: this.engine.list(), totals: this.engine.totals() })
      return
    }
    if (req.method !== 'POST') { json(404, { ok: false, error: 'не найдено' }); return }
    if (req.headers['x-requested-with'] !== 'manytorrent') { json(403, { ok: false, error: 'запрещено' }); return }

    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > MAX_BODY) { json(413, { ok: false, error: 'слишком большой запрос' }); return }
    }
    let data = {}
    try { data = body ? JSON.parse(body) : {} } catch { json(400, { ok: false, error: 'некорректный JSON' }); return }

    if (url.pathname === '/api/add') {
      const magnet = String(data.magnet || '').trim()
      if (!/^magnet:\?/i.test(magnet)) { json(400, { ok: false, error: 'нужна magnet-ссылка' }); return }
      const r = await this.engine.addMagnet(magnet)
      this.log(`Удалённо добавлен торрент: ${r.name || magnet.slice(0, 60)}`)
      json(r.ok ? 200 : 400, { ok: r.ok, duplicate: !!r.duplicate, error: r.error })
      return
    }
    const act = url.pathname.match(/^\/api\/torrent\/([0-9a-f]{40})\/(pause|resume|remove)$/i)
    if (act) {
      const id = act[1].toLowerCase()
      if (!this.engine.recs.has(id)) { json(404, { ok: false, error: 'торрент не найден' }); return }
      if (act[2] === 'pause') this.engine.pause(id)
      else if (act[2] === 'resume') this.engine.resume(id)
      else await this.engine.remove(id, { deleteFiles: data.deleteFiles === true })
      this.log(`Удалённая команда: ${act[2]} ${id.slice(0, 8)}`)
      json(200, { ok: true })
      return
    }
    json(404, { ok: false, error: 'не найдено' })
  }
}

const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>manytorrent</title>
<style>
:root{color-scheme:dark;--bg:#0f0e17;--panel:#18172a;--line:#2a2842;--text:#ecebf7;--muted:#8d8ba7;--accent:#7c5cff}
*{box-sizing:border-box}body{margin:0;font:15px system-ui,sans-serif;background:var(--bg);color:var(--text);padding:20px;max-width:980px;margin-inline:auto}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--muted);margin-bottom:18px}
form{display:flex;gap:8px;margin-bottom:18px}input{flex:1;padding:11px 14px;border-radius:10px;border:1px solid var(--line);background:var(--panel);color:var(--text);font:inherit}
button{padding:10px 16px;border-radius:10px;border:0;background:var(--accent);color:#fff;font:inherit;cursor:pointer}button.g{background:var(--panel);border:1px solid var(--line);color:var(--text);padding:6px 12px}
.t{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin-bottom:10px}
.n{font-weight:600;word-break:break-word}.m{color:var(--muted);font-size:13px;margin:6px 0 8px}
.bar{height:6px;border-radius:3px;background:var(--line);overflow:hidden}.bar i{display:block;height:100%;background:var(--accent)}
.a{display:flex;gap:8px;margin-top:10px}.empty{color:var(--muted);text-align:center;padding:40px}
</style></head><body>
<h1>manytorrent</h1><div class="sub" id="tot">Загрузка…</div>
<form id="f"><input id="m" placeholder="Вставьте magnet-ссылку" autocomplete="off"><button>Добавить</button></form>
<div id="l"></div>
<script>
const H={'X-Requested-With':'manytorrent','Content-Type':'application/json'}
const fmt=b=>b>=1073741824?(b/1073741824).toFixed(2)+' ГБ':b>=1048576?(b/1048576).toFixed(1)+' МБ':b>=1024?(b/1024).toFixed(0)+' КБ':Math.round(b)+' Б'
const ST={downloading:'Загружается',seeding:'Раздаётся',paused:'Пауза',queued:'В очереди',done:'Завершён',error:'Ошибка',metadata:'Метаданные'}
async function post(u,b){const r=await fetch(u,{method:'POST',headers:H,body:JSON.stringify(b||{})});return r.json()}
async function load(){
  try{
    const r=await (await fetch('/api/torrents',{cache:'no-store'})).json()
    document.getElementById('tot').textContent='↓ '+fmt(r.totals.down)+'/с   ↑ '+fmt(r.totals.up)+'/с   Торрентов: '+r.torrents.length
    const l=document.getElementById('l');l.textContent=''
    if(!r.torrents.length){const e=document.createElement('div');e.className='empty';e.textContent='Список пуст';l.append(e);return}
    for(const t of r.torrents){
      const d=document.createElement('div');d.className='t'
      const n=document.createElement('div');n.className='n';n.textContent=t.name
      const m=document.createElement('div');m.className='m';m.textContent=(ST[t.state]||t.state)+' · '+t.progress.toFixed(1)+'% · '+fmt(t.size)+' · ↓ '+fmt(t.down)+'/с ↑ '+fmt(t.up)+'/с'
      const b=document.createElement('div');b.className='bar';const i=document.createElement('i');i.style.width=Math.min(100,t.progress)+'%';b.append(i)
      const a=document.createElement('div');a.className='a'
      const mk=(txt,fn)=>{const x=document.createElement('button');x.className='g';x.textContent=txt;x.onclick=async()=>{await fn();load()};a.append(x)}
      const paused=t.state==='paused'
      mk(paused?'Продолжить':'Пауза',()=>post('/api/torrent/'+t.id+(paused?'/resume':'/pause')))
      mk('Удалить',()=>confirm('Убрать «'+t.name+'» из списка? Файлы останутся.')?post('/api/torrent/'+t.id+'/remove'):null)
      d.append(n,m,b,a);l.append(d)
    }
  }catch(e){document.getElementById('tot').textContent='Нет связи с программой'}
}
document.getElementById('f').onsubmit=async e=>{e.preventDefault();const v=document.getElementById('m');const r=await post('/api/add',{magnet:v.value});if(r.ok)v.value='';else alert(r.error||'Не удалось добавить');load()}
load();setInterval(load,2000)
</script></body></html>`
