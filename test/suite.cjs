const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');
const { name, publisher } = require('../package.json');
const { decodeQrSvg } = require('./remote.unit.cjs');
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

async function debugEndpoint(pathname) {
  const portPath = path.join(process.env.ORCAL_TEST_ROOT, 'user-data', 'DevToolsActivePort');
  const [port] = (await fs.readFile(portPath, 'utf8')).split('\n');
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`);
  return response.json();
}

async function debugTargets() {
  return debugEndpoint('/json/list');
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
  const clickNewTerminal = async () => {
    await click('#new-terminal');
    await click('#new-menu .plus-menu-item', 'New Terminal');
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
  assert.equal(await dom("return view.querySelector('#isolation-mode')?.textContent?.trim();"), 'Workspace');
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

  await clickNewTerminal();
  await eventually(() => owned(front).length === 1, 'First frontend terminal opened');
  await vscode.window.showTextDocument(nested, { preview: false });
  await clickNewTerminal();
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
  await clickNewTerminal();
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

function findChromiumExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const resolved = execFileSync('which', [cmd], { encoding: 'utf8' }).trim();
      if (resolved) return resolved;
    } catch {
      // Not installed
    }
  }
  return undefined;
}

async function launchMobileCdpSession(url) {
  const executable = findChromiumExecutable();
  assert.ok(executable, 'Chromium/Chrome executable required for mobile viewport CDP test');
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orcal-mobile-cdp-'));
  const proc = spawn(executable, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    url
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Headless Chrome CDP timed out: ${stderr}`)), 8000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const match = stderr.match(/ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[^\s]+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Headless Chrome exited early (${code}): ${stderr}`));
    });
  });

  const cdpPort = new URL(wsUrl).port;
  const pageTarget = await eventually(async () => {
    const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
    return targets.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1:'));
  }, 'Mobile browser page target loaded');

  return {
    target: pageTarget,
    close: async () => {
      proc.kill('SIGKILL');
      await new Promise((resolve) => proc.once('exit', resolve));
      await fs.rm(userDataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}

function connectSseStream(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const events = [];
      let buf = '';
      let evName = 'message';
      let dataLines = [];
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line === '') {
            if (dataLines.length) {
              events.push({ event: evName, data: dataLines.join('\n') });
              evName = 'message';
              dataLines = [];
            }
          } else if (line.startsWith('event:')) {
            evName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      });
      resolve({
        statusCode: res.statusCode,
        events,
        waitForEvent: (pred) => eventually(() => events.find(pred), 'Expected SSE event'),
        close: () => { req.destroy(); res.destroy(); }
      });
    });
    req.on('error', reject);
  });
}

const evalWebview = async (target, script) => {
  const result = await debugCommand(target, 'Runtime.evaluate', {
    expression: `(() => { const view = document.querySelector('#active-frame')?.contentDocument ?? document; ${script} })()`,
    returnByValue: true
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
  return result.result.value;
};

const findWebviewWithSelector = async (selector) => {
  const targets = (await debugTargets()).filter(({ url }) => url.startsWith('vscode-webview:') && url.includes(`extensionId=${extensionId}`));
  for (const target of targets) {
    try {
      if (await evalWebview(target, `return Boolean(view.querySelector(${JSON.stringify(selector)}));`)) {
        return target;
      }
    } catch {
      // Ignore transient webview frame swaps
    }
  }
  return undefined;
};

async function remoteConnectTest() {
  const [front, backend] = vscode.workspace.workspaceFolders;
  const frontId = front.uri.toString();
  const backendId = backend.uri.toString();

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('orcal.connectRemote'), 'orcal.connectRemote command is registered');
  assert.ok(commands.includes('orcal.disconnectRemote'), 'orcal.disconnectRemote command is registered');

  await vscode.commands.executeCommand('orcal.projects.focus');
  const main = (await debugTargets()).find(({ type, url }) => type === 'page' && url.endsWith('/workbench.html'));
  const workbench = async (expression) => (await debugCommand(main, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const visibleGroupCount = () => workbench(`[...document.querySelectorAll('.editor-group-container')]
    .filter((group) => group.getBoundingClientRect().width > 0 && group.getBoundingClientRect().height > 0).length`);

  const sidebar = await eventually(() => findWebviewWithSelector('#projects'), 'Sidebar webview available');
  assert.equal(await evalWebview(sidebar, "return view.querySelector('#connect-remote')?.textContent.trim();"), 'Connect');

  // Create terminals for active & background projects before connecting to verify early tracker attachment
  const owned = (folder) => vscode.window.terminals.filter(({ creationOptions }) =>
    creationOptions.env?.ORCAL_PROJECT_ID && creationOptions.cwd?.toString() === folder.uri.toString()
  );
  await vscode.commands.executeCommand('orcal.newTerminal', frontId);
  const frontTerm = await eventually(() => owned(front)[0], 'Created frontend terminal for remote test');
  await vscode.commands.executeCommand('orcal.newTerminal', backendId);
  const backTerm = await eventually(() => owned(backend)[0], 'Created backend terminal for remote test');
  await vscode.commands.executeCommand('orcal.switchProject', frontId);
  await vscode.commands.executeCommand('orcal.openFileInOrcalTab', vscode.Uri.joinPath(front.uri, 'project.txt'));
  frontTerm.show(false);
  await eventually(() => vscode.window.activeTerminal === frontTerm, 'Focused frontend terminal alongside file tab');
  // Simulate VS Code auto-locking the terminal editor group (🔒)
  await vscode.commands.executeCommand('workbench.action.lockEditorGroup');
  const groupCountBeforeConnect = vscode.window.tabGroups.all.length;
  const frontGroupColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;

  const remoteConfig = vscode.workspace.getConfiguration('orcal.remoteConnect');
  const prevPublicUrl = remoteConfig.inspect('publicUrl')?.globalValue;
  const prevAllowInteraction = remoteConfig.inspect('allowInteraction')?.globalValue;
  let mobileSession;
  let sseClient;

  try {
    // 1. Trigger Connect via sidebar button while group is locked (🔒) with terminal + file tabs -> MUST NOT split!
    await eventually(() => evalWebview(sidebar, `
      const btn = view.querySelector('#connect-remote');
      if (!btn) return false;
      btn.click();
      return true;
    `), 'Clicked sidebar #connect-remote');

    const connectPanel = await eventually(() => findWebviewWithSelector('#qr-frame svg'), 'Connect panel rendered QR SVG');
    assert.equal(vscode.window.tabGroups.all.length, groupCountBeforeConnect,
      'Connect panel did not create a split editor group even when the terminal group was locked');
    assert.equal(vscode.window.tabGroups.activeTabGroup.viewColumn, frontGroupColumn,
      'Connect panel opened as a tab inside the active project group');
    assert.equal(await visibleGroupCount(), 1, 'Connect panel keeps single maximized editor group without splitting');
    await eventually(async () =>
      (await evalWebview(sidebar, "return view.querySelector('#connect-remote')?.classList.contains('active');")) === true,
    'Sidebar #connect-remote reflects active session');

    // Re-invoking command reveals existing panel without extra groups
    const sessionInfo = await vscode.commands.executeCommand('orcal.connectRemote');
    assert.equal(sessionInfo.running, true);
    assert.equal(await visibleGroupCount(), 1, 'Re-invoking orcal.connectRemote preserves single editor group');

    // 2. Extract URL + SVG from Connect panel DOM and decode independently via ISO/IEC 18004 decoder
    const lanUrl = await evalWebview(connectPanel, "return view.querySelector('#url-input')?.value;");
    const lanQrSvg = await evalWebview(connectPanel, "return view.querySelector('#qr-frame svg')?.outerHTML;");
    assert.ok(lanUrl && lanQrSvg, 'Connect panel displays URL and QR SVG');
    assert.equal(decodeQrSvg(lanQrSvg).payload, lanUrl, 'Independent ISO/IEC 18004 decoder decoded LAN QR SVG to exact URL');

    const parsedLan = new URL(lanUrl);
    const port = parsedLan.port;
    const token = parsedLan.searchParams.get('token');
    assert.ok(port && token, 'LAN URL includes bound port and session token');
    const localBase = `http://127.0.0.1:${port}`;
    const localUrl = `${localBase}/?token=${encodeURIComponent(token)}`;

    // 3. HTTP Auth & Interactive / Method Enforcement
    for (const [method, endpoint, headers] of [
      ['GET', '/', {}],
      ['GET', '/?token=bad-token', {}],
      ['GET', '/api/state', {}],
      ['GET', '/api/state', { Authorization: 'Bearer bad-token' }],
      ['GET', '/api/stream', {}],
      ['POST', '/api/terminal/input', {}]
    ]) {
      const res = await fetch(`${localBase}${endpoint}`, { method, headers });
      assert.equal(res.status, 401, `Expected 401 for ${method} ${endpoint}`);
    }
    for (const method of ['PUT', 'DELETE']) {
      const res = await fetch(`${localBase}/api/terminal/input?token=${encodeURIComponent(token)}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'echo pwned\n' })
      });
      assert.equal(res.status, 405, `Expected 405 for authenticated ${method}`);
    }

    // 4. Project grouping, live SSE streaming & Interactive POST control
    sseClient = await connectSseStream(`${localBase}/api/stream?token=${encodeURIComponent(token)}`);
    assert.equal(sseClient.statusCode, 200);
    const snapEv = await sseClient.waitForEvent((e) => e.event === 'snapshot');
    const initialSnap = JSON.parse(snapEv.data);
    assert.equal(initialSnap.readOnly, false, 'Default Remote Connect starts in Interactive mode');
    const apiFront = initialSnap.projects.find((p) => p.id === frontId);
    const apiBack = initialSnap.projects.find((p) => p.id === backendId);
    assert.ok(apiFront && apiBack, 'Remote snapshot includes all workspace projects by canonical URI');
    const frontTermId = frontTerm.creationOptions.env.ORCAL_TERMINAL_ID;
    const backTermId = backTerm.creationOptions.env.ORCAL_TERMINAL_ID;
    assert.ok(apiFront.terminals.some((t) => t.id === frontTermId),
      'Frontend terminal grouped under frontend project');
    assert.ok(apiBack.terminals.some((t) => t.id === backTermId),
      'Background terminal grouped under backend project');

    const backHasShellInt = await eventually(() => Boolean(backTerm.shellIntegration), 'Shell integration attached on background terminal')
      .then(() => true)
      .catch(() => false);
    if (backHasShellInt) {
      const marker = 'ORCAL_REMOTE_BG_STREAM_OK';
      const cmd = process.platform === 'win32' ? `Write-Output ${marker}` : `echo ${marker}`;
      const postRes = await fetch(`${localBase}/api/terminal/input?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ projectId: backendId, terminalId: backTermId, text: cmd, submit: true })
      });
      assert.equal(postRes.status, 200, 'Authenticated POST /api/terminal/input accepted in interactive mode');
      assert.equal(vscode.window.activeTerminal, backTerm, 'Remote input automatically focused & locked onto target terminal in VS Code');
      const outEv = await sseClient.waitForEvent((e) =>
        e.event === 'terminal-output' && JSON.parse(e.data).lines.some((l) => l.includes(marker))
      );
      assert.equal(JSON.parse(outEv.data).projectId, backendId, 'Interactive remote command streamed output with canonical backend projectId');
    }

    const keyRes = await fetch(`${localBase}/api/terminal/key?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: backendId, terminalId: backTermId, key: 'ctrl+c' })
    });
    assert.equal(keyRes.status, 200, 'POST /api/terminal/key accepted');

    // Verify phone photo upload & Git Diff endpoints work end-to-end
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const uploadRes = await fetch(`${localBase}/api/terminal/upload?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: backendId,
        terminalId: backTermId,
        fileName: 'phone-shot.png',
        mimeType: 'image/png',
        base64: png1x1,
        prompt: '',
        submit: false
      })
    });
    assert.equal(uploadRes.status, 200, 'POST /api/terminal/upload accepted');
    const uploadData = await uploadRes.json();
    assert.ok(uploadData.ok && uploadData.savedPath?.endsWith('.png'), 'Upload saved PNG to local disk');

    const diffRes = await fetch(`${localBase}/api/git/diff?projectId=${encodeURIComponent(frontId)}&token=${encodeURIComponent(token)}`);
    assert.equal(diffRes.status, 200, 'GET /api/git/diff responded cleanly');

    // 5. Real Chromium/CDP mobile viewport test (375x667 and 320x568): bright light theme + interactive drawer + read-only toggle
    mobileSession = await launchMobileCdpSession(localUrl);
    const mobileTarget = mobileSession.target;

    await debugCommand(mobileTarget, 'Emulation.setDeviceMetricsOverride', {
      width: 375, height: 667, deviceScaleFactor: 2, mobile: true
    });
    const evalMobile = async (expr) => (await debugCommand(mobileTarget, 'Runtime.evaluate', {
      expression: expr, returnByValue: true
    })).result.value;

    await eventually(async () => (await evalMobile("document.getElementById('conn-label')?.textContent")) === 'Live' &&
      (await evalMobile("document.querySelectorAll('.project-card').length")) >= 3,
    'Mobile Web UI connected live and rendered project cards');

    assert.equal(await evalMobile("document.documentElement.getAttribute('data-theme')"), 'light',
      'Mobile UI defaults to clean bright light theme');
    assert.equal(await evalMobile("document.getElementById('readonly-badge')?.textContent.trim()"), 'Interactive');
    assert.ok(await evalMobile('document.documentElement.scrollWidth <= window.innerWidth'),
      'Zero horizontal overflow at 375px mobile width');
    assert.ok(await evalMobile(`Boolean(document.querySelector('[data-project-id="${backendId}"] .terminal-card'))`),
      'Mobile UI groups backend terminal under backend project card');
    if (backHasShellInt) {
      await eventually(async () => await evalMobile("document.body.textContent.includes('ORCAL_REMOTE_BG_STREAM_OK')"),
        'Mobile UI displays streamed background terminal output');
    }

    // Open full-screen interactive terminal modal & verify interactive dock + zero overflow
    await evalMobile(`document.querySelector('[data-project-id="${backendId}"] .terminal-card')?.click()`);
    await eventually(async () =>
      (await evalMobile("document.getElementById('terminal-modal')?.hidden === false && document.getElementById('fs-dock')?.hidden === false")),
    'Full-screen interactive terminal modal & dock opened');
    assert.ok(await evalMobile('document.documentElement.scrollWidth <= window.innerWidth'),
      'Zero horizontal overflow in full-screen modal at 375px');

    await debugCommand(mobileTarget, 'Emulation.setDeviceMetricsOverride', {
      width: 320, height: 568, deviceScaleFactor: 2, mobile: true
    });
    await delay(50);
    assert.ok(await evalMobile('document.documentElement.scrollWidth <= window.innerWidth'),
      'Zero horizontal overflow at 320px mobile width');

    // Reveal Connect panel (remote input had switched focus to backTerm), then toggle Read-Only
    await vscode.commands.executeCommand('orcal.connectRemote');
    const liveConnectPanel = await eventually(() => findWebviewWithSelector('#interaction-toggle-btn'), 'Revealed Connect panel');

    await eventually(() => evalWebview(liveConnectPanel, `
      const btn = view.querySelector('#interaction-toggle-btn');
      if (!btn || btn.textContent?.trim() !== 'Interactive') return false;
      btn.click();
      return true;
    `), 'Toggled Connect panel to Read-Only');
    await eventually(async () =>
      (await evalWebview(liveConnectPanel, "return view.querySelector('#interaction-toggle-btn')?.textContent?.trim();")) === 'Read-Only',
    'Connect panel confirmed Read-Only mode');

    const roPostRes = await fetch(`${localBase}/api/terminal/input?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: backendId, terminalId: backTermId, text: 'echo blocked' })
    });
    assert.equal(roPostRes.status, 405, 'Toggling Read-Only immediately blocks POST /api/terminal/input with 405');
    await eventually(async () =>
      (await evalMobile("document.getElementById('readonly-badge')?.textContent.trim() === 'Read-Only' && document.getElementById('fs-dock')?.hidden === true")),
    'Mobile UI updated live to Read-Only and hid interactive dock');
    await evalMobile("document.getElementById('fs-close')?.click()");

    // 6. Token regeneration invalidates old token, updates QR SVG, and expires mobile client
    await eventually(() => evalWebview(liveConnectPanel, `
      const btn = view.querySelector('#regen-token-btn');
      if (!btn) return false;
      btn.click();
      return true;
    `), 'Clicked Regenerate Token');

    const newUrl = await eventually(async () => {
      const val = await evalWebview(liveConnectPanel, "return view.querySelector('#url-input')?.value;");
      return val && val !== lanUrl ? val : undefined;
    }, 'Regenerated URL updated in Connect panel');
    const newToken = new URL(newUrl).searchParams.get('token');
    assert.ok(newToken && newToken !== token, 'Regenerated token strictly differs from old token');
    const newQrSvg = await evalWebview(liveConnectPanel, "return view.querySelector('#qr-frame svg')?.outerHTML;");
    assert.equal(decodeQrSvg(newQrSvg).payload, newUrl, 'Regenerated QR SVG decodes to new URL');

    const oldRes = await fetch(`${localBase}/api/state?token=${encodeURIComponent(token)}`);
    assert.equal(oldRes.status, 401, 'Old token rejected with 401 after regeneration');
    const newRes = await fetch(`${localBase}/api/state?token=${encodeURIComponent(newToken)}`);
    assert.equal(newRes.status, 200, 'New token accepted after regeneration');

    await eventually(async () => (await evalMobile("document.getElementById('conn-label')?.textContent")) === 'Session Expired',
      'Mobile UI stopped retries and rendered Session Expired after 401 probe');

    await mobileSession.close();
    mobileSession = undefined;
    sseClient.close();
    sseClient = undefined;

    // 7. Closing Connect panel keeps server alive; disconnectRemote stops it; restarting preserves persisted token & port
    await vscode.commands.executeCommand('orcal.connectRemote');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    const aliveAfterClose = await fetch(`${localBase}/api/state?token=${encodeURIComponent(newToken)}`);
    assert.equal(aliveAfterClose.status, 200, 'Closing Connect panel tab preserves active server');

    await vscode.commands.executeCommand('orcal.disconnectRemote');
    await eventually(async () =>
      (await evalWebview(sidebar, "return view.querySelector('#connect-remote')?.classList.contains('active');")) === false,
    'Sidebar #connect-remote cleared active state after disconnect');
    await assert.rejects(() => fetch(`${localBase}/api/state?token=${encodeURIComponent(newToken)}`));

    // 8. Remote Internet mode via publicUrl + independent QR decode + persistent token reuse
    await remoteConfig.update('publicUrl', 'https://orcal-e2e.example.com/subpath/', vscode.ConfigurationTarget.Global);
    const remoteStart = await vscode.commands.executeCommand('orcal.connectRemote');
    assert.equal(remoteStart.running, true);
    assert.equal(remoteStart.token, newToken, 'Restarting Remote Connect reuses the persisted token without expiring links');
    assert.equal(String(remoteStart.port), String(port), 'Restarting Remote Connect reuses the persisted LAN port');
    const remotePanel = await eventually(() => findWebviewWithSelector('#mode-remote'), 'Reopened Connect panel');
    await eventually(() => evalWebview(remotePanel, `
      const btn = view.querySelector('#mode-remote');
      if (!btn) return false;
      btn.click();
      return true;
    `), 'Switched Connect panel to Remote mode');

    const remoteUrl = await eventually(async () => {
      const val = await evalWebview(remotePanel, "return view.querySelector('#url-input')?.value;");
      return val?.startsWith('https://orcal-e2e.example.com/subpath/?token=') ? val : undefined;
    }, 'Remote URL rendered with configured publicUrl and subpath');
    const remoteQrSvg = await evalWebview(remotePanel, "return view.querySelector('#qr-frame svg')?.outerHTML;");
    assert.equal(decodeQrSvg(remoteQrSvg).payload, remoteUrl, 'Remote mode QR SVG decodes to exact publicUrl');
  } finally {
    if (sseClient) sseClient.close();
    if (mobileSession) {
      await mobileSession.close().catch(() => {});
    }
    await vscode.commands.executeCommand('orcal.disconnectRemote').catch(() => {});
    await vscode.commands.executeCommand('workbench.action.unlockEditorGroup').catch(() => {});
    await remoteConfig.update('publicUrl', prevPublicUrl, vscode.ConfigurationTarget.Global);
    await remoteConfig.update('allowInteraction', prevAllowInteraction, vscode.ConfigurationTarget.Global);
    const openProjTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(({ input }) =>
      input instanceof vscode.TabInputText && input.uri.fsPath.endsWith('project.txt')
    );
    if (openProjTabs.length) await vscode.window.tabGroups.close(openProjTabs, true);
    frontTerm.dispose();
    backTerm.dispose();
  }

  console.log('Orcal Web Remote Connect E2E test passed: QR decode, auth/405, SSE streaming, 320px/375px mobile UI, token rotation, and Remote mode.');
}

async function terminalDropTest() {
  const [front] = vscode.workspace.workspaceFolders;
  const frontId = front.uri.toString();

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('orcal.sendPathToTerminal'), 'orcal.sendPathToTerminal command is registered');
  assert.ok(commands.includes('orcal.pasteImageToTerminal'), 'orcal.pasteImageToTerminal command is registered');
  assert.ok(commands.includes('orcal.dropToTerminal'), 'orcal.dropToTerminal command is registered');
  assert.ok(commands.includes('orcal.configureDropBehavior'), 'orcal.configureDropBehavior command is registered');
  assert.ok(commands.includes('orcal.openFileInOrcalTab'), 'orcal.openFileInOrcalTab command is registered');

  const dropCfg = vscode.workspace.getConfiguration('orcal.terminal');
  const prevDropBehavior = dropCfg.inspect('dropBehavior')?.globalValue;
  const prevPreventSplit = dropCfg.inspect('preventEditorSplit')?.globalValue;

  const owned = (folder) => vscode.window.terminals.filter(({ creationOptions }) =>
    creationOptions.env?.ORCAL_PROJECT_ID && creationOptions.cwd?.toString() === folder.uri.toString()
  );

  await vscode.commands.executeCommand('orcal.switchProject', frontId);
  await vscode.commands.executeCommand('orcal.newTerminal', frontId);
  const term = await eventually(() => owned(front)[0], 'Opened Orcal terminal for drop test');
  await eventually(() => {
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    return active?.input instanceof vscode.TabInputTerminal && active.label === term.name;
  }, 'Orcal terminal tab is active before drop test');

  const os = require('node:os');
  const extDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orcal-ext-drop-'));
  const extFile = path.join(extDir, 'external note.txt');
  const wsImage = path.join(front.uri.fsPath, 'sample-drop.png');
  // Valid 1x1 transparent PNG
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64'
  );
  await fs.writeFile(extFile, 'outside workspace\n');
  await fs.writeFile(wsImage, png1x1);

  try {
    // 1. Opening an external file while Orcal terminal is active -> auto-closed & focus returns to terminal
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(extFile));
    await eventually(() => {
      const group = vscode.window.tabGroups.activeTabGroup;
      const hasExtTab = group.tabs.some(({ input }) =>
        input instanceof vscode.TabInputText && input.uri.fsPath === extFile
      );
      return !hasExtTab && group.activeTab?.input instanceof vscode.TabInputTerminal &&
        group.activeTab.label === term.name;
    }, 'Dropped external file tab closed automatically and focus returned to Orcal terminal');

    // 1b. Dropping external file onto split edge (ViewColumn.Beside) -> split closes & focus returns to terminal
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(extFile), { viewColumn: vscode.ViewColumn.Beside });
    await eventually(() => {
      const hasExtAnywhere = vscode.window.tabGroups.all.some((g) => g.tabs.some(({ input }) =>
        input instanceof vscode.TabInputText && input.uri.fsPath === extFile
      ));
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return !hasExtAnywhere && active?.input instanceof vscode.TabInputTerminal && active.label === term.name;
    }, 'Split-edge external file drop closed split tab and returned focus to Orcal terminal');

    // 2. Opening a workspace image while Orcal terminal is active -> auto-closed & focus returns to terminal
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(wsImage));
    await eventually(() => {
      const group = vscode.window.tabGroups.activeTabGroup;
      const hasImgTab = group.tabs.some(({ input }) =>
        (input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputText) &&
        input.uri.fsPath === wsImage
      );
      return !hasImgTab && group.activeTab?.input instanceof vscode.TabInputTerminal &&
        group.activeTab.label === term.name;
    }, 'Dropped workspace image tab closed automatically and focus returned to Orcal terminal');

    // 3. Opening a normal workspace code/text file under default imagesAndExternal must NOT be redirected
    const wsText = vscode.Uri.joinPath(front.uri, 'project.txt');
    await vscode.commands.executeCommand('vscode.open', wsText);
    await eventually(() => {
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return active?.input instanceof vscode.TabInputText && active.input.uri.toString() === wsText.toString();
    }, 'Normal workspace text file opens in editor without being redirected');

    // Close project.txt so we can test allFiles mode cleanly
    const openWsTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(({ input }) =>
      input instanceof vscode.TabInputText && input.uri.toString() === wsText.toString()
    );
    if (openWsTabs.length) await vscode.window.tabGroups.close(openWsTabs, true);

    // 4. Send path & dropToTerminal (including base64 image) focus the Orcal terminal cleanly
    await vscode.commands.executeCommand('orcal.sendPathToTerminal', wsText);
    await eventually(() => {
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return active?.input instanceof vscode.TabInputTerminal && active.label === term.name;
    }, 'orcal.sendPathToTerminal focused the active Orcal terminal');

    await vscode.commands.executeCommand('orcal.dropToTerminal', {
      id: frontId,
      images: [{ name: 'clip.png', mimeType: 'image/png', base64: png1x1.toString('base64') }]
    });
    await eventually(() => {
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return active?.input instanceof vscode.TabInputTerminal && active.label === term.name;
    }, 'orcal.dropToTerminal saved image and kept focus on Orcal terminal');

    // 5. allFiles mode blocks workspace text file from opening in VS Code editor while terminal is focused
    await dropCfg.update('dropBehavior', 'allFiles', vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('vscode.open', wsText);
    await eventually(() => {
      const hasWsText = vscode.window.tabGroups.all.some((g) => g.tabs.some(({ input }) =>
        input instanceof vscode.TabInputText && input.uri.toString() === wsText.toString()
      ));
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return !hasWsText && active?.input instanceof vscode.TabInputTerminal && active.label === term.name;
    }, 'allFiles mode blocked workspace file from opening in editor and kept Orcal terminal focused');

    // Intentional openFileInOrcalTab still opens cleanly inside Orcal even under allFiles mode
    await vscode.commands.executeCommand('orcal.openFileInOrcalTab', wsText);
    await eventually(() => {
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return active?.input instanceof vscode.TabInputText && active.input.uri.toString() === wsText.toString();
    }, 'orcal.openFileInOrcalTab intentionally opened file in Orcal tab under allFiles mode');

    // 6. openInOrcalTab mode merges split-dropped file back into Orcal project group
    const toClose = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(({ input }) =>
      input instanceof vscode.TabInputText && input.uri.toString() === wsText.toString()
    );
    if (toClose.length) await vscode.window.tabGroups.close(toClose, true);
    term.show(false);
    await eventually(() => {
      const active = vscode.window.tabGroups.activeTabGroup.activeTab;
      return active?.input instanceof vscode.TabInputTerminal && active.label === term.name;
    }, 'Returned focus to Orcal terminal before openInOrcalTab split test');
    const termColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;
    await dropCfg.update('dropBehavior', 'openInOrcalTab', vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('vscode.open', wsText, { viewColumn: vscode.ViewColumn.Beside });
    await eventually(() => {
      const activeGroup = vscode.window.tabGroups.activeTabGroup;
      const active = activeGroup.activeTab;
      return activeGroup.viewColumn === termColumn &&
        active?.input instanceof vscode.TabInputText &&
        active.input.uri.toString() === wsText.toString();
    }, 'openInOrcalTab merged split-opened file into the Orcal terminal group');
  } finally {
    await dropCfg.update('dropBehavior', prevDropBehavior, vscode.ConfigurationTarget.Global);
    await dropCfg.update('preventEditorSplit', prevPreventSplit, vscode.ConfigurationTarget.Global);
    term.dispose();
    await fs.rm(extDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(wsImage, { force: true }).catch(() => {});
  }

  console.log('Orcal terminal drop E2E test passed: split/external/image redirect, allFiles mode, openInOrcalTab merge, and drop/sendPath commands.');
}

async function agentSessionTest() {
  const [front] = vscode.workspace.workspaceFolders;
  const frontId = front.uri.toString();

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('orcal.newAgentTerminal'), 'orcal.newAgentTerminal command is registered');
  assert.ok(commands.includes('orcal.createWorktree'), 'orcal.createWorktree command is registered');
  assert.ok(commands.includes('orcal.removeWorktree'), 'orcal.removeWorktree command is registered');
  assert.ok(commands.includes('orcal.reviewProjectDiff'), 'orcal.reviewProjectDiff command is registered');
  assert.ok(commands.includes('orcal.sendDiffCommentToTerminal'), 'orcal.sendDiffCommentToTerminal command is registered');
  assert.ok(commands.includes('orcal.gitCommitAndPr'), 'orcal.gitCommitAndPr command is registered');

  const termCfg = vscode.workspace.getConfiguration('orcal.terminal');
  assert.equal(termCfg.get('autoResumeAgents'), 'auto', 'autoResumeAgents defaults to auto');
  assert.equal(termCfg.get('useTmuxPersistence'), false, 'useTmuxPersistence defaults to false');

  await vscode.commands.executeCommand('orcal.projects.focus');
  const sidebar = await eventually(() => findWebviewWithSelector('#new-agent-terminal'), 'Sidebar renders #new-agent-terminal launcher');
  const launcherText = await evalWebview(sidebar, "return view.querySelector('#new-agent-terminal')?.textContent?.trim();");
  assert.equal(launcherText, '+ Agent', 'Sidebar renders + Agent launcher pill');

  let agentTerm;
  try {
    await vscode.commands.executeCommand('orcal.switchProject', frontId);
    await vscode.commands.executeCommand('orcal.newAgentTerminal', frontId, 'claude', false);
    agentTerm = await eventually(
      () => vscode.window.terminals.find((t) => t.name.startsWith(`${front.name} · Claude`)),
      'Created dedicated Claude agent terminal tab'
    );

    await eventually(async () => {
      const badge = await evalWebview(sidebar, "return view.querySelector('#terminals .agent-badge.agent-claude')?.textContent?.trim();");
      return badge === 'claude';
    }, 'Sidebar renders .agent-badge.agent-claude for the agent terminal');

    const sessionInfo = await vscode.commands.executeCommand('orcal.connectRemote');
    assert.equal(sessionInfo.running, true);
    const stateRes = await fetch(`http://127.0.0.1:${sessionInfo.port}/api/state?token=${encodeURIComponent(sessionInfo.token)}`);
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();
    const frontProj = snap.projects.find((p) => p.id === frontId);
    assert.ok(
      frontProj?.terminals.some((t) => t.agent === 'claude' && t.name === agentTerm.name),
      'Web Remote Connect snapshot exposes agent kind on terminal entry'
    );
  } finally {
    await vscode.commands.executeCommand('orcal.disconnectRemote').catch(() => {});
    if (agentTerm) agentTerm.dispose();
  }

  console.log('Orcal AI agent session E2E test passed: + Agent launcher, dedicated agent terminal, sidebar badge, and remote snapshot.');
}

async function runWithTimeout(label, fn, timeoutMs) {
  const deadline = new AbortController();
  try {
    await Promise.race([
      fn(),
      delay(timeoutMs, undefined, { signal: deadline.signal }).then(() => assert.fail(`${label} timed out`))
    ]);
  } finally {
    deadline.abort();
  }
}

async function run() {
  await runWithTimeout('Orcal smoke test', smokeTest, 30000);
  await runWithTimeout('Orcal Web Remote Connect test', remoteConnectTest, 30000);
  await runWithTimeout('Orcal terminal drop test', terminalDropTest, 30000);
  await runWithTimeout('Orcal AI agent session test', agentSessionTest, 30000);
}

module.exports = { run };
