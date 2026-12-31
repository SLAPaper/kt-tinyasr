/**
 * tinyasr, single-threaded WebAssembly: one recognizer model at a time with
 * its Silero VAD. Loading another model frees the one before it.
 *
 * Adapted from the reference web page of dkaraush/tinyasr (GPL-3.0-or-later,
 * commit 8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0): the same C-API calls, no
 * page UI, no paragraph model, no extra VAD.
 *
 * Input: 16 kHz mono Float32 in [-1, 1]. Output: the recognised words, joined,
 * from a recorded file (`transcribe`) or a live session (`session`).
 */

/** 5 s of 16 kHz audio, the chunk the reference page pushes to a file. */
const CHUNK = 80000

/** Beam width of the full-context pass: tinyasr's default, the same as the native package. */
export const DEFAULT_BEAM = 4

/** At most this many context words reach tinyasr (it keeps the 32 best). */
const MAX_CONTEXT_WORDS = 64

export class TinyAsrError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "TinyAsrError"
    this.code = code
  }
}

/** The tinyasr language code for what KT says the user speaks ("zh-TW", "zh-CN", ""). */
export function languageFor(tag) {
  const t = String(tag || "").toLowerCase()
  const traditional = t.startsWith("zh") && /tw|hk|mo|hant/.test(t)
  return traditional ? "zh-Hant" : "zh-Hans"
}

/** The context words sent to tinyasr: trimmed, non-empty, unique strings, at most 64. */
export function contextWords(words) {
  if (!Array.isArray(words)) return []
  const out = []
  for (const one of words) {
    if (typeof one !== "string") continue
    const word = one.trim().slice(0, 200)
    if (!word || out.includes(word)) continue
    out.push(word)
    if (out.length >= MAX_CONTEXT_WORDS) break
  }
  return out
}

/** Join the words of tinyasr events: a space only where the model did not set `join`. */
export function joinWords(words) {
  let out = ""
  for (let i = 0; i < words.length; i++) {
    if (i && !words[i].join) out += " "
    out += words[i].text
  }
  return out
}

export function abortError() {
  const message = "Aborted"
  if (typeof DOMException === "function") return new DOMException(message, "AbortError")
  const error = new Error(message)
  error.name = "AbortError"
  return error
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function toBytes(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
}

function instantiate(module) {
  return new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } })
}

/**
 * One tinyasr WASM instance holding at most one recognizer model: loading a
 * model frees the previous one first, so two are never in the memory.
 */
export function createTinyAsrRuntime(module) {
  const ex = instantiate(module).exports
  const mem = ex.memory
  /** Views are rebuilt each read: the WASM memory can grow and replace its buffer. */
  const view = () => new Uint8Array(mem.buffer)
  const cstr = (ptr) => {
    if (!ptr) return ""
    const v = view()
    let end = ptr
    while (v[end]) end++
    return decoder.decode(v.subarray(ptr, end))
  }
  const alloc = (size) => {
    const ptr = ex.tinyasr_alloc(size)
    if (!ptr) throw new TinyAsrError("engine_failed", "tinyasr could not allocate memory")
    return ptr
  }
  const put = (bytes) => {
    const u8 = toBytes(bytes)
    const ptr = alloc(u8.byteLength)
    view().set(u8, ptr)
    return ptr
  }

  const version = ex.tinyasr_version()
  let model = null
  let languages = []
  let chunkMs = 0
  let disposed = false
  const sessions = new Set()

  function unload() {
    for (const close of [...sessions]) close()
    if (!model) return
    ex.tinyasr_free(model)
    model = null
    languages = []
    chunkMs = 0
  }

  /** Load the recognizer model and its VAD, freeing the one loaded before. */
  function loadModel(bytes, vad) {
    if (disposed) throw new TinyAsrError("engine_failed", "tinyasr was disposed")
    const modelBytes = toBytes(bytes)
    const vadBytes = toBytes(vad)
    // Never two models in the memory: the previous one goes first.
    unload()
    const modelPtr = put(modelBytes)
    let vadPtr = 0
    let errPtr = 0
    let loaded = null
    let reason = ""
    try {
      vadPtr = put(vadBytes)
      errPtr = alloc(512)
      view()[errPtr] = 0
      loaded = ex.tinyasr_load(modelPtr, modelBytes.byteLength, vadPtr, vadBytes.byteLength, errPtr, 512)
      reason = cstr(errPtr)
    } finally {
      ex.tinyasr_dealloc(modelPtr, modelBytes.byteLength)
      if (vadPtr) ex.tinyasr_dealloc(vadPtr, vadBytes.byteLength)
      if (errPtr) ex.tinyasr_dealloc(errPtr, 512)
    }
    if (!loaded) throw new TinyAsrError("engine_failed", reason || "tinyasr could not load the model")
    model = loaded
    chunkMs = ex.tinyasr_chunk_ms(model)
    const found = []
    for (let i = 0, n = ex.tinyasr_lang_count(model); i < n; i++) found.push(cstr(ex.tinyasr_lang(model, i)))
    languages = found
  }

  /**
   * Recognise one recording. `language` is a code of the loaded model; `words`
   * biases the beam search toward these phrases; `beam` overrides the default
   * width; `signal` or `stopped()` cancels between chunks. Resolves to the
   * text ("" when nothing was heard).
   */
  async function transcribe(samples, { language = "zh-Hans", signal, stopped, words, beam } = {}) {
    if (disposed) throw new TinyAsrError("engine_failed", "tinyasr was disposed")
    if (!model) throw new TinyAsrError("engine_failed", "tinyasr has no model loaded")
    if (!(samples instanceof Float32Array)) throw new TypeError("samples must be a Float32Array (16 kHz mono)")
    const stop = () => Boolean(signal?.aborted || stopped?.())
    if (stop()) throw abortError()
    const width = Number.isInteger(beam) && beam > 0 ? beam : DEFAULT_BEAM
    const context = contextWords(words).join("\n")
    const contextBytes = context ? encoder.encode(context + "\0") : null

    const langBytes = encoder.encode(language + "\0")
    const langPtr = put(langBytes)
    const errPtr = alloc(512)
    view()[errPtr] = 0
    const f = ex.tinyasr_file_new(model, langPtr, width, errPtr, 512)
    const why = cstr(errPtr)
    if (!f) {
      ex.tinyasr_dealloc(langPtr, langBytes.byteLength)
      ex.tinyasr_dealloc(errPtr, 512)
      throw new TinyAsrError("engine_failed", why || `tinyasr cannot recognise "${language}"`)
    }

    const heard = []
    const drain = () => {
      for (let r; (r = ex.tinyasr_file_next(f));) heard.push(...JSON.parse(cstr(r)))
    }
    try {
      if (contextBytes) {
        const contextPtr = put(contextBytes)
        try {
          ex.tinyasr_file_set_context(f, contextPtr, 0, 0, 0)
        } finally {
          ex.tinyasr_dealloc(contextPtr, contextBytes.byteLength)
        }
      }
      for (let off = 0; off < samples.length; off += CHUNK) {
        if (stop()) throw abortError()
        const piece = samples.subarray(off, Math.min(off + CHUNK, samples.length))
        const ptr = alloc(piece.length * 4)
        if (!ptr) throw new TinyAsrError("engine_failed", "tinyasr could not allocate audio memory")
        new Float32Array(mem.buffer, ptr, piece.length).set(piece)
        ex.tinyasr_file_push(f, ptr, piece.length)
        ex.tinyasr_dealloc(ptr, piece.length * 4)
        drain()
        // A turn of the event loop between chunks: a cancel message can be handled here.
        if (off + CHUNK < samples.length) await new Promise((resolve) => setTimeout(resolve, 0))
      }
      ex.tinyasr_file_finish(f)
      drain()
      return joinWords(heard)
    } finally {
      ex.tinyasr_file_free(f)
      ex.tinyasr_dealloc(langPtr, langBytes.byteLength)
      ex.tinyasr_dealloc(errPtr, 512)
    }
  }

  /**
   * Start a live preview session on the loaded model (`beam` defaults to 4,
   * `words` bias its full-context passes). `push` takes any length of 16 kHz
   * Float32 and synchronously returns the full preview so far (committed
   * words plus the open words and tail, with later revisions applied). `free`
   * ends and frees the session without a final pass and is idempotent.
   * Unloading or switching the model frees every open session first, since a
   * session borrows the model.
   */
  function session({ language = "zh-Hans", words, beam } = {}) {
    if (disposed) throw new TinyAsrError("engine_failed", "tinyasr was disposed")
    if (!model) throw new TinyAsrError("engine_failed", "tinyasr has no model loaded")
    const width = Number.isInteger(beam) && beam > 0 ? beam : DEFAULT_BEAM
    const langBytes = encoder.encode(language + "\0")
    const langPtr = put(langBytes)
    const errPtr = alloc(512)
    view()[errPtr] = 0
    let s = 0
    try {
      s = ex.tinyasr_session_new(model, langPtr, ex.tinyasr_clock(), width, 0, errPtr, 512)
      const why = cstr(errPtr)
      if (!s) throw new TinyAsrError("engine_failed", why || `tinyasr cannot recognise "${language}"`)
      const context = contextWords(words).join("\n")
      if (context) {
        const contextBytes = encoder.encode(context + "\0")
        const contextPtr = put(contextBytes)
        try {
          ex.tinyasr_session_set_context(s, contextPtr, 0, 0, 0)
        } finally {
          ex.tinyasr_dealloc(contextPtr, contextBytes.byteLength)
        }
      }
    } catch (error) {
      if (s) ex.tinyasr_session_free(s)
      throw error
    } finally {
      ex.tinyasr_dealloc(langPtr, langBytes.byteLength)
      ex.tinyasr_dealloc(errPtr, 512)
    }

    let committed = []
    let open = []
    let tail = []
    const text = () => joinWords([...committed, ...open, ...tail])
    const apply = (json) => {
      for (const event of JSON.parse(json || "[]")) {
        if (event.type === "commit") {
          committed.push(...event.words)
          open = []
          tail = []
        } else if (event.type === "replace") {
          committed = [...(event.words || [])]
          open = []
          tail = []
        } else if (event.type === "partial") {
          open = event.open || []
          tail = event.tail || []
        }
      }
      return text()
    }
    const close = () => {
      if (!s) return
      const ptr = s
      s = 0
      sessions.delete(close)
      try {
        ex.tinyasr_session_free(ptr)
      } catch {
        // A trapped instance may refuse further calls; its memory goes with the runtime.
      }
    }
    sessions.add(close)

    return {
      push(samples) {
        if (!s) throw new TinyAsrError("engine_failed", "tinyasr session is closed")
        if (!(samples instanceof Float32Array)) throw new TypeError("samples must be a Float32Array (16 kHz mono)")
        if (!samples.length) return text()
        const size = samples.length * 4
        const ptr = alloc(size)
        try {
          new Float32Array(mem.buffer, ptr, samples.length).set(samples)
          return apply(cstr(ex.tinyasr_session_push(s, ptr, samples.length)))
        } finally {
          ex.tinyasr_dealloc(ptr, size)
        }
      },
      free: close,
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    unload()
  }

  return {
    loadModel,
    unloadModel: unload,
    transcribe,
    session,
    dispose,
    get version() {
      return version
    },
    get languages() {
      return languages
    },
    get chunkMs() {
      return chunkMs
    },
    get loaded() {
      return Boolean(model)
    },
    get memoryBytes() {
      return mem.buffer.byteLength
    },
  }
}

/**
 * Load the WASM module, one recognizer model and the Silero VAD (uncompressed
 * bytes). Returns `{ version, chunkMs, languages, transcribe, session, dispose }`.
 */
export async function openTinyAsr({ wasm, model, vad }) {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm)
  const engine = createTinyAsrRuntime(module)
  try {
    engine.loadModel(model, vad)
  } catch (error) {
    engine.dispose()
    throw error
  }
  return engine
}
