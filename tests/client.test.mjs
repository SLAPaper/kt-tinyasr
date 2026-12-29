/**
 * Cancellation behaviour of the page-side tinyasr client (Node, fake Worker and
 * fetch). Run: node --test tests/
 *
 * Catches: cancelling while the first model download is still in flight leaves
 * it running and blocks the next request behind the dead one.
 */

import assert from "node:assert/strict"
import test from "node:test"

import { createTinyAsr } from "../ui/engine/client.js"

const MODEL_SHA = "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea"
const VAD_SHA = "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13"
/** A valid, empty WASM module: enough for `WebAssembly.validate`. */
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

class FakeWorker {
  static created = []
  constructor(url, options) {
    this.url = url
    this.options = options
    this.terminated = false
    this.onmessage = null
    this.onerror = null
    this.onmessageerror = null
    FakeWorker.created.push(this)
  }
  postMessage(msg) {
    if (msg.type === "open") {
      queueMicrotask(() =>
        this.reply({
          id: msg.id,
          ok: true,
          version: 10,
          languages: ["zh-Hans", "zh-Hant"],
          chunkMs: 640,
        }),
      )
    } else if (msg.type === "transcribe") {
      queueMicrotask(() => this.reply({ id: msg.id, ok: true, text: "ok" }))
    }
  }
  reply(data) {
    if (!this.terminated) this.onmessage?.({ data })
  }
  terminate() {
    this.terminated = true
  }
}

function waitFor(predicate, timeout = 500) {
  return new Promise((resolve) => {
    const at = Date.now()
    const tick = () => {
      if (predicate()) return resolve(true)
      if (Date.now() - at > timeout) return resolve(false)
      setTimeout(tick, 2)
    }
    tick()
  })
}

/** A download that only ends when its signal aborts (or never, without one). */
function hangingFetch(signal) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new DOMException("Aborted", "AbortError"))
    if (signal?.aborted) return fail()
    signal?.addEventListener("abort", fail, { once: true })
  })
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function installFakes({ modelReply, digest }) {
  const fetches = []
  FakeWorker.created = []
  const saved = {
    fetch: globalThis.fetch,
    Worker: globalThis.Worker,
    crypto: Object.getOwnPropertyDescriptor(globalThis, "crypto"),
  }
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url)
    fetches.push({ url: href, signal: options.signal })
    if (href.endsWith(".wasm")) return new Response(EMPTY_WASM.slice(), { status: 200 })
    if (href.includes("zh.tzf")) return modelReply(options.signal, "model")
    if (href.includes("silero_vad")) return modelReply(options.signal, "vad")
    throw new Error(`unexpected fetch ${href}`)
  }
  globalThis.Worker = FakeWorker
  if (digest) {
    Object.defineProperty(globalThis, "crypto", {
      value: { subtle: { digest } },
      configurable: true,
    })
  }
  const restore = () => {
    globalThis.fetch = saved.fetch
    if (saved.Worker === undefined) delete globalThis.Worker
    else globalThis.Worker = saved.Worker
    if (saved.crypto) Object.defineProperty(globalThis, "crypto", saved.crypto)
  }
  return { fetches, restore }
}

test("abort during the first model download stops it and frees the queue", { timeout: 3000 }, async () => {
  const { fetches, restore } = installFakes({ modelReply: (signal) => hangingFetch(signal) })
  try {
    const engine = createTinyAsr({ assetUrl: (path) => `/pkg/ui/${path}` })
    const first = new AbortController()
    const one = engine.transcribe({
      samples: new Int16Array(1600),
      language: "zh-CN",
      signal: first.signal,
    })
    one.catch(() => {})
    assert.ok(await waitFor(() => fetches.some((f) => f.url.includes("zh.tzf"))), "download started")
    const modelFetch = fetches.find((f) => f.url.includes("zh.tzf"))
    first.abort()
    await assert.rejects(one, (error) => error?.name === "AbortError")
    assert.ok(modelFetch.signal, "the model download received an AbortSignal")
    assert.equal(modelFetch.signal.aborted, true, "the cancel reached the model download")
    assert.ok(
      await waitFor(() => FakeWorker.created[0]?.terminated === true),
      "the abandoned worker was terminated",
    )

    const two = engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    two.catch(() => {})
    assert.ok(
      await waitFor(() => fetches.filter((f) => f.url.includes("zh.tzf")).length >= 2),
      "the next request starts its own download",
    )
  } finally {
    restore()
  }
})

test("an already aborted signal rejects without fetching", { timeout: 3000 }, async () => {
  const { fetches, restore } = installFakes({ modelReply: (signal) => hangingFetch(signal) })
  try {
    const engine = createTinyAsr({ assetUrl: (path) => `/pkg/ui/${path}` })
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      engine.transcribe({ samples: new Int16Array(160), language: "", signal: controller.signal }),
      (error) => error?.name === "AbortError",
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(fetches.length, 0)
  } finally {
    restore()
  }
})

test("after a cancelled download the next request loads and transcribes", { timeout: 3000 }, async () => {
  let firstModel = true
  const modelReply = (signal, kind) => {
    if (kind === "model" && firstModel) {
      firstModel = false
      return hangingFetch(signal)
    }
    return Promise.resolve(new Response(encoder.encode(kind)))
  }
  const digest = async (algorithm, data) => {
    const text = decoder.decode(data)
    const hex = text === "model" ? MODEL_SHA : text === "vad" ? VAD_SHA : null
    if (!hex) throw new Error(`unexpected digest input: ${text}`)
    const bytes = new Uint8Array(32)
    for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return bytes.buffer
  }
  const { fetches, restore } = installFakes({ modelReply, digest })
  try {
    const engine = createTinyAsr({ assetUrl: (path) => `/pkg/ui/${path}` })
    const first = new AbortController()
    const one = engine.transcribe({
      samples: new Int16Array(1600),
      language: "zh-CN",
      signal: first.signal,
    })
    one.catch(() => {})
    await waitFor(() => fetches.some((f) => f.url.includes("zh.tzf")))
    first.abort()
    await assert.rejects(one, (error) => error?.name === "AbortError")

    const text = await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    assert.equal(text, "ok")
  } finally {
    restore()
  }
})
