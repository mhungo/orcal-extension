const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const hooks = require('../out/sessionHooks');

const id = '8f0c810a-1117-4d31-9e75-9af5b184f1cf';
const other = '7f1944ec-a0fe-4089-ac84-8f197c313e4b';
const content = (agent, name, payload) => `${agent}\n${name}\ntab-1\n${JSON.stringify(payload)}`;

test('hook payloads yield the conversation id and whether it can be resumed', () => {
  const read = (...args) => hooks.parseHookSession(content(...args));
  assert.equal(read('claude', 'SessionStart', { session_id: id, source: 'startup' }).resumable, false);
  assert.equal(read('claude', 'SessionStart', { session_id: id, source: 'resume' }).switched, true);
  assert.equal(read('claude', 'UserPromptSubmit', { session_id: id }).resumable, true);
  assert.equal(read('agy', 'PreInvocation', { conversationId: id, rootConversationId: id }).sessionId, id);
  assert.equal(read('agy', 'PreInvocation', { conversationId: id, rootConversationId: other }), undefined);
  assert.equal(read('claude', 'UserPromptSubmit', { session_id: 'x; rm -rf ~' }), undefined);
  assert.equal(hooks.parseHookSession('claude\nStop\ntab-1\n{broken'), undefined);
});

test('hooks leave other entries alone, and only Orcal terminals are recorded', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orcal home's-"));
  try {
    const paths = hooks.hookPaths(home);
    const claude = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'keep' }] }] } };
    const agy = { mine: { Stop: [{ type: 'command', command: 'keep' }] } };
    for (const [file, value] of [[paths.claude, claude], [paths.antigravity, agy]]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    }
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(await hooks.installHooks(paths), ['Claude Code', 'Antigravity']);
    await hooks.installHooks(paths);
    assert.equal(read(paths.claude).hooks.UserPromptSubmit.length, 1);
    assert.deepEqual(read(paths.antigravity).mine, agy.mine);

    const command = read(paths.claude).hooks.UserPromptSubmit[0].hooks[0].command;
    const call = (cmd, env) => execFileSync('/bin/sh', ['-c', cmd], {
      input: JSON.stringify({ session_id: id }), env: { PATH: process.env.PATH, HOME: home, ...env }
    }).toString();
    assert.equal(call(command, {}), '');
    assert.deepEqual(fs.readdirSync(paths.events), []);
    assert.equal(call(command, { ORCAL_TERMINAL_ID: 'tab-1' }), '');
    assert.equal(call(read(paths.antigravity)['orcal-status'].PreInvocation[0].command, {}).trim(), '{}');

    const seen = [];
    await hooks.drainEvents(async (session) => { seen.push(session); return false; }, paths);
    assert.equal(fs.readdirSync(paths.events).length, 1, 'another window keeps its event');
    await hooks.drainEvents(async () => true, paths);
    assert.deepEqual(fs.readdirSync(paths.events), []);
    assert.equal(seen[0].sessionId, id);

    await hooks.removeHooks(paths);
    assert.deepEqual(read(paths.claude), claude);
    assert.deepEqual(read(paths.antigravity), agy);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
