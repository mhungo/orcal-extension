'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const suites = [];
function test(name, fn) {
  suites.push({ name, fn });
}

function initTempGitRepo(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@orcal.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Orcal Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n');
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("v1");\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('agentState: classifies working, needs_input, done & debounces notifications', () => {
  const { classifyAgentActivity, shouldNotifyAgentTransition } = require('../out/agentState.js');
  const now = 100_000;

  // Actively streaming output -> working
  assert.equal(
    classifyAgentActivity({
      hasAgent: true,
      agentRunning: true,
      commandRunning: true,
      outputLines: ['Running tests...', 'Do you want to proceed? (y/n)'],
      lastOutputAt: now - 300,
      now
    }).state,
    'working'
  );

  // Settled approval prompt -> needs_input
  const needRes = classifyAgentActivity({
    hasAgent: true,
    agentRunning: true,
    commandRunning: true,
    outputLines: ['Tool: bash rm -rf build', 'Do you want to proceed? (y/n)'],
    lastOutputAt: now - 2000,
    now
  });
  assert.equal(needRes.state, 'needs_input');
  assert.ok(needRes.reason);

  // Settled interactive selection menu -> needs_input
  assert.equal(
    classifyAgentActivity({
      hasAgent: true,
      agentRunning: true,
      commandRunning: true,
      outputLines: ['Allow edit to src/index.ts?', '❯ 1. Yes, allow once'],
      lastOutputAt: now - 2500,
      now
    }).state,
    'needs_input'
  );

  // Settled idle prompt in running agent -> done
  assert.equal(
    classifyAgentActivity({
      hasAgent: true,
      agentRunning: true,
      commandRunning: true,
      outputLines: ['All 14 tests passed.', '❯ '],
      lastOutputAt: now - 5000,
      now
    }).state,
    'done'
  );

  // Exited agent -> done
  assert.equal(
    classifyAgentActivity({
      hasAgent: true,
      agentRunning: false,
      commandRunning: false,
      outputLines: ['Done!'],
      lastExitCode: 0,
      now
    }).state,
    'done'
  );

  // Notification gating
  assert.equal(shouldNotifyAgentTransition('working', 'needs_input', 'needsInput', undefined, now), true);
  assert.equal(shouldNotifyAgentTransition('working', 'done', 'needsInput', undefined, now), false);
  assert.equal(shouldNotifyAgentTransition('working', 'done', 'all', undefined, now), true);
  assert.equal(shouldNotifyAgentTransition('working', 'needs_input', 'off', undefined, now), false);
  // Cooldown suppresses duplicate spam
  assert.equal(shouldNotifyAgentTransition('working', 'needs_input', 'needsInput', now - 2000, now, 15_000), false);
});

test('gitWorktrees: creates parallel worktree, copies .env, detects setup script, lists & removes', async () => {
  const {
    sanitizeWorktreeSlug,
    parseWorktreePorcelain,
    createGitWorktree,
    listGitWorktrees,
    removeGitWorktree
  } = require('../out/gitWorktrees.js');

  assert.equal(sanitizeWorktreeSlug('feat/fix login!'), 'feat-fix-login');
  const parsed = parseWorktreePorcelain([
    'worktree /repo/main',
    'HEAD abc123',
    'branch refs/heads/main',
    '',
    'worktree /repo/wt/feat',
    'HEAD def456',
    'branch refs/heads/feat/ui'
  ].join('\n'));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].isMain, true);
  assert.equal(parsed[1].isMain, false);
  assert.equal(parsed[1].branch, 'feat/ui');

  const repo = initTempGitRepo('orcal-wt-unit-');
  const wtRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-wt-root-')));
  try {
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=123\n');
    fs.mkdirSync(path.join(repo, '.orcal'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.orcal', 'setup.sh'), 'echo setup-ok\n');
    execFileSync('git', ['add', '.orcal/setup.sh'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add setup'], { cwd: repo, stdio: 'ignore' });

    const created = await createGitWorktree({
      repoPath: repo,
      branchName: 'feat/parallel-agent',
      worktreeRoot: wtRoot,
      copyFiles: ['.env', '.env.local']
    });
    assert.equal(created.branch, 'feat/parallel-agent');
    assert.ok(fs.existsSync(created.worktreePath));
    assert.deepEqual(created.copiedFiles, ['.env']);
    assert.equal(fs.readFileSync(path.join(created.worktreePath, '.env'), 'utf8'), 'SECRET=123\n');
    assert.ok(created.setupScript && created.setupScript.includes('setup.sh'));

    const listed = await listGitWorktrees(repo);
    assert.equal(listed.length, 2);
    assert.ok(listed.some((w) => !w.isMain && w.branch === 'feat/parallel-agent'));

    await removeGitWorktree(repo, created.worktreePath, true);
    const afterRemove = await listGitWorktrees(repo);
    assert.equal(afterRemove.length, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test('gitDiff & gitPr: diff summary, file diff boundary check, review comment formatting, PR JSON & commit', async () => {
  const {
    getProjectDiffSummary,
    getFileDiffDetail,
    formatDiffCommentForAgent
  } = require('../out/gitDiff.js');
  const {
    commitProjectChanges,
    parseGhPrJson,
    buildPrFeedbackPrompt
  } = require('../out/gitPr.js');

  const repo = initTempGitRepo('orcal-diff-unit-');
  try {
    fs.writeFileSync(path.join(repo, 'app.js'), 'console.log("v1");\nconsole.log("v2");\n');
    fs.writeFileSync(path.join(repo, 'new-file.txt'), 'hello untracked\n');

    const summary = await getProjectDiffSummary(repo);
    assert.equal(summary.isGitRepo, true);
    assert.equal(summary.branch, 'main');
    assert.equal(summary.files.length, 2);
    assert.ok(summary.files.some((f) => f.path === 'app.js' && f.status === 'M' && f.insertions === 1));
    assert.ok(summary.files.some((f) => f.path === 'new-file.txt' && f.status === '?'));

    const modDiff = await getFileDiffDetail(repo, 'app.js');
    assert.ok(modDiff.diff.includes('+console.log("v2");'));

    const newDiff = await getFileDiffDetail(repo, 'new-file.txt');
    assert.ok(newDiff.diff.includes('+hello untracked'));

    // Path traversal protection
    await assert.rejects(() => getFileDiffDetail(repo, '../../etc/passwd'), /outside/i);

    // Comment formatting
    const commentText = formatDiffCommentForAgent({
      filePath: 'app.js',
      lineRange: '2',
      comment: 'Use structured logger',
      snippet: 'console.log("v2");'
    });
    assert.ok(commentText.includes('app.js:2'));
    assert.ok(commentText.includes('Use structured logger'));
    assert.ok(commentText.includes('console.log("v2");'));

    // Quick commit
    const committed = await commitProjectChanges(repo, 'feat: add v2', { stageAll: true, push: false });
    assert.equal(committed.pushed, false);
    const afterCommit = await getProjectDiffSummary(repo);
    assert.equal(afterCommit.files.length, 0);

    // PR JSON parsing + CI feedback prompt
    const pr = parseGhPrJson(JSON.stringify({
      number: 42,
      title: 'Fix auth flow',
      url: 'https://github.com/org/repo/pull/42',
      state: 'OPEN',
      reviewDecision: 'CHANGES_REQUESTED',
      statusCheckRollup: [
        { name: 'lint', conclusion: 'SUCCESS', workflowName: 'CI' },
        { name: 'unit-tests', conclusion: 'FAILURE', workflowName: 'CI', detailsUrl: 'https://ci/1' },
        { name: 'deploy', status: 'IN_PROGRESS' }
      ],
      reviews: [
        { author: { login: 'alice' }, state: 'CHANGES_REQUESTED', body: 'Please guard null token' }
      ],
      comments: [
        { author: { login: 'bob' }, body: 'Also check edge case on empty list' }
      ]
    }), 'feat/auth');
    assert.equal(pr.number, 42);
    assert.equal(pr.checks.length, 3);
    assert.equal(pr.checks.filter((c) => c.status === 'fail').length, 1);
    const feedback = buildPrFeedbackPrompt(pr);
    assert.ok(feedback && feedback.includes('unit-tests') && feedback.includes('Please guard null token'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('RemoteServer + saveUploadedFileBuffer: upload, diff, PR & worktree endpoints', async () => {
  const { RemoteServer } = require('../out/remoteServer.js');
  const { saveUploadedFileBuffer } = require('../out/terminalPath.js');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-upload-unit-'));
  const savedFiles = [];

  const server = new RemoteServer({
    host: '127.0.0.1',
    port: 0,
    token: 'feat-tok',
    allowInteraction: true,
    initialSnapshot: {
      version: 1,
      generatedAt: new Date().toISOString(),
      readOnly: false,
      workspaceTrusted: true,
      projects: []
    },
    handlers: {
      getProjectDiff: async (projectId) => ({ isGitRepo: true, projectId, files: [{ path: 'a.ts', status: 'M', insertions: 3, deletions: 1 }] }),
      getFileDiff: async (_projectId, filePath) => ({ filePath, status: 'M', diff: '+line\n', truncated: false, isBinary: false }),
      getProjectPr: async () => ({ ghAvailable: true, hasPr: false, checks: [], comments: [] }),
      uploadToTerminal: async ({ fileName, mimeType, base64 }) => {
        const savedPath = await saveUploadedFileBuffer(Buffer.from(base64, 'base64'), {
          fileName,
          mimeType,
          baseDir: tmpBase
        });
        savedFiles.push(savedPath);
        return { ok: true, savedPath };
      },
      sendDiffComment: async () => ({ ok: true }),
      commitChanges: async () => ({ ok: true, message: 'Committed' }),
      createPr: async () => ({ ok: true, url: 'https://github.com/org/repo/pull/9' }),
      sendPrFeedbackToTerminal: async () => ({ ok: true }),
      createWorktree: async ({ branchName }) => ({ ok: true, worktreePath: `/tmp/${branchName}` })
    }
  });

  const port = await server.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const diffRes = await fetch(`${base}/api/git/diff?projectId=p1&token=feat-tok`);
    assert.equal(diffRes.status, 200);
    assert.equal((await diffRes.json()).files[0].path, 'a.ts');

    const fileDiffRes = await fetch(`${base}/api/git/file-diff?projectId=p1&file=a.ts&token=feat-tok`);
    assert.equal(fileDiffRes.status, 200);
    assert.equal((await fileDiffRes.json()).diff, '+line\n');

    const prRes = await fetch(`${base}/api/git/pr?projectId=p1&token=feat-tok`);
    assert.equal(prRes.status, 200);
    assert.equal((await prRes.json()).ghAvailable, true);

    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const upRes = await fetch(`${base}/api/terminal/upload?token=feat-tok`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'p1',
        terminalId: 't1',
        fileName: 'bug screenshot.png',
        mimeType: 'image/png',
        base64: png1x1,
        prompt: 'fix this button'
      })
    });
    assert.equal(upRes.status, 200);
    const upData = await upRes.json();
    assert.equal(upData.ok, true);
    assert.ok(upData.savedPath.endsWith('.png') && fs.existsSync(upData.savedPath));

    for (const [endpoint, body] of [
      ['/api/terminal/comment', { projectId: 'p1', terminalId: 't1', filePath: 'a.ts', comment: 'Fix null check' }],
      ['/api/git/commit', { projectId: 'p1', message: 'chore: update', push: false }],
      ['/api/git/pr/create', { projectId: 'p1', title: 'New PR' }],
      ['/api/git/pr/fix-ci', { projectId: 'p1', terminalId: 't1' }],
      ['/api/project/worktree', { projectId: 'p1', branchName: 'feat/wt', agent: 'claude' }]
    ]) {
      const r = await fetch(`${base}${endpoint}?token=feat-tok`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      assert.equal(r.status, 200, `Expected 200 for ${endpoint}`);
    }
  } finally {
    await server.stop();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('VirtualTerminalScreen & TerminalOutputTracker: renders 2D VT100 TUI frames cleanly with replaceAll', () => {
  const { TerminalOutputTracker } = require('../out/terminalOutput.js');
  const tracker = new TerminalOutputTracker();

  // Simulate an alt-screen TUI (like agy / codex / claude) positioning text at rows 1, 3, 5
  const frame1 =
    '\x1b[?1049h\x1b[2J' +
    '\x1b[1;1HAntigravity CLI 1.5' +
    '\x1b[3;1H> Explain this repo' +
    '\x1b[5;1HThinking...';
  const ev1 = tracker.appendOutput('s-tui', 'file:///proj', frame1);
  assert.ok(ev1 && ev1.replaceAll === true, 'TUI frame should emit replaceAll=true');
  assert.deepEqual(ev1.lines, ['Antigravity CLI 1.5', '', '> Explain this repo', '', 'Thinking...']);

  // Redraw row 5 in place (like Ink/ratatui updating streamed response)
  const frame2 = '\x1b[5;1H\x1b[2KDone! Ready to help.';
  const ev2 = tracker.appendOutput('s-tui', 'file:///proj', frame2);
  assert.ok(ev2 && ev2.replaceAll === true);
  assert.deepEqual(ev2.lines, ['Antigravity CLI 1.5', '', '> Explain this repo', '', 'Done! Ready to help.']);

  // replaceLines updates buffer only when changed
  const rep1 = tracker.replaceLines('s-fallback', 'file:///proj', ['› hello', '◆ hi there']);
  assert.ok(rep1 && rep1.replaceAll === true);
  assert.equal(tracker.replaceLines('s-fallback', 'file:///proj', ['› hello', '◆ hi there']), undefined);
});

test('agentTranscript: parses live agy, codex, and claude JSONL transcripts by project cwd', () => {
  const { readLiveAgentTranscript } = require('../out/agentTranscript.js');
  const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-home-unit-')));
  const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-proj-unit-')));

  try {
    // 1. Antigravity (agy)
    const agyBase = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const agyLogDir = path.join(agyBase, 'brain', 'conv-123', '.system_generated', 'logs');
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyBase, 'history.jsonl'),
      JSON.stringify({ workspace: projDir, conversationId: 'conv-123', display: 'hello' }) + '\n'
    );
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Fix login bug' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', response: 'Checking auth.ts now.', tool_calls: [{ name: 'read_file' }] })
      ].join('\n') + '\n'
    );
    const agyRes = readLiveAgentTranscript({ kind: 'agy', cwd: projDir, homeDir: fakeHome });
    assert.ok(agyRes && agyRes.lines.some((l) => l.includes('Fix login bug')) && agyRes.lines.some((l) => l.includes('Checking auth.ts')));

    // 2. Codex
    const codexDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '12');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'rollout-1.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { cwd: projDir } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add dark mode' }] } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Implemented dark mode toggle.' }] } })
      ].join('\n') + '\n'
    );
    const codexRes = readLiveAgentTranscript({ kind: 'codex', cwd: projDir, homeDir: fakeHome });
    assert.ok(codexRes && codexRes.lines.some((l) => l.includes('Add dark mode')) && codexRes.lines.some((l) => l.includes('Implemented dark mode toggle.')));

    // 3. Claude Code
    const encoded = projDir.replace(/[^A-Za-z0-9]/g, '-');
    const claudeDir = path.join(fakeHome, '.claude', 'projects', encoded);
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'sess-1.jsonl'),
      [
        JSON.stringify({ type: 'user', cwd: projDir, message: { role: 'user', content: 'Run tests' } }),
        JSON.stringify({ type: 'assistant', cwd: projDir, message: { role: 'assistant', content: [{ type: 'text', text: 'All tests passed!' }] } })
      ].join('\n') + '\n'
    );
    const claudeRes = readLiveAgentTranscript({ kind: 'claude', cwd: projDir, homeDir: fakeHome });
    assert.ok(claudeRes && claudeRes.lines.some((l) => l.includes('Run tests')) && claudeRes.lines.some((l) => l.includes('All tests passed!')));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

async function runAll() {
  let passed = 0;
  for (const { name, fn } of suites) {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  }
  console.log(`Orca feature unit tests passed (${passed}/${suites.length}).`);
}

if (require.main === module) {
  runAll().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { runAll };
