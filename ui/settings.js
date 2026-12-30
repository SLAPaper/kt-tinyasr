/**
 * The TinyASR section in Settings: every language pack of the browser's
 * dictation engine, with its download, cancel, retry and delete, and the
 * way to Settings → Voice, where the model is chosen for dictation.
 */

import { computed, onUnmounted, ref } from "vue"
import { ActionButton, SettingsGroup, SettingsRow, openTab, useLocale } from "@kohakuterrarium/ui-sdk"

import { MODELS } from "./engine/models.js"

/** Where the models and their licence come from; shown in the licence line. */
const PAGE = "https://huggingface.co/TelegramMessenger/TinyASR"

const megabytes = (bytes) => `${Math.round(bytes / 1e6)} MB`
const base = (tag) => String(tag || "").toLowerCase().replaceAll("_", "-").split("-")[0]
const bases = (one) => [...new Set(one.languages.map(base))]

export function settingsSection(kt, pack) {
  return {
    components: { ActionButton, SettingsGroup, SettingsRow },
    setup() {
      const state = ref(pack.snapshot())
      const wrong = ref("")
      const locale = useLocale()
      onUnmounted(pack.subscribe((next) => (state.value = next)))
      pack.refresh().catch(() => {})

      const tag = computed(() => locale.value || "en")
      const names = computed(() => new Intl.DisplayNames([tag.value], { type: "language", fallback: "code" }))
      const nameOf = (code) => names.value.of(code === "no" ? "nb" : code)
      const title = (one) => bases(one).map(nameOf).join(/^(zh|ja)/.test(tag.value) ? "、" : ", ")

      const rowOf = (one) =>
        state.value.models[one.id] || { status: "checking", done: 0, size: one.bytes, fault: "" }
      const loaded = computed(() => MODELS.some((one) => rowOf(one).status !== "checking"))
      const there = computed(() => MODELS.some((one) => rowOf(one).status === "ready"))

      /** The languages of the page or of the browser, the first one with English, and what is there. */
      const wanted = computed(() => [
        ...new Set([tag.value, ...(globalThis.navigator?.languages || []), "en"].map(base)),
      ])
      const firsts = computed(() => {
        const ids = new Set()
        for (const code of wanted.value) {
          const one = MODELS.find((model) => bases(model).includes(code))
          if (one) ids.add(one.id)
        }
        return ids
      })
      const rank = (one) => {
        const at = wanted.value.findIndex((code) => bases(one).includes(code))
        return at < 0 ? wanted.value.length : at
      }
      const yours = computed(() => {
        const mine = MODELS.filter((one) => {
          const status = rowOf(one).status
          return (
            firsts.value.has(one.id) ||
            status === "downloading" ||
            status === "failed" ||
            status === "ready"
          )
        })
        return mine.sort((a, b) => rank(a) - rank(b))
      })
      const others = computed(() => {
        const mine = new Set(yours.value.map((one) => one.id))
        return MODELS.filter((one) => !mine.has(one.id)).sort((a, b) =>
          title(a).localeCompare(title(b), tag.value),
        )
      })
      const groups = computed(() => [["yours", yours.value], ["all", others.value]].filter(([, rows]) => rows.length))

      const hintOf = (one) => {
        const row = rowOf(one)
        if (row.status === "checking") return ""
        if (row.status === "downloading") {
          return kt.t("arriving", { done: megabytes(row.done), size: megabytes(row.size) })
        }
        if (row.status === "ready") return kt.t("ready")
        return megabytes(row.size)
      }
      const faultOf = (one) => {
        const row = rowOf(one)
        return row.status === "failed" ? kt.t("failed", { error: row.fault }) : ""
      }
      const about = computed(() => kt.t("licence", { licence: "GPL-3.0-or-later", page: PAGE }))

      function fail(error) {
        wrong.value = kt.t("wrong", { error: error?.message || String(error) })
      }
      function run(action) {
        wrong.value = ""
        Promise.resolve()
          .then(action)
          .catch(fail)
      }
      const download = (id) => run(() => pack.download(id))
      const remove = (id) => run(() => pack.remove(id))
      const cancel = (id) => pack.cancel(id)
      const openVoice = () => openTab({ kind: "settings", id: "settings", section: "voice" })

      return {
        t: kt.t,
        state,
        wrong,
        loaded,
        none: computed(() => loaded.value && !there.value),
        title,
        rowOf,
        hintOf,
        faultOf,
        groups,
        about,
        download,
        remove,
        cancel,
        openVoice,
      }
    },
    template: `
      <div style="display: flex; flex-direction: column; gap: 24px" data-test="tinyasr">
        <SettingsGroup>
          <SettingsRow title="TinyASR Browser" :hint="t('lead')" :status="none ? t('none') : ''" />
          <SettingsRow v-if="wrong" title="" :status="wrong" tone="error" role="alert" data-test="tinyasr-wrong" />
          <SettingsRow v-if="!state.canCache" title="" :status="t('noCache')" tone="warn" data-test="tinyasr-nocache" />
        </SettingsGroup>
        <SettingsGroup v-for="[key, rows] in groups" :key="key" :title="t(key)" :description="key === 'yours' ? about : ''">
          <SettingsRow v-for="one in rows" :key="one.id" :title="title(one)" :hint="hintOf(one)" :status="faultOf(one)" tone="error" inline :data-test="'tinyasr-' + one.id">
            <ActionButton v-if="rowOf(one).status === 'downloading'" variant="ghost" size="sm" data-test="tinyasr-stop" @click="cancel(one.id)">{{ t("stop") }}</ActionButton>
            <ActionButton v-else-if="rowOf(one).status === 'ready'" variant="ghost" size="sm" data-test="tinyasr-remove" @click="remove(one.id)">{{ t("remove") }}</ActionButton>
            <ActionButton v-else-if="rowOf(one).status === 'absent' || rowOf(one).status === 'failed'" size="sm" :disabled="!state.canCache" data-test="tinyasr-download" @click="download(one.id)">{{ t(rowOf(one).status === "failed" ? "retry" : "download") }}</ActionButton>
          </SettingsRow>
        </SettingsGroup>
        <SettingsGroup>
          <SettingsRow :title="t('toVoice')" :hint="t('toVoiceHint')" inline>
            <ActionButton size="sm" data-test="tinyasr-open-voice" @click="openVoice">{{ t("openVoice") }}</ActionButton>
          </SettingsRow>
        </SettingsGroup>
      </div>
    `,
  }
}
