'use strict';

// The classifier's decisions, which come from checks.json
// (tests/checks-map.test.js checks the map itself), and its command line.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { describe, test } = require('node:test');
const { LOADED, POLICY_VERSION, classifyFiles, parsePaths, partThatCounts, readMap } = require('../scripts/classify-ci-changes');

const { root } = require('./helpers/load-script');

describe('CI change classification', () => {
  test('skips the browser tests for documentation, including PRIVACY.md and the store text', () => {
    for (const files of [['PRIVACY.md'], ['SUPPORT.md', 'store-assets/LISTING.md', 'LICENSE'], ['README.md']]) {
      assert.deepEqual(classifyFiles(files), { browser: false }, files.join());
    }
  });

  test('skips the browser tests for tests and tooling', () => {
    assert.deepEqual(
      classifyFiles([
        'tests/package.test.js',
        '.github/dependabot.yml',
        'scripts/render-store-assets.js',
        'scripts/release.js',
        'site/README.md'
      ]),
      { browser: false }
    );
  });

  test('skips the browser tests for what none of them loads: the audio suite, the audit and the checking tools', () => {
    for (const file of [
      'e2e/audio-capture/harness.js',
      'e2e/audio-capture/recorder-worklet.js',
      'scripts/ci-install-firefox.sh',
      'scripts/firefox-release.js',
      'audit-exceptions.json',
      'scripts/dependency-audit.js',
      '.claude/launch.json',
      'scripts/check-whitespace.js',
      'scripts/node-test-results.js',
      'scripts/render-checks-tables.js'
    ]) {
      assert.deepEqual(classifyFiles([file]), { browser: false }, file);
    }
    // What the browser job itself sets up with still runs them, and so do
    // npm's settings and how git writes files out, which its install and
    // its checkout read.
    for (const file of ['scripts/ci-package-downloads.sh', '.npmrc', '.gitattributes']) {
      assert.deepEqual(classifyFiles([file]), { browser: true }, file);
    }
  });

  test('runs the browser tests for the website and what serves the popup and the site to them', () => {
    for (const file of [
      'site/index.html',
      'site/changelog.html',
      'site/styles.css',
      'site/demo-audio.js',
      'site/popup/popup.css',
      'site/popup/popup-host.js',
      'site/assets/audio/start-again-loop.mp3',
      'scripts/popup-preview.js',
      'scripts/serve-site.js',
      'playwright.ui.config.js',
      'e2e/popup-geometry.js',
      'e2e/ui/site.spec.js'
    ]) {
      assert.deepEqual(classifyFiles([file]), { browser: true }, file);
    }
  });

  test('runs the browser tests when what decides or enforces the checks changes', () => {
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/other.yml', 'scripts/classify-ci-changes.js', 'checks.json']) {
      assert.deepEqual(classifyFiles([file]), { browser: true }, file);
    }
  });

  test('runs the browser tests for extension runtime, dependency and Node.js version changes', () => {
    for (const file of [
      '.nvmrc',
      'extension/background.js',
      'extension/popup.css',
      'extension/manifest.json',
      'package.json',
      'package-lock.json',
      'extension/assets/icon128.png',
      'e2e/extension.spec.js'
    ]) {
      assert.deepEqual(classifyFiles([file]), { browser: true }, file);
    }
  });

  test('runs the browser tests for unfamiliar paths, empty comparisons and mixed changes', () => {
    assert.deepEqual(classifyFiles(['new-area/config.toml']), { browser: true });
    assert.deepEqual(classifyFiles([]), { browser: true });
    assert.deepEqual(classifyFiles(['README.md', 'extension/content.js']), { browser: true });
  });

  test('runs the audio suites for what the map gives them, unfamiliar paths and empty comparisons', () => {
    const audio = (files) => classifyFiles(files, readMap(), { suite: 'audio' }).audio;
    for (const files of [['extension/content.js'], ['e2e/audio-capture/harness.js'], ['.nvmrc'], ['new-area/config.toml'], ['README.md', 'package.json'], []]) {
      assert.equal(audio(files), true, files.join());
    }
    for (const files of [['README.md'], ['extension/popup.js'], ['site/index.html'], ['e2e/audio-capture/README.md']]) {
      assert.equal(audio(files), false, files.join());
    }
  });

  test('splits paths only at NUL bytes', () => {
    assert.deepEqual(parsePaths('site/a\nextension/b.js\0README.md\0'), ['site/a\nextension/b.js', 'README.md']);
    assert.deepEqual(parsePaths(''), []);
    assert.deepEqual(parsePaths('\0\0'), []);
  });

  test('the command line answers its policy version and rejects other arguments', () => {
    const script = path.join(root, 'scripts', 'classify-ci-changes.js');
    const run = (args, input = '') => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8' });

    assert.equal(POLICY_VERSION, '4');
    assert.equal(run(['--policy-version']).stdout, '4\n');
    for (const suite of ['browser', 'audio']) {
      const decide = (input, commits = ['HEAD', 'HEAD']) => run([suite, ...commits], input);
      assert.equal(decide('docs/notes.md\0').stdout, `${suite}=false\n`);
      assert.equal(decide('extension/content.js\0').stdout, `${suite}=true\n`);
      assert.equal(decide('').stdout, `${suite}=true\n`);
      // The package files in commits that aren't there.
      const gone = decide('package-lock.json\0', ['0'.repeat(40), '1'.repeat(40)]);
      assert.equal(gone.stdout, `${suite}=true\n`);
      assert.match(gone.stderr, /^Can't tell what the change to the packages reaches .*, so the suites run\.$/m);
    }

    for (const args of [[], ['--browser=false'], ['site', 'HEAD', 'HEAD'], ['browser'], ['browser', 'HEAD'], ['browser', 'HEAD', 'HEAD', 'HEAD']]) {
      const unexpected = run(args, 'README.md\0');
      assert.equal(unexpected.status, 2, args.join(' '));
      assert.equal(unexpected.stdout, '', args.join(' '));
    }
  });

  // CI runs a copy of the classifier from a temporary folder, with the
  // base commit's map in the folder above it.
  test('a copy reads the map above its own folder, and decides nothing without one', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slowed-reverb-classifier-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const copy = path.join(dir, 'scripts', 'classify-ci-changes.js');
    fs.mkdirSync(path.dirname(copy));
    fs.copyFileSync(path.join(root, 'scripts', 'classify-ci-changes.js'), copy);
    const run = (args, input = '') => spawnSync(process.execPath, [copy, ...args], { input, encoding: 'utf8' });

    // Its version needs no map; a decision does.
    assert.equal(run(['--policy-version']).stdout, '4\n');
    const without = run(['browser', 'HEAD', 'HEAD'], 'README.md\0');
    assert.notEqual(without.status, 0);
    assert.equal(without.stdout, '');

    // A map of its own, not the repository's: here the website needs no
    // browser tests and documentation does.
    const map = {
      checks: {
        repo: { by: 'ci', job: 'repository-checks', run: ['npm run check'], about: 'Every change.' },
        extension: { by: 'ci', job: 'browser-smoke', run: ['npm run test:e2e'], about: 'The extension.' }
      },
      rules: [
        { about: 'The website.', paths: ['site/**'], needs: ['repo'] },
        { about: 'Documentation.', paths: ['**/*.md'], needs: ['repo', 'extension'] }
      ]
    };
    fs.writeFileSync(path.join(dir, 'checks.json'), JSON.stringify(map));
    assert.equal(run(['browser', 'HEAD', 'HEAD'], 'site/index.html\0').stdout, 'browser=false\n');
    assert.equal(run(['browser', 'HEAD', 'HEAD'], 'README.md\0').stdout, 'browser=true\n');
    assert.equal(run(['browser', 'HEAD', 'HEAD'], 'site/index.html\0tests/a.test.js\0').stdout, 'browser=true\n');
    // It has no check for the audio suites, so it can't say they aren't needed.
    const audio = run(['audio', 'HEAD', 'HEAD'], 'site/index.html\0');
    assert.notEqual(audio.status, 0);
    assert.equal(audio.stdout, '');
    assert.match(audio.stderr, /has no check "audio-hosted"/);

    // A map it can't read whole stops it, with nothing printed to decide from.
    fs.writeFileSync(path.join(dir, 'checks.json'), JSON.stringify({ ...map, rules: [] }));
    const broken = run(['browser', 'HEAD', 'HEAD'], 'site/index.html\0');
    assert.notEqual(broken.status, 0);
    assert.equal(broken.stdout, '');
    assert.match(broken.stderr, /checks\.json: has no rules/);
  });
});

describe('a change to package.json or package-lock.json', () => {
  const json = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const base = { manifest: json('package.json'), lockfile: json('package-lock.json') };
  const TOP = 'node_modules/';

  // Whether a change to the repository's own package files reaches the
  // suites. The change edits a copy; `before` edits what it is compared
  // with too.
  function reaches(change, before = () => {}) {
    const [from, to] = [structuredClone(base), structuredClone(base)];
    for (const files of [from, to]) before(files);
    change(to);
    return !isDeepStrictEqual(partThatCounts(from), partThatCounts(to));
  }
  // A package new to the lockfile, as npm writes one from its registry.
  const added = (entry) => ({ version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-new', dev: true, ...entry });
  // The same edit in package.json and in the lockfile's copy of it.
  const both = (edit) => (files) => [files.manifest, files.lockfile.packages['']].forEach(edit);

  test("a tool's update doesn't reach the suites", () => {
    assert.equal(reaches(() => {}), false);
    // As Dependabot updates one: its version, its files, and a new package
    // it brings along.
    const update = (files) => {
      both((entry) => (entry.devDependencies.eslint = '99.0.0'))(files);
      const { packages } = files.lockfile;
      Object.assign(packages[`${TOP}eslint`], { version: '99.0.0', integrity: 'sha512-new', dependencies: { 'brand-new': '1.0.0' } });
      packages[`${TOP}brand-new`] = added();
    };
    assert.equal(reaches(update), false);
    // A security update of a package only a tool uses changes the lockfile alone.
    const tools = Object.keys(base.lockfile.packages).filter((key) => key.includes('node-forge'));
    assert.ok(tools.length > 0, 'no node-forge in package-lock.json: name another package only a tool uses');
    assert.equal(reaches(({ lockfile }) => (lockfile.packages[tools[0]].version = '99.0.0')), false);
  });

  test('any change to a package they load, or to one those install, does', () => {
    // Every package that can reach them is found by changing each in turn.
    const edit = (key) => ({ lockfile }) => (lockfile.packages[key].integrity = 'sha512-other');
    const found = Object.keys(base.lockfile.packages).filter((key) => key !== '' && reaches(edit(key)));
    for (const name of [...LOADED, 'playwright', 'playwright-core', 'chromium-bidi', 'ws']) assert.ok(found.includes(TOP + name), name);
    for (const name of ['eslint', 'jsdom', 'web-ext', 'adm-zip']) assert.ok(!found.includes(TOP + name), name);
    for (const name of LOADED) assert.equal(reaches(({ manifest }) => (manifest.devDependencies[name] = '99.0.0')), true, name);
  });

  test('a package new to package.json, or gone from it, does', () => {
    assert.equal(reaches(({ manifest }) => (manifest.devDependencies['brand-new'] = '1.0.0')), true);
    assert.equal(reaches(({ lockfile }) => (lockfile.packages[''].devDependencies['brand-new'] = '1.0.0')), true);
    assert.equal(reaches(both((entry) => delete entry.devDependencies.jsdom)), true);
    // Or one in another's place.
    const renamed = (tools) => Object.fromEntries(Object.entries(tools).map(([name, version]) => [name === 'jsdom' ? 'jsdom-next' : name, version]));
    assert.equal(reaches(both((entry) => (entry.devDependencies = renamed(entry.devDependencies)))), true);
  });

  test('a package that moves to where they find it does', () => {
    // ws loads bufferutil when it is installed, though nothing installs it
    // for ws. A tool's own copy is out of its sight; one further up isn't.
    const nested = ({ lockfile }) => (lockfile.packages[`${TOP}web-ext/node_modules/bufferutil`] = added());
    assert.equal(base.lockfile.packages[`${TOP}bufferutil`], undefined);
    assert.equal(reaches(nested), false);
    const hoisted = ({ lockfile }) => {
      delete lockfile.packages[`${TOP}web-ext/node_modules/bufferutil`];
      lockfile.packages[`${TOP}bufferutil`] = added();
    };
    assert.equal(reaches(hoisted, nested), true);
  });

  test("a second copy of a package they load does, but a tool's own doesn't", () => {
    const copy = (owner, name) => ({ lockfile }) => {
      lockfile.packages[`${TOP}${owner}/node_modules/${name}`] = added();
    };
    assert.equal(reaches(copy('puppeteer-core', 'ws')), true);
    assert.equal(reaches(copy('playwright', 'playwright-core')), true);
    // One a package further in finds before the one it has now.
    assert.equal(reaches(copy('@puppeteer/browsers/node_modules/yargs', 'y18n')), true);
    assert.equal(reaches(copy('jsdom', 'ws')), false);
  });

  test('a tool that can break the install, or replace a command they run, does', () => {
    const tool = (entry, key = 'brand-new') => ({ lockfile }) => (lockfile.packages[TOP + key] = added(entry));
    assert.equal(reaches(tool({})), false);
    for (const entry of [{ os: ['darwin'] }, { cpu: ['arm64'] }, { libc: ['musl'] }, { hasInstallScript: true }]) {
      for (const key of ['brand-new', 'web-ext/node_modules/brand-new']) assert.equal(reaches(tool(entry, key)), true, `${key} ${JSON.stringify(entry)}`);
    }
    // Only a package at the top puts its commands where npm run looks.
    assert.equal(reaches(tool({ bin: { node: 'bin/node' } })), true);
    assert.equal(reaches(tool({ bin: { node: 'bin/node' } }, 'web-ext/node_modules/brand-new')), false);
  });

  test('any other change to what the two files say does', () => {
    for (const change of [
      ({ manifest }) => (manifest.scripts['test:ui'] += ' --flag'),
      ({ manifest }) => (manifest.scripts.postinstall = 'node a.js'),
      ({ manifest }) => (manifest.overrides['js-yaml'] = '99.0.0'),
      ({ manifest }) => delete manifest.overrides,
      ({ manifest }) => (manifest.engines.node = '>=99'),
      ({ lockfile }) => (lockfile.packages[''].engines.node = '>=99'),
      ({ manifest }) => (manifest.packageManager = 'npm@99.0.0'),
      both((entry) => (entry.dependencies = { ws: '8.0.0' })),
      both((entry) => (entry.optionalDependencies = { bufferutil: '4.0.9' })),
      ({ lockfile }) => (lockfile.requires = false)
    ]) {
      assert.equal(reaches(change), true, String(change));
    }
  });

  test("files it can't read whole aren't compared", () => {
    const { manifest, lockfile } = base;
    for (const change of [
      (files) => (files.lockfile.lockfileVersion = 2),
      (files) => (files.lockfile.lockfileVersion = 4),
      (files) => delete files.lockfile.packages,
      (files) => delete files.lockfile.packages[''],
      (files) => delete files.lockfile.packages[`${TOP}playwright-core`],
      both((entry) => delete entry.devDependencies)
    ]) {
      const files = structuredClone(base);
      change(files);
      assert.throws(() => partThatCounts(files), String(change));
    }
    for (const other of [null, [], {}, '', 7]) {
      assert.throws(() => partThatCounts({ manifest: other, lockfile }), JSON.stringify(other));
      assert.throws(() => partThatCounts({ manifest, lockfile: other }), JSON.stringify(other));
    }
  });

  test("packages that aren't from the npm registry aren't compared", () => {
    const from = (change) => {
      const files = structuredClone(base);
      change(files);
      return partThatCounts(files);
    };
    // A tool linked to a folder that brings a node of its own. npm lists the
    // folder's commands under the folder, not under node_modules.
    const linked = (files) => {
      both((entry) => (entry.devDependencies['adm-zip'] = 'file:tests/helpers/adm-zip'))(files);
      files.lockfile.packages[`${TOP}adm-zip`] = { resolved: 'tests/helpers/adm-zip', link: true };
      files.lockfile.packages['tests/helpers/adm-zip'] = { version: '1.0.0', dev: true, bin: { node: 'node.js' } };
    };
    assert.throws(() => from(linked), /adm-zip isn't from the npm registry/);
    const tool = (entry) => ({ lockfile }) => (lockfile.packages[`${TOP}brand-new`] = added(entry));
    assert.doesNotThrow(() => from(tool()));
    for (const entry of [
      { link: true },
      { resolved: 'git+ssh://git@github.com/a/a.git#0123456789abcdef0123456789abcdef01234567' },
      { resolved: 'file:tests/a-1.0.0.tgz' },
      { resolved: 'https://example.com/a-1.0.0.tgz' },
      { resolved: 'https://registry.npmjs.org.example.com/a/-/a-1.0.0.tgz' },
      { resolved: undefined }
    ]) {
      assert.throws(() => from(tool(entry)), /brand-new isn't from the npm registry/, JSON.stringify(entry));
    }
  });

  test('a changed file that npm or Node.js also reads puts the comparison out of use', () => {
    // The package files are the same in both commits here, so by themselves
    // they need neither suite.
    const decide = (suite, files) => classifyFiles(files, readMap(), { suite, commits: ['HEAD', 'HEAD'] })[suite];
    for (const suite of ['browser', 'audio']) {
      assert.equal(decide(suite, ['package.json', 'package-lock.json', 'README.md']), false, suite);
      for (const file of ['.npmrc', '.nvmrc', 'npm-shrinkwrap.json', 'binding.gyp', 'scripts/ci-package-downloads.sh']) {
        assert.equal(decide(suite, [file, 'package-lock.json']), true, `${suite}, ${file}`);
      }
    }
  });
});
