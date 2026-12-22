#!/usr/bin/env node
/**
 * Read-only diagnostic for headless `agy -p` runs that ended with an empty
 * answer because a tool call (shell command or `read_file` outside `cwd`) was
 * auto-denied. Reads `~/.gemini/antigravity-cli/log/cli-*.log` and the matching
 * conversation database in read-only mode; never modifies any agy file.
 *
 *   node scripts/diagnose-denied.mjs                       last 3 logs with auto-denials
 *   node scripts/diagnose-denied.mjs --limit 5             last 5 logs with auto-denials
 *   node scripts/diagnose-denied.mjs --conversation <id> [--step <n>]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const defaultCliDir = (env = process.env) =>
  (env.AGY_CLI_DIR ?? '').trim() || path.join(os.homedir(), '.gemini', 'antigravity-cli');

/** Pull a JSON string value starting at the opening quote, returning null if malformed. */
function readJsonStringAt(text, quotePos) {
  if (text[quotePos] !== '"') return null;
  let escaped = false;
  for (let i = quotePos + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      try {
        return JSON.parse(text.slice(quotePos, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractJsonField(text, key) {
  const needle = `"${key}":`;
  let from = 0;
  while (from < text.length) {
    const pos = text.indexOf(needle, from);
    if (pos === -1) return null;
    let start = pos + needle.length;
    while (start < text.length && (text[start] === ' ' || text[start] === '\t')) start += 1;
    const value = readJsonStringAt(text, start);
    if (value !== null) return value;
    from = pos + needle.length;
  }
  return null;
}

/** Extract soft-denied confirmation records from one `cli-*.log` body. */
export function parseDenialsFromLog(logText) {
  const lines = logText.split(/\r?\n/);
  const softLines = [];
  const confirmations = [];
  const seen = new Set();

  for (const line of lines) {
    const soft = /soft-denying tool confirmation "([^"]+)" at step (\d+)/.exec(line);
    if (soft) {
      softLines.push({ kind: soft[1], step: Number(soft[2]), line: line.trim() });
    }
    // The same for a tool call made by a subagent (e.g. under an Orchestrator model): no tool name in the line.
    const nested = /print mode, soft-denying: ([0-9a-f-]{36}) step (\d+)/.exec(line);
    if (nested && !soft) {
      softLines.push({ kind: '(subagent)', step: Number(nested[2]), line: line.trim() });
    }
    const conv = /Tool confirmation for conversation ([0-9a-f-]{36}) step (\d+)\b.*approved=false/.exec(line);
    if (conv) {
      const key = `${conv[1]}:${conv[2]}`;
      if (!seen.has(key)) {
        seen.add(key);
        confirmations.push({ conversationId: conv[1], step: Number(conv[2]) });
      }
    }
  }
  return { softLines, confirmations };
}

/** Pull printable denial details out of a single protobuf `step_payload` blob. */
export function extractStepDetails(payload) {
  const text = Buffer.isBuffer(payload) || payload instanceof Uint8Array
    ? Buffer.from(payload).toString('utf8')
    : String(payload ?? '');
  const commandLine = extractJsonField(text, 'CommandLine');
  const filePath = extractJsonField(text, 'Path');
  const tool = commandLine !== null
    ? 'run_command'
    : /\bread_file\b/.test(text)
      ? 'read_file'
      : /\blist_directory\b/.test(text)
        ? 'list_directory'
        : /\bsearch_files\b/.test(text)
          ? 'search_files'
          : null;

  const reasons = [];
  const reasonKeys = new Set();
  for (const pattern of [
    /permission check failed[^\x00-\x08\x0b\x0c\x0e-\x1f]{0,800}/g,
    /Matches user-configured deny rule[^\x00-\x08\x0b\x0c\x0e-\x1f]{0,400}/g,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const cleaned = match[0].replace(/\s+/g, ' ').trim();
      const key = cleaned.slice(0, 160);
      if (cleaned && !reasonKeys.has(key)) {
        reasonKeys.add(key);
        reasons.push(cleaned);
      }
    }
  }
  return { tool, commandLine, filePath, reasons };
}

async function openReadOnlyDb(dbPath) {
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return {
      db: null,
      note: `this Node.js has no built-in node:sqlite (it needs 22.13+ or 23.4+), so ${path.basename(dbPath)} was not read; the step numbers above still say where to look.`,
    };
  }
  if (!fs.existsSync(dbPath)) {
    return { db: null, note: `conversation database not found: ${dbPath}` };
  }
  return { db: new sqlite.DatabaseSync(dbPath, { readOnly: true }), note: null };
}

function inspectSteps(db, stepFilter = null) {
  const rows = stepFilter !== null
    ? db.prepare('SELECT idx, step_type, status, step_payload FROM steps WHERE idx = ? ORDER BY idx').all(stepFilter)
    : db.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx').all();
  const findings = [];
  for (const row of rows) {
    if (!row.step_payload) continue;
    const details = extractStepDetails(row.step_payload);
    if (stepFilter !== null || details.reasons.length > 0) {
      findings.push({ step: row.idx, stepType: row.step_type, status: row.status, ...details });
    }
  }
  return findings;
}

export async function diagnoseDenied({ cliDir = defaultCliDir(), limit = 3, conversationId = null, step = null } = {}) {
  const convDir = path.join(cliDir, 'conversations');

  if (conversationId) {
    // the id becomes a file name, so it may only be what agy hands out
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(conversationId)) {
      return { mode: 'conversation', conversationId, note: 'a conversation id is made of letters, digits, "-" and "_" only.', steps: [] };
    }
    const dbPath = path.join(convDir, `${conversationId}.db`);
    const { db, note } = await openReadOnlyDb(dbPath);
    if (!db) return { mode: 'conversation', conversationId, note, steps: [] };
    try {
      return { mode: 'conversation', conversationId, note: null, steps: inspectSteps(db, step) };
    } finally {
      db.close();
    }
  }

  const logDir = path.join(cliDir, 'log');
  if (!fs.existsSync(logDir)) {
    return { mode: 'logs', note: `agy log directory not found: ${logDir}`, logs: [] };
  }
  const files = fs
    .readdirSync(logDir)
    .filter((name) => /^cli-.*\.log$/.test(name))
    .map((name) => {
      const full = path.join(logDir, name);
      return { name, full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const logs = [];
  for (const file of files) {
    const parsed = parseDenialsFromLog(fs.readFileSync(file.full, 'utf8'));
    if (parsed.softLines.length === 0 && parsed.confirmations.length === 0) continue;

    const byConv = new Map();
    for (const item of parsed.confirmations) {
      const list = byConv.get(item.conversationId) ?? [];
      list.push(item.step);
      byConv.set(item.conversationId, list);
    }

    const conversations = [];
    for (const [cid, steps] of byConv) {
      const dbPath = path.join(convDir, `${cid}.db`);
      const { db, note } = await openReadOnlyDb(dbPath);
      if (!db) {
        conversations.push({ conversationId: cid, note, steps: steps.map((s) => ({ step: s })) });
        continue;
      }
      try {
        const found = [];
        for (const s of steps) found.push(...inspectSteps(db, s));
        conversations.push({ conversationId: cid, note: null, steps: found });
      } finally {
        db.close();
      }
    }
    logs.push({ file: file.name, softLines: parsed.softLines, conversations });
    if (logs.length >= limit) break;
  }
  return { mode: 'logs', note: null, logs };
}

export function formatReport(report) {
  const out = [];
  const pushStep = (entry) => {
    out.push(`    step ${entry.step}${entry.tool ? ` · tool ${entry.tool}` : ''}`);
    if (entry.commandLine !== null && entry.commandLine !== undefined) {
      out.push(`      CommandLine: ${entry.commandLine.replace(/\r?\n/g, '\\n')}`);
    }
    if (entry.filePath) out.push(`      Path       : ${entry.filePath}`);
    for (const reason of (entry.reasons ?? []).slice(0, 2)) {
      out.push(`      Reason     : ${reason.slice(0, 400)}`);
    }
  };

  if (report.mode === 'conversation') {
    out.push(`conversation: ${report.conversationId}`);
    if (report.note) out.push(`  note: ${report.note}`);
    if (report.steps.length === 0) out.push('  (no denied steps found)');
    for (const s of report.steps) pushStep(s);
    return out.join('\n');
  }

  if (report.note) return report.note;
  if (report.logs.length === 0) return 'No headless auto-denials found in recent agy CLI logs.';

  for (const log of report.logs) {
    out.push(`=== ${log.file} ===`);
    for (const soft of log.softLines) {
      out.push(`  soft-denied: ${soft.kind} at step ${soft.step}`);
    }
    for (const conv of log.conversations) {
      out.push(`  conversation: ${conv.conversationId}`);
      if (conv.note) out.push(`    note: ${conv.note}`);
      for (const s of conv.steps) pushStep(s);
    }
  }
  return out.join('\n');
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--limit' && argv[i + 1]) options.limit = Math.max(1, Number(argv[++i]) || 3);
    else if (arg === '--conversation' && argv[i + 1]) options.conversationId = argv[++i];
    else if (arg === '--step' && argv[i + 1]) options.step = Number(argv[++i]);
    else if (arg === '--dir' && argv[i + 1]) options.cliDir = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const USAGE = [
  'Usage: node --no-warnings scripts/diagnose-denied.mjs [--limit N] [--dir <agy CLI directory>]',
  '       node --no-warnings scripts/diagnose-denied.mjs --conversation <id> [--step <n>]',
  '',
  'Read-only: names the shell command or file path that a headless agy turn was auto-denied on,',
  'from <CLI directory>/log/cli-*.log and <CLI directory>/conversations/<id>.db.',
].join('\n');

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
    } else {
      const report = await diagnoseDenied(options);
      if (report.note) process.exitCode = 1; // nothing could be read: say why, and fail
      console.log(formatReport(report));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
