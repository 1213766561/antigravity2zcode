// Behaviour of server.mjs against the fake agy (helpers/fake-agy.mjs): no
// network, no quota. Run with `npm test`.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FAKE_AGY, SERVER, isAlive, startServer, waitFor } from './helpers/harness.mjs';
import { isBridgeUp } from '../lib/supervisor.mjs';

const servers = [];
const serve = async (env) => {
  const server = await startServer(env ? { env } : {});
  servers.push(server);
  return server;
};
const run = (server, args, progressToken) => server.request('tools/call', { name: 'agy_run', arguments: args }, progressToken);
const bodyOf = (reply) => {
  assert.ok(reply.result, `expected a result, got ${JSON.stringify(reply)}`);
  return reply.result.content[0].text;
};
after(async () => {
  await Promise.all(servers.map((server) => server.stop()));
});

test('handshake and tool catalogue', async () => {
  const server = await serve();
  const init = await server.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.ok(init.result.instructions.includes(`the default is ${process.env.ZCODE_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd()}.`), init.result.instructions);
  const newer = await server.request('initialize', { protocolVersion: '1999-01-01' });
  assert.equal(newer.result.protocolVersion, '2025-06-18'); // unknown versions fall back to the newest supported one

  const list = await server.request('tools/list');
  assert.deepEqual(
    list.result.tools.map((tool) => tool.name),
    ['agy_run', 'agy_models', 'agy_usage', 'agy_register'],
  );
  for (const tool of list.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(tool.description.length > 20);
    assert.ok(tool.annotations.title);
  }
  assert.deepEqual(list.result.tools[0].inputSchema.required, ['prompt']);

  assert.deepEqual((await server.request('ping')).result, {});
  assert.equal((await server.request('no/such/method')).error.code, -32601);
  assert.equal((await server.request('tools/call', { name: 'no_such_tool', arguments: {} })).error.code, -32602);
  server.notify('notifications/initialized'); // notifications never get a reply
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(server.stray, []);
});

test('agy_run success: the argv sent to agy, the parsed answer and the footer', async () => {
  const server = await serve();
  const body = bodyOf(await run(server, { prompt: 'Review the code', cwd: path.dirname(SERVER), model: 'gemini-4-hydrogen-high', effort: 'low', timeout_minutes: 7 }));
  assert.ok(body.startsWith('All good\n\n---\n'), body);
  assert.match(body, /agy · model gemini-4-hydrogen · effort low · mode plan · 3s · tokens in 10 \/ out 5 \(thinking 2\) \/ cache read 0\n/);
  assert.match(body, /conversation_id: fake-conv-1 \(pass it as conversation_id to continue\)\n/);
  assert.match(body, /tools: run_command\(npm test\) · run_command\(rm -rf \/\) \[denied\]\nnote: 1 tool call\(s\) were denied by the permission mode\./);

  const { argv, cwd } = server.recorded();
  assert.equal(cwd, fs.realpathSync(path.dirname(SERVER)));
  assert.deepEqual(argv, [
    '--output-format',
    'stream-json',
    '--mode',
    'plan',
    '--print-timeout',
    '7m',
    '--disable-slash-commands',
    '--model',
    'gemini-4-hydrogen', // the effort suffix is dropped once --effort is given
    '--effort',
    'low',
    '-p',
    'Review the code',
  ]);
});

test('agy_run modes: nothing is auto-approved unless it was asked for', async () => {
  const locked = await serve();
  const refused = bodyOf(await run(locked, { prompt: 'x', mode: 'yolo' }));
  assert.match(refused, /mode "yolo" is disabled on this server.*AGY_MCP_ALLOW_YOLO=1/);
  assert.equal(fs.existsSync(`${locked.record}.argv.json`), false); // agy was never started

  const opened = await serve({ AGY_MCP_ALLOW_YOLO: '1' });
  assert.notEqual((await run(opened, { prompt: 'x', mode: 'yolo' })).result.isError, true);
  assert.ok(opened.recorded().argv.includes('--dangerously-skip-permissions'));

  const editing = await serve();
  await run(editing, { prompt: 'x', mode: 'accept-edits', add_dirs: [path.dirname(SERVER)], conversation_id: 'abc_123' });
  const argv = editing.recorded().argv;
  assert.equal(argv[argv.indexOf('--mode') + 1], 'accept-edits');
  assert.equal(argv[argv.indexOf('--add-dir') + 1], fs.realpathSync(path.dirname(SERVER)));
  assert.equal(argv[argv.indexOf('--conversation') + 1], 'abc_123');
  assert.equal(argv[argv.indexOf('--print-timeout') + 1], '15m'); // the default
  assert.ok(!argv.includes('--model') && !argv.includes('--effort') && !argv.includes('--dangerously-skip-permissions'));
});

test('agy_run rejects bad arguments before starting agy', async () => {
  const server = await serve();
  const cases = [
    [{ prompt: '' }, /prompt must be a non-empty string/],
    [{ prompt: '   ' }, /prompt must be a non-empty string/],
    [{ prompt: 'x', mode: 'skip' }, /mode must be one of: plan, accept-edits, auto, yolo/],
    [{ prompt: 'x', effort: 'ultra' }, /effort must be one of: low, medium, high, xhigh, max/],
    [{ prompt: 'x', timeout_minutes: 0 }, /timeout_minutes must be an integer from 1 to 60/],
    [{ prompt: 'x', timeout_minutes: 61 }, /timeout_minutes must be an integer from 1 to 60/],
    [{ prompt: 'x', timeout_minutes: 2.5 }, /timeout_minutes must be an integer from 1 to 60/],
    [{ prompt: 'x', cwd: path.join(os.tmpdir(), 'agy-mcp-no-such-dir') }, /cwd is not an accessible directory/],
    [{ prompt: 'x', cwd: SERVER }, /cwd is not a directory/],
    [{ prompt: 'x', conversation_id: 'id; rm -rf /' }, /conversation_id must be the id returned by a previous agy_run/],
    [{ prompt: 'x', add_dirs: [path.dirname(SERVER), path.join(os.tmpdir(), 'agy-mcp-no-such-dir')] }, /add_dirs is not an accessible directory/],
  ];
  for (const [args, expected] of cases) {
    const reply = await run(server, args);
    assert.equal(reply.result.isError, true, JSON.stringify(args));
    assert.match(bodyOf(reply), expected);
  }
  assert.equal(fs.existsSync(`${server.record}.argv.json`), false);
});

test('without cwd, agy works in the session project ZCode started the server for', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-project-'));
  const named = await serve({ ZCODE_PROJECT_DIR: project });
  await run(named, { prompt: 'x' });
  assert.equal(fs.realpathSync(named.recorded().cwd), fs.realpathSync(project)); // Windows may spell the temp directory either way
  const unnamed = await serve({ ZCODE_PROJECT_DIR: undefined, CLAUDE_PROJECT_DIR: undefined });
  await run(unnamed, { prompt: 'x' });
  assert.equal(unnamed.recorded().cwd, process.cwd());
  fs.rmSync(project, { recursive: true, force: true });
});

test('AGY_MCP_ALLOWED_ROOTS confines cwd and add_dirs', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-root-')));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const server = await serve({ AGY_MCP_ALLOWED_ROOTS: root });

  assert.match(bodyOf(await run(server, { prompt: 'x', cwd: path.dirname(SERVER) })), /cwd .* is outside the directories this server may use/);
  assert.notEqual((await run(server, { prompt: 'x', cwd: project })).result.isError, true);
  assert.equal(server.recorded().cwd, fs.realpathSync(project));
  assert.match(
    bodyOf(await run(server, { prompt: 'x', cwd: project, add_dirs: [os.tmpdir()] })),
    /add_dirs .* is outside the directories this server may use/,
  );
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // agy's own subprocesses let go of it a moment after it exits
});

test('agy_run reports sign-in failures and print timeouts with the partial output', async () => {
  const server = await serve();
  const auth = bodyOf(await run(server, { prompt: 'FAIL_AUTH please' }));
  assert.match(auth, /^agy failed: Eligibility check failed: UNAUTHENTICATED \(code 401\)\nHint: The agy CLI is not signed in on this machine\./);
  assert.match(auth, /agy status: \{"short_error":"not authenticated","status":"UNAUTHENTICATED"/);
  assert.match(auth, /conversation_id: fake-conv-1 \(pass it as conversation_id to continue\)/);

  const timeout = bodyOf(await run(server, { prompt: 'FAIL_TIMEOUT please' }));
  assert.match(timeout, /^agy timed out: print timeout after 1m0s with the turn still in progress; the response is partial\nHint: The turn hit timeout_minutes before finishing\./);
  assert.match(timeout, /Partial output produced before the timeout:\nPartial answer so far$/);
});

test('a turn that ended with SUCCESS but no text reports the auto-denial from agy stderr', async () => {
  const server = await serve();
  const body = bodyOf(await run(server, { prompt: 'EMPTY_DENIED please' }));
  assert.match(body, /^\(agy produced no answer text\)\nagy stderr:\njetski: no output produced — a tool required the "command" permission/);
  assert.match(body, /tools: run_command\(Remove-Item C:\\temp\) \[denied\]/); // the tool summary still tells which call it was
});

test('a cancelled call gets no response, its agy process tree is killed, and the server stays healthy', async () => {
  const server = await serve();
  const call = run(server, { prompt: 'HANG please' }, 'tok-1'); // deliberately not awaited: it must never answer
  await waitFor(() => fs.existsSync(`${server.record}.pid`));
  const pid = server.fakePid();
  assert.equal(isAlive(pid), true);

  server.notify('notifications/cancelled', { requestId: call.id, reason: 'user stopped' });
  await waitFor(() => !isAlive(pid), { timeout: 15_000 });
  const reply = await Promise.race([call, new Promise((resolve) => setTimeout(() => resolve('no reply'), 1_500))]);
  assert.equal(reply, 'no reply');
  assert.deepEqual(server.stray, []);
  assert.deepEqual((await server.request('ping')).result, {});
});

test('a run that ignores --print-timeout is terminated at the hard deadline', async () => {
  // 1 minute of print timeout minus 57 s of grace: the backstop fires 3 s after the start.
  const server = await serve({ AGY_MCP_DEFAULT_TIMEOUT_MINUTES: '1', AGY_MCP_HARD_TIMEOUT_GRACE_MS: '-57000' });
  const body = bodyOf(await run(server, { prompt: 'HANG please' }));
  assert.match(body, /^agy did not stop within 1 min plus the grace period and was terminated\./);
  assert.match(body, /Partial output produced before the termination:\nWorking on it…$/);
  assert.equal(isAlive(server.fakePid()), false);
});

test('only the configured number of runs may be in flight', async () => {
  const server = await serve({ AGY_MCP_MAX_CONCURRENT: '1' });
  const first = run(server, { prompt: 'HANG please' }); // not awaited: it is cancelled below
  await waitFor(() => fs.existsSync(`${server.record}.pid`));
  assert.match(bodyOf(await run(server, { prompt: 'x' })), /agy is busy: 1 run\(s\) already in progress \(limit 1\)/);

  server.notify('notifications/cancelled', { requestId: first.id });
  await waitFor(() => !isAlive(server.fakePid()), { timeout: 15_000 });
  await new Promise((resolve) => setTimeout(resolve, 500)); // the cancelled run has to settle before its slot is freed
  assert.notEqual((await run(server, { prompt: 'x' })).result.isError, true); // the slot is free again
});

test('a prompt too long for the command line travels through a file agy reads itself', async () => {
  const server = await serve();
  const prompt = `Do the thing. ${'x'.repeat(25_000)}`;
  assert.notEqual((await run(server, { prompt })).result.isError, true);
  const { argv, promptFileBytes } = server.recorded();
  const sent = argv.at(-1);
  assert.match(sent, /^The request for this turn is too long to pass on the command line, so it was saved as a file\. Read .+ in full first/);
  assert.equal(promptFileBytes, Buffer.byteLength(prompt)); // the file was complete while agy was running
  assert.equal(path.dirname(/Read (.+?) in full first/.exec(sent)[1]), argv[argv.indexOf('--add-dir') + 1]);
  assert.equal(fs.existsSync(/Read (.+?) in full first/.exec(sent)[1]), false); // and is removed afterwards
});

test('output over AGY_MCP_MAX_OUTPUT_CHARS is clipped, spilled to a file, and keeps its footer', async () => {
  const server = await serve({ AGY_MCP_MAX_OUTPUT_CHARS: '2000' });
  const body = bodyOf(await run(server, { prompt: 'LONG answer please' }));
  assert.match(body, /^y{2000}\n\n\[output truncated at 2000 characters; the full output is saved in (.+)\]\n\n---\n/);
  const file = /saved in (.+)\]/.exec(body)[1];
  assert.equal(fs.readFileSync(file, 'utf8').trimEnd(), 'y'.repeat(5_000));
  assert.match(body, /conversation_id: fake-conv-1/);
  fs.rmSync(file, { force: true });
});

test('progress notifications go only to clients that asked for them', async () => {
  const quiet = await serve();
  await run(quiet, { prompt: 'x' });
  assert.equal(quiet.notifications.length, 0);

  const loud = await serve();
  await run(loud, { prompt: 'x' }, 'progress-42');
  const updates = loud.notifications.filter((message) => message.method === 'notifications/progress');
  assert.deepEqual(
    updates.map((message) => message.params.progress),
    updates.map((_, index) => index + 1), // strictly increasing, as the protocol requires
  );
  assert.ok(updates.every((message) => message.params.progressToken === 'progress-42'));
  assert.match(updates[0].params.message, /^\d+s · tool run_command: npm test$/);
});

test('agy_models and agy_usage wrap the matching agy commands', async () => {
  const server = await serve();
  assert.equal(
    bodyOf(await server.request('tools/call', { name: 'agy_models', arguments: {} })),
    [
      'agy 1.5.13-fake — models available to the signed-in account:',
      '',
      'gemini-4-hydrogen-high   Gemini 4 Hydrogen (High)',
      'claude-sonnet-5-5   Claude Sonnet 5.5',
      '',
      'Pass a slug as `model` to agy_run (omit it for the account default). Slugs ending in -low/-medium/-high/-xhigh/-max already include an effort level; agy_run strips that suffix when you also pass `effort`.',
    ].join('\n'),
  );
  const usage = bodyOf(await server.request('tools/call', { name: 'agy_usage', arguments: {} }));
  assert.equal(usage, 'Antigravity quota for the signed-in account, as reported by `agy -p /usage`:\n\nGemini Models   97% left');
  assert.deepEqual(server.recorded().argv, ['-p', '/usage']);
});

test('a missing agy binary is reported as a tool error, not a crash', async () => {
  const server = await serve({ AGY_MCP_BIN: path.join(os.tmpdir(), 'definitely-not-agy.exe') });
  assert.match(bodyOf(await run(server, { prompt: 'x' })), /Could not start the agy CLI: spawn .* ENOENT.*AGY_MCP_BIN/);
  assert.match(bodyOf(await server.request('tools/call', { name: 'agy_models', arguments: {} })), /Could not start the agy CLI/);
  assert.deepEqual((await server.request('ping')).result, {});
  if (process.platform === 'win32') {
    const shim = await serve({ AGY_MCP_BIN: 'agy.cmd' });
    assert.match(bodyOf(await run(shim, { prompt: 'x' })), /is a shell shim/);
  }
});

test('closing stdin terminates a run that is still in progress', async () => {
  const server = await serve();
  void run(server, { prompt: 'HANG please' });
  await waitFor(() => fs.existsSync(`${server.record}.pid`));
  const pid = server.fakePid();
  await server.stop();
  await waitFor(() => !isAlive(pid), { timeout: 15_000 });
});

test('a server killed outright does not leave its agy run behind', async () => {
  const server = await serve();
  void run(server, { prompt: 'HANG please' });
  await waitFor(() => fs.existsSync(`${server.record}.pid`));
  const pid = server.fakePid();
  assert.equal(isAlive(pid), true);
  process.kill(server.child.pid); // what ZCode does to an MCP server on reload: no shutdown code runs
  await waitFor(() => !isAlive(pid), { timeout: 15_000 }); // the launcher saw its lifeline close and ended agy
  await waitFor(() => !isAlive(server.child.pid), { timeout: 10_000 });
});

test('on start, the MCP server brings the bridge up (what keeps the model picker working)', async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-bridge-'));
  let pid = null;
  try {
    const server = await serve({ AGY_MCP_BOOTSTRAP_BRIDGE: '1', AGY_BRIDGE_PORT: String(port), AGY_BRIDGE_DATA_DIR: dataDir });
    let health = null;
    for (const deadline = Date.now() + 15_000; health === null && Date.now() < deadline; ) {
      if (await isBridgeUp(port)) health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(health?.service, 'agy-bridge');
    pid = health.pid;
    assert.equal(health.busy, 0);
    assert.equal(path.resolve(health.entry), path.resolve(path.join(path.dirname(SERVER), 'bridge.mjs'))); // says where it was started from, so another installation's bridge can be told apart
    assert.ok(isAlive(pid));
    assert.deepEqual((await server.request('ping')).result, {}); // the server itself is not held up by it
    await server.stop();
    assert.ok(isAlive(pid)); // the bridge is its own process: it outlives the session that started it
  } finally {
    if (pid !== null && isAlive(pid)) process.kill(pid);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
