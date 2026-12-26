# kikx-transcribe — local Whisper transcription as an internal plugin

Status: **current** (first slice implemented, not yet wired into a release). Tool `transcribe` with model
catalogue, verified resumable download, local-model adoption, and whisper.cpp invocation. Every claim
below describes code on this branch; where something is not built, it says so instead of implying it.

## Why it lives in the core repo

Transcription is not a Discord feature and not a Miri feature: an agent that cannot hear is deaf in
every channel it owns. It belongs next to the other built-in capabilities (`internal:ocr` is its
closest relative) so every session gets it without installing anything.

## Why the models are downloaded, not shipped

Not a licensing limit — **OpenAI's Whisper weights are MIT and whisper.cpp is MIT**, so
redistribution would be legal. It is a size decision: the catalogue spans `tiny.en` at 77,704,715
bytes (74 MiB) to `large-v3-turbo` at 1,624,555,275 bytes (1,549 MiB, ≈1.6 GB). Carrying them in the
image turns every install into a multi-gigabyte download whether or not the operator ever
transcribes a second of audio.

So: catalogue in code, explicit download, exact size recorded per entry, atomic publish.

The one obligation the MIT licences do carry is **attribution**: keep the upstream notices (OpenAI
for the weights, the ggml authors for whisper.cpp) and do not strip them. Downloaded weights are
fetched by the operator, from the source URL the catalogue exposes, at the operator's own risk.
A full licence review with sources is at `/home/wyatt/sansfix-evidence/20261222-whisper-model-tos.md`
(fleet evidence, not shipped).

## Layout

| file | responsibility |
|---|---|
| `src/core/transcribe/model-catalog.mjs` | the models that may be downloaded, from the whisper.cpp conversions on Hugging Face, plus URL building, exact published byte counts and sha256 digests, and name validation |
| `src/core/transcribe/model-manager.mjs` | download to `<model>.part` under an exclusive lock, verify, rename on completion, resume an interrupted transfer, never re-download a verified file |
| `src/core/transcribe/whisper.mjs` | subprocess runner with timeout, ENOENT detection, and transcript normalisation |
| `src/core/transcribe/transcribe-tools.mjs` | the `transcribe` tool: `{audio}`, `{download}`, `{listModels}`, `{restartDownload}`, `{listLocal}`, `{import, from}` |
| `src/core/transcribe/local-models.mjs` | find ggml models already on this machine and adopt one into the cache, verified against the published digest — no network |
| `src/core/config/transcribe-config.mjs` | the only place raw `process.env` is read for transcribe (no-process-env gate); model dir + whisper binary resolution |
| `src/core/tools/register-built-in-tools.mjs` | registers it beside the other internal tools |

`entry.mb` is a rounded MiB label for humans. `entry.bytes` and `entry.sha256` are the exact
published figures, and `modelDownloadArgs()` is the single place that turns them into a download
expectation.

## Download guarantees

A model file is a multi-hundred-megabyte binary from the network, so the manager holds five rules:

1. **Atomic publish.** Bytes are written to a temporary name in the same directory and renamed only
   when they verify. A half-written model that looks present is worse than no model: `whisper-cli`
   will load it and produce nonsense.
2. **Never overwrite a file that already verifies.** Re-downloading 1.6 GB because a caller did not
   check is a self-inflicted outage, and overwriting a correct file is data loss, not a repair.
3. **A size mismatch is not evidence of corruption.** It is evidence that one of the two numbers is
   wrong, and it is usually ours: a catalogue figure rounded to a human-readable "141 MiB"
   (141×1024×1024 = 147,849,216) can never equal the real 147,964,211-byte file. So a mismatch
   escalates to the **digest**, which is authoritative; only a digest miss re-downloads. A size
   match is accepted without paying for a hash of 1.6 GB.
4. **The digest is checked at the temporary name, before the rename.** Bytes that do not match the
   published digest are never published under the real name.
5. **An interrupted download resumes.** The partial file is kept and the next attempt requests the
   remaining bytes with `Range: bytes=<offset>-`. Three traps are handled explicitly:
   - A partial file is **not** evidence of anything; its only use is a byte offset. The prefix is
     never trusted — the published digest decides. A garbage prefix fails verification and is
     deleted rather than published.
   - A server that ignores `Range` answers `200` with the whole file; appending that would splice
     two copies into one wrong file, so a `200` always truncates and starts from zero. Only a `206`
     whose `Content-Range` starts exactly at our offset is appended to.
   - A shared partial name means two concurrent attempts would interleave into garbage, so a
     download holds an exclusive lock file (`<model>.lock`) for its duration. A lock left by a killed
     process goes stale and is taken over rather than blocking downloads forever.
   `{ restartDownload: true }` discards the partial and starts from zero deliberately.

A corrupt **complete** partial is deleted (it can never verify, so resuming is pointless); an
interrupted partial is kept. "Keep" is for progress, "delete" is for poison.

## Adopting a model that is already on disk

Downloading is not the only way a model arrives. Anyone who has used whisper.cpp, Open Audible, or
voxtype already has `ggml-*.bin` files, and re-fetching 1.5 GB of bytes that are sitting on the
same disk is a waste an operator resents. So there are two distinct paths:

| verb | what it does | network |
| --- | --- | --- |
| `{listLocal: true}` | find `ggml-*.bin` under the search roots, stat them, report which size matches a catalogue entry | none |
| `{download: "base.en"}` | fetch from Hugging Face into the cache | yes |
| `{import: "base.en", from: "<path>"}` | copy an existing local file into the cache **if its digest proves it is the published model** | none |

`{listLocal}` only stats files — it never hashes them, because hashing a dozen 1.5 GB candidates
takes longer than the download it is trying to avoid. So its answer is a *hint*: `sizeMatchesCatalogue`
means "this could be model X", never "this is model X". `{import}` settles it by hashing the copy.

Verification is **not** waived because the bytes are local. A file being on your disk is not
evidence that it is the published model: a truncated copy, a different quantisation, and a file
merely *named* `ggml-base.en.bin` all look like "a ggml file". `{import}` therefore obeys the same
rules as a download — refuse a wrong length before copying gigabytes, hash the copy (not the
source) before publishing, never leave a rejected file behind, and never overwrite a cache copy that
already verifies.

Search is bounded on purpose (`SEARCH_LIMITS`: depth 4, 4000 files, 200 results) and reports
`truncated` when it hits its own ceiling, because "nothing found" and "stopped looking early" are
different answers. Symlink loops and `.git`/`node_modules` are skipped.

The default roots include the model cache, `~/whisper.cpp/models`, `~/OpenAudible`,
`~/.local/share/voxtype`, `~/Downloads`, and `~/Projects`; `{listLocal}` accepts `searchPaths`
to search somewhere else instead.

## Model directory

`~/.cache/kikx/whisper` by default; override with `KIKX_TRANSCRIBE_MODEL_DIR`. The binary is
`whisper-cli` on PATH, overridden by `KIKX_WHISPER_BIN` — needed because whisper.cpp has shipped
both `main` and `whisper-cli` names and a deployment may have either. A missing binary is a reported
state (`whisper binary not found: …`), not a thrown exception.

Nothing is downloaded implicitly: a missing model is reported with the catalogue entry that would
satisfy it and the caller decides. A tool call that silently pulls 1.6 GB inside an agent loop is a
surprise nobody wants.

## Not built yet

- **No UI surface.** The catalogue is reachable only through the `transcribe` tool call
  (`{listModels}`, `{download}`). There is a settings-plugins client surface
  (`src/client/components/kikx-settings-plugins-section.mjs`) that could host a Download button, but
  no button exists and none should be built until the shape is decided.
- **No transcription-level resume.** Only the model download resumes; transcribing a long file
  restarts from zero if interrupted.
- **No bundled binary.** `KIKX_WHISPER_BIN` must point at an operator-supplied whisper.cpp build.

## Measured facts from the fleet (2026-12-22)

- `wyatt-desktop` already has models: `~/OpenAudible/models/ggml-large-v3-turbo.bin` (1.6 GB),
  `~/whisper.cpp/models/ggml-base.en.bin` (142 MB), `~/.local/share/voxtype/models/ggml-base.en.bin`
- a Vulkan build exists at `~/.local/share/openaudible-whisper-vulkan/whisper-cli-vulkan`
- `~/whisper.cpp/build/bin` contains the built libraries, so a CPU build is available to copy or
  rebuild
- the two local `ggml-base.en.bin` copies hash to the published digest `a03779c8…c6d002`, so the
  catalogue's digests are the real published ones rather than an upstream re-packaging
- the `for-tests-ggml-*.bin` files in `~/whisper.cpp/models` are 575 KB–587 KB fixtures, not weights
- **no whisper binary is installed on the atlas host** (`kikx.taraani.org`): `command -v whisper-cli`
  finds nothing, so transcription there needs a build before it can run

Those confirm the catalogue's sizes and digests, and give a way to test without downloading anything.

## Open decisions

1. **Which model is the default?** `base.en` is the working choice for English notes; a multilingual
   deployment needs `base` or `small`. The catalogue does not pretend one size fits all.
2. **GPU builds.** A Vulkan/CUDA whisper binary makes `large-v3-turbo` practical; the CPU default does
   not. That is a deployment choice, expressed only through `KIKX_WHISPER_BIN`.
3. **Where the download is served.** Hugging Face today. If that ever becomes unacceptable, the
   catalogue is the single place to change.
4. **Whether a Download button is wanted at all**, and on which surface — the tool call already
   covers the function; a button is a discoverability choice, not a capability gap.
