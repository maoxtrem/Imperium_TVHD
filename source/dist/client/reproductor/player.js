'use strict'
const $ = id => document.getElementById(id)
const video = $('video')
const PAGE_SIZE = 75
const labels = {live:"En vivo", movie:"Películas", series:"Series"}
let catalog = []
let selectedSeries
let episodeLoad
let request
let hls
let transport
let playbackAttempt = 0
let nativeFailure
let active
let playbackTimer
let displayed = []
let pageIndex = 0

function message(text, error = false) {
  const status = $('status')
  status.textContent = text
  status.hidden = !text
  status.dataset.error = error
}

function mediaUrl(input, base) {
  const url = new URL(input, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Enlace no válido.')
  return url
}

function metadata(line) {
  let quoted = false
  let separator = -1
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted
    else if (line[i] === ',' && !quoted) {
      separator = i
      break
    }
  }
  const fields = separator < 0 ? line : line.slice(0, separator)
  return {
    name: separator < 0 ? '' : line.slice(separator + 1).trim(),
    group: fields.match(/\bgroup-title="([^"]*)"/i)?.[1]?.trim(),
    kind: fields.match(/\bimperium-kind="(live|movie|series)"/i)?.[1],
    art: fields.match(/\btvg-logo="(\/reproductor\/portada\/[A-Za-z0-9_.-]+|https:\/\/image\.tmdb\.org\/t\/p\/[a-z0-9]+\/[a-z0-9_.-]+)"/i)?.[1]
  }
}

function mediaItem(line, base, meta, number) {
  if (!base && !/^https?:\/\//i.test(line)) throw new Error('Enlace relativo sin servidor.')
  const url = mediaUrl(line, base)
  const name = meta.name || 'Canal ' + number
  const group = meta.group || 'Sin categoría'
  const episodeList = url.pathname.startsWith('/reproductor/episodios/')
  const playbackPath = url.pathname.match(/^\/reproductor\/media\/(live|movie|series)\//)?.[1]
  const kind = meta.kind || (episodeList ? 'series' : playbackPath) ||
    (/\/(series|episodes)\//i.test(url.pathname) ? 'series' : /\/(movies?|vod)\//i.test(url.pathname) ? 'movie' : 'live')
  return {url:url.href, name, search:name.toLocaleLowerCase('es'), group, kind, art:meta.art, episodeList, hls:false}
}

async function parseCatalog(body, base, signal, onProgress = () => {}) {
  const result = []
  let meta = {}
  let skipped = 0
  let first = true
  let bytes = 0
  let rows = 0
  let lastProgress = 0
  for await (const line of playlistLines(body,{signal,onBytes:total => { bytes = total }})) {
    if (!line) continue
    if (first && line.startsWith('<')) throw new Error('El servidor devolvió una página web en lugar de una lista M3U.')
    first = false
    if (!result.length && /^#EXT-X-/i.test(line)) return {result, skipped, hls:true}
    if (/^#EXTINF:/i.test(line)) {
      meta = metadata(line)
    } else if (/^#EXTGRP:/i.test(line)) {
      meta.group = line.slice(8).trim()
    } else if (line.startsWith('#IMPERIUM-SKIPPED:')) {
      skipped += Number(line.slice(18)) || 0
    } else if (!line.startsWith('#')) {
      try {
        result.push(mediaItem(line, base, meta, result.length + 1))
      } catch {
        skipped++
      }
      meta = {}
    }
    if (++rows % 2048 === 0) {
      const now = Date.now()
      if (now - lastProgress >= 200) {
        lastProgress = now
        onProgress(result.length, bytes)
      }
      await new Promise(resolve => setTimeout(resolve, 0))
      signal?.throwIfAborted()
    }
  }
  return {result, skipped, hls:false}
}

function setLoading(loading) {
  $('cancel-load').hidden = !loading
  for (const control of $('sources').querySelectorAll('input,select,button')) control.disabled = loading
}

async function load(work) {
  request?.abort()
  const controller = new AbortController()
  request = controller
  setLoading(true)
  try {
    await work(controller.signal)
  } catch (error) {
    if (request === controller) {
      message(error.message || 'No se pudo abrir la lista.', true)
    }
  } finally {
    if (request === controller) {
      request = undefined
      setLoading(false)
    }
  }
}

async function fetchHeaders(url, options, signal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.throwIfAborted()
  signal.addEventListener('abort', abort, {once:true})
  const timer = setTimeout(abort, 35000)
  try {
    return await fetch(url, {...options, signal:controller.signal})
  } catch (error) {
    if (controller.signal.aborted && !signal.aborted) {
      throw new Error('El servidor tardó demasiado en responder. Intenta de nuevo.')
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

async function fetchCatalog(value, signal, section) {
  const url = new URL(value, location.origin)
  if (url.origin !== location.origin || !url.pathname.startsWith('/reproductor/catalogo/')) {
    throw new Error('La lista asignada no está disponible para este reproductor.')
  }
  if (section) url.searchParams.set('seccion',section)
  const response = await fetchHeaders(url, {credentials:'same-origin', cache:'no-store'}, signal)
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error || 'El proveedor rechazó la lista (HTTP ' + response.status + ').')
  }
  return parseCatalog(response.body, response.url || url.href, signal, count => {
    message('Cargando catálogo… ' + count.toLocaleString('es') + ' entradas')
  })
}

function setCatalog(items) {
  stop()
  catalog = items
  $('sources').hidden = true
  $('tabs').hidden = false
  $('clear').hidden = false
  const count = {live:0,movie:0,series:0}
  for (const item of items) count[item.kind]++
  for (const kind of Object.keys(count)) $('count-'+kind).textContent =
    count[kind].toLocaleString('es') + (kind === 'series' ? ' títulos' : kind === 'live' ? ' canales' : ' títulos')
  showView('home')
}

function showView(view) {
  if (!catalog.length) return
  episodeLoad?.abort()
  const home = view === 'home'
  if (!home && !labels[view]) return
  stop()
  message('')
  selectedSeries = undefined
  $('episodes').hidden = true
  $('dashboard').hidden = !home
  $('workspace').hidden = home
  for (const button of $('tabs').querySelectorAll('button')) {
    if (button.dataset.view === view) button.setAttribute('aria-current','page')
    else button.removeAttribute('aria-current')
  }
  if (home) return
  $('kind').value = view
  $('workspace').classList.toggle('vod',view !== 'live')
  $('catalog-title').textContent = labels[view]
  $('query').value = ''
  updateGroups()
  render()
}

function updateGroups() {
  const kind = $('kind').value
  const groups = new Set()
  for (const item of catalog) if (item.kind === kind) groups.add(item.group)
  const select = $('group')
  const list = $('group-links')
  select.replaceChildren(new Option('Todas', ''))
  list.replaceChildren()
  for (const [label,value] of [['Todas',''],...[...groups].map(group=>[group,group])]) {
    if (value) select.add(new Option(label,value))
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'group-button'
    button.textContent = label
    button.dataset.group = value
    button.setAttribute('aria-current',String(!value))
    button.addEventListener('click',()=>{
      select.value = value
      for (const row of list.children) row.setAttribute('aria-current',String(row===button))
      render()
    })
    list.append(button)
  }
}

function seriesCards(items) {
  const groups = new Map()
  for (const item of items) {
    if (item.episodeList) { groups.set(item.url,item); continue }
    const match = item.name.match(/^(.*?)[\s._-]*S(\d{1,2})\s*E(\d{1,3})\b/i)
    if (!match || !match[1].trim() || /^(?:https?:)/i.test(match[1])) {
      groups.set(item.url,item)
      continue
    }
    const name = match[1].trim()
    const key = item.group + '\0' + name.toLocaleLowerCase('es')
    if (!groups.has(key)) groups.set(key,{name,group:item.group,kind:'series',art:item.art,episodes:[]})
    groups.get(key).episodes.push({item,season:Number(match[2]),episode:Number(match[3])})
  }
  return [...groups.values()]
}

async function showEpisodes(series) {
  episodeLoad?.abort()
  const controller = new AbortController()
  episodeLoad = controller
  stop()
  selectedSeries = series
  $('now').textContent = series.name
  $('playing-group').textContent = series.group
  const host = $('episodes')
  host.replaceChildren()
  host.hidden = false
  let episodes = series.episodes || []
  if (series.episodeList) {
    message('Cargando temporadas y episodios…')
    try {
      const response = await fetchHeaders(series.url,{credentials:'same-origin',cache:'no-store'},controller.signal)
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'No se pudo abrir esta serie.')
      if (controller.signal.aborted) return
      if(data.trailer&&/^[a-zA-Z0-9_-]{11}$/.test(data.trailer)){
        const trailer=document.createElement('a')
        trailer.className='channel'
        trailer.href='https://www.youtube.com/watch?v='+data.trailer
        trailer.target='_blank'
        trailer.rel='noopener noreferrer'
        trailer.textContent='▶ Tráiler'
        host.append(trailer)
      }
      episodes = data.episodes.map(row=>({
        season:row.season,episode:row.episode,
        item:{kind:'series',name:row.name || series.name,group:series.group,url:new URL(row.url,location.origin).href}
      }))
    } catch (error) {
      if (!controller.signal.aborted) message(error.message,true)
      return
    }
  }
  if (controller.signal.aborted) return
  if (!episodes.length) { message('El proveedor aún no incluyó episodios para esta serie.'); return }
  message('')
  for (const {item,season,episode} of episodes.slice().sort((a,b)=>a.season-b.season||a.episode-b.episode)) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'channel'
    button.textContent = 'Temporada ' + season + ' · Episodio ' + episode
    button.title = item.name
    button.addEventListener('click',()=>play(item))
    host.append(button)
  }
  render(false,false)
  host.firstElementChild?.focus()
}

function render(reset = true, resetScroll = true) {
  if (reset) pageIndex = 0
  const query = $('query').value.toLocaleLowerCase('es').trim()
  const group = $('group').value
  const kind = $('kind').value
  const matches = catalog.filter(item => kind === item.kind &&
    (!group || item.group === group) && (!query || item.search.includes(query)))
  const results = kind === 'series' ? seriesCards(matches) : matches
  pageIndex = Math.max(0, Math.min(pageIndex, Math.ceil(results.length / PAGE_SIZE) - 1))
  const start = pageIndex * PAGE_SIZE
  const end = Math.min(start + PAGE_SIZE, results.length)
  $('results').textContent = results.length > PAGE_SIZE
    ? (start + 1).toLocaleString('es') + '–' + end.toLocaleString('es') + ' de ' + results.length.toLocaleString('es')
    : results.length.toLocaleString('es') + (results.length === 1 ? ' resultado' : ' resultados')
  const fragment = document.createDocumentFragment()
  displayed = results.slice(start, end)
  for (const [index, item] of displayed.entries()) {
    const row = document.createElement('li')
    const button = document.createElement('button')
    button.className = 'channel'
    button.dataset.item = index
    button.type = 'button'
    button.setAttribute('aria-current',String(active === item || ((item.episodes || item.episodeList) && selectedSeries?.name === item.name && selectedSeries?.group === item.group)))
    const mark = document.createElement(kind === 'live' ? 'small' : 'span')
    mark.className = kind === 'live' ? '' : 'card-art'
    mark.setAttribute('aria-hidden','true')
    mark.textContent = kind === 'live' ? String(start+index+1) : kind === 'movie' ? '▷' : '▤'
    if (kind !== 'live' && item.art) {
      const image = document.createElement('img')
      image.alt = ''
      image.loading = 'lazy'
      image.src = item.art
      image.addEventListener('error',()=>{mark.textContent = kind === 'movie' ? '▷' : '▤'},{once:true})
      mark.replaceChildren(image)
    }
    const title = document.createElement('span')
    title.textContent = item.name
    button.append(mark,title)
    button.addEventListener('click', () => item.episodes || item.episodeList ? showEpisodes(item) : play(item))
    row.append(button)
    fragment.append(row)
  }
  $('entries').replaceChildren(fragment)
  if (resetScroll) $('entries').scrollTop = 0
  $('previous').hidden = start === 0
  $('more').hidden = end === results.length
}

function closeFullscreen() {
  const frame = $('watch-frame')
  frame.classList.remove('expanded')
  $('restore-screen').hidden = true
  if (document.fullscreenElement === frame) document.exitFullscreen().catch(()=>{})
}

async function expandPlayer() {
  if (!active) return
  const frame = $('watch-frame')
  if (document.fullscreenElement === frame || frame.classList.contains('expanded')) return closeFullscreen()
  $('restore-screen').hidden = false
  try {
    if (!frame.requestFullscreen) throw new Error('No Fullscreen API')
    await frame.requestFullscreen()
  } catch {
    frame.classList.add('expanded')
  }
  $('restore-screen').focus()
}

function attachTransportBar(video, menu, parent, fullscreen, translate=(es)=>es){
 const root=document.createElement('div')
 root.className='imp-player-ui'
 const bar=document.createElement('div')
 bar.className='imp-player-controls'
 const icon=(glyph,label,action)=>{
  const button=document.createElement('button')
  button.type='button';button.className='imp-player-icon'
  button.textContent=glyph;button.title=label;button.setAttribute('aria-label',label)
  button.onclick=action
  return button
 }
 const play=icon('▶',translate('Reproducir','Play'),()=>{
  if(video.paused)video.play().catch(()=>{})
  else video.pause()
 })
 const seek=document.createElement('input')
 seek.type='range';seek.min='0';seek.max='0';seek.step='1';seek.disabled=true
 seek.setAttribute('aria-label',translate('Posición de reproducción','Playback position'))
 seek.oninput=()=>{if(Number.isFinite(video.duration))video.currentTime=Number(seek.value)}
 const clock=document.createElement('span')
 clock.className='imp-player-time'
 const format=seconds=>{
  if(!Number.isFinite(seconds)||seconds<0)return '0:00'
  const minutes=Math.floor(seconds/60)
  return minutes+':'+String(Math.floor(seconds%60)).padStart(2,'0')
 }
 const update=()=>{
  const duration=video.duration
  seek.disabled=!Number.isFinite(duration)||duration<=0
  seek.max=seek.disabled?'0':String(Math.floor(duration))
  if(document.activeElement!==seek)seek.value=String(Math.floor(video.currentTime||0))
  clock.textContent=format(video.currentTime)+' / '+format(duration)
 }
 const playback=()=>{
  const label=video.paused?translate('Reproducir','Play'):translate('Pausar','Pause')
  play.textContent=video.paused?'▶':'❚❚'
  play.title=label;play.setAttribute('aria-label',label)
 }
 const mute=icon('♪',translate('Silenciar','Mute'),()=>{video.muted=!video.muted})
 const volume=()=>{
  const label=video.muted?translate('Activar sonido','Unmute'):translate('Silenciar','Mute')
  mute.textContent=video.muted?'♪̸':'♪'
  mute.title=label;mute.setAttribute('aria-label',label);mute.setAttribute('aria-pressed',String(video.muted))
 }
 const toggle=icon('⚙',translate('Audio y subtítulos','Audio and subtitles'),()=>{
  menu.hidden=!menu.hidden
  toggle.setAttribute('aria-expanded',String(!menu.hidden))
 })
 const close=()=>{
  menu.hidden=true;toggle.setAttribute('aria-expanded','false')
 }
 toggle.setAttribute('aria-expanded','false')
 if(menu.id)toggle.setAttribute('aria-controls',menu.id)
 menu.hidden=true
 bar.append(play,seek,clock,mute,toggle)
 if(fullscreen)bar.append(icon('⛶',translate('Pantalla completa','Fullscreen'),fullscreen))
 root.append(menu,bar);parent.appendChild(root)
 for(const type of ['loadedmetadata','durationchange','timeupdate','emptied','seeked'])video.addEventListener(type,update)
 for(const type of ['play','pause','ended','emptied'])video.addEventListener(type,playback)
 video.addEventListener('volumechange',volume)
 update();playback();volume()
 return {root,close,play}
}

const webControls=attachTransportBar(video,$('web-tracks'),$('watch-frame'),expandPlayer)
webControls.root.hidden=true

function updateTracks(){
  try{syncTracks()}
  catch{webControls.root.hidden=true;video.controls=true}
}
function syncTracks(){
  const show=Boolean(active&&active.kind!=='live')
  webControls.root.hidden=!show
  video.controls=!show
  if(!show){webControls.close();return}
  const engineAudio=hls?.audioTracks||[],engineSubs=hls?.subtitleTracks||[]
  const useHlsAudio=engineAudio.length>0,useHlsSubs=engineSubs.length>0
  const audio=useHlsAudio?engineAudio:Array.from(video.audioTracks||[])
  const subs=useHlsSubs?engineSubs:Array.from(video.textTracks||[]).filter(x=>['captions','subtitles','forced'].includes(x.kind))
  function selectTracks(select,tracks,selected,placeholder,always=false){
    select.replaceChildren()
    if(always||!tracks.length)select.add(new Option(placeholder,'-1'))
    tracks.forEach((track,index)=>select.add(new Option(track.name||track.label||track.lang||track.language||'Pista '+(index+1),String(index))))
    select.value=String(selected)
    if(select.selectedIndex<0&&select.options.length)select.selectedIndex=0
    select.disabled=!tracks.length
  }
  const a=$('web-audio'),t=$('web-subtitles')
  selectTracks(a,audio,useHlsAudio?hls.audioTrack:audio.findIndex(x=>x.enabled),'Audio del video')
  selectTracks(t,subs,useHlsSubs?(hls.subtitleDisplay?hls.subtitleTrack:-1):subs.findIndex(x=>x.mode==='showing'),subs.length?'Desactivados':'Sin subtítulos',true)
  a.onchange=()=>{
    const index=Number(a.value)
    if(useHlsAudio&&hls)hls.audioTrack=index
    else audio.forEach((track,row)=>{track.enabled=index===row})
  }
  t.onchange=()=>{
    const index=Number(t.value)
    if(useHlsSubs&&hls){hls.subtitleTrack=index;hls.subtitleDisplay=index>=0}
    else subs.forEach((track,row)=>{track.mode=index===row?'showing':'disabled'})
  }
}
video.addEventListener('loadedmetadata',updateTracks)
for(const list of [video.audioTracks,video.textTracks]){
  for(const event of ['addtrack','removetrack','change'])list?.addEventListener?.(event,updateTracks)
}

function resetPlaybackEngine() {
  webControls.close()
  clearTimeout(playbackTimer)
  playbackAttempt++
  nativeFailure = undefined
  hls?.destroy()
  hls = undefined
  transport?.destroy()
  transport = undefined
  video.pause()
  video.removeAttribute('src')
  video.load()
}

function stop() {
  closeFullscreen()
  $('expand').disabled = true
  active = undefined
  resetPlaybackEngine()
  $('retry').hidden = true
  $('stop').disabled = true
  $('now').textContent = 'Selecciona un canal'
  $('playing-group').textContent = ''
  updateTracks()
}

function playbackFailed(text) {
  clearTimeout(playbackTimer)
  $('retry').hidden = false
  message(text, true)
}

function requestPlayback(item, attempt) {
  video.play().catch(error => {
    if (active === item && attempt === playbackAttempt && error.name === 'NotAllowedError') {
      clearTimeout(playbackTimer)
      message('Pulsa reproducir en el video para iniciar la señal.')
    }
  })
}

function play(item, retry = false) {
  if (active === item && !retry) return expandPlayer()
  stop()
  if (!selectedSeries || item.kind !== 'series') $('episodes').hidden = true
  message('')
  active = item
  updateTracks()
  const url = new URL(item.url)
  $('now').textContent = item.name
  $('playing-group').textContent = item.group
  $('stop').disabled = false
  $('expand').disabled = false
  for (const button of $('entries').querySelectorAll('.channel')) button.setAttribute('aria-current', 'false')
  const button = Array.from($('entries').querySelectorAll('.channel')).find(element => element.dataset.item === String(displayed.indexOf(item)))
  button?.setAttribute('aria-current', 'true')
  if (url.origin !== location.origin || !url.pathname.startsWith('/reproductor/media/')) {
    playbackFailed('Esta señal no está habilitada en el panel de Imperium.')
    return
  }
  const live = item.kind === 'live' && !/\.(?:mp4|webm|m4v|mp3)$/i.test(url.pathname)
  const hlsSource = /\.m3u8$/i.test(url.pathname)
  const tsSource = /\.ts$/i.test(url.pathname)
  const formats = live
    ? (hlsSource ? ['original-hls','ts','legacy-ts'] : tsSource ? ['original-ts','hls','legacy-ts'] : ['original-ts','ts','hls'])
    : hlsSource ? ['original-hls'] : tsSource ? ['original-ts','native'] : ['native']
  startStream(item, url, formats)
}

function startStream(item, source, formats, index = 0) {
  resetPlaybackEngine()
  const attempt = playbackAttempt
  const mode = formats[index]
  const url = new URL(source)
  if (mode !== 'native') url.searchParams.set('formato', mode)
  const isHls = mode.endsWith('hls')
  const isTs = mode.endsWith('ts')
  const current = () => active === item && playbackAttempt === attempt
  const fail = (status, upstreamStatus) => {
    if (!current()) return
    if (Number(status) === 403) {
      playbackFailed('La sesión de video terminó. Cierra sesión y vuelve a entrar.')
      return
    }
    const target = item.kind === 'movie' ? 'la película' : item.kind === 'series' ? 'el episodio' : 'el canal'
    if (index + 1 < formats.length) {
      startStream(item, source, formats, index + 1)
      return
    }
    if (Number(status) === 424) {
      const code = [401,403].includes(Number(upstreamStatus)) ? ' (HTTP ' + Number(upstreamStatus) + ')' : ''
      resetPlaybackEngine()
      playbackFailed('Tu cuenta abrió el catálogo. El servidor de video denegó la reproducción de ' + target + code + '.')
      return
    }
    const messages = {
      421:'El destino de video del proveedor no pudo verificarse.',
      424:'El proveedor rechazó el acceso a ' + target + '.',
      429:'El proveedor limitó las conexiones. Cierra el video en otro dispositivo y reintenta.',
      504:'El proveedor tardó demasiado en responder.'
    }
    const suffix = Number(status) >= 400 ? ' (HTTP ' + Number(status) + ')' : ''
    resetPlaybackEngine()
    playbackFailed(messages[status] || 'No se pudo reproducir ' + target + suffix + '. Reintenta o selecciona otro título.')
  }
  message(isTs ? 'Probando el formato MPEG-TS…' : 'Conectando con la señal…')
  playbackTimer = setTimeout(() => { if (current() && video.readyState < 2) fail(504) }, 42000)
  if (isHls && !video.canPlayType('application/vnd.apple.mpegurl') && window.Hls?.isSupported()) {
    hls = new Hls({
      manifestLoadPolicy:{default:{
        ...Hls.DefaultConfig.manifestLoadPolicy.default,
        maxTimeToFirstByteMs:37000,
        maxLoadTimeMs:40000
      }}
    })
    hls.on(Hls.Events.ERROR, (_event, detail) => {
      if (detail.fatal) fail(detail.response?.code,detail.networkDetails?.getResponseHeader?.('X-Imperium-Estado'))
    })
    for(const event of [Hls.Events.AUDIO_TRACKS_UPDATED,Hls.Events.SUBTITLE_TRACKS_UPDATED,Hls.Events.AUDIO_TRACK_SWITCHED]){
      if(event)hls.on(event,()=>{if(current())updateTracks()})
    }
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (current()) requestPlayback(item, attempt)
    })
    hls.loadSource(url.href)
    hls.attachMedia(video)
    return
  }
  if (isTs) {
    const engine = window.mpegts
    if (!engine?.isSupported()) {
      fail()
      return
    }
    transport = engine.createPlayer({type:'mpegts', isLive:item.kind === 'live', url:url.href}, {
      enableStashBuffer:false, enableWorker:false
    })
    transport.on(engine.Events.ERROR, (_type, _detail, info) => fail(info?.code))
    transport.attachMediaElement(video)
    transport.load()
    requestPlayback(item, attempt)
    return
  }
  nativeFailure = fail
  video.src = url.href
  requestPlayback(item, attempt)
}

async function clear() {
  episodeLoad?.abort()
  request?.abort()
  request = undefined
  stop()
  catalog = []
  displayed = []
  $('entries').replaceChildren()
  $('account-form').reset()
  $('workspace').hidden = true
  $('dashboard').hidden = true
  $('tabs').hidden = true
  $('sources').hidden = false
  $('clear').hidden = true
  setLoading(true)
  message('')
  try {
    await fetchHeaders('/reproductor/salir', {method:'POST'}, new AbortController().signal)
  } catch {
    // The cleared page holds no prior catalogue or playback links.
  } finally {
    setLoading(false)
    $('username').focus()
  }
}

async function accessAccount(credentials, signal) {
  message('Validando el acceso y descargando la lista del proveedor…')
  const response = await fetchHeaders('/reproductor/acceso', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify(credentials), cache:'no-store'
  }, signal)
  let data
  try {
    data = await response.json()
  } catch {
    throw new Error('El servidor del reproductor no pudo completar la solicitud (HTTP ' + response.status + ').')
  }
  if (!response.ok || !data.lists?.length) throw new Error(data.error || 'Tu cuenta no tiene listas.')
  signal.throwIfAborted()
  message('Cargando tu catálogo…')
  const entries = []
  let skipped = 0
  let errors = 0
  let lastError
  for (const list of data.lists) {
    const missing = new Set()
    for (const section of ['live','movie','series']) {
      try {
        const {result,skipped:omitted} = await fetchCatalog(list.url,signal,section)
        for (const item of result) if (item.kind === section) entries.push(item)
        skipped += omitted
      } catch (error) {
        signal.throwIfAborted()
        missing.add(section)
        lastError = error
      }
    }
    if (!missing.size) continue
    try {
      const {result,skipped:omitted} = await fetchCatalog(list.url,signal)
      for (const item of result) if (missing.has(item.kind)) entries.push(item)
      skipped += omitted
    } catch (error) {
      signal.throwIfAborted()
      errors++
      lastError = error
    }
  }
  if (!entries.length) throw lastError || new Error('Tu cuenta no tiene canales para reproducir.')
  setCatalog(entries)
  message(errors ? 'No fue posible abrir todas las listas asignadas.' :
    skipped ? skipped.toLocaleString('es') + ' señales de orígenes no habilitados se omitieron.' : '')
}

$('account-form').addEventListener('submit', event => {
  event.preventDefault()
  const username = $('username').value.trim()
  const password = $('password').value
  $('password').value = ''
  load(signal => accessAccount({username,password}, signal))
})
$('cancel-load').addEventListener('click', () => {
  request?.abort()
  request = undefined
  setLoading(false)
  message('Carga cancelada.')
})
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click',()=>showView(button.dataset.view))
$('home-link').addEventListener('click',()=>showView('home'))
$('expand').addEventListener('click',expandPlayer)
$('restore-screen').addEventListener('click',closeFullscreen)
document.addEventListener('fullscreenchange',()=>{
  if (!document.fullscreenElement && !$('watch-frame').classList.contains('expanded')) $('restore-screen').hidden = true
})
document.addEventListener('keydown',event=>{
  if ((event.key === 'Escape' || event.key === 'BrowserBack') && $('watch-frame').classList.contains('expanded')) {
    event.preventDefault()
    closeFullscreen()
  }
})
$('group').addEventListener('change', () => render())
$('query').addEventListener('input', () => render())
$('previous').addEventListener('click', () => { pageIndex--; render(false) })
$('more').addEventListener('click', () => { pageIndex++; render(false) })
$('retry').addEventListener('click', () => { if (active) play(active,true) })
$('stop').addEventListener('click', () => { stop(); message(''); render(false) })
$('clear').addEventListener('click', clear)
video.addEventListener('error', () => {
  if (active && video.error) nativeFailure?.()
})
video.addEventListener('playing', () => {
  clearTimeout(playbackTimer)
  $('retry').hidden = true
  if (active) message('')
})
$('entries').addEventListener('keydown', event => {
  if (!['ArrowDown','ArrowUp'].includes(event.key)) return
  const element = event.target.closest('li')
  const next = event.key === 'ArrowDown' ? element?.nextElementSibling : element?.previousElementSibling
  if (next) {
    event.preventDefault()
    next.querySelector('button')?.focus()
  }
})
