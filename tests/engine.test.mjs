/**
 * Real-WASM checks of the engine wrappers and the worker protocol (Node).
 * They need the pinned model files, which are not in the repository:
 *
 *   TINYASR_TEST_MODELS=/path/to/unpacked/models node --test tests/
 *
 * The folder is looked for zh*.tzf, tinylid*.bin and silero_vad*.onnx; a
 * second recognizer en-ru-uk*.tzf and speech zh*.wav / en*.wav add the
 * switching and language-detection checks. A code*.wav (a Chinese sentence
 * with an English programming term, e.g. macOS `say -v Tingting
 * --data-format=LEI16@16000 --file-format=WAVE -o code01.wav
 * '这个项目用 Docker 部署，先跑一下 git diff 看看改动。'`) adds the
 * context-word checks. Without the files the tests skip.
 */

import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import { createTinyAsrRuntime, openTinyAsr, TinyAsrError } from "../ui/engine/engine.js"
import { openTinyLid } from "../ui/engine/lid.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const WASM_DIR = resolve(HERE, "../ui/engine")
const MODEL_DIR = process.env.TINYASR_TEST_MODELS
  ? resolve(process.env.TINYASR_TEST_MODELS)
  : resolve(HERE, "../models")

const SKIP_HINT = "set TINYASR_TEST_MODELS to the unpacked TinyASR model files"

function names() {
  try {
    return readdirSync(MODEL_DIR).filter((name) => {
      try {
        return statSync(join(MODEL_DIR, name)).isFile()
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

const files = names()
const find = (pattern) => {
  const name = files.find((one) => pattern.test(one))
  return name ? join(MODEL_DIR, name) : null
}

const zhPath = find(/^zh(?:[.-].*)?\.tzf$/)
const enPath = find(/^en-ru-uk(?:[.-].*)?\.tzf$/)
const lidPath = find(/^tinylid(?:[.-].*)?\.bin$/)
const vadPath = find(/^silero_vad(?:[.-].*)?\.onnx$/)
const zhWavPath = find(/^zh(?:[._-].*)?\.wav$/)
const enWavPath = find(/^en(?:[._-].*)?\.wav$/)
const codeWavPath = find(/^code.*\.wav$/)

const read = new Map()
function bytes(path) {
  if (!read.has(path)) read.set(path, new Uint8Array(readFileSync(path)))
  return read.get(path)
}

function wasmBytes() {
  for (const name of ["tinyasr-relaxed.wasm", "tinyasr.wasm"]) {
    const data = new Uint8Array(readFileSync(join(WASM_DIR, name)))
    if (WebAssembly.validate(data)) return data
  }
  throw new Error("no valid tinyasr wasm in ui/engine")
}

/** 16 kHz mono 16-bit PCM WAV to the Float32 audio the engine takes. */
function readWav(path) {
  const buffer = readFileSync(path)
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const tag = (at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3))
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error(`${path}: not a WAV file`)
  let fmt = null
  let data = null
  for (let at = 12; at + 8 <= view.byteLength; ) {
    const id = tag(at)
    const size = view.getUint32(at + 4, true)
    if (id === "fmt ") {
      fmt = {
        format: view.getUint16(at + 8, true),
        channels: view.getUint16(at + 10, true),
        rate: view.getUint32(at + 12, true),
        bits: view.getUint16(at + 22, true),
      }
    }
    if (id === "data") data = { at: at + 8, size }
    at += 8 + size + (size % 2)
  }
  if (!fmt || !data) throw new Error(`${path}: no fmt or data chunk`)
  if (fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== 16000 || fmt.bits !== 16) {
    throw new Error(`${path}: need 16 kHz mono 16-bit PCM, got ${JSON.stringify(fmt)}`)
  }
  const pcm = new Int16Array(buffer.buffer, buffer.byteOffset + data.at, Math.floor(data.size / 2))
  const out = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768
  return out
}

test(
  "tinylid names its languages and detects speech among the candidates",
  { skip: !(lidPath && vadPath) && SKIP_HINT, timeout: 20000 },
  async () => {
    const lid = await openTinyLid({ wasm: wasmBytes(), model: bytes(lidPath), vad: bytes(vadPath) })
    try {
      assert.ok(lid.languages.includes("zh"))
      assert.ok(lid.languages.includes("en"))
      assert.ok(lid.languages.length >= 70, `found ${lid.languages.length} languages`)
      assert.ok(lid.memoryBytes > 0)
      assert.equal(lid.detect(new Float32Array(16000), ["zh", "en"]), null, "silence holds no speech")
      if (zhWavPath) {
        const found = lid.detect(readWav(zhWavPath), ["zh", "en", "ja"])
        assert.equal(found?.language, "zh")
        assert.ok(found.p > 0.5, `zh probability ${found?.p}`)
        assert.equal(lid.detect(readWav(zhWavPath), "zh,en")?.language, "zh", "a code list works too")
      }
      if (enWavPath) {
        const found = lid.detect(readWav(enWavPath), ["zh", "en", "ja"])
        assert.equal(found?.language, "en")
        const restricted = lid.detect(readWav(enWavPath), ["zh", "ja"])
        assert.ok(restricted && ["zh", "ja"].includes(restricted.language), "the answer stays among the candidates")
      }
    } finally {
      lid.dispose()
    }
    assert.throws(() => lid.detect(new Float32Array(1600), ["zh"]), TinyAsrError)
  },
)

test(
  "a runtime keeps one model at a time, frees it before switching and refuses after dispose",
  { skip: !(zhPath && vadPath) && SKIP_HINT, timeout: 30000 },
  async () => {
    const module = await WebAssembly.compile(wasmBytes())
    const runtime = createTinyAsrRuntime(module)
    runtime.loadModel(bytes(zhPath), bytes(vadPath))
    assert.deepEqual(runtime.languages, ["zh-Hans", "zh-Hant"])
    assert.equal(runtime.loaded, true)
    const zhMemory = runtime.memoryBytes
    assert.equal(await runtime.transcribe(new Float32Array(16000), { language: "zh-Hans" }), "")
    if (enPath) {
      runtime.loadModel(bytes(enPath), bytes(vadPath))
      assert.deepEqual(runtime.languages, ["en", "ru", "uk"])
      assert.ok(
        runtime.memoryBytes <= zhMemory + 8 * 1024 * 1024,
        `switching freed the previous model (${runtime.memoryBytes} vs ${zhMemory})`,
      )
      await assert.rejects(
        runtime.transcribe(new Float32Array(1600), { language: "zh-Hans" }),
        (error) => error instanceof TinyAsrError && error.code === "engine_failed",
      )
      runtime.loadModel(bytes(zhPath), bytes(vadPath))
      assert.deepEqual(runtime.languages, ["zh-Hans", "zh-Hant"])
      assert.ok(runtime.memoryBytes <= zhMemory + 8 * 1024 * 1024)
    }

    const corrupt = bytes(zhPath).slice()
    corrupt[0] ^= 0xff
    assert.throws(
      () => runtime.loadModel(corrupt, bytes(vadPath)),
      (error) => error instanceof TinyAsrError && /not a tinyasr model file/.test(error.message),
    )
    assert.equal(runtime.loaded, false, "the previous model was freed before the failed load")
    assert.deepEqual(runtime.languages, [])
    await assert.rejects(runtime.transcribe(new Float32Array(1600), { language: "zh-Hans" }), TinyAsrError)

    runtime.loadModel(bytes(zhPath), bytes(vadPath))
    runtime.dispose()
    assert.equal(runtime.loaded, false)
    assert.throws(() => runtime.loadModel(bytes(zhPath), bytes(vadPath)), TinyAsrError)
  },
)

test(
  "openTinyAsr still opens an engine from WASM bytes",
  { skip: !(zhPath && vadPath) && SKIP_HINT, timeout: 20000 },
  async () => {
    const engine = await openTinyAsr({ wasm: wasmBytes(), model: bytes(zhPath), vad: bytes(vadPath) })
    try {
      assert.equal(engine.version, 10)
      assert.deepEqual(engine.languages, ["zh-Hans", "zh-Hant"])
      assert.ok(engine.chunkMs > 0)
      assert.equal(typeof engine.session, "function")
      assert.equal(await engine.transcribe(new Float32Array(16000), { language: "zh-Hans" }), "")
    } finally {
      engine.dispose()
    }
  },
)

test(
  "context words bias the full-context pass and never make silence speak",
  { skip: !(zhPath && vadPath && codeWavPath) && `${SKIP_HINT} and a code*.wav`, timeout: 30000 },
  async () => {
    const runtime = createTinyAsrRuntime(await WebAssembly.compile(wasmBytes()))
    runtime.loadModel(bytes(zhPath), bytes(vadPath))
    try {
      const loaded = runtime.memoryBytes
      const samples = readWav(codeWavPath)
      const greedy = await runtime.transcribe(samples, { language: "zh-Hans", beam: 1 })
      const greedyWords = await runtime.transcribe(samples, { language: "zh-Hans", beam: 1, words: ["Docker", "git"] })
      assert.equal(greedyWords, greedy, "greedy decoding ignores context words")
      assert.ok(!greedy.includes("Docker"), `the recording needs a term the model misses: ${greedy}`)
      const biased = await runtime.transcribe(samples, { language: "zh-Hans", words: ["Docker", "git"] })
      assert.ok(biased.includes("Docker"), `context words should bring back Docker: ${biased}`)
      assert.equal(
        await runtime.transcribe(new Float32Array(16000), { language: "zh-Hans", words: ["Docker", "git"] }),
        "",
        "context words do not make silence speak",
      )
      assert.ok(runtime.memoryBytes <= loaded + 2 * 1024 * 1024, "context graph stays inside the loaded memory")
    } finally {
      runtime.dispose()
    }
  },
)

function pushChunks(handle, samples, sizes = [640]) {
  const previews = []
  for (let off = 0, step = 0; off < samples.length; step++) {
    const end = Math.min(off + sizes[step % sizes.length], samples.length)
    previews.push(handle.push(samples.subarray(off, end)))
    off = end
  }
  return previews
}

const closedError = (error) => error instanceof TinyAsrError && error.code === "engine_failed"

test(
  "session pushes full previews of any chunk size, biases beam 4 with words and frees idempotently",
  { skip: !(zhPath && vadPath && zhWavPath) && SKIP_HINT, timeout: 60000 },
  async () => {
    const runtime = createTinyAsrRuntime(await WebAssembly.compile(wasmBytes()))
    runtime.loadModel(bytes(zhPath), bytes(vadPath))
    try {
      const zh = readWav(zhWavPath)
      const session = runtime.session({ language: "zh-Hans" })
      const previews = pushChunks(session, zh, [1, 640, 37, 3200, 3, 1600])
      assert.ok(previews.every((one) => typeof one === "string"))
      assert.ok(previews.at(-1).includes("今天") && previews.at(-1).includes("公园"), `full preview, not last-chunk delta: ${previews.at(-1)}`)
      assert.ok(new Set(previews).size > 2, "preview updates while audio streams in")
      assert.equal(session.push(new Float32Array(0)), previews.at(-1), "an empty push changes nothing")
      assert.throws(() => session.push(new Int16Array(640)), TypeError)
      assert.equal(typeof session.push(new Float32Array(0)), "string", "session still works after a bad push")
      session.free()
      session.free()
      assert.throws(() => session.push(zh.subarray(0, 640)), closedError)

      const two = new Float32Array(zh.length * 2 + 40000)
      two.set(zh, 0)
      two.set(zh, zh.length + 40000)
      const gap = zh.length + 36000
      const acrossPause = runtime.session({ language: "zh-Hans" })
      const pausePreview = pushChunks(acrossPause, two.subarray(0, gap), [1600]).at(-1)
      const afterSecond = pushChunks(acrossPause, two.subarray(gap), [1600]).at(-1)
      acrossPause.free()
      assert.ok(pausePreview.includes("公园"), `committed words stay in the preview during a pause: ${pausePreview}`)
      assert.equal((afterSecond.match(/今天/g) || []).length, 2, `preview keeps earlier committed words too: ${afterSecond}`)

      if (codeWavPath) {
        const code = readWav(codeWavPath)
        const plainSession = runtime.session({ language: "zh-Hans" })
        const plain = pushChunks(plainSession, code).at(-1)
        plainSession.free()
        assert.ok(!plain.includes("Docker"), `model misses Docker without words: ${plain}`)

        const biasedSession = runtime.session({
          language: "zh-Hans",
          words: ["  Docker\n", "", null, 42, "git", "Docker"],
        })
        const biased = pushChunks(biasedSession, code).at(-1)
        biasedSession.free()
        assert.ok(biased.includes("Docker"), `default beam 4 uses context words: ${biased}`)

        const silentSession = runtime.session({ language: "zh-Hans", words: ["Docker", "git"] })
        const silent = pushChunks(silentSession, new Float32Array(32000))
        silentSession.free()
        assert.ok(silent.every((one) => one === ""), "context words never make silence speak")
      }
    } finally {
      runtime.dispose()
    }
  },
)

test(
  "interleaved sessions stay independent and freeing them leaks no WASM memory",
  { skip: !(zhPath && vadPath && zhWavPath && codeWavPath) && `${SKIP_HINT} and a code*.wav`, timeout: 90000 },
  async () => {
    const runtime = createTinyAsrRuntime(await WebAssembly.compile(wasmBytes()))
    runtime.loadModel(bytes(zhPath), bytes(vadPath))
    try {
      const zh = readWav(zhWavPath)
      const code = readWav(codeWavPath)
      const a = runtime.session({ language: "zh-Hans" })
      const b = runtime.session({ language: "zh-Hans", words: ["Docker"] })
      const half = Math.floor(Math.min(zh.length, code.length) / 2 / 640) * 640
      let lastA = ""
      let lastB = ""
      for (let off = 0; off < half; off += 640) {
        lastA = a.push(zh.subarray(off, off + 640))
        lastB = b.push(code.subarray(off, off + 640))
      }
      b.free()
      for (let off = half; off < zh.length; off += 640) {
        lastA = a.push(zh.subarray(off, Math.min(off + 640, zh.length)))
      }
      a.free()
      assert.ok(lastA.includes("公园") && !lastA.includes("项目"), `session A unaffected by session B: ${lastA}`)
      assert.ok(lastB.includes("项目") && !lastB.includes("今天"), `session B heard its own audio: ${lastB}`)

      const warmSession = runtime.session({ language: "zh-Hans" })
      warmSession.push(zh.subarray(0, 16000))
      warmSession.free()
      const warm = runtime.memoryBytes
      for (let i = 0; i < 64; i++) {
        const s = runtime.session({ language: "zh-Hans", words: i % 2 ? ["Docker"] : [] })
        s.push(zh.subarray(0, 16000))
        s.free()
      }
      assert.ok(runtime.memoryBytes <= warm + 2 * 1024 * 1024, `freed sessions do not accumulate memory (${runtime.memoryBytes} vs ${warm})`)
    } finally {
      runtime.dispose()
    }
  },
)

test(
  "model switch, unload and dispose close open sessions safely and bad session options fail cleanly",
  { skip: !(zhPath && vadPath && zhWavPath) && SKIP_HINT, timeout: 60000 },
  async () => {
    const runtime = createTinyAsrRuntime(await WebAssembly.compile(wasmBytes()))
    runtime.loadModel(bytes(zhPath), bytes(vadPath))
    try {
      const zh = readWav(zhWavPath)
      const s1 = runtime.session({ language: "zh-Hans" })
      const s2 = runtime.session({ language: "zh-Hans" })
      s1.push(zh.subarray(0, 16000))
      s2.push(zh.subarray(0, 16000))
      runtime.loadModel(bytes(enPath || zhPath), bytes(vadPath))
      assert.throws(() => s1.push(zh.subarray(0, 640)), closedError)
      assert.throws(() => s2.push(zh.subarray(0, 640)), closedError)
      s1.free()
      s2.free()

      const missingLang = enPath ? "zh-Hans" : "en"
      for (const language of ["", "zh,en", missingLang]) {
        assert.throws(() => runtime.session({ language }), closedError, `language ${JSON.stringify(language)} must fail`)
      }

      const stillWorks = runtime.session({ language: runtime.languages[0] })
      pushChunks(stillWorks, zh.subarray(0, 16000))
      stillWorks.free()

      if (enPath && enWavPath) {
        const enSession = runtime.session({ language: "en" })
        const enText = pushChunks(enSession, readWav(enWavPath)).at(-1)
        enSession.free()
        assert.ok(enText.includes("park"), `session honours the requested language: ${enText}`)
      }

      const open = runtime.session({ language: runtime.languages[0] })
      runtime.unloadModel()
      assert.equal(runtime.loaded, false)
      assert.throws(() => open.push(zh.subarray(0, 640)), closedError)
      open.free()
      assert.throws(() => runtime.session({ language: runtime.languages[0] || "zh-Hans" }), closedError, "no session without a model")

      runtime.loadModel(bytes(zhPath), bytes(vadPath))
      const beforeDispose = runtime.session({ language: "zh-Hans" })
      runtime.dispose()
      assert.throws(() => beforeDispose.push(zh.subarray(0, 640)), closedError)
      beforeDispose.free()
      assert.throws(() => runtime.session({ language: "zh-Hans" }), closedError, "no session after dispose")
    } finally {
      runtime.dispose()
    }
  },
)

test(
  "the worker protocol runs the real WASM: open, transcribe, detect, switch and cancel",
  { skip: !(zhPath && lidPath && vadPath) && SKIP_HINT, timeout: 40000 },
  async () => {
    const previousSelf = Object.getOwnPropertyDescriptor(globalThis, "self")
    const waiters = new Map()
    let closed = false
    globalThis.self = {
      postMessage(data) {
        const waiting = waiters.get(data.id)
        if (waiting) {
          waiters.delete(data.id)
          waiting(data)
        }
      },
      close() {
        closed = true
      },
    }
    try {
      await import(pathToFileURL(resolve(WASM_DIR, "worker.js")).href + `?test=${Date.now()}`)
      assert.equal(typeof globalThis.self.onmessage, "function")
      let seq = 0
      const ask = (payload) =>
        new Promise((resolve, reject) => {
          const id = ++seq
          waiters.set(id, (data) => {
            if (data.ok) resolve(data)
            else reject(Object.assign(new Error(data.message), { code: data.code }))
          })
          globalThis.self.onmessage({ data: { ...payload, id } })
        })

      await ask({ type: "wasm", wasm: wasmBytes() })
      const opened = await ask({ type: "open", model: bytes(zhPath), vad: bytes(vadPath) })
      assert.deepEqual(opened.languages, ["zh-Hans", "zh-Hant"])
      assert.equal(
        (await ask({ type: "transcribe", samples: new Float32Array(16000), language: "zh-Hans" })).text,
        "",
      )
      if (codeWavPath) {
        const biased = await ask({
          type: "transcribe",
          samples: readWav(codeWavPath),
          language: "zh-Hans",
          words: ["Docker", "git"],
        })
        assert.ok(biased.text.includes("Docker"), biased.text)
      }
      const loaded = await ask({ type: "lid", lid: bytes(lidPath), vad: bytes(vadPath) })
      assert.ok(loaded.languages.includes("zh"))
      if (zhWavPath) {
        const found = await ask({ type: "detect", samples: readWav(zhWavPath), candidates: ["zh", "en"] })
        assert.equal(found.language, "zh")
      }
      if (enPath) {
        const swapped = await ask({ type: "open", model: bytes(enPath), vad: bytes(vadPath) })
        assert.deepEqual(swapped.languages, ["en", "ru", "uk"])
        assert.equal((await ask({ type: "transcribe", samples: new Float32Array(1600), language: "en" })).text, "")
      }

      const long = new Float32Array(16000 * 12)
      const id = ++seq
      const reply = new Promise((resolve) => waiters.set(id, resolve))
      globalThis.self.onmessage({ data: { id, type: "transcribe", samples: long, language: enPath ? "en" : "zh-Hans" } })
      globalThis.self.onmessage({ data: { id: ++seq, type: "cancel", target: id } })
      assert.equal((await reply).cancelled, true)

      globalThis.self.onmessage({ data: { type: "close" } })
      assert.equal(closed, true)
    } finally {
      if (previousSelf) Object.defineProperty(globalThis, "self", previousSelf)
      else delete globalThis.self
    }
  },
)
