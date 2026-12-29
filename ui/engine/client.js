/**
 * The page side of the tinyasr engine: fetches the WASM and the model once,
 * keeps one worker, runs one transcription at a time.
 *
 * Model and VAD are the pinned files of dkaraush/tinyasr (GPL-3.0-or-later);
 * their gzip bytes are checked against the pinned SHA-256 and kept in Cache
 * Storage when the browser has it. The WASM comes from this package.
 */

import { abortError, languageFor, TinyAsrError } from "./engine.js"

const UPSTREAM =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0/models/"
const FILES = {
  model: {
    url: UPSTREAM + "zh.tzf.gz",
    sha256: "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea",
    bytes: 37248441,
  },
  vad: {
    url: UPSTREAM + "silero_vad.onnx.gz",
    sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
    bytes: 1936861,
  },
}
const CACHE = "kt-tinyasr-1"
const WASM = ["engine/tinyasr-relaxed.wasm", "engine/tinyasr.wasm"]

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer)
  let hex = ""
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0")
  return hex
}

/** Gzip bytes unpacked; anything else as it is (a server may have done it). */
async function gunzipped(buffer) {
  const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength))
  if (head[0] !== 0x1f || head[1] !== 0x8b) return buffer
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Response(stream).arrayBuffer()
}

async function cacheHit(spec) {
  if (typeof caches === "undefined") return null
  try {
    const cache = await caches.open(CACHE)
    const hit = await cache.match(spec.url)
    return hit ? await hit.arrayBuffer() : null
  } catch {
    return null
  }
}

async function cachePut(spec, buffer) {
  if (typeof caches === "undefined") return
  try {
    const cache = await caches.open(CACHE)
    await cache.put(spec.url, new Response(buffer))
  } catch {
    // A full or refused cache still lets this transcription run.
  }
}

/** The pinned file: from Cache Storage when intact, else downloaded and checked. */
async function verified(spec, signal) {
  const hit = await cacheHit(spec)
  if (hit && (await sha256Hex(hit)) === spec.sha256) return hit
  const res = await fetch(spec.url, { signal })
  if (!res.ok) throw new TinyAsrError("engine_failed", `could not download ${spec.url}: ${res.status}`)
  const buffer = await res.arrayBuffer()
  if ((await sha256Hex(buffer)) !== spec.sha256) {
    throw new TinyAsrError("engine_failed", `wrong checksum for ${spec.url}`)
  }
  await cachePut(spec, buffer)
  return buffer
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

/**
 * Make one engine. `assetUrl(path)` gives a URL below this package's UI root
 * (KT's `kt.assetUrl`). `transcribe({ samples, language, signal })` resolves to
 * the text; `dispose()` ends the worker.
 */
export function createTinyAsr({ assetUrl }) {
  let worker = null
  let opened = null
  let seq = 0
  let queue = Promise.resolve()
  let disposed = false
  const pending = new Map()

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
    opened = null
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

  function request(payload, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      worker.postMessage({ ...payload, id }, transfer)
    })
  }

  function ensureOpen(signal) {
    if (opened) return opened
    if (signal?.aborted) return Promise.reject(abortError())
    // Aborting the caller's signal aborts the downloads started for it.
    const loading = new AbortController()
    const onAbort = () => loading.abort()
    signal?.addEventListener("abort", onAbort, { once: true })
    opened = (async () => {
      worker = new Worker(assetUrl("engine/worker.js"), { type: "module" })
      worker.onmessage = onMessage
      worker.onerror = (event) => {
        event?.preventDefault?.()
        broken(event?.message || "tinyasr worker failed")
      }
      worker.onmessageerror = () => broken("tinyasr worker message failed")
      const [wasm, modelGz, vadGz] = await Promise.all([
        loadWasm(assetUrl, loading.signal),
        verified(FILES.model, loading.signal),
        verified(FILES.vad, loading.signal),
      ])
      const [model, vad] = await Promise.all([gunzipped(modelGz), gunzipped(vadGz)])
      await request({ type: "open", wasm, model, vad }, [wasm, model, vad])
    })()
      .catch((error) => {
        opened = null
        if (worker) {
          worker.terminate()
          worker = null
        }
        throw error
      })
      .finally(() => signal?.removeEventListener("abort", onAbort))
    return opened
  }

  async function send(samples, language, signal) {
    if (signal?.aborted) throw abortError()
    await ensureOpen(signal)
    if (signal?.aborted) throw abortError()
    const float32 = toFloat32(samples)
    const id = ++seq
    const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
    const onAbort = () => worker?.postMessage({ id: ++seq, type: "cancel", target: id })
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      worker.postMessage({ id, type: "transcribe", samples: float32, language: languageFor(language) }, [
        float32.buffer,
      ])
      const msg = await reply
      return msg.text
    } finally {
      signal?.removeEventListener("abort", onAbort)
      pending.delete(id)
    }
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

  function transcribe({ samples, language = "", signal } = {}) {
    if (disposed) return Promise.reject(new TinyAsrError("engine_failed", "tinyasr was disposed"))
    if (signal?.aborted) return Promise.reject(abortError())
    const run = queue.then(() => send(samples, language, signal))
    queue = run.then(
      () => {},
      () => {},
    )
    return withAbort(run, signal)
  }

  function dispose() {
    disposed = true
    rejectAll(new TinyAsrError("engine_failed", "tinyasr was disposed"))
    if (worker) {
      worker.terminate()
      worker = null
    }
    opened = null
  }

  return { transcribe, dispose }
}
