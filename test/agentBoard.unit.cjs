const test = require('node:test');
const assert = require('node:assert/strict');
const { parseClaudeTail, parseAgySummaries, oneLine } = require('../out/agentTitles');
const { buildAgentRows, tabTitle } = require('../out/agentBoard');

test('takes the newest claude title and reply, ignoring subagents', () => {
  const raw = [
    'cut off line"}',
    JSON.stringify({ type: 'ai-title', aiTitle: 'Old title' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '**Done.**\nAll good' }] } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent' }] } }),
    JSON.stringify({ type: 'ai-title', aiTitle: 'New title' })
  ].join('\n');
  assert.deepEqual(parseClaudeTail(raw), { title: 'New title', preview: 'Done. All good' });
});

test('reads antigravity summaries', () => {
  const rows = parseAgySummaries(JSON.stringify([{
    id: 'abc', title: 'Fix login', preview: 'Fix login', time: '2026-12-12 13:06:56.89993+00:00',
    status: 'CASCADE_RUN_STATUS_IDLE', busy: 0
  }]));
  assert.deepEqual(rows.get('abc'), {
    title: 'Fix login', preview: undefined, updatedAt: Date.parse('2026-12-12T13:06:56.899Z'), busy: false
  });
  assert.equal(parseAgySummaries('not json').size, 0);
});

test('groups agents by project with the waiting ones first', () => {
  const base = { projectId: 'p', kind: 'claude', running: true };
  const rows = buildAgentRows([
    { ...base, terminalId: '1', terminal: 'p · Orcal 1' },
    { ...base, terminalId: '2', terminal: 'p · Orcal 2', activity: 'needs_input' },
    { ...base, terminalId: '3', terminal: 'p · Orcal 3', running: false }
  ], new Map(), 0).get('p');
  assert.deepEqual(rows.map((row) => [row.terminalId, row.status]), [['2', 'waiting'], ['1', 'done'], ['3', 'saved']]);
  assert.equal(tabTitle('agy', 'A very long conversation title that keeps going'), 'agy · A very long conversation title…');
  assert.equal(oneLine('  ', 10), undefined);
});
