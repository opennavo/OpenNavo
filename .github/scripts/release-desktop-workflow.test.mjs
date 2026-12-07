import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../workflows/release-desktop.yml'),
  'utf8'
);

function job(name) {
  const pattern = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z][\\w-]*:\\n|$)`);
  return workflow.match(pattern)?.[1] ?? '';
}

test('meta validates all ten release notes before the build job runs', () => {
  const meta = job('meta');
  const build = job('build');
  assert.ok(meta && build, 'meta and build jobs exist');
  assert.match(meta, /node apps\/desktop\/scripts\/release-notes\.mjs --version "\$VERSION"/);
  assert.match(build, /^\s+needs:\s*meta\b/m);
});

test('signed macOS app is verified and stapled before updater archive, signing, and DMG packaging', () => {
  const build = job('build');
  assert.ok(build, 'build job exists');
  const stapleApp = build.indexOf('python3 apps/desktop/scripts/staple-and-validate.py "$bundle/macos/OpenNavo.app"');
  const codesignBefore = build.indexOf('codesign --verify --deep --strict "$bundle/macos/OpenNavo.app"');
  const codesignAfter = build.indexOf('codesign --verify --deep --strict "$bundle/macos/OpenNavo.app"', stapleApp);
  const tarArchive = build.indexOf('tar -czf "$bundle/macos/OpenNavo.app.tar.gz"');
  const signUpdater = build.indexOf(
    'tauri signer sign --app-version "$VERSION" "$(pwd)/$bundle/macos/OpenNavo.app.tar.gz"'
  );
  const buildDmg = build.indexOf('apps/desktop/scripts/build-dmg.py');
  const notarizeDmg = build.indexOf('xcrun notarytool submit "$dmg"');
  const stapleDmg = build.indexOf('python3 apps/desktop/scripts/staple-and-validate.py "$dmg"');
  const verifyDmg = build.indexOf('hdiutil verify "$dmg"');
  const collectArtifacts = build.indexOf('apps/desktop/scripts/release-artifacts.mjs');
  const verifyUpdaterArchive = build.indexOf('--example updater_verify -- --verify-archive');
  const uploadArtifacts = build.indexOf('uses: actions/upload-artifact@');

  for (const [label, index] of [
    ['codesignBefore', codesignBefore],
    ['stapleApp', stapleApp],
    ['codesignAfter', codesignAfter],
    ['tarArchive', tarArchive],
    ['signUpdater', signUpdater],
    ['buildDmg', buildDmg],
    ['notarizeDmg', notarizeDmg],
    ['stapleDmg', stapleDmg],
    ['verifyDmg', verifyDmg],
    ['collectArtifacts', collectArtifacts],
    ['verifyUpdaterArchive', verifyUpdaterArchive],
    ['uploadArtifacts', uploadArtifacts]
  ]) {
    assert.ok(index >= 0, `expected ${label} step in release-desktop.yml`);
  }

  assert.ok(codesignBefore < stapleApp, 'verify app signature before stapling');
  assert.ok(stapleApp < codesignAfter, 're-verify app signature after stapling');
  assert.ok(codesignAfter < tarArchive, 'rebuild updater archive only after stapled app verification');
  assert.ok(tarArchive < signUpdater, 'sign updater archive after rebuilding from verified app');
  assert.ok(codesignAfter < buildDmg, 'package DMG only after stapled app verification');
  assert.ok(buildDmg < notarizeDmg, 'notarize DMG after building it');
  assert.ok(notarizeDmg < stapleDmg, 'staple DMG after notarization');
  assert.ok(stapleDmg < verifyDmg, 'verify DMG after stapling');
  assert.ok(verifyDmg < collectArtifacts, 'collect release artifacts only after notarization and verification');
  assert.ok(collectArtifacts < verifyUpdaterArchive, 'verify collected updater archive with production pubkey');
  assert.ok(verifyUpdaterArchive < uploadArtifacts, 'verify updater archive before uploading release artifacts');
});

test('publish job delegates to github-release.mjs which enforces English-only notes and download checks', () => {
  const publish = job('publish');
  assert.ok(publish, 'publish job exists');
  assert.match(publish, /needs:\s*\[meta,\s*build\]/);
  assert.match(publish, /node apps\/desktop\/scripts\/github-release\.mjs/);
});
