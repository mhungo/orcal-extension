const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { downloadAndUnzipVSCode, runTests } = require('@vscode/test-electron');
const { runAll: runRemoteUnitTests } = require('./remote.unit.cjs');
const { runAll: runDropUnitTests } = require('./drop.unit.cjs');
const { runAll: runAgentUnitTests } = require('./agent.unit.cjs');
const { runAll: runOrcaFeatureUnitTests } = require('./orcaFeatures.unit.cjs');
const { runAll: runProjectRegistryUnitTests } = require('./projectRegistry.unit.cjs');

function runRestartTest(executable, root, folders) {
  const profile = path.join(root, 'restart');
  const probe = path.join(root, 'restart-extension');
  const workspace = path.join(root, 'Restart.code-workspace');
  const unavailableWorkspace = path.join(root, 'Unavailable.code-workspace');
  fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
  fs.mkdirSync(probe);
  const workspaceContents = JSON.stringify({ folders: folders.map((folder) => ({ path: folder })) });
  fs.writeFileSync(workspace, workspaceContents);
  fs.writeFileSync(unavailableWorkspace, workspaceContents);
  const settingsPath = path.join(profile, 'User', 'settings.json');
  const settings = {
    'chat.disableAIFeatures': true,
    'editor.accessibilitySupport': 'on',
    'telemetry.telemetryLevel': 'off',
    'terminal.integrated.confirmOnExit': 'never',
    'workbench.startupEditor': 'none'
  };
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  fs.writeFileSync(path.join(probe, 'package.json'), JSON.stringify({
    name: 'orcal-restart-test', publisher: 'local', version: '0.0.1',
    engines: { vscode: '^1.106.0' }, main: 'restart.cjs', activationEvents: ['onStartupFinished']
  }));
  fs.copyFileSync(path.join(__dirname, 'restart.cjs'), path.join(probe, 'restart.cjs'));

  const mockBin = path.join(root, 'mock-bin');
  const mockZdotdir = path.join(root, 'mock-zdotdir');
  const agentLog = path.join(root, 'claude-invocations.log');
  const agentWorkspace = path.join(root, 'AgentRestart.code-workspace');
  fs.mkdirSync(mockBin, { recursive: true });
  fs.mkdirSync(mockZdotdir, { recursive: true });
  fs.writeFileSync(
    path.join(mockZdotdir, '.zshrc'),
    `export PATH=${JSON.stringify(mockBin)}:"$PATH"\n`
  );
  fs.writeFileSync(agentWorkspace, workspaceContents);
  const mockClaude = path.join(mockBin, 'claude');
  fs.writeFileSync(
    mockClaude,
    [
      '#!/bin/sh',
      `printf '%s\\t%s\\n' "$(pwd)" "$*" >> ${JSON.stringify(agentLog)}`,
      'case "$*" in',
      '  *--resume*|*--continue*)',
      '    echo "ORCAL_AGENT_RESUMED:$*"',
      '    exit 0',
      '    ;;',
      'esac',
      'echo "ORCAL_AGENT_STARTED:$*"',
      'sleep 30'
    ].join('\n'),
    { mode: 0o755 }
  );

  // VS Code's extension test mode uses in-memory storage. Use a regular
  // development host and the same isolated profile for each application launch.
  for (const phase of [
    'prepare',
    'restore',
    'restore-again',
    'prepare-agent',
    'restore-agent',
    'prepare-unavailable',
    'reopen-unavailable'
  ]) {
    if (phase === 'prepare-unavailable') {
      fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, 'terminal.integrated.enablePersistentSessions': false }));
    }
    const targetWorkspace = phase.endsWith('-unavailable')
      ? unavailableWorkspace
      : phase.endsWith('-agent')
        ? agentWorkspace
        : workspace;
    const phaseEnv = {
      ...process.env,
      ORCAL_RESTART_PHASE: phase,
      ORCAL_RESTART_RESULT: path.join(root, `restart-${phase}.json`),
      ORCAL_RESTART_PROFILE: profile,
      ORCAL_AGENT_LOG: agentLog,
      ...(phase.endsWith('-agent')
        ? {
            PATH: `${mockBin}${path.delimiter}${process.env.PATH ?? ''}`,
            ZDOTDIR: mockZdotdir
          }
        : {})
    };
    const resultFile = phaseEnv.ORCAL_RESTART_RESULT;
    const child = spawnSync(executable, [
      targetWorkspace,
      '--user-data-dir', profile, '--extensions-dir', path.join(root, 'extensions'),
      '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates',
      '--no-sandbox', '--disable-gpu-sandbox', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      `--extensionDevelopmentPath=${path.join(__dirname, '..')}`, `--extensionDevelopmentPath=${probe}`
    ], { env: phaseEnv,
      stdio: 'inherit', timeout: 30000 });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `VS Code exited during restart test phase ${phase}`);
    const { error } = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(error, undefined, error);
  }
  console.log('Orcal restart test passed: terminal tabs, scrollback, and active AI agent sessions survived full restarts, and an unavailable session reopened.');
}

async function main() {
  await runRemoteUnitTests();
  await runDropUnitTests();
  await runAgentUnitTests();
  await runOrcaFeatureUnitTests();
  await runProjectRegistryUnitTests();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-vscode-')));
  const userData = path.join(root, 'user-data');
  const folders = ['front end', 'dịch vụ', 'tools'];
  const workspace = path.join(root, 'Orcal.code-workspace');
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
    'chat.disableAIFeatures': true,
    'orcal.projects.isolationMode': 'workspace',
    'telemetry.telemetryLevel': 'off',
    'workbench.startupEditor': 'none'
  }));
  for (const folder of folders) {
    fs.mkdirSync(path.join(root, folder));
    fs.writeFileSync(path.join(root, folder, 'project.txt'), folder);
  }
  fs.mkdirSync(path.join(root, folders[0], 'src'));
  fs.writeFileSync(path.join(root, folders[0], 'src', 'frontend.txt'), 'frontend');
  fs.writeFileSync(path.join(root, folders[1], 'backend.txt'), 'backend');
  fs.writeFileSync(path.join(root, folders[2], 'tools.txt'), 'tools');
  fs.writeFileSync(workspace, JSON.stringify({ folders: folders.map((folder) => ({ path: folder })) }));

  const macExecutable = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
  try {
    const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH ??
      (fs.existsSync(macExecutable) ? macExecutable : await downloadAndUnzipVSCode({}));
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: path.join(__dirname, '..'),
      extensionTestsPath: path.join(__dirname, 'suite.cjs'),
      extensionTestsEnv: { ORCAL_TEST_ROOT: root },
      launchArgs: [
        workspace, '--user-data-dir', userData, '--extensions-dir', path.join(root, 'extensions'),
        '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates',
        '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'
      ]
    });
    runRestartTest(vscodeExecutablePath, root, folders);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
