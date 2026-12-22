// agy_register, the model-picker half of the plugin, end to end through the
// MCP server: the fake agy's ACP mode is asked for its models, and a copy of a
// model registry stands in for ZCode's. Run with `npm test`.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers/harness.mjs';

// Another provider with a key, as the real registry has: it has to come through every write unchanged.
const OTHER_PROVIDER = { providerId: 'other', providerName: 'Other', config: { group: 'standard-personal', access: { type: 'api-key', apiKey: 'sk-other-secret' } } };
const OTHER_RULE = { providerId: 'other', modelId: 'other-1', config: { properties: { contextWindow: 200_000 } } };
const registry = () => ({
  version: 1,
  config: {
    providerOrder: ['builtin', 'other'],
    providerConfigRules: { providerRules: [{ providerId: 'builtin', providerName: 'Builtin' }, OTHER_PROVIDER] },
    modelConfigRules: { providerModelRules: [OTHER_RULE], manualProviderModelRules: [] },
  },
});

const servers = [];
const ports = []; // every port a test let the tool start a bridge on
const folders = [];
const register = (server, args) => server.request('tools/call', { name: 'agy_register', arguments: args });
const textOf = (reply) => {
  assert.ok(reply.result, `expected a result, got ${JSON.stringify(reply)}`);
  return reply.result.content[0].text;
};
after(async () => {
  await Promise.all(servers.map((server) => server.stop()));
  // A bridge is its own process and outlives the server that started it, however the test ended.
  for (const port of ports) {
    try {
      const health = await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_500) })).json();
      if (health?.service === 'agy-bridge') process.kill(health.pid);
    } catch {
      // nothing listens there any more
    }
  }
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A server whose registry is a fresh copy; `file` holds the original text until the first write. */
async function setup(extraEnv = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-register-test-'));
  folders.push(folder);
  const file = path.join(folder, 'provider_config.json');
  const original = `${JSON.stringify(registry(), null, 2)}\n`;
  fs.writeFileSync(file, original);
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  ports.push(port);
  const server = await startServer({
    env: { AGY_ZCODE_PROVIDER_FILE: file, AGY_BRIDGE_PORT: String(port), AGY_CATALOG_SETTLE_MS: '300', ...extraEnv },
  });
  servers.push(server);
  return { server, file, original, port };
}

const mine = (rule) => rule.providerId === 'agy-bridge';

test('without apply, agy_register changes nothing and reports what agy says about its models', async () => {
  const { server, file, original, port } = await setup();
  const text = textOf(await register(server, {}));
  assert.match(text, /^would register : provider "Antigravity \(agy CLI\)" with 4 model\(s\)$/m);
  assert.match(text, /^ {2}gemini-4-neon\s+1,048,576 tokens {2}low \/ medium \/ high \/ xhigh$/m);
  // same window as the model before it: agy sends no update for it, which is how it is read
  assert.match(text, /^ {2}gemini-4-hydrogen\s+1,048,576 tokens {2}low \/ medium \/ high \/ xhigh$/m);
  assert.match(text, /^ {2}claude-sonnet-5-5\s+1,000,000 tokens {2}low \/ medium \/ high$/m);
  assert.match(text, /^ {2}gemini-pro-orchestrator\s+1,048,576 tokens {2}\(no thinking levels\)$/m);
  assert.match(text, /bridge v\d+\.\d+\.\d+ \(pid \d+\) on http:\/\/127\.0\.0\.1:\d+/);
  assert.match(text, /Dry run\. Nothing was written\.$/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1); // no backup either
});

test('with apply, agy_register writes the provider with complete rules and leaves every other entry alone', async () => {
  const { server, file, original, port } = await setup();
  const text = textOf(await register(server, { apply: true }));
  assert.match(text, /^registered {5}: provider "Antigravity \(agy CLI\)" with 4 model\(s\)$/m);
  assert.match(text, /^untouched {6}: yes \(2 other provider\(s\), 1 other model rule\(s\) verified unchanged\)$/m);
  assert.match(text, /are then listed under "Antigravity \(agy CLI\)" in the model picker\.$/);

  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.config.providerOrder, ['builtin', 'other', 'agy-bridge']);
  const providers = after.config.providerConfigRules.providerRules;
  assert.deepEqual(providers.slice(0, 2), [{ providerId: 'builtin', providerName: 'Builtin' }, OTHER_PROVIDER]);
  const ids = ['gemini-4-neon', 'gemini-4-hydrogen', 'claude-sonnet-5-5', 'gemini-pro-orchestrator'];
  assert.deepEqual(providers[2], {
    providerId: 'agy-bridge',
    providerName: 'Antigravity (agy CLI)',
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey: 'agy-bridge-local' },
      api: { type: 'anthropic-messages', baseUrl: `http://127.0.0.1:${port}` },
      personalModelIds: ids,
      modelOrder: ids,
    },
  });

  const rules = after.config.modelConfigRules.providerModelRules;
  assert.deepEqual(rules[0], OTHER_RULE);
  assert.deepEqual(rules.filter(mine).map((rule) => rule.modelId), ids);
  const claude = rules.find((rule) => rule.modelId === 'claude-sonnet-5-5');
  assert.deepEqual(claude, {
    providerId: 'agy-bridge',
    modelId: 'claude-sonnet-5-5',
    config: {
      properties: {
        contextWindow: 1_000_000,
        inputFormat: { supportsText: true, supportsImage: true, supportsVideo: false, supportsAudio: false, supportsPdf: true },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: false,
        requiresMfjsToolSchema: false,
      },
      optionSpecs: {
        maxOutputTokens: { max: 65_536 },
        reasoningLevel: { values: ['low', 'medium', 'high'], map: '{\n  "output_config": {\n    "effort": reasoningLevel\n  }\n}' },
      },
    },
  });
  const orchestrator = rules.find((rule) => rule.modelId === 'gemini-pro-orchestrator');
  assert.deepEqual(orchestrator.config.optionSpecs.reasoningLevel, { values: ['enabled'], map: '{}' });
  assert.equal(rules.find((rule) => rule.modelId === 'gemini-4-hydrogen').config.properties.contextWindow, 1_048_576);

  const backup = /backup {9}: (.+)$/m.exec(text)?.[1];
  assert.ok(backup && fs.existsSync(backup), text);
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
});

test('registering again replaces the earlier rules instead of adding to them', async () => {
  const { server, file, port } = await setup();
  await register(server, { apply: true });
  await register(server, { apply: true });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.config.providerOrder.filter((id) => id === 'agy-bridge').length, 1);
  assert.equal(after.config.providerConfigRules.providerRules.filter(mine).length, 1);
  assert.equal(after.config.modelConfigRules.providerModelRules.filter(mine).length, 4);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.bak-')).length, 2); // one backup per write
});

test('with remove, agy_register takes the registration out again', async () => {
  const { server, file, original, port } = await setup();
  await register(server, { apply: true });

  const preview = textOf(await register(server, { remove: true }));
  assert.match(preview, /^Would remove "Antigravity \(agy CLI\)" and its model rules/m);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).config.providerOrder.includes('agy-bridge'), true);

  const text = textOf(await register(server, { apply: true, remove: true }));
  assert.match(text, /^Removed "Antigravity \(agy CLI\)" and its model rules from ZCode's model registry\.$/m);
  assert.match(text, /untouched {6}: yes \(2 other provider\(s\), 1 other model rule\(s\) verified unchanged\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), registry()); // back to what was there, other providers included
  assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.bak-')).length, 2);
});

test('removing a registration that is not there says so, and asks agy for nothing', async () => {
  const { server, file, original } = await setup();
  const text = textOf(await register(server, { apply: true, remove: true }));
  assert.match(text, /^There is no "Antigravity \(agy CLI\)" in ZCode's model registry \(.*\), so there is nothing to remove\.$/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(`${server.record}.argv.json`), false); // agy was never started
});

test('agy_register rejects arguments it does not understand before touching anything', async () => {
  const { server, file, original } = await setup();
  const reply = await register(server, { apply: 'yes' });
  assert.equal(reply.result.isError, true);
  assert.match(textOf(reply), /apply must be true or false\./);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('an agy that cannot be started is reported with the reason, not as an internal error', async () => {
  const { server, file, original } = await setup({ AGY_MCP_BIN: path.join(os.tmpdir(), 'definitely-not-agy.exe') });
  const reply = await register(server, { apply: true });
  assert.equal(reply.result.isError, true);
  assert.match(textOf(reply), /agy could not be asked about its models: .*ENOENT/s);
  assert.doesNotMatch(textOf(reply), /internal error/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('a registry that is not there yet is explained, and nothing is created', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-register-test-'));
  folders.push(folder);
  const server = await startServer({ env: { AGY_ZCODE_PROVIDER_FILE: path.join(folder, 'provider_config.json'), AGY_BRIDGE_PORT: '1' } });
  servers.push(server);
  const reply = await register(server, { apply: true, remove: true });
  assert.equal(reply.result.isError, true);
  assert.match(textOf(reply), /ZCode's model registry does not exist yet \(.*\)\. Open ZCode's model settings once/);
  assert.equal(fs.existsSync(path.join(folder, 'provider_config.json')), false);
});
