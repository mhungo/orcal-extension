const vscode = acquireVsCodeApi();
const search = document.getElementById('search');
const list = document.getElementById('projects');
const empty = document.getElementById('empty');
const noResults = document.getElementById('no-results');
const detail = document.getElementById('project-detail');
const terminals = document.getElementById('terminals');
const noTerminals = document.getElementById('no-terminals');
let state = { projects: [], active: undefined, sessions: [] };
let receivedState = false;

search.value = vscode.getState()?.query ?? '';
search.addEventListener('input', () => {
  vscode.setState({ query: search.value });
  renderProjects();
});
document.getElementById('add').addEventListener('click', () => vscode.postMessage({ type: 'add' }));
document.getElementById('new-terminal').addEventListener('click', () => {
  if (state.active) vscode.postMessage({ type: 'newTerminal', id: state.active });
});

window.addEventListener('message', ({ data }) => {
  if (data?.type === 'state') {
    const switched = state.active !== data.active;
    const projectsChanged = !receivedState || JSON.stringify(state.projects) !== JSON.stringify(data.projects);
    const terminalsChanged = switched || JSON.stringify(state.sessions) !== JSON.stringify(data.sessions);
    state = data;
    receivedState = true;
    if (projectsChanged) {
      renderProjects();
    } else if (switched) {
      for (const row of list.children) markSelected(row);
    }
    if (terminalsChanged) renderTerminals();
    detail.hidden = !state.active;
  }
});
vscode.postMessage({ type: 'ready' });

function renderProjects() {
  const query = search.value.trim().toLocaleLowerCase();
  const visible = state.projects.filter(({ name, path }) =>
    name.toLocaleLowerCase().includes(query) || path.toLocaleLowerCase().includes(query)
  );
  replaceContent(list, visible.map(renderProject));
  search.hidden = state.projects.length === 0;
  empty.hidden = !search.hidden;
  noResults.hidden = search.hidden || visible.length > 0;
}

function renderProject(project) {
  const row = element('li', 'project');
  row.dataset.projectId = project.id;
  const reveal = action('icon reveal', `Reveal ${project.name} in Explorer`, { type: 'reveal', id: project.id });
  const folder = element('span', 'folder');
  folder.setAttribute('aria-hidden', 'true');
  reveal.append(folder);

  const select = action('select', `Switch to ${project.name}`, { type: 'switch', id: project.id });
  select.title = project.path;
  const details = element('span', 'details');
  details.append(element('span', 'name', project.name), element('span', 'path', project.path));
  select.append(details);

  const terminalLabel = project.hasTerminal ? 'Focus terminal tab' : 'Open terminal tab';
  const terminal = action('icon terminal', `${terminalLabel} for ${project.name}`, { type: 'terminal', id: project.id }, '›_');
  terminal.classList.toggle('open', project.hasTerminal);
  const remove = action('icon remove', `Remove ${project.name} from workspace`, { type: 'remove', id: project.id }, '×');
  row.append(select, reveal, terminal, remove);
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
    const row = document.createElement('li');
    const button = action('item terminal-item', `Focus ${session.name}`, {
      type: 'terminal', id: state.active, sessionId: session.id
    });
    const icon = element('span', 'terminal', '›_');
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon, element('span', 'item-name', session.name));
    if (session.active) button.setAttribute('aria-current', 'true');
    row.append(button);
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

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
