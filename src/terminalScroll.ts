import * as vscode from 'vscode';

// Hiding, moving or maximizing an editor group can leave a terminal scrolled to
// the top of its history when it is shown again.
export function followTerminalBottom(): vscode.Disposable {
  let shownTab: vscode.Tab | undefined;
  let shownTerminal: vscode.Terminal | undefined;
  let timers: NodeJS.Timeout[] = [];
  const cancel = () => {
    timers.forEach(clearTimeout);
    timers = [];
  };
  const scroll = () => {
    if (vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTerminal) {
      void vscode.commands.executeCommand('workbench.action.terminal.scrollToBottom');
    }
  };
  const check = () => {
    const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const activeTerminal = vscode.window.activeTerminal;
    // Title updates raise tab events on the same terminal; only re-scroll when tab or active terminal changes.
    if (activeTab === shownTab && activeTerminal === shownTerminal) return;
    shownTab = activeTab;
    shownTerminal = activeTerminal;
    cancel();
    if (!(activeTab?.input instanceof vscode.TabInputTerminal)) return;
    // Full-screen TUIs like agy redraw after group resize/show, so cover up to ~1.4s.
    timers = [100, 350, 800, 1400].map((delay) => setTimeout(scroll, delay));
  };
  return vscode.Disposable.from(
    vscode.window.tabGroups.onDidChangeTabs(check),
    vscode.window.tabGroups.onDidChangeTabGroups(check),
    vscode.window.onDidChangeActiveTerminal(check),
    { dispose: cancel }
  );
}
