const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseAntigravityUsage, parseClaudeUsage, parseClaudeReset, formatRemaining, formatQuota, usageBar
} = require('../out/quota');

const now = Date.parse('2026-12-12T12:57:00Z');

test('reads agy usage as percent used', () => {
  const output = 'Gemini Models\tWeekly Limit Remaining\t77%\t2026-12-15T01:08:48Z\n'
    + 'Gemini Models\tFive Hour Limit Remaining\t40%\t2026-12-12T15:34:04Z\n';
  assert.deepEqual(parseAntigravityUsage(output), [{
    label: 'Gemini',
    weekly: { usedPercent: 23, resetAt: Date.parse('2026-12-15T01:08:48Z') },
    fiveHour: { usedPercent: 60, resetAt: Date.parse('2026-12-12T15:34:04Z') }
  }]);
  assert.deepEqual(parseAntigravityUsage('Error: not signed in'), []);
});

test('reads claude /usage with reset times in the reported zone', () => {
  const output = 'Current session: 1% used · 4m of 5h · resets Dec 13 at 12:50am (Asia/Saigon)\n'
    + 'Current week (all models): 31% used · day 2 of 7 · resets Dec 18 at 11am (Asia/Saigon)\n';
  assert.deepEqual(parseClaudeUsage(output, now), [{
    label: 'Claude',
    fiveHour: { usedPercent: 1, resetAt: Date.parse('2026-12-12T17:50:00Z') },
    weekly: { usedPercent: 31, resetAt: Date.parse('2026-12-18T04:00:00Z') }
  }]);
  assert.deepEqual(parseClaudeUsage('You are using an API key', now), []);
});

test('handles a reset without a date and one in the next year', () => {
  assert.equal(parseClaudeReset('12:50am (Asia/Saigon)', now), Date.parse('2026-12-12T17:50:00Z'));
  const newYearsEve = Date.parse('2026-12-31T20:00:00Z');
  assert.equal(parseClaudeReset('Jan 2 at 11am (UTC)', newYearsEve), Date.parse('2027-01-02T11:00:00Z'));
  assert.equal(parseClaudeReset('soon', now), undefined);
});

test('formats the countdown and the bar', () => {
  assert.equal(formatRemaining(52 * 60000), '52m');
  assert.equal(formatRemaining((4 * 60 + 52) * 60000), '4h52m');
  assert.equal(formatRemaining((5 * 1440 + 15 * 60) * 60000), '5d15h');
  assert.equal(usageBar(0), '▱▱▱▱▱');
  assert.equal(usageBar(1), '▰▱▱▱▱');
  assert.equal(usageBar(100), '▰▰▰▰▰');
  const group = {
    label: 'Claude',
    fiveHour: { usedPercent: 62, resetAt: now + 90 * 60000 },
    weekly: { usedPercent: 31, resetAt: now - 1 }
  };
  assert.equal(formatQuota(group, now), 'Claude ▰▰▰▰▱ 62% 1h30m · …');
});
