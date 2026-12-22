// scripts/diagnose-denied.mjs: reading agy's CLI logs and conversation
// databases to name the tool call a headless turn was auto-denied on. The log
// and database shapes below mirror real agy 1.5.26–1.5.30 output. Run with `npm test`.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { diagnoseDenied, extractStepDetails, formatReport, parseDenialsFromLog } from '../scripts/diagnose-denied.mjs';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../scripts/diagnose-denied.mjs', import.meta.url));
const ID = '82dbcc1e-bca5-4c46-8048-d677936b198a';
const OTHER = '81f2397e-0394-4406-bcb6-26fc5b899856';
const folders = [];
after(() => {
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
/** A CLI directory with empty `log` and `conversations` folders. */
const cliDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diagnose-'));
  folders.push(dir);
  fs.mkdirSync(path.join(dir, 'log'));
  fs.mkdirSync(path.join(dir, 'conversations'));
  return dir;
};

const SOFT = `I1211 08:32:30.186255     770 tool_confirmation_manager.go:261] Print mode: soft-denying tool confirmation "Bash" at step 81`;
const CONFIRM = `I1211 08:32:30.186255    3076 server.go:3121] Tool confirmation for conversation ${ID} step 81 (type=*gemini_coder_go_proto.Step_Generic approved=false)`;
const CLEAN = 'I1211 08:00:00.000000 1 server.go:1] nothing to see\n';

test('the soft-denial and confirmation lines of a CLI log are read, once each', () => {
  const parsed = parseDenialsFromLog([SOFT, CONFIRM, CONFIRM, CLEAN.replace('nothing to see', `Tool confirmation for conversation ${ID} step 82 (approved=true)`)].join('\n'));
  assert.deepEqual(parsed.softLines, [{ kind: 'Bash', step: 81, line: SOFT }]);
  assert.deepEqual(parsed.confirmations, [{ conversationId: ID, step: 81 }]); // no duplicates, and only refused ones
  assert.deepEqual(parseDenialsFromLog(CLEAN), { softLines: [], confirmations: [] });

  // a tool call made by a subagent is denied without the tool being named in the log line
  const nested = `I1210 16:57:34.627905    1529 subagent_manager.go:989] updatePendingApprovalsQueue: print mode, soft-denying: ${OTHER} step 13`;
  assert.deepEqual(parseDenialsFromLog(`${nested}\n`).softLines, [{ kind: '(subagent)', step: 13, line: nested }]);
});

test('a step payload yields the command line or the file path a denial names, with its reason', () => {
  // step_payload is a protobuf blob: the details sit in it as JSON and plain text, between binary fields
  const reason = 'permission check failed for unsandboxed "Select-String": user denied permission to run command';
  const command = extractStepDetails(
    Buffer.concat([
      Buffer.from([0x0a, 0x1e, 0x7f, 0x00]),
      Buffer.from('{"CommandLine":"Select-String -Path @(\\n  \\"a.lua\\",\\n  \\"b.lua\\"\\n) -Pattern \\"x\\""}'),
      Buffer.from([0x12, 0x05, 0x01]),
      Buffer.from(reason),
      Buffer.from([0x00]),
      Buffer.from(reason),
    ]),
  );
  assert.equal(command.tool, 'run_command');
  assert.equal(command.commandLine, 'Select-String -Path @(\n  "a.lua",\n  "b.lua"\n) -Pattern "x"');
  assert.deepEqual(command.reasons, [reason]); // the same reason twice is reported once
  assert.equal(command.filePath, null);

  const read = extractStepDetails(
    Buffer.concat([
      Buffer.from('read_file'),
      Buffer.from('{"EndLine":100,"Path":"C:\\\\Users\\\\someone\\\\AppData\\\\Local\\\\UnrealBuildTool\\\\Log.txt","StartLine":1}'),
      Buffer.from('permission check failed for read_file "C:/Users/someone/AppData/Local/UnrealBuildTool/Log.txt": user denied permission for read_file(C:/Users/someone/AppData/Local/UnrealBuildTool/Log.txt)'),
    ]),
  );
  assert.equal(read.tool, 'read_file');
  assert.equal(read.filePath, 'C:\\Users\\someone\\AppData\\Local\\UnrealBuildTool\\Log.txt');
  assert.match(read.reasons[0], /^permission check failed for read_file "C:\/Users\/someone\/AppData\/Local\/UnrealBuildTool\/Log\.txt"/);

  // a step that went fine has nothing to report, and a text payload is read the same way
  assert.deepEqual(extractStepDetails(Buffer.from('run_command{"CommandLine":"git status"}')), {
    tool: 'run_command',
    commandLine: 'git status',
    filePath: null,
    reasons: [],
  });
  assert.equal(extractStepDetails('permission check failed for run_command "x"').tool, null); // no tool name to go by
  assert.equal(extractStepDetails(null).commandLine, null);
});

test('a log without its conversation database still says which step was refused, and that it could not look inside', async () => {
  const dir = cliDir();
  fs.writeFileSync(path.join(dir, 'log', 'cli-20261211_082731.log'), `${SOFT}\n${CONFIRM}\n`);
  fs.writeFileSync(path.join(dir, 'log', 'cli-20261211_090000.log'), CLEAN); // the newest log has no denials: it is skipped
  fs.writeFileSync(path.join(dir, 'log', 'notes.txt'), 'not a log');

  const report = await diagnoseDenied({ cliDir: dir, limit: 3 });
  assert.equal(report.logs.length, 1);
  assert.equal(report.logs[0].file, 'cli-20261211_082731.log');
  const conversation = report.logs[0].conversations[0];
  assert.equal(conversation.conversationId, ID);
  assert.deepEqual(conversation.steps, [{ step: 81 }]);
  assert.match(conversation.note, /conversation database not found/);
  const text = formatReport(report);
  assert.match(text, /^=== cli-20261211_082731\.log ===\n {2}soft-denied: Bash at step 81\n {2}conversation: \S+\n {4}note: conversation database not found[\s\S]*\n {4}step 81$/);
});

test('the step named in the log is read from the conversation database, and only that step', async (t) => {
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    t.skip('this Node.js has no built-in node:sqlite');
    return;
  }
  const dir = cliDir();
  fs.writeFileSync(path.join(dir, 'log', 'cli-20261211_082731.log'), `${SOFT}\n${CONFIRM}\n`);
  const db = new sqlite.DatabaseSync(path.join(dir, 'conversations', `${ID}.db`));
  db.exec('CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB)');
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  insert.run(80, 132, 7, Buffer.from('run_command{"CommandLine":"git status"}')); // an earlier step that was allowed
  insert.run(81, 132, 7, Buffer.concat([
    Buffer.from('run_command{"CommandLine":"Select-String -Path a.lua -Pattern \\"x\\""}'),
    Buffer.from('permission check failed for unsandboxed "Select-String -Path a.lua": user denied permission to run command'),
  ]));
  insert.run(82, 132, 3, null);
  db.close();

  const report = await diagnoseDenied({ cliDir: dir, limit: 1 });
  const steps = report.logs[0].conversations[0].steps;
  assert.equal(steps.length, 1); // only the step the log named, not the whole conversation
  assert.equal(steps[0].step, 81);
  assert.equal(steps[0].tool, 'run_command');
  assert.equal(steps[0].commandLine, 'Select-String -Path a.lua -Pattern "x"');

  // by conversation and step: the same record, without going through the logs
  const single = await diagnoseDenied({ cliDir: dir, conversationId: ID, step: 81 });
  assert.deepEqual(single.steps, steps);
  assert.match(formatReport(single), /^conversation: \S+\n {4}step 81 · tool run_command\n {6}CommandLine: Select-String -Path a\.lua -Pattern "x"\n {6}Reason {5}: permission check failed/);
  assert.equal(fs.readdirSync(path.join(dir, 'conversations')).length, 1); // opened read-only: nothing was created beside it
});

test('a CLI directory without logs, or without any denial, says so', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diagnose-empty-'));
  folders.push(empty);
  const missing = await diagnoseDenied({ cliDir: empty });
  assert.equal(missing.logs.length, 0);
  assert.match(formatReport(missing), /^agy log directory not found: /);
  fs.mkdirSync(path.join(empty, 'log'));
  assert.equal(formatReport(await diagnoseDenied({ cliDir: empty })), 'No headless auto-denials found in recent agy CLI logs.');
});

test('the script prints the same report from the command line', async () => {
  const dir = cliDir();
  fs.writeFileSync(path.join(dir, 'log', 'cli-20261211_082731.log'), `${SOFT}\n${CONFIRM}\n`);
  const { stdout } = await run(process.execPath, ['--no-warnings', SCRIPT, '--dir', dir, '--limit', '2']);
  assert.match(stdout, /^=== cli-20261211_082731\.log ===\n {2}soft-denied: Bash at step 81\n/);
});

test('a conversation id is the only thing that becomes a file name', async () => {
  const dir = cliDir();
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"permissions":{}}');
  await assert.rejects(
    run(process.execPath, ['--no-warnings', SCRIPT, '--dir', dir, '--conversation', '..\\settings.json']),
    (error) => error.code === 1 && /a conversation id is made of letters, digits/.test(error.stdout),
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).permissions !== undefined, true); // untouched
  await assert.rejects(
    run(process.execPath, ['--no-warnings', SCRIPT, '--limit', '2', '--output', 'settings.json']),
    (error) => error.code === 1 && /^unknown argument: --output/.test(error.stderr),
  );
});
