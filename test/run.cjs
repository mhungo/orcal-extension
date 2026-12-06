const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { downloadAndUnzipVSCode, runTests } = require('@vscode/test-electron');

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

  // VS Code's extension test mode uses in-memory storage. Use a regular
  // development host and the same isolated profile for each application launch.
  for (const phase of ['prepare', 'restore', 'restore-again', 'prepare-unavailable', 'reopen-unavailable']) {
    if (phase === 'prepare-unavailable') {
      fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, 'terminal.integrated.enablePersistentSessions': false }));
    }
    const resultFile = path.join(root, `restart-${phase}.json`);
    const child = spawnSync(executable, [
      phase.endsWith('-unavailable') ? unavailableWorkspace : workspace,
      '--user-data-dir', profile, '--extensions-dir', path.join(root, 'extensions'),
      '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates',
      '--no-sandbox', '--disable-gpu-sandbox', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      `--extensionDevelopmentPath=${path.join(__dirname, '..')}`, `--extensionDevelopmentPath=${probe}`
    ], { env: { ...process.env, ORCAL_RESTART_PHASE: phase, ORCAL_RESTART_RESULT: resultFile, ORCAL_RESTART_PROFILE: profile },
      stdio: 'inherit', timeout: 30000 });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `VS Code exited during restart test phase ${phase}`);
    const { error } = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    assert.equal(error, undefined, error);
  }
  console.log('Orcal restart test passed: terminal tabs and scrollback survived two full restarts, and an unavailable session reopened.');
}

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-vscode-')));
  const userData = path.join(root, 'user-data');
  const folders = ['front end', 'dịch vụ', 'tools'];
  const workspace = path.join(root, 'Orcal.code-workspace');
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
    'chat.disableAIFeatures': true,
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
