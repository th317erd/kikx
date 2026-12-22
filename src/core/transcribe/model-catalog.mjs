'use strict';

// =============================================================================
// Whisper model catalogue — what may be downloaded, and from where
// =============================================================================
// The models are NOT shipped with Kikx. That is a deliberate policy, not a technical limit:
// OpenAI's Whisper weights are MIT-licensed and whisper.cpp is MIT too, so redistribution would
// be legal. It is simply not something a self-hosted application should carry in its image: the
// smallest useful English model is ~74 MiB and the large turbo model is ~1.5 GiB, which turns a
// 200 MB install into a multi-gigabyte one whether or not the operator ever transcribes anything.
//
// So the catalogue is data, the download is explicit, and every entry carries the exact published
// size and digest so a download can be verified rather than assumed. Adding a model means adding
// a row here and nothing else.
//
// Sources: the ggml conversions published by the whisper.cpp project on Hugging Face. They are the
// same files whisper.cpp documents in its own README, which is what makes them trustworthy: a
// community re-host would be a third party we would have to vet. Licence of those conversions is
// MIT (huggingface.co/ggerganov/whisper.cpp model card), so the only obligation we carry is to
// keep that attribution and licence notice intact wherever these bytes are described.

const HOST = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

// Three facts per entry, and they are NOT interchangeable:
//
//   bytes  — the exact published file size. Authoritative. This is what a present file is compared
//            against, because anything derived from a rounded number can never match a file.
//   sha256 — the published LFS digest of exactly those bytes. Authoritative. This is what decides
//            whether a present file is THE published file, and what a fresh download must equal.
//   mb     — the rounded MiB figure a human reads. DISPLAY ONLY. `mb * 1024 * 1024` is not a byte
//            count: whisper.cpp's own README calls base.en "142 MiB" (142*1024*1024 = 148,897,792)
//            while the file is 147,964,211 bytes. Deriving an expected size from `mb` is the bug
//            this catalogue format exists to make impossible — see modelDownloadArgs().
//
// Sizes and digests were read from two independent endpoints that agree on every row:
// the `x-linked-size` / `x-linked-etag` headers of each /resolve/main/ URL, and the Hub tree API
// `lfs.size` / `lfs.oid` for ggerganov/whisper.cpp. `lfs.oid` is the file's sha256 (verified by
// hashing identical model files already present on an operator machine).
export const MODELS = {
  'tiny.en': {
    file: 'ggml-tiny.en.bin', mb: 74, bytes: 77704715,
    sha256: '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f',
    note: 'fastest, English only, best for short commands',
  },
  'base.en': {
    file: 'ggml-base.en.bin', mb: 141, bytes: 147964211,
    sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
    note: 'default English model: good accuracy per second of CPU',
  },
  'small.en': {
    file: 'ggml-small.en.bin', mb: 465, bytes: 487614201,
    sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d',
    note: 'English, noticeably better on accents and names',
  },
  'base': {
    file: 'ggml-base.bin', mb: 141, bytes: 147951465,
    sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
    note: 'multilingual base — the model to pick when the language is unknown',
  },
  'small': {
    file: 'ggml-small.bin', mb: 465, bytes: 487601967,
    sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',
    note: 'multilingual small',
  },
  'medium': {
    file: 'ggml-medium.bin', mb: 1463, bytes: 1533763059,
    sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208',
    note: 'multilingual medium: slow on CPU, fine on a GPU build',
  },
  'large-v3-turbo': {
    file: 'ggml-large-v3-turbo.bin', mb: 1549, bytes: 1624555275,
    sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
    note: 'best accuracy per unit of compute; needs a GPU build to be practical',
  },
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

// The single place download arguments are derived, so no caller can accidentally hand the manager
// a number computed from `mb`. Everything the manager needs is a catalogue fact.
export function modelDownloadArgs(name) {
  assertModelName(name);
  let entry = MODELS[name];
  return {
    name,
    fileName: entry.file,
    url: modelURL(name),
    expectedBytes: entry.bytes,
    expectedSha256: entry.sha256,
  };
}

// A model name is used as a path segment, so anything that is not a catalogue name is refused
// here rather than sanitised at the filesystem boundary.
export function assertModelName(name) {
  if (typeof name !== 'string' || !Object.hasOwn(MODELS, name))
    throw new Error(`unknown whisper model "${String(name)}"`);
  return name;
}
