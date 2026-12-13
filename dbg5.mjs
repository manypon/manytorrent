import WebTorrent from 'webtorrent'
import crypto from 'node:crypto'
import { Engine } from './src/main/engine.js'
import { DEFAULTS } from './src/main/settings.js'
import os from 'node:os'
import fs from 'node:fs'
const seeder = new WebTorrent({ dht:false,lsd:false,tracker:false,natUpnp:false,natPmp:false,utp:false })
await new Promise(r=>seeder.listening?r():seeder.once('listening',r))
const t = await new Promise(r=>seeder.seed(crypto.randomBytes(1<<20),{name:'x.bin'},r))
const dir=fs.mkdtempSync(os.tmpdir()+'/d5-')
const e = new Engine({ stateFile: dir+'/s.json', getSettings:()=>({...DEFAULTS,path:dir+'/dl',upnp:true,utp:true,dht:true,lsd:true}) })
await e.init()
const uri=`${t.magnetURI}&x.pe=127.0.0.1:${seeder.address().port}`
const mode=process.argv[2]
if (mode==='direct') { const r=await e.addMagnet(uri) }
else {
  const p=await e.prepareMagnet(uri)
  await new Promise(r=>{e.on('pending-meta',r); setTimeout(r,Number(process.argv[3]||50000))})
  await e.confirm(p.id,{})
}
for(let i=0;i<200;i++){ await new Promise(r=>setTimeout(r,500)); if(e.list()[0]?.state==='seeding')break }
console.log(e.list()[0]?.state)
await new Promise(r=>setTimeout(r,1000))
await e.destroy()
console.log('destroyed')
process.exit(0)
