# kikx-transcribe — local Whisper transcription as an internal plugin

Status: **current** (first slice implemented, not yet wired into a release). Tool `transcribe` with model
catalogue, verified download, and whisper.cpp invocation.

## Why it lives in the core repo

Transcription is not a Discord feature and not a Miri feature: an agent that cannot hear is deaf in
every channel it owns. It belongs next to the other built-in capabilities (`internal:ocr` is its
closest relative) so every session gets it without installing anything.

## Why the models are downloaded, not shipped

Not a licensing limit — **OpenAI's Whisper weights are MIT and whisper.cpp is MIT**, so
redistribution would be legal. It is a size decision: `tiny.en` is 75 MB, `base.en` 142 MB, and
`large-v3-turbo` **1.56 GB**. Carrying them in the image turns every install into a multi-gigabyte
download whether or not the operator ever transcribes a second of audio.

So: catalogue in code, explicit download, size recorded per entry, atomic publish.

## Layout

| file | responsibility |
|---|---|
| `src/core/transcribe/model-catalog.mjs` | the models that may be downloaded, from the whisper.cpp conversions on Hugging Face, plus URL building and name validation |
| `src/core/transcribe/model-manager.mjs` | download to `<name>.part-<pid>`, rename on completion, never re-download a verified file, optional sha256 verification |
| `src/core/transcribe/whisper.mjs` | subprocess runner with timeout, ENOENT detection, and transcript normalisation |
| `src/core/transcribe/transcribe-tools.mjs` | the `transcribe` tool: `{audio}`, `{download}`, `{listModels}` |
| `src/core/tools/register-built-in-tools.mjs` | registers it beside the other internal tools |

## Model directory

`~/.cache/kikx/whisper` by default; override with `KIKX_TRANSCRIBE_MODEL_DIR`. The binary is
`whisper-cli` on PATH, overridden by `KIKX_WHISPER_BIN` — needed because whisper.cpp has shipped
both `main` and `whisper-cli` names and a deployment may have either.

## Measured facts from the fleet (2026-12-22)

- `wyatt-desktop` already has models: `~/OpenAudible/models/ggml-large-v3-turbo.bin` (1.6 GB),
  `~/whisper.cpp/models/ggml-base.en.bin` (142 MB), `~/.local/share/voxtype/models/ggml-base.en.bin`
- a Vulkan build exists at `~/.local/share/openaudible-whisper-vulkan/whisper-cli-vulkan`
- `~/whisper.cpp/build/bin` contains the built libraries, so a CPU build is available to copy or
  rebuild

Those confirm the sizes in the catalogue and give a way to test without downloading anything.

## Open decisions

1. **Which model is the default?** `base.en` is the working choice for English notes; a multilingual
   deployment needs `base` or `small`. The catalogue does not pretend one size fits all.
2. **GPU builds.** A Vulkan/CUDA whisper binary makes `large-v3-turbo` practical; the CPU default does
   not. That is a deployment choice, expressed only through `KIKX_WHISPER_BIN`.
3. **Where the download is served.** Hugging Face today. If that ever becomes unacceptable, the
   catalogue is the single place to change.
