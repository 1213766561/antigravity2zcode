// One real round trip against the installed agy CLI (uses a little quota).
// Run with `npm run smoke`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './harness.mjs';

const server = await startServer({ bin: null });
const text = (reply) => (reply.error ? `JSON-RPC error ${JSON.stringify(reply.error)}` : reply.result.content[0].text);
let failed = false;
let cwd;
try {
  const init = await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  console.log(`initialize -> ${init.result.serverInfo.name} ${init.result.serverInfo.version}, protocol ${init.result.protocolVersion}`);
  console.log(`tools/list -> ${(await server.request('tools/list')).result.tools.map((tool) => tool.name).join(', ')}`);

  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-smoke-'));
  fs.writeFileSync(path.join(cwd, 'notes.txt'), 'The launch codename is ORCHID-7.\n');
  const started = Date.now();
  const run = await server.request(
    'tools/call',
    { name: 'agy_run', arguments: { prompt: 'Read notes.txt in the current directory and tell me the launch codename it mentions. Answer with the codename only.', cwd, mode: 'plan', timeout_minutes: 4 } },
    'smoke-progress',
  );
  const progress = server.notifications.filter((message) => message.method === 'notifications/progress');
  console.log(`agy_run -> ${((Date.now() - started) / 1000).toFixed(1)}s, ${progress.length} progress notification(s)\n${text(run)}\n`);
  failed ||= Boolean(run.result?.isError);

  const models = await server.request('tools/call', { name: 'agy_models', arguments: {} });
  console.log(`agy_models ->\n${text(models).split('\n').slice(0, 6).join('\n')}\n…`);
  failed ||= Boolean(models.result?.isError);

  const usage = await server.request('tools/call', { name: 'agy_usage', arguments: {} });
  console.log(`agy_usage ->\n${text(usage)}\n`);
  failed ||= Boolean(usage.result?.isError);
} finally {
  await server.stop();
  fs.rmSync(cwd, { recursive: true, force: true });
}
// exitCode rather than process.exit(): exiting over a closing stdio pipe aborts on Windows.
process.exitCode = failed ? 1 : 0;
console.log(failed ? 'SMOKE TEST FAILED' : 'SMOKE TEST PASSED');
