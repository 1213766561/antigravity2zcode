// A minimal MCP stdio client for talking to server.mjs from the tests.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server.mjs');
export const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agy.mjs');

export async function waitFor(predicate, { timeout = 10_000, interval = 50 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(`condition not met within ${timeout} ms`);
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Start server.mjs. Without `bin` it talks to the real `agy` on PATH, so that
 * mode is only for the smoke test.
 */
export async function startServer({ bin = FAKE_AGY, env = {} } = {}) {
  const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-test-')), 'record');
  const merged = {
    ...process.env,
    ...(bin ? { AGY_MCP_BIN: bin, FAKE_AGY_RECORD: record } : {}),
    AGY_MCP_ALLOWED_ROOTS: '',
    AGY_MCP_DEBUG: '1',
    // the tests start many servers; none of them should try to bring the bridge up
    AGY_MCP_BOOTSTRAP_BRIDGE: '0',
    ...env,
  };
  // `undefined` in `env` means "as if ZCode had not set this variable".
  for (const [name, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[name];
  }
  const child = spawn(process.execPath, [SERVER], { env: merged, stdio: ['pipe', 'pipe', 'pipe'] });
  const server = { child, record, stderr: '', stray: [], notifications: [] };
  const pending = new Map();
  let nextId = 1;
  readline.createInterface({ input: child.stderr }).on('line', (line) => {
    server.stderr += `${line}\n`;
  });
  readline
    .createInterface({ input: child.stdout })
    .on('line', (line) => {
      const message = JSON.parse(line);
      const settle = pending.get(message.id);
      if (settle) {
        pending.delete(message.id);
        settle(message);
      } else if (message.method) {
        server.notifications.push(message);
      } else {
        server.stray.push(message); // a response nobody is waiting for, e.g. to a cancelled request
      }
    });
  server.request = (method, params = {}, progressToken = undefined) => {
    const id = nextId++;
    const promise = new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: progressToken === undefined ? params : { ...params, _meta: { progressToken } },
        })}\n`,
      );
    });
    promise.id = id;
    return promise;
  };
  server.notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };
  /** What the last spawned agy was called with. */
  server.recorded = () => JSON.parse(fs.readFileSync(`${server.record}.argv.json`, 'utf8'));
  server.fakePid = () => Number(fs.readFileSync(`${server.record}.pid`, 'utf8'));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  server.stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end();
    await exited;
    fs.rmSync(path.dirname(record), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  await waitFor(() => server.stderr.includes('ready'));
  return server;
}
