#!/usr/bin/env node
/**
 * The Anthropic-Messages-compatible bridge as a standalone process. This is
 * what the MCP server (server.mjs) starts on demand; run it by hand to keep
 * the Antigravity models available while no ZCode session is open:
 *
 *   node bridge.mjs [--port 18765]
 */

import { createBridge, SERVICE, VERSION, bridgeConfig } from './lib/bridge.mjs';

const args = process.argv.slice(2);
const env = { ...process.env };
const portFlag = args.indexOf('--port');
if (portFlag !== -1 && args[portFlag + 1]) env.AGY_BRIDGE_PORT = args[portFlag + 1];

let config;
try {
  config = bridgeConfig(env);
} catch (error) {
  console.error(`[${SERVICE}] ${error.message}`);
  process.exit(2);
}

// onClosed rather than exiting from inside: the tests embed the same server in their own process.
const server = createBridge({ ...config, onClosed: () => process.exit(0) });
server.on('error', (error) => {
  console.error(`[${SERVICE}] cannot listen on ${config.host}:${config.port}: ${error.message}`);
  process.exit(1);
});
server.listen(config.port, config.host, () => {
  console.error(`[${SERVICE}] v${VERSION} listening on http://${config.host}:${config.port} (agy: ${config.bin}, mode: ${config.mode}, data: ${config.dataDir})`);
});
const shutdown = () => {
  server.shutdown();
  setTimeout(() => process.exit(0), 1_500).unref(); // should agy's process tree resist being ended
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
