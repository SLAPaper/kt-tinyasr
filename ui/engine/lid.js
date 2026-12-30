/**
 * tinylid, the spoken-language model inside tinyasr's WebAssembly: its own
 * instance and memory, kept beside the recognizer. It hears only the speech
 * of a recording (through the Silero VAD that tinyasr also loads) and picks
 * one of the candidate language codes.
 *
 * Adapted from dkaraush/tinyasr (GPL-3.0-or-later, commit
 * 8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0): the tinylid C-API calls.
 */

import { abortError, TinyAsrError } from "./engine.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A minute of 16 kHz audio holds the first 30 s of speech tinylid hears. */
const MAX_SAMPLES = 60 * 16000
const LANG_BYTES = 32

function toBytes(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
}

function candidatesOf(candidates) {
  if (typeof candidates === "string") candidates = candidates.split(",")
  const list = []
  for (const one of candidates || []) {
    const code = String(one ?? "").trim()
    if (code) list.push(code)
  }
  return list
}

/**
 * Load the tinylid model and its Silero VAD (uncompressed bytes) into a WASM
 * instance of its own. Returns `{ languages, detect, dispose }`.
 */
export async function openTinyLid({ wasm, model, vad }) {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm)
  const ex = new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } }).exports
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
    const ptr = ex.tinylid_alloc(bytes.byteLength)
    if (!ptr) throw new TinyAsrError("engine_failed", "tinyasr could not allocate memory")
    view().set(bytes, ptr)
    return ptr
  }

  const modelBytes = toBytes(model)
  const modelPtr = put(modelBytes)
  let h = null
  try {
    h = ex.tinylid_load(modelPtr, modelBytes.byteLength)
  } finally {
    ex.tinylid_dealloc(modelPtr, modelBytes.byteLength)
  }
  if (!h) throw new TinyAsrError("engine_failed", "tinyasr could not load the language model")

  const vadBytes = toBytes(vad)
  let vadPtr = 0
  let vadRc = -1
  try {
    vadPtr = put(vadBytes)
    vadRc = ex.tinylid_set_vad(h, vadPtr, vadBytes.byteLength)
  } catch (error) {
    ex.tinylid_free(h)
    h = null
    throw error
  } finally {
    if (vadPtr) ex.tinylid_dealloc(vadPtr, vadBytes.byteLength)
  }
  if (vadRc !== 0) {
    ex.tinylid_free(h)
    h = null
    throw new TinyAsrError("engine_failed", "tinyasr could not load the VAD for language detection")
  }

  const languages = []
  for (let i = 0, n = ex.tinylid_num_languages(h); i < n; i++) languages.push(cstr(ex.tinylid_language(h, i)))

  let disposed = false

  /**
   * Which of `candidates` (codes, or a comma-separated string) is spoken in
   * 16 kHz mono Float32 audio. Resolves to `{ language, p }`, or null when
   * nobody speaks or none of the candidates is known.
   */
  function detect(samples, candidates, { signal, stopped } = {}) {
    if (disposed) throw new TinyAsrError("engine_failed", "tinyasr was disposed")
    if (!(samples instanceof Float32Array)) throw new TypeError("samples must be a Float32Array (16 kHz mono)")
    const stop = () => Boolean(signal?.aborted || stopped?.())
    if (stop()) throw abortError()
    const list = candidatesOf(candidates)
    if (!list.length) throw new TinyAsrError("engine_failed", "tinyasr has no candidate language")
    const n = Math.min(samples.length, MAX_SAMPLES)
    if (!n) return null

    const csv = encoder.encode(list.join(",") + "\0")
    let audioPtr = 0
    let listPtr = 0
    let langPtr = 0
    let pPtr = 0
    try {
      audioPtr = ex.tinylid_alloc(n * 4)
      if (!audioPtr) throw new TinyAsrError("engine_failed", "tinyasr could not allocate audio memory")
      new Float32Array(mem.buffer, audioPtr, n).set(samples.subarray(0, n))
      listPtr = put(csv)
      langPtr = ex.tinylid_alloc(LANG_BYTES)
      if (!langPtr) throw new TinyAsrError("engine_failed", "tinyasr could not allocate memory")
      view()[langPtr] = 0
      pPtr = ex.tinylid_alloc(4)
      if (!pPtr) throw new TinyAsrError("engine_failed", "tinyasr could not allocate memory")
      const rc = ex.tinylid_detect(h, audioPtr, n, listPtr, langPtr, LANG_BYTES, pPtr)
      if (stop()) throw abortError()
      if (rc === 0) return null
      if (rc !== 1) throw new TinyAsrError("engine_failed", "tinyasr could not detect the language")
      return { language: cstr(langPtr), p: new Float32Array(mem.buffer, pPtr, 1)[0] }
    } finally {
      if (audioPtr) ex.tinylid_dealloc(audioPtr, n * 4)
      if (listPtr) ex.tinylid_dealloc(listPtr, csv.byteLength)
      if (langPtr) ex.tinylid_dealloc(langPtr, LANG_BYTES)
      if (pPtr) ex.tinylid_dealloc(pPtr, 4)
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    ex.tinylid_free(h)
    h = null
  }

  return {
    languages,
    detect,
    dispose,
    get memoryBytes() {
      return mem.buffer.byteLength
    },
  }
}
