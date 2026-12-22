// One real round trip through the bridge against the installed agy CLI (uses a
// little quota): a single read-only request on a base model with the thinking
// level the picker would send. Run with `npm run smoke`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeConfig, createBridge } from '../../lib/bridge.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-smoke-'));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-smoke-ws-'));
fs.writeFileSync(path.join(workspace, 'notes.txt'), 'The launch codename is ORCHID-7.\n');
const server = createBridge(bridgeConfig({ ...process.env, AGY_BRIDGE_DATA_DIR: dataDir, AGY_BRIDGE_PORT: '1' }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const payload = {
  model: 'gemini-4-neon', // a base slug, as registered in ZCode
  max_tokens: 1024,
  output_config: { effort: 'low' }, // what ZCode sends for the picker's thinking level
  system: `You are the host agent.\nPrimary working directory: ${workspace}\n`,
  tools: [{ name: 'bash', description: 'the host shell', input_schema: { type: 'object' } }],
  messages: [{ role: 'user', content: 'Read notes.txt in the current directory and tell me the launch codename it mentions. Answer with the codename only.' }],
};

let failed = false;
try {
  const started = Date.now();
  const response = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(payload) });
  const message = await response.json();
  console.log(`-> ${response.status} in ${((Date.now() - started) / 1000).toFixed(1)}s\n${JSON.stringify({ model: message.model, stop_reason: message.stop_reason, usage: message.usage, content: message.content, error: message.error }, null, 1)}\n`);
  failed ||= message.type !== 'message' || !message.content?.[0]?.text.startsWith('ORCHID-7');
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
// exitCode rather than process.exit(): exiting over fetch's closing sockets aborts on Windows.
process.exitCode = failed ? 1 : 0;
console.log(failed ? 'BRIDGE SMOKE TEST FAILED' : 'BRIDGE SMOKE TEST PASSED');
