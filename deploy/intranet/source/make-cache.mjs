// Run with the unpacked official Node.js 24 Linux x64 archive.
// node make-cache.mjs source/aresclaw-cloud npm-linux-x64.tgz [seed-cache...] [--download]
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, stat, access, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const args = process.argv.slice(2)
const download = args.includes('--download')
const [src, output, ...seeds] = args.filter(arg => arg !== '--download')
if (!src || !output) throw Error('node make-cache.mjs SOURCE OUTPUT.tgz [SEED_NPM_CACHE ...] [--download]')
if (process.platform !== 'linux' || process.arch !== 'x64' || !process.report.getReport().header.glibcVersionRuntime) {
  throw Error('Requires Linux x64 glibc')
}
const dest = resolve(output)
const exists = async file => { try { await access(file); return true } catch (err) { if (err.code === 'ENOENT') return false; throw err } }
if (await exists(dest)) throw Error('Output already exists: '+dest)
const npmModules = resolve(dirname(process.execPath), '../lib/node_modules/npm/node_modules')
const cacache = createRequire(import.meta.url)(join(npmModules, 'cacache'))
const matches = (values, platform) => !values ||
  (!values.includes('!'+platform) && (values.includes(platform) || values.every(x=>x.startsWith('!'))))
const packages = new Map()
for (const file of ['package-lock.json','template/package-lock.json']) {
  const lock = JSON.parse(await readFile(join(src,file),'utf8'))
  let count = 0
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || !matches(entry.os,'linux') || !matches(entry.cpu,'x64') || !matches(entry.libc,'glibc')) continue
    const {resolved:url,integrity} = entry
    if (!/^https:\/\/registry\.npmjs\.org\/[a-zA-Z0-9@_.\/-]+\.tgz$/.test(url) ||
        new URL(url).href !== url || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw Error('Invalid tarball: '+path)
    if (packages.has(url) && packages.get(url) !== integrity) throw Error('Conflicting integrity for '+url)
    packages.set(url,integrity)
    count++
  }
  console.log(file,count,'target packages')
}
const planned = []
const missing = []
for (const [url,integrity] of packages) {
  const hash = Buffer.from(integrity.slice(7),'base64').toString('hex')
  let cached
  for (const seed of seeds) {
    const path = join(seed,'_cacache','content-v2','sha512',hash.slice(0,2),hash.slice(2,4),hash.slice(4))
    if (await exists(path)) { cached=path; break }
  }
  if (!cached) missing.push(url)
  planned.push({url,integrity,cached})
}
console.log('Distinct tarballs:',packages.size,'seed hits:',packages.size-missing.length,'missing:',missing.length)
if (missing.length && !download) {
  console.log(missing.slice(0,12).join('\n'))
  throw Error('Missing dependencies. Add a seed cache or allow public tarball downloads with --download')
}
const work = await mkdtemp(join(tmpdir(),'npm-allowlist-'))
const cache = join(work,'_cacache')
async function fetchPublic(url) {
  for (let i=1;i<=3;i++) {
    try {
      const res=await fetch(url,{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(180_000)})
      if (res.status !== 200) throw Error('HTTP '+res.status)
      return Buffer.from(await res.arrayBuffer())
    } catch(e) {
      if (i===3) throw Error('Could not download '+url,{cause:e})
    }
  }
}
async function worker() {
  for (;;) {
    const item=planned.shift()
    if (!item) return
    const {url,integrity,cached}=item
    const data=cached ? await readFile(cached) : await fetchPublic(url)
    if ('sha512-'+createHash('sha512').update(data).digest('base64') !== integrity) throw Error('Integrity error: '+url)
    const metadata = {time:Date.now(),url,reqHeaders:{},resHeaders:{'content-type':'application/octet-stream','cache-control':'public, max-age=31536000, immutable'},options:{compress:true}}
    await cacache.put(cache,'make-fetch-happen:request-cache:'+url,data,{integrity,metadata})
  }
}
try {
  const results=await Promise.allSettled(Array.from({length:6},worker))
  for (const r of results) if (r.status==='rejected') throw r.reason
  const entries=Object.values(await cacache.ls(cache))
  if (entries.length !== packages.size || entries.some(x=>packages.get(x.metadata.url)!==x.integrity)) throw Error('Cache mismatch')
  execFileSync('tar',['--owner=0','--group=0','--numeric-owner','-czf',dest,'-C',work,'_cacache'])
  console.log('Created',output,(await stat(dest)).size,'bytes')
} finally {
  await rm(work,{recursive:true,force:true})
}
