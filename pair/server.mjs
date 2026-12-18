import http from 'node:http'
import {Readable} from 'node:stream'
import fs from 'node:fs'
import path from 'node:path'
import {db} from './database.mjs'

globalThis.IMPERIUM_PUBLIC_ROOT = process.env.PUBLIC_BASE_URL || 'https://imperium.localhost/'
const site = await import('./source/worker.mjs')
const port = Number(process.env.PORT || 8788)
const clientDir = path.resolve(import.meta.dirname, '../source/dist/client/reproductor')

const assets = {
  async fetch(request) {
    const url = new URL(request.url)
    let relative = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    if (!relative || relative === 'descarga') relative = 'index.html'
    if (relative === 'fire.apk') relative = 'Imperium_TVHD_76.apk'
    const file = path.resolve(clientDir, relative)
    if (!file.startsWith(clientDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response(null, {status: 404})
    const body = request.method === 'HEAD' ? null : fs.createReadStream(file)
    const types = {'.html':'text/html;charset=utf-8','.js':'text/javascript','.css':'text/css','.png':'image/png','.webp':'image/webp','.apk':'application/vnd.android.package-archive','.txt':'text/plain;charset=utf-8'}
    return new Response(body, {headers: {'Content-Type': types[path.extname(file)] || 'application/octet-stream'}})
  }
}

http.createServer(async (incoming, outgoing) => {
  try {
    const protocol = String(incoming.headers['x-forwarded-proto'] || 'http').split(',')[0]
    const url = new URL(incoming.url || '/', `${protocol}://${incoming.headers.host || `localhost:${port}`}`)
    const chunks = []
    if (!['GET', 'HEAD'].includes(incoming.method)) for await (const chunk of incoming) chunks.push(chunk)
    const headers = new Headers()
    for (const [name, value] of Object.entries(incoming.headers)) if (value != null) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    const init = {method: incoming.method, headers}
    if (!['GET', 'HEAD'].includes(incoming.method)) init.body = Buffer.concat(chunks)
    const response = await site.default.fetch(new Request(url, init), {DB: db, ASSETS: assets, PAIR_SECRET: process.env.PAIR_SECRET, PLAYLIST_KEY: process.env.PLAYLIST_KEY})
    const responseHeaders = Object.fromEntries(response.headers)
    const cookies = response.headers.getSetCookie?.()
    if (cookies?.length) responseHeaders['set-cookie'] = cookies
    outgoing.writeHead(response.status, responseHeaders)
    if (incoming.method === 'HEAD' || !response.body) return outgoing.end()
    Readable.fromWeb(response.body).pipe(outgoing)
  } catch (error) {
    console.error(error)
    if (!outgoing.headersSent) outgoing.writeHead(500, {'content-type': 'application/json'})
    outgoing.end(JSON.stringify({error: 'Server error.'}))
  }
}).listen(port, '0.0.0.0', () => console.log(`Imperium TVHD Pair listening on :${port}`))
