/** Map KT speech tags to the exact decoder names in the browser packs. */
import { MODELS } from "./catalog.js"
import { installedModels } from "./models.js"

const normal = (tag) => tag.toLowerCase().replaceAll("_", "-")
const base = (tag) => normal(tag).split("-")[0]
const aliases = { nb: "no", nn: "no-Nynorsk", iw: "he", in: "id", ckb: "ku-Sorani", kmr: "ku-Kurmanji" }

function variant(tag) {
  const [code, ...parts] = normal(tag).split("-")
  if (code === "zh") {
    if (parts.includes("yue")) return "yue"
    if (parts.includes("hans")) return "zh-Hans"
    return parts.some((x) => ["tw", "hk", "mo", "hant"].includes(x)) ? "zh-Hant" : "zh-Hans"
  }
  return aliases[code] || tag
}

function pick(tag, models) {
  const wanted = normal(variant(tag))
  const code = base(wanted)
  const model = models.find((m) => m.languages.some((lang) => base(lang) === code))
  if (!model) return null
  const options = model.languages.filter((lang) => base(lang) === code)
  const exact = options.find((lang) => normal(lang) === wanted)
  const script = options.find((lang) => wanted.startsWith(normal(lang) + "-") && normal(lang) !== code)
  return { model, code, language: exact || script || options[0] }
}

/** Explicit requests prefer an installed pack. Auto detection stays within the local set. */
export function routes(tag, installed, preferences = []) {
  if (tag) {
    const one = pick(tag, installed) || pick(tag, MODELS)
    if (!one) throw new Error(`TinyASR does not support ${tag}`)
    return [one]
  }
  if (!installed.length) {
    const first = preferences.map((value) => pick(value, MODELS)).find(Boolean) || pick("en", MODELS)
    installed = [first.model]
  }
  const codes = new Set(installed.flatMap((model) => model.languages.map(base)))
  return [...codes].map((code) => {
    const preferred = preferences.find((tag) => base(variant(tag)) === code)
    return pick(preferred || code, installed)
  })
}

export async function candidates(tag) {
  return routes(tag, await installedModels(), globalThis.navigator?.languages || [])
}
