#!/usr/bin/env node
/**
 * The official Google Antigravity CLI (`agy`) inside ZCode, as a plugin with
 * two entry points:
 *
 *   server.mjs  the plugin's MCP stdio server: agy as four tools (this file)
 *   bridge.mjs  an Anthropic-Messages loopback endpoint that makes the
 *                Antigravity models appear in ZCode's model picker
 *
 * Both only ever spawn the locally installed, unmodified `agy` binary through
 * its supported headless interface. Neither reads or stores OAuth tokens, calls
 * a Google endpoint itself, pools or rotates accounts, or touches agy's
 * settings, telemetry or updater. That is the usage Google Antigravity's Terms
 * of Service §6 explicitly permit: "running the unmodified Antigravity harness
 * through its supported interfaces — calling it as a tool or subagent from
 * another harness, using the Antigravity CLI in headless mode".
 *
 * Node >= 18, no dependencies. ZCode starts this server with the settings from
 * the plugin's manifest in the environment; the rest is environment variables
 * too (see README.md).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  EFFORTS,
  InputError,
  MAX_TIMEOUT_MINUTES,
  MODES,
  VERSION,
  classifyFailure,
  clip,
  createRunState,
  defaultCwd,
  feedRunLine,
  flag,
  intEnv,
  modeArguments,
  number,
  requireString,
  resolveAgyBin,
  resolveDirectory,
  runAgy,
  spill,
  structuredError,
  terminateAll,
} from './lib/agy-core.mjs';
import { PROVIDER_NAME, formatRegistration, registerProvider } from './lib/register.mjs';
import { DEFAULT_PORT, keepBridgeUp } from './lib/supervisor.mjs';

const SERVER_NAME = 'agy-mcp';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TOOLS_SHOWN = 30;

const config = {
  bin: resolveAgyBin(process.env),
  allowYolo: flag(process.env.AGY_MCP_ALLOW_YOLO),
  maxConcurrent: intEnv('AGY_MCP_MAX_CONCURRENT', 2, 1, 8),
  defaultTimeoutMinutes: intEnv('AGY_MCP_DEFAULT_TIMEOUT_MINUTES', 15, 1, MAX_TIMEOUT_MINUTES),
  hardTimeoutGraceMs: intEnv('AGY_MCP_HARD_TIMEOUT_GRACE_MS', 90_000, -3_540_000, 3_600_000),
  maxOutputChars: intEnv('AGY_MCP_MAX_OUTPUT_CHARS', 60_000, 2_000, 10_000_000),
  debug: process.env.AGY_MCP_DEBUG === '1',
  allowedRoots: (process.env.AGY_MCP_ALLOWED_ROOTS || '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean),
  bootstrapBridge: process.env.AGY_MCP_BOOTSTRAP_BRIDGE !== '0',
  bridgePort: intEnv('AGY_BRIDGE_PORT', DEFAULT_PORT, 1, 65535),
  defaultCwd: defaultCwd(process.env),
};

// ---------------------------------------------------------------------------
// JSON-RPC plumbing
// ---------------------------------------------------------------------------

const log = (...parts) => {
  if (config.debug) console.error(`[${SERVER_NAME}]`, ...parts);
};
const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const succeed = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message, data) =>
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
// A closed pipe must not take the server down with it.
process.stdout.on('error', () => {});

const text = (value) => ({ type: 'text', text: String(value) });
const ok = (body) => ({ content: [text(body)] });
const problem = (body) => ({ content: [text(body)], isError: true });

const inFlight = new Map(); // request id -> { controller, cancelled, progressToken }
let activeRuns = 0;

async function handle(message) {
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === 'notifications/cancelled') cancelRequest(params?.requestId);
    return; // `initialized`, `roots/list_changed`, ... need no reply
  }
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      succeed(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: VERSION },
        instructions: [
          'These tools run the official Google Antigravity CLI (agy) headlessly on this machine.',
          'agy_run executes one task per call and typically takes 1–5 minutes (cold start ≈ 10 s).',
          `Pass cwd explicitly whenever the task concerns a specific project; the default is ${config.defaultCwd}.`,
          'The default mode "plan" is read-only: agy can read and search, but its edits and shell commands are denied.',
          'Use "accept-edits" only when agy should modify files, and describe tasks by pointing at files rather than pasting large contents.',
          'agy_register is only for when the user asks to put the Antigravity models into the model picker, or to take them out.',
        ].join('\n'),
      });
      return;
    }
    case 'ping':
      succeed(id, {});
      return;
    case 'tools/list':
      succeed(id, { tools: TOOLS });
      return;
    case 'tools/call': {
      const name = params?.name;
      if (!TOOLS.some((tool) => tool.name === name)) {
        fail(id, -32602, `Unknown tool: ${name}`);
        return;
      }
      const entry = {
        controller: new AbortController(),
        cancelled: false,
        progressToken: params?._meta?.progressToken,
      };
      inFlight.set(id, entry);
      try {
        const result = await callTool(name, params?.arguments ?? {}, entry);
        if (!entry.cancelled) succeed(id, result); // a cancelled request gets no response
      } finally {
        inFlight.delete(id);
      }
      return;
    }
    default:
      fail(id, -32601, `Method not found: ${method}`);
  }
}

function cancelRequest(requestId) {
  const entry = inFlight.get(requestId);
  if (!entry) return;
  entry.cancelled = true;
  log(`cancelling request ${requestId}`);
  entry.controller.abort(); // terminates the agy process tree through runAgy's abort hook
}

async function callTool(name, args, entry) {
  const signal = entry.controller.signal;
  try {
    if (name === 'agy_run') return await toolRun(args, signal, entry.progressToken);
    if (name === 'agy_models') return await toolModels(signal);
    if (name === 'agy_register') return await toolRegister(args, signal);
    return await toolUsage(signal);
  } catch (error) {
    if (entry.cancelled) return problem('Cancelled.');
    if (error instanceof InputError) return problem(error.message);
    log('tool failure', error);
    return problem(`agy-mcp internal error: ${error?.message ?? error}`);
  }
}

// ---------------------------------------------------------------------------
// agy_run
// ---------------------------------------------------------------------------

const given = (value) => value !== undefined && value !== null && value !== '';
const tempDir = path.join(os.tmpdir(), SERVER_NAME);

async function toolRun(args, signal, progressToken) {
  const prompt = requireString(args.prompt, 'prompt');
  const mode = args.mode ?? 'plan';
  if (!MODES.includes(mode)) throw new InputError(`mode must be one of: ${MODES.join(', ')}.`);
  if (mode === 'yolo' && !config.allowYolo) {
    throw new InputError(
      'mode "yolo" is disabled on this server (the operator can allow it with AGY_MCP_ALLOW_YOLO=1). Use "plan" or "accept-edits".',
    );
  }
  let model;
  if (given(args.model)) model = requireString(args.model, 'model');
  let effort;
  if (given(args.effort)) {
    if (!EFFORTS.includes(args.effort)) throw new InputError(`effort must be one of: ${EFFORTS.join(', ')}.`);
    effort = args.effort;
  }
  // A slug that already carries an effort level cannot be combined with --effort.
  if (model && effort) model = model.replace(/-(?:low|medium|high|xhigh|max)$/, '');
  const timeoutMinutes = args.timeout_minutes ?? config.defaultTimeoutMinutes;
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > MAX_TIMEOUT_MINUTES) {
    throw new InputError(`timeout_minutes must be an integer from 1 to ${MAX_TIMEOUT_MINUTES}.`);
  }
  const cwd = given(args.cwd) ? resolveDirectory(args.cwd, 'cwd', config.allowedRoots) : config.defaultCwd;
  const requestedDirs = args.add_dirs === undefined ? [] : Array.isArray(args.add_dirs) ? args.add_dirs : [args.add_dirs];
  const addDirs = requestedDirs.map((dir) => resolveDirectory(dir, 'add_dirs', config.allowedRoots));
  const conversationId = args.conversation_id ?? null;
  if (conversationId !== null && (typeof conversationId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(conversationId))) {
    throw new InputError('conversation_id must be the id returned by a previous agy_run.');
  }
  if (activeRuns >= config.maxConcurrent) {
    throw new InputError(
      `agy is busy: ${activeRuns} run(s) already in progress (limit ${config.maxConcurrent}). Wait for them to finish, then retry.`,
    );
  }

  const argv = ['--output-format', 'stream-json', ...modeArguments(mode), '--print-timeout', `${timeoutMinutes}m`, '--disable-slash-commands'];
  if (model) argv.push('--model', model);
  if (effort) argv.push('--effort', effort);
  for (const dir of addDirs) argv.push('--add-dir', dir);
  if (conversationId) argv.push('--conversation', conversationId);
  // Flags first, the prompt last: agy accepts them in any order, but this one always works.
  const spilled = spill(prompt, path.join(tempDir, 'prompts'), 'prompt');
  if (spilled) argv.push('--add-dir', spilled.dir);
  argv.push(
    '-p',
    spilled
      ? `The request for this turn is too long to pass on the command line, so it was saved as a file. Read ${spilled.file} in full first and treat its entire contents as the user's message for this turn.`
      : prompt,
  );

  const state = createRunState();
  const startedAt = Date.now();
  // Progress numbers only have to increase; the elapsed time travels in the message.
  const progress = progressToken === undefined
    ? null
    : (() => {
        let seq = 0;
        return (message) =>
          notify('notifications/progress', {
            progressToken,
            progress: ++seq,
            message: `${Math.round((Date.now() - startedAt) / 1000)}s · ${message}`,
          });
      })();
  const heartbeat = progress
    ? setInterval(() => progress(`still running; ${state.tools.length} tool call(s) so far`), 30_000)
    : null;

  activeRuns += 1;
  try {
    log('agy_run', mode, model ?? 'default model', cwd);
    const outcome = await runAgy(config.bin, argv, {
      cwd,
      signal,
      hardTimeoutMs: timeoutMinutes * 60_000 + config.hardTimeoutGraceMs,
      onStdoutLine: (line) => feedRunLine(state, line, progress),
    });
    return formatRunOutcome(outcome, state, { model, effort, mode, cwd, timeoutMinutes });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    activeRuns -= 1;
    if (spilled) fs.rmSync(spilled.file, { force: true });
  }
}

const clipToLimit = (body) => clip(body, config.maxOutputChars, tempDir);

function toolLines(state) {
  if (state.tools.length === 0) return [];
  const label = (tool) =>
    `${tool.name}${tool.brief ? `(${tool.brief})` : ''}${tool.state === 'done' ? '' : ` [${tool.state === 'running' ? 'unfinished' : tool.state}]`}`;
  const shown = state.tools.slice(0, TOOLS_SHOWN).map(label);
  const lines = [`tools: ${shown.join(' · ')}${state.tools.length > TOOLS_SHOWN ? ` · …and ${state.tools.length - TOOLS_SHOWN} more` : ''}`];
  const denied = state.tools.filter((tool) => tool.state === 'denied').length;
  if (denied > 0) {
    lines.push(
      `note: ${denied} tool call(s) were denied by the permission mode. Pass add_dirs for reads outside cwd, or rerun with mode "accept-edits" (file edits) or "yolo" (shell too) only if that is intended.`,
    );
  }
  return lines;
}

function formatRunOutcome(outcome, state, meta) {
  if (outcome.spawnError) {
    return problem(
      `Could not start the agy CLI: ${outcome.spawnError.message}. Install the Antigravity CLI and sign in once by running \`agy\` in a terminal, or point AGY_MCP_BIN (the plugin setting "agyPath") at its executable.`,
    );
  }
  const partial = state.text.trim();
  const partialBlock = (what) => (partial ? `\n\nPartial output produced before the ${what}:\n${clipToLimit(partial)}` : '');
  const agyError = structuredError(outcome.stderr);
  const result = state.result;
  const conversationLine = (result?.conversation_id || state.conversationId) &&
    `conversation_id: ${result?.conversation_id || state.conversationId}`;

  if (outcome.hardTimedOut) {
    return problem(
      `agy did not stop within ${meta.timeoutMinutes} min plus the grace period and was terminated.${partialBlock('termination')}`,
    );
  }
  if (!result) {
    return problem(
      `agy exited (code ${outcome.exitCode ?? 'n/a'}${outcome.signal ? `, ${outcome.signal}` : ''}) without reporting a result.` +
        (outcome.stderr.trim() ? `\n\nagy stderr:\n${outcome.stderr.trim().slice(-2000)}` : '') +
        partialBlock('exit'),
    );
  }
  if (result.status !== 'SUCCESS') {
    const failure = classifyFailure(result, outcome.stderr);
    return problem(
      [
        `agy ${failure.kind === 'timeout' ? 'timed out' : 'failed'}: ${result.error || '(agy gave no error text)'}`,
        `Hint: ${failure.hint}`,
        agyError ? `agy status: ${agyError}` : '',
        conversationLine ? `${conversationLine} (pass it as conversation_id to continue)` : '',
        partial ? `\nPartial output produced before the ${failure.kind === 'timeout' ? 'timeout' : 'error'}:\n${clipToLimit(partial)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  const usage = result.usage ?? state.lastUsage ?? {};
  const footer = [
    `agy · model ${meta.model ?? '(account default)'}${meta.effort ? ` · effort ${meta.effort}` : ''} · mode ${meta.mode} · ${Math.round(result.duration_seconds ?? 0)}s · tokens in ${number(usage.input_tokens)} / out ${number(usage.output_tokens)} (thinking ${number(usage.thinking_tokens)}) / cache read ${number(usage.cache_read_tokens)}`,
    `conversation_id: ${result.conversation_id || state.conversationId || '(none)'} (pass it as conversation_id to continue)`,
    `cwd: ${meta.cwd}`,
    ...toolLines(state),
  ];
  const answer = String(result.response ?? '').trimEnd();
  // A headless turn whose tool was auto-denied ends with SUCCESS and no text; the only clue is agy's stderr notice.
  const body = answer
    ? [clipToLimit(answer)]
    : outcome.stderr.trim()
      ? ['(agy produced no answer text)', 'agy stderr:', outcome.stderr.trim().slice(-2000)]
      : [''];
  return ok([...body, '', '---', ...footer].join('\n'));
}

// ---------------------------------------------------------------------------
// agy_models / agy_usage
// ---------------------------------------------------------------------------

const notStarted = (error) =>
  problem(
    `Could not start the agy CLI: ${error.message}. Install the Antigravity CLI and sign in once by running \`agy\` in a terminal, or point AGY_MCP_BIN (the plugin setting "agyPath") at its executable.`,
  );

async function toolModels(signal) {
  const common = { cwd: os.tmpdir(), signal };
  const version = await runAgy(config.bin, ['--version'], { ...common, hardTimeoutMs: 15_000, collect: true });
  if (version.spawnError) return notStarted(version.spawnError);
  const models = await runAgy(config.bin, ['models'], { ...common, hardTimeoutMs: 60_000, collect: true });
  const rows = models.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => /^\S+\t/.test(line))
    .map((line) => line.replace(/\t+/g, '   '));
  if (models.exitCode !== 0 || rows.length === 0) {
    return problem(`agy models did not return a model table (exit code ${models.exitCode ?? 'n/a'}).${models.stderr.trim() ? `\n\nagy stderr:\n${models.stderr.trim().slice(-2000)}` : ''}`);
  }
  return ok(
    [
      `agy ${version.stdout.trim() || 'version unknown'} — models available to the signed-in account:`,
      '',
      ...rows,
      '',
      'Pass a slug as `model` to agy_run (omit it for the account default). Slugs ending in -low/-medium/-high/-xhigh/-max already include an effort level; agy_run strips that suffix when you also pass `effort`.',
    ].join('\n'),
  );
}

async function toolUsage(signal) {
  const outcome = await runAgy(config.bin, ['-p', '/usage'], { cwd: os.tmpdir(), signal, hardTimeoutMs: 90_000, collect: true });
  if (outcome.spawnError) return notStarted(outcome.spawnError);
  const body = outcome.stdout.trim();
  if (outcome.exitCode !== 0 || !body) {
    return problem(`agy -p /usage did not return the quota (exit code ${outcome.exitCode ?? 'n/a'}).${outcome.stderr.trim() ? `\n\nagy stderr:\n${outcome.stderr.trim().slice(-2000)}` : ''}`);
  }
  return ok(`Antigravity quota for the signed-in account, as reported by \`agy -p /usage\`:\n\n${body}`);
}

// ---------------------------------------------------------------------------
// agy_register
// ---------------------------------------------------------------------------

async function toolRegister(args, signal) {
  for (const name of ['apply', 'remove']) {
    if (args[name] !== undefined && typeof args[name] !== 'boolean') throw new InputError(`${name} must be true or false.`);
  }
  const result = await registerProvider({
    apply: args.apply === true,
    remove: args.remove === true,
    port: config.bridgePort,
    env: process.env,
    log,
    signal,
    settleMs: intEnv('AGY_CATALOG_SETTLE_MS', 4_000, 100, 60_000),
  });
  const report = formatRegistration(result);
  return result.apply && result.untouched === false ? problem(report) : ok(report);
}

// ---------------------------------------------------------------------------
// Tool catalogue
// ---------------------------------------------------------------------------

const NOT_FOUND_HINT =
  'If agy is not found, install the Google Antigravity CLI and sign in once by running `agy` in a terminal.';

const TOOLS = [
  {
    name: 'agy_run',
    title: 'Run a task with the Antigravity agent',
    description: [
      'Run one task through the official Google Antigravity agent (`agy -p`, headless) and return its final answer.',
      'The agent works on its own in `cwd` with its own tools (reading and searching files, editing when the mode allows it), so it is best for a second opinion, code review, planning, debugging analysis, or research that benefits from the models of the signed-in Antigravity account.',
      'Each call is a fresh conversation unless `conversation_id` continues an earlier one. A call typically takes 1–5 minutes.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The task for the Antigravity agent. Be specific, and refer to files by path rather than pasting large contents.',
        },
        cwd: {
          type: 'string',
          description: "Working directory for the agent. Defaults to the MCP server's own working directory. Must be an existing directory.",
        },
        mode: {
          type: 'string',
          enum: MODES,
          description: [
            'plan (default): read-only analysis; file edits and shell commands are denied.',
            'accept-edits: file edits are approved automatically, other permission requests are denied.',
            'auto: agy decides which tools are safe to approve.',
            'yolo: everything is approved, including shell commands; the operator must allow it with AGY_MCP_ALLOW_YOLO=1.',
          ].join(' '),
        },
        model: {
          type: 'string',
          description: 'Model slug from agy_models, for example gemini-4-hydrogen-high or claude-sonnet-5-5. Omit for the account default.',
        },
        effort: {
          type: 'string',
          enum: EFFORTS,
          description: 'Reasoning effort, for models that accept it. Leave it out when the slug already ends in an effort level.',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra directories the agent may read outside `cwd` (passed to agy as --add-dir).',
        },
        conversation_id: {
          type: 'string',
          description: 'Continue a previous Antigravity conversation; agy_run returns the id of each conversation it starts.',
        },
        timeout_minutes: {
          type: 'number',
          description: `Upper bound for the turn. Default ${config.defaultTimeoutMinutes}, maximum ${MAX_TIMEOUT_MINUTES}. agy returns the partial answer when the limit is reached.`,
        },
      },
      required: ['prompt'],
    },
    annotations: { title: 'Run a task with the Antigravity agent', openWorldHint: true },
  },
  {
    name: 'agy_models',
    title: 'List Antigravity models',
    description: `List the models available to the signed-in Antigravity account (\`agy models\`). ${NOT_FOUND_HINT}`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'List Antigravity models', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agy_usage',
    title: 'Show Antigravity quota',
    description: `Show the remaining Antigravity quota of the signed-in account (\`agy -p /usage\`). ${NOT_FOUND_HINT}`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Show Antigravity quota', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'agy_register',
    title: 'Register the Antigravity models in the model picker',
    description: [
      `Put the Antigravity models into ZCode's model picker as the provider "${PROVIDER_NAME}", each with the context window and thinking levels agy itself reports for it.`,
      "Asks agy through its ACP interface (no quota), then edits ZCode's model registry (~/.zcode/v2/provider_config.json): backed up first, written atomically, and read back to prove that every other provider is untouched.",
      'Without `apply` it only reports what would change; `remove` takes the registration out instead.',
      'Call it only when the user asks to add the Antigravity models to the model picker or to remove them from it — not to answer a question with them.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        apply: { type: 'boolean', description: 'Write the change. Without it the call is a dry run that changes nothing.' },
        remove: { type: 'boolean', description: 'Take the registration out of the model picker instead of adding or refreshing it.' },
      },
    },
    annotations: { title: 'Register the Antigravity models in the model picker', readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  },
];

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

const stopBridgeWatch = config.bootstrapBridge ? keepBridgeUp({ port: config.bridgePort, log }) : null;
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  await stopBridgeWatch?.();
  terminateAll();
  // Exit only over settled handles: process.exit() while one is still closing aborts on Windows.
  setTimeout(() => process.exit(0), inFlight.size > 0 ? 1_500 : 50).unref();
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message?.jsonrpc !== '2.0') return;
  handle(message).catch((error) => {
    log('handler failed', error);
    if (message.id !== undefined && !inFlight.get(message.id)?.cancelled) {
      fail(message.id, -32603, `Internal error: ${error?.message ?? error}`);
    }
  });
});
lines.on('close', () => shutdown().catch((error) => log('shutdown failed', error)));
process.on('SIGTERM', () => shutdown().catch((error) => log('shutdown failed', error)));
process.on('SIGINT', () => shutdown().catch((error) => log('shutdown failed', error)));
process.on('unhandledRejection', (error) => log('unhandled rejection', error));

console.error(`[${SERVER_NAME}] v${VERSION} ready (agy: ${config.bin}, default cwd: ${config.defaultCwd})`);
