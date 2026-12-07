import { convertTraditional } from '../../../tooling/scripts/traditional-converter.mjs';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// Client release notes cover every language the Mac client ships in (the desktop locales).
export const RELEASE_NOTE_LOCALES = JSON.parse(
  readFileSync(new URL('../../../packages/shared/src/locales.json', import.meta.url), 'utf8')
)
  .locales.filter(locale => locale.surfaces.includes('desktop'))
  .map(locale => locale.code);

const LEGACY_SIX_LOCALES = ['en-US', 'zh-CN', 'ja-JP', 'es-ES', 'pt-BR', 'ru-RU'];
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.]+)?$/;

export function expectedLocalesForVersion(version) {
  const match = VERSION_RE.exec(version);
  if (!match) throw new Error(`Invalid release notes version: ${version}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major > 0 || minor > 1 || patch > 16) return RELEASE_NOTE_LOCALES;
  if (major === 0 && minor === 1 && patch >= 5) return LEGACY_SIX_LOCALES;
  return null;
}

export function validateNotes(notes, version, locale) {
  const text = typeof notes === 'string' ? notes.trim() : '';
  const plain = text.replace(/[#*`_]/g, '').trim();
  if (!text || plain === `OpenNavo ${version}` || plain === version || /^(TODO|TBD|待补充|待填写)$/i.test(plain)) {
    throw new Error(`Missing real release notes for ${locale}; provide a Markdown file with user-facing changes`);
  }
  if (locale === 'en-US' && /\p{Script=Han}/u.test(text)) {
    throw new Error('English release notes must not contain Chinese text');
  }
  return text;
}

export function loadReleaseNotes(dir, version) {
  if (!VERSION_RE.test(version)) throw new Error('Invalid release notes version');
  const simplified = validateNotes(readFileSync(resolve(dir, version, 'zh-CN.md'), 'utf8'), version, 'zh-CN');
  const traditional = convertTraditional({ notes: simplified }).notes;
  writeFileSync(resolve(dir, version, 'zh-Hant.md'), traditional + '\n');
  return Object.fromEntries(
    RELEASE_NOTE_LOCALES.map(locale => [
      locale,
      validateNotes(readFileSync(resolve(dir, version, `${locale}.md`), 'utf8'), version, locale)
    ])
  );
}

/** Validate every versioned release-notes directory without modifying files. */
export function checkAllReleaseNotes(dir) {
  const root = resolve(dir);
  const versions = readdirSync(root)
    .filter(entry => statSync(join(root, entry)).isDirectory())
    .sort();
  if (!versions.length) throw new Error(`No release-notes version directories found in ${dir}`);
  for (const version of versions) {
    const expected = expectedLocalesForVersion(version);
    const versionDir = join(root, version);
    const files = readdirSync(versionDir)
      .filter(name => !name.startsWith('.'))
      .sort();
    const mdFiles = files.filter(name => name.endsWith('.md'));
    if (mdFiles.length !== files.length) {
      throw new Error(`Unexpected non-Markdown file in release notes ${version}`);
    }
    if (expected) {
      const want = expected.map(locale => `${locale}.md`).sort();
      if (JSON.stringify(mdFiles) !== JSON.stringify(want)) {
        const missing = want.filter(name => !mdFiles.includes(name));
        const extra = mdFiles.filter(name => !want.includes(name));
        throw new Error(
          `Release notes ${version} locale mismatch (missing=${missing.join(',') || 'none'}, extra=${extra.join(',') || 'none'})`
        );
      }
    } else if (!mdFiles.includes('en-US.md')) {
      throw new Error(`Release notes ${version} missing en-US.md`);
    }
    for (const file of mdFiles) {
      const locale = file.slice(0, -3);
      validateNotes(readFileSync(join(versionDir, file), 'utf8'), version, locale);
    }
  }
  return versions;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string', default: 'apps/desktop/release-notes' },
      version: { type: 'string' },
      'check-all': { type: 'boolean', default: false }
    }
  });
  if (values['check-all']) {
    const versions = checkAllReleaseNotes(values.dir);
    console.log(`Release notes validated for ${versions.length} versions.`);
  } else {
    loadReleaseNotes(values.dir, values.version ?? '');
    console.log(`Release notes validated for ${values.version} (${RELEASE_NOTE_LOCALES.join(', ')})`);
  }
}
