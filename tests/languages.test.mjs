import assert from "node:assert/strict"
import test from "node:test"
import { MODELS } from "../ui/engine/catalog.js"
import { routes } from "../ui/engine/languages.js"

const pack = (id) => MODELS.find((m) => m.id === id)

test("every official writing variant selects its own decoder, including mixed packs", () => {
  for (const model of MODELS) {
    for (const language of model.languages) {
      const [target] = routes(language, [model])
      assert.equal(target.model, model)
      assert.equal(target.language, language)
    }
  }
})

test("language hints respect regional scripts, aliases and cached alternatives", () => {
  for (const [tag, expected] of [
    ["zh-TW", "zh-Hant"],
    ["zh-Hans-HK", "zh-Hans"],
    ["zh_CN", "zh-Hans"],
    ["nn", "no-Nynorsk"],
    ["nb", "no-Bokmål"],
    ["sr-Latn-RS", "sr_latn"],
    ["ar-EG", "ar-EG"],
    ["iw", "he"],
    ["ja-JP", "ja"],
    ["de-AT", "de"],
    ["yue-HK", "yue"],
  ]) {
    assert.equal(routes(tag, [])[0].language, expected, tag)
  }
  assert.equal(routes("en", [pack("en-km")])[0].model.id, "en-km")
  assert.throws(() => routes("fil", [pack("zh")]))
})

test("automatic recognition never expands an installed set or detects duplicate scripts", () => {
  const installed = [pack("zh"), pack("en-fa"), pack("fa")]
  assert.deepEqual(
    routes("", installed, ["zh-TW"]).map((r) => r.language),
    ["zh-Hant", "en", "fa"],
  )
  assert.deepEqual(
    routes("", [], ["fil", "fr-CA"]).map((r) => r.language),
    ["fr", "de"],
  )
  assert.equal(new Set(routes("", MODELS).map((r) => r.code)).size, 73)
})
