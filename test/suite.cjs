const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');
const { name, publisher } = require('../package.json');
const extensionId = `${publisher}.${name}`;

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
  const [front, backend, tools] = vscode.workspace.workspaceFolders;
  const frontId = front.uri.toString();
  const backendId = backend.uri.toString();
  const toolsId = tools.uri.toString();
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

  await vscode.extensions.getExtension(extensionId).activate();
  await vscode.commands.executeCommand('orcal.projects.focus');
  const sidebar = await eventually(async () => (await debugTargets()).find(({ url }) =>
    url.startsWith('vscode-webview:') && url.includes(`extensionId=${extensionId}`)), 'Sidebar webview opened');
  const main = (await debugTargets()).find(({ type, url }) => type === 'page' && url.endsWith('/workbench.html'));
  const workbench = async (expression) => (await debugCommand(main, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const explorerShows = (name) => workbench(`Array.from(document.querySelectorAll('.explorer-folders-view .monaco-list-row')).some((row) => row.textContent.includes(${JSON.stringify(name)}))`);
  const projectPaneTop = () => workbench(`document.getElementById('workbench.parts.sidebar')
    ?.querySelector('.pane-body')?.getBoundingClientRect().top`);
  const fileRows = (expression) => workbench(`(() => {
    const rows = [...document.getElementById('workbench.parts.auxiliarybar')
      .querySelectorAll('.monaco-list-row .label-name')];
    ${expression}
  })()`);
  const fileNames = () => fileRows('return rows.map((row) => row.textContent)');
  const clickFile = async (name) => {
    const point = await eventually(() => fileRows(`
      const row = rows.find((item) => item.textContent === ${JSON.stringify(name)});
      if (!row) return;
      const rect = row.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    `), `Found ${name} in Project Files`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await debugCommand(main, 'Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
  };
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
  const activeProject = () => dom("return view.querySelector('#projects .active .name')?.textContent;");
  const width = (part) => workbench(`document.getElementById('workbench.parts.${part}').getBoundingClientRect().width`);
  const pressKey = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await debugCommand(main, 'Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
    }
  };
  const pressEnter = () => pressKey('Enter', 13);
  const typeInPicker = (text) => debugCommand(main, 'Input.insertText', { text });
  const pickerText = (text) => eventually(() => workbench(
    `document.querySelector('.quick-input-widget')?.getBoundingClientRect().height > 0 &&
      document.querySelector('.quick-input-widget')?.textContent.includes(${JSON.stringify(text)})`
  ), `Quick Pick shows ${text}`);
  const quickPickFocus = (name) => eventually(() => workbench(
    `document.querySelector('.quick-input-widget .monaco-list-row.focused')?.textContent.includes(${JSON.stringify(name)})`
  ), `Quick Pick focused ${name}`);
  const chooseQuickPick = async (name) => {
    const point = await eventually(() => workbench(`(() => {
      const row = [...document.querySelectorAll('.quick-input-widget .monaco-list-row')]
        .find((item) => item.querySelector('.label-name')?.textContent.trim() === ${JSON.stringify(name)});
      const rect = row?.getBoundingClientRect();
      if (rect?.width && rect.height) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`), `Quick Pick offered ${name}`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await debugCommand(main, 'Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
  };
  await eventually(async () => (await labels('#projects .name')).length === 3, 'Sidebar rendered three projects');
  const projectSwatches = () => dom(`return [...view.querySelectorAll('.project-swatch')].map((dot) =>
    view.defaultView.getComputedStyle(dot).backgroundColor);`);
  const originalSwatches = await eventually(async () => {
    const colors = await projectSwatches();
    return colors.length === 3 && new Set(colors).size === 3 && colors;
  }, 'Three projects receive visibly distinct colors');
  await click('#projects .project:first-child [data-action="actions"]');
  await chooseQuickPick('Change Project Color…');
  await chooseQuickPick('Amber');
  await eventually(async () => (await projectSwatches())[0] !== originalSwatches[0], 'Changed the frontend project color');
  const frontendColor = (await projectSwatches())[0];
  const paneTop = await eventually(projectPaneTop, 'Orcal Projects pane is visible');
  await click('#projects [data-action="switch"]', front.name);
  await select(frontId);
  await eventually(async () => (await fileNames()).includes('src'), 'Selected frontend files appear in the secondary sidebar');
  assert.ok(!(await fileNames()).includes('backend.txt'), 'No backend files appear in the frontend tree');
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
  await clickFile('src');
  await eventually(async () => decorated && (await fileNames()).includes('frontend.txt'), 'Project Files uses extension decorations');
  decorations.dispose();
  await clickFile('frontend.txt');
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === nested.toString(), 'Project Files opens a nested file in the editor');
  const justAdded = path.join(front.uri.fsPath, 'added.txt');
  await fs.writeFile(justAdded, 'created after opening Project Files');
  await eventually(async () => (await fileNames()).includes('added.txt'), 'Project Files refreshes when a file is created');
  await fs.unlink(justAdded);
  await eventually(async () => !(await fileNames()).includes('added.txt'), 'Project Files refreshes when a file is deleted');
  const addedInBranch = path.join(front.uri.fsPath, 'src', 'added-in-branch.txt');
  await fs.writeFile(addedInBranch, 'created inside an expanded folder');
  await eventually(async () => (await fileNames()).includes('added-in-branch.txt'), 'Project Files refreshes an expanded folder');
  await fs.unlink(addedInBranch);
  await eventually(async () => !(await fileNames()).includes('added-in-branch.txt'), 'Project Files removes a deleted file from that folder');

  const create = vscode.commands.executeCommand('orcal.newProjectFile');
  await pickerText('New File');
  await typeInPicker('notes.txt');
  await pressEnter();
  await create;
  const notes = vscode.Uri.joinPath(front.uri, 'notes.txt');
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === notes.toString(),
    'New File opens the file in its project');
  const rename = vscode.commands.executeCommand('orcal.renameProjectFile', { root: front.uri, uri: notes, directory: false });
  await pickerText('Rename');
  await typeInPicker('review-notes.txt');
  await pressEnter();
  await rename;
  await eventually(async () => (await fileNames()).includes('review-notes.txt'), 'Project tree reflects renamed file');
  assert.equal(await fs.readFile(path.join(front.uri.fsPath, 'review-notes.txt'), 'utf8'), '');
  const search = vscode.commands.executeCommand('orcal.findProjectFile');
  await pickerText('Find File in');
  await typeInPicker('frontend');
  await quickPickFocus('frontend.txt');
  await pressEnter();
  await search;
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === nested.toString(), 'Project file picker opens matching file');
  await vscode.commands.executeCommand('orcal.revealActiveProjectFile');
  await eventually(() => fileRows(`return rows.some((row) => row.textContent === 'frontend.txt' &&
    row.closest('.monaco-list-row').getAttribute('aria-selected') === 'true');`), 'Reveal selects the active file in Project Files');

  await vscode.window.showTextDocument(vscode.workspace.workspaceFile, { preview: false });
  const beforeRestore = await eventually(projectPaneTop, 'Orcal Projects is visible before selecting an open file');
  await click('#projects [data-action="switch"]', front.name);
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() === nested.toString(),
    'Selecting a project returns to its still-open file');
  assert.ok(Math.abs(await projectPaneTop() - beforeRestore) <= 1, 'Selecting an open file preserves the project selector position');

  await click('#new-terminal');
  await eventually(() => owned(front).length === 1, 'First frontend terminal opened');
  await vscode.window.showTextDocument(nested, { preview: false });
  await click('#new-terminal');
  await eventually(() => owned(front).length === 2, 'Second frontend terminal opened');
  const [frontOne, frontTwo] = owned(front);
  assert.notEqual(frontOne.creationOptions.env.ORCAL_TERMINAL_ID, frontTwo.creationOptions.env.ORCAL_TERMINAL_ID);
  await assertTabs(frontOne, frontTwo);
  const tabLabels = () => vscode.window.tabGroups.activeTabGroup.tabs.map((tab) => tab.label);
  const terminalsFirst = () => [frontOne.name, frontTwo.name].every((name) => tabLabels().slice(0, 2).includes(name));
  await eventually(terminalsFirst, 'Terminal tabs opened around a file are grouped before the file tabs');
  const colors = await eventually(async () => {
    const values = await workbench(`[...document.querySelectorAll('.editor-group-container.active .tab .terminal-tab')]
      .map((node) => getComputedStyle(node, '::before').color)`);
    return values.length >= 2 && values[0] !== values[1] && values;
  }, 'VS Code paints separate terminal icon colors');
  assert.notEqual(colors[0], colors[1]);
  await vscode.window.showTextDocument(nested, { preview: false });
  await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'tab', value: 2 });
  await eventually(() => terminalsFirst() &&
    vscode.window.activeTextEditor?.document.uri.toString() === nested.toString(),
  'A file inserted between terminals returns after them and remains focused');
  await click('#terminals [data-action="terminal"]', frontOne.name);
  await eventually(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === frontOne.name, 'Focused an individual frontend terminal');
  const colorPid = await frontOne.processId;
  const colorAction = vscode.commands.executeCommand('orcal.terminalActions', frontId, frontOne.creationOptions.env.ORCAL_TERMINAL_ID);
  await chooseQuickPick('Change Terminal Color…');
  await chooseQuickPick('Yellow');
  await colorAction;
  await eventually(() => workbench(`!!document.querySelector('.editor-group-container.active .tab.active .terminal-icon-terminal_ansiYellow')`),
    'Changed the color of a running terminal tab');
  assert.equal(await frontOne.processId, colorPid);
  const unmanaged = vscode.window.createTerminal({ name: 'Independent shell', location: { viewColumn: vscode.ViewColumn.One } });
  await assertTabs(frontOne, frontTwo, unmanaged);

  const frontPids = await Promise.all([frontOne.processId, frontTwo.processId]);
  assert.ok(frontPids.every(Boolean));
  const beforeSwitch = await eventually(projectPaneTop, 'Orcal Projects pane is visible before switching');
  await select(backendId);
  await assertTabs();
  await eventually(async () => (await fileNames()).includes('backend.txt'), 'Project Files follows the new selection');
  assert.equal((await projectSwatches())[0], frontendColor, 'Switching projects keeps the saved project color');
  await eventually(() => workbench(`[...document.querySelectorAll('.statusbar-item')]
    .some((item) => item.textContent.includes(${JSON.stringify(backend.name)}))`), 'Status bar shows the current project');
  await eventually(() => dom(`return view.getElementById('terminals-heading').textContent.includes(${JSON.stringify(backend.name)});`),
    'The terminal section labels its owning project');
  assert.ok(!(await fileNames()).some((name) => ['src', 'frontend.txt'].includes(name)), 'Frontend files are absent from the backend tree');
  assert.ok(Math.abs(await projectPaneTop() - beforeSwitch) <= 1, 'Switching terminal projects preserves the sidebar position');
  assert.deepEqual(await labels('#terminals .item-name'), []);
  await openTerminal(backendId);
  const backendTerminal = await eventually(() => owned(backend)[0], 'Backend terminal opened');
  await assertTabs(backendTerminal);
  const backendPid = await backendTerminal.processId;
  assert.ok(backendPid);
  assert.equal(owned(front).length, 2);
  const backendColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;
  await openTerminal(toolsId);
  const toolsTerminal = await eventually(() => owned(tools)[0], 'Tools terminal opened');
  await assertTabs(toolsTerminal);
  const toolsPid = await toolsTerminal.processId;
  assert.ok(toolsPid);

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
  await eventually(async () => (await fileNames()).includes('frontend.txt'), 'Project Files restores the expanded folder on return');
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
    for (const [id, tabs] of [[backendId, [backendTerminal]], [toolsId, [toolsTerminal]],
      [frontId, [frontOne, frontTwo, unmanaged]], [backendId, [backendTerminal]], [frontId, [frontOne, frontTwo, unmanaged]]]) {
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

  const lockedFile = vscode.Uri.joinPath(backend.uri, 'open-in-locked-project.txt');
  await fs.writeFile(lockedFile.fsPath, 'Project Files should target its own group');
  await select(backendId);
  await vscode.commands.executeCommand('workbench.action.lockEditorGroup');
  await click('#projects [data-action="switch"]', front.name);
  await eventually(async () => await activeProject() === front.name, 'Clicked the other project');
  await click('#projects [data-action="switch"]', backend.name);
  await eventually(async () => await activeProject() === backend.name && (await fileNames()).includes('open-in-locked-project.txt'),
    'Returned to the locked project and its file tree');
  const hasLockedFile = (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === lockedFile.toString();
  await clickFile('open-in-locked-project.txt');
  await eventually(() => vscode.window.tabGroups.activeTabGroup.activeTab && hasLockedFile(vscode.window.tabGroups.activeTabGroup.activeTab),
    'Project Files activated the clicked file');
  assert.equal(vscode.window.tabGroups.all.find((group) => group.tabs.some(hasLockedFile))?.viewColumn, backendColumn,
    'Project Files opens into the selected project group even when the group is locked');
  assert.equal(await visibleGroupCount(), 1, 'Opening a project file does not reveal the other editor groups');
  const beforeNewTerminal = [...vscode.window.tabGroups.all];
  await click('#new-terminal');
  const anotherTerminal = await eventually(() => owned(backend).find((terminal) => terminal !== backendTerminal),
    'The sidebar adds another terminal to the locked project');
  await assertTabs(backendTerminal, anotherTerminal);
  assert.deepEqual(vscode.window.tabGroups.all, beforeNewTerminal, 'A new terminal tab adds no editor group');
  assert.equal(await visibleGroupCount(), 1, 'A new terminal tab keeps the editor group maximized');
  anotherTerminal.dispose();
  await assertTabs(backendTerminal);
  await openTerminal(backendId);

  const ordinal = ['First', 'Second', 'Third'][backendColumn - 1];
  await vscode.commands.executeCommand(`workbench.action.focus${ordinal}EditorGroup`);
  await eventually(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === backendTerminal.name,
    'VS Code focused the backend terminal without using an Orcal command');
  await eventually(async () => await activeProject() === backend.name && (await fileNames()).includes('backend.txt'),
    'Native terminal focus synchronizes Orcal Projects and Project Files');

  await vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar');
  await eventually(async () => await width('auxiliarybar') === 0, 'Closed Project Files deliberately');
  const editorWidth = await width('editor');
  await click('#projects [data-action="switch"]', tools.name);
  await eventually(async () => await activeProject() === tools.name, 'Project switch while the tree is closed');
  await assertTabs(toolsTerminal);
  assert.equal(await toolsTerminal.processId, toolsPid);
  assert.equal(await width('auxiliarybar'), 0);
  assert.equal(await width('editor'), editorWidth);
  await fs.writeFile(path.join(tools.uri.fsPath, 'added-while-hidden.txt'), 'created while Project Files was hidden');
  await vscode.commands.executeCommand('orcal.showProjectFiles');
  await eventually(async () => {
    const names = await fileNames();
    return names.includes('tools.txt') && names.includes('added-while-hidden.txt');
  }, 'Reopening Project Files reads changes made while it was hidden');

  const action = vscode.commands.executeCommand('orcal.terminalActions', toolsId, toolsTerminal.creationOptions.env.ORCAL_TERMINAL_ID);
  await quickPickFocus('Rename Terminal');
  await pressEnter();
  await pickerText('Rename Terminal');
  await typeInPicker('Tools build');
  await pressEnter();
  await action;
  await eventually(() => toolsTerminal.name === 'Tools build', 'Renamed the actual terminal tab');
  assert.equal(await toolsTerminal.processId, toolsPid);
  if (toolsTerminal.shellIntegration) {
    const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 2' : 'sleep 2';
    toolsTerminal.shellIntegration.executeCommand(command);
    await eventually(() => dom("return view.querySelector('#terminals .session-status.running')?.textContent === 'Running';"),
      'Shell integration marks the running command');
    await eventually(() => dom("return !view.querySelector('#terminals .session-status.running');"),
      'The running badge clears when the command finishes');
  }
  await select(frontId);
  const modifiers = (process.platform === 'darwin' ? 4 : 2) | 1;
  for (const type of ['keyDown', 'keyUp']) {
    await debugCommand(main, 'Input.dispatchKeyEvent', { type, modifiers, key: 'j', code: 'KeyJ', windowsVirtualKeyCode: 74 });
  }
  await pickerText('Jump to Project or Terminal');
  await typeInPicker('Tools build');
  await quickPickFocus('Tools build');
  await pressEnter();
  await eventually(async () => await activeProject() === tools.name && vscode.window.activeTerminal === toolsTerminal,
    'Jump shortcut focused the exact terminal');
  await vscode.commands.executeCommand('orcal.previousProject');
  await assertTabs(frontOne, frontTwo, unmanaged);
  await select(toolsId);

  await click('#projects .project:last-child [data-action="actions"]');
  await eventually(() => workbench(`document.querySelector('.quick-input-widget .monaco-list-row.focused')?.textContent.includes('Hide from Orcal Projects')`),
    'Project actions menu offers Hide separately');
  await pressEnter();
  await eventually(async () => !(await labels('#projects .name')).includes(tools.name), 'Hide only removes the project row');
  assert.ok(vscode.workspace.workspaceFolders.some(({ uri }) => uri.toString() === toolsId));
  assert.equal(await toolsTerminal.processId, toolsPid);
  await click('#show-hidden');
  await eventually(() => workbench(`document.querySelector('.quick-input-widget .monaco-list-row.focused')?.textContent.includes(${JSON.stringify(tools.name)})`),
    'Hidden project is offered for restoration');
  await pressEnter();
  await eventually(async () => (await labels('#projects .name')).includes(tools.name), 'Restored the hidden project row');
  await click('#projects .project:last-child [data-action="actions"]');
  await chooseQuickPick('Pin Project');
  await eventually(async () => (await labels('#projects .name'))[0] === tools.name, 'Pinned project moved above unpinned projects');
  await vscode.commands.executeCommand('orcal.toggleCompactProjects');
  await eventually(() => dom("return view.body.classList.contains('compact');"), 'Compact list mode is applied');
  await select(frontId);

  const backendFile = vscode.Uri.joinPath(backend.uri, 'backend.txt');
  await vscode.commands.executeCommand('revealInExplorer', backendFile);
  await eventually(() => explorerShows('backend.txt'), 'The built-in Explorer is still available');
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
  let removal = vscode.commands.executeCommand('orcal.removeProject', backendId);
  await quickPickFocus('Cancel');
  await pressEnter();
  await removal;
  assert.equal(vscode.workspace.workspaceFolders.length, 3);
  await eventually(() => workbench("!document.querySelector('.quick-input-widget')?.getBoundingClientRect().height"),
    'The canceled confirmation closed');
  removal = vscode.commands.executeCommand('orcal.removeProject', backendId);
  await quickPickFocus('Cancel');
  await chooseQuickPick('Remove from Workspace');
  await removal;
  assert.equal(vscode.workspace.workspaceFolders.length, 2);
  assert.ok(vscode.window.terminals.includes(backendTerminal));
  assert.equal(await fs.readFile(path.join(backend.uri.fsPath, 'backend.txt'), 'utf8'), 'backend');
  await vscode.commands.executeCommand('orcal.undoRemoveProject');
  await eventually(async () => {
    const contents = await fs.readFile(vscode.workspace.workspaceFile.fsPath, 'utf8');
    return JSON.parse(contents).folders.length === 3;
  }, 'Undo restored the project in the workspace file');
  await select(backendId);
  await assertTabs(backendTerminal);
  assert.equal(await backendTerminal.processId, backendPid);

  const nestedRoot = vscode.Uri.joinPath(front.uri, 'tools');
  await fs.mkdir(nestedRoot.fsPath);
  await fs.writeFile(path.join(nestedRoot.fsPath, 'nested-only.txt'), 'child workspace');
  await vscode.commands.executeCommand('orcal.projects.focus');
  assert.ok(vscode.workspace.updateWorkspaceFolders(3, 0, { uri: nestedRoot, name: tools.name }));
  await eventually(() => vscode.workspace.workspaceFolders.length === 4, 'Registered a nested project with a duplicate name');
  const sidebarTarget = await eventually(async () => (await debugTargets()).find(({ url }) =>
    url.startsWith('vscode-webview:') && url.includes(`extensionId=${extensionId}`)), 'Restored Orcal sidebar');
  await eventually(async () => {
    const result = await debugCommand(sidebarTarget, 'Runtime.evaluate', {
      expression: `(() => {
        const view = document.querySelector('#active-frame')?.contentDocument;
        return [...(view?.querySelectorAll('.project') ?? [])]
          .filter(row => row.querySelector('.name')?.textContent === ${JSON.stringify(tools.name)})
          .map(row => row.querySelector('.disambiguation')?.textContent);
      })()`,
      returnByValue: true
    });
    const paths = result.result.value;
    return paths?.length === 2 && paths.every(Boolean) && new Set(paths).size === 2;
  }, 'Compact mode distinguishes duplicate project names');
  await select(frontId);
  await eventually(async () => (await fileNames()).includes('src') && !(await fileNames()).includes('tools'),
    'Project Files stops at separately registered nested folders');
  const nestedId = nestedRoot.toString();
  await select(nestedId);
  await eventually(async () => (await fileNames()).includes('nested-only.txt'), 'Selecting the nested project shows its own file');
  await clickFile('nested-only.txt');
  await eventually(() => vscode.window.activeTextEditor?.document.uri.toString() ===
    vscode.Uri.joinPath(nestedRoot, 'nested-only.txt').toString(), 'Opened a file in the nested project');
  await select(nestedId);
  assert.ok(await vscode.window.tabGroups.close(vscode.window.tabGroups.activeTabGroup.tabs));
  for (let attempt = 0; attempt < 2; attempt++) {
    await select(backendId);
    await assertTabs(backendTerminal);
    await select(nestedId);
    assert.equal(vscode.window.tabGroups.activeTabGroup.tabs.length, 0, 'A project stays empty after all its tabs are closed');
  }

  const sidebarWidth = await eventually(async () => {
    const w = await width('sidebar');
    return w > 0 && w;
  }, 'Primary sidebar is open');
  const auxWidth = await eventually(async () => {
    const w = await width('auxiliarybar');
    return w > 0 && w;
  }, 'Secondary sidebar is open');
  const testRoot = path.dirname(front.uri.fsPath);
  const extraFolders = [];
  for (let i = 1; i <= 4; i++) {
    const dir = path.join(testRoot, `extra-${i}`);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, `extra-${i}.txt`), `extra ${i}`);
    extraFolders.push(vscode.Uri.file(dir));
  }
  const baseCount = vscode.workspace.workspaceFolders.length;
  assert.ok(vscode.workspace.updateWorkspaceFolders(baseCount, 0, ...extraFolders.map((uri) => ({ uri }))));
  await eventually(() => vscode.workspace.workspaceFolders.length === baseCount + extraFolders.length,
    'Added extra projects to reach 8 projects');
  const extraIds = extraFolders.map((uri) => uri.toString());
  const allProjectIds = [frontId, backendId, toolsId, ...extraIds];
  for (const id of extraIds) {
    await select(id);
    assert.equal(await visibleGroupCount(), 1, 'Creating 7+ project groups keeps a single visible editor group');
  }
  await Promise.all([select(frontId), select(extraIds[0]), select(backendId), select(extraIds[2]), select(frontId)]);
  for (let round = 0; round < 2; round++) {
    for (const id of allProjectIds) {
      await select(id);
    }
  }
  assert.equal(await visibleGroupCount(), 1, 'Rapid switching across 8 projects does not split editor groups');
  assert.ok(Math.abs((await width('sidebar')) - sidebarWidth) <= 2, 'Primary sidebar keeps its width across 8 projects');
  assert.ok(Math.abs((await width('auxiliarybar')) - auxWidth) <= 2, 'Secondary sidebar keeps its width across 8 projects');
  assert.ok(vscode.workspace.updateWorkspaceFolders(baseCount, extraFolders.length));
  await eventually(() => vscode.workspace.workspaceFolders.length === baseCount, 'Removed extra test projects');

  const registeredCommands = await vscode.commands.getCommands(true);
  assert.ok(registeredCommands.includes('orcal.scanProjects'), 'Scan Folder command is registered');
  assert.ok(registeredCommands.includes('orcal.openWorkspace'), 'Open Workspace command is registered');
  const scanRoot = path.join(testRoot, 'scan-root');
  await fs.mkdir(path.join(scanRoot, 'scanned-git', '.git'), { recursive: true });
  await fs.mkdir(path.join(scanRoot, 'scanned-node'), { recursive: true });
  await fs.writeFile(path.join(scanRoot, 'scanned-node', 'package.json'), '{}');
  await fs.mkdir(path.join(scanRoot, 'group', 'nested-rust'), { recursive: true });
  await fs.writeFile(path.join(scanRoot, 'group', 'nested-rust', 'Cargo.toml'), '[package]');
  await fs.mkdir(path.join(scanRoot, 'node_modules', 'ignored-pkg'), { recursive: true });
  await fs.writeFile(path.join(scanRoot, 'node_modules', 'ignored-pkg', 'package.json'), '{}');
  await fs.mkdir(path.join(scanRoot, '.hidden-proj', '.git'), { recursive: true });
  const scan = vscode.commands.executeCommand('orcal.scanProjects', vscode.Uri.file(scanRoot));
  await pickerText('Add Scanned Projects');
  await pressEnter();
  await scan;
  await eventually(() => vscode.workspace.workspaceFolders.length === baseCount + 3,
    'Scan added the three discovered project folders');
  const scannedNames = vscode.workspace.workspaceFolders.slice(baseCount).map(({ name }) => name).sort();
  assert.deepEqual(scannedNames, ['nested-rust', 'scanned-git', 'scanned-node']);
  assert.ok(vscode.workspace.updateWorkspaceFolders(baseCount, 3));
  await eventually(() => vscode.workspace.workspaceFolders.length === baseCount, 'Removed scanned test projects');

  const frontGit = path.join(front.uri.fsPath, '.git');
  const branchLabels = async () => (await debugCommand(sidebarTarget, 'Runtime.evaluate', {
    expression: `(() => {
      const view = document.querySelector('#active-frame')?.contentDocument ?? document;
      return [...view.querySelectorAll('#projects .branch-name')].map((node) => node.textContent);
    })()`,
    returnByValue: true
  })).result.value ?? [];
  await fs.mkdir(frontGit, { recursive: true });
  await fs.writeFile(path.join(frontGit, 'HEAD'), 'ref: refs/heads/feature/orcal-branch\n');
  await eventually(async () => (await branchLabels()).includes('feature/orcal-branch'),
    'Sidebar displays the project Git branch');
  await fs.writeFile(path.join(frontGit, 'HEAD'), 'ref: refs/heads/main\n');
  await eventually(async () => (await branchLabels()).includes('main'),
    'Sidebar updates the project Git branch live');
  await fs.rm(frontGit, { recursive: true, force: true });

  frontOne.dispose();
  backendTerminal.dispose();
  toolsTerminal.dispose();
  unmanaged.dispose();
  console.log('Orcal smoke test passed: keyboard navigation, file actions, stable terminal groups, and project management.');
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
