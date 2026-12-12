const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');

async function eventually(check, message) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(message);
}

async function workbench(expression) {
  const [port] = (await fs.readFile(path.join(process.env.ORCAL_RESTART_PROFILE, 'DevToolsActivePort'), 'utf8')).split('\n');
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
  const target = targets.find(({ type, url }) => type === 'page' && url.endsWith('/workbench.html'));
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('Timed out reading the VS Code workbench'));
    }, 3000);
    socket.addEventListener('open', () => socket.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true }
    })));
    socket.addEventListener('message', ({ data }) => {
      const response = JSON.parse(data);
      if (response.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      if (response.error) reject(new Error(response.error.message));
      else resolve(response.result.result.value);
    });
  });
}

async function testRestart() {
  await assertSidebar('Orcal Projects');
  assert.equal(vscode.workspace.getConfiguration('terminal.integrated').get('persistentSessionReviveProcess'),
    'onExitAndWindowClose');
  const [first, second] = vscode.workspace.workspaceFolders;
  const savedSession = path.join(path.dirname(process.env.ORCAL_RESTART_RESULT), 'saved-terminal.json');
  if (process.env.ORCAL_RESTART_PHASE === 'prepare-unavailable') {
    assert.equal(vscode.workspace.getConfiguration('terminal.integrated').get('enablePersistentSessions'), false);
    await vscode.commands.executeCommand('orcal.newTerminal', first.uri.toString());
    const [terminal] = vscode.window.terminals;
    await fs.writeFile(savedSession, JSON.stringify({
      id: terminal.creationOptions.env.ORCAL_TERMINAL_ID,
      name: terminal.name,
      color: terminal.creationOptions.color.id
    }));
    return;
  }
  if (process.env.ORCAL_RESTART_PHASE === 'reopen-unavailable') {
    await testReopenUnavailable(first, savedSession);
    return;
  }
  if (process.env.ORCAL_RESTART_PHASE === 'prepare-agent' || process.env.ORCAL_RESTART_PHASE === 'restore-agent') {
    await testAgentRestart(second);
    return;
  }
  const sessions = [[first, 1], [first, 2], [second, 1]];
  const names = sessions.map(([folder, number]) => `${folder.name} · Orcal ${number}`);
  const markers = sessions.map((_, index) => `orcal-persisted-output-${index + 1}`);
  const prepare = process.env.ORCAL_RESTART_PHASE === 'prepare';
  if (prepare) {
    for (const [folder] of sessions) await vscode.commands.executeCommand('orcal.newTerminal', folder.uri.toString());
  } else {
    // Orcal should select the revived terminal instead of creating a new shell.
    const target = vscode.window.terminals.find(({ name }) => name === names.at(-1));
    assert.ok(target, 'The last active Orcal terminal was revived with its title');
    await vscode.commands.executeCommand('orcal.openTerminal', second.uri.toString());
    assert.equal(vscode.window.activeTerminal, target);
    const background = vscode.window.tabGroups.all.find((group) => group.tabs.some(({ label }) => label === names[0]));
    assert.ok(background?.activeTab?.input instanceof vscode.TabInputText, 'The background group keeps its selected file');
    await assertMaximized();
  }
  assert.deepEqual(vscode.window.terminals.map(({ name }) => name).sort(), [...names].sort());
  assert.equal(vscode.window.tabGroups.all.length, 2, 'The workspace keeps one editor group per project');

  for (const [index, name] of names.entries()) {
    const [folder] = sessions[index];
    await vscode.commands.executeCommand('orcal.switchProject', folder.uri.toString());
    const terminal = vscode.window.terminals.find((item) => item.name === name);
    terminal.show();
    await eventually(() => vscode.window.activeTerminal === terminal, `Focused ${name}`);
    if (prepare) {
      terminal.sendText('cd ..');
      terminal.sendText(`echo ${markers[index]}`);
    }
    const line = JSON.stringify(markers[index]);
    await eventually(() => workbench(`[...document.querySelectorAll(
      '.editor-group-container.active .xterm-accessibility-tree [role="listitem"]'
    )].some(row => row.textContent.trim() === ${line})`), `Scrollback contains the output for ${name}`);
  }

  await vscode.commands.executeCommand('orcal.switchProject', first.uri.toString());
  const firstGroup = vscode.window.tabGroups.activeTabGroup;
  await vscode.commands.executeCommand('vscode.open', vscode.Uri.joinPath(first.uri, 'project.txt'), {
    viewColumn: firstGroup.viewColumn, preview: false
  });
  await vscode.commands.executeCommand('orcal.switchProject', second.uri.toString());
  await assertMaximized();
  await vscode.commands.executeCommand('workbench.view.explorer', { preserveFocus: true });
  await assertSidebar('Explorer');
}

async function assertSidebar(title) {
  await eventually(() => workbench(`(() => {
    const sidebar = document.getElementById('workbench.parts.sidebar');
    return sidebar?.getBoundingClientRect().width > 0 &&
      sidebar.querySelector('.title-label')?.textContent.trim() === ${JSON.stringify(title)};
  })()`), `The sidebar shows ${title}`);
}

async function testReopenUnavailable(folder, savedSession) {
  const { id, name, color } = JSON.parse(await fs.readFile(savedSession, 'utf8'));
  assert.equal(vscode.window.terminals.length, 0, 'VS Code left persistent shells closed');
  const project = folder.uri.toString();
  await vscode.commands.executeCommand('orcal.switchProject', project);
  const group = vscode.window.tabGroups.activeTabGroup;
  const groupCount = vscode.window.tabGroups.all.length;
  const options = vscode.commands.executeCommand('orcal.terminalActions', project, id);
  await eventually(() => workbench(`document.querySelector(
    '.quick-input-widget .monaco-list-row.focused .label-name'
  )?.textContent.trim() === 'Reopen Terminal'`), 'The unavailable entry offers Reopen Terminal');
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await options;

  assert.equal(vscode.window.terminals.length, 1);
  const [reopened] = vscode.window.terminals;
  assert.equal(reopened.name, name);
  assert.equal(reopened.creationOptions.env.ORCAL_TERMINAL_ID, id);
  assert.equal(reopened.creationOptions.color.id, color);
  assert.equal(reopened.creationOptions.cwd.toString(), project);
  assert.ok(group.tabs.some((tab) => tab.input instanceof vscode.TabInputTerminal && tab.label === name));
  assert.equal(vscode.window.tabGroups.all.length, groupCount, 'Reopen adds one tab to the existing editor group');
}

async function testAgentRestart(folder) {
  const expectedName = `${folder.name} · Orcal 1`;
  const logFile = process.env.ORCAL_AGENT_LOG;
  if (process.env.ORCAL_RESTART_PHASE === 'prepare-agent') {
    await vscode.commands.executeCommand('orcal.newTerminal', folder.uri.toString());
    const term = await eventually(
      () => vscode.window.terminals.find(({ name }) => name === expectedName) ? true : false,
      'Opened Orcal terminal for agent restart test'
    ).then(() => vscode.window.terminals.find(({ name }) => name === expectedName));
    term.show();
    await eventually(() => vscode.window.activeTerminal === term, 'Focused agent terminal');
    term.sendText('claude -r sess-orcal-77', true);
    await eventually(async () => {
      try {
        const log = await fs.readFile(logFile, 'utf8');
        return log.includes('-r sess-orcal-77');
      } catch {
        return false;
      }
    }, 'Mock claude CLI started inside terminal');
    // Allow child-process / shell-integration tracker to persist agent metadata before quit
    await delay(1600);
    await vscode.commands.executeCommand('workbench.view.explorer', { preserveFocus: true });
    await assertSidebar('Explorer');
    return;
  }

  // restore-agent phase: verify tab title restored AND claude --resume sess-orcal-77 auto-ran in project folder
  await eventually(
    () => Boolean(vscode.window.terminals.find(({ name }) => name === expectedName)),
    'Agent terminal tab was revived with its Orcal project title'
  );
  const expectedCwd = await fs.realpath(folder.uri.fsPath);
  await eventually(async () => {
    try {
      const lines = (await fs.readFile(logFile, 'utf8')).trim().split('\n');
      return lines.some((line) => {
        const [cwd, args] = line.split('\t');
        return cwd === expectedCwd && args === '--resume sess-orcal-77';
      });
    } catch {
      return false;
    }
  }, 'Orcal automatically resumed claude --resume sess-orcal-77 in the restored project folder');
}

async function assertMaximized() {
  await eventually(() => workbench(`[...document.querySelectorAll('.editor-group-container')]
    .filter(group => group.getBoundingClientRect().width && group.getBoundingClientRect().height).length === 1`),
  'Only the selected project group is visible');
}

exports.activate = async () => {
  let error;
  try {
    await testRestart();
  } catch (failure) {
    error = failure.stack ?? String(failure);
  }
  await fs.writeFile(process.env.ORCAL_RESTART_RESULT, JSON.stringify({ error }));
  await vscode.commands.executeCommand('workbench.action.quit');
};
