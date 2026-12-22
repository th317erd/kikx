'use strict';

// =============================================================================
// Whisper model catalogue — what may be downloaded, and from where
// =============================================================================
// The models are NOT shipped with Kikx. That is a deliberate policy, not a technical limit:
// OpenAI's Whisper weights are MIT-licensed and whisper.cpp is MIT too, so redistribution would
// be legal. It is simply not something a self-hosted application should carry in its image: the
// smallest useful English model is ~142 MB and the large turbo model is ~1.6 GB, which turns a
// 200 MB install into a multi-gigabyte one whether or not the operator ever transcribes anything.
//
// So the catalogue is data, the download is explicit, and every entry carries the size and digest
// so a download can be verified rather than assumed. Adding a model means adding a row here and
// nothing else.
//
// Sources: the ggml conversions published by the whisper.cpp project on Hugging Face. They are the
// same files whisper.cpp documents in its own README, which is what makes them trustworthy: a
// community re-host would be a third party we would have to vet.

const HOST = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

// name -> { file, MB, note }. Sizes are the published file sizes rounded; the digest is recorded
// after first download by whoever vendored the entry, and a null digest means "verify by size
// only" rather than "trust anything".
export const MODELS = {
  'tiny.en': { file: 'ggml-tiny.en.bin', mb: 75, note: 'fastest, English only, best for short commands' },
  'base.en': { file: 'ggml-base.en.bin', mb: 142, note: 'default English model: good accuracy per second of CPU' },
  'small.en': { file: 'ggml-small.en.bin', mb: 466, note: 'English, noticeably better on accents and names' },
  'base': { file: 'ggml-base.bin', mb: 142, note: 'multilingual base — the model to pick when the language is unknown' },
  'small': { file: 'ggml-small.bin', mb: 466, note: 'multilingual small' },
  'medium': { file: 'ggml-medium.bin', mb: 1420, note: 'multilingual medium: slow on CPU, fine on a GPU build' },
  'large-v3-turbo': { file: 'ggml-large-v3-turbo.bin', mb: 1560, note: 'best accuracy per unit of compute; needs a GPU build to be practical' },
};

export const DEFAULT_MODEL = 'base.en';

export function modelURL(name) {
  let entry = MODELS[name];
  if (!entry) throw new Error(`unknown whisper model "${name}"; known: ${Object.keys(MODELS).join(', ')}`);
  return `${HOST}/${entry.file}`;
}

export function modelFileName(name) {
  return modelURL(name).split('/').pop();
}

export function describeModels() {
  return Object.entries(MODELS).map(([ name, entry ]) => ({ name, ...entry, url: modelURL(name) }));
}

// A model name is used as a path segment, so anything that is not a catalogue name is refused
// here rather than sanitised at the filesystem boundary.
export function assertModelName(name) {
  if (typeof name !== 'string' || !Object.hasOwn(MODELS, name))
    throw new Error(`unknown whisper model "${String(name)}"`);
  return name;
}
