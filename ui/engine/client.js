/**
 * The page side of the tinyasr engine: fetches the WASM once, keeps one
 * worker with one recognizer model loaded, runs language detection among the
 * downloaded languages when several candidates remain, and runs one request
 * at a time. Model packs come from models.js, candidate languages from
 * languages.js.
 */

import { abortError, contextWords, TinyAsrError } from "./engine.js"
import { candidates } from "./languages.js"
import { FILES, verified } from "./models.js"

const WASM = ["engine/tinyasr-relaxed.wasm", "engine/tinyasr.wasm"]

/** Gzip bytes unpacked; anything else as it is (a server may have done it). */
async function gunzipped(buffer) {
  const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength))
  if (head[0] !== 0x1f || head[1] !== 0x8b) return buffer
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Response(stream).arrayBuffer()
}

/** The package's WASM: relaxed SIMD where the browser takes it, else plain SIMD128. */
async function loadWasm(assetUrl, signal) {
  for (const path of WASM) {
    const res = await fetch(assetUrl(path), { signal })
    if (!res.ok) continue
    const bytes = await res.arrayBuffer()
    if (path.includes("relaxed") && !WebAssembly.validate(bytes)) continue
    return bytes
  }
  throw new TinyAsrError("engine_failed", "tinyasr.wasm is missing from the package")
}

/** 16 kHz mono Int16Array (KT's recording) to the Float32 the model takes. */
function toFloat32(samples) {
  if (samples instanceof Int16Array) {
    const out = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i++) out[i] = samples[i] / 32768
    return out
  }
  if (samples instanceof Float32Array) return new Float32Array(samples)
  throw new TypeError("samples must be a 16 kHz mono Int16Array")
}

/** The language a LID code and a candidate share ("ku-Sorani" and "ku" are one). */
function baseOf(code) {
  return String(code || "")
    .toLowerCase()
    .replaceAll("_", "-")
    .split("-")[0]
}

/**
 * Make one engine. `assetUrl(path)` gives a URL below this package's UI root
 * (KT's `kt.assetUrl`). `transcribe({ samples, language, signal, words })`
 * resolves to the text; `words` is an optional list of phrases to bias toward;
 * `dispose()` ends the worker.
 */
export function createTinyAsr({ assetUrl }) {
  let worker = null
  let workerWasm = false
  let lidLoaded = false
  let loadedId = null
  let wasmBytes = null
  let vadBytes = null
  let lidBytes = null
  let seq = 0
  let queue = Promise.resolve()
  let disposed = false
  const pending = new Map()
  const active = new Set()

  function rejectAll(error) {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }

  function broken(message) {
    rejectAll(new TinyAsrError("engine_failed", String(message || "tinyasr worker failed")))
    if (worker) {
      worker.terminate()
      worker = null
    }
    workerWasm = false
    lidLoaded = false
    loadedId = null
  }

  function onMessage(event) {
    const msg = event.data
    const entry = pending.get(msg?.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.cancelled) entry.reject(abortError())
    else if (msg.ok) entry.resolve(msg)
    else entry.reject(new TinyAsrError(msg.code || "engine_failed", msg.message || "tinyasr failed"))
  }

  function ensureWorker() {
    if (disposed) throw new TinyAsrError("engine_failed", "tinyasr was disposed")
    if (worker) return worker
    worker = new Worker(assetUrl("engine/worker.js"), { type: "module" })
    worker.onmessage = onMessage
    worker.onerror = (event) => {
      event?.preventDefault?.()
      broken(event?.message || "tinyasr worker failed")
    }
    worker.onmessageerror = () => broken("tinyasr worker message failed")
    workerWasm = false
    lidLoaded = false
    loadedId = null
    return worker
  }

  function post(payload, transfer = []) {
    const w = ensureWorker()
    const id = ++seq
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
    try {
      w.postMessage({ ...payload, id }, transfer)
    } catch (error) {
      pending.delete(id)
      return { id, promise: Promise.reject(error) }
    }
    return { id, promise }
  }

  function withAbort(promise, signal) {
    if (!signal) return promise
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError())
      signal.addEventListener("abort", onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener("abort", onAbort)
          reject(error)
        },
      )
    })
  }

  async function ensureWasm(signal) {
    ensureWorker()
    if (!wasmBytes) wasmBytes = await loadWasm(assetUrl, signal)
    if (signal?.aborted) throw abortError()
    if (!workerWasm) {
      const copy = wasmBytes.slice(0)
      await post({ type: "wasm", wasm: copy }, [copy]).promise
      workerWasm = true
    }
    if (signal?.aborted) throw abortError()
  }

  async function loadShared(signal) {
    if (signal?.aborted) throw abortError()
    if (!vadBytes || !lidBytes) {
      const [vadGz, lidGz] = await Promise.all([
        vadBytes ? null : verified(FILES.vad, signal),
        lidBytes ? null : verified(FILES.lid, signal),
      ])
      if (signal?.aborted) throw abortError()
      if (vadGz && !vadBytes) vadBytes = new Uint8Array(await gunzipped(vadGz))
      if (lidGz && !lidBytes) lidBytes = new Uint8Array(await gunzipped(lidGz))
      if (signal?.aborted) throw abortError()
    }
  }

  async function ensureLid(signal) {
    await ensureWasm(signal)
    await loadShared(signal)
    if (signal?.aborted) throw abortError()
    if (!lidLoaded) {
      const lidCopy = lidBytes.slice()
      const vadCopy = vadBytes.slice()
      await post({ type: "lid", lid: lidCopy.buffer, vad: vadCopy.buffer }, [lidCopy.buffer, vadCopy.buffer])
        .promise
      lidLoaded = true
    }
    if (signal?.aborted) throw abortError()
  }

  async function ensureModel(model, signal) {
    if (signal?.aborted) throw abortError()
    if (loadedId === model.id) return
    await ensureWasm(signal)
    const [modelGz] = await Promise.all([verified(model, signal), loadShared(signal)])
    if (signal?.aborted) throw abortError()
    const modelBuffer = await gunzipped(modelGz)
    if (signal?.aborted) throw abortError()
    const vadCopy = vadBytes.slice()
    loadedId = null
    await post({ type: "open", model: modelBuffer, vad: vadCopy.buffer }, [modelBuffer, vadCopy.buffer]).promise
    loadedId = model.id
    if (signal?.aborted) throw abortError()
  }

  async function detectLanguage(float32, codes, signal) {
    await ensureLid(signal)
    if (signal?.aborted) throw abortError()
    const audio = float32.slice()
    const { id, promise } = post({ type: "detect", samples: audio, candidates: codes }, [audio.buffer])
    const onAbort = () => worker?.postMessage({ id: ++seq, type: "cancel", target: id })
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const msg = await promise
      if (msg.cancelled) throw abortError()
      if (signal?.aborted) throw abortError()
      return msg.language ? { language: msg.language, p: msg.p } : null
    } finally {
      signal?.removeEventListener("abort", onAbort)
      pending.delete(id)
    }
  }

  async function transcribeOnce(float32, language, signal, words) {
    if (signal?.aborted) throw abortError()
    const audio = float32.slice()
    const { id, promise } = post({ type: "transcribe", samples: audio, language, words }, [audio.buffer])
    const onAbort = () => worker?.postMessage({ id: ++seq, type: "cancel", target: id })
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const msg = await promise
      if (msg.cancelled) throw abortError()
      if (signal?.aborted) throw abortError()
      return msg.text
    } finally {
      signal?.removeEventListener("abort", onAbort)
      pending.delete(id)
    }
  }

  async function runTranscription(samples, language, signal, words) {
    if (disposed) throw new TinyAsrError("engine_failed", "tinyasr was disposed")
    if (signal.aborted) throw abortError()
    const float32 = toFloat32(samples)
    const list = await candidates(language ?? "")
    if (signal.aborted) throw abortError()
    if (!Array.isArray(list) || !list.length) {
      throw new TinyAsrError("engine_failed", `no language model is available for "${language || "automatic"}"`)
    }
    let chosen = list[0]
    const codes = []
    for (const one of list) {
      const code = String(one?.code || "").trim()
      if (code && !codes.some((seen) => baseOf(seen) === baseOf(code))) codes.push(code)
    }
    if (list.length > 1 && codes.length > 1) {
      const found = await detectLanguage(float32, codes, signal)
      if (found?.language) {
        const hit = String(found.language).toLowerCase()
        const exact = list.find((one) => String(one?.code || "").toLowerCase() === hit)
        const match = exact || list.find((one) => baseOf(one?.code) === baseOf(found.language))
        if (match) chosen = match
      }
    }
    if (!chosen?.model) throw new TinyAsrError("engine_failed", "no language model is available")
    await ensureModel(chosen.model, signal)
    return transcribeOnce(float32, chosen.language, signal, words)
  }

  function transcribe({ samples, language = "", signal, words } = {}) {
    if (disposed) return Promise.reject(new TinyAsrError("engine_failed", "tinyasr was disposed"))
    if (signal?.aborted) return Promise.reject(abortError())
    const controller = new AbortController()
    const onCallerAbort = () => controller.abort()
    signal?.addEventListener("abort", onCallerAbort, { once: true })
    active.add(controller)
    const context = contextWords(words)
    const run = queue.then(() => runTranscription(samples, language, controller.signal, context))
    queue = run.then(
      () => {},
      () => {},
    )
    return withAbort(run, controller.signal).finally(() => {
      signal?.removeEventListener("abort", onCallerAbort)
      active.delete(controller)
    })
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const controller of active) controller.abort()
    active.clear()
    rejectAll(new TinyAsrError("engine_failed", "tinyasr was disposed"))
    if (worker) {
      worker.terminate()
      worker = null
    }
    workerWasm = false
    lidLoaded = false
    loadedId = null
    wasmBytes = null
    vadBytes = null
    lidBytes = null
  }

  return { transcribe, dispose }
}
