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

/** Preview batch pushed to the session: 0.4 s of 16 kHz audio. */
const PUSH_SAMPLES = 6400

/** Audio one preview session window sees before it is freed and replaced by a fresh one. */
const WINDOW_SAMPLES = 12 * 16000

/** Prefix tinylid hears once when several installed languages are candidates. */
const LID_SAMPLES = 2 * 16000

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

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError()
}

function codesOf(list) {
  const codes = []
  for (const one of list) {
    const code = String(one?.code || "").trim()
    if (code && !codes.some((seen) => baseOf(seen) === baseOf(code))) codes.push(code)
  }
  return codes
}

function matchCandidate(list, foundLanguage) {
  if (!foundLanguage) return null
  const hit = String(foundLanguage).toLowerCase()
  return (
    list.find((one) => String(one?.code || "").toLowerCase() === hit) ||
    list.find((one) => baseOf(one?.code) === baseOf(foundLanguage)) ||
    null
  )
}

/** Float32 of at most `limit` Int16 samples from `pieces`, for one language detection. */
function float32Of(pieces, limit) {
  let length = 0
  for (const piece of pieces) length += piece.length
  const total = Math.min(length, limit)
  const out = new Float32Array(total)
  let at = 0
  for (const piece of pieces) {
    if (at >= total) break
    const n = Math.min(piece.length, total - at)
    for (let i = 0; i < n; i++) out[at + i] = piece[i] / 32768
    at += n
  }
  return out
}

/** Take `count` Int16 samples off the front of `batch` as one Float32 chunk. */
function takeBatch(batch, count) {
  const out = new Float32Array(count)
  let at = 0
  while (at < count) {
    const head = batch[0]
    const n = Math.min(head.length, count - at)
    for (let i = 0; i < n; i++) out[at + i] = head[i] / 32768
    at += n
    if (n === head.length) batch.shift()
    else batch[0] = head.subarray(n)
  }
  return out
}

/** Join preview windows without gluing Latin words or adding spaces inside Chinese. */
function joinPreview(head, tail) {
  if (!head) return tail
  if (!tail) return head
  const left = head[head.length - 1]
  const right = tail[0]
  const sep = /[A-Za-z0-9]/.test(left) && /[A-Za-z0-9]/.test(right) ? " " : ""
  return head + sep + tail
}

/**
 * Make one engine. `assetUrl(path)` gives a URL below this package's UI root
 * (KT's `kt.assetUrl`). `transcribe({ samples, language, signal, words })`
 * resolves to the text of a whole recording; `live({ audio, language, signal,
 * words, preview })` previews `audio` through session windows and resolves to
 * the file pass over the whole recording; `words` is an optional list of
 * phrases to bias toward; `dispose()` ends the worker.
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
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort)
        reject(abortError())
      }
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
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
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

  /** Serialize whole-file and live calls on one worker with shared abort/dispose. */
  function enqueue(work, signal) {
    if (disposed) return Promise.reject(new TinyAsrError("engine_failed", "tinyasr was disposed"))
    if (signal?.aborted) return Promise.reject(abortError())
    const controller = new AbortController()
    const onCallerAbort = () => controller.abort()
    signal?.addEventListener("abort", onCallerAbort, { once: true })
    active.add(controller)
    const run = queue.then(() => {
      throwIfAborted(controller.signal)
      return work(controller.signal)
    })
    queue = run.then(
      () => {},
      () => {},
    )
    return withAbort(run, controller.signal).finally(() => {
      signal?.removeEventListener("abort", onCallerAbort)
      active.delete(controller)
    })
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
    const codes = codesOf(list)
    if (list.length > 1 && codes.length > 1) {
      const found = await detectLanguage(float32, codes, signal)
      chosen = matchCandidate(list, found?.language) || chosen
    }
    if (!chosen?.model) throw new TinyAsrError("engine_failed", "no language model is available")
    await ensureModel(chosen.model, signal)
    return transcribeOnce(float32, chosen.language, signal, words)
  }

  /**
   * Live preview over `audio` (AsyncIterable of 16 kHz Int16Array) with rolling
   * session windows. Audio is read to EOF at once while previews run beside it
   * with at most one push in flight; EOF stops preview after that push. The
   * returned transcript is always the whole-recording file pass
   * (`runTranscription`), and a preview-only failure drops preview alone.
   */
  async function runLive({ audio, language, signal, preview }, context) {
    const chunks = []
    let totalSamples = 0
    let buffered = []
    let bufferedSamples = 0
    let stopped = false
    let wake = null

    const wakeUp = () => {
      const resolve = wake
      wake = null
      resolve?.()
    }

    let sessionId = 0
    let windowSamples = 0
    let doneText = ""
    let lastShown = ""

    const closeSession = async () => {
      const id = sessionId
      sessionId = 0
      if (!id || !worker || disposed) return
      try {
        await post({ type: "session-close", sessionId: id }).promise
      } catch {
        // Session cleanup is best effort and never decides the recording's outcome.
      }
    }

    const showPreview = (text) => {
      const value = typeof text === "string" ? text : ""
      if (value === lastShown) return
      lastShown = value
      try {
        preview?.(value)
      } catch {
        // A failing preview sink does not fail the recording.
      }
    }

    const waitForSamples = async (count) => {
      while (!stopped && bufferedSamples < count) {
        await new Promise((resolve) => {
          wake = resolve
        })
      }
      return !stopped && bufferedSamples >= count
    }

    const pushPiece = async (piece, modelLanguage) => {
      const count = piece.length
      if (!sessionId) {
        sessionId = ++seq
        windowSamples = 0
        await post({ type: "session-open", sessionId, language: modelLanguage, words: context }).promise
        throwIfAborted(signal)
      }
      if (stopped) return
      const { id, promise } = post({ type: "session-push", sessionId, samples: piece }, [piece.buffer])
      try {
        const msg = await withAbort(promise, signal)
        throwIfAborted(signal)
        windowSamples += count
        const combined = joinPreview(doneText, typeof msg.text === "string" ? msg.text : "")
        showPreview(combined)
        if (windowSamples >= WINDOW_SAMPLES) {
          doneText = combined
          await closeSession()
        }
      } finally {
        pending.delete(id)
      }
    }

    const iterator = audio[Symbol.asyncIterator]()
    const pump = (async () => {
      try {
        const list = await candidates(language ?? "")
        throwIfAborted(signal)
        if (!Array.isArray(list) || !list.length) {
          throw new TinyAsrError("engine_failed", `no language model is available for "${language || "automatic"}"`)
        }
        const codes = codesOf(list)
        let chosen = list[0]
        if (list.length > 1 && codes.length > 1) {
          if (!(await waitForSamples(LID_SAMPLES))) return
          let found = null
          try {
            found = await detectLanguage(float32Of(buffered, LID_SAMPLES), codes, signal)
          } catch {
            if (signal?.aborted) throw abortError()
          }
          throwIfAborted(signal)
          chosen = matchCandidate(list, found?.language) || chosen
        }
        if (stopped || !chosen?.model) return
        await ensureModel(chosen.model, signal)
        while (await waitForSamples(PUSH_SAMPLES)) {
          throwIfAborted(signal)
          const piece = takeBatch(buffered, PUSH_SAMPLES)
          bufferedSamples -= PUSH_SAMPLES
          await pushPiece(piece, chosen.language)
        }
      } catch {
        // A failed preview leaves the whole recording available to the file pass.
      } finally {
        buffered = null
        await closeSession()
      }
    })()

    let finished = false
    try {
      for (;;) {
        throwIfAborted(signal)
        const step = await withAbort(iterator.next(), signal)
        throwIfAborted(signal)
        if (step.done) {
          finished = true
          break
        }
        const chunk = step.value
        if (!(chunk instanceof Int16Array)) throw new TypeError("audio chunks must be 16 kHz mono Int16Array")
        if (!chunk.length) continue
        // `chunk` is owned once yielded; keep the reference without copying it.
        chunks.push(chunk)
        totalSamples += chunk.length
        if (buffered) {
          buffered.push(chunk)
          bufferedSamples += chunk.length
          wakeUp()
        }
      }
    } finally {
      stopped = true
      wakeUp()
      await pump
      if (!finished) {
        try {
          Promise.resolve(iterator.return?.()).catch(() => {})
        } catch {
          // Iterator close on abort is best effort.
        }
      }
    }
    throwIfAborted(signal)
    const samples = new Int16Array(totalSamples)
    let at = 0
    for (const piece of chunks) {
      samples.set(piece, at)
      at += piece.length
    }
    return runTranscription(samples, language, signal, context)
  }

  function live({ audio, language = "", signal, words, preview } = {}) {
    const context = contextWords(words)
    if (!disposed && !signal?.aborted && (!audio || typeof audio[Symbol.asyncIterator] !== "function")) {
      return Promise.reject(new TypeError("audio must be an AsyncIterable of 16 kHz Int16Array"))
    }
    return enqueue(
      (s) => runLive({ audio, language, signal: s, preview }, context),
      signal,
    )
  }

  function transcribe({ samples, language = "", signal, words } = {}) {
    const context = contextWords(words)
    return enqueue((s) => runTranscription(samples, language, s, context), signal)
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

  return { transcribe, live, dispose }
}
