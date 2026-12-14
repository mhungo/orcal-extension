const vscode = acquireVsCodeApi();
const search = document.getElementById('search');
const list = document.getElementById('projects');
const empty = document.getElementById('empty');
const noResults = document.getElementById('no-results');
const detail = document.getElementById('project-detail');
const terminals = document.getElementById('terminals');
const noTerminals = document.getElementById('no-terminals');
const dropZone = document.getElementById('terminal-drop-zone');
const showHidden = document.getElementById('show-hidden');
const hiddenActive = document.getElementById('hidden-active');
const connectRemote = document.getElementById('connect-remote');
const connectLabel = connectRemote.querySelector('.connect-label');
const isolationModeBtn = document.getElementById('isolation-mode');
const dropModeBtn = document.getElementById('drop-mode');
const newTerminalBtn = document.getElementById('new-terminal');
const newMenu = document.getElementById('new-menu');
const newMenuFilter = document.getElementById('new-menu-filter');
const newMenuList = document.getElementById('new-menu-list');
let state = { projects: [], active: undefined, sessions: [], history: [], remoteConnected: false, dropBehavior: 'imagesAndExternal' };
let receivedState = false;

search.value = vscode.getState()?.query ?? '';
search.addEventListener('input', () => {
  vscode.setState({ query: search.value });
  renderProjects();
});
search.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown' && list.firstElementChild) {
    event.preventDefault();
    list.firstElementChild.querySelector('.select').focus();
  }
});
list.addEventListener('keydown', (event) => {
  const buttons = [...list.querySelectorAll('.select')];
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: buttons.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  (buttons[next] ?? (next < 0 ? search : buttons.at(-1)))?.focus();
});
document.getElementById('add').addEventListener('click', () => vscode.postMessage({ type: 'add' }));
document.getElementById('scan').addEventListener('click', () => vscode.postMessage({ type: 'scan' }));
document.getElementById('open-workspace').addEventListener('click', () => vscode.postMessage({ type: 'openWorkspace' }));
showHidden.addEventListener('click', () => vscode.postMessage({ type: 'showHidden' }));
connectRemote.addEventListener('click', () => vscode.postMessage({ type: 'connect' }));
isolationModeBtn?.addEventListener('click', () => vscode.postMessage({ type: 'toggleIsolationMode' }));
dropModeBtn.addEventListener('click', () => vscode.postMessage({ type: 'configureDrop' }));
document.getElementById('new-agent-terminal')?.addEventListener('click', () => {
  if (state.active) vscode.postMessage({ type: 'newAgentTerminal', id: state.active });
});
document.getElementById('btn-review-diff')?.addEventListener('click', () => {
  if (state.active) vscode.postMessage({ type: 'reviewDiff', id: state.active });
});
document.getElementById('btn-git-pr')?.addEventListener('click', () => {
  if (state.active) vscode.postMessage({ type: 'gitPr', id: state.active });
});
document.getElementById('btn-new-worktree')?.addEventListener('click', () => {
  if (state.active) vscode.postMessage({ type: 'newWorktree', id: state.active });
});
newTerminalBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  if (!state.active) return;
  if (newMenu.hidden) openNewMenu();
  else closeNewMenu();
});
newMenu.addEventListener('click', (event) => event.stopPropagation());
newMenuFilter.addEventListener('input', () => renderNewMenu());
newMenuFilter.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeNewMenu();
    newTerminalBtn.focus();
  }
});
document.addEventListener('click', () => closeNewMenu());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !newMenu.hidden) closeNewMenu();
});

window.addEventListener('message', ({ data }) => {
  if (data?.type === 'state') {
    const switched = state.active !== data.active;
    const projectsChanged = !receivedState || state.hiddenCount !== data.hiddenCount ||
      JSON.stringify(state.projects) !== JSON.stringify(data.projects);
    const terminalsChanged = switched || JSON.stringify(state.sessions) !== JSON.stringify(data.sessions);
    state = data;
    document.body.classList.toggle('compact', state.compact);
    receivedState = true;
    if (projectsChanged) {
      renderProjects();
    } else if (switched) {
      for (const row of list.children) markSelected(row);
    }
    if (terminalsChanged) renderTerminals();
    if (switched) closeNewMenu();
    else if (!newMenu.hidden) renderNewMenu();
    detail.hidden = !state.active;
    detail.dataset.projectColor = state.activeColor ?? '';
    const activeProj = state.projects.find((p) => p.id === state.active);
    const diffBtn = document.getElementById('btn-review-diff');
    if (diffBtn) {
      const n = activeProj?.changedFilesCount ?? 0;
      diffBtn.textContent = n > 0 ? `Diff (${n})` : 'Diff';
      diffBtn.classList.toggle('active', n > 0);
    }
    document.getElementById('terminals-heading').textContent = state.activeName ? `Terminals · ${state.activeName}` : 'Terminals';
    showHidden.hidden = !state.hiddenCount;
    showHidden.textContent = state.hiddenCount ? `Show hidden projects (${state.hiddenCount})` : 'Show hidden projects';
    hiddenActive.hidden = !state.hiddenActive;
    hiddenActive.textContent = state.hiddenActive ? `${state.hiddenActive} is hidden from the list.` : '';
    const connected = Boolean(state.remoteConnected);
    connectRemote.classList.toggle('active', connected);
    connectRemote.setAttribute('aria-pressed', String(connected));
    connectLabel.textContent = connected ? 'Remote Live' : 'Connect';
    if (isolationModeBtn) {
      const mode = state.isolationMode ?? 'isolatedWindow';
      const labels = {
        isolatedWindow: 'Isolated',
        singleFolder: 'Single Folder',
        detached: 'No Workspace',
        workspace: 'Workspace'
      };
      const titles = {
        isolatedWindow: 'Isolated Window mode: each project runs in its own single-folder VS Code window so AI extensions and terminals never stop when switching (click to switch)',
        singleFolder: 'Single Folder mode: clicking a project switches this VS Code window to that single repo so Explorer & AI extensions only see 1 project (click to switch)',
        detached: 'No-Workspace mode: all projects load in Orcal without creating Untitled (Workspace); agents run per repo folder (click to switch)',
        workspace: 'Workspace mode: multiple projects share this workspace (click to switch)'
      };
      isolationModeBtn.textContent = labels[mode] ?? 'Isolated';
      isolationModeBtn.classList.toggle('active', mode !== 'workspace');
      isolationModeBtn.setAttribute('aria-pressed', String(mode !== 'workspace'));
      isolationModeBtn.title = titles[mode] ?? titles.isolatedWindow;
    }
    const dropLabels = {
      allFiles: { text: 'Drop: All→Link', title: 'All files dropped onto a focused Orcal terminal insert their link/path (click to change)' },
      imagesAndExternal: { text: 'Drop: Img→Link', title: 'Images & external files dropped onto a focused Orcal terminal insert their link/path (click to change)' },
      openInOrcalTab: { text: 'Drop: Orcal Tab', title: 'Dropped/opened files stay inside Orcal project tabs without splitting (click to change)' },
      off: { text: 'Drop: VS Code', title: 'Default VS Code drop behavior — hold Shift to paste path (click to change)' }
    };
    const modeInfo = dropLabels[state.dropBehavior] ?? dropLabels.imagesAndExternal;
    dropModeBtn.textContent = modeInfo.text;
    dropModeBtn.title = modeInfo.title;
    dropModeBtn.classList.toggle('active', state.dropBehavior === 'allFiles');
  }
});
vscode.postMessage({ type: 'ready' });

const agentsOnly = document.getElementById('agents-only');
agentsOnly.addEventListener('click', () => {
  vscode.setState({ ...vscode.getState(), agentsOnly: !vscode.getState()?.agentsOnly });
  renderProjects();
});

function renderProjects() {
  const query = search.value.trim().toLocaleLowerCase();
  const withAgents = state.projects.filter(({ agents }) => agents?.length).length;
  const filtering = Boolean(vscode.getState()?.agentsOnly) && withAgents > 0;
  agentsOnly.hidden = withAgents === 0;
  agentsOnly.textContent = `Only projects with agents (${withAgents})`;
  agentsOnly.classList.toggle('active', filtering);
  agentsOnly.setAttribute('aria-pressed', String(filtering));
  const visible = state.projects.filter(({ name, path, branch, agents }) =>
    (!filtering || agents?.length) && (
      name.toLocaleLowerCase().includes(query) ||
      path.toLocaleLowerCase().includes(query) ||
      (branch ?? '').toLocaleLowerCase().includes(query))
  );
  replaceContent(list, visible.map(renderProject));
  search.hidden = state.projects.length === 0;
  empty.hidden = !search.hidden || !!state.hiddenCount;
  noResults.hidden = search.hidden || visible.length > 0;
}

function renderProject(project) {
  const row = element('li', 'project');
  row.dataset.projectId = project.id;
  row.dataset.projectColor = project.color;
  const description = project.disambiguation ? `, ${project.disambiguation}` : '';
  const branchNote = project.branch ? `, branch ${project.branch}` : '';
  const select = action('select', `Switch to ${project.name}${description}${branchNote}${project.pinned ? ', pinned' : ''}`, { type: 'switch', id: project.id });
  const isolatedExternal = state.isolationMode === 'isolatedWindow' && project.inCurrentWindow === false;
  const singleFolderExternal = state.isolationMode === 'singleFolder' && project.inCurrentWindow === false;
  select.title = (project.branch ? `${project.path}\nBranch: ${project.branch}` : project.path) +
    (isolatedExternal ? '\n(Opens in isolated VS Code window)' : singleFolderExternal ? '\n(Switches this window to this repo)' : '');
  const details = element('span', 'details');
  const title = element('span', 'project-title');
  const swatch = element('span', 'project-swatch');
  swatch.setAttribute('aria-hidden', 'true');
  title.append(swatch);
  if (project.pinned) {
    const pin = element('span', 'pin', '★');
    pin.setAttribute('aria-hidden', 'true');
    title.append(pin);
  }
  title.append(element('span', 'name', project.name));
  if (isolatedExternal) {
    const ext = element('span', 'isolated-badge', '↗');
    ext.title = 'Opens in isolated VS Code window';
    ext.setAttribute('aria-hidden', 'true');
    title.append(ext);
  }
  details.append(title);
  if (project.branch) {
    const branch = element('span', 'branch');
    branch.append(branchIcon(), element('span', 'branch-name', project.branch));
    if (project.isWorktree) {
      branch.append(element('span', 'wt-tag', 'WT'));
    }
    if (project.changedFilesCount > 0) {
      branch.append(element('span', 'diff-tag', `±${project.changedFilesCount}`));
    }
    details.append(branch);
  }
  details.append(element('span', project.disambiguation ? 'path disambiguation' : 'path', project.disambiguation ?? project.path));
  select.append(details);

  const terminalLabel = project.sessionCount ? `Focus terminal for ${project.name} (${project.sessionCount} open)` : `Open terminal for ${project.name}`;
  const terminal = action('icon terminal', terminalLabel, { type: 'terminal', id: project.id }, '›_');
  terminal.classList.toggle('open', project.sessionCount > 0);
  const more = action('icon more', `Actions for ${project.name}`, { type: 'actions', id: project.id }, '…');
  more.setAttribute('aria-haspopup', 'dialog');
  row.append(select, terminal, more);
  if (project.agents?.length) row.append(renderAgents(project));
  markSelected(row);
  return row;
}

const agentStatusText = { waiting: 'waiting for you', working: 'working', done: 'finished', saved: 'saved, not running' };
const agentStatusGlyph = { waiting: '?', working: '●', done: '✓', saved: '○' };

function renderAgents(project) {
  const list = element('ul', 'agents');
  list.setAttribute('aria-label', `Agents in ${project.name}`);
  for (const agent of project.agents) {
    const button = action('agent-row', `${agent.agent}, ${agentStatusText[agent.status]}: ${agent.title}`, {
      type: 'terminal', id: project.id, sessionId: agent.terminalId
    });
    const head = element('span', 'agent-head');
    const status = element('span', `agent-status status-${agent.status}`, agentStatusGlyph[agent.status]);
    status.setAttribute('aria-hidden', 'true');
    head.append(status, element('span', `agent-badge agent-${agent.agent}`, agent.agent), element('span', 'agent-title', agent.title));
    if (agent.age) head.append(element('span', 'agent-age', agent.age));
    button.append(head);
    if (agent.preview) button.append(element('span', 'agent-preview', agent.preview));
    const item = element('li');
    item.append(button);
    list.append(item);
  }
  return list;
}

function markSelected(row) {
  const selected = row.dataset.projectId === state.active;
  row.classList.toggle('active', selected);
  const select = row.firstElementChild;
  if (selected) select.setAttribute('aria-current', 'true');
  else select.removeAttribute('aria-current');
}

function renderTerminals() {
  replaceContent(terminals, state.sessions.map((session) => {
    const row = element('li', 'session');
    const unavailable = session.status === 'unavailable';
    if (!unavailable) {
      row.dataset.sessionId = session.id;
      attachTerminalDropHandlers(row, () => ({ id: state.active, sessionId: session.id }));
    }
    const label = unavailable ? `Options for unavailable terminal ${session.name}` : `Focus ${session.name}`;
    const button = action('item terminal-item', label, {
      type: unavailable ? 'terminalActions' : 'terminal', id: state.active, sessionId: session.id
    });
    const icon = element('span', 'terminal', '›_');
    if (session.color) icon.dataset.color = session.color;
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon, element('span', 'item-name', session.name));
    if (session.agent) {
      const badge = element('span', `agent-badge agent-${session.agent}`, session.agent);
      if (session.agentRunning) badge.classList.add('running');
      badge.title = session.agentRunning
        ? `${session.agent} session active`
        : `${session.agent} session saved (auto-resumable)`;
      button.append(badge);
    }
    if (!unavailable && session.agentState === 'needs_input') {
      const alert = element('span', 'agent-state-pill state-input', '? Input');
      alert.title = session.agentStateReason || 'Waiting for user input';
      button.append(alert);
    } else if (!unavailable && session.agent && session.agentState === 'done') {
      const done = element('span', 'agent-state-pill state-done', 'Done');
      done.title = session.agentStateReason || 'Task completed';
      button.append(done);
    }
    if (session.status !== 'open') {
      button.append(element('span', `session-status ${session.status}`, unavailable ? 'Unavailable' : 'Running'));
    }
    if (session.active) button.setAttribute('aria-current', 'true');
    row.append(button);
    if (!unavailable) {
      const more = action('icon more', `Actions for terminal ${session.name}`, {
        type: 'terminalActions', id: state.active, sessionId: session.id
      }, '…');
      more.setAttribute('aria-haspopup', 'dialog');
      row.append(more);
    }
    return row;
  }));
  noTerminals.hidden = state.sessions.length > 0;
}

function action(className, label, message, glyph) {
  const button = element('button', className, glyph);
  button.type = 'button';
  button.dataset.action = message.type;
  button.dataset.focus = JSON.stringify(message);
  button.setAttribute('aria-label', label);
  button.title = label;
  button.addEventListener('click', () => vscode.postMessage(message));
  return button;
}

function replaceContent(container, children) {
  const active = document.activeElement;
  const previous = document.hasFocus() && container.contains(active) && active.dataset.focus;
  container.replaceChildren(...children);
  if (previous) {
    [...container.querySelectorAll('[data-focus]')].find((item) => item.dataset.focus === previous)?.focus({ preventScroll: true });
  }
}

function branchIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z');
  svg.append(path);
  return svg;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const MAX_DROPPED_IMAGE_BYTES = 20 * 1024 * 1024;
let dragDepth = 0;

function hasFilePayload(dt) {
  if (!dt) return false;
  const types = [...(dt.types ?? [])];
  return types.includes('Files') || types.includes('text/uri-list') || types.includes('text/plain');
}

function readFileAsBase64(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}

async function extractDropPayload(dt) {
  const uriList = dt.getData('text/uri-list') || '';
  const plain = dt.getData('text/plain') || '';
  const paths = [];
  const images = [];

  if (dt.files && dt.files.length > 0) {
    for (const file of dt.files) {
      if (typeof file.path === 'string' && file.path.trim()) {
        paths.push(file.path.trim());
      } else if (!uriList && file.type && file.type.startsWith('image/') && file.size > 0 && file.size <= MAX_DROPPED_IMAGE_BYTES) {
        const base64 = await readFileAsBase64(file);
        if (base64) {
          images.push({ name: file.name || 'image.png', mimeType: file.type, base64 });
        }
      }
    }
  }

  return { uriList, plain, paths, images };
}

function clearDropHighlights() {
  dragDepth = 0;
  dropZone.hidden = true;
  dropZone.classList.remove('active');
  for (const el of document.querySelectorAll('.drop-target')) {
    el.classList.remove('drop-target');
  }
}

function attachTerminalDropHandlers(target, getTargetInfo) {
  target.addEventListener('dragover', (event) => {
    if (!state.active || !hasFilePayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    target.classList.add('drop-target');
  });
  target.addEventListener('dragleave', (event) => {
    if (!target.contains(event.relatedTarget)) {
      target.classList.remove('drop-target');
    }
  });
  target.addEventListener('drop', async (event) => {
    const info = getTargetInfo();
    if (!info?.id || !hasFilePayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const payload = await extractDropPayload(event.dataTransfer);
    clearDropHighlights();
    if (!payload.uriList && !payload.plain && !payload.paths.length && !payload.images.length) return;
    vscode.postMessage({
      type: 'dropFiles',
      id: info.id,
      sessionId: info.sessionId,
      ...payload
    });
  });
}

function openNewMenu() {
  newMenuFilter.value = '';
  if (state.active) vscode.postMessage({ type: 'refreshHistory', id: state.active });
  renderNewMenu();
  newMenu.hidden = false;
  newTerminalBtn.setAttribute('aria-expanded', 'true');
  positionNewMenu();
  newMenuFilter.focus();
}

function positionNewMenu() {
  const rect = newTerminalBtn.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - 8;
  const spaceAbove = rect.top - 8;
  const width = Math.min(280, Math.max(200, window.innerWidth - 16));
  newMenu.style.width = `${width}px`;
  newMenu.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
  if (spaceBelow >= 220 || spaceBelow >= spaceAbove) {
    newMenu.style.top = `${rect.bottom + 4}px`;
    newMenu.style.bottom = 'auto';
    newMenu.style.maxHeight = `${Math.max(140, spaceBelow)}px`;
  } else {
    newMenu.style.top = 'auto';
    newMenu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
    newMenu.style.maxHeight = `${Math.max(140, spaceAbove)}px`;
  }
}

function closeNewMenu() {
  if (newMenu.hidden) return;
  newMenu.hidden = true;
  newTerminalBtn.setAttribute('aria-expanded', 'false');
}

const quickLaunchers = [
  { key: 'terminal', badge: '›_', label: 'New Terminal', hint: 'Shell', kind: undefined },
  { key: 'agy', badge: 'agy', label: 'Antigravity', hint: 'agy', kind: 'agy' },
  { key: 'claude', badge: 'claude', label: 'Claude Code', hint: 'claude', kind: 'claude' },
  { key: 'codex', badge: 'codex', label: 'Codex CLI', hint: 'codex', kind: 'codex' },
  { key: 'omp', badge: 'omp', label: 'Oh My Pi', hint: 'omp', kind: 'omp' }
];

function formatHistoryAge(time) {
  if (!time) return '';
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function renderNewMenu() {
  const query = newMenuFilter.value.trim().toLocaleLowerCase();
  const nodes = [];

  const matchedLaunchers = quickLaunchers.filter((item) =>
    !query ||
    item.label.toLocaleLowerCase().includes(query) ||
    item.badge.toLocaleLowerCase().includes(query)
  );
  if (matchedLaunchers.length) {
    nodes.push(element('div', 'plus-menu-group', 'Start'));
    for (const item of matchedLaunchers) {
      const btn = element('button', 'plus-menu-item');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      const badge = element('span', `plus-badge ${item.key}`, item.badge);
      const title = element('span', 'plus-item-title', item.label);
      const hint = element('span', 'plus-item-meta', item.hint);
      btn.append(badge, title, hint);
      btn.addEventListener('click', () => {
        if (!state.active) return;
        if (item.kind) vscode.postMessage({ type: 'newAgentTerminal', id: state.active, kind: item.kind });
        else vscode.postMessage({ type: 'newTerminal', id: state.active });
        closeNewMenu();
      });
      nodes.push(btn);
    }
  }

  const history = Array.isArray(state.history) ? state.history : [];
  const matchedHistory = history.filter((item) => {
    if (!query) return true;
    return (item.title ?? '').toLocaleLowerCase().includes(query) ||
      (item.kind ?? '').toLocaleLowerCase().includes(query);
  });
  if (matchedHistory.length) {
    nodes.push(element('div', 'plus-menu-group', 'Recent Sessions'));
    for (const item of matchedHistory) {
      const btn = element('button', 'plus-menu-item');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      // Đặt badge agent ngay phía trước tiêu đề theo đúng yêu cầu
      const badge = element('span', `plus-badge ${item.kind}`, item.kind);
      const title = element('span', 'plus-item-title', item.title || item.sessionId);
      title.title = `[${item.kind}] ${item.title || item.sessionId}`;
      const meta = element('span', 'plus-item-meta', formatHistoryAge(item.updatedAt));
      btn.append(badge, title, meta);
      btn.addEventListener('click', () => {
        if (!state.active) return;
        vscode.postMessage({
          type: 'resumeAgentHistory',
          id: state.active,
          kind: item.kind,
          sessionId: item.sessionId
        });
        closeNewMenu();
      });
      nodes.push(btn);
    }
  }

  if (!nodes.length) {
    nodes.push(element('div', 'plus-menu-empty', 'No matching agents or sessions'));
  }
  newMenuList.replaceChildren(...nodes);
}

attachTerminalDropHandlers(dropZone, () => ({ id: state.active }));
attachTerminalDropHandlers(detail, () => ({ id: state.active }));

document.addEventListener('dragenter', (event) => {
  if (!state.active || !hasFilePayload(event.dataTransfer)) return;
  dragDepth++;
  dropZone.hidden = false;
});
document.addEventListener('dragleave', () => {
  if (dragDepth > 0) dragDepth--;
  if (dragDepth === 0) clearDropHighlights();
});
document.addEventListener('drop', () => {
  clearDropHighlights();
});
document.addEventListener('dragend', () => {
  clearDropHighlights();
});
