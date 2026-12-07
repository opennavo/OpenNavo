import assert from 'node:assert/strict';
import test from 'node:test';
import { isDesktopReleaseNotesPath, isInterfaceI18nPath, selectPreCommitChecks } from './pre-commit.mjs';

test('detects interface i18n and lock paths across every target', () => {
  for (const path of [
    'apps/web/i18n/locales/en-US.json',
    'apps/desktop/src/i18n/ja-JP.json',
    'apps/desktop/src/i18n/en-US.ts',
    'apps/desktop/src-tauri/resources/locales/zh-CN.json',
    'apps/server/internal/i18n/messages/es-ES.json',
    'packages/shared/src/messages.ts',
    'packages/shared/src/messages/de-DE.json',
    'apps/admin/src/locales/langs/ja-jp.json',
    'apps/admin/src/locales/langs/pages/en-us.ts',
    'packages/shared/src/locales.json',
    'tooling/i18n/i18n.lock.json'
  ]) {
    assert.equal(isInterfaceI18nPath(path), true, `expected ${path} to trigger i18n replay`);
  }
  for (const path of ['apps/web/app/pages/index.vue', 'apps/server/cmd/api/main.go', 'README.md']) {
    assert.equal(isInterfaceI18nPath(path), false, `did not expect ${path} to trigger i18n replay`);
  }
});

test('detects desktop release notes files and selects targeted pre-commit checks', () => {
  assert.equal(isDesktopReleaseNotesPath('apps/desktop/release-notes/0.1.42/en-US.md'), true);
  assert.equal(isDesktopReleaseNotesPath('apps/desktop/src/main.ts'), false);
  const selected = selectPreCommitChecks(
    ['apps/server/internal/store/x.go', 'apps/desktop/src/i18n/en-US.ts', 'apps/desktop/release-notes/0.1.42/en-US.md'],
    { fileExists: () => true }
  );
  assert.deepEqual(selected, {
    goFiles: ['apps/server/internal/store/x.go'],
    runI18nReplay: true,
    runReleaseNotesCheck: true
  });
});
