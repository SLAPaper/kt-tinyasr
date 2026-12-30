/**
 * TinyASR's model packs in this browser: the catalogue's files of
 * dkaraush/tinyasr (GPL-3.0-or-later), checked against their SHA-256 and
 * kept as gzip bytes in Cache Storage when the browser has it. The engine,
 * the Settings section and installedModels() share this module; nothing else
 * is ever put in the cache.
 */

import { abortError, TinyAsrError } from "./engine.js"
import { FILES, MODELS } from "./catalog.js"

export { FILES, MODELS }

export const CACHE = "kt-tinyasr-1"

/** What every recognizer needs first: speech or silence, and which language it is. */
export const PARTS = [FILES.vad, FILES.lid]

export function modelById(id) {
  return MODELS.find((one) => one.id === id)
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer)
  let hex = ""
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0")
  return hex
}

/** The cache, or null when this browser cannot open Cache Storage. */
async function openCache() {
  if (typeof caches === "undefined") return null
  try {
    return await caches.open(CACHE)
  } catch {
    return null
  }
}

async function cacheHit(spec) {
  const cache = await openCache()
  if (!cache) return null
  try {
    const hit = await cache.match(spec.url)
    return hit ? await hit.arrayBuffer() : null
  } catch {
    return null
  }
}

async function cachePut(spec, buffer) {
  const cache = await openCache()
  if (!cache)
    return new TinyAsrError("engine_failed", "could not write to browser cache: unavailable")
  try {
    await cache.put(spec.url, new Response(buffer))
    return null
  } catch (error) {
    // A full or refused cache still lets this transcription run.
    const reason = error?.message || String(error)
    return new TinyAsrError("engine_failed", `could not write to browser cache: ${reason}`)
  }
}

async function hasKey(cache, spec) {
  try {
    return (await cache.match(spec.url)) != null
  } catch {
    return false
  }
}

async function dropKey(cache, spec) {
  try {
    await cache.delete(spec.url)
  } catch {
    // Already gone.
  }
}

/** The response body with progress in bytes; a body-less response is read at once. */
function readWithProgress(res, spec, onProgress) {
  if (!onProgress || !res.body) return res.arrayBuffer()
  const reader = res.body.getReader()
  const chunks = []
  let received = 0
  return (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      chunks.push(value)
      received += value.byteLength
      onProgress(received, spec.bytes)
    }
    const out = new Uint8Array(received)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.byteLength
    }
    return out.buffer
  })()
}

async function fetchVerified(spec, signal, onProgress) {
  const res = await fetch(spec.url, { signal })
  if (!res.ok)
    throw new TinyAsrError("engine_failed", `could not download ${spec.url}: ${res.status}`)
  const buffer = await readWithProgress(res, spec, onProgress)
  if ((await sha256Hex(buffer)) !== spec.sha256) {
    throw new TinyAsrError("engine_failed", `wrong checksum for ${spec.url}`)
  }
  if (signal?.aborted) throw abortError()
  const cacheError = await cachePut(spec, buffer)
  return { buffer, cacheError }
}

/** Downloads in flight by URL: a second caller waits on the same transfer. */
const flying = new Map()

function joined(job, spec, signal, onProgress) {
  if (signal?.aborted) return Promise.reject(abortError())
  job.users += 1
  if (onProgress) job.listeners.add(onProgress)
  let settled = false
  let onAbort = null
  return new Promise((resolve, reject) => {
    const leave = () => {
      if (onProgress) job.listeners.delete(onProgress)
      if (onAbort) signal?.removeEventListener("abort", onAbort)
    }
    onAbort = () => {
      if (settled) return
      settled = true
      leave()
      job.users -= 1
      if (job.users === 0) {
        if (flying.get(spec.url) === job) flying.delete(spec.url)
        job.controller.abort()
      }
      reject(abortError())
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    job.promise.then(
      (value) => {
        if (settled) return
        settled = true
        leave()
        job.users -= 1
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        leave()
        job.users -= 1
        reject(error)
      },
    )
  })
}

function startDownload(spec, signal, onProgress) {
  let job = flying.get(spec.url)
  if (!job) {
    const controller = new AbortController()
    job = { controller, users: 0, listeners: new Set(), promise: null }
    job.promise = fetchVerified(spec, controller.signal, (received, total) => {
      for (const listener of [...job.listeners]) listener(received, total)
    }).finally(() => {
      if (flying.get(spec.url) === job) flying.delete(spec.url)
    })
    job.promise.catch(() => {})
    flying.set(spec.url, job)
  }
  return joined(job, spec, signal, onProgress)
}

/** A cache hit or the shared download: the bytes, and any cache write failure. */
async function verifiedResult(spec, signal, onProgress) {
  if (signal?.aborted) throw abortError()
  const hit = await cacheHit(spec)
  const valid = hit && (await sha256Hex(hit)) === spec.sha256
  if (signal?.aborted) throw abortError()
  if (valid) return { buffer: hit, cacheError: null }
  return startDownload(spec, signal, onProgress)
}

/** The pinned file: from Cache Storage when intact, else downloaded and checked. */
export async function verified(spec, signal, onProgress) {
  return (await verifiedResult(spec, signal, onProgress)).buffer
}

/** Fetch a model and the shared parts it needs, with `onProgress(done, size)` for what was missing. */
export async function downloadModel(model, { signal, onProgress } = {}) {
  if (signal?.aborted) throw abortError()
  const cache = await openCache()
  const wanted = []
  for (const spec of [...PARTS, model]) {
    if (!(cache && (await hasKey(cache, spec)))) wanted.push(spec)
  }
  const size = wanted.reduce((sum, spec) => sum + spec.bytes, 0)
  if (wanted.length) onProgress?.(0, size)
  let base = 0
  for (const spec of wanted) {
    if (signal?.aborted) throw abortError()
    const one = await verifiedResult(
      spec,
      signal,
      onProgress
        ? (received) => onProgress(Math.min(base + received, size), size)
        : undefined,
    )
    if (one.cacheError) throw one.cacheError
    base += spec.bytes
    onProgress?.(Math.min(base, size), size)
  }
  return model
}

/** What this browser has cached of each model, read from the cache keys alone. */
export async function packState() {
  const cache = await openCache()
  const shared = PARTS.reduce((sum, spec) => sum + spec.bytes, 0)
  const models = {}
  if (!cache) {
    for (const model of MODELS) models[model.id] = { ready: false, size: model.bytes + shared }
    return { canCache: false, models }
  }
  const vad = await hasKey(cache, FILES.vad)
  const lid = await hasKey(cache, FILES.lid)
  for (const model of MODELS) {
    const there = await hasKey(cache, model)
    if (there && vad && lid) {
      models[model.id] = { ready: true, size: model.bytes }
      continue
    }
    let size = there ? 0 : model.bytes
    if (!vad) size += FILES.vad.bytes
    if (!lid) size += FILES.lid.bytes
    models[model.id] = { ready: false, size }
  }
  return { canCache: true, models }
}

/** The models whose file is in this browser's cache, in catalogue order. */
export async function installedModels() {
  const cache = await openCache()
  if (!cache) return []
  const found = []
  for (const model of MODELS) {
    if (await hasKey(cache, model)) found.push(model)
  }
  return found
}

/** Delete a model; the parts all models share go with the last one. */
export async function clearModel(model, { keepShared = false } = {}) {
  const cache = await openCache()
  if (!cache) return
  await dropKey(cache, model)
  if (keepShared) return
  for (const other of MODELS) {
    if (other.id !== model.id && (await hasKey(cache, other))) return
  }
  for (const spec of PARTS) await dropKey(cache, spec)
}
