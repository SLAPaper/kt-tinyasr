#!/usr/bin/env node
/**
 * Reproduces the minimal Chinese path of the tinyasr engine in Node, without a
 * browser or worker:
 *
 *   node tools/fetch-models.mjs
 *   node tools/verify.mjs --wav zh.wav
 *
 * `zh.wav` is 16 kHz mono 16-bit PCM Chinese speech. The reference run used:
 *   say -v Tingting --data-format=LEI16@16000 --file-format=WAVE -o zh.wav \
 *     "今天天气很好，我们一起去公园散步吧。"
 */

import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

import { languageFor, openTinyAsr, TinyAsrError } from "../ui/engine/engine.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const args = {}
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a.startsWith("--")) args[a.slice(2)] = process.argv[++i]
}

const WASM = resolve(args.wasm || resolve(HERE, "../ui/engine/tinyasr.wasm"))
const MODEL = resolve(args.model || resolve(HERE, "../models/zh.tzf.gz"))
const VAD = resolve(args.vad || resolve(HERE, "../models/silero_vad.onnx.gz"))
const WAV = args.wav ? resolve(args.wav) : null
const EXPECT = args.expect || "今天天气很好，我们一起去公园散步吧。"
const HANT_EXPECT = args["hant-expect"] || "今天天氣很好，我們一起去公園散步吧。"

let failed = 0
function check(name, condition, detail = "") {
  if (condition) console.log(`ok   ${name}${detail ? ` (${detail})` : ""}`)
  else {
    failed++
    console.log(`FAIL ${name}${detail ? ` (${detail})` : ""}`)
  }
}

function unpack(bytes) {
  return bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes
}

function readWav(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const tag = (at) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3))
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file")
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
  if (!fmt || !data) throw new Error("WAV has no fmt or data chunk")
  if (fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== 16000 || fmt.bits !== 16) {
    throw new Error(`need 16 kHz mono 16-bit PCM WAV, got ${JSON.stringify(fmt)}`)
  }
  const bytes = Uint8Array.prototype.slice.call(buffer, data.at, data.at + data.size)
  return new Int16Array(bytes.buffer, 0, bytes.byteLength / 2)
}

function toFloat32(pcm) {
  const out = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768
  return out
}

async function errorOf(work) {
  try {
    await work()
    return null
  } catch (error) {
    return error
  }
}

console.log(`wasm  ${WASM}`)
console.log(`model ${MODEL}`)
console.log(`vad   ${VAD}`)

const wasm = await readFile(WASM)
const model = unpack(await readFile(MODEL))
const vad = unpack(await readFile(VAD))

let t = performance.now()
const engine = await openTinyAsr({ wasm, model, vad })
const loadMs = Math.round(performance.now() - t)
console.log(`loaded in ${loadMs} ms, wasm memory ${(engine.memoryBytes / 1048576).toFixed(1)} MiB`)

check("version is 10", engine.version === 10, String(engine.version))
check("languages are zh-Hans, zh-Hant", JSON.stringify(engine.languages) === JSON.stringify(["zh-Hans", "zh-Hant"]), engine.languages.join(","))
check("chunk length is reported", engine.chunkMs > 0, `${engine.chunkMs} ms`)

check("languageFor('') is zh-Hans", languageFor("") === "zh-Hans")
check("languageFor('zh-CN') is zh-Hans", languageFor("zh-CN") === "zh-Hans")
check("languageFor('zh-TW') is zh-Hant", languageFor("zh-TW") === "zh-Hant")
check("languageFor('zh-HK') is zh-Hant", languageFor("zh-HK") === "zh-Hant")
check("languageFor('ja') stays zh-Hans", languageFor("ja") === "zh-Hans")

let sample = null
if (WAV) {
  sample = toFloat32(readWav(await readFile(WAV)))
  console.log(`wav   ${WAV} (${(sample.length / 16000).toFixed(2)} s)`)
  t = performance.now()
  const text = await engine.transcribe(sample, { language: "zh-Hans" })
  check("zh-Hans transcript", text === EXPECT, `${JSON.stringify(text)} in ${Math.round(performance.now() - t)} ms`)
  t = performance.now()
  const hant = await engine.transcribe(sample, { language: "zh-Hant" })
  check("zh-Hant transcript", hant === HANT_EXPECT, `${JSON.stringify(hant)} in ${Math.round(performance.now() - t)} ms`)
}

const silence = new Float32Array(Math.round(0.5 * 16000))
const quietly = await engine.transcribe(silence, { language: "zh-Hans" })
check("silence gives no text", quietly === "", JSON.stringify(quietly))

const langErr = await errorOf(() => engine.transcribe(silence, { language: "en" }))
check(
  "unknown language is a coded error",
  langErr instanceof TinyAsrError && langErr.code === "engine_failed" && /does not have the language/.test(langErr.message),
  langErr?.message,
)

const corrupt = new Uint8Array(model)
corrupt[0] ^= 0xff
const loadErr = await errorOf(() => openTinyAsr({ wasm, model: corrupt, vad }))
check(
  "corrupt model fails to load",
  loadErr instanceof TinyAsrError && loadErr.code === "engine_failed" && /not a tinyasr model file/.test(loadErr.message),
  loadErr?.message,
)

if (sample) {
  const long = new Float32Array(sample.length * 3)
  for (let i = 0; i < 3; i++) long.set(sample, i * sample.length)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 0)
  const aborted = await errorOf(() => engine.transcribe(long, { language: "zh-Hans", signal: controller.signal }))
  clearTimeout(timer)
  check("abort stops between chunks", aborted?.name === "AbortError", aborted?.name)
  const again = await engine.transcribe(sample, { language: "zh-Hans" })
  check("engine works after an abort", again === EXPECT, JSON.stringify(again))
}

engine.dispose()
const afterDispose = await errorOf(() => engine.transcribe(silence, { language: "zh-Hans" }))
check("disposed engine refuses work", afterDispose instanceof TinyAsrError, afterDispose?.message)

console.log(failed ? `${failed} check(s) failed` : "all checks passed")
process.exit(failed ? 1 : 0)
