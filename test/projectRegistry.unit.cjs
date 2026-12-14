'use strict';

const assert = require('node:assert/strict');

const suites = [];
function test(name, fn) {
  suites.push({ name, fn });
}

test('projectRegistry: normalizeIsolationMode defaults to isolatedWindow and recognizes all modes', () => {
  const { normalizeIsolationMode } = require('../out/projectRegistry.js');

  assert.equal(normalizeIsolationMode('isolatedWindow'), 'isolatedWindow');
  assert.equal(normalizeIsolationMode('singleFolder'), 'singleFolder');
  assert.equal(normalizeIsolationMode('detached'), 'detached');
  assert.equal(normalizeIsolationMode('workspace'), 'workspace');
  assert.equal(normalizeIsolationMode('unknown'), 'isolatedWindow');
  assert.equal(normalizeIsolationMode(undefined), 'isolatedWindow');
  assert.equal(normalizeIsolationMode(null), 'isolatedWindow');
});

test('projectRegistry: findOwningProjectUri resolves deepest matching repo without workspaceFolders', () => {
  const { findOwningProjectUri } = require('../out/projectRegistry.js');

  const projects = [
    { uri: 'file:///Users/dev/app', fsPath: '/Users/dev/app' },
    { uri: 'file:///Users/dev/app/packages/web', fsPath: '/Users/dev/app/packages/web' },
    { uri: 'file:///Users/dev/app-2', fsPath: '/Users/dev/app-2' },
  ];

  assert.equal(findOwningProjectUri('/Users/dev/app', projects), 'file:///Users/dev/app');
  assert.equal(findOwningProjectUri('/Users/dev/app/src/index.ts', projects), 'file:///Users/dev/app');
  assert.equal(
    findOwningProjectUri('/Users/dev/app/packages/web/src/main.tsx', projects),
    'file:///Users/dev/app/packages/web'
  );
  // Sibling prefix must not false-match /Users/dev/app
  assert.equal(findOwningProjectUri('/Users/dev/app-2/README.md', projects), 'file:///Users/dev/app-2');
  assert.equal(findOwningProjectUri('/Users/dev/other/file.ts', projects), undefined);
  // Case-insensitive match on Windows/macOS
  assert.equal(findOwningProjectUri('/users/dev/APP/index.ts', projects, true), 'file:///Users/dev/app');
  assert.equal(findOwningProjectUri('/users/dev/APP/index.ts', projects, false), undefined);
});

test('projectRegistry: mergeRegisteredProjects deduplicates, preserves order, and skips empty URIs', () => {
  const { mergeRegisteredProjects } = require('../out/projectRegistry.js');

  const merged = mergeRegisteredProjects(
    [
      { uri: 'file:///a', name: 'Alpha' },
      { uri: '', name: 'Empty' },
      { uri: 'file:///b', name: 'Beta' },
    ],
    [
      { uri: 'file:///b', name: 'Beta Dup' },
      { uri: 'file:///c', name: 'Gamma' },
      { uri: '', name: 'Empty 2' },
    ]
  );

  assert.deepEqual(merged, [
    { uri: 'file:///a', name: 'Alpha' },
    { uri: 'file:///b', name: 'Beta' },
    { uri: 'file:///c', name: 'Gamma' },
  ]);
});

test('projectRegistry: removeRegisteredProject and insertRegisteredProject support undo at clamped index', () => {
  const { removeRegisteredProject, insertRegisteredProject } = require('../out/projectRegistry.js');

  const initial = [
    { uri: 'file:///a', name: 'Alpha' },
    { uri: 'file:///b', name: 'Beta' },
    { uri: 'file:///c', name: 'Gamma' },
  ];

  const { next, removed } = removeRegisteredProject(initial, 'file:///b');
  assert.deepEqual(next, [
    { uri: 'file:///a', name: 'Alpha' },
    { uri: 'file:///c', name: 'Gamma' },
  ]);
  assert.deepEqual(removed, {
    entry: { uri: 'file:///b', name: 'Beta' },
    index: 1,
  });

  const restored = insertRegisteredProject(next, removed.entry, removed.index);
  assert.deepEqual(restored, initial);

  // Deduplicates if already present and clamps out-of-range indices
  assert.deepEqual(insertRegisteredProject(initial, { uri: 'file:///b', name: 'Beta' }, 0), initial);
  assert.deepEqual(insertRegisteredProject(next, { uri: 'file:///d', name: 'Delta' }, -5), [
    { uri: 'file:///d', name: 'Delta' },
    { uri: 'file:///a', name: 'Alpha' },
    { uri: 'file:///c', name: 'Gamma' },
  ]);
  assert.deepEqual(insertRegisteredProject(next, { uri: 'file:///d', name: 'Delta' }, 99), [
    { uri: 'file:///a', name: 'Alpha' },
    { uri: 'file:///c', name: 'Gamma' },
    { uri: 'file:///d', name: 'Delta' },
  ]);

  const missing = removeRegisteredProject(initial, 'file:///missing');
  assert.equal(missing.removed, undefined);
  assert.deepEqual(missing.next, initial);
});

test('projectRegistry: shouldSwitchWindowFolder, shouldOpenIsolatedWindow & chooseFolderOpenOptions handle all modes', () => {
  const {
    isFolderInWorkspace,
    shouldSwitchWindowFolder,
    shouldOpenIsolatedWindow,
    chooseIsolatedOpenOptions,
    chooseFolderOpenOptions,
  } = require('../out/projectRegistry.js');

  assert.equal(isFolderInWorkspace('file:///a', ['file:///a', 'file:///b']), true);
  assert.equal(isFolderInWorkspace('file:///c', ['file:///a', 'file:///b']), false);

  assert.equal(shouldSwitchWindowFolder('workspace', 'file:///b', ['file:///a']), false);
  assert.equal(shouldSwitchWindowFolder('detached', 'file:///b', ['file:///a']), false);
  assert.equal(shouldSwitchWindowFolder('singleFolder', 'file:///a', ['file:///a']), false);
  assert.equal(shouldSwitchWindowFolder('singleFolder', 'file:///b', ['file:///a']), true);
  assert.equal(shouldSwitchWindowFolder('singleFolder', 'file:///a', ['file:///a', 'file:///b']), true);
  assert.equal(shouldSwitchWindowFolder('singleFolder', 'file:///a', []), true);

  assert.equal(shouldOpenIsolatedWindow('workspace', 'file:///b', ['file:///a']), false);
  assert.equal(shouldOpenIsolatedWindow('singleFolder', 'file:///b', ['file:///a']), false);
  assert.equal(shouldOpenIsolatedWindow('isolatedWindow', 'file:///a', ['file:///a']), false);
  assert.equal(shouldOpenIsolatedWindow('isolatedWindow', 'file:///b', ['file:///a']), true);
  assert.equal(
    shouldOpenIsolatedWindow('isolatedWindow', 'file:///a', ['file:///a', 'file:///b']),
    true
  );
  assert.equal(shouldOpenIsolatedWindow('isolatedWindow', 'file:///a', []), true);

  assert.deepEqual(chooseIsolatedOpenOptions([]), { forceNewWindow: false });
  assert.deepEqual(chooseIsolatedOpenOptions(['file:///a']), { forceNewWindow: true });
  assert.deepEqual(chooseIsolatedOpenOptions(['file:///a', 'file:///b']), { forceNewWindow: true });

  assert.deepEqual(chooseFolderOpenOptions('singleFolder', []), { forceNewWindow: false });
  assert.deepEqual(chooseFolderOpenOptions('singleFolder', ['file:///a']), { forceNewWindow: false });
  assert.deepEqual(chooseFolderOpenOptions('singleFolder', ['file:///a', 'file:///b']), { forceNewWindow: false });
  assert.deepEqual(chooseFolderOpenOptions('isolatedWindow', []), { forceNewWindow: false });
  assert.deepEqual(chooseFolderOpenOptions('isolatedWindow', ['file:///a']), { forceNewWindow: true });
});

test('projectRegistry: evaluatePendingOrcalFocus matches target window within TTL and ignores expired or other windows', () => {
  const { evaluatePendingOrcalFocus } = require('../out/projectRegistry.js');

  assert.deepEqual(evaluatePendingOrcalFocus(undefined, ['file:///a'], 1000), {
    shouldFocus: false,
    shouldClear: false,
  });

  assert.deepEqual(evaluatePendingOrcalFocus({ uri: '', expiresAt: 2000 }, ['file:///a'], 1000), {
    shouldFocus: false,
    shouldClear: true,
  });

  assert.deepEqual(
    evaluatePendingOrcalFocus({ uri: 'file:///a', expiresAt: 5000 }, ['file:///a'], 1000),
    { shouldFocus: true, shouldClear: true }
  );

  assert.deepEqual(
    evaluatePendingOrcalFocus({ uri: 'file:///b', expiresAt: 5000 }, ['file:///a'], 1000),
    { shouldFocus: false, shouldClear: false }
  );

  assert.deepEqual(
    evaluatePendingOrcalFocus({ uri: 'file:///a', expiresAt: 5000 }, ['file:///a'], 5001),
    { shouldFocus: false, shouldClear: true }
  );
});

async function runAll() {
  let passed = 0;
  for (const { name, fn } of suites) {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  }
  console.log(`Orcal project registry unit tests passed (${passed}/${suites.length}).`);
}

if (require.main === module) {
  runAll().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { runAll };
