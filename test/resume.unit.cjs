const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const terminals = [];
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request !== 'vscode') return load.call(this, request, ...rest);
  return { window: { terminals }, workspace: {} };
};
const { ProjectTerminals } = require('../out/terminals');

test('does not type a resume command into an agent that is still running', async () => {
  const sent = [];
  const open = (id, pid) => {
    const terminal = { id, pid };
    terminals.push(terminal);
    return { terminal, record: { id, agent: { kind: 'claude', sessionId: id, wasRunning: true } } };
  };
  const entries = [open('alive', 100), open('revived', 200)];
  const fake = {
    pendingAgentResumes: new Set(['alive', 'revived']),
    live: () => entries,
    processId: async (terminal) => terminal.pid,
    buildScopedResumeCommand: (record) => `claude --resume ${record.id}`,
    executeInTerminal: (terminal, command) => sent.push(command)
  };
  const processes = async () => [
    { pid: 100, ppid: 1, args: '/bin/bash' },
    { pid: 101, ppid: 100, args: 'claude --resume alive' },
    { pid: 200, ppid: 1, args: '/bin/bash' }
  ];
  const resumed = await ProjectTerminals.prototype.resumePendingAgents.call(fake, 'auto', processes);
  assert.equal(resumed, 1);
  assert.deepEqual(sent, ['claude --resume revived']);
});
