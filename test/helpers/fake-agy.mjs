// Stands in for the real `agy` binary in server.test.mjs. The behaviour is
// selected by a keyword in the prompt, so the tests touch neither the network
// nor a real quota. What agy prints mirrors the stream-json events observed on
// agy 1.5.13. `acp --stdio` answers the few ACP requests lib/agy-catalog.mjs
// makes: four models, two context windows, one model without xhigh, one without levels.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const record = process.env.FAKE_AGY_RECORD;
if (record) {
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(`${record}.argv.json`, JSON.stringify({ argv, cwd: process.cwd(), ...promptFile(argv) }));
  fs.writeFileSync(`${record}.pid`, String(process.pid));
}

/** When the prompt was handed over as a file, what that file held while agy ran. */
function promptFile(args) {
  const match = /Read (.+?) in full first/.exec(args[args.indexOf('-p') + 1] ?? '');
  if (!match) return {};
  const text = fs.readFileSync(match[1], 'utf8'); // the file must still exist while agy runs
  return { promptFileBytes: Buffer.byteLength(text), promptFileText: text };
}

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const init = () =>
  emit({
    event: 'init',
    conversation_id: 'fake-conv-1',
    init: { cwd: process.cwd(), tools: ['view_file', 'run_command'], permission_mode: 'request-review' },
  });
const step = (fields) => emit({ event: 'step_update', step_update: { conversation_id: 'fake-conv-1', ...fields } });
const finish = (result, code, stderr = '') => {
  emit({ event: 'result', result });
  if (stderr) process.stderr.write(stderr);
  process.exit(code);
};
const tool = (stepIndex, state, parameters, extra = {}) =>
  step({ step_index: stepIndex, state, step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters }, ...extra });
const says = (stepIndex, state, text_delta) => step({ step_index: stepIndex, state, step_type: 'agent_response', text_delta });

const usage = { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 0, total_tokens: 15 };

/** The ACP agent, as agy 1.5.22 behaves over `acp --stdio`: newline-delimited JSON-RPC on stdin/stdout. */
function acp() {
  const windows = { 'gemini-4-neon': 1_048_576, 'gemini-4-hydrogen': 1_048_576, 'claude-sonnet-5-5': 1_000_000, 'gemini-pro-orchestrator': 1_048_576 };
  const levels = {
    'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
    'claude-sonnet-5-5': ['low', 'medium', 'high'],
    'gemini-pro-orchestrator': [], // the orchestrator sets its own levels and accepts none
  };
  let current = 'gemini-4-neon';
  let lastSize = null;
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  // Like the real agent, a usage update goes out only when the window changed.
  const reportUsage = () => {
    if (windows[current] === lastSize) return;
    lastSize = windows[current];
    setTimeout(() => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'usage_update', used: 12_000, size: lastSize } } }), 150);
  };
  const wire = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  wire.on('close', () => process.exit(0));
  wire.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    const { id, method, params } = message;
    if (method === 'initialize' || method === 'ping') return reply(id, method === 'ping' ? {} : { protocolVersion: 1, agentInfo: { name: 'fake-agy', version: '1.5.13-fake' } });
    if (method === 'session/new') {
      reply(id, {
        sessionId: 'fake-session',
        modes: [],
        configOptions: [
          { id: 'model', name: 'Model', currentValue: current, options: Object.keys(windows).map((value) => ({ value, name: value })) },
          { id: 'thought_level', name: 'Thought level', currentValue: 'medium', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value })) },
        ],
      });
      reportUsage();
      return;
    }
    if (method === 'session/set_config_option') {
      if (params.configId === 'model') {
        current = params.value;
        reply(id, {});
        reportUsage();
      } else if (levels[current].includes(params.value)) {
        reply(id, {});
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: `thought level "${params.value}" is not available for ${current}` } });
      }
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  });
}
const base = { conversation_id: 'fake-conv-1', duration_seconds: 2.5, num_turns: 1, usage };
const turnStart = () => step({ step_index: 0, state: 'DONE', step_type: 'user_input' });

if (argv[0] === '--version') {
  console.log('1.5.13-fake');
  process.exit(0);
}
if (argv[0] === 'models') {
  console.error('Fetching available models...');
  console.log('gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\nclaude-sonnet-5-5\tClaude Sonnet 5.5');
  process.exit(0);
}
// The ACP agent lives on its event loop and never returns; print mode follows otherwise.
if (argv[0] === 'acp') await new Promise(acp);

const p = argv.indexOf('-p');
const prompt = p === -1 ? '' : (argv[p + 1] ?? '');

if (prompt === '/usage') {
  console.log('Gemini Models   97% left');
  process.exit(0);
}

if (prompt.includes('HANG')) {
  init();
  turnStart();
  tool(1, 'ACTIVE', { CommandLine: 'npm test' });
  says(2, 'ACTIVE', 'Working on it…');
  setInterval(() => {}, 1000); // ignores --print-timeout; only being killed ends it
} else if (prompt.includes('EMPTY_DENIED')) {
  // A headless turn whose tool needed a permission headless mode cannot grant:
  // agy reports SUCCESS with no answer text and only says so on stderr.
  init();
  turnStart();
  tool(1, 'ACTIVE', { CommandLine: 'Remove-Item C:\\temp' });
  tool(1, 'ERROR', { CommandLine: 'Remove-Item C:\\temp' }, {
    tool_info: {
      name: 'run_command',
      parameters: { CommandLine: 'Remove-Item C:\\temp' },
      error: {
        type: 'TOOL_ERROR',
        message: 'permission check failed for unsandboxed "Remove-Item C:\\temp": user denied permission to run command',
      },
    },
  });
  finish(
    { ...base, status: 'SUCCESS', response: '' },
    0,
    'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Re-run in an interactive session or grant the permission.\n',
  );
} else if (prompt.includes('FAIL_AUTH')) {
  init();
  finish(
    { ...base, status: 'ERROR', response: '', error: 'Eligibility check failed: UNAUTHENTICATED (code 401)', finished_reason: 'error' },
    1,
    'AGY_ERROR: {"short_error":"not authenticated","status":"UNAUTHENTICATED","retryable":false,"reason":""}\n',
  );
} else if (prompt.includes('FAIL_TIMEOUT')) {
  init();
  turnStart();
  says(1, 'ACTIVE', 'Partial answer so far');
  finish(
    {
      ...base,
      status: 'ERROR',
      response: '',
      error: 'print timeout after 1m0s with the turn still in progress; the response is partial',
      finished_reason: 'print_timeout',
    },
    3,
    '[agy] print timeout after 1m0s with turn in progress; returning partial output\nAGY_ERROR: {"short_error":"print timeout","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}\n',
  );
} else {
  init();
  turnStart();
  says(1, 'ACTIVE', 'All');
  tool(2, 'ACTIVE', { CommandLine: 'npm test' });
  tool(2, 'DONE', { CommandLine: 'npm test' }, { duration_seconds: 1 });
  tool(3, 'ACTIVE', { CommandLine: 'rm -rf /' });
  tool(3, 'ERROR', { CommandLine: 'rm -rf /' }, {
    tool_info: {
      name: 'run_command',
      parameters: { CommandLine: 'rm -rf /' },
      error: {
        type: 'TOOL_ERROR',
        message: 'permission check failed for unsandboxed "rm -rf /": user denied permission to run command',
      },
    },
  });
  says(4, 'ACTIVE', ' good');
  step({ step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: '\n', usage });
  finish({ ...base, status: 'SUCCESS', response: prompt.includes('LONG') ? `${'y'.repeat(5_000)}\n` : 'All good\n' }, 0);
}
