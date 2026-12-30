/**
 * The language packs as Settings shows them: what this browser has cached,
 * downloads in flight with their progress, and the last failure of each.
 * Framework-free so it runs under `node --test`; one instance belongs to the
 * extension and is disposed with it.
 */

import { MODELS, PARTS, clearModel, downloadModel, modelById, packState } from "./engine/models.js"

const PROGRESS_MS = 100

function initial() {
  const shared = PARTS.reduce((sum, spec) => sum + spec.bytes, 0)
  const models = {}
  for (const model of MODELS) {
    models[model.id] = { status: "checking", done: 0, size: model.bytes + shared, fault: "" }
  }
  return { canCache: true, models }
}

export function createPackManager() {
  let current = initial()
  const operations = new Map()
  let disposed = false
  const listeners = new Set()

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener(current)
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  function publish(id, patch) {
    if (disposed) return
    current = {
      ...current,
      models: { ...current.models, [id]: { ...current.models[id], ...patch } },
    }
    notify()
  }

  /** Read the cache again; a download in flight keeps its row, a failure waits for its retry. */
  async function refresh() {
    if (disposed) return current
    const state = await packState()
    if (disposed) return current
    const models = { ...current.models }
    for (const model of MODELS) {
      if (operations.has(model.id)) continue
      const row = models[model.id]
      const base = state.models[model.id]
      if (base.ready) {
        models[model.id] = { status: "ready", done: model.bytes, size: model.bytes, fault: "" }
      } else if (row.status === "failed" && row.fault) {
        models[model.id] = { ...row, status: "failed", done: 0, size: base.size }
      } else {
        models[model.id] = { status: "absent", done: 0, size: base.size, fault: "" }
      }
    }
    current = { ...current, canCache: state.canCache, models }
    notify()
    return current
  }

  function download(id) {
    if (disposed) return Promise.resolve(current)
    const model = modelById(id)
    if (!model) return Promise.resolve(current)
    const running = operations.get(id)
    if (running) return running.promise || Promise.resolve(current)
    const row = current.models[id]
    if (row.status === "ready" || !current.canCache) return Promise.resolve(current)
    const controller = new AbortController()
    const mine = { controller, promise: null }
    operations.set(id, mine)
    let lastAt = 0
    mine.promise = (async () => {
      let failure = null
      try {
        await downloadModel(model, {
          signal: controller.signal,
          onProgress: (done, size) => {
            if (disposed || operations.get(id) !== mine) return
            if (done === 0) {
              if (size > 0 && size !== current.models[id].size) publish(id, { done: 0, size })
              return
            }
            const now = Date.now()
            if (done < size && now - lastAt < PROGRESS_MS) {
              if (size !== current.models[id].size) publish(id, { size })
              return
            }
            lastAt = now
            publish(id, { done, size })
          },
        })
      } catch (error) {
        if (error?.name !== "AbortError") failure = error
      }
      if (disposed || operations.get(id) !== mine) return current
      operations.delete(id)
      if (failure) publish(id, { status: "failed", fault: String(failure?.message || failure) })
      return refresh()
    })()
    publish(id, { status: "downloading", done: 0, fault: "" })
    return mine.promise
  }

  /** Break off a model's download in flight; what was already cached stays. */
  function cancel(id) {
    operations.get(id)?.controller?.abort()
  }

  /** Delete what this browser has cached of a model; the shared parts go with the last one. */
  async function remove(id) {
    if (disposed) return current
    const model = modelById(id)
    if (!model) return current
    const running = operations.get(id)
    if (running) {
      running.controller?.abort()
      if (running.promise) await running.promise.catch(() => {})
      if (disposed) return current
    }
    if (operations.has(id)) return current
    const mine = { controller: null, promise: null }
    operations.set(id, mine)
    try {
      const busyElsewhere = [...operations.values()].some((one) => one !== mine && one.controller)
      await clearModel(model, { keepShared: busyElsewhere })
    } finally {
      if (operations.get(id) === mine) operations.delete(id)
    }
    if (disposed) return current
    return refresh()
  }

  /** Stop all work and forget every listener when the extension unloads. */
  function dispose() {
    if (disposed) return
    disposed = true
    for (const one of operations.values()) one.controller?.abort()
    operations.clear()
    listeners.clear()
  }

  function subscribe(listener) {
    if (disposed) return () => {}
    listeners.add(listener)
    listener(current)
    return () => listeners.delete(listener)
  }

  return {
    snapshot: () => current,
    subscribe,
    refresh,
    download,
    cancel,
    remove,
    dispose,
  }
}
