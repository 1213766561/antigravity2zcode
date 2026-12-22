/**
 * The model-picker half of the plugin. ZCode has no plugin API for model
 * providers, so the entry that makes it list the Antigravity models is written
 * to its model registry directly — carefully, because that file holds the API
 * keys of every other provider: it is parsed before anything is written,
 * backed up, replaced atomically, and read back to prove nothing else changed.
 *
 * What is written for each model comes from agy itself (lib/agy-catalog.mjs):
 * the model ids, the context window each one reports, the thinking levels each
 * one accepts. Register again when Antigravity adds models or changes levels.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCatalog } from './agy-catalog.mjs';
import { InputError, number, resolveAgyBin } from './agy-core.mjs';
import { DEFAULT_PORT, bridgeHealth, ensureBridge } from './supervisor.mjs';

export const PROVIDER_ID = 'agy-bridge';
export const PROVIDER_NAME = 'Antigravity (agy CLI)';
// agy reports no maximum output size and the bridge cannot enforce one; 64K is
// what the Antigravity harnesses advertise when it is unknown. It only shapes
// how much room ZCode reserves for the answer.
const MAX_OUTPUT_TOKENS = 65_536;
// What the bridge reads: ZCode merges the result of this expression into the
// request body, so the chosen level arrives as output_config.effort.
const EFFORT_MAP = '{\n  "output_config": {\n    "effort": reasoningLevel\n  }\n}';

/** ZCode's model registry. AGY_ZCODE_PROVIDER_FILE only points the tests at a copy. */
export const registryFile = (env = process.env) =>
  env.AGY_ZCODE_PROVIDER_FILE || path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');

const mine = (rule) => rule?.providerId === PROVIDER_ID;
const modelRule = (model) => ({
  providerId: PROVIDER_ID,
  modelId: model.id,
  config: {
    properties: {
      contextWindow: model.contextWindow,
      // Images and PDFs are saved to files the bridge hands to agy; video and
      // audio have no path through the CLI.
      inputFormat: { supportsText: true, supportsImage: true, supportsVideo: false, supportsAudio: false, supportsPdf: true },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      requiresMfjsToolSchema: false,
    },
    optionSpecs: {
      maxOutputTokens: { max: MAX_OUTPUT_TOKENS },
      reasoningLevel:
        model.thoughtLevels.length > 0
          ? { values: model.thoughtLevels, map: EFFORT_MAP }
          : { values: ['enabled'], map: '{}' }, // nothing to choose: the orchestrator sets its levels itself
    },
  },
});

const providerRuleFor = (ids, baseUrl) => ({
  providerId: PROVIDER_ID,
  providerName: PROVIDER_NAME,
  config: {
    group: 'standard-personal',
    access: { type: 'api-key', apiKey: 'agy-bridge-local' }, // the bridge accepts any key; it only listens on loopback
    api: { type: 'anthropic-messages', baseUrl },
    personalModelIds: ids,
    modelOrder: ids,
  },
});

function readRegistry(file) {
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new InputError(
      error.code === 'ENOENT'
        ? `ZCode's model registry does not exist yet (${file}). Open ZCode's model settings once so it creates the file, then register again.`
        : `ZCode's model registry at ${file} could not be read (${error.message}); nothing was written.`,
    );
  }
  const config = registry?.config;
  const lists = [config?.providerOrder, config?.providerConfigRules?.providerRules, config?.modelConfigRules?.providerModelRules];
  if (lists.some((list) => !Array.isArray(list))) {
    throw new InputError(`ZCode's model registry at ${file} does not have the expected shape; nothing was written.`);
  }
  return registry;
}

/** Everything in the registry that is not this plugin's; compared after writing. */
const foreignEntries = (registry) => ({
  order: registry.config.providerOrder.filter((id) => id !== PROVIDER_ID),
  providers: registry.config.providerConfigRules.providerRules.filter((rule) => !mine(rule)),
  modelRules: registry.config.modelConfigRules.providerModelRules.filter((rule) => !mine(rule)),
  manualRules: registry.config.modelConfigRules.manualProviderModelRules,
});

/** A copy of the registry with this plugin's entries replaced by what the catalog says, or removed when it is null. */
export function planRegistry(registry, { catalog, baseUrl }) {
  const after = structuredClone(registry);
  const ids = (catalog?.models ?? []).map((model) => model.id);
  const keep = (rule) => !mine(rule);
  after.config.providerOrder = [...after.config.providerOrder.filter((id) => id !== PROVIDER_ID), ...(catalog ? [PROVIDER_ID] : [])];
  after.config.providerConfigRules.providerRules = [
    ...after.config.providerConfigRules.providerRules.filter(keep),
    ...(catalog ? [providerRuleFor(ids, baseUrl)] : []),
  ];
  after.config.modelConfigRules.providerModelRules = [
    ...after.config.modelConfigRules.providerModelRules.filter(keep),
    ...(catalog ? catalog.models.map(modelRule) : []),
  ];
  return after;
}

/** The registry as it was before a write, under a name no earlier backup has even within the same second. */
function backupOf(file) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  let backup = `${file}.bak-${stamp}`;
  for (let n = 2; fs.existsSync(backup); n += 1) backup = `${file}.bak-${stamp}-${n}`;
  fs.copyFileSync(file, backup);
  return backup;
}

/** Back up the file, replace it atomically, and read it back to prove the other entries survived. */
function writeRegistry(file, before, after) {
  const backup = backupOf(file);
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(after, null, 2)}\n`);
  fs.renameSync(temp, file); // atomic: ZCode re-reads this file every second
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const kept = foreignEntries(before);
  return {
    backup,
    untouched: same(kept, foreignEntries(JSON.parse(fs.readFileSync(file, 'utf8')))),
    others: { providers: kept.providers.length, modelRules: kept.modelRules.length },
  };
}

/**
 * Register the bridge in ZCode's model registry, or take it out with `remove`.
 * Without `apply` nothing is written: the result describes what would change.
 */
export async function registerProvider({
  apply = false,
  remove = false,
  port = DEFAULT_PORT,
  file = registryFile(),
  env = process.env,
  log = () => {},
  signal,
  settleMs,
} = {}) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const before = readRegistry(file);
  if (remove) {
    const had = before.config.providerConfigRules.providerRules.some(mine);
    const written = apply && had ? writeRegistry(file, before, planRegistry(before, { catalog: null, baseUrl })) : {};
    return { file, apply, remove, had, catalog: null, models: [], bridge: null, ...written };
  }
  let bridge = await bridgeHealth(port);
  if (!bridge) {
    await ensureBridge({ port, log, env });
    bridge = await bridgeHealth(port);
  }
  if (!bridge) throw new InputError(`The bridge did not come up on ${baseUrl}, and the registry entry would point at nothing. Try again, or start it by hand (node bridge.mjs).`);
  let catalog;
  try {
    catalog = await readCatalog({ bin: resolveAgyBin(env), log, signal, settleMs });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new InputError(`agy could not be asked about its models: ${error.message}`); // its own text, with the sign-in and install hints
  }
  if (!catalog.consistent) {
    throw new InputError('agy sent a context window that contradicts the other readings; a registry was not written from that. Ask agy again.');
  }
  const written = apply ? writeRegistry(file, before, planRegistry(before, { catalog, baseUrl })) : {};
  return { file, apply, remove, baseUrl, catalog, models: catalog.models, bridge, ...written };
}

/** The result as people read it: the same text for the CLI and the MCP tool. */
export function formatRegistration(result) {
  const counts = result.others ? ` (${result.others.providers} other provider(s), ${result.others.modelRules} other model rule(s) verified unchanged)` : '';
  const written = result.apply
    ? [`backup         : ${result.backup}`, `untouched      : ${result.untouched ? 'yes' : 'NO'}${counts}`]
    : [];
  if (result.remove) {
    if (!result.had) {
      return `There is no "${PROVIDER_NAME}" in ZCode's model registry (${result.file}), so there is nothing to remove.`;
    }
    return [
      `${result.apply ? 'Removed' : 'Would remove'} "${PROVIDER_NAME}" and its model rules from ZCode's model registry.`,
      `file           : ${result.file}`,
      ...written,
      ...(result.apply
        ? [result.untouched ? '' : 'The other entries changed; restore them from the backup.']
        : ['Dry run. Nothing was written.']),
    ].filter(Boolean).join('\n');
  }
  return [
    `file           : ${result.file}`,
    `agy            : ${result.catalog.agentVersion ?? 'version unknown'}; bridge v${result.bridge.version} (pid ${result.bridge.pid}) on ${result.baseUrl}`,
    `${(result.apply ? 'registered' : 'would register').padEnd(15)}: provider "${PROVIDER_NAME}" with ${result.models.length} model(s)`,
    ...result.models.map(
      (model) => `  ${model.id.padEnd(30)} ${number(model.contextWindow).padStart(9)} tokens  ${model.thoughtLevels.join(' / ') || '(no thinking levels)'}`,
    ),
    ...written,
    '',
    result.apply
      ? result.untouched
        ? `ZCode re-reads the registry within seconds: the models are then listed under "${PROVIDER_NAME}" in the model picker.`
        : 'The other entries changed; restore them from the backup.'
      : 'Dry run. Nothing was written.',
  ].join('\n');
}
