/** kt-tinyasr: browser-side Chinese dictation for KT's microphone button. */

import { defineExtension } from "@kohakuterrarium/ui-sdk"

import { createTinyAsr } from "./engine/client.js"

/** The contribution id in kohaku.yaml. */
const ID = "tinyasr-zh"

export default defineExtension((kt) => {
  const engine = createTinyAsr({ assetUrl: (path) => kt.assetUrl(path) })
  kt.onDispose(() => engine.dispose())
  kt.registerVoiceRecognizer(ID, async ({ samples, language, signal }) => {
    try {
      return await engine.transcribe({ samples, language, signal })
    } catch (error) {
      if (error?.name === "AbortError") throw error
      const failed = new Error(error?.message || "tinyasr failed")
      failed.code = "client_failed"
      throw failed
    }
  })
})
