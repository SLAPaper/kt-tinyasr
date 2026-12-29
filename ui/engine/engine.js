/**
 * tinyasr, single-threaded WebAssembly: one Chinese model with its Silero VAD.
 *
 * Adapted from the reference web page of dkaraush/tinyasr (GPL-3.0-or-later,
 * commit 8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0): the same C-API calls, no
 * page UI, no language identification, no paragraph model, no extra VAD.
 *
 * Input: 16 kHz mono Float32 in [-1, 1]. Output: the recognised words, joined.
 */

/** 5 s of 16 kHz audio, the chunk the reference page pushes to a file. */
const CHUNK = 80000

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

/**
 * Load the WASM module, the .tzf model and the Silero VAD model (all uncompressed bytes).
 * Returns `{ version, chunkMs, languages, transcribe, dispose }`.
 */
export async function openTinyAsr({ wasm, model, vad }) {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm)
  const instance = new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } })
  const ex = instance.exports
  const mem = ex.memory
  /** Views are rebuilt each read: the WASM memory can grow and replace its buffer. */
  const view = () => new Uint8Array(mem.buffer)
  const cstr = (ptr) => {
    const v = view()
    let end = ptr
    while (v[end]) end++
    return decoder.decode(v.subarray(ptr, end))
  }
  const put = (bytes) => {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    const ptr = ex.tinyasr_alloc(u8.byteLength)
    if (!ptr) throw new TinyAsrError("engine_failed", "tinyasr could not allocate memory")
    view().set(u8, ptr)
    return ptr
  }

  const modelBytes = model instanceof Uint8Array ? model : new Uint8Array(model)
  const vadBytes = vad instanceof Uint8Array ? vad : new Uint8Array(vad)
  const modelPtr = put(modelBytes)
  const vadPtr = put(vadBytes)
  const loadErr = ex.tinyasr_alloc(512)
  view()[loadErr] = 0
  const m = ex.tinyasr_load(modelPtr, modelBytes.byteLength, vadPtr, vadBytes.byteLength, loadErr, 512)
  const reason = cstr(loadErr)
  ex.tinyasr_dealloc(modelPtr, modelBytes.byteLength)
  ex.tinyasr_dealloc(vadPtr, vadBytes.byteLength)
  if (!m) {
    ex.tinyasr_dealloc(loadErr, 512)
    throw new TinyAsrError("engine_failed", reason || "tinyasr could not load the model")
  }

  const version = ex.tinyasr_version()
  const chunkMs = ex.tinyasr_chunk_ms(m)
  const languages = []
  for (let i = 0, n = ex.tinyasr_lang_count(m); i < n; i++) languages.push(cstr(ex.tinyasr_lang(m, i)))

  let disposed = false

  /**
   * Recognise one recording. `language` is a tinyasr code of the model (zh-Hans / zh-Hant);
   * `signal` or `stopped()` cancels between chunks. Resolves to the text ("" when nothing was heard).
   */
  async function transcribe(samples, { language = "zh-Hans", signal, stopped } = {}) {
    if (disposed) throw new TinyAsrError("engine_failed", "tinyasr was disposed")
    if (!(samples instanceof Float32Array)) throw new TypeError("samples must be a Float32Array (16 kHz mono)")
    const stop = () => Boolean(signal?.aborted || stopped?.())
    if (stop()) throw abortError()

    const langBytes = encoder.encode(language + "\0")
    const langPtr = put(langBytes)
    const errPtr = ex.tinyasr_alloc(512)
    view()[errPtr] = 0
    const f = ex.tinyasr_file_new(m, langPtr, 1, errPtr, 512)
    const why = cstr(errPtr)
    if (!f) {
      ex.tinyasr_dealloc(langPtr, langBytes.byteLength)
      ex.tinyasr_dealloc(errPtr, 512)
      throw new TinyAsrError("engine_failed", why || `tinyasr cannot recognise "${language}"`)
    }

    const words = []
    const drain = () => {
      for (let r; (r = ex.tinyasr_file_next(f));) words.push(...JSON.parse(cstr(r)))
    }
    try {
      for (let off = 0; off < samples.length; off += CHUNK) {
        if (stop()) throw abortError()
        const piece = samples.subarray(off, Math.min(off + CHUNK, samples.length))
        const ptr = ex.tinyasr_alloc(piece.length * 4)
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
      return joinWords(words)
    } finally {
      ex.tinyasr_file_free(f)
      ex.tinyasr_dealloc(langPtr, langBytes.byteLength)
      ex.tinyasr_dealloc(errPtr, 512)
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    ex.tinyasr_free(m)
  }

  return {
    version,
    chunkMs,
    languages,
    transcribe,
    dispose,
    get memoryBytes() {
      return mem.buffer.byteLength
    },
  }
}
