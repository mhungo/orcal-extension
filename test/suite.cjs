const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');

async function eventually(check, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check();
    if (result) {
      return result;
    }
    await delay(60);
  }
  assert.fail(message);
}

async function readIfPresent(file) {
  return fs.readFile(file, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return '';
  });
}

async function debugTargets() {
  const portPath = path.join(process.env.ORCAL_TEST_ROOT, 'user-data', 'DevToolsActivePort');
  const [port] = (await fs.readFile(portPath, 'utf8')).split('\n');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  return response.json();
}

async function debugCommand(target, method, params) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`Timed out calling ${method}`));
    }, 3000);
    socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method, params })));
    socket.addEventListener('message', ({ data }) => {
      const reply = JSON.parse(data);
      if (reply.id === 1) {
        clearTimeout(timer);
        socket.close();
        if (reply.error) {
          reject(new Error(reply.error.message));
        } else {
          resolve(reply.result);
        }
      }
    });
  });
}

async function smokeTest() {
  const [front, backend] = vscode.workspace.workspaceFolders;
  const frontId = front.uri.toString();
  const backendId = backend.uri.toString();
  const select = (id) => vscode.commands.executeCommand('orcal.switchProject', id);
  const openTerminal = (id) => vscode.commands.executeCommand('orcal.openTerminal', id);
  const editorTerminals = () => vscode.window.tabGroups.activeTabGroup.tabs
    .filter(({ input }) => input instanceof vscode.TabInputTerminal).map(({ label }) => label).sort();
  const assertTabs = async (...terminals) => {
    const wanted = terminals.map(({ name }) => name).sort();
    await eventually(() => JSON.stringify(editorTerminals()) === JSON.stringify(wanted),
      `Expected editor terminal tabs [${wanted}] but saw [${editorTerminals()}]`);
  };
  const owned = (folder) => vscode.window.terminals.filter(({ creationOptions }) =>
    creationOptions.env?.ORCAL_PROJECT_ID && creationOptions.cwd?.toString() === folder.uri.toString()
  );

  await vscode.extensions.getExtension('orcal-local.orcal-projects').activate();
  await vscode.commands.executeCommand('orcal.projects.focus');
  const sidebar = await eventually(async () => (await debugTargets()).find(({ url }) =>
    url.startsWith('vscode-webview:') && url.includes('extensionId=orcal-local.orcal-projects')), 'Sidebar webview opened');
  const main = (await debugTargets()).find(({ type, url }) => type === 'page' && url.endsWith('/workbench.html'));
  const workbench = async (expression) => (await debugCommand(main, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const explorerShows = (name) => workbench(`Array.from(document.querySelectorAll('.explorer-folders-view .monaco-list-row')).some((row) => row.textContent.includes(${JSON.stringify(name)}))`);
  const projectPaneTop = () => workbench(`Array.from(document.querySelectorAll('.pane-header')).find((header) =>
    header.textContent.trim().toLowerCase().includes('orcal projects'))?.getBoundingClientRect().top`);
  const visibleGroupCount = () => workbench(`[...document.querySelectorAll('.editor-group-container')]
    .filter((group) => group.getBoundingClientRect().width > 0 && group.getBoundingClientRect().height > 0).length`);
  const dom = async (script) => {
    const result = await debugCommand(sidebar, 'Runtime.evaluate', {
      expression: `(() => { const view = document.querySelector('#active-frame')?.contentDocument ?? document; ${script} })()`,
      returnByValue: true
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
    return result.result.value;
  };
  const labels = (selector) => dom(`return [...view.querySelectorAll(${JSON.stringify(selector)})].map((row) => row.textContent);`);
  const click = async (selector, label) => {
    await eventually(() => dom(`
      const nodes = [...view.querySelectorAll(${JSON.stringify(selector)})];
      const target = ${label === undefined ? 'nodes[0]' : `nodes.find((node) => node.textContent.includes(${JSON.stringify(label)}))`};
      if (!target) return false;
      target.click(); return true;
    `), `Clicked ${label ?? selector}`);
  };
  await eventually(async () => (await labels('#projects .name')).length === 2, 'Sidebar rendered both projects');
  assert.equal(await dom(`return view.getElementById('files') === null;`), true);
  await vscode.commands.executeCommand('revealInExplorer', front.uri);
  await vscode.commands.executeCommand('list.collapse');
  await eventually(async () => !await explorerShows('src'), 'Frontend folder starts collapsed');
  const paneTop = await eventually(projectPaneTop, 'Orcal Projects pane is visible');
  await click('#projects [data-action="switch"]', front.name);
  await select(frontId);
  assert.equal(await explorerShows('src'), false, 'Switching projects leaves the folder collapsed');
  assert.ok(Math.abs(await projectPaneTop() - paneTop) <= 1, 'The project selector stays in place');

  const nested = vscode.Uri.joinPath(front.uri, 'src', 'frontend.txt');
  let decorated = false;
  const decorations = vscode.window.registerFileDecorationProvider({
    provideFileDecoration(uri) {
      if (uri.toString() === nested.toString()) {
        decorated = true;
        return new vscode.FileDecoration('T', 'Orcal test decoration');
      }
    }
  });
  await click('#projects [data-action="reveal"]');
  await eventually(() => explorerShows('src'), 'The folder button expands the project in the built-in Explorer');
  await vscode.commands.executeCommand('revealInExplorer', nested);
  await eventually(async () => decorated && await explorerShows('frontend.txt'), 'Explorer requested the extension decoration for the file');
  decorations.dispose();
  await vscode.commands.executeCommand('list.select');
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === nested.toString(), 'Native Explorer opened the nested file');

  await vscode.window.showTextDocument(vscode.workspace.workspaceFile, { preview: false });
  await vscode.commands.executeCommand('revealInExplorer', front.uri);
  await vscode.commands.executeCommand('list.collapse');
  const beforeRestore = await eventually(projectPaneTop, 'Orcal Projects is visible before restoring a file');
  await click('#projects [data-action="switch"]', front.name);
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === nested.toString(), 'Switching restores the last file');
  assert.ok(Math.abs(await projectPaneTop() - beforeRestore) <= 1, 'Restoring a file preserves the project selector position');

  await click('#new-terminal');
  await eventually(() => owned(front).length === 1, 'First frontend terminal opened');
  await click('#new-terminal');
  await eventually(() => owned(front).length === 2, 'Second frontend terminal opened');
  const [frontOne, frontTwo] = owned(front);
  assert.notEqual(frontOne.creationOptions.env.ORCAL_TERMINAL_ID, frontTwo.creationOptions.env.ORCAL_TERMINAL_ID);
  await assertTabs(frontOne, frontTwo);
  await click('#terminals [data-action="terminal"]', frontOne.name);
  await eventually(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === frontOne.name, 'Focused an individual frontend terminal');
  const unmanaged = vscode.window.createTerminal({ name: 'Independent shell', location: { viewColumn: vscode.ViewColumn.One } });
  await assertTabs(frontOne, frontTwo, unmanaged);

  const frontPids = await Promise.all([frontOne.processId, frontTwo.processId]);
  assert.ok(frontPids.every(Boolean));
  await vscode.commands.executeCommand('revealInExplorer', backend.uri);
  await vscode.commands.executeCommand('list.collapse');
  await eventually(async () => !await explorerShows('backend.txt'), 'Backend folder starts collapsed');
  const beforeSwitch = await eventually(projectPaneTop, 'Orcal Projects pane is visible before switching');
  await select(backendId);
  await assertTabs();
  assert.equal(await explorerShows('backend.txt'), false, 'Terminal switching leaves the Explorer tree collapsed');
  assert.ok(Math.abs(await projectPaneTop() - beforeSwitch) <= 1, 'Switching terminal projects preserves the sidebar position');
  assert.deepEqual(await labels('#terminals .item-name'), []);
  await openTerminal(backendId);
  const backendTerminal = await eventually(() => owned(backend)[0], 'Backend terminal opened');
  await assertTabs(backendTerminal);
  const backendPid = await backendTerminal.processId;
  assert.ok(backendPid);
  assert.equal(owned(front).length, 2);

  for (const [index, [folder, terminal]] of [[front, frontOne], [front, frontTwo], [backend, backendTerminal]].entries()) {
    const filename = `.orcal-cwd-${index}`;
    if (process.platform === 'win32') {
      terminal.sendText(`(Get-Location).Path | Set-Content -Encoding utf8 ${filename}`);
    } else {
      terminal.sendText(`pwd -P > ${filename}`);
    }
    const cwd = await eventually(() => readIfPresent(path.join(folder.uri.fsPath, filename)), 'Shell reported its own working directory');
    assert.equal(await fs.realpath(cwd.trim()), await fs.realpath(folder.uri.fsPath));
  }

  await select(frontId);
  await assertTabs(frontOne, frontTwo, unmanaged);
  assert.deepEqual(await Promise.all([frontOne.processId, frontTwo.processId]), frontPids);
  await eventually(async () => (await labels('#terminals .item-name')).length === 2, 'Both frontend sessions are listed again');
  await eventually(() => explorerShows('frontend.txt'), 'The Explorer kept the expanded folder on return');
  const movedTabs = [];
  const changed = vscode.window.tabGroups.onDidChangeTabs(({ opened, closed }) => movedTabs.push(...opened, ...closed));
  try {
    await Promise.all([select(frontId), select(backendId), select(frontId)]);
  } finally {
    changed.dispose();
  }
  assert.equal(movedTabs.filter(({ input }) => input instanceof vscode.TabInputTerminal).length, 0,
    'An already superseded project switch does not move terminal tabs');
  await assertTabs(frontOne, frontTwo, unmanaged);

  const before = await workbench(`(() => {
    const panel = document.getElementById('workbench.parts.panel');
    const editor = document.getElementById('workbench.parts.editor');
    const heights = new Set();
    let showedPanel = false;
    let handle;
    const sample = () => {
      showedPanel ||= !panel.classList.contains('hidden') && panel.getBoundingClientRect().height > 0;
      heights.add(editor.getBoundingClientRect().height);
      handle = requestAnimationFrame(sample);
    };
    sample();
    window.orcalEndMeasurement = () => {
      cancelAnimationFrame(handle);
      return { heights: [...heights], showedPanel };
    };
    return editor.getBoundingClientRect().height;
  })()`);
  const reopened = [];
  const stableTabs = vscode.window.tabGroups.onDidChangeTabs(({ opened, closed }) => reopened.push(...opened, ...closed));
  try {
    for (const [id, tabs] of [[backendId, [backendTerminal]], [frontId, [frontOne, frontTwo, unmanaged]],
      [backendId, [backendTerminal]], [frontId, [frontOne, frontTwo, unmanaged]]]) {
      await select(id);
      await assertTabs(...tabs);
      await eventually(async () => await visibleGroupCount() === 1, 'Only the selected editor group is visible');
    }
  } finally {
    stableTabs.dispose();
  }
  assert.equal(reopened.filter(({ input }) => input instanceof vscode.TabInputTerminal).length, 0,
    'Switching projects does not open or close existing terminal tabs');
  assert.deepEqual(await workbench('window.orcalEndMeasurement()'), { heights: [before], showedPanel: false },
    'Warm switches keep editor height steady and the terminal panel closed');

  const backendFile = vscode.Uri.joinPath(backend.uri, 'backend.txt');
  await vscode.commands.executeCommand('revealInExplorer', backendFile);
  await vscode.commands.executeCommand('list.select');
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === backendFile.toString() &&
    editorTerminals().includes(backendTerminal.name), 'Native Explorer opens the file in its own project group');

  await select(backendId);
  await assertTabs(backendTerminal);
  assert.equal(await backendTerminal.processId, backendPid);
  assert.equal((await debugTargets()).filter(({ type }) => type === 'page').length, 1);

  const legacyTitle = `${backend.name} · Orcal`;
  await vscode.commands.executeCommand('workbench.action.createTerminalEditor', {
    cwd: backend.uri,
    config: { name: legacyTitle, env: { ORCAL_PROJECT_ID: backendTerminal.creationOptions.env.ORCAL_PROJECT_ID } },
    location: { viewColumn: -3, auxiliary: { compact: true } }
  });
  const legacy = await eventually(() => owned(backend).find(({ name }) => name === legacyTitle), 'Legacy session found');
  const legacyPid = await legacy.processId;
  await select(backendId);
  await assertTabs(backendTerminal, legacy);
  await eventually(async () => (await debugTargets()).filter(({ type }) => type === 'page').length === 1,
    'Legacy terminal moved into the main window');
  assert.equal(await legacy.processId, legacyPid);
  legacy.dispose();

  frontTwo.dispose();
  await eventually(() => owned(front).length === 1, 'Closed background terminal was removed');
  await select(frontId);
  await assertTabs(frontOne, unmanaged);
  await vscode.commands.executeCommand('orcal.removeProject', backendId);
  assert.equal(vscode.workspace.workspaceFolders.length, 1);
  assert.ok(vscode.window.terminals.includes(backendTerminal));
  assert.equal(await fs.readFile(path.join(backend.uri.fsPath, 'backend.txt'), 'utf8'), 'backend');
  frontOne.dispose();
  backendTerminal.dispose();
  unmanaged.dispose();
  assert.ok(vscode.workspace.updateWorkspaceFolders(1, 0, { uri: backend.uri }));
  await eventually(async () => {
    const contents = await fs.readFile(vscode.workspace.workspaceFile.fsPath, 'utf8');
    return JSON.parse(contents).folders.length === 2;
  }, 'Both projects saved in the workspace file');
  console.log('Orcal smoke test passed: stable group switching, session reuse, native Explorer, and safe removal.');
}

async function run() {
  const deadline = new AbortController();
  try {
    await Promise.race([
      smokeTest(),
      delay(30000, undefined, { signal: deadline.signal }).then(() => assert.fail('Orcal smoke test timed out'))
    ]);
  } finally {
    deadline.abort();
  }
}

module.exports = { run };
