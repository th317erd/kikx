#!/usr/bin/env node
'use strict';

// Agentic Script API lab. Drives the real Kikx HTTP API: authenticates as the
// dev admin via magic-link, ensures a dedicated lab Agent (coordinator and/or
// worker), creates a fresh session per trial, posts a task, observes frames,
// and validates the resulting artifacts. No production data is touched.

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { loadEnvFile } from '../src/core/config/env-loader.mjs';

await loadEnvFile(process.env.KIKX_ENV_FILE || '.env.dev');

const DEFAULT_BASE_URL = process.env.KIKX_LAB_URL
  || `http://${process.env.KIKX_HOST || '127.0.0.1'}:${process.env.KIKX_PORT || 3001}`;
const DEFAULT_RUN_ROOT = process.env.KIKX_LAB_ROOT || '/tmp/kikx-agis-lab';
const DEFAULT_MODEL = process.env.KIKX_LAB_MODEL || 'deepseek-v4.1-flash:cloud';
const DEFAULT_OLLAMA_URL = process.env.KIKX_LAB_OLLAMA_URL || 'http://127.0.0.1:11434';
const DEFAULT_AGENT_NAME = process.env.KIKX_LAB_AGENT || 'AGIS Lab';
const DEFAULT_WORKER_NAME = process.env.KIKX_LAB_WORKER || 'AGIS Lab Worker';

const DEFAULT_TASK = [
  'Lab task: build a small self-growing concept graph.',
  '',
  'Lab workspace directory: {{RUN_DIR}}',
  'Write ALL artifacts inside that exact directory (absolute paths or cd there first). Do not use ~/lab, the Kikx repo, or any other directory; this is an isolated scratch lab. Plan first, then grow and verify:',
  '1. Start with three seed concepts: signal, bridge, garden.',
  '2. Create at least four todos (plan, grow, verify, report) with clear definitions of done. Grow the graph to exactly 8 concepts total (the 3 seeds plus 5 new concepts).',
  '3. Every non-seed concept must cite at least two earlier concepts as parents and have a one-line rationale.',
  '4. Write graph.json with this exact schema: {"nodes":[{"id":"signal","parents":[],"rationale":"seed"}, ...],"edges":[{"from":"signal","to":"echo","rationale":"..."}, ...]}. Every node id must be unique, every non-seed must have at least two parent edges to earlier concepts, and every node must be reachable from a seed.',
  '5. Write report.md with a short proof: the 8 concepts, parent links, the growth invariant, and how you checked it.',
  '6. Verify the files yourself (parse JSON, check counts/parents/reachability) and record that check. Do not ask questions; choose sensible defaults and keep going until the artifacts are verified, then report.',
].join('\n');

function parseArgs(argv = process.argv.slice(2)) {
  let args = {};
  for (let index = 0; index < argv.length; index++) {
    let arg = argv[index];
    if (!arg.startsWith('--')) continue;
    let key = arg.slice(2);
    let next = argv[index + 1];
    let value = next != null && !next.startsWith('--') ? argv[++index] : 'true';
    args[key] = value;
  }
  return args;
}

const flags = parseArgs();
const BASE_URL = String(flags['base-url'] || DEFAULT_BASE_URL).replace(/\/+$/, '');
const RUN_ROOT = path.resolve(flags['run-root'] || DEFAULT_RUN_ROOT);
const TIMEOUT_MS = positiveInt(flags['timeout-ms'], 600000);
const STALL_MS = positiveInt(flags['stall-ms'], 180000);
const QUIET_MS = positiveInt(flags['quiet-ms'], 15000);
const POLL_MS = positiveInt(flags['poll-ms'], 1000);
const TRIALS = positiveInt(flags.trials, 1);
const VERBOSE = flags.verbose === 'true';
const ROLE = flags.role === 'worker' ? 'worker' : 'coordinator';
const WITH_WORKER = flags['no-worker'] !== 'true' && (ROLE === 'coordinator' || flags['with-worker'] === 'true');
const AGENT_NAME = flags['agent-name'] || DEFAULT_AGENT_NAME;
const WORKER_NAME = flags['worker-name'] || DEFAULT_WORKER_NAME;
const MODEL = flags.model || DEFAULT_MODEL;
const WORKER_MODEL = flags['worker-model'] || MODEL;
const SCRIPT_SPEC = flags.script || '';
const WORKER_SCRIPT_SPEC = flags['worker-script'] || 'worker-default';

let cachedToken = '';
let cachedAccount = null;

async function main() {
  await ensureAdminToken();
  let coordinator = await ensureAgent({
    name: ROLE === 'coordinator' ? AGENT_NAME : WORKER_NAME,
    isCoordinator: ROLE === 'coordinator',
    model: ROLE === 'coordinator' ? MODEL : WORKER_MODEL,
    scriptSpec: ROLE === 'coordinator' ? SCRIPT_SPEC : WORKER_SCRIPT_SPEC,
  });
  let worker = WITH_WORKER
    ? await ensureAgent({
      name: WORKER_NAME,
      isCoordinator: false,
      model: WORKER_MODEL,
      scriptSpec: WORKER_SCRIPT_SPEC,
    })
    : null;

  console.log(`[lab] base=${BASE_URL} role=${ROLE} agent=${coordinator.name}(${coordinator.id.slice(0, 8)})${worker ? ` worker=${worker.name}(${worker.id.slice(0, 8)})` : ''}`);

  let taskTemplate = flags['task-file']
    ? await fs.readFile(path.resolve(flags['task-file']), 'utf8')
    : (flags.task || DEFAULT_TASK);

  let summaries = [];
  for (let trial = 1; trial <= TRIALS; trial++) {
    let summary = await runTrial({ trial, coordinator, worker, taskTemplate });
    summaries.push(summary);
    console.log(`[lab] trial ${trial}/${TRIALS} ${summary.outcome} session=${summary.sessionID} validation=${summary.validation.ok ? 'PASS' : 'FAIL'} (${summary.durationMs}ms)`);
  }

  if (flags['summary-file'])
    await fs.writeFile(path.resolve(flags['summary-file']), JSON.stringify(summaries, null, 2));

  let failed = summaries.filter((summary) => !summary.validation.ok || summary.outcome === 'timeout' || summary.outcome === 'stall');
  if (failed.length > 0 && flags.strict === 'true')
    process.exitCode = 1;
}

async function runTrial({ trial, coordinator, worker, taskTemplate }) {
  let runID = `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(trial).padStart(2, '0')}-${crypto.randomBytes(3).toString('hex')}`;
  let runDir = path.join(RUN_ROOT, runID);
  await fs.mkdir(runDir, { recursive: true });

  // Reset the script cursor at the start of each trial via the API.
  await resetAgentScript(coordinator, ROLE === 'coordinator' ? SCRIPT_SPEC : WORKER_SCRIPT_SPEC, ROLE === 'coordinator');
  if (worker)
    await resetAgentScript(worker, WORKER_SCRIPT_SPEC, false);

  let participants = [ coordinator.id ];
  if (worker)
    participants.push(worker.id);
  let sessionResult = await api('POST', '/api/v1/sessions', {
    title: `AGIS Lab ${runID}`,
    participantAgentIDs: participants,
    createdByUserID: cachedAccount?.id || null,
  });
  let sessionID = sessionResult.data.session.id;
  let taskText = taskTemplate.replaceAll('{{RUN_DIR}}', runDir);
  await fs.writeFile(path.join(runDir, 'task.md'), taskText);
  console.log(`\n[lab] trial ${trial} session=${sessionID} dir=${runDir}`);
  await api('POST', `/api/v1/sessions/${sessionID}/messages`, { text: taskText });

  let startedAt = Date.now();
  let deadline = startedAt + TIMEOUT_MS;
  let seenFrameIDs = new Set();
  let events = [];
  let endTurns = [];
  let questions = [];
  let latestKindByAuthor = new Map();
  let lastFrameAt = startedAt;
  let lastPollAt = 0;
  let outcome = 'timeout';

  while (Date.now() < deadline) {
    let now = Date.now();
    if (now - lastPollAt >= POLL_MS) {
      lastPollAt = now;
      let response = await api('GET', `/api/v1/sessions/${sessionID}/frames?limit=1000`);
      let frames = response?.data?.frames || [];
      for (let frame of frames) {
        if (!frame?.id || seenFrameIDs.has(frame.id))
          continue;
        seenFrameIDs.add(frame.id);
        lastFrameAt = now;
        let event = summarizeFrame(frame, { coordinator, worker });
        events.push(event);
        if (frame.authorID && !frame.content?.coordinatorNoticeKind
          && [ 'end-turn', 'agent-message', 'progress', 'question', 'error' ].includes(event.kind))
          latestKindByAuthor.set(frame.authorID, event.kind);
        if (event.kind === 'end-turn') {
          endTurns.push(event);
          console.log(`[frame] END ${event.author} ${event.reason || ''} ${JSON.stringify(event.summary)}`);
        } else if (event.kind === 'agent-message') {
          console.log(`[frame] MSG ${event.author} ${event.status} ${JSON.stringify(event.summary)}`);
        } else if (event.kind === 'progress') {
          console.log(`[frame] PROGRESS ${event.author} ${JSON.stringify(event.summary)}`);
        } else if (event.kind === 'question') {
          questions.push(event);
          console.log(`[frame] QUESTION ${event.author} ${JSON.stringify(event.summary)}`);
        } else if (event.kind === 'error') {
          console.log(`[frame] ERROR ${event.author} ${JSON.stringify(event.text || event.summary)}`);
        } else if (VERBOSE) {
          console.log(`[frame] ${event.type} ${event.author} ${JSON.stringify(event.summary)}`);
        }
      }
      // A turn in flight on a second participant (e.g. the coordinator handed
      // work to the worker and ended its own turn) must not be mistaken for a
      // finished trial just because tool calls pause frame emission. Only call
      // it quiet after every expected participant's latest frame is an end-turn.
      let expectedAuthors = ROLE === 'worker'
        ? [ worker?.id ].filter(Boolean)
        : [ coordinator.id, worker?.id ].filter(Boolean);
      let allEnded = expectedAuthors.length > 0
        && expectedAuthors.every((id) => latestKindByAuthor.get(id) === 'end-turn');
      if (endTurns.length > 0 && allEnded && now - lastFrameAt >= QUIET_MS) {
        outcome = 'end-turn-quiet';
        break;
      }
      if (now - lastFrameAt >= STALL_MS && endTurns.length === 0) {
        outcome = 'stall';
        break;
      }
    }
    await sleep(Math.min(POLL_MS, Math.max(100, deadline - Date.now())));
  }

  let durationMs = Date.now() - startedAt;
  let artifacts = await validateArtifacts(runDir);
  let coordinatorState = await getAgentState(coordinator.id);
  let workerState = worker ? await getAgentState(worker.id) : null;
  let summary = {
    runID, trial, sessionID, runDir, role: ROLE,
    coordinator: { id: coordinator.id, name: coordinator.name },
    worker: worker ? { id: worker.id, name: worker.name } : null,
    outcome, durationMs, eventCount: events.length,
    endTurns, questions, validation: artifacts, events,
    coordinatorState, workerState,
  };
  await fs.writeFile(path.join(runDir, 'result.json'), JSON.stringify(summary, null, 2));
  return summary;
}

function summarizeFrame(frame, { coordinator, worker }) {
  let content = frame.content || {};
  let author = authorName(frame, { coordinator, worker });
  let summary = content.summary || content.text || content.message || '';
  let base = {
    order: frame.order,
    id: frame.id,
    type: frame.type,
    author,
    orderAt: frame.createdAt || null,
    status: content.status || null,
    summary: truncate(summary, 400),
    detailLength: typeof content.details === 'string' ? content.details.length : 0,
  };
  if (frame.type === 'EndTurnToolFrame')
    return { ...base, kind: 'end-turn', reason: content.reason || content.exitReason || null };
  if (frame.type === 'AgentMessage')
    return { ...base, kind: content.status === 'error' ? 'error' : 'agent-message' };
  if (frame.type === 'AgentProgress')
    return { ...base, kind: 'progress' };
  if (/Question/i.test(String(frame.type || '')))
    return { ...base, kind: 'question' };
  if (frame.type === 'AgentError')
    return { ...base, kind: 'error', text: truncate(String(content.message || content.text || ''), 400) };
  return { ...base, kind: 'frame' };
}

function authorName(frame, { coordinator, worker }) {
  if (frame.authorID === coordinator.id) return coordinator.name;
  if (worker && frame.authorID === worker.id) return worker.name;
  return frame.authorID || frame.authorType || 'unknown';
}

function truncate(value, max) {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function validateArtifacts(runDir) {
  let errors = [];
  let files = {};
  for (let name of [ 'graph.json', 'report.md' ]) {
    try {
      files[name] = await fs.readFile(path.join(runDir, name), 'utf8');
    } catch (error) {
      errors.push(`${name} missing`);
    }
  }
  let graph = null;
  if (files['graph.json']) {
    try {
      graph = JSON.parse(files['graph.json']);
    } catch (error) {
      errors.push(`graph.json is not valid JSON: ${error.message}`);
    }
  }
  if (!graph || typeof graph !== 'object') {
    return { ok: false, errors, graph: null, reportLength: files['report.md']?.length || 0 };
  }
  let nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  let edges = Array.isArray(graph.edges) ? graph.edges : [];
  let ids = nodes.map((node) => node?.id);
  if (nodes.length !== 8) errors.push(`expected 8 nodes, got ${nodes.length}`);
  for (let seed of [ 'signal', 'bridge', 'garden' ]) {
    if (!ids.includes(seed)) errors.push(`missing seed ${seed}`);
  }
  if (new Set(ids).size !== ids.length) errors.push('duplicate node ids');
  let position = new Map(ids.map((id, index) => [ id, index ]));
  let parentsByNode = new Map(ids.map((id) => [ id, [] ]));
  for (let edge of edges) {
    if (!position.has(edge?.from) || !position.has(edge?.to)) {
      errors.push(`edge references unknown node: ${edge?.from} -> ${edge?.to}`);
      continue;
    }
    if (edge.from === edge.to) {
      errors.push(`self edge: ${edge.to}`);
      continue;
    }
    parentsByNode.get(edge.to).push(edge.from);
  }
  for (let node of nodes) {
    let id = node?.id;
    let listedParents = Array.isArray(node?.parents) ? node.parents : [];
    let edgeParents = parentsByNode.get(id) || [];
    let parents = [ ...new Set([ ...listedParents, ...edgeParents ]) ];
    if ([ 'signal', 'bridge', 'garden' ].includes(id)) {
      if (parents.length > 0) errors.push(`seed ${id} has parents`);
      continue;
    }
    if (parents.length < 2) errors.push(`${id} has fewer than 2 parents`);
    for (let parent of parents) {
      if (!position.has(parent)) errors.push(`${id} references unknown parent ${parent}`);
      else if (position.get(parent) >= position.get(id))
        errors.push(`${id} cites ${parent} but ${parent} is not earlier in the node order`);
    }
  }
  let reachable = new Set([ 'signal', 'bridge', 'garden' ]);
  let changed = true;
  while (changed) {
    changed = false;
    for (let edge of edges) {
      if (reachable.has(edge?.from) && !reachable.has(edge?.to)) {
        reachable.add(edge.to);
        changed = true;
      }
    }
  }
  for (let id of ids) {
    if (!reachable.has(id)) errors.push(`${id} is not reachable from a seed`);
  }
  if (!files['report.md'] || files['report.md'].trim().length < 40)
    errors.push('report.md is missing or too short');
  return {
    ok: errors.length === 0,
    errors,
    graph: { nodeCount: nodes.length, edgeCount: edges.length, ids },
    reportLength: files['report.md']?.length || 0,
  };
}

async function ensureAgent({ name, isCoordinator, model, scriptSpec }) {
  let list = await api('GET', '/api/v1/agents?limit=500&offset=0');
  let agents = list?.data?.agents || [];
  let existing = agents.find((agent) => agent.name === name);
  let scriptSource = await resolveScriptSource(scriptSpec || (isCoordinator ? 'coordinator-default' : 'worker-default'));
  let body = {
    name,
    pluginID: 'ollama-agent',
    isCoordinator,
    enabled: true,
    character: 'You are a precise lab agent. Follow your Agentic Script and the task exactly; leave real file evidence and verify before reporting.',
    config: { baseUrl: DEFAULT_OLLAMA_URL, model },
    behaviorScript: scriptSource,
  };
  if (!existing) {
    let created = await api('POST', '/api/v1/agents', body);
    let agent = created.data.agent;
    console.log(`[lab] created agent ${name} ${agent.id}`);
    return agent;
  }
  let updated = await api('PATCH', `/api/v1/agents/${existing.id}`, {
    isCoordinator,
    enabled: true,
    character: body.character,
    config: body.config,
    behaviorScript: scriptSource,
  });
  return updated.data.agent;
}

async function resetAgentScript(agent, scriptSpec, isCoordinator) {
  let scriptSource = await resolveScriptSource(scriptSpec || (isCoordinator ? 'coordinator-default' : 'worker-default'));
  let updated = await api('PATCH', `/api/v1/agents/${agent.id}`, { behaviorScript: scriptSource });
  return updated.data.agent;
}

async function resolveScriptSource(spec) {
  let value = String(spec || '').trim();
  if (value === '' || value === 'default')
    value = ROLE === 'coordinator' ? 'coordinator-default' : 'worker-default';
  if (value === 'coordinator-default' || value === 'worker-default') {
    let scripts = await api('GET', '/api/v1/agent-scripts');
    let role = value === 'coordinator-default' ? 'coordinator' : 'worker';
    let builtIn = (scripts?.data?.builtIns || []).find((entry) => entry.role === role);
    if (!builtIn?.source)
      throw new Error(`built-in ${value} script not found`);
    return builtIn.source;
  }
  return await fs.readFile(path.resolve(value), 'utf8');
}

async function getAgentState(agentID) {
  try {
    let response = await api('GET', `/api/v1/agents/${agentID}`);
    let agent = response?.data?.agent || {};
    return {
      id: agent.id,
      name: agent.name,
      isCoordinator: agent.isCoordinator === true,
      behaviorScriptPC: agent.behaviorScriptPC || null,
      behaviorScriptOrigin: agent.behaviorScriptOrigin || null,
      vision: typeof agent.vision === 'string' ? agent.vision.slice(0, 300) : '',
      mission: typeof agent.mission === 'string' ? agent.mission.slice(0, 300) : '',
    };
  } catch (error) {
    return { error: error.message };
  }
}

async function ensureAdminToken() {
  if (process.env.KIKX_LAB_TOKEN) {
    cachedToken = process.env.KIKX_LAB_TOKEN.trim();
  } else {
    cachedToken = await requestMagicToken();
  }
  let me = await api('GET', '/api/v1/auth/me');
  cachedAccount = me?.data?.user || null;
}

async function requestMagicToken() {
  let email = process.env.KIKX_ADMIN_EMAIL
    || process.env.KIKX_LOGIN_EMAIL
    || 'wegreenway@taraani.org';
  let logPath = process.env.KIKX_AUTH_MAILER_LOG_PATH || '/tmp/codex/kikx/kikx-auth.log';
  let offset = 0;
  try { offset = (await fs.stat(logPath)).size; } catch (_error) {}
  let response = await fetch(`${BASE_URL}/api/v1/auth/magic-link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  if (!response.ok)
    throw new Error(`magic-link request failed: HTTP ${response.status}`);
  let deadline = Date.now() + 5000;
  let code = '';
  while (Date.now() <= deadline && !code) {
    try {
      let handle = await fs.open(logPath, 'r');
      try {
        let stats = await handle.stat();
        if (stats.size > offset) {
          let length = stats.size - offset;
          let buffer = Buffer.alloc(length);
          await handle.read(buffer, 0, length, offset);
          let text = buffer.toString('utf8').replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '');
          let match = /\/auth\/magic-link\/verify\?code=([^"'\s,}]+)/.exec(text);
          if (match) code = decodeURIComponent(match[1]);
        }
      } finally {
        await handle.close();
      }
    } catch (_error) {}
    if (!code) await sleep(100);
  }
  if (!code)
    throw new Error(`no magic link appeared in ${logPath}`);
  let verify = await fetch(`${BASE_URL}/api/v1/auth/magic-link/verify?code=${encodeURIComponent(code)}`);
  if (!verify.ok)
    throw new Error(`magic-link verify failed: HTTP ${verify.status}`);
  let body = await verify.json();
  let token = body?.data?.token;
  if (typeof token !== 'string' || !token.trim())
    throw new Error('magic-link verify returned no token');
  return token.trim();
}

async function api(method, pathname, body = null, retry = true) {
  let headers = { Authorization: `Bearer ${cachedToken}` };
  let init = { method, headers };
  if (body != null) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response = await fetch(`${BASE_URL}${pathname}`, init);
  if (response.status === 401 && retry && !process.env.KIKX_LAB_TOKEN) {
    cachedToken = await requestMagicToken();
    return await api(method, pathname, body, false);
  }
  let text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (_error) {}
  if (!response.ok) {
    let message = parsed?.error?.message || parsed?.message || text || `HTTP ${response.status}`;
    throw new Error(`${method} ${pathname} -> HTTP ${response.status}: ${message}`);
  }
  return parsed;
}

function positiveInt(value, fallback) {
  let number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

await main();
