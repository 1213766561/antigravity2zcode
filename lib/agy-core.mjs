/**
 * Shared by server.mjs (MCP tools) and bridge.mjs (Anthropic-compatible
 * endpoint): running the official agy CLI and reading its stream-json output.
 *
 * Nothing here reads credentials or talks to Google. agy is spawned unmodified
 * and stays the only process that does.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const VERSION = '0.5.1';
export const STDERR_CAP = 64 * 1024;
export const STDOUT_CAP = 2 * 1024 * 1024;
export const MAX_TIMEOUT_MINUTES = 60;
export const MODES = ['plan', 'accept-edits', 'auto', 'yolo'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Windows caps a command line at 32,767 characters.
export const MAX_INLINE_PROMPT_CHARS = 20_000;
// agy runs behind lib/agy-launcher.mjs, which ends it when this process goes away.
export const LAUNCHER = fileURLToPath(new URL('./agy-launcher.mjs', import.meta.url));
const SPAWN_ERROR = /^AGY_MCP_SPAWN_ERROR: (.+)$/m;

export function intEnv(name, fallback, min, max, env = process.env) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** Bad input: reported to the caller as an error it can correct. */
export class InputError extends Error {}

export function requireString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new InputError(`${name} must be a non-empty string.`);
  return value;
}

export function childEnvironment() {
  const env = { ...process.env };
  // Print mode cannot answer a sign-in prompt. Without these, a lapsed sign-in
  // can make agy open a browser and block for about a minute before failing.
  if (env.CI === undefined) env.CI = '1';
  if (env.BROWSER === undefined) env.BROWSER = 'none';
  return env;
}

/** The values that switch an option on, in an environment variable or a plugin setting. */
export const flag = (value) => value === '1' || value === 'true';

/**
 * The executable agy is run with: AGY_MCP_BIN when it names one, else `agy`
 * from the PATH, else the CLI's own install location on Windows (where the
 * installer also puts it on the user's PATH). An explicit path is taken as
 * given; a wrong one is reported when agy is started.
 */
export function resolveAgyBin(env = process.env, { platform = process.platform, exists = fs.existsSync } = {}) {
  const given = (env.AGY_MCP_BIN ?? '').trim();
  if (given) return given;
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const folders = (env.PATH ?? env.Path ?? '')
    .split(windows ? ';' : ':')
    .map((folder) => folder.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  if (folders.some((folder) => exists(paths.join(folder, windows ? 'agy.exe' : 'agy')))) return 'agy';
  if (windows && env.LOCALAPPDATA && exists(paths.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'))) {
    return paths.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
  }
  return 'agy';
}

/** Where the bridge keeps its log, the shape of the last request and its temporary files. */
export function defaultDataDir(env = process.env) {
  const given = (env.AGY_BRIDGE_DATA_DIR ?? '').trim();
  if (given) return given;
  // ZCode gives every plugin a data directory and names it when it starts the MCP server.
  const pluginData = (env.ZCODE_PLUGIN_DATA || env.CLAUDE_PLUGIN_DATA || '').trim();
  return pluginData ? path.join(pluginData, 'bridge') : path.join(os.tmpdir(), 'agy-bridge');
}

/** The directory agy works in when the caller names none: the session's project when ZCode started this server. */
export const defaultCwd = (env = process.env) => env.ZCODE_PROJECT_DIR || env.CLAUDE_PROJECT_DIR || process.cwd();

const activeChildren = new Set();

export function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    // agy starts its own subprocesses (MCP servers, shells); only /T takes them down with it.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on(
      'error',
      () => child.kill(),
    );
  } else {
    // Spawned in its own process group, so one signal reaches the whole tree.
    const signalTree = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    signalTree('SIGTERM');
    setTimeout(() => signalTree('SIGKILL'), 5_000).unref();
  }
}

export function terminateAll() {
  for (const child of activeChildren) killTree(child);
}

/**
 * Spawn agy (through lib/agy-launcher.mjs) and wait for it to exit.
 * `onStdoutLine` sees every stdout line as it arrives, `collect` also keeps the
 * raw stdout, and `hardTimeoutMs` is the backstop that terminates the process
 * tree when agy does not stop by itself.
 */
export function runAgy(bin, argv, { cwd, signal, hardTimeoutMs, onStdoutLine, collect = false }) {
  return new Promise((resolve) => {
    // stdin is the launcher's lifeline: it stays open for exactly as long as
    // this process lives, and nothing is ever written to it.
    const child = spawn(process.execPath, [LAUNCHER, bin, ...argv], {
      cwd,
      env: childEnvironment(),
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => {}); // the launcher never reads it; a closed pipe is not a failure
    const state = { exitCode: null, signal: null, stdout: '', stderr: '', hardTimedOut: false, spawnError: null };
    activeChildren.add(child);

    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (collect && state.stdout.length < STDOUT_CAP) state.stdout += `${line}\n`;
      try {
        onStdoutLine?.(line);
      } catch {
        // a parsing problem in one event must not end the run
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (state.stderr.length < STDERR_CAP) state.stderr += chunk;
    });

    const running = () => child.exitCode === null && child.signalCode === null;
    const onAbort = () => {
      if (running()) killTree(child);
    };
    const timer = setTimeout(() => {
      if (running()) {
        state.hardTimedOut = true;
        killTree(child);
      }
    }, hardTimeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      lines.close();
      activeChildren.delete(child);
    };
    child.on('error', (error) => {
      if (child.pid !== undefined) return; // e.g. a signal that could not be delivered; 'close' still follows
      // The launcher itself could not start (no Node?): 'close' is not guaranteed.
      state.spawnError = error;
      cleanup();
      resolve(state);
    });
    child.on('close', (code, sig) => {
      cleanup();
      state.exitCode = code;
      state.signal = sig;
      // The launcher reports an agy it could not start with this marker.
      const refused = SPAWN_ERROR.exec(state.stderr);
      if (refused) state.spawnError = new Error(refused[1].trim());
      resolve(state);
    });
  });
}

/** Everything learned from one run's stream-json events. */
export function createRunState() {
  return { conversationId: null, text: '', lastUsage: null, result: null, tools: [], toolsByStep: new Map() };
}

/** The most telling argument of a tool call, kept short: a command line, a path, a query. */
export function briefArguments(parameters) {
  if (!parameters || typeof parameters !== 'object') return '';
  const first = Object.values(parameters).find((value) => typeof value === 'string' && value.trim() !== '');
  const shown = (first ?? JSON.stringify(parameters)).replace(/\s+/g, ' ');
  return shown.length > 90 ? `${shown.slice(0, 90)}…` : shown;
}

function feedStep(state, step, onProgress) {
  if (!step || typeof step !== 'object') return;
  if (step.step_type === 'agent_response') {
    if (typeof step.text_delta === 'string') state.text += step.text_delta;
    if (step.usage) state.lastUsage = step.usage;
    return;
  }
  if (step.step_type !== 'tool') return;
  let entry = state.toolsByStep.get(step.step_index);
  if (!entry) {
    entry = { name: step.tool_name || 'tool', brief: briefArguments(step.tool_info?.parameters), state: 'running' };
    state.toolsByStep.set(step.step_index, entry);
    state.tools.push(entry);
    onProgress?.(`tool ${entry.name}${entry.brief ? `: ${entry.brief}` : ''}`);
  }
  if (step.state === 'DONE') {
    entry.state = 'done';
    onProgress?.(`tool ${entry.name} finished`);
  } else if (step.state === 'ERROR' || step.state === 'CANCELLED' || step.state === 'CANCELED') {
    const message = String(step.tool_info?.error?.message ?? '');
    entry.state = /permission|denied/i.test(message) ? 'denied' : 'failed';
    onProgress?.(`tool ${entry.name} ${entry.state}`);
  }
}

export function feedRunLine(state, line, onProgress) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return; // banners and other non-JSON lines carry nothing we need
  }
  if (event.event === 'init') {
    state.conversationId = event.conversation_id ?? null;
  } else if (event.event === 'step_update') {
    feedStep(state, event.step_update, onProgress);
  } else if (event.event === 'result') {
    state.result = event.result ?? null;
  }
}

export function structuredError(stderr) {
  return /AGY_ERROR:\s*(\{.*\})/.exec(stderr)?.[1] ?? null;
}

/** Turn agy's own error text into the one hint the caller can act on. */
export function classifyFailure(result, stderr) {
  const agyError = structuredError(stderr);
  const status = /"status"\s*:\s*"([A-Z_]+)"/.exec(agyError ?? '')?.[1] ?? '';
  const reason = /"reason"\s*:\s*"([a-z_]+)"/.exec(agyError ?? '')?.[1] ?? '';
  const haystack = `${result.error ?? ''}\n${stderr}`.toLowerCase();
  if (result.finished_reason === 'print_timeout' || reason === 'print_timeout' || /print timeout/.test(haystack)) {
    return {
      kind: 'timeout',
      hint: `The turn hit timeout_minutes before finishing. Raise it (up to ${MAX_TIMEOUT_MINUTES}) or split the task into smaller calls.`,
    };
  }
  if (/tos_violation|appeal_url|terms of service/.test(haystack)) {
    return { kind: 'account', hint: "Google suspended this account's Antigravity access (TOS_VIOLATION). Follow the appeal link agy printed, if any." };
  }
  if (status === 'UNAUTHENTICATED' || /unauthenticated|not logged|not signed|sign in|log in|login|reauth|invalid_grant/.test(haystack)) {
    return { kind: 'auth', hint: 'The agy CLI is not signed in on this machine. Run `agy` in a terminal, complete the Google sign-in, then retry.' };
  }
  if (status === 'RESOURCE_EXHAUSTED' || /quota|rate limit|resource_exhausted|exhausted your capacity|\b429\b/.test(haystack)) {
    return {
      kind: 'quota',
      hint: 'Antigravity quota or a rate limit was reached for this account or model. Run `agy -p /usage`, wait for the reset, or switch to the other model family (Gemini and Claude use separate quota pools).',
    };
  }
  if (/not recognized as a known model|invalid model selection|--effort is not supported/.test(haystack)) {
    return { kind: 'model', hint: 'Check the slug with `agy models`. Do not combine an effort-suffixed slug with an effort level.' };
  }
  if (status === 'PERMISSION_DENIED' || /permission denied|forbidden|eligib|licen[cs]e/.test(haystack)) {
    return { kind: 'access', hint: 'Google refused the request (eligibility, licence or region). This account or plan may not have access to that model.' };
  }
  if (status === 'DEADLINE_EXCEEDED' || /deadline|timed out|timeout|eof|connection reset|dial tcp|proxy|tls|network/.test(haystack)) {
    return { kind: 'network', hint: 'A transport problem interrupted the call (proxy, VPN, TLS, connectivity). It is usually worth one retry.' };
  }
  return { kind: 'error', hint: 'agy reported an error; the text above is its own. Check `agy models` and `agy -p /usage` if the cause is unclear.' };
}

export function modeArguments(mode) {
  switch (mode) {
    case 'plan':
      return ['--mode', 'plan'];
    case 'accept-edits':
      return ['--mode', 'accept-edits'];
    case 'auto':
      return ['--mode', 'auto'];
    case 'yolo':
      return ['--dangerously-skip-permissions'];
  }
  throw new InputError(`mode must be one of: ${MODES.join(', ')}.`);
}

function assertInsideAllowedRoots(real, name, allowedRoots) {
  if (allowedRoots.length === 0) return;
  const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const roots = allowedRoots.map((root) => {
    try {
      return key(fs.realpathSync(root));
    } catch {
      return key(path.resolve(root));
    }
  });
  const candidate = key(real);
  const inside = roots.some((root) => candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  if (!inside) {
    throw new InputError(`${name} ${real} is outside the directories this server may use (AGY_MCP_ALLOWED_ROOTS).`);
  }
}

/** Resolve to the canonical path of an existing directory the caller is allowed to use. */
export function resolveDirectory(value, name, allowedRoots = []) {
  const target = path.resolve(requireString(value, name));
  let real;
  try {
    real = fs.realpathSync(target);
  } catch (error) {
    throw new InputError(`${name} is not an accessible directory: ${target}${error.code ? ` (${error.code})` : ''}`);
  }
  if (!fs.statSync(real).isDirectory()) throw new InputError(`${name} is not a directory: ${target}`);
  assertInsideAllowedRoots(real, name, allowedRoots);
  return real;
}

/**
 * Text too long for the command line is written to a file that agy reads
 * itself. Returns null while `text` fits, else `{ file, dir }`.
 */
export function spill(text, dir, label) {
  if (text.length <= MAX_INLINE_PROMPT_CHARS) return null;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${label}-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return { file, dir };
}

/** Keep a tool result within `maxChars`; the full text goes to a file. */
export function clip(body, maxChars, spillDir) {
  if (body.length <= maxChars) return body;
  let file = null;
  try {
    fs.mkdirSync(spillDir, { recursive: true });
    file = path.join(spillDir, `output-${Date.now()}.md`);
    fs.writeFileSync(file, body, { mode: 0o600 });
  } catch {
    // the truncation notice still tells the caller the output was cut
  }
  const notice = `\n\n[output truncated at ${maxChars} characters${file ? `; the full output is saved in ${file}` : ''}]`;
  return body.slice(0, maxChars) + notice;
}

export const number = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : '0');
