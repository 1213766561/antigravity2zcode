#!/usr/bin/env node
/**
 * Runs agy on behalf of a server process and stops it when that process goes
 * away, even where it is killed outright: ZCode ends MCP servers that way on
 * reload, and a run left behind would keep spending quota — or keep editing
 * files in a write-enabled mode — with nobody watching.
 *
 * The server (server.mjs or bridge.mjs) keeps this process's stdin open for
 * as long as the run should live. Its end means the server is gone.
 *
 *   node agy-launcher.mjs <agy> <args…>            one headless run
 *   node agy-launcher.mjs --pipe <agy> acp --stdio  an ACP session: stdin is
 *                                                  the wire as well as the lifeline
 */

import { spawn } from 'node:child_process';
import { killTree } from './agy-core.mjs';

const PIPE = process.argv[2] === '--pipe';
const [bin, ...argv] = process.argv.slice(PIPE ? 3 : 2);
if (!bin) {
  console.error('AGY_MCP_SPAWN_ERROR: no executable given');
  process.exit(2);
}

const refuses = (message) => {
  console.error(`AGY_MCP_SPAWN_ERROR: ${message}`);
  process.exit(127);
};
const isScript = /\.(?:mjs|cjs|js)$/i.test(bin);
if (isScript) argv.unshift(bin); // a Node script (the test suite's fake agy): run it with this Node
else if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
  refuses(`${bin} is a shell shim, which cannot be spawned safely. Set AGY_MCP_BIN to the real agy executable.`);
}

const child = spawn(isScript ? process.execPath : bin, argv, {
  stdio: [PIPE ? 'pipe' : 'ignore', 'inherit', 'inherit'],
  windowsHide: true,
});
const stop = () => killTree(child);
process.stdin.on('end', stop); // the server that asked for this run is gone
process.stdin.on('error', stop);
if (PIPE) {
  process.stdin.pipe(child.stdin); // the server's end of the pipe closes with it, which agy reads as EOF
  child.stdin.on('error', () => {});
}
process.stdin.resume(); // which keeps this process alive: it has to exit explicitly once agy is done
child.on('error', (error) => refuses(error.message));
child.on('close', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
