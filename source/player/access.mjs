const encoder = new TextEncoder()

function reply(data, status = 200) {
  return Response.json(data, {status, headers: {'Cache-Control':'no-store'}})
}

function providerUrl(base, username, password) {
  const url = new URL(base)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid provider')
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/get.php'
  url.search = new URLSearchParams({username, password, type:'m3u_plus', output:'ts'}).toString()
  return url.href
}

async function samePassword(secret, id, key, candidate) {
  if (!secret) return false
  try {
    const stored = await crypto.subtle.decrypt({
      name:'AES-GCM',
      iv:Uint8Array.from(secret.iv),
      additionalData:encoder.encode(id)
    }, key, Uint8Array.from(atob(secret.value), c => c.charCodeAt(0)))
    const hmac = await crypto.subtle.importKey('raw', new Uint8Array(stored), {name:'HMAC', hash:'SHA-256'}, false, ['sign'])
    const entered = await crypto.subtle.importKey('raw', encoder.encode(candidate), {name:'HMAC', hash:'SHA-256'}, false, ['verify'])
    const message = encoder.encode('Imperium TVHD Web')
    const signature = await crypto.subtle.sign('HMAC', hmac, message)
    return crypto.subtle.verify('HMAC', entered, signature, message)
  } catch {
    return false
  }
}

export async function playerAccess(request, env) {
  if (request.method !== 'POST') return reply({error:'Método no admitido.'}, 405)
  if (request.headers.get('origin') !== new URL(request.url).origin ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    return reply({error:'Petición inválida.'}, 403)
  }
  if (!env.PLAYLIST_KEY || !env.DB) return reply({error:'El acceso con cuenta no está configurado.'}, 503)
  let credentials
  try {
    const reader = request.body.getReader()
    let size = 0
    let body = ''
    const decoder = new TextDecoder()
    for (;;) {
      const {done, value} = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 8192) {
        await reader.cancel()
        return reply({error:'Petición demasiado grande.'}, 413)
      }
      body += decoder.decode(value, {stream:true})
    }
    credentials = JSON.parse(body + decoder.decode())
  } catch {
    return reply({error:'Petición inválida.'}, 400)
  }
  const {username, password} = credentials ?? {}
  if (typeof username !== 'string' || !username.trim() || username.length > 256 ||
      typeof password !== 'string' || !password || password.length > 512) {
    return reply({error:'Escribe tu usuario y contraseña.'}, 400)
  }

  try {
    const now = Date.now()
    const timeWindow = Math.floor(now / 600000)
    const database = env.DB
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown'
    const ipKey = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
      encoder.encode(env.PLAYLIST_KEY + ':web:' + timeWindow + ':' + ip))),
      n => n.toString(16).padStart(2, '0')).join('')
    await database.prepare('DELETE FROM web_login_limits WHERE period < ?').bind(timeWindow - 1).run()
    const limit = await database.prepare(
      'INSERT INTO web_login_limits (id, period, attempts) VALUES (?, ?, 1) ' +
      'ON CONFLICT(id) DO UPDATE SET attempts = attempts + 1 WHERE attempts < 12 RETURNING attempts'
    ).bind(ipKey, timeWindow).first()
    if (!limit) return reply({error:'Demasiados intentos. Vuelve a intentarlo en unos minutos.'}, 429)

    const {results} = await database.prepare(
      "SELECT id, data FROM panel_records WHERE kind='user' AND json_extract(data,'$.username')=?"
    ).bind(username.trim()).all()
    const key = await crypto.subtle.importKey('raw',
      await crypto.subtle.digest('SHA-256', encoder.encode(env.PLAYLIST_KEY)), 'AES-GCM', false, ['decrypt'])
    const lists = []
    const session = urlEncodeBytes(crypto.getRandomValues(new Uint8Array(24)))
    const mediaKey = await playerKey(env)
    let inactive = false
    let unsupported = false
    for (const row of results) {
      const user = JSON.parse(row.data)
      if (!await samePassword(user.secret, row.id, key, password)) continue
      const until = parsePanelDate(user.until)
      const from = user.from ? parsePanelDate(user.from) : -Infinity
      if (!(from <= now && now < until)) {
        inactive = true
        continue
      }
      const dns = user.direct ? null : await database.prepare(
        "SELECT data FROM panel_records WHERE kind='dns' AND id=?"
      ).bind(user.dns).first()
      const base = user.direct || (dns && JSON.parse(dns.data).url)
      if (!base) continue
      const link = providerUrl(base, user.username, password)
      const name = user.name || 'Mi lista'
      if (!playerOrigins.has(new URL(link).origin)) {
        unsupported = true
        continue
      }
      const expires = Math.min(until, now + maximumPlaybackAge)
      const token = await sealMedia(allowedUpstream(link), expires, mediaKey, session, 'catalog')
      lists.push({name, url:token})
    }
    if (lists.length) return Response.json({lists}, {headers:{
      'Cache-Control':'no-store',
      'Set-Cookie':sessionCookie(session, maximumPlaybackAge / 1000)
    }})
    if (unsupported) return reply({error:'El servidor asignado a esta cuenta aún no está habilitado para el reproductor Imperium.'}, 403)
    if (inactive) return reply({error:'Tu cuenta está fuera de vigencia. Contacta al administrador.'}, 403)
    return reply({error:'Usuario o contraseña incorrectos, o cuenta sin lista asignada.'}, 401)
  } catch {
    return reply({error:'No se pudo consultar el panel. Intenta de nuevo.'}, 503)
  }
}

function parsePanelDate(value) {
  if (typeof value !== 'string') return NaN
  return Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : value + (value.includes('T') ? 'Z' : 'T00:00:00Z'))
}

function sessionCookie(value, age) {
  return 'imperium_player=' + value + '; Path=/reproductor; HttpOnly; Secure; SameSite=Strict; Max-Age=' + age
}

function readPlayerSession(request) {
  return request.headers.get('Cookie')?.match(/(?:^|;\s*)imperium_player=([A-Za-z0-9_-]{32})(?:;|$)/)?.[1]
}

function endPlayerSession(request) {
  if (request.method !== 'POST' || request.headers.get('Origin') !== new URL(request.url).origin) {
    return new Response(null,{status:403})
  }
  return new Response(null,{status:204,headers:{'Cache-Control':'no-store','Set-Cookie':sessionCookie('',0)}})
}
