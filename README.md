# Orcal Projects

Switch between local projects in one VS Code window. The project picker stays in the Activity Bar, **Project Files** shows the active project's folder tree in the Secondary Side Bar, and terminals open as editor tabs.

## Install

Orcal requires desktop VS Code 1.106 or later and local project folders. Opening terminals requires a trusted workspace.

- **Marketplace.** Open **Extensions**, search for `@id:mhungo.orcal-projects`, and select **Install**. [Orcal Projects on Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=mhungo.orcal-projects)
- **VSIX.** Open the Command Palette with `F1`, run **Extensions: Install from VSIX…**, and select the `.vsix` file. [VS Code installation guide](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_install-from-a-vsix)

If you used a VSIX with the old ID `orcal-local.orcal-projects`, disable that copy to avoid duplicate commands and views. Set your project colors again under the new ID.

## Exact agent resume

Run **Orcal: Enable Exact Agent Resume** once to have `claude` and `agy` report their conversation id through their own hooks. Without it, an agent started without an id can only be resumed as the most recent conversation in the folder, so two agents in one project can reopen the same one. The hooks are added to `~/.claude/settings.json` and `~/.gemini/config/hooks.json` (a `.orcal-backup` copy is kept), act only inside Orcal terminals, and are removed by **Disable Exact Agent Resume**.

## Agent usage in the status bar

The status bar shows how much of the five hour and weekly limits of Antigravity (`agy`) and Claude Code (`claude`) is used, and the time left until each resets. The numbers come from `agy usage` and `claude -p /usage`; Orcal does not read sign-in tokens or call vendor APIs itself. Click an item to refresh, or turn it off with `orcal.quota.enabled`.

## Agents at a glance

Each project lists the agents in its terminals with their status (waiting for you, working, finished, saved), conversation title, last reply and age; click one to jump to it. **Only projects with agents** hides the rest. `omp` is listed too: its conversation id comes from the session file the process holds open, so it needs no hook. Titles are read from the history that `claude`, `agy` and `omp` keep on this machine. An agent tab is renamed to `agy · <title>` the next time you switch to it; turn this off with `orcal.terminal.agentTabTitles`.

## Open and switch projects

1. Opening a saved `.code-workspace` file shows **Orcal Projects** in the sidebar automatically. When opening a folder directly, select **Orcal Projects** in the Activity Bar. Folders already in your workspace appear automatically. Use **Add Project Folders…** to add more.
2. Click a project name to bring its editor group forward. **Project Files** follows the selection, and the status bar shows the active project's name and color.
3. Click the status bar entry or run **Orcal: Switch Project…** to jump to a recent project, another project, or an open terminal. Use **Orcal: Previous Project** to return to the previous project.
4. Use **Save Project Workspace As…** from the Orcal Projects toolbar to save the folder list as a `.code-workspace` file. Open that file in VS Code to return to the same set of projects.

Use **Filter projects** to narrow the list by name or path. The **⋯** menu beside a project lets you pin it, change its color, reveal it in Explorer, hide it from Orcal, or remove it from the workspace. Project colors are saved per workspace. Use **Orcal: Toggle Compact Project List** to fit more projects in the sidebar.

**Show hidden projects** brings back hidden entries. **Remove from Workspace…** leaves the files and open terminals in place. Use **Undo** or **Orcal: Undo Remove Project** to add the folder back.

## Work with terminal tabs

1. Select a project and click **+** next to **Terminals** to start a new shell in the project's root folder. The `›_` button next to a project focuses an existing terminal or opens one if needed.
2. Click a session in the **Terminals** list or its editor tab to return to it. Use the session's **⋯** menu to rename it or change its icon color. New sessions receive a color automatically. Use **Change Terminal Color…** to update an existing tab icon without restarting its shell.
3. Switch to another project and back. Other projects' shells keep running, and their editor tabs, history, and scrollback are available when you return. Orcal groups its terminal tabs before ordinary file tabs and leaves pinned VS Code tabs in the pinned area.

A **Running** label means VS Code shell integration detected an executing command. **Unavailable** means Orcal has a saved entry without an attached shell. Click the entry and choose **Reopen Terminal** to start a fresh shell with the same title and color, or forget the saved entry.

Terminals created outside Orcal stay in their original group or panel. Use **View: Toggle Maximize Editor Group** to see the other editor groups. Run **Orcal: Run Task in Active Project…** to choose a task configured for the current project.

When you reopen the same workspace, Orcal reconnects its entries to the tabs and scrollback restored by VS Code. Orcal defaults `terminal.integrated.persistentSessionReviveProcess` to `onExitAndWindowClose` so recovery also works after closing the workspace window. VS Code honors your configured persistence settings and starts a fresh shell process after a full quit. [VS Code terminal persistence](https://code.visualstudio.com/docs/terminal/advanced#_persistent-sessions)

## Browse project files

**Project Files** opens in the Secondary Side Bar the first time you select a project through Orcal. Close it whenever you need more editor space. Use the folder button in the Orcal Projects toolbar or **Orcal: Show Project Files** to reopen it.

- Click a file to open a preview tab in the selected project's editor group. To keep the tab open, use VS Code's **Keep Open** action.
- Use **Orcal: Find File in Active Project…** to search by filename or part of a path. Use **Orcal: Reveal Active File in Project Files** to locate the file open in the editor.
- The tree's context menus let you create files and folders, rename entries, and copy relative paths. Use **Find in Project or Folder…** to search file contents in the active project or a folder.
- The tree uses VS Code's file icons and decorations and respects `files.exclude`. Use **Reveal in VS Code Explorer** to access extension actions contributed to the built-in Explorer. If a nested folder is registered as a separate project, select that project to see its files.

## Keyboard shortcuts

| Action | macOS | Windows and Linux |
| --- | --- | --- |
| Jump to a project or terminal | `⌘⌥J` | `Ctrl+Alt+J` |
| Return to the previous project | `⌘⌥⇧J` | `Ctrl+Alt+Shift+J` |
| Find a file in the active project | `⌘⌥P` | `Ctrl+Alt+P` |

## Troubleshooting

- **A new file does not appear.** Check that its project is selected, then run **Orcal: Refresh Project Files**. Check `files.exclude` if the file is still missing.
- **A terminal from an old version is in the panel or a standalone window.** Click its project's terminal button. Orcal moves supported legacy sessions into editor tabs on the first visit, so the panel may appear briefly during that move.
- **VS Code feels slow or CPU usage stays high.** Open **Help → Open Process Explorer** while reproducing the slowdown. If the Extension Host stays busy, run **Developer: Show Running Extensions** and record a short profile while repeating the steps. For a quick comparison, close **Project Files** or use **Disable (Workspace)** on Orcal in Extensions and repeat the same steps. Include the Orcal and VS Code versions and the steps to reproduce when reporting the issue. [VS Code performance guide](https://github.com/microsoft/vscode-wiki/blob/main/Performance-Issues.md)

## Develop and package

```sh
npm ci
npm run compile
npm test
npm run package
```

Press `F5` to launch the extension in an Extension Development Host. `npm test` launches an isolated VS Code instance. Set `VSCODE_EXECUTABLE_PATH` to use a specific VS Code binary.

### Quy trình build & deploy (nhánh `feature/phongnv`)

1. Phát triển, merge, commit và push Git trực tiếp tại thư mục `/Users/ttcn/Documents/PHONGNV.VN/orcal-extension` trên nhánh `feature/phongnv` (không tách nhánh con nếu chưa có yêu cầu).
2. Đóng gói và deploy vào `~/.vscode/extensions/` để sử dụng ngay trong VS Code:

```sh
npm run compile
npm run package
"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" --install-extension orcal-projects-0.8.20.vsix --force
```

3. Chạy **Developer: Reload Window** trong VS Code để nạp bản mới nhất.
