/**
 * The six message bundles of the Settings section (Node). Run: node --test tests/
 *
 * Catches: a language missing a key or a value, a translated sentence
 * whose {placeholders} drifted from the English bundle, and a message key
 * the Settings section uses that no bundle carries.
 */

import assert from "node:assert/strict"
import test from "node:test"
import { readFile, readdir } from "node:fs/promises"

const LOCALES = ["de", "en", "ja", "ko", "zh-CN", "zh-TW"]
const DIR = new URL("../ui/words/", import.meta.url)

async function load(tag) {
  return JSON.parse(await readFile(new URL(`${tag}.json`, DIR), "utf8"))
}

const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((one) => one[1]).sort()

test("all six message bundles have the same keys and placeholders", async () => {
  const files = (await readdir(DIR)).filter((name) => name.endsWith(".json")).sort()
  assert.deepEqual(
    files,
    LOCALES.map((tag) => `${tag}.json`),
  )
  const english = await load("en")
  const keys = Object.keys(english).sort()
  for (const tag of LOCALES) {
    const bundle = await load(tag)
    assert.deepEqual(Object.keys(bundle).sort(), keys, `${tag}: same keys as en`)
    for (const key of keys) {
      assert.equal(typeof bundle[key], "string")
      assert.ok(bundle[key].trim().length > 0, `${tag}.${key} is not empty`)
      assert.deepEqual(
        placeholders(bundle[key]),
        placeholders(english[key]),
        `${tag}.${key}: placeholders`,
      )
    }
  }
})

test("every message key the Settings section uses is in every bundle", async () => {
  const source = await readFile(new URL("../ui/settings.js", import.meta.url), "utf8")
  const used = new Set(["yours", "all", "download", "retry"])
  for (const match of source.matchAll(/(?<![A-Za-z0-9_])t\(\s*["']([\w-]+)["']/g)) used.add(match[1])
  for (const tag of LOCALES) {
    const bundle = await load(tag)
    for (const key of used) assert.equal(typeof bundle[key], "string", `${tag}.${key} is used by settings.js`)
  }
})
