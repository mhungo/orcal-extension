import * as vscode from 'vscode';

// Hiding, moving or maximizing an editor group can leave a terminal scrolled to
// the top of its history when it is shown again.
export function followTerminalBottom(): vscode.Disposable {
  let shown: vscode.Tab | undefined;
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
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    // Title updates also raise tab events; only a newly shown tab may scroll.
    if (active === shown) return;
    shown = active;
    cancel();
    // A full-screen agent redraws after the resize, so scroll once more.
    timers = [150, 600].map((delay) => setTimeout(scroll, delay));
  };
  return vscode.Disposable.from(
    vscode.window.tabGroups.onDidChangeTabs(check),
    vscode.window.tabGroups.onDidChangeTabGroups(check),
    { dispose: cancel }
  );
}
