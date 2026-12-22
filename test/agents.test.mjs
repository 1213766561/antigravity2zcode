// Static checks for the plugin-shipped agy subagents: no agy, no quota.
// Run with `npm test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, '.zcode-plugin', 'plugin.json'), 'utf8'));
const agentsDir = path.join(root, 'agents');

const EXPECTED_MODELS = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-argon',
];

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(match, 'agent file has no frontmatter');
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z][A-Za-z0-9]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    meta[pair[1]] = pair[2].replace(/^"(.*)"$/, '$1').trim();
  }
  return meta;
}

test('manifest registers the agents directory', () => {
  assert.equal(manifest.agents, './agents');
  assert.ok(fs.statSync(agentsDir).isDirectory());
});

test('every agent pins a unique agy-bridge model with a matching name', () => {
  const files = fs.readdirSync(agentsDir).filter((file) => file.endsWith('.md'));
  const names = new Set();
  const models = new Set();
  for (const file of files) {
    const meta = frontmatter(fs.readFileSync(path.join(agentsDir, file), 'utf8'));
    const expectedName = file.replace(/\.md$/, '');
    assert.equal(meta.name, expectedName, `${file}: name must match the file name`);
    assert.ok((meta.description ?? '').length > 20, `${file}: description is too short`);
    assert.match(meta.model ?? '', /^agy-bridge\/[a-z0-9-]+$/, `${file}: model must be agy-bridge/<slug>`);
    if (meta.thoughtLevel) {
      assert.match(meta.thoughtLevel, /^(low|medium|high|xhigh|enabled)$/, `${file}: unknown thoughtLevel`);
    }
    assert.ok(!names.has(meta.name), `${file}: duplicate name ${meta.name}`);
    assert.ok(!models.has(meta.model), `${file}: duplicate model ${meta.model}`);
    names.add(meta.name);
    models.add(meta.model);
  }
  for (const slug of EXPECTED_MODELS) {
    assert.ok(models.has(`agy-bridge/${slug}`), `missing agent for model ${slug}`);
  }
  assert.equal(files.length, EXPECTED_MODELS.length, 'agent file count should match the model list');
});

test('README lists the exact same subagent names as agents/', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const section = /## 用法三：子 agent[\s\S]*?(?=\r?\n## |$)/.exec(readme);
  assert.ok(section, 'README.md is missing the subagent section');
  const documented = [...section[0].matchAll(/^\| `(agy-[a-z0-9-]+)` \|/gm)].map((match) => match[1]).sort();
  const actual = fs
    .readdirSync(agentsDir)
    .filter((file) => file.endsWith('.md'))
    .map((file) => file.replace(/\.md$/, ''))
    .sort();
  assert.deepEqual(documented, actual);
});
