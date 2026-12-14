const test = require('node:test');
const assert = require('node:assert/strict');
const { parseOmpSessionId, findOmpPids } = require('../out/ompSession');
const { parseOmpSession } = require('../out/agentTitles');
const { detectAgentFromCommand, buildAgentResumeCommand } = require('../out/agentSessions');

const id = '01a26aa7-d491-7565-b43a-21a0179f1863';
const folder = '/Users/dev/.omp/agent/sessions/-app/2026-12-12T14-28-33-553Z_' + id;

test('reads the omp conversation id from the file the process holds open', () => {
  assert.equal(parseOmpSessionId(`p1\nn${folder}/__advisor.jsonl\nn${folder}.jsonl\n`), id);
  assert.equal(parseOmpSessionId(`n${folder}/__advisor.jsonl\n`), undefined);
});

test('finds omp under the terminal shell but not its worker daemon', () => {
  const processes = [
    { pid: 10, ppid: 1, args: '/bin/bash' },
    { pid: 11, ppid: 10, args: 'omp' },
    { pid: 12, ppid: 11, args: '/Users/dev/.local/bin/omp __omp_worker_daemon' },
    { pid: 13, ppid: 1, args: 'omp' }
  ];
  assert.deepEqual(findOmpPids(10, processes), [11]);
});

test('detects, resumes and titles omp', () => {
  assert.equal(detectAgentFromCommand('omp').kind, 'omp');
  assert.equal(detectAgentFromCommand(`omp --resume ${id}`).sessionId, id);
  assert.equal(detectAgentFromCommand('omp usage'), undefined);
  assert.equal(buildAgentResumeCommand({ kind: 'omp', sessionId: id }), `omp --resume ${id}`);
  const head = JSON.stringify({ type: 'title', title: 'Fix checkout' });
  const tail = JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] } });
  assert.deepEqual(parseOmpSession(head, tail), { title: 'Fix checkout', preview: 'Fixed.' });
});
