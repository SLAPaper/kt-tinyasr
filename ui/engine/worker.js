/**
 * The worker of the tinyasr engine: owns the WASM instance and runs one
 * transcription at a time. Messages:
 *
 *   main -> worker  { id, type: "open", wasm, model, vad }   (buffers transferred)
 *                   { id, type: "transcribe", samples, language }  (Float32 transferred)
 *                   { id, type: "cancel", target }     the transcribe message's id
 *                   { type: "close" }
 *   worker -> main  { id, ok: true, version, languages, chunkMs }   answer to "open"
 *                   { id, ok: true, text }                          answer to "transcribe"
 *                   { id, cancelled: true }                         after "cancel"
 *                   { id, ok: false, code, message }                any failure
 */

import { abortError, openTinyAsr, TinyAsrError } from "./engine.js"

let engine = null
const cancelled = new Set()

function failure(error) {
  const code = error?.code || "engine_failed"
  return { ok: false, code, message: String(error?.message ?? error) }
}

self.onmessage = async (event) => {
  const msg = event.data
  if (!msg || typeof msg !== "object") return
  try {
    if (msg.type === "open") {
      engine?.dispose()
      engine = await openTinyAsr({ wasm: msg.wasm, model: msg.model, vad: msg.vad })
      self.postMessage({
        id: msg.id,
        ok: true,
        version: engine.version,
        languages: engine.languages,
        chunkMs: engine.chunkMs,
      })
      return
    }
    if (msg.type === "cancel") {
      cancelled.add(msg.target)
      return
    }
    if (msg.type === "close") {
      engine?.dispose()
      engine = null
      self.close()
      return
    }
    if (msg.type === "transcribe") {
      if (!engine) throw new TinyAsrError("engine_failed", "tinyasr is not open")
      try {
        const text = await engine.transcribe(msg.samples, {
          language: msg.language,
          stopped: () => cancelled.has(msg.id),
        })
        if (cancelled.has(msg.id)) throw abortError()
        self.postMessage({ id: msg.id, ok: true, text })
      } catch (error) {
        if (error?.name === "AbortError" || cancelled.has(msg.id)) {
          self.postMessage({ id: msg.id, cancelled: true })
        } else {
          self.postMessage({ id: msg.id, ...failure(error) })
        }
      } finally {
        cancelled.delete(msg.id)
      }
      return
    }
  } catch (error) {
    self.postMessage({ id: msg.id, ...failure(error) })
  }
}
