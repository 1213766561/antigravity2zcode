/**
 * What agy says about its own models, read through its ACP interface without
 * running a turn (no quota): the canonical model ids, the context window each
 * one reports, and the thinking levels each one accepts.
 *
 *   node lib/agy-catalog.mjs            print the catalog as JSON
 *
 * How it works: a new ACP session sends a usage update carrying the context
 * window of the selected model, and sends another only when that number
 * changes, so "no update after a switch" means "same window as before".
 * Switching the model and the thinking level goes through
 * session/set_config_option, which agy validates without a model call.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { LAUNCHER, killTree, resolveAgyBin } from './agy-core.mjs';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const SETTLE_MS = 4_000; // a usage update follows a switch within ~1.5 s; wait longer to be sure none comes
const OVERALL_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rejects with a message when agy cannot be asked, times out, or `signal` aborts. */
export async function readCatalog({ bin = resolveAgyBin(), log = () => {}, signal, settleMs = SETTLE_MS } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-catalog-'));
  // The launcher's --pipe mode: stdin carries the JSON-RPC traffic and, as for
  // every run, is the lifeline that ends agy when this process is killed outright.
  const agent = spawn(process.execPath, [LAUNCHER, '--pipe', bin, 'acp', '--stdio'], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  agent.stdin.on('error', () => {}); // a pipe agy has already closed is reported through the requests instead
  let stderr = '';
  agent.stderr.setEncoding('utf8');
  agent.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4_000);
  });

  const waiting = new Map(); // request id -> settle
  let nextId = 0;
  let usage = []; // usage updates not consumed yet
  const note = (message) => `${message}${stderr.trim() ? `\nagy stderr:\n${stderr.trim().slice(-1500)}` : ''}`;
  let timer;
  let onAbort;
  const expired = new Promise((_, reject) => {
    onAbort = () => reject(new Error('Cancelled.'));
    timer = setTimeout(() => reject(new Error(note('agy acp did not answer in time.'))), OVERALL_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  readline.createInterface({ input: agent.stdout }).on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.params?.update?.sessionUpdate === 'usage_update') usage.push(message.params.update);
    const settle = waiting.get(message.id);
    if (!settle) return;
    waiting.delete(message.id);
    settle(message);
  });
  agent.on('close', (code) => {
    // Includes a start the launcher refused: its marker is on stderr, which every error carries.
    const message = `agy acp exited (code ${code}) before the catalog was read.`;
    for (const settle of waiting.values()) settle({ error: { message } });
    waiting.clear();
  });
  const request = (method, params, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const limit = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(note(`agy acp did not answer ${method} within ${timeoutMs} ms.`)));
      }, timeoutMs);
      waiting.set(id, (message) => {
        clearTimeout(limit);
        if (message.error) reject(new Error(note(`${method} failed: ${message.error.message ?? JSON.stringify(message.error)}`)));
        else resolve(message.result);
      });
      agent.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  /** The context window agy reports after a change, or null when it sent nothing (the window did not change). */
  const reportedWindow = async (waitMs = settleMs) => {
    usage = [];
    const deadline = Date.now() + waitMs;
    while (usage.length === 0 && Date.now() < deadline) await sleep(100);
    return usage[0]?.size ?? null;
  };

  const work = async () => {
    const hello = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
    const opened = await request('session/new', { cwd, mcpServers: [] });
    const { sessionId } = opened;
    const option = (id) => (opened.configOptions ?? []).find((entry) => entry.id === id);
    const modelOption = option('model');
    if (!modelOption) throw new Error(note('the ACP session offers no model option.'));
    let window = await reportedWindow(20_000); // the session's first update carries the current model's window
    if (window === null) throw new Error(note('the ACP session sent no context window for the current model.'));

    const models = [];
    for (const entry of modelOption.options) {
      if (entry.value !== modelOption.currentValue) {
        await request('session/set_config_option', { sessionId, configId: 'model', value: entry.value });
        window = (await reportedWindow()) ?? window;
      }
      const thoughtLevels = [];
      if (option('thought_level')) {
        for (const level of LEVELS) {
          const offered = await request('session/set_config_option', { sessionId, configId: 'thought_level', value: level }, 8_000).then(
            () => true,
            () => false,
          );
          if (offered) thoughtLevels.push(level);
        }
      }
      models.push({ id: entry.value, name: entry.name, contextWindow: window, thoughtLevels });
      log(`${entry.value.padEnd(30)} window ${window}  levels ${thoughtLevels.join('/') || '(none)'}`);
    }

    // "No update" was read as "same window as before"; going back to the first
    // model must therefore produce an update exactly when its window differs.
    const first = models[0];
    await request('session/set_config_option', { sessionId, configId: 'model', value: first.id });
    const firstAgain = await reportedWindow();
    const consistent = first.contextWindow === models.at(-1).contextWindow ? firstAgain === null : firstAgain === first.contextWindow;
    return { agentVersion: hello.agentInfo?.version ?? null, readAt: new Date().toISOString(), consistent, models };
  };

  const running = work();
  running.catch(() => {}); // when the deadline wins, the work's own failure has nobody left to tell
  try {
    return await Promise.race([running, expired]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    agent.stdin.end();
    killTree(agent);
    await sleep(500);
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
    } catch {
      // agy may hold the directory for a moment longer; the OS temp cleaner will take it
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  readCatalog({ log: (message) => console.error(message) })
    .then((catalog) => {
      console.log(JSON.stringify(catalog, null, 2));
      process.exitCode = catalog.consistent ? 0 : 1;
    })
    .catch((error) => {
      console.error(`[agy-catalog] ${error.message}`);
      process.exitCode = 1;
    });
}
