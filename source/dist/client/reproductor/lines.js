// Decode a playlist one chunk at a time, including UTF-8 characters split across chunks.
async function* playlistLines(body, {signal, idle = 45000, onBytes} = {}) {
  if (!body) throw new Error('El servidor envió una lista vacía.')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const maxLine = 256 * 1024
  let pending = ''
  let oversized = false
  let bytes = 0
  const cancel = () => { reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, {once:true})
  try {
    for (;;) {
      signal?.throwIfAborted()
      let timer
      const stall = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('La descarga de la lista se interrumpió. Intenta de nuevo.')), idle)
      })
      const {done, value} = await Promise.race([reader.read(), stall]).finally(() => clearTimeout(timer))
      signal?.throwIfAborted()
      if (!done) {
        bytes += value.byteLength
        onBytes?.(bytes)
      }
      const pieces = (done ? decoder.decode() : decoder.decode(value,{stream:true})).split('\n')
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]
        if (!oversized && pending.length + piece.length <= maxLine) pending += piece
        else oversized = true
        if (i + 1 < pieces.length || done) {
          if (!oversized) yield pending.trim()
          pending = ''
          oversized = false
        }
      }
      if (done) return
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
