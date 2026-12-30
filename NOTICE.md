# Notices and corresponding source

This package is licensed under GPL-3.0-or-later (`LICENSE`), with the upstream
additional permission for app stores (`LICENSE-EXCEPTION.md`).

## What this repository contains

Own source, complete in this repository — the Corresponding Source for these:

- `kohaku.yaml`
- `ui/index.js`, `ui/settings.js`, `ui/pack.js`
- `ui/words/` (en, zh-CN, zh-TW, ja, de, ko)
- JavaScript modules in `ui/engine/`, developer tools in `tools/` and tests in `tests/`
- `README.md`, `NOTICE.md`, `LICENSE`, `LICENSE-EXCEPTION.md`

Bundled binaries, unmodified from
[dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) commit
`8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0`:

| File | Bytes | SHA-256 |
|---|---|---|
| `ui/engine/tinyasr.wasm` | 885,977 | `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7` |
| `ui/engine/tinyasr-relaxed.wasm` | 881,201 | `02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d` |

They are byte-identical to `web/tinyasr.wasm` and `web/tinyasr-relaxed.wasm` at
that commit.

## How to obtain the source of the bundled binaries

- Repository at the pinned commit (Rust crate, C headers, the WASM entry
  `web/wasm/src/lib.rs`, the build script `web/build.sh`):
  <https://github.com/dkaraush/tinyasr/tree/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0>
- `git clone https://github.com/dkaraush/tinyasr.git && git -C tinyasr checkout 8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0`

### How the bundled WASM was built

From that source, the two single-threaded builds this package ships (stable
Rust, target `wasm32-unknown-unknown`; these are the first two steps of
upstream `web/build.sh`):

```sh
cd tinyasr/web/wasm
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/tinyasr_web.wasm ../tinyasr.wasm
RUSTFLAGS="-C target-feature=+simd128,+relaxed-simd" cargo build --release --target wasm32-unknown-unknown --target-dir target/relaxed
cp target/relaxed/wasm32-unknown-unknown/release/tinyasr_web.wasm ../tinyasr-relaxed.wasm
```

Upstream `web/build.sh` also builds multi-threaded `-mt` variants with nightly
Rust; this package ships neither and needs no SharedArrayBuffer or
cross-origin isolation.

## Models (not in this repository)

Pack IDs and decoder tags are adapted from [Kohaku-Lab/kt-tinyasr v0.1.0](https://github.com/Kohaku-Lab/kt-tinyasr/blob/b730e713c0fdbd78df6648ddfa2e50eaf3c4f13b/kt_tinyasr/models/catalogue.json) (GPL-3.0-or-later). `ui/engine/catalog.js` lists the browser distribution's exact filenames, compressed sizes and SHA-256 for all 38 language packs and the shared `tinylid.bin.gz` and `silero_vad.onnx.gz`. The browser fetches files on demand from the pinned upstream commit and verifies their checksums. Examples:

- `models/zh.tzf.gz` — 37,248,441 bytes — SHA-256
  `5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea`
  (49,852,403 bytes uncompressed, TZF6B, languages `zh-Hans`, `zh-Hant`)
- `models/silero_vad.onnx.gz` — 1,936,861 bytes — SHA-256
  `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13`

They come from the same GPL-3.0-or-later work:
<https://github.com/dkaraush/tinyasr/tree/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0/models>
(mirror: <https://huggingface.co/TelegramMessenger/TinyASR>). Conveying the
models, including by the download this package performs, carries the same
source and licence duties; the upstream repository at that commit is the
source, and the mirror holds the training and checkpoint materials
(`checkpoints/`, `train/`).

Models were trained primarily on YODAS v3 (ESPnet, CC BY 3.0,
<https://huggingface.co/datasets/espnet/yodas3>); see the dataset card for
per-source attribution. Voice activity detection uses Silero VAD (MIT,
<https://github.com/snakers4/silero-vad>).
