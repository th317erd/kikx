'use strict';

// =============================================================================
// kikx:transcribe — the tool an agent actually calls
// =============================================================================
// Two verbs, one tool, because they are one decision apart:
//
//   { audio: "<path>" }                  transcribe a file that already exists locally
//   { download: "base.en" }              fetch a model, then (optionally) transcribe
//
// The tool never downloads implicitly. A missing model is reported with the catalogue entry that
// would satisfy it, and the caller decides — because a tool call that silently pulls 1.6 GB from
// the network is a surprise nobody wants in an agent loop.

import { MODELS, DEFAULT_MODEL, assertModelName, describeModels, modelDownloadArgs } from './model-catalog.mjs';
import { defaultModelDirectory, downloadModel, inspectModel } from './model-manager.mjs';
import { transcribeFile, whisperBinary } from './whisper.mjs';

export class TranscribeTool {
  static pluginID = 'internal:transcribe';
  static featureName = 'transcribe';
  static displayName = 'Transcribe audio';
  static description = 'Transcribe an audio file with a local whisper model, or manage the models themselves. Models are not shipped with Kikx; they are downloaded on request into a cache directory. An interrupted download resumes from where it stopped.';
  static version = '0.1.0';
  static riskLevel = 'none';
  static inputSchema = {
    type: 'object',
    properties: {
      audio: { type: 'string', description: 'Path to an audio file to transcribe' },
      model: { type: 'string', description: `Whisper model name (default ${DEFAULT_MODEL}); see listModels` },
      language: { type: 'string', description: 'Optional ISO language code, e.g. en, es' },
      download: { type: 'string', description: 'Download this model instead of transcribing' },
      restartDownload: { type: 'boolean', description: 'With download: discard any partial file and start from zero instead of resuming' },
      listModels: { type: 'boolean', description: 'Return the catalogue and what is present locally' },
    },
    additionalProperties: false,
  };

  constructor(context = {}) {
    this.context = context;
    this.directory = context.modelDirectory || defaultModelDirectory();
    this.env = context.env || process.env;
    this.fetchImpl = context.fetchImpl || globalThis.fetch;
  }

  async _execute(params = {}) {
    if (params.listModels === true) return await this.list();
    if (params.download) return await this.download(params.download, { resume: params.restartDownload !== true });
    if (!params.audio) return { ok: false, reason: 'give audio to transcribe, download to fetch a model, or listModels' };
    return await this.transcribe(params);
  }

  async list() {
    let models = [];
    for (let entry of describeModels()) {
      let found = await inspectModel({ name: entry.name, fileName: entry.file, directory: this.directory });
      // partialBytes is what makes a resumed download visible: without it an operator cannot tell
      // "nothing downloaded" from "1.4 GB already here, one request away from done".
      models.push({
        ...entry, present: found.present, bytes: found.bytes,
        ...(found.partialBytes ? { partialBytes: found.partialBytes, resumable: true } : {}),
      });
    }
    return { ok: true, directory: this.directory, binary: whisperBinary(this.env), models };
  }

  async download(name, { resume = true } = {}) {
    let model = assertModelName(name);
    // Every expectation comes from the catalogue via modelDownloadArgs(). Nothing here is derived
    // from entry.mb: a rounded MiB figure is a label for a human, never an expected byte count.
    let result = await downloadModel({
      ...modelDownloadArgs(model), directory: this.directory, fetchImpl: this.fetchImpl, resume,
    });
    return { ok: true, model, ...result };
  }

  async transcribe({ audio, model = DEFAULT_MODEL, language = null }) {
    let name = assertModelName(model);
    let entry = MODELS[name];
    let found = await inspectModel({ name, fileName: entry.file, directory: this.directory });
    if (!found.present) {
      return {
        ok: false,
        reason: `model "${name}" is not downloaded`,
        // The caller gets the exact instruction rather than a bare failure.
        suggestion: { download: name, sizeMB: entry.mb, note: entry.note,
          ...(found.partialBytes ? { partialBytes: found.partialBytes, note: 'a partial download is present and will resume' } : {}) },
      };
    }
    let result = transcribeFile({ binary: whisperBinary(this.env), model: found.path, file: audio, language });
    return { ok: result.ok, model: name, audio, ...(result.ok ? { text: result.text } : { reason: result.reason }) };
  }
}

export function registerTranscribeTools(pluginRegistry) {
  if (!pluginRegistry?.registerTool) throw new TypeError('registerTranscribeTools() requires a plugin registry');
  if (!pluginRegistry.getTool?.('kikx:transcribe'))
    pluginRegistry.registerTool('kikx:transcribe', TranscribeTool);
  return TranscribeTool;
}
