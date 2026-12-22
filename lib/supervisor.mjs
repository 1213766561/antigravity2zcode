/**
 * Keeps the Anthropic-compatible bridge (bridge.mjs) listening while a ZCode
 * session is open, so the Antigravity models registered in the model picker
 * keep answering.
 *
 * The MCP server calls into this when it starts: ZCode starts that server for
 * every session, which makes it a convenient place to bring the bridge up. The
 * bridge runs as its own detached process, so it outlives the session that
 * started it where the host allows that; the periodic check covers the cases
 * where it is torn down anyway.
 *
 * Outliving sessions has a cost: after the plugin is updated or re-installed,
 * the bridge of the previous installation is still the one answering. A server
 * that finds such a bridge replaces it — only while it is idle, and a bounded
 * number of times, so two installations never keep swapping the bridge.
 */

import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { VERSION } from './agy-core.mjs';

export const BRIDGE_ENTRY = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
export const DEFAULT_PORT = 18765;
// Enough for an update or two; beyond that the bridge stays until the machine restarts.
const MAX_REPLACEMENTS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sameEntry = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** What the bridge on the port reports about itself, or null when no bridge answers. */
export function bridgeHealth(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    let settled = false;
    let request;
    const settle = (health) => {
      if (settled) return;
      settled = true;
      request.destroy(); // a one-off socket: nothing may linger for process.exit() to trip over
      resolve(health);
    };
    request = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs, agent: false }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          // something else listens here
        }
        settle(parsed?.service === 'agy-bridge' ? parsed : null);
      });
      response.on('error', () => settle(null));
    });
    request.on('timeout', () => settle(null));
    request.on('error', () => settle(null));
  });
}

export async function isBridgeUp(port, timeoutMs) {
  return (await bridgeHealth(port, timeoutMs)) !== null;
}

/** Ask the bridge on the port to exit. False when it did not accept (an older bridge has no such route). */
function retire(port) {
  return new Promise((resolve) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: '/shutdown', method: 'POST', agent: false, timeout: 3_000, headers: { 'content-length': '0' } },
      (response) => {
        response.resume();
        response.on('end', () => {
          request.destroy();
          resolve(response.statusCode === 200);
        });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
    request.on('error', () => resolve(false));
    request.end();
  });
}

/**
 * Make sure a bridge listens on the port. Resolves to:
 *   'up'       a bridge answers, and `stale` does not call it another installation's
 *   'busy'     another installation's bridge answers but is running a turn
 *   'kept'     another installation's bridge refused to make room
 *   'started'  this installation's bridge was started
 *   'replaced' another installation's idle bridge was retired and this installation's started
 *   'failed'   this installation's bridge did not come up within 8 s
 */
export async function ensureBridge({ port = DEFAULT_PORT, log = () => {}, env = process.env, stale = null } = {}) {
  const health = await bridgeHealth(port);
  let replacing = false;
  if (health) {
    if (!stale?.(health)) return 'up';
    if ((health.busy ?? 0) > 0) return 'busy';
    replacing = true;
    if (!(await retire(port))) return 'kept';
    const gone = Date.now() + 5_000;
    while (Date.now() < gone && (await bridgeHealth(port))) await sleep(200);
    if (await bridgeHealth(port)) return 'busy';
  }
  const child = spawn(process.execPath, [BRIDGE_ENTRY, '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.on('error', (error) => log('could not start the bridge', error));
  child.unref();
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    await sleep(250);
    if (await isBridgeUp(port)) {
      log(`bridge listening on 127.0.0.1:${port} (pid ${child.pid})`);
      return replacing ? 'replaced' : 'started';
    }
  }
  log('bridge did not come up within 8 s');
  return 'failed';
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** True when `running` is strictly older than `current` (falls back to inequality for non-semver tags). */
function isOlderVersion(running, current) {
  const a = parseSemver(running);
  const b = parseSemver(current);
  if (!a || !b) return Boolean(running && current && running !== current);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/** Report why a running bridge should be replaced ('entry' | 'version'), or false when it matches or is newer than this installation. */
export function isStaleBridge(health, { entry = BRIDGE_ENTRY, version = VERSION } = {}) {
  // A bridge that does not say where it was started from predates this check and is left alone.
  if (!health?.entry) return false;
  if (!sameEntry(health.entry, entry)) return 'entry';
  if (health.version && isOlderVersion(health.version, version)) return 'version';
  return false;
}

/**
 * Check now and then every `intervalMs`; the bridge can be torn down with the
 * session that started it. Returns a function that stops the checks and waits
 * for a check still in flight, so the caller can exit over quiet handles.
 */
export function keepBridgeUp({ port = DEFAULT_PORT, log = () => {}, intervalMs = 30_000, env = process.env } = {}) {
  let current = null;
  let replacements = 0;
  let givenUp = false;
  const stale = (health) => {
    if (givenUp) return false;
    const reason = isStaleBridge(health);
    if (!reason) return false;
    log(
      reason === 'entry'
        ? `the bridge on 127.0.0.1:${port} was started from ${health.entry}; replacing it with this installation's`
        : `the bridge on 127.0.0.1:${port} is v${health.version}, older than v${VERSION}; replacing it`,
    );
    return true;
  };
  const tick = () => {
    current = ensureBridge({ port, log, env, stale })
      .then((outcome) => {
        if (outcome === 'replaced' && ++replacements >= MAX_REPLACEMENTS) givenUp = true;
        if (outcome === 'kept') givenUp = true;
      })
      .catch((error) => log('bridge check failed', error));
    return current;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await current;
  };
}
