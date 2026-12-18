const sections = {
  live: ['get_live_categories','get_live_streams','live'],
  movie: ['get_vod_categories','get_vod_streams','movie'],
  series: ['get_series_categories','get_series','series']
}

function apiLink(source, action, extra = {}) {
  const url = allowedUpstream(source)
  url.pathname = url.pathname.replace(/\/get\.php$/i,'/player_api.php')
  const params = new URLSearchParams()
  for (const field of ['username','password']) params.set(field,url.searchParams.get(field) || '')
  url.search = new URLSearchParams({...Object.fromEntries(params),action,...extra}).toString()
  return url
}

function itemLink(source, section, id, extension) {
  if (!/^\d+$/.test(String(id))) throw new Error('Identificador de video inválido.')
  const url = allowedUpstream(source)
  const user = encodeURIComponent(url.searchParams.get('username') || '')
  const pass = encodeURIComponent(url.searchParams.get('password') || '')
  const ext = /^[a-z0-9]{1,8}$/i.test(extension || '') ? extension : 'mp4'
  url.pathname = url.pathname.replace(/\/(?:get|player_api)\.php$/i,'') + '/' + section + '/' + user + '/' + pass + '/' + id + '.' + ext
  url.search = ''
  return url
}

async function fetchCatalogApi(url) {
  const control = new AbortController()
  const timer = setTimeout(()=>control.abort(),20000)
  try {
    const {response} = await providerFetch(url,{signal:control.signal})
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('El proveedor rechazó la API (HTTP ' + response.status + ').')
    }
    return response
  } finally { clearTimeout(timer) }
}

// Read one element at a time from large Xtream JSON arrays.
async function* jsonArray(body) {
  for await (const chunk of jsonChunks(body)) {
    for (const object of chunk) yield object
  }
}

async function* jsonChunks(body) {
  if (!body) throw new Error('Catálogo vacío.')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let started = false, closed = false, depth = 0, quoted = false, escaped = false
  let item = ''
  try {
    for (;;) {
      let timer
      const {done,value} = await Promise.race([reader.read(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('El catálogo dejó de responder.')),45000)
      })]).finally(()=>clearTimeout(timer))
      const text = done ? decoder.decode() : decoder.decode(value,{stream:true})
      const rows = []
      for (const ch of text) {
        if (!started) {
          if (/\s/.test(ch)) continue
          if (ch !== '[') throw new Error('La API no devolvió un catálogo.')
          started = true
        } else if (!depth) {
          if (/\s|,/.test(ch)) continue
          if (ch === ']') { closed = true; break }
          if (ch !== '{') throw new Error('Entrada de catálogo inválida.')
          depth = 1
          item = ch
        } else {
          item += ch
          if (item.length > 512 * 1024) throw new Error('Entrada de catálogo demasiado grande.')
          if (escaped) escaped = false
          else if (quoted && ch === '\\') escaped = true
          else if (ch === '"') quoted = !quoted
          else if (!quoted && ch === '{') depth++
          else if (!quoted && ch === '}') {
            if (--depth === 0) { rows.push(JSON.parse(item)); item = '' }
          }
        }
      }
      if (rows.length) yield rows
      if (closed) return
      if (done) throw new Error('El catálogo quedó incompleto.')
    }
  } finally {
    await reader.cancel().catch(()=>{})
    reader.releaseLock()
  }
}

function playlistAttribute(value) {
  return String(value || '').replace(/[\r\n"]/g,' ').trim()
}

function suppliedMedia(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null
  try { return mediaDestination(value, base) } catch { return null }
}

async function catalogArt(value, base, target, key, session) {
  if (!value || typeof value !== 'string') return ''
  try {
    const url = mediaDestination(value, base)
    if (url.hostname === 'image.tmdb.org') url.protocol = 'https:'
    return await sealMedia(url, target.expires, key, session, 'art')
  } catch { return '' }
}

async function xtreamSection(request, target, key, session, section) {
  const [categoryAction, contentAction, path] = sections[section]
  const categories = new Map()
  try {
    const lookup = await fetchCatalogApi(apiLink(target.url,categoryAction))
    for await (const row of jsonArray(lookup.body)) categories.set(String(row.category_id),row.category_name)
  } catch {
    // Titles remain visible even if the provider omits category metadata.
  }
  const response = await fetchCatalogApi(apiLink(target.url,contentAction))
  const rows = jsonArray(response.body)
  const initial = await rows.next()
  let pending = initial
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode('#EXTM3U\n')) },
    async pull(controller) {
      try {
        let output = ''
        for (let n = 0; n < 64 || !output; n++) {
          const result = pending || await rows.next()
          pending = null
          if (result.done) {
            if (output) controller.enqueue(encoder.encode(output))
            controller.close()
            return
          }
          const row = result.value
          const id = section === 'series' ? row.series_id : row.stream_id
          if (!/^\d+$/.test(String(id))) continue
          const title = playlistAttribute(row.name || row.title || 'Sin título')
          const group = playlistAttribute(categories.get(String(row.category_id)) || 'Sin categoría')
          const poster = await catalogArt(row.cover || row.cover_big || row.stream_icon || row.movie_image || row.backdrop_path?.[0],target.url,target,key,session)
          const destination = section === 'series'
            ? apiLink(target.url,'get_series_info',{series_id:String(id)})
            : suppliedMedia(row.direct_source,target.url) || itemLink(target.url,path,id,section === 'live' ? 'ts' : row.container_extension)
          const link = await sealMedia(destination,target.expires,key,session,section === 'series' ? 'episodes' : 'media')
          output += '#EXTINF:-1 imperium-kind="' + section + '" group-title="' + group + '"' +
            (poster ? ' tvg-logo="' + poster + '"' : '') + ',' + title + '\n' + link + '\n'
        }
        controller.enqueue(encoder.encode(output))
      } catch (error) { controller.error(error) }
    },
    async cancel() { await rows.return() }
  })
  return new Response(stream,{headers:{'Content-Type':'audio/x-mpegurl;charset=utf-8','Cache-Control':'private,no-store'}})
}

async function relayEpisodes(request, env, token) {
  if (request.method !== 'GET') return reply({error:'Método no admitido.'},405)
  const session = readPlayerSession(request)
  let key, target
  try {
    key = await playerKey(env)
    target = await openMedia(token,key,session,'episodes')
  } catch { return reply({error:'La sesión de la serie venció.'},403) }
  try {
    const data = JSON.parse(await providerText(await fetchCatalogApi(target.url)))
    const episodes = []
    for (const [season, rows] of Object.entries(data.episodes || {})) {
      if (!Array.isArray(rows)) continue
      for (const [index,row] of rows.entries()) {
        if (!/^\d+$/.test(String(row.id))) continue
        const link = suppliedMedia(row.direct_source,target.url) || itemLink(target.url,'series',row.id,row.container_extension)
        episodes.push({season:Number(row.season || season),episode:Number(row.episode_num || index+1),
          name:playlistAttribute(row.title),url:await sealMedia(link,target.expires,key,session)})
      }
    }
    const rawTrailer=String(data.info?.youtube_trailer||'').trim()
    let trailer=/^[A-Za-z0-9_-]{11}$/.test(rawTrailer)?rawTrailer:''
    if(!trailer)try{
      const video=new URL(rawTrailer)
      const host=video.hostname
      const id=host==='youtu.be'?video.pathname.split('/')[1]:['youtube.com','www.youtube.com','m.youtube.com'].includes(host)?video.searchParams.get('v'):''
      if(/^[A-Za-z0-9_-]{11}$/.test(id||''))trailer=id
    }catch{}
    return reply({episodes,trailer})
  } catch { return reply({error:'No se pudieron cargar los episodios del proveedor.'},502) }
}
