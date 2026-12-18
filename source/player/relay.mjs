// Explicit upstream origins. The public panel cannot expand this allowlist.
const playerOrigins = new Set([
  'http://imperium-tv.us:8080',
  'https://imperium-tv.us:8080',
  'https://imperium-tv.us',
  'http://panel-imperiumtvhd.xyz:8080'
])
const maxManifestBytes = 4 * 1024 * 1024
const maximumPlaybackAge = 6 * 60 * 60 * 1000

function allowedUpstream(value, base) {
  const url = new URL(value, base)
  if (!playerOrigins.has(url.origin) || url.username || url.password || url.href.length > 4096) {
    throw new Error('El enlace apunta a un servidor de video sin configurar.')
  }
  url.hash = ''
  return url
}

function mediaDestination(value, base) {
  const url = new URL(value, base)
  const host = url.hostname.toLowerCase()
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096 ||
      (port !== 80 && port !== 443 && port < 1024) || !host.includes('.') && !host.startsWith('[') ||
      /(?:^|\.)(?:localhost|local|internal|invalid|test|onion|home|lan|example)$/i.test(host.replace(/\.$/,''))) {
    throw new Error('Destino multimedia inválido.')
  }
  url.hash = ''
  return url
}

function publicAddress(address) {
  const ip = address.replace(/^\[|\]$/g,'').toLowerCase()
  if (ip.includes(':')) {
    return /^[23][0-9a-f]{3}:/.test(ip) && !/^(?:2001:(?:0|db8|10|20):|2002:|3fff:)/.test(ip)
  }
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return false
  const [a,b,c,d] = ip.split('.').map(Number)
  return [a,b,c,d].every(value=>value<=255) &&
    ![0,10,127].includes(a) && a < 224 && !(a === 169 && b === 254) && !(a === 100 && b >= 64 && b <= 127) && !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) &&
    !(a === 203 && b === 0 && c === 113)
}

const publicHosts = new Map()
const dnsChecks = new Map()
async function verifyPublicHost(url, signal) {
  if (playerOrigins.has(url.origin)) return
  const host = url.hostname
  if (host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host)) {
    if (!publicAddress(host)) throw new Error('Destino de red reservado.')
    return
  }
  if ((publicHosts.get(host) || 0) > Date.now()) return
  let check = dnsChecks.get(host)
  if (!check) {
    check = resolvePublicHost(host)
    dnsChecks.set(host,check)
  }
  try {
    await check
    signal?.throwIfAborted()
  } finally {
    if (dnsChecks.get(host) === check) dnsChecks.delete(host)
  }
}

async function resolvePublicHost(host) {
  const signal = AbortSignal.timeout(12000)
  const result = await Promise.all(['A','AAAA'].map(async type => {
    const dns = new URL('https://cloudflare-dns.com/dns-query')
    dns.search = new URLSearchParams({name:host,type}).toString()
    const response = await fetch(dns.href,{headers:{Accept:'application/dns-json'},redirect:'manual',signal})
    if (!response.ok) throw new Error('No se pudo verificar el CDN.')
    const data = await response.json()
    if (data.Status !== 0 && data.Status !== 3) throw new Error('No se pudo verificar el CDN.')
    return (data.Answer || []).filter(row=>row.type===1 || row.type===28).map(row=>row.data)
  }))
  const addresses = result.flat()
  if (!addresses.length || !addresses.every(publicAddress)) throw new Error('El CDN no tiene una dirección pública.')
  if (publicHosts.size >= 128) publicHosts.clear()
  publicHosts.set(host,Date.now()+30000)
}

async function playerKey(env) {
  return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256',
    encoder.encode('imperium:web:media:v1:' + env.PLAYLIST_KEY)), 'AES-GCM', false, ['encrypt','decrypt'])
}

function urlEncodeBytes(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '')
}

function urlDecodeBytes(value) {
  return Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')), character => character.charCodeAt(0))
}

async function sealMedia(url, expires, key, session, scope = 'media') {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt({name:'AES-GCM', iv}, key, encoder.encode(JSON.stringify([url.href, expires, scope, session])))
  const match = url.pathname.match(/\.(m3u8|mp4|m4s|ts|aac|mp3|webm|vtt)$/i)
  const type = url.pathname.includes('/series/') ? 'series' : url.pathname.includes('/movie/') ? 'movie' : 'live'
  const token = urlEncodeBytes(iv) + '.' + urlEncodeBytes(new Uint8Array(encrypted))
  if (scope === 'catalog') return '/reproductor/catalogo/' + token
  if (scope === 'episodes') return '/reproductor/episodios/' + token
  if (scope === 'art') return '/reproductor/portada/' + token
  return '/reproductor/media/' + type + '/' + token +
    (match ? '.' + match[1].toLowerCase() : '')
}

async function openMedia(token, key, session, scope = 'media') {
  const match = token.match(/^([\w-]{16})\.([\w-]{20,8192})(?:\.[a-z0-9]{2,5})?$/)
  if (!match) throw new Error('Enlace inválido.')
  const decrypted = await crypto.subtle.decrypt({name:'AES-GCM', iv:urlDecodeBytes(match[1])}, key, urlDecodeBytes(match[2]))
  const [url, expires, tokenScope, tokenSession] = JSON.parse(new TextDecoder().decode(decrypted))
  if (!session || tokenScope !== scope || tokenSession !== session) throw new Error('Enlace inválido.')
  if (!(Date.now() < expires)) throw new Error('La sesión de video venció. Vuelve a iniciar sesión.')
  return {url:scope === 'catalog' || scope === 'episodes' ? allowedUpstream(url) : mediaDestination(url), expires}
}

async function providerFetch(input, {signal, range, cdn = false} = {}) {
  let url = cdn ? mediaDestination(input) : allowedUpstream(input)
  const headers = new Headers({
    'User-Agent':'Imperium TVHD Web',
    'Accept':cdn ? 'video/*,audio/*,application/vnd.apple.mpegurl,*/*;q=0.8' : '*/*'
  })
  if (range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range)) headers.set('Range', range)
  const originCookies = new Map()
  for (let step = 0; step < 4; step++) {
    if (cdn) {
      try { await verifyPublicHost(url,signal) }
      catch { throw Object.assign(new Error('El CDN no pudo verificarse.'), {relayStatus:421}) }
    }
    const requestHeaders = new Headers(headers)
    // Keep temporary cookies from the media service scoped to their exact origin.
    const cookies = originCookies.get(url.origin)
    if (cookies) {
      const pairs = cookies.filter(cookie=>url.pathname === cookie.path || url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : cookie.path + '/')).map(cookie=>cookie.pair)
      if (pairs.length) requestHeaders.set('Cookie',pairs.join('; '))
    }
    const response = await fetch(url.href, {headers:requestHeaders, redirect:'manual', signal})
    if (![301,302,303,307,308].includes(response.status)) return {response,url}
    for (const raw of response.headers.getSetCookie?.() || []) {
      const [pair,...attributes] = raw.split(';')
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[^\r\n;]*$/.test(pair) || pair.length > 1024) continue
      const flags = attributes.map(attribute=>attribute.trim())
      if (url.protocol !== 'https:' && flags.some(flag=>/^secure$/i.test(flag))) continue
      const path = flags.find(flag=>/^path=\//i.test(flag))?.slice(5) || url.pathname.slice(0,url.pathname.lastIndexOf('/')+1)
      const previous = originCookies.get(url.origin) || []
      if (previous.length < 12) originCookies.set(url.origin,[...previous,{pair,path}])
    }
    const location = response.headers.get('Location')
    await response.body?.cancel()
    if (!location) throw new Error('El proveedor envió una redirección incompleta.')
    try {
      url = cdn ? mediaDestination(location,url) : allowedUpstream(location,url)
    } catch {
      throw Object.assign(new Error('Redirección a un origen no habilitado.'), {relayStatus:421})
    }
  }
  throw new Error('El proveedor envió demasiadas redirecciones.')
}

async function providerText(response) {
  if (Number(response.headers.get('Content-Length')) > maxManifestBytes) throw new Error('El manifiesto HLS de esta señal es demasiado grande.')
  if (!response.body) throw new Error('El proveedor envió una lista vacía.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let size = 0
  for (;;) {
    const {done, value} = await reader.read()
    if (done) return chunks.join('') + decoder.decode()
    size += value.byteLength
    if (size > maxManifestBytes) {
      await reader.cancel()
      throw new Error('El manifiesto HLS de esta señal es demasiado grande.')
    }
    chunks.push(decoder.decode(value, {stream:true}))
  }
}

async function rewriteManifest(text, original, expires, key, session) {
  const output = []
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      const match = line.match(/\bURI="([^"]+)"/)
      output.push(match ? line.replace(match[0], 'URI="' + await sealMedia(mediaDestination(match[1], original), expires, key, session) + '"') : line)
    } else {
      output.push(await sealMedia(mediaDestination(line, original), expires, key, session))
    }
  }
  return output.join('\n')
}

function catalogStream(lines, url, expires, key, session) {
  let pending = ''
  let skipped = 0
  let finished = false
  return new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode('#EXTM3U\n')) },
    async pull(controller) {
      try {
        let chunk = ''
        for (let i = 0; i < 128 || !chunk; i++) {
          const {value:line,done} = await lines.next()
          if (done) {
            finished = true
            controller.enqueue(encoder.encode(chunk + '#IMPERIUM-SKIPPED:' + skipped + '\n'))
            controller.close()
            return
          }
          if (!line) continue
          if (line.startsWith('#')) {
            if (/^#(?:EXTINF|EXTGRP):/i.test(line)) {
              const art = line.match(/\s+tvg-logo="([^"]*)"/i)
              const protectedArt = art ? await catalogArt(art[1],url,{expires},key,session) : ''
              pending += (art ? line.replace(art[0],protectedArt ? ' tvg-logo="' + protectedArt + '"' : '') : line) + '\n'
            }
            if (pending.length > 256 * 1024) pending = ''
            continue
          }
          try {
            const media = mediaDestination(line, url)
            chunk += pending + await sealMedia(media, expires, key, session) + '\n'
          } catch {
            skipped++
          }
          pending = ''
        }
        if (chunk) controller.enqueue(encoder.encode(chunk))
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() { if (!finished) await lines.return() }
  })
}

async function relayCatalog(request, env, token) {
  const fail = (error,status) => reply({error},status)
  if (request.method !== 'GET') return fail('Método no admitido.',405)
  if (!env.PLAYLIST_KEY) return fail('El acceso con cuenta no está configurado.',503)
  let key
  let target
  try {
    key = await playerKey(env)
    target = await openMedia(token, key, readPlayerSession(request), 'catalog')
  } catch {
    return fail('La sesión de la lista venció. Vuelve a iniciar sesión.',403)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  try {
    const section = new URL(request.url).searchParams.get('seccion')
    if (Object.hasOwn(sections, section)) return await xtreamSection(request,target,key,readPlayerSession(request),section)
    const {response,url} = await providerFetch(target.url, {signal:controller.signal})
    clearTimeout(timer)
    if (!response.ok) {
      await response.body?.cancel()
      return fail('El proveedor rechazó la descarga de la lista (HTTP ' + response.status + ').',502)
    }
    const lines = playlistLines(response.body)
    let first
    do { first = await lines.next() } while (!first.done && !first.value)
    if (first.done || !/^#EXTM3U\b/i.test(first.value)) {
      await lines.return()
      return fail('El proveedor no devolvió una lista M3U válida.',502)
    }
    return new Response(catalogStream(lines,url,target.expires,key,readPlayerSession(request)), {
      headers:{'Content-Type':'audio/x-mpegurl;charset=utf-8','Cache-Control':'private,no-store'}
    })
  } catch {
    return fail('El proveedor no respondió al descargar la lista. Intenta de nuevo.',502)
  } finally {
    clearTimeout(timer)
  }
}

async function relayMedia(request, env, token) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, {status:405})
  if (!env.PLAYLIST_KEY) return new Response(null, {status:503})
  const headers = new Headers({'Cache-Control':'private,no-store','X-Content-Type-Options':'nosniff'})
  let target
  let key
  try {
    key = await playerKey(env)
    target = await openMedia(token, key, readPlayerSession(request))
  } catch {
    return new Response('La sesión de video no está disponible.', {status:403,headers})
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 35000)
  try {
    const mode = new URL(request.url).searchParams.get('formato')
    const upstream = new URL(target.url)
    const live = upstream.pathname.match(/^(.*\/live\/[^/]+\/[^/]+\/\d+)(?:\.(?:ts|m3u8))?$/i)
    const shortLive = upstream.pathname.match(/^(\/[^/]+\/[^/]+\/\d+)(?:\.(?:ts|m3u8))?$/i)
    const canonical = live?.[1] || (shortLive && '/live' + shortLive[1])
    if (canonical && playerOrigins.has(upstream.origin) && ['ts','hls','legacy-ts'].includes(mode)) {
      upstream.pathname = mode === 'legacy-ts' ? canonical.replace(/\/live\/(?=[^/]+\/[^/]+\/\d+$)/i,'/') : canonical + (mode === 'hls' ? '.m3u8' : '.ts')
    }
    const {response,url} = await providerFetch(upstream, {signal:controller.signal,range:request.headers.get('Range'),cdn:true})
    if (!response.ok) {
      await response.body?.cancel()
      const status = [401,403].includes(response.status) ? 424
        : [404,410,416,429].includes(response.status) ? response.status : 502
      headers.set('X-Imperium-Estado',String(response.status))
      return new Response(null, {status,headers})
    }
    const rawType = response.headers.get('Content-Type') || ''
    const isTransport = /^video\/(?:mp2t|mpeg-ts)\b/i.test(rawType) || /\.ts$/i.test(url.pathname)
    if (mode?.endsWith('hls') && isTransport) {
      await response.body?.cancel()
      return new Response(null,{status:415, headers})
    }
    if (/mpegurl/i.test(rawType) || (!isTransport && (mode?.endsWith('hls') || /\.m3u8$/i.test(url.pathname)))) {
      if (mode?.endsWith('ts')) {
        await response.body?.cancel()
        return new Response(null,{status:415,headers})
      }
      const body = await providerText(response)
      if (!/^\s*#EXTM3U\b/i.test(body)) throw new Error('Invalid manifest')
      const playlist = await rewriteManifest(body, url, target.expires, key, readPlayerSession(request))
      headers.set('Content-Type','application/vnd.apple.mpegurl')
      return new Response(request.method === 'HEAD' ? null : playlist,{headers})
    }
    if (/html|xml|javascript|json/i.test(rawType)) {
      await response.body?.cancel()
      return new Response(null, {status:502,headers})
    }
    for (const name of ['Content-Range','Accept-Ranges','Content-Length']) {
      if (response.headers.has(name)) headers.set(name, response.headers.get(name))
    }
    const extension=url.pathname.match(/\.(mp4|m4v|webm|ts|aac|mp3)$/i)?.[1]?.toLowerCase()
    const inferred={mp4:'video/mp4',m4v:'video/mp4',webm:'video/webm',ts:'video/mp2t',aac:'audio/aac',mp3:'audio/mpeg'}[extension]
    headers.set('Content-Type', /^(?:video|audio)\/[\w.+-]+/i.test(rawType) ? rawType.split(';')[0] : inferred || 'application/octet-stream')
    if (request.method === 'HEAD') await response.body?.cancel()
    return new Response(request.method === 'HEAD' ? null : response.body, {status:response.status,headers})
  } catch (error) {
    return new Response('No se pudo abrir la señal del proveedor.', {status:error.relayStatus || (controller.signal.aborted ? 504 : 502),headers})
  } finally {
    clearTimeout(timer)
  }
}

function artType(bytes) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 &&
      bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) return 'image/png'
  const start = new TextDecoder().decode(bytes.subarray(0,12))
  if (/^GIF8[79]a/.test(start)) return 'image/gif'
  if (/^RIFF....WEBP/s.test(start)) return 'image/webp'
  if (/^....ftypavi[fs]/s.test(start)) return 'image/avif'
  return null
}

async function relayArt(request, env, token) {
  if (request.method !== 'GET') return new Response(null,{status:405})
  const signal = AbortSignal.timeout(25000)
  try {
    const target = await openMedia(token,await playerKey(env),readPlayerSession(request),'art')
    const {response} = await providerFetch(target.url,{signal,cdn:true})
    const max = 5000000
    if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > max) {
      await response.body?.cancel()
      return new Response(null,{status:404})
    }
    const reader = response.body.getReader()
    const parts = []
    let size = 0
    try {
      while (size < 12) {
        const {value,done} = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > max) return new Response(null,{status:404})
        parts.push(value)
      }
      const sample = new Uint8Array(size)
      let offset = 0
      for (const chunk of parts) { sample.set(chunk,offset); offset += chunk.length }
      const type = artType(sample)
      if (!type) return new Response(null,{status:404})
      while (true) {
        const {value,done} = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > max) return new Response(null,{status:404})
        parts.push(value)
      }
      return new Response(new Blob(parts),{headers:{'Content-Type':type,'Cache-Control':'private,max-age=300','X-Content-Type-Options':'nosniff'}})
    } finally {
      await reader.cancel().catch(()=>{})
      reader.releaseLock()
    }
  } catch { return new Response(null,{status:404}) }
}
