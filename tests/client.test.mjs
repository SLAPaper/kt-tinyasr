/**
 * Behaviour of the page-side tinyasr client (Node, fake Worker, fetch and
 * Cache Storage): language candidates, tinylid detection, model switching,
 * cancellation and disposal. Run: node --test tests/
 *
 * Catches: a download or load that is not cancellable and blocks the queue,
 * a cancelled request whose late answer is used, detection outside the
 * downloaded languages, and a model switch that leaves the old model in use.
 */

import assert from "node:assert/strict"
import test from "node:test"

import { createTinyAsr } from "../ui/engine/client.js"
import { contextWords } from "../ui/engine/engine.js"
import { CACHE, FILES, MODELS } from "../ui/engine/models.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
/** A valid, empty WASM module: enough for `WebAssembly.validate`. */
const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

const SPECS = [FILES.vad, FILES.lid, ...MODELS]
const SPEC_BY_URL = new Map(SPECS.map((spec) => [spec.url, spec]))
const SPEC_BY_BODY = new Map(SPECS.map((spec) => ["body:" + spec.url, spec]))
const bodyOf = (spec) => encoder.encode("body:" + spec.url)

async function fakeDigest(algorithm, data) {
  const text = decoder.decode(data instanceof Uint8Array ? data : new Uint8Array(data))
  const spec = SPEC_BY_BODY.get(text)
  if (!spec) throw new Error(`unexpected digest input: ${text.slice(0, 60)}`)
  const bytes = new Uint8Array(32)
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(spec.sha256.slice(i * 2, i * 2 + 2), 16)
  return bytes.buffer
}

function fakeCaches({ onPut } = {}) {
  const stores = new Map()
  const storeOf = (name) => {
    if (!stores.has(name)) stores.set(name, new Map())
    return stores.get(name)
  }
  return {
    caches: {
      async has(name) {
        return stores.has(name)
      },
      async open(name) {
        const store = storeOf(name)
        return {
          async match(url) {
            const body = store.get(String(url))
            return body === undefined ? undefined : new Response(body.slice())
          },
          async put(url, response) {
            if (onPut) await onPut(String(url))
            store.set(String(url), new Uint8Array(await response.arrayBuffer()))
          },
          async delete(url) {
            return store.delete(String(url))
          },
        }
      },
    },
    put(name, url, bytes) {
      storeOf(name).set(String(url), Uint8Array.from(bytes))
    },
    has(name, url) {
      return storeOf(name).has(String(url))
    },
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

function installFakes({ fetchFor, worker = {}, onPut } = {}) {
  const store = fakeCaches({ onPut })
  const state = { fetches: [], workers: [], received: [], sessions: [] }
  const saved = {
    fetch: globalThis.fetch,
    Worker: globalThis.Worker,
    crypto: Object.getOwnPropertyDescriptor(globalThis, "crypto"),
    caches: Object.getOwnPropertyDescriptor(globalThis, "caches"),
  }

  class FakeWorker {
    constructor(url, options) {
      this.url = url
      this.options = options
      this.terminated = false
      this.onmessage = null
      this.onerror = null
      this.onmessageerror = null
      this.inFlight = new Map()
      this.session = null
      state.workers.push(this)
    }
    postMessage(msg) {
      state.received.push(msg)
      if (worker.onMessage?.(msg, this) === true) return
      if (msg.type === "cancel") {
        const held = this.inFlight.get(msg.target)
        if (held) {
          this.inFlight.delete(msg.target)
          this.reply({ id: msg.target, cancelled: true })
        }
        return
      }
      if ((msg.type === "transcribe" || msg.type === "detect") && worker.holdTypes?.has(msg.type)) {
        this.inFlight.set(msg.id, msg)
        return
      }
      this.autoReply(msg)
      worker.onSent?.(msg, this)
    }
    hold(msg) {
      this.inFlight.set(msg.id, msg)
    }
    release(msg, override = {}) {
      this.inFlight.delete(msg.id)
      if (Object.keys(override).length) this.reply({ id: msg.id, ...override })
      else this.autoReply(msg)
    }
    autoReply(msg) {
      if (msg.type === "wasm") return this.reply({ id: msg.id, ok: true })
      if (msg.type === "lid") return this.reply({ id: msg.id, ok: true, languages: ["zh", "en"] })
      if (msg.type === "open") return this.reply({ id: msg.id, ok: true, version: 10, languages: ["x"], chunkMs: 640 })
      if (msg.type === "transcribe") return this.reply({ id: msg.id, ok: true, text: worker.text ?? "ok" })
      if (msg.type === "session-open") {
        this.session = { id: msg.sessionId, language: msg.language, words: msg.words, lengths: [], closed: false }
        state.sessions.push(this.session)
        return this.reply({ id: msg.id, ok: true })
      }
      if (msg.type === "session-push") {
        if (!this.session || this.session.id !== msg.sessionId) return this.reply({ id: msg.id, cancelled: true })
        this.session.lengths.push(msg.samples.length)
        const text = typeof worker.sessionText === "function" ? worker.sessionText(msg, this.session) : (worker.sessionText ?? "preview")
        return this.reply({ id: msg.id, ok: true, text })
      }
      if (msg.type === "session-close") {
        if (this.session) this.session.closed = true
        this.session = null
        return this.reply({ id: msg.id, ok: true })
      }
      if (msg.type === "detect") {
        const language = typeof worker.detect === "function" ? worker.detect(msg) : (worker.detect ?? "zh")
        return this.reply({ id: msg.id, ok: true, language, p: 0.9 })
      }
    }
    reply(data) {
      if (!this.terminated) this.onmessage?.({ data })
    }
    terminate() {
      this.terminated = true
    }
  }

  globalThis.fetch = async (url, options = {}) => {
    const href = String(url)
    state.fetches.push({ url: href, signal: options.signal })
    if (href.endsWith(".wasm")) return new Response(EMPTY_WASM.slice(), { status: 200 })
    const spec = SPEC_BY_URL.get(href)
    if (!spec) throw new Error(`unexpected fetch ${href}`)
    const custom = fetchFor?.(spec, options.signal, href)
    if (custom !== undefined) return custom
    return new Response(bodyOf(spec), { status: 200 })
  }
  globalThis.Worker = FakeWorker
  Object.defineProperty(globalThis, "crypto", { value: { subtle: { digest: fakeDigest } }, configurable: true })
  Object.defineProperty(globalThis, "caches", { value: store.caches, configurable: true })

  const restore = () => {
    globalThis.fetch = saved.fetch
    if (saved.Worker === undefined) delete globalThis.Worker
    else globalThis.Worker = saved.Worker
    if (saved.crypto) Object.defineProperty(globalThis, "crypto", saved.crypto)
    if (saved.caches) Object.defineProperty(globalThis, "caches", saved.caches)
    else delete globalThis.caches
  }

  const modelOf = (id) => MODELS.find((model) => model.id === id)
  const install = (id) => {
    const model = modelOf(id)
    store.put(CACHE, model.url, bodyOf(model))
    return model
  }
  const openedIds = () =>
    state.received
      .filter((msg) => msg.type === "open")
      .map((msg) => {
        const text = decoder.decode(new Uint8Array(msg.model))
        return SPEC_BY_BODY.get(text)?.id ?? text
      })

  return { state, store, worker, restore, install, openedIds }
}

const engineOf = () => createTinyAsr({ assetUrl: (path) => `/pkg/ui/${path}` })

test("an explicit language loads its model without running tinylid", { timeout: 3000 }, async () => {
  const fakes = installFakes()
  const engine = engineOf()
  try {
    const text = await engine.transcribe({ samples: new Int16Array(1600), language: "zh-TW" })
    assert.equal(text, "ok")
    assert.deepEqual(fakes.openedIds(), ["zh"])
    const sent = fakes.state.received.filter((msg) => msg.type === "transcribe")
    assert.equal(sent.length, 1)
    assert.equal(sent[0].language, "zh-Hant")
    assert.equal(
      fakes.state.received.some((msg) => msg.type === "lid" || msg.type === "detect"),
      false,
      "no language detection for an explicit language",
    )
    assert.ok(fakes.store.has(CACHE, FILES.vad.url), "the shared VAD is cached")
    assert.ok(fakes.store.has(CACHE, FILES.lid.url), "the shared lid is cached")
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("context words reach the worker cleaned and optional", { timeout: 3000 }, async () => {
  const fakes = installFakes()
  const engine = engineOf()
  try {
    await engine.transcribe({
      samples: new Int16Array(1600),
      language: "zh-CN",
      words: ["  Docker ", "git", "", 42, "Docker", "x".repeat(300)],
    })
    await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    const sent = fakes.state.received.filter((msg) => msg.type === "transcribe")
    assert.deepEqual(sent[0].words, ["Docker", "git", "x".repeat(200)])
    assert.deepEqual(sent[1].words, [])
    const many = Array.from({ length: 70 }, (_, i) => `word${i}`)
    assert.equal(contextWords(many).length, 64)
    assert.deepEqual(contextWords("Docker"), [])
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("one installed language skips tinylid and uses the model's own language", { timeout: 3000 }, async () => {
  const fakes = installFakes()
  fakes.install("zh")
  const engine = engineOf()
  try {
    const text = await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.equal(text, "ok")
    assert.deepEqual(fakes.openedIds(), ["zh"])
    assert.equal(fakes.state.received.filter((msg) => msg.type === "detect").length, 0)
    assert.equal(fakes.state.received.filter((msg) => msg.type === "lid").length, 0)
    assert.equal(fakes.state.received.find((msg) => msg.type === "transcribe").language, "zh-Hans")
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("automatic detection runs tinylid on the installed languages and switches models", { timeout: 3000 }, async () => {
  const fakes = installFakes()
  fakes.install("zh")
  fakes.install("ja")
  let calls = 0
  fakes.worker.detect = () => (++calls === 1 ? "zh" : "ja")
  const engine = engineOf()
  try {
    const first = await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.equal(first, "ok")
    assert.deepEqual(fakes.openedIds(), ["zh"])
    assert.equal(fakes.state.received.find((msg) => msg.type === "transcribe").language, "zh-Hans")

    const second = await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.equal(second, "ok")
    assert.deepEqual(fakes.openedIds(), ["zh", "ja"], "the second language opens its own model")
    const sent = fakes.state.received.filter((msg) => msg.type === "transcribe")
    assert.deepEqual(sent.map((msg) => msg.language), ["zh-Hans", "ja"])
    assert.equal(fakes.state.workers.length, 1, "the model switch stays in the same worker")
    const detects = fakes.state.received.filter((msg) => msg.type === "detect")
    assert.equal(detects.length, 2)
    assert.deepEqual(detects[0].candidates.slice().sort(), ["ja", "zh"], "only installed languages are candidates")
    assert.equal(fakes.state.received.filter((msg) => msg.type === "lid").length, 1, "tinylid loads once")
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("language detection picks a language of one multi-language pack and falls back to the first candidate", { timeout: 3000 }, async () => {
  const fakes = installFakes()
  fakes.install("en-ru-uk")
  const answers = ["ru", ""]
  fakes.worker.detect = () => answers.shift() ?? ""
  const engine = engineOf()
  try {
    const first = await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.equal(first, "ok")
    const second = await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.equal(second, "ok")
    const sent = fakes.state.received.filter((msg) => msg.type === "transcribe")
    assert.deepEqual(sent.map((msg) => msg.language), ["ru", "en"])
    assert.deepEqual(fakes.openedIds(), ["en-ru-uk"], "one pack serves all three languages")
    const detects = fakes.state.received.filter((msg) => msg.type === "detect")
    assert.deepEqual(detects[0].candidates, ["en", "ru", "uk"])
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("a detected variant matches its candidate by base language", { timeout: 3000 }, async () => {
  const fakes = installFakes({ worker: { detect: "ku-Sorani" } })
  fakes.install("ku")
  fakes.install("zh")
  const engine = engineOf()
  try {
    await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.deepEqual(fakes.openedIds(), ["ku"])
    assert.equal(fakes.state.received.find((msg) => msg.type === "transcribe").language, "ku-Kurmanji")
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("abort during the first model download stops it and frees the queue", { timeout: 3000 }, async () => {
  let hung = false
  const fakes = installFakes({
    fetchFor: (spec, signal) => {
      if (spec.url.includes("zh.tzf") && !hung) {
        hung = true
        return hangingFetch(signal)
      }
    },
  })
  const engine = engineOf()
  try {
    const first = new AbortController()
    const one = engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN", signal: first.signal })
    one.catch(() => {})
    assert.ok(
      await waitFor(() => fakes.state.fetches.some((f) => f.url.includes("zh.tzf"))),
      "the model download started",
    )
    const modelFetch = fakes.state.fetches.find((f) => f.url.includes("zh.tzf"))
    first.abort()
    await assert.rejects(one, (error) => error?.name === "AbortError")
    assert.ok(modelFetch.signal, "the model download received an AbortSignal")
    assert.equal(modelFetch.signal.aborted, true, "the cancel reached the model download")

    const two = await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    assert.equal(two, "ok")
    assert.ok(
      fakes.state.fetches.filter((f) => f.url.includes("zh.tzf")).length >= 2,
      "the next request starts its own download",
    )
    assert.equal(fakes.state.workers.length, 1, "the worker is reused")
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("abort during the shared lid download stops it and frees the queue", { timeout: 3000 }, async () => {
  let hung = false
  const fakes = installFakes({
    fetchFor: (spec, signal) => {
      if (spec === FILES.lid && !hung) {
        hung = true
        return hangingFetch(signal)
      }
    },
  })
  fakes.install("zh")
  const engine = engineOf()
  try {
    const first = new AbortController()
    const one = engine.transcribe({ samples: new Int16Array(1600), language: "", signal: first.signal })
    one.catch(() => {})
    assert.ok(
      await waitFor(() => fakes.state.fetches.some((f) => f.url === FILES.lid.url)),
      "the lid download started",
    )
    const lidFetch = fakes.state.fetches.find((f) => f.url === FILES.lid.url)
    first.abort()
    await assert.rejects(one, (error) => error?.name === "AbortError")
    assert.equal(lidFetch.signal?.aborted, true, "the cancel reached the lid download")

    const two = await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.equal(two, "ok")
    assert.ok(fakes.state.fetches.filter((f) => f.url === FILES.lid.url).length >= 2, "the next request downloads lid again")
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("an already aborted signal rejects without fetching", { timeout: 3000 }, async () => {
  const fakes = installFakes()
  const engine = engineOf()
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      engine.transcribe({ samples: new Int16Array(160), language: "", signal: controller.signal }),
      (error) => error?.name === "AbortError",
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(fakes.state.fetches.length, 0)
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("aborting during language detection frees the queue and ignores the late answer", { timeout: 3000 }, async () => {
  let held = null
  const fakes = installFakes({
    worker: {
      onMessage(msg, worker) {
        if (msg.type === "detect" && !held) {
          held = msg
          worker.hold(msg)
          return true
        }
        return false
      },
    },
  })
  fakes.install("zh")
  fakes.install("ja")
  fakes.worker.detect = "ja"
  const engine = engineOf()
  try {
    const first = new AbortController()
    const one = engine.transcribe({ samples: new Int16Array(1600), language: "", signal: first.signal })
    one.catch(() => {})
    assert.ok(await waitFor(() => held !== null), "detection started")
    const detectId = held.id
    first.abort()
    await assert.rejects(one, (error) => error?.name === "AbortError")
    assert.ok(
      await waitFor(() => fakes.state.received.some((msg) => msg.type === "cancel" && msg.target === detectId)),
      "the detection was cancelled",
    )
    assert.equal(fakes.openedIds().length, 0, "no model is opened for the cancelled request")

    const two = await engine.transcribe({ samples: new Int16Array(1600), language: "" })
    assert.equal(two, "ok")
    assert.deepEqual(fakes.openedIds(), ["ja"])
    assert.equal(fakes.state.received.filter((msg) => msg.type === "transcribe").length, 1)
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("aborting a transcription cancels it in the worker and the next one still runs", { timeout: 3000 }, async () => {
  let held = null
  const fakes = installFakes({
    worker: {
      onMessage(msg, worker) {
        if (msg.type === "transcribe" && !held) {
          held = msg
          worker.hold(msg)
          return true
        }
        return false
      },
    },
  })
  const engine = engineOf()
  try {
    const first = new AbortController()
    const one = engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN", signal: first.signal })
    one.catch(() => {})
    assert.ok(await waitFor(() => held !== null), "transcription started")
    const transcribeId = held.id
    first.abort()
    await assert.rejects(one, (error) => error?.name === "AbortError")
    assert.ok(
      await waitFor(() => fakes.state.received.some((msg) => msg.type === "cancel" && msg.target === transcribeId)),
      "the transcription was cancelled",
    )
    const two = await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    assert.equal(two, "ok")
    assert.equal(fakes.state.received.filter((msg) => msg.type === "transcribe").length, 2)
    assert.deepEqual(fakes.openedIds(), ["zh"], "the loaded model is reused")
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("an abort while the model is loading keeps it available for the next request", { timeout: 3000 }, async () => {
  let held = null
  const fakes = installFakes({
    worker: {
      onMessage(msg, worker) {
        if (msg.type === "open" && !held) {
          held = msg
          worker.hold(msg)
          return true
        }
        return false
      },
    },
  })
  const engine = engineOf()
  try {
    const first = new AbortController()
    const one = engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN", signal: first.signal })
    one.catch(() => {})
    assert.ok(await waitFor(() => held !== null), "the model load started")
    first.abort()
    await assert.rejects(one, (error) => error?.name === "AbortError")
    assert.equal(fakes.openedIds().length, 1, "no transcription used the cancelled request")
    fakes.state.workers[0].release(held, { ok: true, version: 10, languages: ["zh-Hans", "zh-Hant"], chunkMs: 640 })

    const two = await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    assert.equal(two, "ok")
    assert.equal(fakes.state.received.filter((msg) => msg.type === "open").length, 1, "the model stayed loaded")
    assert.equal(fakes.state.received.filter((msg) => msg.type === "transcribe").length, 1)
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("a cache write failure still lets the engine transcribe from memory", { timeout: 3000 }, async () => {
  const fakes = installFakes({
    onPut: async () => {
      throw new Error("quota exceeded")
    },
  })
  const engine = engineOf()
  try {
    const zh = MODELS.find((model) => model.id === "zh")
    const first = await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    assert.equal(first, "ok")
    assert.deepEqual(fakes.openedIds(), ["zh"])
    assert.equal(fakes.store.has(CACHE, zh.url), false, "nothing was written to the refused cache")

    const second = await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    assert.equal(second, "ok")
    assert.equal(fakes.openedIds().length, 1, "the in-memory model is reused")
    assert.equal(fakes.state.received.filter((msg) => msg.type === "transcribe").length, 2)
  } finally {
    engine.dispose()
    fakes.restore()
  }
})

test("dispose aborts the first download and terminates the worker", { timeout: 3000 }, async () => {
  const fakes = installFakes({
    fetchFor: (spec, signal) => (spec.url.includes("zh.tzf") ? hangingFetch(signal) : undefined),
  })
  const engine = engineOf()
  try {
    const run = engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" })
    run.catch(() => {})
    assert.ok(
      await waitFor(() => fakes.state.fetches.some((f) => f.url.includes("zh.tzf"))),
      "the model download started",
    )
    const modelFetch = fakes.state.fetches.find((f) => f.url.includes("zh.tzf"))
    engine.dispose()
    await assert.rejects(run, (error) => error?.name === "AbortError")
    assert.equal(modelFetch.signal?.aborted, true, "the dispose reached the model download")
    assert.equal(fakes.state.workers[0]?.terminated, true, "the worker was terminated")
  } finally {
    fakes.restore()
  }
})

async function withEngine(options, fn) {
  const fakes = installFakes(options)
  const engine = engineOf()
  try {
    return await fn(engine, fakes)
  } finally {
    engine.dispose()
    fakes.restore()
  }
}

const blocks = (count, size = 1600) => Array.from({ length: count }, (_, i) => new Int16Array(size).fill(10 + i))

async function* streamOf(chunks, track = {}) {
  try {
    for (let i = 0; i < chunks.length; i++) {
      track.before?.(i)
      yield chunks[i]
    }
    track.done = true
  } finally {
    track.closed = true
  }
}

test("a lost preview session does not cancel the final file pass", { timeout: 3000 }, async () => {
  let failed = false
  await withEngine(
    {
      worker: {
        text: "all words",
        onMessage(msg, w) {
          if (msg.type !== "session-push") return false
          failed = true
          w.reply({ id: msg.id, cancelled: true })
          return true
        },
      },
    },
    async (engine) => {
      async function* audio() {
        for (let i = 0; i < 12; i++) {
          yield new Int16Array(1600).fill(i)
          if (i === 3) assert.ok(await waitFor(() => failed), "the preview push ran before EOF")
        }
      }
      assert.equal(await engine.live({ audio: audio(), language: "zh-CN" }), "all words")
    },
  )
})

test("a slow preview push never holds back audio to EOF, and finishes before the file pass", { timeout: 3000 }, async () => {
  let held = null
  await withEngine(
    {
      worker: {
        text: "file-final",
        onMessage(msg, w) {
          if (msg.type !== "session-push" || held) return false
          held = msg
          w.hold(msg)
          return true
        },
      },
    },
    async (engine, fakes) => {
      const track = {}
      const run = engine.live({ audio: streamOf(blocks(40), track), language: "zh-CN" })
      run.catch(() => {})
      assert.ok(await waitFor(() => track.done === true), "audio reached EOF while the first preview push is still in flight")
      assert.ok(held !== null, "a preview push was in flight")
      const received = fakes.state.received
      assert.equal(received.filter((m) => m.type === "session-push").length, 1, "no second preview push while one is in flight")
      assert.equal(received.some((m) => m.type === "transcribe"), false, "the file pass waits for the in-flight push")
      fakes.state.workers[0].release(held)
      assert.equal(await run, "file-final")
      assert.equal(received.filter((m) => m.type === "session-push").length, 1, "EOF skipped stale previews")
      assert.ok(
        received.findLastIndex((m) => m.type === "session-close") < received.findIndex((m) => m.type === "transcribe"),
        "the preview session closes before the file pass",
      )
    },
  )
})

test("aborting live with a preview in flight rejects AbortError and frees the worker", { timeout: 3000 }, async () => {
  let held = null
  await withEngine(
    {
      worker: {
        text: "after",
        onMessage(msg, w) {
          if (msg.type !== "session-push" || held) return false
          held = msg
          w.hold(msg)
          return true
        },
      },
    },
    async (engine, fakes) => {
      const controller = new AbortController()
      let ended = false
      async function* audio() {
        for (let i = 0; i < 12; i++) {
          if (i === 4) await new Promise((resolve) => controller.signal.addEventListener("abort", resolve, { once: true }))
          yield new Int16Array(1600).fill(i)
        }
        ended = true
      }
      const run = engine.live({ audio: audio(), language: "zh-CN", signal: controller.signal })
      run.catch(() => {})
      assert.ok(await waitFor(() => held !== null), "the first preview push started")
      controller.abort()
      await assert.rejects(run, (error) => error?.name === "AbortError")
      assert.equal(ended, false, "audio consumption stopped at the abort")
      assert.ok(fakes.state.sessions.every((s) => s.closed), "the preview session was freed")
      assert.equal(await engine.transcribe({ samples: new Int16Array(1600), language: "zh-CN" }), "after")
    },
  )
})

test("live detects the language before previewing and passes words to the session and the file pass", { timeout: 3000 }, async () => {
  await withEngine({ worker: { text: "file", detect: "ja", sessionText: "preview" } }, async (engine, fakes) => {
    fakes.install("zh")
    fakes.install("ja")
    async function* audio() {
      for (let i = 0; i < 30; i++) {
        yield new Int16Array(1600).fill(i)
        if (i === 19) assert.ok(await waitFor(() => fakes.state.sessions.length > 0), "the session opened after tinylid")
      }
    }
    const text = await engine.live({ audio: audio(), language: "", words: ["  Docker ", "git"], preview: () => {} })
    assert.equal(text, "file")
    const detects = fakes.state.received.filter((m) => m.type === "detect")
    assert.equal(detects.length, 2, "the preview and the file pass each detect once")
    assert.deepEqual(detects[0].candidates.slice().sort(), ["ja", "zh"])
    assert.equal(fakes.state.sessions[0]?.language, "ja", "the preview session uses the detected language")
    assert.deepEqual(fakes.state.sessions[0]?.words, ["Docker", "git"])
    const file = fakes.state.received.find((m) => m.type === "transcribe")
    assert.equal(file.language, "ja")
    assert.deepEqual(file.words, ["Docker", "git"], "words reach both preview and file passes")
  })
})

test("live rolls 12 s preview windows at one push in flight and returns the file pass", { timeout: 3000 }, async () => {
  let inFlight = 0
  let maxInFlight = 0
  let replied = 0
  let windowIndex = -1
  await withEngine(
    {
      worker: {
        text: "file-final",
        sessionText: () => ["alpha", "beta", "gamma"][windowIndex],
        onMessage(msg, w) {
          if (msg.type === "session-open") windowIndex++
          if (msg.type !== "session-push") return false
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          setTimeout(() => {
            inFlight--
            replied++
            w.autoReply(msg)
          }, 1)
          return true
        },
      },
    },
    async (engine, fakes) => {
      const previews = []
      async function* audio() {
        for (let i = 0; i < 280; i++) {
          if (i > 0 && i % 4 === 0) {
            const want = i / 4
            assert.ok(await waitFor(() => replied >= want), "the previous preview push finished")
          }
          yield new Int16Array(1600).fill(10 + i)
        }
        assert.ok(await waitFor(() => replied >= 70), "the last preview push finished")
      }
      const text = await engine.live({ audio: audio(), language: "zh-CN", preview: (t) => previews.push(t) })
      assert.equal(text, "file-final")
      assert.equal(maxInFlight, 1, "one session-push in flight at most")
      const pushes = fakes.state.received.filter((m) => m.type === "session-push")
      assert.equal(pushes.length, 70)
      assert.ok(pushes.every((m) => m.samples.length === 6400), "tiny blocks merged into 0.4 s pushes")
      assert.deepEqual(fakes.state.sessions.map((s) => s.lengths.reduce((a, b) => a + b, 0)), [192000, 192000, 64000])
      assert.ok(fakes.state.sessions.every((s) => s.closed), "every preview window freed")
      assert.deepEqual(previews, ["alpha", "alpha beta", "alpha beta gamma"], "windows joined, unchanged preview skipped")
      assert.equal(fakes.state.received.filter((m) => m.type === "transcribe")[0].samples.length, 280 * 1600)
      assert.ok(fakes.state.received.findLastIndex((m) => m.type === "session-close") < fakes.state.received.findIndex((m) => m.type === "transcribe"))
    },
  )
})
