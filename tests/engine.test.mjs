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
 * context-word check. Without the files the tests skip.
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
