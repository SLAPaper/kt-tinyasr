/**
 * The 38 model packs and the Settings state over them (Node, fake Cache
 * Storage and fetch). Run: node --test tests/
 *
 * Catches: a cancelled or broken download that is kept or reported as ready,
 * a retry that never fetches again, a delete that takes another model's
 * cache entries with it, the shared VAD/LID fetched twice or kept after the
 * last model, duplicate downloads of one file, and a disposed extension that
 * keeps downloading or publishing.
 */

import assert from "node:assert/strict"
import test from "node:test"

import {
  CACHE,
  FILES,
  MODELS,
  PARTS,
  installedModels,
  packState,
  verified,
} from "../ui/engine/models.js"
import { createPackManager } from "../ui/pack.js"

const FIRST = MODELS[0]
const SECOND = MODELS[1]
const ZH = MODELS.find((one) => one.id === "zh")
const ALL = [...MODELS, ...PARTS]

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const specOf = (url) => ALL.find((one) => one.url === url)
const bodyOf = (spec) => encoder.encode(spec.url)
const reply = (href) => new Response(encoder.encode(href), { status: 200 })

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

/** The SHA-256 of the body the fake fetch returns: the URL names the file it stands for. */
async function fakeDigest(algorithm, data) {
  const spec = specOf(decoder.decode(data))
  if (!spec) throw new Error(`unexpected digest input: ${decoder.decode(data).slice(0, 60)}`)
  const bytes = new Uint8Array(32)
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(spec.sha256.slice(i * 2, i * 2 + 2), 16)
  return bytes.buffer
}

/** A Cache Storage that keeps whole responses in memory, like the browser's. */
function fakeCaches({ onPut } = {}) {
  const stores = new Map()
  const storeOf = (name) => {
    if (!stores.has(name)) stores.set(name, new Map())
    return stores.get(name)
  }
  return {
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
    put(name, url, bytes) {
      storeOf(name).set(String(url), Uint8Array.from(bytes))
    },
    store(name) {
      return stores.get(name) || new Map()
    },
  }
}

/** A response body that stays open until `release()` or the fetch is aborted. */
function held(signal, chunks, onReady) {
  return new Response(
    new ReadableStream({
      start(ctrl) {
        for (const chunk of chunks) ctrl.enqueue(chunk)
        signal?.addEventListener(
          "abort",
          () => {
            try {
              ctrl.error(new DOMException("Aborted", "AbortError"))
            } catch {
              /* already closed */
            }
          },
          { once: true },
        )
        onReady?.(() => {
          try {
            ctrl.close()
          } catch {
            /* already closed */
          }
        })
      },
    }),
    { status: 200 },
  )
}

function install({ onFetch, onDigest, onPut, cache = true } = {}) {
  const saved = {
    fetch: globalThis.fetch,
    caches: Object.getOwnPropertyDescriptor(globalThis, "caches"),
    crypto: Object.getOwnPropertyDescriptor(globalThis, "crypto"),
  }
  const fetches = []
  const store = fakeCaches({ onPut })
  if (cache) Object.defineProperty(globalThis, "caches", { value: store, configurable: true })
  else delete globalThis.caches
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url)
    fetches.push({ url: href, signal: options.signal })
    if (!onFetch) throw new Error(`unexpected fetch ${href}`)
    return onFetch(href, options)
  }
  Object.defineProperty(globalThis, "crypto", {
    value: {
      subtle: {
        async digest(algorithm, data) {
          const spec = specOf(decoder.decode(data))
          if (spec && onDigest) await onDigest(spec)
          return fakeDigest(algorithm, data)
        },
      },
    },
    configurable: true,
  })
  return {
    fetches,
    store,
    restore() {
      globalThis.fetch = saved.fetch
      if (saved.caches) Object.defineProperty(globalThis, "caches", saved.caches)
      else delete globalThis.caches
      if (saved.crypto) Object.defineProperty(globalThis, "crypto", saved.crypto)
    },
  }
}

const countOf = (fetches, url) => fetches.filter((one) => one.url === url).length

test("pack state and installed models come from the cache keys, shared parts counted once", async () => {
  const fakes = install()
  try {
    const shared = FILES.vad.bytes + FILES.lid.bytes
    const empty = await packState()
    assert.equal(empty.canCache, true)
    assert.deepEqual(empty.models[FIRST.id], { ready: false, size: FIRST.bytes + shared })
    assert.deepEqual(await installedModels(), [])

    fakes.store.put(CACHE, FILES.vad.url, bodyOf(FILES.vad))
    fakes.store.put(CACHE, FILES.lid.url, bodyOf(FILES.lid))
    const parts = await packState()
    assert.deepEqual(parts.models[FIRST.id], { ready: false, size: FIRST.bytes })

    fakes.store.put(CACHE, FIRST.url, bodyOf(FIRST))
    const one = await packState()
    assert.deepEqual(one.models[FIRST.id], { ready: true, size: FIRST.bytes })
    assert.deepEqual(one.models[SECOND.id], { ready: false, size: SECOND.bytes })
    assert.deepEqual(await installedModels(), [FIRST])
  } finally {
    fakes.restore()
  }
})

test("without Cache Storage the state says models cannot be kept and nothing downloads", async () => {
  const fakes = install({ cache: false })
  try {
    const state = await packState()
    assert.equal(state.canCache, false)
    assert.deepEqual(state.models[FIRST.id], {
      ready: false,
      size: FIRST.bytes + FILES.vad.bytes + FILES.lid.bytes,
    })
    assert.deepEqual(await installedModels(), [])
    const pack = createPackManager()
    await pack.refresh()
    assert.equal(pack.snapshot().canCache, false)
    const final = await pack.download(FIRST.id)
    assert.equal(final.models[FIRST.id].status, "absent")
    assert.equal(fakes.fetches.length, 0)
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("a download brings the shared parts and the model, shows progress and ends ready", async () => {
  const fakes = install({ onFetch: (href) => Promise.resolve(reply(href)) })
  try {
    const pack = createPackManager()
    const states = []
    const stop = pack.subscribe((one) => states.push(one))
    await pack.refresh()
    assert.equal(pack.snapshot().models[ZH.id].status, "absent")
    const final = await pack.download(ZH.id)
    assert.deepEqual(final.models[ZH.id], {
      status: "ready",
      done: ZH.bytes,
      size: ZH.bytes,
      fault: "",
    })
    assert.deepEqual(
      fakes.fetches.map((one) => one.url),
      [FILES.vad.url, FILES.lid.url, ZH.url],
    )
    assert.ok(states.some((one) => one.models[ZH.id].status === "downloading"))
    assert.ok(
      states.some((one) => one.models[ZH.id].status === "downloading" && one.models[ZH.id].done > 0),
      "progress was shown",
    )
    assert.equal(states.at(-1).models[ZH.id].status, "ready")
    assert.equal((await packState()).models[ZH.id].ready, true)
    assert.deepEqual(await installedModels(), [ZH])
    const before = fakes.fetches.length
    const bytes = await verified(ZH)
    assert.equal(bytes.byteLength, bodyOf(ZH).byteLength)
    assert.equal(fakes.fetches.length, before, "the cached model needs no fetch")
    stop()
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("a second model shares the parts and fetches only its own file", async () => {
  const fakes = install({ onFetch: (href) => Promise.resolve(reply(href)) })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const one = await pack.download(FIRST.id)
    assert.equal(one.models[FIRST.id].status, "ready")
    const after = await pack.download(SECOND.id)
    assert.deepEqual(after.models[SECOND.id], {
      status: "ready",
      done: SECOND.bytes,
      size: SECOND.bytes,
      fault: "",
    })
    assert.deepEqual(
      fakes.fetches.map((one) => one.url),
      [FILES.vad.url, FILES.lid.url, FIRST.url, SECOND.url],
    )
    assert.deepEqual(
      (await installedModels()).map((one) => one.id),
      [FIRST.id, SECOND.id],
    )
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("concurrent downloads of two models fetch the shared parts once", async () => {
  const fakes = install({ onFetch: (href) => Promise.resolve(reply(href)) })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const [a, b] = await Promise.all([pack.download(FIRST.id), pack.download(SECOND.id)])
    assert.equal(a.models[FIRST.id].status, "ready")
    assert.equal(b.models[SECOND.id].status, "ready")
    assert.equal(countOf(fakes.fetches, FILES.vad.url), 1)
    assert.equal(countOf(fakes.fetches, FILES.lid.url), 1)
    assert.equal(countOf(fakes.fetches, FIRST.url), 1)
    assert.equal(countOf(fakes.fetches, SECOND.url), 1)
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("cancel stops the download, keeps nothing half-read, and a retry goes on", async () => {
  let hang = true
  const fakes = install({
    onFetch: (href, options) => {
      if (hang && href === FILES.vad.url) {
        return Promise.resolve(held(options.signal, [encoder.encode(href).slice(0, 2)]))
      }
      return Promise.resolve(reply(href))
    },
  })
  try {
    const pack = createPackManager()
    const states = []
    pack.subscribe((one) => states.push(one))
    await pack.refresh()
    const first = pack.download(FIRST.id)
    assert.ok(
      await waitFor(() => fakes.fetches.some((one) => one.url === FILES.vad.url)),
      "download started",
    )
    const one = fakes.fetches.find((f) => f.url === FILES.vad.url)
    pack.cancel(FIRST.id)
    const after = await first
    assert.equal(after.models[FIRST.id].status, "absent")
    assert.equal(after.models[FIRST.id].fault, "")
    assert.equal(one.signal.aborted, true, "the cancel reached the download")
    assert.equal((await packState()).models[FIRST.id].ready, false)
    assert.deepEqual(await installedModels(), [])
    assert.equal(fakes.store.store(CACHE).size, 0, "nothing half-read was kept")
    assert.ok(!states.some((s) => s.models[FIRST.id].status === "failed"), "a cancel is not a failure")

    hang = false
    const final = await pack.download(FIRST.id)
    assert.equal(final.models[FIRST.id].status, "ready")
    assert.equal(final.models[FIRST.id].done, FIRST.bytes)
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("cancelling one model lets another finish", async () => {
  const fakes = install({
    onFetch: (href, options) => {
      if (href === FIRST.url) return Promise.resolve(held(options.signal, [encoder.encode(href).slice(0, 2)]))
      return Promise.resolve(reply(href))
    },
  })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const firstRun = pack.download(FIRST.id)
    assert.ok(
      await waitFor(() => fakes.fetches.some((one) => one.url === FIRST.url)),
      "the first model download started",
    )
    const secondRun = pack.download(SECOND.id)
    const second = await secondRun
    assert.equal(second.models[SECOND.id].status, "ready")
    pack.cancel(FIRST.id)
    const first = await firstRun
    assert.equal(first.models[FIRST.id].status, "absent")
    assert.equal(first.models[FIRST.id].fault, "")
    assert.equal(first.models[SECOND.id].status, "ready")
    assert.equal(countOf(fakes.fetches, FILES.vad.url), 1)
    assert.equal(countOf(fakes.fetches, FILES.lid.url), 1)
    assert.deepEqual(
      (await installedModels()).map((one) => one.id),
      [SECOND.id],
    )
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("a broken download is shown as failed and retry fetches again", async () => {
  let broken = true
  const fakes = install({
    onFetch: (href) =>
      Promise.resolve(broken && href === FIRST.url ? new Response("no", { status: 500 }) : reply(href)),
  })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const failed = await pack.download(FIRST.id)
    assert.equal(failed.models[FIRST.id].status, "failed")
    assert.match(failed.models[FIRST.id].fault, /500/)
    assert.equal(failed.models[FIRST.id].size, FIRST.bytes, "the shared parts that arrived are not needed again")
    assert.equal((await packState()).models[FIRST.id].ready, false)
    await pack.refresh()
    assert.equal(pack.snapshot().models[FIRST.id].status, "failed", "a failure waits for its retry")
    broken = false
    const before = fakes.fetches.length
    const final = await pack.download(FIRST.id)
    assert.equal(final.models[FIRST.id].status, "ready")
    assert.equal(final.models[FIRST.id].fault, "")
    assert.equal(fakes.fetches.length, before + 1, "the retry fetches only the model that failed")
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("a wrong checksum fails and caches nothing", async () => {
  const fakes = install({
    onFetch: (href) => Promise.resolve(reply(href === FILES.vad.url ? FILES.lid.url : href)),
  })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const failed = await pack.download(FIRST.id)
    assert.equal(failed.models[FIRST.id].status, "failed")
    assert.match(failed.models[FIRST.id].fault, /checksum/)
    assert.equal(fakes.fetches.length, 1, "the download stopped at the first wrong file")
    assert.equal(fakes.store.store(CACHE).size, 0)
    assert.deepEqual(await installedModels(), [])
  } finally {
    fakes.restore()
  }
})

test("delete removes only one model, and the shared parts go with the last one", async () => {
  const fakes = install({ onFetch: (href) => Promise.resolve(reply(href)) })
  try {
    fakes.store.put(CACHE, "https://example.test/other", encoder.encode("other"))
    const pack = createPackManager()
    await pack.refresh()
    await pack.download(FIRST.id)
    await pack.download(SECOND.id)
    const one = await pack.remove(FIRST.id)
    assert.equal(one.models[FIRST.id].status, "absent")
    assert.equal(one.models[SECOND.id].status, "ready")
    let store = fakes.store.store(CACHE)
    assert.equal(store.has(FIRST.url), false)
    assert.equal(store.has(SECOND.url), true)
    assert.equal(store.has(FILES.vad.url), true, "the shared parts stay while a model remains")
    assert.equal(store.has(FILES.lid.url), true)
    assert.deepEqual(
      (await installedModels()).map((one) => one.id),
      [SECOND.id],
    )

    const last = await pack.remove(SECOND.id)
    assert.equal(last.models[SECOND.id].status, "absent")
    store = fakes.store.store(CACHE)
    assert.equal(store.has(SECOND.url), false)
    assert.equal(store.has(FILES.vad.url), false, "the shared parts go with the last model")
    assert.equal(store.has(FILES.lid.url), false)
    assert.equal(store.has("https://example.test/other"), true, "other cache entries stay")
    assert.deepEqual(await installedModels(), [])
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("deleting two models at once still clears the shared parts", async () => {
  const fakes = install({ onFetch: (href) => Promise.resolve(reply(href)) })
  try {
    const pack = createPackManager()
    await pack.refresh()
    await pack.download(FIRST.id)
    await pack.download(SECOND.id)
    const [one, two] = await Promise.all([pack.remove(FIRST.id), pack.remove(SECOND.id)])
    assert.notEqual(one.models[FIRST.id].status, "ready")
    assert.notEqual(two.models[SECOND.id].status, "ready")
    const store = fakes.store.store(CACHE)
    for (const spec of [...PARTS, FIRST, SECOND]) assert.equal(store.has(spec.url), false)
    assert.deepEqual(await installedModels(), [])
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("delete stops a model's download in flight and clears the shared parts with the last model", async () => {
  const fakes = install({
    onFetch: (href, options) => {
      if (href === FIRST.url) return Promise.resolve(held(options.signal, [encoder.encode(href).slice(0, 2)]))
      return Promise.resolve(reply(href))
    },
  })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const run = pack.download(FIRST.id)
    assert.ok(
      await waitFor(() => fakes.fetches.some((one) => one.url === FIRST.url)),
      "the model download started",
    )
    const one = fakes.fetches.find((f) => f.url === FIRST.url)
    const final = await pack.remove(FIRST.id)
    assert.equal(one.signal.aborted, true, "the delete stopped the download")
    await run
    assert.equal(final.models[FIRST.id].status, "absent")
    assert.equal(fakes.store.store(CACHE).size, 0, "the shared parts went with the last model")
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("engine and Settings share one download; cancelling Settings lets the engine finish", async () => {
  let modelFetches = 0
  let release = null
  const fakes = install({
    onFetch: (href, options) => {
      if (href !== FIRST.url) return Promise.resolve(reply(href))
      modelFetches += 1
      return Promise.resolve(
        held(options.signal, [encoder.encode(href)], (done) => {
          release = done
        }),
      )
    },
  })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const settings = pack.download(FIRST.id)
    assert.ok(await waitFor(() => modelFetches === 1), "the model download started")
    const engineStop = new AbortController()
    const engine = verified(FIRST, engineStop.signal)
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(modelFetches, 1, "the engine joined the transfer instead of fetching again")

    pack.cancel(FIRST.id)
    const after = await settings
    assert.equal(after.models[FIRST.id].status, "absent")
    assert.equal(after.models[FIRST.id].size, FIRST.bytes, "only the model is missing")
    assert.equal((await packState()).models[FIRST.id].ready, false, "the engine's file is not cached yet")
    const store = fakes.store.store(CACHE)
    assert.equal(store.has(FILES.vad.url), true, "the parts that finished stay cached")
    assert.equal(store.has(FILES.lid.url), true)
    assert.equal(store.has(FIRST.url), false)

    release()
    const bytes = await engine
    assert.equal(bytes.byteLength, bodyOf(FIRST).byteLength)
    assert.equal((await packState()).models[FIRST.id].ready, true)
    await pack.refresh()
    assert.equal(pack.snapshot().models[FIRST.id].status, "ready")
    assert.equal(modelFetches, 1)
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("a shared download cancelled during checksum is not cached, while one with a remaining caller is", async () => {
  const gates = []
  const fakes = install({
    onFetch: (href) => Promise.resolve(reply(href)),
    onDigest: (spec) =>
      spec === FIRST || spec === SECOND
        ? new Promise((resolve) => gates.push(resolve))
        : undefined,
  })
  try {
    const firstA = new AbortController()
    const firstB = new AbortController()
    const one = verified(FIRST, firstA.signal)
    const two = verified(FIRST, firstB.signal)
    one.catch(() => {})
    assert.ok(await waitFor(() => gates.length === 1), "one shared download reached its checksum")
    firstA.abort()
    gates.shift()()
    await assert.rejects(one, (error) => error?.name === "AbortError")
    assert.equal((await two).byteLength, bodyOf(FIRST).byteLength, "the remaining caller still gets the bytes")
    assert.equal(fakes.store.store(CACHE).has(FIRST.url), true, "still wanted by one caller, so cached")

    const lastA = new AbortController()
    const lastB = new AbortController()
    const three = verified(SECOND, lastA.signal)
    const four = verified(SECOND, lastB.signal)
    three.catch(() => {})
    four.catch(() => {})
    assert.ok(await waitFor(() => gates.length === 1), "the second shared download reached its checksum")
    lastA.abort()
    lastB.abort()
    gates.shift()()
    await assert.rejects(three, (error) => error?.name === "AbortError")
    await assert.rejects(four, (error) => error?.name === "AbortError")
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(fakes.store.store(CACHE).has(SECOND.url), false, "nobody wanted it any more, so it is not cached")
  } finally {
    fakes.restore()
  }
})

test("a Settings download whose cache write fails shows the error and retries, while verified still serves bytes", async () => {
  let refuseCache = true
  const fakes = install({
    onFetch: (href) => Promise.resolve(reply(href)),
    onPut: () => {
      if (refuseCache) throw new Error("quota exceeded")
    },
  })
  try {
    const pack = createPackManager()
    await pack.refresh()
    const failed = await pack.download(FIRST.id)
    assert.equal(failed.models[FIRST.id].status, "failed")
    assert.match(failed.models[FIRST.id].fault, /cache/i)
    assert.match(failed.models[FIRST.id].fault, /quota exceeded/)
    await pack.refresh()
    assert.equal(pack.snapshot().models[FIRST.id].status, "failed", "the failure stays on the row")
    assert.equal((await packState()).models[FIRST.id].ready, false)

    const bytes = await verified(FIRST)
    assert.equal(bytes.byteLength, bodyOf(FIRST).byteLength, "an uncached download still serves the engine")
    assert.equal(fakes.store.store(CACHE).has(FIRST.url), false)

    refuseCache = false
    const retried = await pack.download(FIRST.id)
    assert.equal(retried.models[FIRST.id].status, "ready")
    assert.equal(retried.models[FIRST.id].fault, "")
    pack.dispose()
  } finally {
    fakes.restore()
  }
})

test("dispose stops downloads and publishes nothing afterwards", async () => {
  const fakes = install({
    onFetch: (href, options) => Promise.resolve(held(options.signal, [encoder.encode(href).slice(0, 1)])),
  })
  try {
    const pack = createPackManager()
    const seen = []
    pack.subscribe((one) => seen.push(one.models[FIRST.id].status))
    await pack.refresh()
    const run = pack.download(FIRST.id)
    assert.ok(
      await waitFor(() => fakes.fetches.length > 0 && pack.snapshot().models[FIRST.id].done > 0),
      "download started and reported progress",
    )
    const one = fakes.fetches[0]
    const before = seen.length
    pack.dispose()
    assert.equal(one.signal.aborted, true, "the cancel reached the download")
    await run
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(seen.length, before, "nothing is published after dispose")
    await pack.download(SECOND.id)
    assert.equal(fakes.fetches.length, 1, "a disposed pack starts no new download")
  } finally {
    fakes.restore()
  }
})
