/**
 * An Anthropic-Messages-compatible loopback endpoint that answers each request
 * by running one headless turn of the official agy CLI. Registered in ZCode as
 * a custom provider (protocol "Anthropic Messages"), it puts the Antigravity
 * models into the model picker.
 *
 * Where the line is: agy stays the agent. The endpoint hands agy the user's
 * conversation and lets it work with its own tools, exactly as the MCP tools
 * do. It deliberately ignores the host's system prompt and tool schemas, and
 * never turns agy into a text-completion backend for another agent's tool loop
 * — that would be the "raw model proxy" Antigravity's Terms of Service §6
 * prohibit. No credentials are read and no Google endpoint is called.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EFFORTS,
  InputError,
  MODES,
  VERSION,
  briefArguments,
  classifyFailure,
  createRunState,
  defaultDataDir,
  feedRunLine,
  flag,
  intEnv,
  modeArguments,
  resolveAgyBin,
  runAgy,
  spill,
  terminateAll,
} from './agy-core.mjs';

export const SERVICE = 'agy-bridge';
export { VERSION };
// The standalone entry, as this installation reached it: reported in /health
// so a server can tell its own bridge from one left by another installation.
export const ENTRY = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
const BODY_CAP = 16 * 1024 * 1024;
const TOOL_TRAILER_SHOWN = 12;
// agy reads an oversized prompt from a file in ~46 KB pieces, so a very long
// conversation would turn every round mostly into re-reading. The oldest
// turns are left out first; the request itself always travels in full.
const TRANSCRIPT_BUDGET_CHARS = 150_000;
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const CWD_PATTERNS = [/Primary working directory:[ \t]*(.+)$/m, /(?:当前|主)?工作目录[:：][ \t]*(.+)$/m];
// What agy offers each model, read from its ACP interface
// (scripts/agy-catalog.mjs; scripts/register-zcode-provider.mjs writes the
// same levels into ZCode, so the picker only offers these).
const THOUGHT_LEVELS = new Map([
  ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-carbon', ['low', 'medium', 'high']],
  ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
  ['claude-opus-5-5', ['low', 'medium', 'high']],
  ['claude-sonnet-5-5', ['low', 'medium', 'high']],
  ['gemini-pro-orchestrator', []], // the orchestrator sets its planner's and executor's levels itself
  ['gemini-pro-orchestrator-neon', []],
  ['gemini-pro-orchestrator-argon', []],
]);
const carriesLevel = (slug) => /-(?:low|medium|high|xhigh|max)$/i.test(slug);

/** The thinking level the host's picker sent, when agy can act on it for this model. */
export function requestedEffort(slug, outputConfig) {
  const level = outputConfig?.effort;
  if (typeof level !== 'string' || !EFFORTS.includes(level)) return undefined;
  if (carriesLevel(slug)) return undefined; // the slug already is the user's choice of level
  const offered = THOUGHT_LEVELS.get(slug);
  return !offered || offered.includes(level) ? level : undefined; // a model this table does not know is left to agy to judge
}
const STATUS_BY_KIND = {
  auth: [401, 'authentication_error'],
  quota: [429, 'rate_limit_error'],
  model: [400, 'invalid_request_error'],
  account: [403, 'permission_error'],
  timeout: [504, 'api_error'],
  access: [502, 'api_error'],
  network: [502, 'api_error'],
  error: [500, 'api_error'],
};

export function bridgeConfig(env = process.env) {
  const mode = env.AGY_BRIDGE_MODE || 'plan';
  if (!MODES.includes(mode)) throw new InputError(`AGY_BRIDGE_MODE must be one of: ${MODES.join(', ')}.`);
  if (mode === 'yolo' && !flag(env.AGY_MCP_ALLOW_YOLO)) {
    throw new InputError('AGY_BRIDGE_MODE=yolo needs AGY_MCP_ALLOW_YOLO=1.');
  }
  const fallbackCwd = env.AGY_BRIDGE_CWD || os.homedir();
  if (!isDirectory(fallbackCwd)) throw new InputError(`AGY_BRIDGE_CWD is not a directory: ${fallbackCwd}`);
  return {
    host: '127.0.0.1',
    port: intEnv('AGY_BRIDGE_PORT', 18765, 1, 65535, env),
    bin: resolveAgyBin(env),
    apiKey: env.AGY_BRIDGE_API_KEY || '',
    mode,
    turnMinutes: intEnv('AGY_BRIDGE_TURN_MINUTES', 10, 1, 60, env),
    hardTimeoutGraceMs: intEnv('AGY_MCP_HARD_TIMEOUT_GRACE_MS', 90_000, -3_540_000, 3_600_000, env),
    maxConcurrent: intEnv('AGY_BRIDGE_MAX_CONCURRENT', 2, 1, 8, env),
    toolTrailer: env.AGY_BRIDGE_TOOL_TRAILER !== '0',
    transcriptChars: intEnv('AGY_BRIDGE_TRANSCRIPT_CHARS', TRANSCRIPT_BUDGET_CHARS, 0, 50_000_000, env),
    fallbackCwd,
    debug: env.AGY_MCP_DEBUG === '1',
    dataDir: defaultDataDir(env),
  };
}

class HttpError extends Error {
  constructor(status, type, message) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

// ---------------------------------------------------------------------------
// Reading the request
// ---------------------------------------------------------------------------

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_CAP) {
        reject(new HttpError(413, 'request_too_large', 'Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid_request_error', 'Request body is not valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function systemText(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) return system.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
  return '';
}

function parseMessagesRequest(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) throw new HttpError(400, 'invalid_request_error', 'messages must contain at least one message.');
  if (messages.at(-1)?.role !== 'user') {
    throw new HttpError(400, 'invalid_request_error', 'The last message must come from the user.');
  }
  return { system: systemText(body.system), messages, stream: body.stream === true };
}

/** ZCode may send "provider/model"; agy only wants the slug. */
function normaliseModel(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const slug = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(slug)) {
    throw new HttpError(400, 'invalid_request_error', `model must be an agy model slug, got "${raw}".`);
  }
  return slug;
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
  return '';
}

const clipText = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
const unquote = (value) => value.trim().replace(/^["'`]+|["'`]+$/g, '').trim();

/** Removes a file the turn is done with; agy's subprocesses can hold on to it for a moment after it exits. */
const removeFile = (file) => {
  try {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // a leftover file in the temp directory is harmless
  }
};

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/** ZCode states the session's working directory in its system prompt; that is where agy should work. */
export function detectWorkingDirectory(system) {
  for (const pattern of CWD_PATTERNS) {
    const match = pattern.exec(system);
    if (!match) continue;
    const candidate = unquote(match[1]);
    if (isDirectory(candidate)) return fs.realpathSync(candidate);
  }
  return null;
}

/**
 * ZCode 4 states the directory in per-turn <system-reminder> notes inside the
 * messages, not in the system prompt — and those notes are stripped before the
 * transcript is built, so they must be read here, from the raw turns. The
 * newest declaration wins (a mid-session move says "(was …)").
 */
const WAS_TAIL = /\s*\(was [^)]*\)\s*$/;
export function detectWorkingDirectoryFromMessages(messages) {
  let declared = null;
  for (const message of messages ?? []) {
    const text =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n')
          : '';
    if (!/Primary working directory|工作目录/.test(text)) continue;
    for (const pattern of CWD_PATTERNS) {
      for (const match of text.matchAll(new RegExp(pattern.source, 'gm'))) {
        declared = unquote(match[1]).replace(WAS_TAIL, '');
      }
    }
  }
  if (!declared || !isDirectory(declared)) return null;
  return fs.realpathSync(declared);
}

/** Notes the host injects into user turns (reminders, task notifications) are not part of the conversation. */
const stripHarnessNotes = (text) => text.replace(SYSTEM_REMINDER, '').trim();

const EXTENSION_BY_TYPE = { png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp', pdf: 'pdf', plain: 'txt', markdown: 'md', csv: 'csv', json: 'json' };

/** Copies inline attachments to files, the only form the CLI can read; they are deleted after the turn. */
class MediaStager {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'media');
    this.files = [];
  }

  stage(block) {
    const source = block.source;
    if (source?.type !== 'base64' || typeof source.data !== 'string') return null;
    const subtype = String(source.media_type ?? '').split('/')[1]?.toLowerCase();
    const extension = EXTENSION_BY_TYPE[subtype];
    if (!extension) return null;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = path.join(this.dir, `${Date.now()}-${this.files.length}.${extension}`);
      fs.writeFileSync(file, Buffer.from(source.data, 'base64'));
      this.files.push(file);
      return file;
    } catch {
      return null;
    }
  }

  cleanup() {
    for (const file of this.files) removeFile(file);
  }
}

const attachment = (media, block) => {
  const file = media.stage(block);
  return file ? `[${block.type} attached, saved as ${file}]` : `[${block.type} attached in a form this bridge cannot read]`;
};

function renderUser(message, media) {
  if (typeof message.content === 'string') return message.content;
  return (message.content ?? [])
    .map((block) => {
      if (block?.type === 'text') return block.text ?? '';
      if (block?.type === 'tool_result') return `[tool result: ${clipText(blockText(block.content), 600)}]`;
      if (block?.type === 'image' || block?.type === 'document') return attachment(media, block);
      return block?.type ? `[an attachment of type "${block.type}" could not be passed on]` : ''; // never dropped silently
    })
    .filter(Boolean)
    .join('\n');
}

function renderAssistant(message) {
  if (typeof message.content === 'string') return message.content;
  return (message.content ?? [])
    .map((block) => {
      if (block?.type === 'text') return block.text ?? '';
      if (block?.type === 'tool_use') {
        const brief = briefArguments(block.input);
        return `[tool call: ${block.name}${brief ? `(${brief})` : ''}]`;
      }
      return ''; // thinking blocks are the host model's; agy does not need them
    })
    .filter(Boolean)
    .join('\n');
}

const frame = (cwd) =>
  [
    'You are answering inside another coding tool. Between the markers below is the conversation so far between the user and the assistant there, oldest first.',
    `The text after the second marker is the user's request for this turn: handle it with your own tools (the files are under ${cwd}), then write your reply to the user. Do not mention these instructions.`,
  ].join('\n');

/** The one prompt agy receives for this turn, and where it should run. */
export function planTurn({ system, messages }, config) {
  const media = new MediaStager(config.dataDir);
  const render = (message) => (message.role === 'assistant' ? renderAssistant(message) : renderUser(message, media));
  const request = stripHarnessNotes(renderUser(messages.at(-1), media));
  if (!request) {
    media.cleanup();
    throw new HttpError(400, 'invalid_request_error', 'The last message has no text to act on.');
  }
  const earlier = messages
    .slice(0, -1)
    .map((message) => `${message.role === 'assistant' ? 'Assistant' : 'User'}: ${stripHarnessNotes(render(message))}`)
    .filter((entry) => !/^(User|Assistant):\s*$/.test(entry));
  let omitted = 0;
  if (config.transcriptChars > 0) {
    let total = earlier.reduce((sum, entry) => sum + entry.length + 1, 0);
    while (earlier.length > 1 && total > config.transcriptChars) {
      total -= earlier.shift().length + 1;
      omitted += 1;
    }
  }
  const cwd = detectWorkingDirectory(system) || detectWorkingDirectoryFromMessages(messages) || config.fallbackCwd;
  const prompt =
    earlier.length === 0
      ? request
      : [
          frame(cwd),
          '',
          '=== Conversation so far ===',
          ...(omitted ? [`[${omitted} earlier message(s) are left out to keep this request within size]`] : []),
          ...earlier,
          '=== End of conversation ===',
          '',
          "=== The user's request for this turn ===",
          request,
        ].join('\n');
  return { cwd, prompt, media };
}

// ---------------------------------------------------------------------------
// Auxiliary requests
// ---------------------------------------------------------------------------

/** Session titles are a UI label: answering them from the first message saves a whole agy turn. */
function looksLikeTitleRequest(system, messages) {
  return system.length < 3_000 && /\btitle\b|标题|会话名/i.test(system) && messages.length <= 2;
}

function titleFor(messages) {
  const firstUser = messages.find((message) => message.role === 'user');
  const line = (blockText(firstUser?.content) || '').replace(SYSTEM_REMINDER, ' ').split('\n')[0].replace(/\s+/g, ' ').trim();
  if (!line) return 'New task';
  if (line.length <= 40) return line;
  const cut = line.slice(0, 40);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 16))}…`;
}

// ---------------------------------------------------------------------------
// Deciding what to answer
// ---------------------------------------------------------------------------

const usageOf = (usage) => ({
  input_tokens: usage?.input_tokens ?? 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: usage?.cache_read_tokens ?? 0,
  output_tokens: usage?.output_tokens ?? 0,
});
const estimateTokens = (value) => Math.ceil(JSON.stringify(value).length / 4);

function toolTrailer(state) {
  if (state.tools.length === 0) return '';
  const label = (tool) =>
    `${tool.name}${tool.brief ? `(${tool.brief})` : ''}${tool.state === 'done' ? '' : ` [${tool.state === 'running' ? 'unfinished' : tool.state}]`}`;
  const shown = state.tools.slice(0, TOOL_TRAILER_SHOWN).map(label);
  return `\n\n---\nagy: ${shown.join(' · ')}${state.tools.length > TOOL_TRAILER_SHOWN ? ` · …and ${state.tools.length - TOOL_TRAILER_SHOWN} more` : ''}`;
}

/** Turns one finished agy run into either an answer or an HTTP failure. */
function judge(outcome, state, config) {
  const result = state.result;
  const partial = state.text.trimEnd();
  const failed = (kind, message) => {
    const [status, type] = STATUS_BY_KIND[kind] ?? STATUS_BY_KIND.error;
    return { ok: false, status, type, message };
  };
  const partialAnswer = (note) => ({ ok: true, text: partial, usage: result?.usage ?? state.lastUsage, note, tools: state.tools });
  if (outcome.spawnError) {
    return failed('error', `Could not start the agy CLI: ${outcome.spawnError.message}. Install the Antigravity CLI or set AGY_MCP_BIN.`);
  }
  if (outcome.hardTimedOut) {
    return partial
      ? partialAnswer(`agy was terminated after ${config.turnMinutes} min plus the grace period; the answer above is partial.`)
      : failed('timeout', `agy did not stop within ${config.turnMinutes} min plus the grace period and was terminated without producing an answer.`);
  }
  if (!result) {
    const stderr = outcome.stderr.trim().slice(-1500);
    return failed(
      'error',
      `agy exited (code ${outcome.exitCode ?? 'n/a'}${outcome.signal ? `, ${outcome.signal}` : ''}) without reporting a result.${stderr ? `\n\nagy stderr:\n${stderr}` : ''}`,
    );
  }
  if (result.status !== 'SUCCESS') {
    const failure = classifyFailure(result, outcome.stderr);
    if (failure.kind === 'timeout' && partial) return partialAnswer('agy reached its time limit; the answer above is partial.');
    return failed(
      failure.kind,
      `agy ${failure.kind === 'timeout' ? 'timed out' : 'failed'}: ${result.error || '(agy gave no error text)'}\nHint: ${failure.hint}`,
    );
  }
  const text = String(result.response ?? '').trimEnd() || partial;
  // A headless turn whose tool was auto-denied ends with SUCCESS and no text; the only clue is agy's stderr notice.
  if (text === '' && outcome.stderr.trim()) {
    return {
      ok: true,
      text: `(agy produced no answer text)\n\nagy stderr:\n${outcome.stderr.trim().slice(-2000)}`,
      usage: result.usage ?? state.lastUsage,
      tools: state.tools,
    };
  }
  return { ok: true, text, usage: result.usage ?? state.lastUsage, tools: state.tools };
}

// ---------------------------------------------------------------------------
// Writing the response
// ---------------------------------------------------------------------------

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendError(res, error) {
  if (res.headersSent) return res.end();
  sendJson(res, error.status ?? 500, { type: 'error', error: { type: error.type ?? 'api_error', message: error.message } });
}

const messageId = () => `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

function messageJson(model, text, usage) {
  return {
    id: messageId(),
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
}

function openSse(res, model, inputTokens) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();
  const event = (type, data) => {
    if (!res.writableEnded) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  };
  const id = messageId();
  const usage = { input_tokens: inputTokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
  event('message_start', {
    message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  return {
    event,
    text: (text) => event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
    finish(outputTokens, cacheReadTokens = 0) {
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens, cache_read_input_tokens: cacheReadTokens } });
      event('message_stop', {});
      res.end();
    },
    fail(type, message) {
      event('error', { error: { type, message } });
      res.end();
    },
  };
}

/** Batches agy's small text deltas so the stream stays readable without flooding the client. */
function batched(send) {
  let pending = '';
  let timer = null;
  const flush = () => {
    timer = null;
    if (!pending) return;
    send(pending);
    pending = '';
  };
  return {
    push(text) {
      pending += text;
      if (pending.length > 4_096) {
        clearTimeout(timer);
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, 50);
      }
    },
    end() {
      clearTimeout(timer);
      flush();
    },
  };
}

// ---------------------------------------------------------------------------
// The endpoint
// ---------------------------------------------------------------------------

class ModelCatalog {
  constructor(config) {
    this.config = config;
    this.listed = null;
    this.checkedAt = 0;
  }

  /** The slugs `agy models` reports, or null when the CLI could not answer (then any slug is accepted). */
  async list() {
    if (this.listed && Date.now() - this.checkedAt < 10 * 60_000) return this.listed;
    const outcome = await runAgy(this.config.bin, ['models'], { cwd: os.tmpdir(), hardTimeoutMs: 60_000, collect: true });
    const slugs = outcome.stdout
      .split(/\r?\n/)
      .map((line) => /^(\S+)\t/.exec(line.trimEnd())?.[1])
      .filter(Boolean);
    if (outcome.exitCode === 0 && slugs.length > 0) {
      this.listed = slugs;
      this.checkedAt = Date.now();
    }
    return this.listed;
  }
}

function createLogger(config) {
  const file = path.join(config.dataDir, 'bridge.log');
  const write = (line) => {
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
        const kept = fs.readFileSync(file, 'utf8').slice(-256 * 1024);
        fs.writeFileSync(file, `--- log truncated ---\n${kept.slice(kept.indexOf('\n') + 1)}`);
      }
      fs.appendFileSync(file, `${line}\n`);
    } catch {
      // logging must never break a turn
    }
    if (config.debug || process.stderr.isTTY) console.error(line);
  };
  return {
    note: (message) => write(`${new Date().toISOString()} ${message}`),
    request: (structure) => {
      try {
        fs.mkdirSync(config.dataDir, { recursive: true });
        fs.writeFileSync(path.join(config.dataDir, 'last-request.json'), JSON.stringify(structure, null, 1));
      } catch {
        // diagnostic only
      }
    },
  };
}

/** Shape of the request without its content: enough to adapt to what the host sends. */
function describeRequest(req, body) {
  const headers = Object.fromEntries(
    Object.entries(req.headers).filter(([name]) => !/authorization|x-api-key/.test(name)),
  );
  const describe = (message) => ({
    role: message.role,
    blocks: typeof message.content === 'string' ? 'string' : (message.content ?? []).map((block) => block?.type ?? typeof block),
    chars: JSON.stringify(message.content ?? '').length,
    head: typeof message.content === 'string' ? message.content.slice(0, 160) : (message.content ?? []).find((block) => block?.type === 'text')?.text?.slice(0, 160),
  });
  return {
    at: new Date().toISOString(),
    method: req.method,
    path: req.url,
    headers,
    topLevelKeys: Object.keys(body ?? {}),
    model: body?.model,
    stream: body?.stream,
    max_tokens: body?.max_tokens,
    tools: (body?.tools ?? []).length,
    toolNames: (body?.tools ?? []).slice(0, 8).map((tool) => tool?.name),
    system: { shape: typeof body?.system, chars: systemText(body?.system).length, head: systemText(body?.system).slice(0, 600) },
    thinking: body?.thinking,
    output_config: body?.output_config,
    metadataKeys: body?.metadata && typeof body.metadata === 'object' ? Object.keys(body.metadata) : null,
    messages: (body?.messages ?? []).map(describe),
  };
}

export function createBridge(config) {
  const log = createLogger(config);
  const models = new ModelCatalog(config);
  let inFlight = 0;

  const handle = async (req, res) => {
    const route = `${req.method} ${(req.url ?? '').split('?')[0].replace(/\/+$/, '')}`;
    if (route === 'GET /health') {
      sendJson(res, 200, { service: SERVICE, version: VERSION, entry: ENTRY, pid: process.pid, busy: inFlight });
      return;
    }
    if (config.apiKey && req.headers['x-api-key'] !== config.apiKey && req.headers.authorization !== `Bearer ${config.apiKey}`) {
      throw new HttpError(401, 'authentication_error', 'Invalid API key.');
    }
    if (route === 'POST /shutdown') {
      // A server from another installation asked this bridge to make room (lib/supervisor.mjs).
      sendJson(res, 200, { service: SERVICE, stopping: true });
      setImmediate(() => server.shutdown());
      return;
    }
    if (route === 'GET /v1/models' || route === 'GET /models') {
      const slugs = (await models.list()) ?? [];
      sendJson(res, 200, { data: slugs.map((id) => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' })), has_more: false });
      return;
    }
    if (route === 'POST /v1/messages/count_tokens' || route === 'POST /messages/count_tokens') {
      const body = await readJson(req);
      sendJson(res, 200, { input_tokens: estimateTokens({ system: body.system, messages: body.messages }) });
      return;
    }
    if (route === 'POST /v1/messages' || route === 'POST /messages') {
      await handleMessages(req, res);
      return;
    }
    throw new HttpError(404, 'not_found_error', `No such route: ${route}`);
  };

  async function handleMessages(req, res) {
    const started = Date.now();
    const body = await readJson(req);
    const request = parseMessagesRequest(body);
    const model = normaliseModel(body.model);
    // agy itself rejects an unknown slug with the list of valid ones, so the
    // model is not checked against `agy models` here: that would cost the
    // first request of every ten minutes an extra CLI start.
    log.request(describeRequest(req, body));
    const outcome = (status, note = '') => log.note(`turn ${model} stream=${request.stream ? 1 : 0} msgs=${request.messages.length} -> ${status} ${((Date.now() - started) / 1000).toFixed(1)}s ${note}`.trimEnd());

    if (looksLikeTitleRequest(request.system, request.messages)) {
      const text = titleFor(request.messages);
      const usage = { input_tokens: estimateTokens(body), cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: estimateTokens(text) };
      if (request.stream) {
        const sse = openSse(res, model, usage.input_tokens);
        sse.text(text);
        sse.finish(usage.output_tokens);
      } else {
        sendJson(res, 200, messageJson(model, text, usage));
      }
      outcome(200, 'title');
      return;
    }
    if (inFlight >= config.maxConcurrent) {
      throw new HttpError(529, 'overloaded_error', `agy-bridge is already running ${inFlight} turn(s) (limit ${config.maxConcurrent}). Retry shortly.`);
    }

    const plan = planTurn(request, config);
    // The picker sends the chosen thinking level as output_config.effort
    // (lib/register.mjs writes that mapping); it becomes --effort for the
    // models agy offers it for. Without one agy applies the model's default level.
    const effort = requestedEffort(model, body.output_config);
    const argv = [
      '--output-format',
      'stream-json',
      ...modeArguments(config.mode),
      '--print-timeout',
      `${config.turnMinutes}m`,
      '--disable-slash-commands',
      '--model',
      model,
      ...(effort ? ['--effort', effort] : []),
    ];
    // Flags first, the prompt last: agy accepts them in any order, but this one always works.
    const spilled = spill(plan.prompt, path.join(config.dataDir, 'prompts'), 'prompt');
    if (spilled) argv.push('--add-dir', spilled.dir);
    if (plan.media.files.length > 0) argv.push('--add-dir', plan.media.dir);
    argv.push(
      '-p',
      spilled
        ? `The request for this turn is too long to pass on the command line, so it was saved as a file. Read ${spilled.file} in full first and treat its entire contents as the user's message for this turn.`
        : plan.prompt,
    );

    const controller = new AbortController();
    let wentAway = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        wentAway = true; // the host gave up; stop agy so it does not keep spending quota
        controller.abort();
      }
    });
    const sse = request.stream ? openSse(res, model, estimateTokens(body)) : null;
    const pings = sse ? setInterval(() => sse.event('ping', {}), 15_000) : null;
    const deltas = sse ? batched(sse.text) : null;
    const state = createRunState();
    inFlight += 1;
    try {
      const run = await runAgy(config.bin, argv, {
        cwd: plan.cwd,
        signal: controller.signal,
        hardTimeoutMs: config.turnMinutes * 60_000 + config.hardTimeoutGraceMs,
        onStdoutLine: (line) => {
          const before = state.text.length;
          feedRunLine(state, line);
          if (state.text.length > before) deltas?.push(state.text.slice(before));
        },
      });
      if (deltas) deltas.end();
      if (wentAway) return outcome(499, 'client went away');
      const verdict = judge(run, state, config);
      if (!verdict.ok) {
        if (sse) sse.fail(verdict.type, verdict.message);
        else sendError(res, new HttpError(verdict.status, verdict.type, verdict.message));
        return outcome(verdict.status);
      }
      const usage = usageOf(verdict.usage);
      const text = `${verdict.text}${verdict.note ? `\n\n[${verdict.note}]` : ''}${config.toolTrailer ? toolTrailer(state) : ''}`;
      if (sse) {
        // agy's own words are already streamed; what remains is the note and the
        // tool trailer, aligned past the line breaks the last deltas carried.
        // When nothing was streamed at all (e.g. an auto-denied empty turn whose
        // stderr notice was synthesized in judge()), send the whole text now.
        const streamed = state.text;
        const trailing = streamed.length - streamed.trimEnd().length;
        const tail =
          streamed === ''
            ? text
            : streamed.trimEnd() === verdict.text
              ? text.slice(verdict.text.length + trailing)
              : text.slice(verdict.text.length);
        if (tail) deltas.push(tail);
        deltas.end(); // flushed now: the closing events must not overtake it
        sse.finish(usage.output_tokens || estimateTokens(text), usage.cache_read_input_tokens);
      } else {
        sendJson(res, 200, messageJson(model, text, { ...usage, input_tokens: usage.input_tokens || estimateTokens(body) }));
      }
      outcome(200, `out=${text.length} chars in=${usage.input_tokens} cache=${usage.cache_read_input_tokens} tools=${state.tools.length} cwd=${plan.cwd}`);
    } finally {
      if (pings) clearInterval(pings);
      inFlight -= 1;
      plan.media.cleanup();
      if (spilled) removeFile(spilled.file);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!(error instanceof HttpError)) log.note(`request failed: ${error?.stack ?? error}`);
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      sendError(res, error instanceof HttpError ? error : new HttpError(500, 'api_error', `agy-bridge internal error: ${error?.message ?? error}`));
    });
  });
  // A turn can take many minutes and streams nothing while agy starts up.
  server.requestTimeout = 0;
  server.headersTimeout = 120_000;
  server.keepAliveTimeout = 75_000;
  /** Stops listening, ends any run still in progress, then calls `onClosed` once the sockets are gone. */
  server.shutdown = () => {
    terminateAll();
    server.closeAllConnections();
    server.close(() => config.onClosed?.());
  };
  return server;
}

export { terminateAll };
