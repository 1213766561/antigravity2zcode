// Decisions shared by both entry points that need no process to check: where
// agy is found, where its files go, how settings are read. Run with `npm test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VERSION, classifyFailure, defaultCwd, defaultDataDir, flag, resolveAgyBin } from '../lib/agy-core.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(root, '.zcode-plugin', 'plugin.json'), 'utf8'));

test('the version is the same in package.json, plugin.json and lib/agy-core.mjs', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.version, pkg.version);
  assert.equal(VERSION, pkg.version); // both entry points and the supervisor take it from here
  const marketplacePath = path.join(root, '..', 'marketplace.json');
  if (fs.existsSync(marketplacePath)) {
    const marketplace = JSON.parse(fs.readFileSync(marketplacePath, 'utf8'));
    const entry = marketplace.plugins?.find((plugin) => plugin.name === manifest.name);
    assert.equal(entry?.version, pkg.version);
  }
  const snapshotPath = path.join(root, '..', 'plugin-manifests', manifest.name, 'plugin.json');
  if (fs.existsSync(snapshotPath)) {
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    assert.deepEqual(snapshot, manifest);
  }
});

const LOCAL = 'C:/Users/someone/AppData/Local';
const installed = path.win32.join(LOCAL, 'agy', 'bin', 'agy.exe');
// A file system that only has the given files; paths are compared as written.
const only = (...files) => (file) => files.includes(file);

test('resolveAgyBin takes an explicit AGY_MCP_BIN as given', () => {
  assert.equal(resolveAgyBin({ AGY_MCP_BIN: ' C:/tools/agy.exe ' }, { platform: 'win32', exists: () => false }), 'C:/tools/agy.exe');
  assert.equal(resolveAgyBin({ AGY_MCP_BIN: 'agy' }, { platform: 'linux', exists: () => false }), 'agy');
});

test('resolveAgyBin finds agy on the PATH before its install location', () => {
  const env = { AGY_MCP_BIN: '', LOCALAPPDATA: LOCAL, PATH: 'C:\\Windows;"C:\\Program Files\\agy";C:\\Windows\\System32' };
  const onPath = path.win32.join('C:\\Program Files\\agy', 'agy.exe');
  assert.equal(resolveAgyBin(env, { platform: 'win32', exists: only(onPath, installed) }), 'agy'); // quoted PATH entries are common on Windows
  assert.equal(resolveAgyBin({ ...env, Path: env.PATH, PATH: undefined }, { platform: 'win32', exists: only(onPath) }), 'agy');
  assert.equal(resolveAgyBin({ ...env, PATH: '' }, { platform: 'win32', exists: only(installed) }), installed);
});

test('resolveAgyBin falls back to a plain "agy", and the start reports when there is none', () => {
  assert.equal(resolveAgyBin({ LOCALAPPDATA: LOCAL }, { platform: 'win32', exists: only() }), 'agy');
  assert.equal(resolveAgyBin({}, { platform: 'linux', exists: only() }), 'agy');
  assert.equal(resolveAgyBin({ PATH: '/usr/local/bin:/home/s/.local/bin' }, { platform: 'darwin', exists: only('/home/s/.local/bin/agy') }), 'agy');
  // no install location is guessed on platforms where it is not known
  assert.equal(resolveAgyBin({ LOCALAPPDATA: LOCAL }, { platform: 'linux', exists: only(installed) }), 'agy');
});

test('defaultDataDir: the plugin data directory when ZCode names one, else the temp directory', () => {
  const plugin = 'C:/Users/someone/.zcode/cli/plugins/data/agy@dev-x';
  assert.equal(defaultDataDir({ ZCODE_PLUGIN_DATA: plugin }), path.join(plugin, 'bridge'));
  assert.equal(defaultDataDir({ CLAUDE_PLUGIN_DATA: plugin }), path.join(plugin, 'bridge'));
  assert.equal(defaultDataDir({ ZCODE_PLUGIN_DATA: ' ' }), path.join(os.tmpdir(), 'agy-bridge'));
  assert.equal(defaultDataDir({ ZCODE_PLUGIN_DATA: plugin, AGY_BRIDGE_DATA_DIR: ' C:/elsewhere ' }), 'C:/elsewhere');
});

test('defaultCwd: the session project when ZCode names one, else the working directory', () => {
  assert.equal(defaultCwd({ ZCODE_PROJECT_DIR: 'C:/p' }), 'C:/p');
  assert.equal(defaultCwd({ ZCODE_PROJECT_DIR: 'C:/p', CLAUDE_PROJECT_DIR: 'C:/q' }), 'C:/p');
  assert.equal(defaultCwd({ CLAUDE_PROJECT_DIR: 'C:/q' }), 'C:/q');
  assert.equal(defaultCwd({}), process.cwd());
});

test('classifyFailure: a quota error names the two quota pools and suggests switching family', () => {
  const quota = classifyFailure({ error: 'Individual quota reached' }, '');
  assert.equal(quota.kind, 'quota');
  assert.match(quota.hint, /separate quota pools/);
  const exhausted = classifyFailure({ error: 'quota exceeded' }, 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED"}');
  assert.equal(exhausted.kind, 'quota');
});

test('flag reads the on values of both environment variables and plugin settings', () => {
  assert.equal(flag('1'), true);
  assert.equal(flag('true'), true);
  for (const value of ['0', 'false', '', undefined, 'yes']) assert.equal(flag(value), false, String(value));
});
