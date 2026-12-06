const vscode = acquireVsCodeApi();
const search = document.getElementById('search');
const list = document.getElementById('projects');
const empty = document.getElementById('empty');
const noResults = document.getElementById('no-results');
const detail = document.getElementById('project-detail');
const terminals = document.getElementById('terminals');
const noTerminals = document.getElementById('no-terminals');
const showHidden = document.getElementById('show-hidden');
const hiddenActive = document.getElementById('hidden-active');
let state = { projects: [], active: undefined, sessions: [] };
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
document.getElementById('new-terminal').addEventListener('click', () => {
  if (state.active) vscode.postMessage({ type: 'newTerminal', id: state.active });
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
    detail.hidden = !state.active;
    detail.dataset.projectColor = state.activeColor ?? '';
    document.getElementById('terminals-heading').textContent = state.activeName ? `Terminals · ${state.activeName}` : 'Terminals';
    showHidden.hidden = !state.hiddenCount;
    showHidden.textContent = state.hiddenCount ? `Show hidden projects (${state.hiddenCount})` : 'Show hidden projects';
    hiddenActive.hidden = !state.hiddenActive;
    hiddenActive.textContent = state.hiddenActive ? `${state.hiddenActive} is hidden from the list.` : '';
  }
});
vscode.postMessage({ type: 'ready' });

function renderProjects() {
  const query = search.value.trim().toLocaleLowerCase();
  const visible = state.projects.filter(({ name, path, branch }) =>
    name.toLocaleLowerCase().includes(query) ||
    path.toLocaleLowerCase().includes(query) ||
    (branch ?? '').toLocaleLowerCase().includes(query)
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
  select.title = project.branch ? `${project.path}\nBranch: ${project.branch}` : project.path;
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
  details.append(title);
  if (project.branch) {
    const branch = element('span', 'branch');
    branch.append(branchIcon(), element('span', 'branch-name', project.branch));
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
  markSelected(row);
  return row;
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
    const label = unavailable ? `Options for unavailable terminal ${session.name}` : `Focus ${session.name}`;
    const button = action('item terminal-item', label, {
      type: unavailable ? 'terminalActions' : 'terminal', id: state.active, sessionId: session.id
    });
    const icon = element('span', 'terminal', '›_');
    if (session.color) icon.dataset.color = session.color;
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon, element('span', 'item-name', session.name));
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
