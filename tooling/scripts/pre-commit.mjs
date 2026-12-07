import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const INTERFACE_I18N_PATTERNS = [
  /^apps\/web\/i18n\/locales\/.*\.json$/,
  /^apps\/desktop\/src\/i18n\/.*\.(?:ts|json)$/,
  /^apps\/desktop\/src-tauri\/resources\/locales\/.*\.json$/,
  /^apps\/server\/internal\/i18n\/messages\/.*\.json$/,
  /^packages\/shared\/src\/messages(?:\.ts|\/.*\.json)$/,
  /^apps\/admin\/src\/locales\/langs\/.*\.(?:ts|json)$/,
  /^packages\/shared\/src\/locales\.json$/,
  /^tooling\/i18n\/i18n\.lock\.json$/
];

const RELEASE_NOTES_PATTERN = /^apps\/desktop\/release-notes\/.+\.md$/;

export function isInterfaceI18nPath(path) {
  return INTERFACE_I18N_PATTERNS.some(pattern => pattern.test(path));
}

export function isDesktopReleaseNotesPath(path) {
  return RELEASE_NOTES_PATTERN.test(path);
}

export function selectPreCommitChecks(files, { fileExists = existsSync } = {}) {
  return {
    goFiles: files.filter(path => path.endsWith('.go') && fileExists(path)),
    runI18nReplay: files.some(isInterfaceI18nPath),
    runReleaseNotesCheck: files.some(isDesktopReleaseNotesPath)
  };
}

export function runPreCommit(exec = execFileSync) {
  exec('node', ['tooling/scripts/check-secrets.mjs'], { stdio: 'inherit' });
  const files = exec('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMRD', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const { goFiles, runI18nReplay, runReleaseNotesCheck } = selectPreCommitChecks(files);
  if (goFiles.length) {
    const changes = exec('gofmt', ['-l', ...goFiles], { encoding: 'utf8' });
    if (changes) {
      console.error(`Run gofmt before committing:\n${changes}`);
      process.exit(1);
    }
  }
  if (runI18nReplay) {
    exec('node', ['tooling/scripts/check-interface-i18n.mjs'], { stdio: 'inherit' });
    exec('go', ['test', '-race', './internal/interfacesync', '-run', '^TestRepositoryLanguageReplay$', '-count=1'], {
      cwd: 'apps/server',
      stdio: 'inherit'
    });
  }
  if (runReleaseNotesCheck) {
    exec('node', ['apps/desktop/scripts/release-notes.mjs', '--check-all'], { stdio: 'inherit' });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runPreCommit();
}
