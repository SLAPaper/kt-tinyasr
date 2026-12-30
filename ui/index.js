/** kt-tinyasr-browser: browser-side multilingual dictation for KT's microphone button. */

import { defineExtension } from "@kohakuterrarium/ui-sdk"

import { createTinyAsr } from "./engine/client.js"
import { createPackManager } from "./pack.js"
import { settingsSection } from "./settings.js"

/** The contribution id in kohaku.yaml. */
const ID = "tinyasr"

export default defineExtension((kt) => {
  const engine = createTinyAsr({ assetUrl: (path) => kt.assetUrl(path) })
  const pack = createPackManager()
  kt.onDispose(() => {
    engine.dispose()
    pack.dispose()
  })
  kt.registerVoiceRecognizer(ID, async ({ samples, language, signal, words }) => {
    try {
      return await engine.transcribe({ samples, language, signal, words })
    } catch (error) {
      if (error?.name === "AbortError") throw error
      const failed = new Error(error?.message || "tinyasr failed")
      failed.code = "client_failed"
      throw failed
    }
  })
  kt.registerSettingsSection("models", settingsSection(kt, pack))
})
