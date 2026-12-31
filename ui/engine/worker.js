/**
 * The worker of the tinyasr engine: owns the WASM instances (one for the
 * recognizer and its model, one for the language detector) and runs one
 * request at a time. Messages:
 *
 *   main -> worker  { id, type: "wasm", wasm }        compile the module once
 *                   { id, type: "open", model, vad }  load (or switch to) a recognizer model
 *                   { id, type: "lid", lid, vad }     load the language detector
 *                   { id, type: "detect", samples, candidates }
 *                   { id, type: "transcribe", samples, language, words }  (Float32 transferred)
 *                   { id, type: "session-open", sessionId, language, words }  preview session on loaded model
 *                   { id, type: "session-push", sessionId, samples }          (Float32 transferred)
 *                   { id, type: "session-close", sessionId }                 free the preview session
 *                   { id, type: "cancel", target }    a request id
 *                   { type: "close" }
 *   worker -> main  { id, ok: true }                       answer to "wasm", "session-open", "session-close"
 *                   { id, ok: true, version, languages, chunkMs }   answer to "open"
 *                   { id, ok: true, languages }            answer to "lid"
 *                   { id, ok: true, language, p }          answer to "detect" ("" when nobody speaks)
 *                   { id, ok: true, text }                 answer to "transcribe" or "session-push"
 *                   { id, cancelled: true }                after "cancel" or for a closed session's push
 *                   { id, ok: false, code, message }       any failure
 */

import { abortError, createTinyAsrRuntime, TinyAsrError } from "./engine.js"
import { openTinyLid } from "./lid.js"

let wasmModule = null
let asr = null
let lid = null
let liveSession = null
const cancelled = new Set()
const running = new Set()

function closeLiveSession() {
  const current = liveSession
  liveSession = null
  current?.handle.free()
}

function failure(error) {
  const code = error?.code || "engine_failed"
  return { ok: false, code, message: String(error?.message ?? error) }
}

function isCancelled(error, id) {
  return error?.name === "AbortError" || cancelled.has(id)
}

self.onmessage = async (event) => {
  const msg = event.data
  if (!msg || typeof msg !== "object") return
  try {
    if (msg.type === "wasm") {
      if (!(msg.wasm instanceof WebAssembly.Module)) wasmModule = await WebAssembly.compile(msg.wasm)
      else wasmModule = msg.wasm
      self.postMessage({ id: msg.id, ok: true })
      return
    }
    if (msg.type === "cancel") {
      if (running.has(msg.target)) cancelled.add(msg.target)
      return
    }
    if (msg.type === "close") {
      closeLiveSession()
      asr?.dispose()
      asr = null
      lid?.dispose()
      lid = null
      self.close()
      return
    }
    if (msg.type === "open") {
      if (!wasmModule) throw new TinyAsrError("engine_failed", "tinyasr wasm is not loaded")
      closeLiveSession()
      if (!asr) asr = createTinyAsrRuntime(wasmModule)
      asr.loadModel(msg.model, msg.vad)
      self.postMessage({
        id: msg.id,
        ok: true,
        version: asr.version,
        languages: asr.languages,
        chunkMs: asr.chunkMs,
      })
      return
    }
    if (msg.type === "lid") {
      if (!wasmModule) throw new TinyAsrError("engine_failed", "tinyasr wasm is not loaded")
      lid?.dispose()
      lid = null
      lid = await openTinyLid({ wasm: wasmModule, model: msg.lid, vad: msg.vad })
      self.postMessage({ id: msg.id, ok: true, languages: lid.languages })
      return
    }
    if (msg.type === "detect") {
      running.add(msg.id)
      try {
        if (!lid) throw new TinyAsrError("engine_failed", "tinyasr language detection is not open")
        const found = lid.detect(msg.samples, msg.candidates, { stopped: () => cancelled.has(msg.id) })
        if (cancelled.has(msg.id)) throw abortError()
        self.postMessage({ id: msg.id, ok: true, language: found?.language || "", p: found?.p || 0 })
      } catch (error) {
        if (isCancelled(error, msg.id)) self.postMessage({ id: msg.id, cancelled: true })
        else self.postMessage({ id: msg.id, ...failure(error) })
      } finally {
        cancelled.delete(msg.id)
        running.delete(msg.id)
      }
      return
    }
    if (msg.type === "session-open") {
      if (!asr) throw new TinyAsrError("engine_failed", "tinyasr is not open")
      closeLiveSession()
      const handle = asr.session({ language: msg.language || undefined, words: msg.words })
      liveSession = { id: msg.sessionId, handle }
      self.postMessage({ id: msg.id, ok: true })
      return
    }
    if (msg.type === "session-push") {
      if (!liveSession || liveSession.id !== msg.sessionId) {
        self.postMessage({ id: msg.id, cancelled: true })
        return
      }
      try {
        const text = liveSession.handle.push(msg.samples)
        self.postMessage({ id: msg.id, ok: true, text })
      } catch (error) {
        closeLiveSession()
        self.postMessage({ id: msg.id, ...failure(error) })
      }
      return
    }
    if (msg.type === "session-close") {
      if (liveSession && (!msg.sessionId || liveSession.id === msg.sessionId)) closeLiveSession()
      self.postMessage({ id: msg.id, ok: true })
      return
    }
    if (msg.type === "transcribe") {
      running.add(msg.id)
      try {
        if (!asr) throw new TinyAsrError("engine_failed", "tinyasr is not open")
        const text = await asr.transcribe(msg.samples, {
          language: msg.language,
          words: msg.words,
          stopped: () => cancelled.has(msg.id),
        })
        if (cancelled.has(msg.id)) throw abortError()
        self.postMessage({ id: msg.id, ok: true, text })
      } catch (error) {
        if (isCancelled(error, msg.id)) self.postMessage({ id: msg.id, cancelled: true })
        else self.postMessage({ id: msg.id, ...failure(error) })
      } finally {
        cancelled.delete(msg.id)
        running.delete(msg.id)
      }
      return
    }
  } catch (error) {
    self.postMessage({ id: msg.id, ...failure(error) })
  }
}
