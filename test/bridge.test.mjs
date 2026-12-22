// Behaviour of the Anthropic-compatible bridge (lib/bridge.mjs) against the
// fake agy: no network beyond loopback, no quota. Run with `npm test`.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { bridgeConfig, createBridge } from '../lib/bridge.mjs';
import { VERSION } from '../lib/agy-core.mjs';
import { BRIDGE_ENTRY, ensureBridge, isBridgeUp, isStaleBridge } from '../lib/supervisor.mjs';
import { FAKE_AGY, isAlive, waitFor } from './helpers/harness.mjs';

const bridges = [];
const cleanups = [];
const tempDirs = [];
// The fake agy writes what it was called with to FAKE_AGY_RECORD; agy children
// inherit this process's environment, so the path is shared by every bridge.
const RECORD = path.join(os.tmpdir(), `agy-bridge-test-${process.pid}`);
process.env.FAKE_AGY_RECORD = RECORD;

const scratch = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
};

async function startBridge(env = {}) {
  const dataDir = scratch('agy-bridge-test-');
  const config = bridgeConfig({
    ...process.env,
    AGY_MCP_BIN: FAKE_AGY,
    AGY_BRIDGE_DATA_DIR: dataDir,
    AGY_BRIDGE_PORT: '1', // replaced by an ephemeral port below
    AGY_BRIDGE_MODE: 'plan',
    AGY_MCP_ALLOW_YOLO: '',
    ...env,
  });
  const server = createBridge(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const bridge = {
    port,
    base: `http://127.0.0.1:${port}`,
    dataDir,
    record: RECORD,
    recorded: () => JSON.parse(fs.readFileSync(`${RECORD}.argv.json`, 'utf8')),
  };
  bridges.push({ server, dataDir });
  return bridge;
}
/** Removes a directory, tolerating Windows still holding a file briefly after a killed process. */
async function removeDir(dir) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  for (const { server } of bridges) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 300)); // let the agy children the servers just stopped finish exiting
  for (const dir of [...bridges.map((bridge) => bridge.dataDir), ...tempDirs]) await removeDir(dir);
  for (const suffix of ['.argv.json', '.pid']) fs.rmSync(`${RECORD}${suffix}`, { force: true });
  delete process.env.FAKE_AGY_RECORD;
});

const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'test-key' };
const body = (extra = {}) => ({ model: 'gemini-4-hydrogen-high', max_tokens: 1024, messages: [{ role: 'user', content: 'Review the code' }], ...extra });
const post = (bridge, payload, { signal, headers: extra = {} } = {}) =>
  fetch(`${bridge.base}/v1/messages`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(payload), signal });
const errorOf = async (response) => {
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  return (await response.json()).error;
};
/** Parses an Anthropic SSE body into [{ event, data }]. */
async function events(response) {
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  return (await response.text())
    .split('\n\n')
    .filter(Boolean)
    .map((raw) => ({ event: /event: (.*)/.exec(raw)[1], data: JSON.parse(/data: (.*)/s.exec(raw)[1]) }));
}
const streamedText = (stream) => stream.filter((entry) => entry.event === 'content_block_delta').map((entry) => entry.data.delta.text).join('');
const flags = (argv, names) => argv.filter((arg, index) => names.includes(arg) || names.includes(argv[index - 1]));
/** Forgets what earlier tests' fake agy runs recorded, so "agy was started" can be observed afresh. */
const forgetRecord = (bridge) => {
  for (const suffix of ['.argv.json', '.pid']) fs.rmSync(`${bridge.record}${suffix}`, { force: true });
};
/** Resolves to the pid of the fake agy once it has started for the current request. */
const fakeStarted = async (bridge) => {
  await waitFor(() => fs.existsSync(`${bridge.record}.pid`));
  return Number(fs.readFileSync(`${bridge.record}.pid`, 'utf8'));
};
/** What the fake agy answers, plus what the bridge appends to it. */
const ANSWER = ['All good', '', '---', 'agy: run_command(npm test) · run_command(rm -rf /) [denied]'].join('\n');
const withCwd = (cwd, extra = 'You are the host agent.') => `${extra}\nPrimary working directory: ${cwd}\n`;

test('a non-streaming request is answered by one headless agy turn', async () => {
  const bridge = await startBridge();
  const workspace = scratch('agy-bridge-ws-');
  const response = await post(bridge, body({ system: withCwd(workspace) }));
  assert.equal(response.status, 200);
  const message = await response.json();
  assert.equal(message.type, 'message');
  assert.equal(message.role, 'assistant');
  assert.equal(message.model, 'gemini-4-hydrogen-high');
  assert.equal(message.stop_reason, 'end_turn');
  assert.equal(message.content[0].type, 'text');
  assert.equal(message.content[0].text, ANSWER);
  assert.deepEqual(message.usage, { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 });

  const { argv, cwd } = bridge.recorded();
  assert.equal(cwd, workspace); // taken from the system prompt, which is otherwise left alone
  assert.deepEqual(argv.slice(0, 8), ['--output-format', 'stream-json', '--mode', 'plan', '--print-timeout', '10m', '--disable-slash-commands', '--model']);
  assert.equal(argv.at(-2), '-p');
  assert.equal(argv.at(-1), 'Review the code'); // a first message reaches agy as it is
  assert.ok(!argv.includes('--dangerously-skip-permissions'));
});

test('the working directory also arrives in per-turn system reminders; the newest declaration wins', async () => {
  const bridge = await startBridge();
  const project = scratch('agy-bridge-proj-');
  const moved = scratch('agy-bridge-moved-');
  const reminder = (dir) => ({ type: 'text', text: `<system-reminder>\n# Environment update\n - Primary working directory: ${dir}\n</system-reminder>` });
  const response = await post(bridge, body({
    system: 'You are the host agent.',
    messages: [
      { role: 'user', content: [reminder(project), { type: 'text', text: 'First look around.' }] },
      { role: 'assistant', content: 'Sure.' },
      { role: 'user', content: [reminder(`${moved} (was ${project})`), { type: 'text', text: 'Go on.' }] },
    ],
  }));
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(bridge.recorded().cwd, moved); // (was …) stripped, newest declaration wins
  const prompt = bridge.recorded().argv.at(-1);
  assert.ok(!prompt.includes('system-reminder'), prompt.slice(0, 200)); // the note itself is never forwarded
});

test('a streaming request gets a well-formed event stream that ends with the same text', async () => {
  const bridge = await startBridge();
  const stream = await events(await post(bridge, body({ stream: true })));
  const types = stream.map((entry) => entry.event);
  assert.equal(types[0], 'message_start');
  assert.equal(types[1], 'content_block_start');
  assert.equal(types.at(-3), 'content_block_stop');
  assert.equal(types.at(-2), 'message_delta');
  assert.equal(types.at(-1), 'message_stop');
  assert.ok(types.slice(2, -3).every((type) => type === 'content_block_delta'));
  assert.equal(stream[0].data.message.role, 'assistant');
  assert.ok(stream[0].data.message.usage.input_tokens > 0);
  assert.equal(streamedText(stream), ANSWER); // the trailer included: nothing may get lost behind the batching
  assert.equal(stream.at(-2).data.delta.stop_reason, 'end_turn');
  assert.equal(stream.at(-2).data.usage.output_tokens, 5);
});

test('earlier turns become a transcript; harness notes and tool traffic are summarised, not forwarded', async () => {
  const bridge = await startBridge();
  const workspace = scratch('agy-bridge-ws-');
  const response = await post(bridge, {
    model: 'gemini-4-hydrogen-high',
    max_tokens: 1024,
    system: withCwd(workspace, 'Tools: bash, edit. Title of the session: whatever.'),
    tools: [{ name: 'bash', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'Is the build broken?' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private reasoning' },
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'npm test' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>internal note</system-reminder>And what about tests?' },
          { type: 'tool_result', content: 'npm test: 12 passed', tool_use_id: 'toolu_1' },
        ],
      },
    ],
  });
  assert.equal(response.status, 200);
  const prompt = bridge.recorded().argv.at(-1);
  assert.ok(prompt.startsWith('You are answering inside another coding tool.'));
  assert.ok(prompt.includes(`the files are under ${workspace})`));
  assert.ok(
    prompt.endsWith(
      [
        '=== Conversation so far ===',
        'User: Is the build broken?',
        'Assistant: Let me check.',
        '[tool call: bash(npm test)]',
        '=== End of conversation ===',
        '',
        "=== The user's request for this turn ===",
        'And what about tests?',
        '[tool result: npm test: 12 passed]',
      ].join('\n'),
    ),
    prompt,
  );
  for (const leaked of ['system-reminder', 'private reasoning', 'Tools: bash']) assert.ok(!prompt.includes(leaked), leaked);
});

test('a session-title request is answered without spending an agy turn', async () => {
  const bridge = await startBridge();
  forgetRecord(bridge);
  const payload = body({
    messages: [{ role: 'user', content: 'Fix the login bug in auth.ts\nand rotate the session cookie' }],
    system: 'Generate a concise title for this conversation. Reply with the title only.',
  });
  const title = (await (await post(bridge, payload)).json()).content[0].text;
  assert.equal(title, 'Fix the login bug in auth.ts'); // the first line, short enough as it is
  assert.equal(streamedText(await events(await post(bridge, { ...payload, stream: true }))), title);
  assert.equal(fs.existsSync(`${bridge.record}.argv.json`), false); // agy was never started
});

test('the model and the picked thinking level reach agy as flags, and only in combinations agy accepts', async () => {
  const bridge = await startBridge();
  const modelFlags = () => flags(bridge.recorded().argv, ['--model', '--effort']);
  assert.equal((await post(bridge, body({ model: 'provider/gemini-4-neon' }))).status, 200); // a "provider/model" id is accepted
  assert.deepEqual(modelFlags(), ['--model', 'gemini-4-neon']); // no level chosen: agy applies the model's default

  await post(bridge, body({ model: 'gemini-4-neon', output_config: { effort: 'low' }, thinking: { type: 'adaptive' } }));
  assert.deepEqual(modelFlags(), ['--model', 'gemini-4-neon', '--effort', 'low']);
  await post(bridge, body({ model: 'claude-sonnet-5-5', output_config: { effort: 'high' } }));
  assert.deepEqual(modelFlags(), ['--model', 'claude-sonnet-5-5', '--effort', 'high']);

  // levels agy does not offer for a model are dropped rather than sent to fail
  await post(bridge, body({ model: 'gemini-4-carbon', output_config: { effort: 'xhigh' } }));
  assert.deepEqual(modelFlags(), ['--model', 'gemini-4-carbon']);
  await post(bridge, body({ model: 'gemini-pro-orchestrator', output_config: { effort: 'low' } }));
  assert.deepEqual(modelFlags(), ['--model', 'gemini-pro-orchestrator']);
  // a slug that already carries its level, or a budget without a level, adds nothing
  await post(bridge, body({ model: 'gemini-4-hydrogen-high', output_config: { effort: 'max' } }));
  assert.deepEqual(modelFlags(), ['--model', 'gemini-4-hydrogen-high']);
  await post(bridge, body({ model: 'gemini-4-neon', thinking: { type: 'enabled', budget_tokens: 20_000 } }));
  assert.deepEqual(modelFlags(), ['--model', 'gemini-4-neon']);
  // a model this bridge has not heard of is left to agy to judge
  await post(bridge, body({ model: 'gemini-5-lithium', output_config: { effort: 'medium' } }));
  assert.deepEqual(modelFlags(), ['--model', 'gemini-5-lithium', '--effort', 'medium']);

  const bad = await errorOf(await post(bridge, body({ model: 'gemini-4-neon; rm -rf /' })));
  assert.equal(bad.type, 'invalid_request_error');
  assert.match(bad.message, /model must be an agy model slug/);
});

test('a very long conversation leaves its oldest turns out instead of making agy re-read a huge file', async () => {
  const bridge = await startBridge();
  const turn = (role, filler) => ({ role, content: `${filler} ${role}` });
  const messages = [
    turn('user', 'A'.repeat(60_000)),
    turn('assistant', 'B'.repeat(60_000)),
    turn('user', 'C'.repeat(60_000)),
    turn('assistant', 'D'.repeat(60_000)),
    { role: 'user', content: 'Go on' },
  ];
  assert.equal((await post(bridge, { model: 'gemini-4-neon', max_tokens: 1024, messages })).status, 200);
  // still far too long for the command line, so the fake agy read it from the file the bridge wrote
  const prompt = bridge.recorded().promptFileText;
  assert.ok(
    prompt.includes(
      [
        '=== Conversation so far ===',
        '[2 earlier message(s) are left out to keep this request within size]',
        `User: ${'C'.repeat(60_000)} user`,
        `Assistant: ${'D'.repeat(60_000)} assistant`,
        '=== End of conversation ===',
      ].join('\n'),
    ),
    prompt.slice(0, 400),
  );
  assert.ok(!prompt.includes('AAAA') && !prompt.includes('BBBB'));
  assert.ok(prompt.endsWith("=== The user's request for this turn ===\nGo on")); // the request itself is never cut

  // no budget: everything travels
  const unbounded = await startBridge({ AGY_BRIDGE_TRANSCRIPT_CHARS: '0' });
  await post(unbounded, { model: 'gemini-4-neon', max_tokens: 1024, messages });
  assert.match(unbounded.recorded().argv.at(-1), /^The request for this turn is too long to pass on the command line/);
  assert.ok(unbounded.recorded().promptFileText.includes(`User: ${'A'.repeat(60_000)} user\nAssistant: ${'B'.repeat(60_000)} assistant`));
  assert.ok(!unbounded.recorded().promptFileText.includes('left out'));
});

test('documents are saved like images, and an attachment the bridge cannot pass on is named rather than dropped', async () => {
  const bridge = await startBridge();
  const response = await post(bridge, {
    model: 'gemini-4-neon',
    max_tokens: 1024,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Summarise the attached spec.' },
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjcK' } },
          { type: 'video', source: { type: 'base64', media_type: 'video/mp4', data: 'AAAA' } },
        ],
      },
    ],
  });
  assert.equal(response.status, 200);
  const argv = bridge.recorded().argv;
  const mediaDir = argv[argv.lastIndexOf('--add-dir') + 1];
  const prompt = argv.at(-1);
  assert.match(prompt, /^Summarise the attached spec\.\n\[document attached, saved as .+\.pdf\]\n\[an attachment of type "video" could not be passed on\]$/);
  const file = /saved as (.+\.pdf)\]/.exec(prompt)[1];
  assert.equal(path.dirname(file), mediaDir);
  assert.equal(fs.existsSync(file), false);
});

test("failures come back as Anthropic errors carrying agy's own text and a hint", async () => {
  const bridge = await startBridge();
  const auth = await post(bridge, body({ messages: [{ role: 'user', content: 'FAIL_AUTH please' }] }));
  assert.equal(auth.status, 401);
  const authError = await errorOf(auth);
  assert.equal(authError.type, 'authentication_error');
  assert.match(authError.message, /^agy failed: Eligibility check failed: UNAUTHENTICATED \(code 401\)\nHint: The agy CLI is not signed in on this machine\./);

  const stream = await events(await post(bridge, body({ messages: [{ role: 'user', content: 'FAIL_AUTH please' }], stream: true })));
  assert.deepEqual(stream.map((entry) => entry.event), ['message_start', 'content_block_start', 'error']);
  assert.equal(stream.at(-1).data.error.type, 'authentication_error');

  // a turn that hit its time limit keeps the partial answer instead of failing
  const message = await (await post(bridge, body({ messages: [{ role: 'user', content: 'FAIL_TIMEOUT please' }] }))).json();
  assert.equal(message.stop_reason, 'end_turn');
  assert.equal(message.content[0].text, 'Partial answer so far\n\n[agy reached its time limit; the answer above is partial.]');
});

test('the working directory falls back to the configured one when the system prompt does not say', async () => {
  const fallback = scratch('agy-bridge-ws-');
  const bridge = await startBridge({ AGY_BRIDGE_CWD: fallback });
  await post(bridge, body({ system: 'Short prompt' }));
  assert.equal(bridge.recorded().cwd, fallback);
  await post(bridge, body({ system: 'Primary working directory: C:\\definitely\\missing' }));
  assert.equal(bridge.recorded().cwd, fallback);
});

test('a long conversation is handed over through a file agy reads itself', async () => {
  const bridge = await startBridge();
  const response = await post(bridge, {
    model: 'gemini-4-hydrogen-high',
    max_tokens: 1024,
    messages: [
      { role: 'user', content: `First: ${'x'.repeat(25_000)}` },
      { role: 'assistant', content: 'Noted.' },
      { role: 'user', content: 'Second: go on' },
    ],
  });
  assert.equal(response.status, 200);
  const argv = bridge.recorded().argv;
  const sent = argv.at(-1);
  assert.match(sent, /^The request for this turn is too long to pass on the command line, so it was saved as a file\. Read .+ in full first/);
  const file = /Read (.+?) in full first/.exec(sent)[1];
  assert.equal(path.dirname(file), argv[argv.indexOf('--add-dir') + 1]);
  assert.equal(fs.existsSync(file), false); // removed once the turn is over
});

test('inline images are saved to files agy can open, and deleted afterwards', async () => {
  const bridge = await startBridge();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const response = await post(bridge, {
    model: 'gemini-4-hydrogen-high',
    max_tokens: 1024,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this picture?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
        ],
      },
    ],
  });
  assert.equal(response.status, 200);
  const argv = bridge.recorded().argv;
  const mediaDir = argv[argv.lastIndexOf('--add-dir') + 1];
  const prompt = argv.at(-1);
  assert.match(prompt, /^What is in this picture\?\n\[image attached, saved as .+\]$/); // blocks stay in the order they were sent
  const file = /saved as (.+)\]/.exec(prompt)[1];
  assert.equal(path.dirname(file), mediaDir);
  assert.equal(fs.existsSync(file), false);
});

test('only the configured number of turns may run at once', async () => {
  const bridge = await startBridge({ AGY_BRIDGE_MAX_CONCURRENT: '1' });
  forgetRecord(bridge);
  const controller = new AbortController();
  const first = post(bridge, body({ messages: [{ role: 'user', content: 'HANG please' }] }), { signal: controller.signal });
  const pid = await fakeStarted(bridge);
  const busy = await errorOf(await post(bridge, body()));
  assert.equal(busy.type, 'overloaded_error');
  assert.match(busy.message, /already running 1 turn/);
  controller.abort();
  await assert.rejects(first, (error) => error.name === 'AbortError');
  await waitFor(() => !isAlive(pid), { timeout: 15_000 }); // and the refused turn did not leave agy running either
});

test('a turn that ended with SUCCESS but no text hands the auto-denial on, streaming or not', async () => {
  const bridge = await startBridge();
  const json = await (await post(bridge, body({ messages: [{ role: 'user', content: 'EMPTY_DENIED please' }] }))).json();
  assert.match(json.content[0].text, /^\(agy produced no answer text\)\n\nagy stderr:\njetski: no output produced/);
  assert.match(json.content[0].text, /\n---\nagy: run_command\(Remove-Item C:\\temp\) \[denied\]$/);

  const stream = await events(await post(bridge, body({ messages: [{ role: 'user', content: 'EMPTY_DENIED please' }], stream: true })));
  assert.equal(stream.at(-1).event, 'message_stop');
  assert.equal(streamedText(stream), json.content[0].text); // nothing of the notice is lost behind the batching
});

test('a bridge is replaced when it was started elsewhere, or from an older version of this installation', () => {
  const sameCase = (file) => (process.platform === 'win32' ? file.toUpperCase() : file);
  assert.equal(isStaleBridge({ entry: BRIDGE_ENTRY, version: VERSION }), false);
  assert.equal(isStaleBridge({ entry: sameCase(BRIDGE_ENTRY), version: VERSION }), false); // Windows paths are case-insensitive
  assert.equal(isStaleBridge({ entry: BRIDGE_ENTRY, version: '0.0.1' }), 'version'); // same files, new plugin version: an old process is still answering
  assert.equal(isStaleBridge({ entry: BRIDGE_ENTRY, version: '99.0.0' }), false); // an older session must not downgrade a newer bridge
  assert.equal(isStaleBridge({ entry: BRIDGE_ENTRY, version: '0.5.1' }, { version: '0.10.0' }), 'version'); // numeric semver, not string compare
  assert.equal(isStaleBridge({ entry: BRIDGE_ENTRY, version: '0.10.0' }, { version: '0.5.1' }), false);
  assert.equal(isStaleBridge({ entry: path.join(scratch('agy-bridge-elsewhere-'), 'bridge.mjs'), version: VERSION }), 'entry');
  assert.equal(isStaleBridge({ entry: BRIDGE_ENTRY }), false); // a bridge that does not report a version predates the check
  assert.equal(isStaleBridge({ version: VERSION }), false); // one that does not say where it was started is left alone
  assert.equal(isStaleBridge(null), false);
});

test('a host that gives up mid-turn stops agy', async () => {
  const bridge = await startBridge();
  forgetRecord(bridge);
  const controller = new AbortController();
  // fetch settles as soon as the headers arrive, so it is the body read that must break off
  const pending = post(bridge, body({ messages: [{ role: 'user', content: 'HANG please' }], stream: true }), { signal: controller.signal }).then((response) => response.text());
  const pid = await fakeStarted(bridge);
  assert.equal(isAlive(pid), true);
  controller.abort(); // the user pressed stop, or the host timed out
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  await waitFor(() => !isAlive(pid), { timeout: 15_000 });
});

test('the supporting routes, the API key and the diagnostic capture', async () => {
  const bridge = await startBridge({ AGY_BRIDGE_API_KEY: 'secret-key' });
  const health = await (await fetch(`${bridge.base}/health`)).json();
  assert.equal(health.service, 'agy-bridge');
  assert.equal(health.version, VERSION); // what tells a server that the bridge on the port is an older version
  const keyed = { headers: { 'x-api-key': 'secret-key' } };
  assert.equal((await errorOf(await post(bridge, body()))).type, 'authentication_error'); // the default key is not the right one
  const models = await (await fetch(`${bridge.base}/v1/models`, keyed)).json();
  assert.deepEqual(models.data.map((model) => model.id), ['gemini-4-hydrogen-high', 'claude-sonnet-5-5']);
  const counted = await (
    await fetch(`${bridge.base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'secret-key' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello world' }] }),
    })
  ).json();
  assert.ok(counted.input_tokens > 0);
  const unknown = await errorOf(await post(bridge, body({ messages: [] }), keyed));
  assert.equal(unknown.type, 'invalid_request_error');
  assert.equal((await fetch(`${bridge.base}/v1/complete`, { method: 'POST', ...keyed })).status, 404);

  await post(bridge, body({ tools: [{ name: 'bash', input_schema: { type: 'object' } }] }), keyed);
  const captured = JSON.parse(fs.readFileSync(path.join(bridge.dataDir, 'last-request.json'), 'utf8'));
  assert.equal(captured.messages[0].role, 'user');
  assert.equal(captured.tools, 1);
  assert.equal(captured.headers['x-api-key'], undefined); // credentials never reach the diagnostic file
  assert.match(fs.readFileSync(path.join(bridge.dataDir, 'bridge.log'), 'utf8'), /turn gemini-4-hydrogen-high stream=0 msgs=1 -> 200 /);
});

test('the MCP server can bring the bridge up as a separate process', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const notes = [];
  const env = { ...process.env, AGY_BRIDGE_DATA_DIR: scratch('agy-bridge-spawn-') };

  assert.equal(await isBridgeUp(port), false);
  assert.equal(await ensureBridge({ port, log: (message) => notes.push(String(message)), env }), 'started');
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.equal(health.service, 'agy-bridge');
  cleanups.push(async () => process.kill(health.pid));
  assert.equal(await ensureBridge({ port, env }), 'up'); // already listening: nothing is started twice
  assert.ok(notes.some((note) => /bridge listening on 127\.0\.0\.1:\d+ \(pid \d+\)/.test(note)));
});

test('a bridge left behind by another installation is replaced once it is idle', async () => {
  // A copy of this installation elsewhere on disk stands in for the previous
  // plugin version, whose bridge outlived the sessions that started it.
  const root = path.resolve(FAKE_AGY, '..', '..', '..');
  const other = scratch('agy-bridge-other-');
  fs.mkdirSync(path.join(other, 'lib'));
  for (const file of ['bridge.mjs', 'lib/bridge.mjs', 'lib/agy-core.mjs', 'lib/agy-launcher.mjs']) {
    fs.copyFileSync(path.join(root, file), path.join(other, file));
  }
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const env = { ...process.env, AGY_MCP_BIN: FAKE_AGY, AGY_BRIDGE_DATA_DIR: scratch('agy-bridge-swap-'), AGY_BRIDGE_MODE: 'plan', AGY_MCP_ALLOW_YOLO: '' };
  const notes = [];
  const pids = new Set();
  const health = async () => {
    const value = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    pids.add(value.pid);
    return value;
  };
  const supervisor = { port, env, log: (message) => notes.push(String(message)), stale: (value) => path.resolve(value.entry) !== path.resolve(BRIDGE_ENTRY) };
  const target = { base: `http://127.0.0.1:${port}`, record: RECORD };
  try {
    const child = spawn(process.execPath, [path.join(other, 'bridge.mjs'), '--port', String(port)], { env, stdio: 'ignore' });
    child.unref();
    for (const deadline = Date.now() + 10_000; !(await isBridgeUp(port)); ) {
      assert.ok(Date.now() < deadline, "the other installation's bridge did not start");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const before = await health();
    assert.equal(path.resolve(before.entry), path.resolve(path.join(other, 'bridge.mjs')));

    // busy: a turn is running, so the other installation's bridge is left alone for now
    forgetRecord(target);
    const controller = new AbortController();
    const turn = post(target, body({ messages: [{ role: 'user', content: 'HANG please' }] }), { signal: controller.signal });
    const agyPid = await fakeStarted(target);
    assert.equal((await health()).busy, 1);
    assert.equal(await ensureBridge(supervisor), 'busy');
    controller.abort(); // the host gave up on the turn: the bridge ends its agy
    await turn.catch(() => {});
    await waitFor(() => !isAlive(agyPid), { timeout: 15_000 });
    for (const deadline = Date.now() + 10_000; (await health()).busy !== 0; ) {
      assert.ok(Date.now() < deadline, 'the bridge still counts the abandoned turn');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // idle: asked to make room, and this installation's bridge takes the port
    assert.equal(await ensureBridge(supervisor), 'replaced');
    const after = await health();
    assert.equal(path.resolve(after.entry), path.resolve(BRIDGE_ENTRY));
    assert.notEqual(after.pid, before.pid);
    await waitFor(() => !isAlive(before.pid), { timeout: 10_000 });
    assert.equal(await ensureBridge(supervisor), 'up'); // its own now: nothing is started twice
    assert.equal(notes.filter((note) => /bridge listening on/.test(note)).length, 1);
    forgetRecord(target);
    const response = await post(target, body());
    assert.equal((await response.json()).content[0].text, ANSWER);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
  }
});
