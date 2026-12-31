# kt-tinyasr-browser

Dictate in KT's message box on the device where you speak. TinyASR runs in a browser worker with single-threaded WebAssembly. Neither audio nor language detection goes to the KT host. The extension downloads model files from GitHub. Dictation puts the transcript in the message box for you to review; hands-free conversations send what you said when you pause.

> [!IMPORTANT]
> **Requires KohakuTerrarium 3.0.3 or later with UI SDK 1.3 for whole-recording dictation.** Browser recognition was added in [Core PR #877](https://github.com/Kohaku-Lab/KohakuTerrarium/pull/877). See [issue #876](https://github.com/Kohaku-Lab/KohakuTerrarium/issues/876) for the design discussion. Live preview additionally needs a KT build that provides UI SDK 1.4 (`live` in `kt.registerVoiceRecognizer`); do not assume any published KT release already includes it. On UI SDK 1.3 the extension still loads (`ui.sdk: ">=1.3,<2"`): the third registration argument is ignored and each finished recording is transcribed as a whole, with no live preview.

This is a separate package from [Kohaku-Lab/kt-tinyasr](https://github.com/Kohaku-Lab/kt-tinyasr), which runs on the computer hosting KT. You can install both.

## Install and use

From this checkout:

```sh
kt install "$PWD" --no-deps
```

1. Reload KT on HTTPS or localhost. Open **Settings → TinyASR Browser**. Download the packs for the languages you speak (typically 35 MB per pack, plus about 6 MB shared). No need to download every pack.
2. In **Settings → Voice → Model for voice input**, choose **TinyASR Browser** under **In this browser**. If you tried the Chinese-only prototype, select the new entry again. The Chinese model cache is reused.
3. Under **You speak**, choose a language or let KT ask the extension to detect it each time. Tap the microphone in a message box, speak and tap again. Review the text and send it. Live preview and hands-free conversation are described below.

## Live preview

On a KT build with UI SDK 1.4, ordinary message-box dictation with TinyASR selected uses `live` in addition to `recognize`. KT starts `live` once the recording reaches 0.4 s. Interim text appears above the message box after a short initial delay (longer when several candidate languages require a language-detection pass over initial speech first) and updates in batches. Preview text is temporary full text: KT shows it only while recording or writing and never inserts it into the draft or sends it by itself.

TinyASR uses a streaming WebAssembly session only for preview, running in the same worker with beam 4 and context words. Longer previews may be split into rolling windows or pause briefly while audio is still arriving; window boundaries and update timing are approximate and no exact thresholds are promised. Preview failures (language candidates, language detection, model loading or session pushes, other than cancellation) are isolated: TinyASR closes the preview session and stops previewing for that recording, without failing the final transcription.

Whatever the preview did, `live` consumes the audio stream to EOF and produces the final transcript with a **full whole-recording `transcribe`** — the same path as `recognize` (language detection on the complete audio when needed, beam 4 and context words). When you stop, KT replaces the preview with this complete final text at the cursor; it covers the entire recording and corrects any preview window-boundary errors.

Cancelling aborts `signal`: TinyASR stops consuming immediately, closes and frees the session and rejects with `AbortError`, so the next recording starts cleanly in the same worker. Audio already delivered and processed before the cancel cannot be taken back. Retrying a failed or discarded recording with TinyASR calls `recognize` (whole-recording `transcribe`), never `live`, and KT never uploads a failed browser recording automatically.

## Hands-free conversation

Hands-free conversation works with this browser model too. In **Settings → Voice**, turn on **Button for talking** under **Talking (experimental)** (and adjust **Sent after a pause** to taste), then tap the talk button beside the microphone. What you say is written into the message box and sent automatically when you pause; the answer is read aloud when reading is enabled. While a session stays on this browser model, nothing is uploaded for transcription.

- **Switching between KT and browser models applies only to the next session.** Changing **Model for voice input** does not switch a conversation that is already open or a recording that was already made: they keep the recognizer bound when they started. End the current conversation and start a new one to use the new choice.
- **Rerouting after a failure happens after you end, in the dictation row.** Do not switch models mid-session to reroute failed speech. End the conversation first; unsent audio that was kept is handed to the voice line above the message box. There you can retry with the recording's original recognizer or explicitly pick a one-time destination for that recording alone — KT's model (uploads that recording once) or a browser recognizer (stays in this browser) — without changing your long-term choice.

## Languages

There is one recognizer (`ext:kt-tinyasr-browser/tinyasr`) for all 38 model packs in the [official v0.1.0 catalogue](https://github.com/Kohaku-Lab/kt-tinyasr/blob/v0.1.0/kt_tinyasr/models/catalogue.json). A pack can cover multiple languages; several packs include English. The 94 distinct decoder labels include writing variants, not 94 distinct spoken languages.

- An explicit KT language takes precedence. A cached pack containing that language is preferred. If none is present, the first matching pack is downloaded on demand. Unsupported languages fail rather than silently using another language or uploading the recording.
- Without a hint, detection is limited to the languages of cached packs. With an empty cache the browser's preferred supported language, or English, selects one initial pack. Download other languages first to make them candidates. KT can supply the page language by default; choose automatic detection explicitly to use multiple languages.
- A spoken language and its writing variants are different things. For example, `zh-TW` requests traditional characters, `zh-CN` simplified. The language detector does not distinguish writing systems. Automatic mode uses browser preferences and then the catalogue default.

## Context words and beam

KT passes an optional `words: string[]` with each recording: the custom words from **Settings → Voice** plus the names of the current session (creatures, channels, project, files). The recognizer hands them to `tinyasr_file_set_context` before file decoding and to `tinyasr_session_set_context` for live preview sessions, so the beam search favours these phrases. The list is trimmed, deduplicated and capped at 64 words of 200 characters. tinyasr's own raw-text extraction then filters it: words shorter than 3 characters, common single-token words, unpronounceable strings and phrases over 8 BPE pieces are ignored. In the measurements below `PR`, `git` and `diff` were such drops; words are a hint, and silence still returns no text.

The full-context beam width defaults to **4**, the same as the native TinyASR package: context biasing only acts in beam search (beam 1 is greedy and ignores the words completely). Measured on a Mac (Apple M5 Max, single-threaded WebAssembly, pinned `zh.tzf` and `en-ru-uk.tzf`, 11 Chinese sentences with English programming terms, a 23-word list, 12 ordinary Chinese sentences, silence and noise):

| beam | terms found, with words | terms found, without | 23 clips | WASM memory |
|---|---|---|---|---|
| 1 | 7 / 26 | 7 / 26 | 5.8 s | 113.1 MiB |
| 2 | 14 / 26 | 7 / 26 | 7.6 s | 113.1 MiB |
| 4 | 18 / 26 | 7 / 26 | 8.0–8.9 s | 113.1 MiB |

- Ordinary Chinese sentences came out the same at beam 1, 2 and 4 and with or without words, apart from one extra comma at beam 2/4 on one of twelve. Silence, noise and ordinary speech never produced a context word.
- The English-only set (4 sentences, `en-ru-uk.tzf`) found 9 of 11 terms at every beam width; its baseline was already high and the words made no difference there.
- Memory stayed at 113.1 MiB across beams, up to 64 words and 20 repeated calls. In a Chromium worker a warm 3.9 s sentence took 333–358 ms with beam 4 and words; aborting a 21.4 s recording settled in 159–299 ms at the next chunk boundary and the next recording ran normally.

## Storage and privacy

The settings page shows download sizes, progress, cancellation, retry and deletion. Browser Cache Storage (`kt-tinyasr-1`) holds compressed models keyed by pinned URL. If a download started on the settings page cannot write to Cache Storage (for example when storage is full or writes are refused), its row shows the error and offers retry; a download triggered by transcription still runs in memory without caching, so dictation is not blocked by a full cache. Browsers may evict cached files. The same browser profile and origin can share these files across KT accounts. The selected recognizer is specific to the account and host. Deleting a pack removes the cached copy; dictating with an explicit language can download it again.

The worker takes 16 kHz mono audio supplied by KT. The package only supplies transcription: recording, sending messages and reading answers aloud belong to KT, and model weights are not bundled. Use a modern browser with WebAssembly SIMD, workers, Web Crypto and gzip decompression.

## Development

```sh
node --test tests/*.test.mjs
# Optional Chinese smoke test (macOS):
node tools/fetch-models.mjs
say -v Tingting --data-format=LEI16@16000 --file-format=WAVE -o /tmp/zh.wav '今天天气很好，我们一起去公园散步吧。'
node tools/verify.mjs --wav /tmp/zh.wav
# Optional real-model tests: unpacked zh.tzf, silero_vad.onnx, tinylid.bin,
# en-ru-uk.tzf, zh*.wav, en*.wav and one code*.wav (e.g. code01.wav saying
# '这个项目用 Docker 部署，先跑一下 git diff 看看改动。') in one folder:
TINYASR_TEST_MODELS=/path/to/models node --test tests/*.test.mjs
```

`ui/engine/catalog.js` records the exact browser distribution sizes and SHA-256 digests. To regenerate, run `node tools/catalog.mjs /path/to/kt-tinyasr/kt_tinyasr/models/catalogue.json` with the official v0.1.0 checkout. This developer command downloads all 40 compressed assets (about 1.4 GB total); normal use does not. Review changes before distributing. Gzip bytes can differ across distribution sites.

## Licence

GPL-3.0-or-later with the upstream app-store permission. See `LICENSE`, `LICENSE-EXCEPTION.md` and [NOTICE.md](NOTICE.md) for upstream sources, attribution, the WASM build and corresponding-source obligations. Training data: YODAS v3 (ESPnet, CC BY 3.0). Silero VAD: MIT.
