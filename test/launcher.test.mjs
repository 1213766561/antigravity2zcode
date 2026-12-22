// The launcher that runs agy on behalf of a server (lib/agy-launcher.mjs):
// it must end agy when the server goes away, and otherwise stay out of the
// way. Run with `npm test`.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { FAKE_AGY, isAlive, waitFor } from './helpers/harness.mjs';

const LAUNCHER = fileURLToPath(new URL('../lib/agy-launcher.mjs', import.meta.url));
const record = path.join(os.tmpdir(), `agy-launcher-test-${process.pid}`);
const children = [];

/** Starts agy through the launcher the way a server does: stdin kept open as the lifeline. */
const start = (bin, args) => {
  const child = spawn(process.execPath, [LAUNCHER, bin, ...args], { env: { ...process.env, FAKE_AGY_RECORD: record }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', () => {});
  children.push(child);
  return child;
};
const exited = (child) => new Promise((resolve) => child.once('close', resolve));
after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end();
  }
  await Promise.all(children.map((child) => (child.exitCode === null && child.signalCode === null ? exited(child) : null)));
  fs.rmSync(`${record}.argv.json`, { force: true });
  fs.rmSync(`${record}.pid`, { force: true });
});

test('a run that ends by itself passes its exit code through', async () => {
  assert.equal(await exited(start(FAKE_AGY, ['-p', 'hello'])), 0);
  assert.equal(await exited(start(FAKE_AGY, ['-p', 'FAIL_AUTH please'])), 1); // agy's own exit code, not the launcher's opinion
});

test('closing the lifeline ends a run that is still going', async () => {
  fs.rmSync(`${record}.pid`, { force: true }); // an earlier test's record must not pass for this run's start
  const child = start(FAKE_AGY, ['-p', 'HANG please']);
  await waitFor(() => fs.existsSync(`${record}.pid`));
  const agyPid = Number(fs.readFileSync(`${record}.pid`, 'utf8'));
  assert.equal(isAlive(agyPid), true);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(isAlive(agyPid), true); // an open lifeline keeps the run alive
  const done = exited(child); // listened for before the lifeline ends: the launcher follows agy within milliseconds
  child.stdin.end(); // the server that asked for the run is gone
  await waitFor(() => !isAlive(agyPid), { timeout: 15_000 });
  await done;
});

test('an agy the launcher cannot start is reported on stderr with exit code 127', async () => {
  const child = start(path.join(os.tmpdir(), 'no-such-agy.exe'), ['-p', 'x']);
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  assert.equal(await exited(child), 127);
  assert.match(stderr, /^AGY_MCP_SPAWN_ERROR: spawn .*ENOENT/m);
});

test('--pipe: stdin carries the protocol to agy, and its end still means the server is gone', async () => {
  fs.rmSync(`${record}.pid`, { force: true }); // an earlier test's record must not pass for this run's start
  const child = spawn(process.execPath, [LAUNCHER, '--pipe', FAKE_AGY, 'acp', '--stdio'], {
    env: { ...process.env, FAKE_AGY_RECORD: record },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.on('data', () => {});
  children.push(child);
  const lines = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  await waitFor(() => lines.length >= 2);
  assert.deepEqual(JSON.parse(lines[0]), {
    jsonrpc: '2.0',
    id: 1,
    result: { protocolVersion: 1, agentInfo: { name: 'fake-agy', version: '1.5.13-fake' } },
  });
  assert.deepEqual(JSON.parse(lines[1]), { jsonrpc: '2.0', id: 2, result: {} });
  const agyPid = Number(fs.readFileSync(`${record}.pid`, 'utf8'));
  assert.equal(isAlive(agyPid), true);
  const done = exited(child);
  child.stdin.end(); // the server that held the other end is gone
  await waitFor(() => !isAlive(agyPid), { timeout: 15_000 });
  await done;
});
