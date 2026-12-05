const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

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
  const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH ??
    (fs.existsSync(macExecutable) ? macExecutable : undefined);

  try {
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
