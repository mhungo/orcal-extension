'use strict';

const assert = require('node:assert/strict');

const suites = [];
function test(name, fn) {
  suites.push({ name, fn });
}

test('agentSessions: detectAgentFromCommand recognizes agy, claude, and codex interactive launches', () => {
  const { detectAgentFromCommand } = require('../out/agentSessions.js');

  assert.deepEqual(detectAgentFromCommand('claude'), {
    kind: 'claude',
    command: 'claude',
    sessionId: undefined
  });
  assert.deepEqual(detectAgentFromCommand('/Users/dev/.local/bin/claude --continue'), {
    kind: 'claude',
    command: '/Users/dev/.local/bin/claude --continue',
    sessionId: undefined
  });
  assert.deepEqual(detectAgentFromCommand('claude -r sess_abc-123'), {
    kind: 'claude',
    command: 'claude -r sess_abc-123',
    sessionId: 'sess_abc-123'
  });
  assert.deepEqual(detectAgentFromCommand('npx -y @anthropic-ai/claude-code --resume=thread.42'), {
    kind: 'claude',
    command: 'npx -y @anthropic-ai/claude-code --resume=thread.42',
    sessionId: 'thread.42'
  });

  assert.deepEqual(detectAgentFromCommand('FOO=1 env codex'), {
    kind: 'codex',
    command: 'FOO=1 env codex',
    sessionId: undefined
  });
  assert.deepEqual(detectAgentFromCommand('codex resume --last'), {
    kind: 'codex',
    command: 'codex resume --last',
    sessionId: undefined
  });
  assert.deepEqual(detectAgentFromCommand('codex resume 0195f2c4-1122-7abc-9900-deadbeef0001'), {
    kind: 'codex',
    command: 'codex resume 0195f2c4-1122-7abc-9900-deadbeef0001',
    sessionId: '0195f2c4-1122-7abc-9900-deadbeef0001'
  });

  assert.deepEqual(detectAgentFromCommand('cd "/tmp/my app" && agy --conversation conv_99'), {
    kind: 'agy',
    command: 'agy --conversation conv_99',
    sessionId: 'conv_99'
  });
  assert.deepEqual(detectAgentFromCommand('node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js'), {
    kind: 'codex',
    command: 'node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js',
    sessionId: undefined
  });
});

test('agentSessions: detectAgentFromCommand ignores non-interactive flags and subcommands', () => {
  const { detectAgentFromCommand } = require('../out/agentSessions.js');

  for (const cmd of [
    '',
    '   ',
    'npm run dev',
    'git commit -m "update claude config"',
    'claude -p "explain this file"',
    'claude --print "fix tests"',
    'claude --version',
    'claude --help',
    'claude --bg',
    'claude mcp list',
    'claude auth status',
    'codex exec "run linter"',
    'codex login',
    'codex --version',
    'agy --prompt "hello"',
    'agy acp',
    'agy mcp',
    'agy conversations'
  ]) {
    assert.equal(detectAgentFromCommand(cmd), undefined, `Expected "${cmd}" to be ignored`);
  }
});

test('agentSessions: buildAgentResumeCommand & buildAgentLaunchCommand generate exact CLI flags', () => {
  const {
    buildAgentResumeCommand,
    buildAgentLaunchCommand,
    buildTmuxAttachCommand,
    getAgentDisplayName
  } = require('../out/agentSessions.js');

  assert.equal(buildAgentResumeCommand({ kind: 'claude' }), 'claude --continue');
  assert.equal(buildAgentResumeCommand({ kind: 'claude', sessionId: 'sess-123' }), 'claude --resume sess-123');

  assert.equal(buildAgentResumeCommand({ kind: 'codex' }), 'codex resume --last');
  assert.equal(buildAgentResumeCommand({ kind: 'codex', sessionId: 'rollout-7' }), 'codex resume rollout-7');

  assert.equal(buildAgentResumeCommand({ kind: 'agy' }), 'agy --continue');
  assert.equal(buildAgentResumeCommand({ kind: 'agy', sessionId: '83a925fd' }), 'agy --resume 83a925fd');

  // Unsafe session IDs with spaces or leading dashes fall back cleanly to --continue / --last
  assert.equal(buildAgentResumeCommand({ kind: 'claude', sessionId: '--bad-flag' }), 'claude --continue');
  assert.equal(buildAgentResumeCommand({ kind: 'codex', sessionId: 'bad; rm -rf /' }), 'codex resume --last');

  assert.equal(buildAgentLaunchCommand('claude', false), 'claude');
  assert.equal(buildAgentLaunchCommand('claude', true), 'claude --continue');
  assert.equal(buildAgentLaunchCommand('codex', true), 'codex resume --last');
  assert.equal(buildAgentLaunchCommand('agy', true), 'agy --continue');

  assert.equal(buildTmuxAttachCommand('abc-123_xyz'), 'tmux new-session -A -s orcal-abc-123_xyz');
  assert.equal(getAgentDisplayName('agy'), 'Antigravity (agy)');
  assert.equal(getAgentDisplayName('claude'), 'Claude Code');
  assert.equal(getAgentDisplayName('codex'), 'Codex');
});

test('agentSessions: parsePsOutput & findDescendantAgentInProcesses walk multi-level process trees', () => {
  const { parsePsOutput, findDescendantAgentInProcesses } = require('../out/agentSessions.js');

  const samplePs = [
    '  100     1 /sbin/launchd',
    ' 2000   100 /Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    ' 3100  2000 /bin/zsh -l',
    ' 3150  3100 npm test',
    ' 4100  2000 /bin/zsh -l',
    ' 4120  4100 node /Users/dev/.local/share/claude/versions/2.1.0/@anthropic-ai/claude-code/cli.js --resume sess-88',
    ' 5100  2000 /bin/zsh -l',
    ' 5110  5100 /Users/dev/.local/bin/agy -c'
  ].join('\n');

  const procs = parsePsOutput(samplePs);
  assert.equal(procs.length, 8);

  assert.equal(findDescendantAgentInProcesses(3100, procs), undefined);
  assert.deepEqual(findDescendantAgentInProcesses(4100, procs), {
    kind: 'claude',
    command: 'node /Users/dev/.local/share/claude/versions/2.1.0/@anthropic-ai/claude-code/cli.js --resume sess-88',
    sessionId: 'sess-88'
  });
  assert.deepEqual(findDescendantAgentInProcesses(5100, procs), {
    kind: 'agy',
    command: '/Users/dev/.local/bin/agy -c',
    sessionId: undefined
  });
});

async function runAll() {
  let passed = 0;
  for (const { name, fn } of suites) {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  }
  console.log(`Agent session unit tests passed (${passed}/${suites.length}).`);
}

if (require.main === module) {
  runAll().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { runAll };
