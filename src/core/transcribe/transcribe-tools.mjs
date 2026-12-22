'use strict';

// =============================================================================
// transcribe — the tool an agent actually calls
// =============================================================================
// Two verbs, one tool, because they are one decision apart:
//
//   { audio: "<path>" }                  transcribe a file that already exists locally
//   { download: "base.en" }              fetch a model, then (optionally) transcribe
//
// The tool never downloads implicitly. A missing model is reported with the catalogue entry that
// would satisfy it, and the caller decides — because a tool call that silently pulls 1.6 GB from
// the network is a surprise nobody wants in an agent loop.

import { MODELS, DEFAULT_MODEL, assertModelName, describeModels, modelURL } from './model-catalog.mjs';
import { defaultModelDirectory, downloadModel, inspectModel } from './model-manager.mjs';
import { transcribeFile, whisperBinary } from './whisper.mjs';
import { PluginInterface } from '../plugins/index.mjs';
import { processEnvironment } from '../config/transcribe-config.mjs';

export class TranscribeTool extends PluginInterface {
  static pluginID = 'internal:transcribe';
  static featureName = 'transcribe';
  static displayName = 'Transcribe audio';
  static description = 'Transcribe an audio file with a local whisper model, or manage the models themselves. Models are not shipped with Kikx; they are downloaded on request into a cache directory.';
  static version = '0.1.0';
  static riskLevel = 'none';
  static inputSchema = {
    type: 'object',
    properties: {
      audio: { type: 'string', description: 'Path to an audio file to transcribe' },
      model: { type: 'string', description: `Whisper model name (default ${DEFAULT_MODEL}); see listModels` },
      language: { type: 'string', description: 'Optional ISO language code, e.g. en, es' },
      download: { type: 'string', description: 'Download this model instead of transcribing' },
      listModels: { type: 'boolean', description: 'Return the catalogue and what is present locally' },
    },
    additionalProperties: false,
  };

  constructor(context = {}) {
    super(context);
    this.context = context;
    this.directory = context.modelDirectory || defaultModelDirectory();
    this.env = context.env || processEnvironment();
    this.fetchImpl = context.fetchImpl || globalThis.fetch;
  }

  async _execute(params = {}) {
    if (params.listModels === true) return await this.list();
    if (params.download) return await this.download(params.download);
    if (!params.audio) return { ok: false, reason: 'give audio to transcribe, download to fetch a model, or listModels' };
    return await this.transcribe(params);
  }

  async list() {
    let models = [];
    for (let entry of describeModels()) {
      let found = await inspectModel({ name: entry.name, fileName: entry.file, directory: this.directory });
      models.push({ ...entry, present: found.present, bytes: found.bytes });
    }
    return { ok: true, directory: this.directory, binary: whisperBinary(this.env), models };
  }

  async download(name) {
    let model = assertModelName(name);
    let entry = MODELS[model];
    let result = await downloadModel({
      name: model, fileName: entry.file, url: modelURL(model), directory: this.directory,
      expectedBytes: entry.mb * 1024 * 1024, fetchImpl: this.fetchImpl,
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
        suggestion: { download: name, sizeMB: entry.mb, note: entry.note },
      };
    }
    let result = transcribeFile({ binary: whisperBinary(this.env), model: found.path, file: audio, language });
    return { ok: result.ok, model: name, audio, ...(result.ok ? { text: result.text } : { reason: result.reason }) };
  }
}

export function registerTranscribeTools(pluginRegistry) {
  if (!pluginRegistry?.registerTool) throw new TypeError('registerTranscribeTools() requires a plugin registry');
  if (!pluginRegistry.getTool?.('transcribe'))
    pluginRegistry.registerTool('transcribe', TranscribeTool);
  return TranscribeTool;
}
