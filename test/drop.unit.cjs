'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const suites = [];
function test(name, fn) {
  suites.push({ name, fn });
}

test('terminalPath: shell quoting across POSIX, PowerShell, cmd, spaces, single quotes & Unicode', () => {
  const { quotePathForShell, formatPathsForShell } = require('../out/terminalPath.js');

  // POSIX (macOS/Linux zsh/bash)
  assert.equal(quotePathForShell('/Users/dev/app/index.ts', 'zsh', 'darwin'), '/Users/dev/app/index.ts');
  assert.equal(
    quotePathForShell('/Users/dev/Screenshot 2026-12-12 at 12.29.43.png', 'zsh', 'darwin'),
    "'/Users/dev/Screenshot 2026-12-12 at 12.29.43.png'"
  );
  assert.equal(
    quotePathForShell("/tmp/it's a file.png", 'bash', 'linux'),
    "'/tmp/it'\\''s a file.png'"
  );
  assert.equal(
    quotePathForShell('/repo/dịch vụ/logo.png', 'zsh', 'darwin'),
    "'/repo/dịch vụ/logo.png'"
  );

  // PowerShell
  assert.equal(quotePathForShell('C:\\repo\\app.ts', 'pwsh', 'win32'), 'C:\\repo\\app.ts');
  assert.equal(
    quotePathForShell("C:\\Users\\My User\\O'Brien.png", 'powershell', 'win32'),
    "'C:\\Users\\My User\\O''Brien.png'"
  );

  // cmd.exe
  assert.equal(
    quotePathForShell('C:\\Users\\My User\\img.png', 'cmd', 'win32'),
    '"C:\\Users\\My User\\img.png"'
  );

  // Multi-path formatting skips blanks
  assert.equal(
    formatPathsForShell(['/tmp/a.png', '  ', '/tmp/my shot.png'], 'zsh', 'darwin'),
    "/tmp/a.png '/tmp/my shot.png'"
  );
});

test('terminalPath: parseUriList decodes file:// URIs, ignores comments & deduplicates', () => {
  const { parseUriList } = require('../out/terminalPath.js');
  const tmpFile1 = path.join(os.tmpdir(), 'orcal space test.png');
  const tmpFile2 = path.join(os.tmpdir(), 'dịch vụ.txt');
  const raw = [
    '# comment line',
    pathToFileURL(tmpFile1).toString(),
    '',
    pathToFileURL(tmpFile2).toString(),
    pathToFileURL(tmpFile1).toString(),
    'https://example.com/ignored.png'
  ].join('\r\n');

  assert.deepEqual(parseUriList(raw), [tmpFile1, tmpFile2]);
});

test('terminalPath: image detection, workspace root boundary & shouldRedirectDroppedTab modes', () => {
  const { isImagePath, isPathInsideRoots, shouldRedirectDroppedTab } = require('../out/terminalPath.js');

  assert.equal(isImagePath('/tmp/shot.PNG'), true);
  assert.equal(isImagePath('/tmp/photo.webp'), true);
  assert.equal(isImagePath('/tmp/code.ts'), false);

  const root = path.resolve('/repo/front');
  assert.equal(isPathInsideRoots(path.join(root, 'src', 'index.ts'), [root], false), true);
  assert.equal(isPathInsideRoots(root, [root], false), true);
  // Strict boundary: /repo/front-2 must NOT match /repo/front
  assert.equal(isPathInsideRoots(path.resolve('/repo/front-2/file.ts'), [root], false), false);

  // imagesAndExternal (default)
  assert.equal(
    shouldRedirectDroppedTab({
      behavior: 'imagesAndExternal',
      filePath: path.join(root, 'logo.png'),
      isImagePreviewTab: true,
      workspaceRoots: [root],
      caseInsensitive: false
    }),
    true,
    'Workspace image should redirect'
  );
  assert.equal(
    shouldRedirectDroppedTab({
      behavior: 'imagesAndExternal',
      filePath: path.resolve('/Users/dev/Desktop/note.txt'),
      isImagePreviewTab: false,
      workspaceRoots: [root],
      caseInsensitive: false
    }),
    true,
    'External non-workspace file should redirect'
  );
  assert.equal(
    shouldRedirectDroppedTab({
      behavior: 'imagesAndExternal',
      filePath: path.join(root, 'src', 'index.ts'),
      isImagePreviewTab: false,
      workspaceRoots: [root],
      caseInsensitive: false
    }),
    false,
    'Normal workspace code file must NOT redirect under imagesAndExternal'
  );

  // allFiles
  assert.equal(
    shouldRedirectDroppedTab({
      behavior: 'allFiles',
      filePath: path.join(root, 'src', 'index.ts'),
      isImagePreviewTab: false,
      workspaceRoots: [root],
      caseInsensitive: false
    }),
    true
  );

  // openInOrcalTab never redirects to terminal path
  assert.equal(
    shouldRedirectDroppedTab({
      behavior: 'openInOrcalTab',
      filePath: path.resolve('/Users/dev/Desktop/shot.png'),
      isImagePreviewTab: true,
      workspaceRoots: [root],
      caseInsensitive: false
    }),
    false
  );

  // off
  assert.equal(
    shouldRedirectDroppedTab({
      behavior: 'off',
      filePath: path.resolve('/Users/dev/Desktop/shot.png'),
      isImagePreviewTab: true,
      workspaceRoots: [root],
      caseInsensitive: false
    }),
    false
  );

  // shouldRouteSplitTabIntoOrcal
  const { shouldRouteSplitTabIntoOrcal } = require('../out/terminalPath.js');
  assert.equal(
    shouldRouteSplitTabIntoOrcal({ behavior: 'openInOrcalTab', preventEditorSplit: false, openedInNewSplitGroup: true }),
    true
  );
  assert.equal(
    shouldRouteSplitTabIntoOrcal({ behavior: 'imagesAndExternal', preventEditorSplit: true, openedInNewSplitGroup: true }),
    true
  );
  assert.equal(
    shouldRouteSplitTabIntoOrcal({ behavior: 'imagesAndExternal', preventEditorSplit: false, openedInNewSplitGroup: true }),
    false
  );
  assert.equal(
    shouldRouteSplitTabIntoOrcal({ behavior: 'off', preventEditorSplit: true, openedInNewSplitGroup: true }),
    false
  );
  assert.equal(
    shouldRouteSplitTabIntoOrcal({ behavior: 'openInOrcalTab', preventEditorSplit: true, openedInNewSplitGroup: false }),
    false
  );
});

test('terminalPath: saveDroppedImageBuffer writes image and prunes expired drops', async () => {
  const { saveDroppedImageBuffer } = require('../out/terminalPath.js');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'orcal-drop-unit-'));
  try {
    const dropsDir = path.join(tmpBase, 'orcal-drops');
    fs.mkdirSync(dropsDir, { recursive: true });

    // Create a stale file from 48 hours ago
    const stale = path.join(dropsDir, 'drop-old.png');
    fs.writeFileSync(stale, Buffer.from('stale'));
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(stale, oldTime, oldTime);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const saved = await saveDroppedImageBuffer(pngBytes, {
      mimeType: 'image/png',
      baseDir: tmpBase,
      maxAgeMs: 60_000
    });
    assert.ok(saved.startsWith(dropsDir));
    assert.ok(saved.endsWith('.png'));
    assert.deepEqual(fs.readFileSync(saved), pngBytes);

    // Wait briefly for fire-and-forget pruning
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fs.existsSync(stale), false, 'Stale dropped image should be pruned');

    await assert.rejects(() => saveDroppedImageBuffer(Buffer.alloc(0), { baseDir: tmpBase }), /empty/i);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

async function runAll() {
  let passed = 0;
  for (const { name, fn } of suites) {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  }
  console.log(`Orcal terminal drop unit tests passed (${passed}/${suites.length}).`);
}

if (require.main === module) {
  runAll().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { runAll };
