async function pushDNS(env){
 const rows=(await env.DB.prepare("SELECT id,data FROM panel_records WHERE kind='dns' ORDER BY rowid").all()).results
 const config=rows.map(({id,data})=>{
 const {name,url}=JSON.parse(data)
 if(!validDNS(url)||!name.trim())throw Error('Revisa el nombre y la URL del servidor.')
 return {id,name:name.trim(),url:url.trim().replace(/\/+$/,'')}
 })
 return bridge(env,{op:'dns',config})
}
async function bridge(env,body){
 if(!env.PAIR_SECRET||!env.PAIR_ENDPOINT)throw Error('Falta configurar la conexión al servidor de equipos.')
 let endpoint
 try{endpoint=new URL(env.PAIR_ENDPOINT);if(!['http:','https:'].includes(endpoint.protocol))throw Error()}catch{throw Error('La conexión al servidor de equipos no está configurada.')}
 const r=await fetch(endpoint.href,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(body.op==='demoInventory'?23000:body.op==='demoStatus'?11000:8000),headers:{'Content-Type':'application/json','X-Imperium':env.PAIR_SECRET},body:JSON.stringify(body)})
 if(!r.ok)throw Error('Servidor de equipos no disponible ('+r.status+').')
 const j=await r.json()
 if(j.error)throw Error(j.error)
 return j
}
async function assign(env,client,user,op,proof){
 if(!user.secret)throw Error('Guarda la contraseña del usuario antes de vincular.')
 const enc=new TextEncoder(),bytes=text=>Uint8Array.from(atob(text),c=>c.charCodeAt(0))
 const key=await crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',enc.encode(env.PLAYLIST_KEY)),'AES-GCM',false,['decrypt'])
 const password=new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(user.secret.iv),additionalData:enc.encode(client)},key,bytes(user.secret.value)))
 const base=user.direct||JSON.parse((await env.DB.prepare("SELECT data FROM panel_records WHERE id=? AND kind='dns'").bind(user.dns).first())?.data||'{}').url
 if(!validDNS(base))throw Error('Revisa la dirección del servidor.')
 const url=base.replace(/\/+$/,'')+'/get.php?username='+encodeURIComponent(user.username)+'&password='+encodeURIComponent(password)+'&type=m3u_plus&output=ts'
 const expires=Date.parse(user.until+'Z')
 if(op==='live'){
 if(expires<=Date.now())throw Error('Renueva el vencimiento antes de activar.')
 if(user.from&&Date.parse(user.from+'T00:00:00Z')>Date.now())throw Error('La fecha de inicio del servicio aún no ha llegado.')
 }
 return bridge(env,{op,mac:user.mac,proof,client,expires,playlist:{id:'1',name:user.name,type:'xc',url,is_protected:String(user.protect)}})
}
async function settingsForTV(env,data){
 const config=Object.fromEntries(['sport','agenda','tvTheme','loginTheme','message','subject','title','welcome','url','version'].map(k=>[k,data[k]]))
 config.hours=24
 if(data.demoPlaylistSecret){
  const enc=new TextEncoder(),dec=new TextDecoder(),secret=data.demoPlaylistSecret
  const key=await crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',enc.encode(env.PLAYLIST_KEY)),'AES-GCM',false,['decrypt'])
  config.demoPlaylist=dec.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(secret.iv),additionalData:enc.encode('demoPlaylist')},key,Uint8Array.from(atob(secret.value),c=>c.charCodeAt(0))))
 }else config.demoPlaylist=''
 return config
}
async function syncPanelSettings(env,data,stored=JSON.stringify(data)){
 const config=await settingsForTV(env,data)
 const expected=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(config.demoPlaylist))),b=>b.toString(16).padStart(2,'0')).join('')
 const receipt=await bridge(env,{op:'settings',config})
 if(receipt.demoRevision!==expected)throw Error('La TV todavía no confirmó la lista enviada.')
 await env.DB.prepare("UPDATE panel_records SET data=json_set(data,'$.tvSyncPending',json('false'),'$.tvSyncedAt',?) WHERE id='settings' AND data=?").bind(new Date().toISOString(),stored).run()
}
async function retrySettings(env){
 for(const delay of [1000,3000]){
  await new Promise(resolve=>setTimeout(resolve,delay))
  const record=await env.DB.prepare("SELECT data FROM panel_records WHERE id='settings'").first()
  const latest=JSON.parse(record?.data||'{}')
  if(!latest.tvSyncPending)return
  try{await syncPanelSettings(env,latest,record.data);return}catch{}
 }
}
const page=PAGE
function validDNS(value){
 try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!u.search&&!u.hash&&!/\s/.test(value)}catch{return false}
}
function demoLink(data){
 if(data?.source==='remove')return null
 let link
 if(data?.source==='m3u'){
  link=String(data.demoPlaylist||'').trim()
  if(!link)throw Error('Pega el enlace M3U de la demo.')
 }else if(data?.source==='account'){
  const base=String(data.demoBase||'').trim(),user=String(data.demoUser||'').trim(),password=String(data.demoPassword||'')
  if(!validDNS(base)||!user||!password||user.length>256||password.length>512)throw Error('Completa el DNS, el usuario y la contraseña de la demo.')
  const url=new URL(base)
  url.pathname=url.pathname.replace(/\/get\.php$/i,'').replace(/\/+$/,'')+'/get.php'
  url.search=new URLSearchParams({username:user,password,type:'m3u_plus',output:'ts'})
  link=url.href
 }else throw Error('Selecciona la fuente de la demo.')
 try{
  const url=new URL(link)
  if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.username||url.password||url.hash||link.length>4096)throw Error()
  return url.href
 }catch{throw Error('Ingresa un enlace M3U válido que empiece con HTTP o HTTPS.')}
}
async function storeDemo(env,link){
 let secret=null
 if(link){
  if(!env.PLAYLIST_KEY)throw Error('Falta el cifrado de la demo.')
  const encoder=new TextEncoder(),iv=crypto.getRandomValues(new Uint8Array(12))
  const cipher=await crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',encoder.encode(env.PLAYLIST_KEY)),'AES-GCM',false,['encrypt'])
  const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode('demoPlaylist')},cipher,encoder.encode(link))
  secret={iv:Array.from(iv),value:btoa(String.fromCharCode(...new Uint8Array(encrypted)))}
 }
 const update=JSON.stringify({demoPlaylistSecret:secret,tvSyncPending:true,tvSyncedAt:null})
 return env.DB.prepare(
  "INSERT INTO panel_records VALUES('settings','settings',json_patch('{}',?)) ON CONFLICT(id) DO UPDATE SET data=json_patch(panel_records.data,?) WHERE panel_records.kind='settings' RETURNING data"
 ).bind(update,update).first()
}
function accountDate(value,dateOnly=false){
 if(value==null||value==='')return ''
 const input=String(value).trim()
 if(/^\d{4}-\d{2}-\d{2}$/.test(input)){
  if(!dateOnly)return ''
  const day=new Date(input+'T00:00:00Z')
  return Number.isFinite(+day)&&day.toISOString().slice(0,10)===input?input:''
 }
 let timestamp
 if(/^\d{9,13}$/.test(input)){
  const amount=Number(input)
  timestamp=input.length<=10?amount*1000:amount
 }else if(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(input)){
  timestamp=Date.parse(input.replace(' ','T'))
 }else return ''
 const date=new Date(timestamp)
 if(!Number.isFinite(+date)||date.getUTCFullYear()<1990||date.getUTCFullYear()>9999)return ''
 return date.toISOString().slice(0,dateOnly?10:16)
}

async function lookupAccountDates(req,env,data){
 const fail=error=>Response.json({error},{headers:{'Cache-Control':'no-store'}})
 const {direct,username,password}=data||{}
 if(typeof direct!=='string'||!validDNS(direct)||typeof username!=='string'||!username.trim()||username.length>256||
    typeof password!=='string'||!password||password.length>512)return fail('Escribe el DNS, el usuario y la contraseña para consultar las fechas.')
 const url=new URL(direct)
 const approvedDemo=['http://line.unseentv.online','https://line.unseentv.online']
 if(!playerOrigins.has(url.origin)&&!approvedDemo.includes(url.origin))return fail('Este servidor aún no está habilitado para consultar fechas automáticamente. Puedes ingresarlas en el formulario.')
 if(!env.PLAYLIST_KEY)return fail('La consulta de fechas no está disponible.')
 try{
  const period=Math.floor(Date.now()/600000)
  const ip=req.headers.get('CF-Connecting-IP')||'unknown'
  const encoded=encoder.encode(env.PLAYLIST_KEY+':account-dates:'+period+':'+ip)
  const key=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoded)),n=>n.toString(16).padStart(2,'0')).join('')
  await env.DB.prepare('DELETE FROM web_login_limits WHERE period < ?').bind(period-1).run()
  const limit=await env.DB.prepare(
   'INSERT INTO web_login_limits (id, period, attempts) VALUES (?, ?, 1) '+
   'ON CONFLICT(id) DO UPDATE SET attempts=attempts+1 WHERE attempts<20 RETURNING attempts'
  ).bind(key,period).first()
  if(!limit)return fail('Se alcanzó el límite de consultas. Vuelve a intentarlo en unos minutos.')
  url.pathname=url.pathname.replace(/\/+$/,'')+'/player_api.php'
  url.search=new URLSearchParams({username:username.trim(),password})
  const response=await fetch(url.href,{redirect:'manual',signal:AbortSignal.timeout(9000),headers:{'Accept':'application/json','User-Agent':'Imperium TVHD Panel'}})
  if(!response.ok){await response.body?.cancel();return fail('El servidor respondió HTTP '+response.status+' al consultar las fechas.')}
  const {user_info:info}=JSON.parse(await providerText(response))
  if(!info)return fail('El proveedor no devolvió información de esta cuenta.')
  if(info.auth===false||String(info.auth)==='0')return fail('El proveedor rechazó las credenciales de la lista.')
  const from=[info.start_date,info.starts_at,info.created_at].map(x=>accountDate(x,true)).find(Boolean)||''
  const expiry=[info.exp_date,info.expires_at,info.expiration]
  const until=expiry.map(x=>accountDate(x)).find(Boolean)||''
  const expiryDay=!until?expiry.map(x=>accountDate(x,true)).find(Boolean):undefined
  return Response.json({from,until,expiryDay},{headers:{'Cache-Control':'no-store'}})
 }catch{return fail('No se pudieron consultar las fechas con el proveedor. Reintenta o ingrésalas manualmente.')}
}

export default {async fetch(req,env,ctx){
 const path=new URL(req.url).pathname

 if(path==='/reproductor/historial/Imperium_TVHD_69.apk'&&env.ASSETS&&['GET','HEAD'].includes(req.method)){
 const archive=await env.ASSETS.fetch(new Request(new URL('/reproductor/Imperium_TVHD_69.apk',req.url),req))
 if(!archive.ok)return archive
 const headers=new Headers(archive.headers)
 headers.set('Content-Type','application/vnd.android.package-archive')
 headers.set('Content-Disposition','attachment; filename="Imperium_TVHD_69.apk"')
 return new Response(archive.body,{status:archive.status,headers})
 }
 if(path.startsWith('/reproductor/episodios/'))return relayEpisodes(req,env,path.split('/').at(-1))
 if(path.startsWith('/reproductor/portada/'))return relayArt(req,env,path.split('/').at(-1))
 if(path.startsWith('/reproductor/catalogo/'))return relayCatalog(req,env,path.split('/').at(-1))
 if(path.startsWith('/reproductor/media/'))return relayMedia(req,env,path.split('/').at(-1))
 if(path==='/reproductor/salir')return endPlayerSession(req)
 if(path.startsWith('/reproductor/demo/')||path==='/reproductor/prueba.m3u')return new Response(null,{status:404})
 if(['/reproductor/Imperium_TVHD_67.apk','/reproductor/Imperium_TVHD_68.apk','/reproductor/Imperium_TVHD_69.apk','/reproductor/Imperium_TVHD_70.apk','/reproductor/Imperium_TVHD_71.apk'].includes(path)&&['GET','HEAD'].includes(req.method))return Response.redirect(new URL('/reproductor/Imperium_TVHD_76.apk',req.url),302)
 if(/^\/reproductor\/Imperium_TVHD_7[23456]\.apk$/.test(path)&&['GET','HEAD'].includes(req.method)&&env.ASSETS){
   const asset=await env.ASSETS.fetch(req)
   if(!asset.ok)return asset
   const headers=new Headers(asset.headers)
   headers.set('Content-Type','application/vnd.android.package-archive')
   headers.set('Content-Disposition','attachment; filename="'+path.split('/').at(-1)+'"')
   return new Response(asset.body,{status:asset.status,headers})
 }
 if(path==='/reproductor/acceso')return playerAccess(req,env)
 if(path==='/reproductor'||path==='/reproductor/')return req.method==='GET'
   ?new Response(PLAYER_PAGE,{headers:{
     'Content-Type':'text/html;charset=utf-8',
     'Cache-Control':'no-cache',
     'Referrer-Policy':'no-referrer',
     'X-Content-Type-Options':'nosniff',
     'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://image.tmdb.org; connect-src 'self'; media-src 'self' blob:; worker-src blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'self'"
   }})
   :new Response(null,{status:405})
 if(/^\/reproductor\/(player\.(css|js)|lines\.js|hls\.min\.js|hls-LICENSE\.txt|mpegts(?:-LICENSE)?\.(?:js|txt)|imperium\.webp|imperium-(?:logo|favicon)\.png)$/.test(path))
   return env.ASSETS?env.ASSETS.fetch(req):new Response(null,{status:404})
 if(path.startsWith('/catalogo/')&&env.ASSETS)return env.ASSETS.fetch(req)
 if(path.startsWith('/imperium.part') && env.ASSETS)return env.ASSETS.fetch(req)
 if(path==='/panel'&&req.method==='POST'){
 if(req.headers.get('content-type')!=='application/json'||req.headers.get('origin')!==new URL(req.url).origin)return new Response('',{status:403})
 const {action,id,kind,data}=await req.json()
 const db=env.DB, fail=error=>Response.json({error})
 let warning,tvLink,pairCode,demoOutcome
 if(action==='accountDates')return lookupAccountDates(req,env,data)
 if(action==='demoStatus'||action==='demoInventory'){
 try{return Response.json(await bridge(env,{op:action}),{headers:{'Cache-Control':'no-store'}})}
 catch{return Response.json({state:'unavailable'},{headers:{'Cache-Control':'no-store'}})}
 }
 if(action==='settingsSync'){
 const raw=(await db.prepare("SELECT data FROM panel_records WHERE id='settings'").first())?.data||'{}'
 try{await syncPanelSettings(env,JSON.parse(raw),raw)}catch{warning='Los cambios siguen guardados. El servidor de la TV no respondió para sincronizarlos.'}
 }
 if(action==='saveDemo'){
 let record,link
 try{link=demoLink(data)}catch(e){return fail(e.message)}
 try{record=await storeDemo(env,link)}
 catch{return fail('No se pudo guardar la configuración de la demo. Reintenta.')}
 if(!record)return fail('No se pudo guardar la configuración de la demo.')
 try{await syncPanelSettings(env,JSON.parse(record.data),record.data);demoOutcome=link?'saved':'removed'}
 catch{
 demoOutcome='pending'
 warning='El cambio quedó guardado en el panel. La TV todavía no lo confirma.'
 if(ctx)ctx.waitUntil(retrySettings(env))
 }
 }
 if(action==='list'&&env.DATE_FIX_45){
 const f=JSON.parse(env.DATE_FIX_45)
 await db.prepare("UPDATE panel_records SET data=json_set(data,'$.from',?,'$.until',?,'$.dateFixed45',1) WHERE kind='user' AND id=? AND json_extract(data,'$.until')=? AND json_extract(data,'$.dateFixed45') IS NULL").bind(f.from,f.until,f.id,f.previous).run()
 }
 if(action==='dnsSync'){try{return Response.json(await pushDNS(env))}catch{return fail('No se pudo sincronizar. Reintenta.')}}
 if(action==='tv'){
 try{
 const {op,mac,proof,client}=data
 if(['list','demo','revoke'].includes(op))return Response.json(await bridge(env,{op,mac,proof}))
 if(op!=='live')return fail('Acción desconocida.')
 const user=JSON.parse((await db.prepare("SELECT data FROM panel_records WHERE kind='user' AND id=?").bind(client).first())?.data||'{}')
 if(!user.mac||user.mac!==mac)return fail('Comprueba la MAC del usuario.')
 await assign(env,client,user,'live',proof);return Response.json({ok:true})
 }catch(e){return fail(e.message)}
 }
 let oldMac
 if(action==='save'){
 if(!['user','dns','settings'].includes(kind)||!data||JSON.stringify(data).length>15000)return fail('Datos inválidos')
 const key=kind==='settings'?'settings':id||crypto.randomUUID()
 if(kind==='user'){
 const previous=id?JSON.parse((await db.prepare("SELECT data FROM panel_records WHERE kind='user' AND id=?").bind(id).first())?.data||'{}'):{}
 if(id&&!previous.mac)return fail('Usuario no encontrado.')
 oldMac=previous.mac
 pairCode=String(data.pairCode||'').trim()
 delete data.pairCode
 if(pairCode&&!/^\d{6}$/.test(pairCode))return fail('Escribe la clave de seis cifras que muestra la TV.')
 const password=data.password
 delete data.password;delete data.hasPassword;delete data.secret
 if(password){
 if(!env.PLAYLIST_KEY)return fail('No se pudo habilitar el cifrado. Intenta de nuevo.')
 const encoder=new TextEncoder(),iv=crypto.getRandomValues(new Uint8Array(12))
 const cipher=await crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',encoder.encode(env.PLAYLIST_KEY)),'AES-GCM',false,['encrypt'])
 const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(key)},cipher,encoder.encode(password))
 data.secret={iv:Array.from(iv),value:btoa(String.fromCharCode(...new Uint8Array(encrypted)))}
 }else if(previous.secret)data.secret=previous.secret
 else if(!id)return fail('Indica la contraseña de la lista.')
 if(data.direct&&!validDNS(data.direct))return fail('El DNS debe ser una dirección HTTP o HTTPS sin credenciales ni parámetros.')
 if(!id&&(!data.username?.trim()||(!data.direct&&!data.dns)))return fail('Completa el DNS y el usuario.')

 const prefs=JSON.parse((await db.prepare("SELECT data FROM panel_records WHERE id='settings'").first())?.data||'{}')
 const mac=String(data.mac||'').toUpperCase().replace(/[:-]/g,'')
 if(mac&&(!/^[0-9A-F]+$/.test(mac)||mac.length!==Number(prefs.length||12)))return fail('Revisa la longitud y los caracteres de la MAC.')
 data.mac=mac?mac.match(/.{1,2}/g).join(':'):''
 if(data.dns&&!(await db.prepare("SELECT id FROM panel_records WHERE kind='dns' AND id=?").bind(data.dns).first()))return fail('Selecciona un servidor válido.')
 if(data.from&&data.from>data.until.slice(0,10))return fail('El inicio debe ser anterior al vencimiento.')
 if(!data.name.trim()||!Number.isFinite(Date.parse(data.until)))return fail('Revisa el título y la fecha.')
 }
 if(kind==='settings'){
 data.hours=24
 data.color='#e6bb64'
 data.tvSyncPending=true
 delete data.tvSyncedAt
 delete data.demoPlaylistHost
 delete data.demoPlaylistDisplay
 if(data.url&&!data.url.startsWith('https://'))return fail('La actualización requiere HTTPS.')
 let link=String(data.demoPlaylist||'').trim()
 const demoBase=String(data.demoBase||'').trim()
 const demoUser=String(data.demoUser||'').trim()
 const demoPassword=String(data.demoPassword||'')
 delete data.demoBase;delete data.demoUser;delete data.demoPassword
 if(data.demoClear!=='1'&&(demoBase||demoUser||demoPassword)){
 if(link)return fail('Elige un enlace M3U o completa el DNS, usuario y contraseña.')
 if(!validDNS(demoBase)||!demoUser||!demoPassword||demoUser.length>256||demoPassword.length>512)return fail('Completa el DNS, usuario y contraseña de la cuenta de demo.')
 const url=new URL(demoBase)
 url.pathname=url.pathname.replace(/\/+$/,'')+'/get.php'
 url.search=new URLSearchParams({username:demoUser,password:demoPassword,type:'m3u_plus',output:'ts'})
 link=url.href
 }
 if(data.demoClear==='1')link=''

 if(link){
 try{
 const url=new URL(link)
 if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.username||url.password||url.hash||link.length>4096)throw Error()
 }catch{return fail('Usa un enlace M3U HTTP o HTTPS válido para la demo.')}
 }
 delete data.demoPlaylistSaved
 const before=JSON.parse((await db.prepare("SELECT data FROM panel_records WHERE id='settings'").first())?.data||'{}')
 data.demoPlaylist=link
 if(data.demoClear==='1')delete data.demoPlaylist
 for(const k of ['license','tmdbKey','demoPlaylist']){
 delete data[k+'Secret']
 if(data[k]){
 if(!env.PLAYLIST_KEY)return fail('El cifrado de claves no está configurado en el panel.')
 const enc=new TextEncoder(),iv=crypto.getRandomValues(new Uint8Array(12))
 const cipher=await crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',enc.encode(env.PLAYLIST_KEY)),'AES-GCM',false,['encrypt'])
 const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(k)},cipher,enc.encode(data[k]))
 data[k+'Secret']={iv:Array.from(iv),value:btoa(String.fromCharCode(...new Uint8Array(encrypted)))}
 }else if(before[k+'Secret']&&!(k==='demoPlaylist'&&data.demoClear==='1'))data[k+'Secret']=before[k+'Secret']
 delete data[k]
 }
 delete data.demoClear
 }
 if(kind==='dns'){
 if(typeof data.name!=='string'||!data.name.trim())return fail('Indica el nombre del servidor.')
 if(typeof data.url!=='string'||!validDNS(data.url.trim())||/\/(get|player_api|live_connections)\.php/i.test(data.url))return fail('Indica la dirección base HTTP o HTTPS del servidor.')
 data.name=data.name.trim()
 data.url=data.url.trim().replace(/\/+$/,'')
 }
 try{await db.prepare('INSERT INTO panel_records VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE kind=excluded.kind').bind(key,kind,JSON.stringify(data)).run()}catch(e){if(String(e).includes('UNIQUE'))return fail('Esta MAC ya está registrada.');throw e}
 if(kind==='settings'){
 try{await syncPanelSettings(env,data)}
 catch{
 warning='Cambios guardados. El panel volverá a enviar la configuración automáticamente.'
 if(ctx)ctx.waitUntil(retrySettings(env))
 }
 }

 if(kind==='dns'){
 try{
 await pushDNS(env)
 if(id){
 const customers=(await db.prepare("SELECT id,data FROM panel_records WHERE kind='user' AND json_extract(data,'$.dns')=?").bind(id).all()).results
 for(const r of customers){const user=JSON.parse(r.data);if(user.secret)await assign(env,r.id,user,'sync')}
 }
 }catch{
 warning='DNS guardado en el panel. El envío a la TV quedó pendiente.'
 }
 }
 if(kind==='user'){
 try{
 if(oldMac&&oldMac!==data.mac)await bridge(env,{op:'remove',client:key})
 if(!data.mac){tvLink='pending';warning='Usuario guardado. Puedes vincularlo a una TV cuando tengas su MAC.'}
 else {
  const result=await assign(env,key,data,pairCode?'live':'sync',pairCode)
  tvLink=result.linked?'active':'pending'
  if(tvLink==='pending')warning='Usuario guardado. Vincúlalo con la clave de seis cifras de esa TV.'
 }
 }catch(e){
 tvLink='failed'
 warning='Usuario guardado. Vinculación pendiente. '+e.message
 }
 }
 }

 if(action==='delete'){
 if(await db.prepare("SELECT id FROM panel_records WHERE id=? AND kind='user' AND json_extract(data,'$.protect')='1'").bind(id).first())return fail('Desactiva la protección antes de eliminar.')
 if(await db.prepare("SELECT id FROM panel_records WHERE kind='user' AND json_extract(data,'$.dns')=?").bind(id).first())return fail('Este servidor todavía tiene usuarios asignados.')
 if(await db.prepare("SELECT id FROM panel_records WHERE id=? AND kind='user'").bind(id).first()){
 try{await bridge(env,{op:'remove',client:id})}catch{return fail('No se pudo revocar la lista. Inténtalo otra vez.')}
 }
 const deletingDNS=await db.prepare("SELECT id FROM panel_records WHERE id=? AND kind='dns'").bind(id).first()
 await db.prepare("DELETE FROM panel_records WHERE id=? AND kind!='settings'").bind(id).run()
 if(deletingDNS){try{await pushDNS(env)}catch{warning='DNS eliminado en el panel. El envío a la TV quedó pendiente.'}}
 }
 if(kind==='user'&&action==='save'||action==='delete'||action==='list'){
 const users=(await db.prepare("SELECT data FROM panel_records WHERE kind='user'").all()).results
 const config=users.map(r=>{const {mac,until}=JSON.parse(r.data);return {mac,until}})
 try{await bridge(env,{op:'dates',config})}catch{if(action!=='list'&&!warning)warning='Los cambios se guardaron. Quedó pendiente actualizar los vencimientos en la TV.'}
 }
 if(action==='list'&&ctx){
 const settings=await db.prepare("SELECT data FROM panel_records WHERE id='settings'").first()
 if(JSON.parse(settings?.data||'{}').tvSyncPending)ctx.waitUntil(retrySettings(env))
 }
 const records=(await db.prepare('SELECT * FROM panel_records ORDER BY rowid DESC').all()).results
 for(const row of records){
 if(row.kind==='settings'){
 const obj=JSON.parse(row.data)
 delete obj.demoPlaylistHost
 delete obj.demoPlaylistDisplay
 if(obj.demoPlaylistSecret){
 try{
 const url=new URL((await settingsForTV(env,obj)).demoPlaylist)
 obj.demoPlaylistHost=url.host
 obj.demoPlaylistDisplay=url.origin+(/\/get\.php$/i.test(url.pathname)?'/get.php?username=••••&password=••••':'/••••')
 }catch{}
 }
 for(const k of ['tmdbKey','license','demoPlaylist']){obj[k+'Saved']=!!obj[k+'Secret'];delete obj[k+'Secret'];delete obj[k]}
 row.data=JSON.stringify(obj)
 }
 if(row.kind==='user'){const obj=JSON.parse(row.data);obj.hasPassword=!!obj.secret;delete obj.secret;delete obj.password;row.data=JSON.stringify(obj)}
 }
 return Response.json({warning,tvLink,demoOutcome,rows:records},{headers:{'Cache-Control':'no-store'}})
 }
 if(req.method==='GET')return new Response(page,{headers:{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'}})
 if(req.method!=='POST'||new URL(req.url).pathname!='/trial'||req.headers.get('content-type')!=='application/json'||req.headers.get('origin')!==new URL(req.url).origin)return new Response('',{status:403})
 let {action,code,name,hours,device}=await req.json()
 const q=(s,...v)=>env.DB.prepare(s).bind(...v)
 let message='',selected=''
 if(action==='create'&&[1,24,168].includes(+hours)&&name?.trim()){
 selected=crypto.randomUUID().replaceAll('-','').slice(0,12).toUpperCase()
 await q('INSERT INTO trials(code,name,expires) VALUES(?,?,?)',selected,name.slice(0,48),Date.now()+hours*3600000).run()
 message='Código listo para activar.'
 }
 if(action==='activate'&&/^[A-F0-9]{12}$/.test(device)){
 const r=await q('UPDATE trials SET device=? WHERE code=? AND device IS NULL AND enabled=1 AND expires>?',device,code,Date.now()).run()
 message=r.meta.changes?'Prueba activa en este navegador.':'Código inválido, usado, suspendido o vencido.'
 }
 if(action==='toggle')await q('UPDATE trials SET enabled=1-enabled WHERE code=?',code).run()
 if(action==='delete')await q('DELETE FROM trials WHERE code=?',code).run()
 return Response.json({message,code:selected,rows:(await env.DB.prepare('SELECT * FROM trials ORDER BY rowid DESC LIMIT 100').all()).results})
}}
