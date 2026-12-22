#!/usr/bin/env node
/**
 * Register the agy bridge in ZCode's model registry by hand. The plugin does
 * the same through its agy_register tool (and the /agy-register command);
 * this script is for terminals, and for when no ZCode session is open.
 *
 *   node scripts/register-zcode-provider.mjs                      dry run: show what would change
 *   node scripts/register-zcode-provider.mjs --apply             back up, write atomically, verify
 *   node scripts/register-zcode-provider.mjs --apply --remove    take the registration out again
 */

import { formatRegistration, registerProvider } from '../lib/register.mjs';

try {
  const result = await registerProvider({
    apply: process.argv.includes('--apply'),
    remove: process.argv.includes('--remove'),
    log: (message) => console.error(`  ${message}`),
  });
  console.log(formatRegistration(result));
  process.exitCode = result.apply && result.untouched === false ? 1 : 0;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
