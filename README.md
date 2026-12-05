# Orcal Projects

Orcal Projects keeps project controls, files, and terminal tabs visible in separate areas of VS Code.

## Use the extension

1. Open **Orcal Projects** in the Activity Bar and choose **Add Project Folders**. Existing folders in the current workspace are listed automatically.
2. Click a project name to show its editor group. **Project Files** opens in the Secondary Side Bar on first use and follows the focused project, including when you switch to a managed terminal with VS Code's own controls. Close the sidebar to keep it out of the way. Use the folder button in the **Orcal Projects** header or **Orcal: Show Project Files** to reopen it.
3. Click **+** beside **Terminals** to open another shell at the selected project's root. Orcal groups its terminal tabs before ordinary file tabs and keeps pinned VS Code tabs in the pinned area. New terminals cycle through six icon colors per project. Use **…** beside a terminal to rename it or choose a color for an existing session. A **Running** label means VS Code shell integration reported an executing command. An **Unavailable** session is saved in Orcal but has no attached shell. Its actions let you start a new shell or forget the saved entry.
4. **Project Files** uses VS Code's tree controls, file icons, and decorations. Use its toolbar to find a file or reveal the file open in the editor. The menus provide new file and folder, rename, copy relative path, and search in a folder. **Reveal in VS Code Explorer** opens Explorer-specific extension actions. A folder registered as a separate project is shown in its own tree.
5. Choose **Save Project Workspace As…** to save the folder list as a `.code-workspace` file and reopen it later.

Each project gets a saved color accent in the project list, terminal section, and status bar. Use **… → Change Project Color…** to choose another color. The project palette has twelve colors. Terminal sessions have their own color badges. Newly created terminals also use their assigned color on the native VS Code tab icon. For a shell already running before this feature, use **… → Change Terminal Color…** to update its native tab icon without restarting it.

Orcal maximizes the selected project's editor group. Other projects' terminals keep running in their editor groups, with their shell history and scrollback. VS Code can still show all editor groups with **View: Toggle Maximize Editor Group**. A terminal created outside Orcal stays in its original group or panel. Terminal restoration across reloads depends on VS Code's persistent session settings.

When upgrading from an older version, the first visit to a project moves its existing Orcal shells from the terminal panel into the project group. The panel may appear briefly during that migration.

Use **…** beside a project to pin it, reveal it in the built-in Explorer, hide it from the Orcal list, or remove it from the workspace. Use **Orcal: Toggle Compact Project List** to fit more projects in the sidebar. **Show hidden projects** brings back hidden rows. Removal asks for confirmation and leaves files and open terminals in place. Use **Undo** or **Orcal: Undo Remove Project** to add the folder back.

| Command | macOS | Windows and Linux |
| --- | --- | --- |
| Jump to a recent project, another project, or an open terminal | `⌘⌥J` | `Ctrl+Alt+J` |
| Previous project | `⌘⌥⇧J` | `Ctrl+Alt+Shift+J` |
| Find a file in the active project | `⌘⌥P` | `Ctrl+Alt+P` |

Use **Orcal: Run Task in Active Project…** for the project's configured VS Code tasks. Tasks use VS Code's normal execution and terminal settings.

If a terminal from Orcal 0.1.0 is still in a standalone window, click its project terminal button to move the running session into the main editor.

Requires desktop VS Code 1.106 or later and local project folders. Terminals require a trusted workspace.

## Develop and package

```sh
npm ci
npm run compile
npm test
npm run package
```

Press `F5` to launch the extension in an Extension Development Host. `npm test` launches an isolated VS Code instance. Set `VSCODE_EXECUTABLE_PATH` to use a specific VS Code binary.

Install the generated `.vsix` using **Extensions: Install from VSIX…** in the Command Palette.
