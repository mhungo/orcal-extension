import * as vscode from 'vscode';
import { QUOTA_PROVIDERS, formatQuota, isExpired, type QuotaGroup, type QuotaWindow } from './quota';

const TICK = 60 * 1000;

/** Status bar items showing how much of each agent plan is used and when it resets. */
export function createQuotaStatus(): vscode.Disposable {
  const entries = QUOTA_PROVIDERS.map((provider, index) => ({
    provider,
    item: vscode.window.createStatusBarItem(`orcal.quota.${provider.id}`, vscode.StatusBarAlignment.Left, 3 - index),
    groups: [] as QuotaGroup[],
    updatedAt: 0,
    failed: false
  }));
  const refreshItem = vscode.window.createStatusBarItem('orcal.quota.refresh', vscode.StatusBarAlignment.Left, 1);
  refreshItem.name = 'Orcal: Refresh Agent Usage';
  refreshItem.command = 'orcal.refreshQuota';
  refreshItem.tooltip = 'Refresh agent usage';

  const config = () => vscode.workspace.getConfiguration('orcal.quota');
  const enabled = () => config().get<boolean>('enabled', true) !== false;
  let fetchedAt = 0;
  let fetching = false;

  const describe = (name: string, window: QuotaWindow | undefined) => {
    if (!window) return '';
    const reset = window.resetAt === undefined ? '' : `, resets ${new Date(window.resetAt).toLocaleString()}`;
    return `\n\n${name}: ${window.usedPercent}% used, ${100 - window.usedPercent}% left${reset}`;
  };

  const render = () => {
    const now = Date.now();
    for (const entry of entries) {
      if (!enabled() || entry.groups.length === 0) {
        entry.item.hide();
        continue;
      }
      entry.item.name = `Orcal Usage: ${entry.groups[0].label}`;
      entry.item.command = 'orcal.refreshQuota';
      entry.item.text = entry.groups.map((group) => formatQuota(group, now)).join('  ');
      const tooltip = entry.groups
        .map((group) => `**${group.label}**${describe('5 hour', group.fiveHour)}${describe('Weekly', group.weekly)}`)
        .join('\n\n');
      const age = `\n\nUpdated ${new Date(entry.updatedAt).toLocaleTimeString()}${entry.failed ? ' (latest refresh failed)' : ''}`;
      entry.item.tooltip = new vscode.MarkdownString(tooltip + age);
      const nearlyFull = entry.groups.some((group) => [group.fiveHour, group.weekly]
        .some((window) => window && !isExpired(window, now) && window.usedPercent >= 90));
      entry.item.backgroundColor = nearlyFull ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      entry.item.show();
    }
    if (enabled() && entries.some((entry) => entry.groups.length > 0)) refreshItem.show();
    else refreshItem.hide();
  };

  const refresh = async () => {
    if (fetching || !enabled()) return;
    fetching = true;
    fetchedAt = Date.now();
    refreshItem.text = '$(sync~spin)';
    try {
      await Promise.all(entries.map(async (entry) => {
        try {
          const groups = await entry.provider.read();
          entry.failed = groups.length === 0;
          if (groups.length > 0) {
            entry.groups = groups;
            entry.updatedAt = Date.now();
          }
        } catch {
          entry.failed = true;
        }
        render();
      }));
    } finally {
      fetching = false;
      refreshItem.text = '$(refresh)';
    }
  };

  const tick = () => {
    render();
    const minutes = Math.max(1, config().get<number>('refreshMinutes', 5));
    const reset = entries.some((entry) => entry.groups.some((group) =>
      isExpired(group.fiveHour, Date.now()) || isExpired(group.weekly, Date.now())));
    if (vscode.window.state.focused && (reset || Date.now() - fetchedAt >= minutes * 60 * 1000)) void refresh();
  };

  refreshItem.text = '$(refresh)';
  const timer = setInterval(tick, TICK);
  const disposables = [
    ...entries.map((entry) => entry.item),
    refreshItem,
    vscode.commands.registerCommand('orcal.refreshQuota', refresh),
    vscode.window.onDidChangeWindowState((state) => { if (state.focused) tick(); }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('orcal.quota')) tick();
    }),
    { dispose: () => clearInterval(timer) }
  ];
  void refresh();
  return vscode.Disposable.from(...disposables);
}
