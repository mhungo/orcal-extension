# Orcal Projects

Orcal Projects adds project and terminal controls to VS Code's built-in Explorer.

## Use the extension

1. Open the **Explorer** in the Activity Bar, expand **Orcal Projects**, and choose **Add Project Folders**. Existing folders in the current workspace are listed automatically.
2. Click a project name to show its editor group. Each group keeps its file and terminal tabs and its active tab. Use **Orcal: Switch Project…** to search by name or path.
3. Click **+** beside **Terminals** to open another shell at the selected project's root. Select any session in the list to focus its tab. The terminal button on a project row focuses its most recent shell or opens the first one.
4. Click the folder icon beside a project to expand it in the native Explorer. The tree uses your icon theme, file decorations, and extension actions. In a multi-root workspace, all folders remain available.
5. Choose **Save Project Workspace As…** to save the folder list as a `.code-workspace` file and reopen it later.

Orcal maximizes the selected project's editor group. Other projects' terminals keep running in their editor groups, with their shell history and scrollback. VS Code can still show all editor groups with **View: Toggle Maximize Editor Group**. A terminal created outside Orcal stays in its original group or panel. Terminal restoration across reloads depends on VS Code's persistent session settings.

When upgrading from an older version, the first visit to a project moves its existing Orcal shells from the terminal panel into the project group. The panel may appear briefly during that migration.

Removing a project takes its folder out of the current workspace. Its files and any open terminals remain on the machine.

If a terminal from Orcal 0.1.0 is still in a standalone window, click its project terminal button to move the running session into the main editor.

Requires desktop VS Code 1.104 or later and local project folders. Terminals require a trusted workspace.

## Develop and package

```sh
npm ci
npm run compile
npm test
npm run package
```

Press `F5` to launch the extension in an Extension Development Host. `npm test` launches an isolated VS Code instance. Set `VSCODE_EXECUTABLE_PATH` to use a specific VS Code binary.

Install the generated `.vsix` using **Extensions: Install from VSIX…** in the Command Palette.
