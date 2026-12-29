# kt-tinyasr

Browser-side Chinese dictation for KohakuTerrarium's microphone button. Runs
TinyASR in single-threaded WebAssembly inside a worker: the recording never
leaves the browser.

A separate `kt` package, not part of KT Core. Requires the `voice-recognizer`
UI contribution kind (KT UI SDK 1.3). Builds without that extension point
cannot use this package, even if they support server-side voice services.

## Install and use

```sh
kt install https://github.com/SLAPaper/kt-tinyasr.git
```

Reload KT, open **Settings → Voice** in the browser you want to dictate in,
and choose **TinyASR 中文**. Use the microphone button on HTTPS or localhost.
The first transcription downloads about 39 MB of model files from GitHub.
Wait for the text to appear in the input box, then review and send it.
This package supports dictation, not hands-free conversation.

## What it does

- One `voice-recognizer` contribution, id `tinyasr-zh` (selector
  `ext:kt-tinyasr/tinyasr-zh`), label **TinyASR 中文**, backed by the `zh.tzf`
  model pack (`zh-Hans` and `zh-Hant`).
- Takes the finished recording that KT already made: `samples`, a 16 kHz mono
  `Int16Array`, plus `language` (KT's spoken-language tag such as `zh-TW` /
  `zh-CN` / `""`) and an `AbortSignal`. Returns the recognised text.
- Language variant: `zh-TW` / `zh-HK` / `zh-MO` / `zh-Hant` → `zh-Hant`;
  everything else (including `""`) → `zh-Hans`.

Not included on purpose: any UI of its own, microphone/insertion/retry/cancel
(those stay in KT), language identification (`tinylid`), paragraph splitting
(`tinypar`), streaming captions, or an extra VAD — tinyasr's built-in Silero
VAD is used, and its `silero_vad.onnx` is passed at load time.

## Recognizer contract

```js
kt.registerVoiceRecognizer("tinyasr-zh", async ({ samples, language, signal }) => text)
```

- Returns the text; an empty string when nothing was heard (KT then shows
  `silent` and drops the recording).
- Any engine/load/network/checksum failure throws an `Error` with
  `code: "client_failed"` (KT keeps the recording and can retry).
- Aborted `signal` → rejects with `AbortError` (KT ignores late results).
- `signal` abort: the call rejects at once; the worker is told to cancel and
  stops at the next chunk boundary (5 s of audio). A cancelled request frees
  its file object; the loaded model stays warm for the next call. Abort during
  the first model download (reaches `fetch` as its `AbortSignal`), terminates the
  half-made worker and clears the load, so the next request starts a fresh
  download instead of waiting behind the cancelled one.

## Runtime facts (verified)

- Single-threaded WASM only: `ui/engine/tinyasr.wasm` (SIMD128, 885,977 B,
  sha256 `feaf674f…`) and `ui/engine/tinyasr-relaxed.wasm` (relaxed SIMD,
  881,201 B, sha256 `02f5b68c…`), chosen with `WebAssembly.validate`. The
  module imports only `env.now` and exports its own memory: no
  `SharedArrayBuffer`, no COOP/COEP, no cross-origin isolation. The worker is
  a module worker loaded from the package's own asset URL (`kt.assetUrl`).
- Models are downloaded on first use from the pinned upstream commit and
  verified by SHA-256; the gzip bytes are cached in Cache Storage under
  `kt-tinyasr-1` (key: the pinned URL). No model weights are kept in this
  repository.
  - `zh.tzf.gz` — 37,248,441 B → 49,852,403 B, languages `zh-Hans`,
    `zh-Hant`, TZF6B, sha256
    `5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea`
  - `silero_vad.onnx.gz` — 1,936,861 B → 2,204,103 B, sha256
    `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13`
  - Pinned base:
    `https://raw.githubusercontent.com/dkaraush/tinyasr/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0/models/`
  - HuggingFace's copy of `zh.tzf.gz` has different gzip bytes (37,248,428 B)
    but identical decompressed content (sha256 `77e634e6…`).
- WASM memory grows to ~113 MiB after loading (the 50 MB model plus the
  input copy at load; WASM memory never shrinks).
- Load time measured in Node: ~110 ms for the model + VAD.
- Transcribing a 4.17 s Chinese sentence (macOS `say`, 16 kHz mono 16-bit):
  224 ms (~19× realtime), single-thread plain SIMD128, greedy beam (beam=1).
  `zh-Hant` gives the Traditional text from the same audio.
- Chromium, same sentence, module worker + Int16 input: first use 5066 ms
  (includes the 39 MB download from the pinned URL); after Cache Storage,
  reload → ready + transcript 510 ms; warm call 161 ms. Abort during a 12.5 s
  transcription rejected with `AbortError` 52 ms later, and the next call
  transcribed normally.
- Model loading validates the file: a corrupt or wrong-version model returns
  NULL with a reason (`not a tinyasr model file (TZF1/…/TZF7)`). Language must
  be one of the model's; empty, a list, or an unknown code fails with a reason.

## Reproduce

```sh
git clone https://github.com/SLAPaper/kt-tinyasr.git
cd kt-tinyasr
node tools/fetch-models.mjs                      # pinned files → models/, sha256 checked
say -v Tingting --data-format=LEI16@16000 --file-format=WAVE -o /tmp/zh.wav \
  "今天天气很好，我们一起去公园散步吧。"
node tools/verify.mjs --wav /tmp/zh.wav
node --test tests/client.test.mjs               # cancel during download (fake Worker/fetch)
```

`verify.mjs` loads the same `ui/engine/engine.js` the worker uses, in Node,
and checks: version 10; languages `zh-Hans`/`zh-Hant`; chunk 640 ms; language
mapping; `zh-Hans` → `今天天气很好，我们一起去公园散步吧。`; `zh-Hant` →
`今天天氣很好，我們一起去公園散步吧。`; silence → `""`; unknown language
fails with code; corrupt model fails to load; abort between chunks works and
the engine still transcribes afterwards; a disposed engine refuses work.

## Licence

- This package: GPL-3.0-or-later (`LICENSE`), with the upstream additional
  permission for app stores (`LICENSE-EXCEPTION.md`).
- The bundled WASM and the downloaded models are from
  [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) commit
  `8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0`, GPL-3.0-or-later — the same
  licence. Distributing the package or the models means providing the
  corresponding source (this package + upstream at that commit) and licence
  text. The app-store permission only lifts conflicting store terms; the GPL
  duties remain.
- Training data: YODAS v3 (ESPnet, CC BY 3.0). VAD: Silero VAD (MIT).
- `NOTICE.md` lists the exact files shipped, their SHA-256, where the source
  is and how the bundled WASM was built. `models/` (downloaded, git-ignored)
  is never part of the repository.
