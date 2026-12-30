'use strict';

// The classifier's decisions, which come from checks.json
// (tests/checks-map.test.js checks the map itself), and its command line.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { describe, test } = require('node:test');
const { COMMANDS, LOADED, POLICY_VERSION, classifyFiles, packagesReach, parsePaths, readMap } = require('../scripts/classify-ci-changes');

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
      assert.equal(run([suite], 'docs/notes.md\0').stdout, `${suite}=false\n`);
      assert.equal(run([suite], 'extension/content.js\0').stdout, `${suite}=true\n`);
      assert.equal(run([suite], '').stdout, `${suite}=true\n`);
      // The package files with no commits to compare them in, or none that
      // are there.
      assert.equal(run([suite], 'package-lock.json\0').stdout, `${suite}=true\n`);
      const gone = run([suite, '0'.repeat(40), '1'.repeat(40)], 'package-lock.json\0');
      assert.equal(gone.stdout, `${suite}=true\n`);
      assert.match(gone.stderr, new RegExp(`^Can't tell what the change to the packages reaches .*, so the ${suite} suites run\\.$`, 'm'));
    }

    for (const args of [[], ['--browser=false'], ['site'], ['browser', 'HEAD'], ['browser', 'HEAD', 'HEAD', 'HEAD']]) {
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
    const without = run(['browser'], 'README.md\0');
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
    assert.equal(run(['browser'], 'site/index.html\0').stdout, 'browser=false\n');
    assert.equal(run(['browser'], 'README.md\0').stdout, 'browser=true\n');
    assert.equal(run(['browser'], 'site/index.html\0tests/a.test.js\0').stdout, 'browser=true\n');
    // It has no check for the audio suites, so it can't say they aren't needed.
    const audio = run(['audio'], 'site/index.html\0');
    assert.notEqual(audio.status, 0);
    assert.equal(audio.stdout, '');
    assert.match(audio.stderr, /has no check "audio-hosted"/);

    // A map it can't read whole stops it, with nothing printed to decide from.
    fs.writeFileSync(path.join(dir, 'checks.json'), JSON.stringify({ ...map, rules: [] }));
    const broken = run(['browser'], 'site/index.html\0');
    assert.notEqual(broken.status, 0);
    assert.equal(broken.stdout, '');
    assert.match(broken.stderr, /checks\.json: has no rules/);
  });
});

describe('a change to package.json or package-lock.json', () => {
  const json = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const base = { manifest: json('package.json'), lockfile: json('package-lock.json') };
  const TOP = 'node_modules/';

  const quiet = () => {};
  // Which suites a change to the repository's own package files runs. The
  // change edits a copy; `before` edits what it is compared with too.
  function reaches(change, before = () => {}) {
    const [from, to] = [structuredClone(base), structuredClone(base)];
    for (const files of [from, to]) before(files);
    change(to);
    const versions = { from, to };
    return Object.keys(COMMANDS).filter((suite) => packagesReach(suite, ['from', 'to'], { read: (commit) => versions[commit], say: quiet }));
  }
  // The same edit in package.json and in the lockfile's copy of it.
  const both = (edit) => (files) => [files.manifest, files.lockfile.packages['']].forEach(edit);
  const ALL = ['browser', 'audio'];

  test("runs neither suite for a tool's update, or for a command neither runs", () => {
    assert.deepEqual(reaches(() => {}), []);
    // As Dependabot updates one: its version, its files, and a new package
    // it brings along.
    const update = (files) => {
      both((entry) => (entry.devDependencies.eslint = '99.0.0'))(files);
      const { packages } = files.lockfile;
      Object.assign(packages[`${TOP}eslint`], { version: '99.0.0', integrity: 'sha512-new', dependencies: { 'brand-new': '1.0.0' } });
      packages[`${TOP}brand-new`] = { version: '1.0.0', integrity: 'sha512-new', dev: true };
    };
    assert.deepEqual(reaches(update), []);
    // A security update of a package only a tool uses changes the lockfile alone.
    const tools = Object.keys(base.lockfile.packages).filter((key) => key.includes('node-forge'));
    assert.ok(tools.length > 0, 'no node-forge in package-lock.json: name another package only a tool uses');
    assert.deepEqual(reaches(({ lockfile }) => (lockfile.packages[tools[0]].version = '99.0.0')), []);
    assert.deepEqual(reaches(({ manifest }) => (manifest.scripts.test += ' --watch')), []);
    assert.deepEqual(reaches(({ manifest }) => (manifest.scripts['new:tool'] = 'node scripts/new-tool.js')), []);
  });

  test('runs both suites for any change to a package they load, or to one those install', () => {
    // Every package that can reach them is found by changing each in turn.
    const found = Object.keys(base.lockfile.packages).filter(
      (key) => key !== '' && reaches(({ lockfile }) => (lockfile.packages[key].integrity = 'sha512-other')).length > 0
    );
    for (const name of [...LOADED, 'playwright', 'playwright-core', 'chromium-bidi', 'ws']) assert.ok(found.includes(TOP + name), name);
    for (const name of ['eslint', 'jsdom', 'web-ext', 'adm-zip']) assert.ok(!found.includes(TOP + name), name);
    for (const key of found) {
      assert.deepEqual(reaches(({ lockfile }) => (lockfile.packages[key].integrity = 'sha512-other')), ALL, key);
      assert.deepEqual(reaches(({ lockfile }) => delete lockfile.packages[key]), ALL, `${key} removed`);
    }
    for (const name of LOADED) assert.deepEqual(reaches(({ manifest }) => (manifest.devDependencies[name] = '99.0.0')), ALL, name);
  });

  test('runs both suites for a package new to package.json, or gone from it', () => {
    assert.deepEqual(reaches(both((entry) => (entry.devDependencies['brand-new'] = '1.0.0'))), ALL);
    assert.deepEqual(reaches(({ manifest }) => (manifest.devDependencies['brand-new'] = '1.0.0')), ALL);
    assert.deepEqual(reaches(({ lockfile }) => (lockfile.packages[''].devDependencies['brand-new'] = '1.0.0')), ALL);
    assert.deepEqual(reaches(both((entry) => delete entry.devDependencies.jsdom)), ALL);
    // Or one in another's place.
    const renamed = (tools) => Object.fromEntries(Object.entries(tools).map(([name, version]) => [name === 'jsdom' ? 'jsdom-next' : name, version]));
    assert.deepEqual(reaches(both((entry) => (entry.devDependencies = renamed(entry.devDependencies)))), ALL);
  });

  test('runs both suites for a package that moves to where they find it', () => {
    // ws loads bufferutil when it is installed, though nothing installs it
    // for ws. A tool's own copy is out of its sight; one further up isn't.
    const bufferutil = { version: '4.0.9', integrity: 'sha512-new', dev: true };
    const nested = ({ lockfile }) => (lockfile.packages[`${TOP}web-ext/node_modules/bufferutil`] = bufferutil);
    assert.equal(base.lockfile.packages[`${TOP}bufferutil`], undefined);
    assert.deepEqual(reaches(nested), []);
    const hoisted = ({ lockfile }) => {
      delete lockfile.packages[`${TOP}web-ext/node_modules/bufferutil`];
      lockfile.packages[`${TOP}bufferutil`] = bufferutil;
    };
    assert.deepEqual(reaches(hoisted, nested), ALL);
  });

  test('runs both suites for a second copy of a package they load, but not for a tool\'s own', () => {
    const copy = (owner, name) => ({ lockfile }) => {
      lockfile.packages[`${TOP}${owner}/node_modules/${name}`] = { version: '1.0.0', integrity: 'sha512-new', dev: true };
    };
    assert.deepEqual(reaches(copy('puppeteer-core', 'ws')), ALL);
    assert.deepEqual(reaches(copy('playwright', 'playwright-core')), ALL);
    // One a package further in finds before the one it has now.
    assert.deepEqual(reaches(copy('@puppeteer/browsers/node_modules/yargs', 'y18n')), ALL);
    assert.deepEqual(reaches(copy('jsdom', 'ws')), []);
  });

  test('runs both suites for a command that could take the place of one they run', () => {
    const tool = (bin) => ({ lockfile }) => (lockfile.packages[`${TOP}brand-new`] = { version: '1.0.0', dev: true, bin });
    assert.deepEqual(reaches(tool({ node: 'bin/node' })), ALL);
    assert.deepEqual(reaches(tool({ playwright: 'cli.js' })), ALL);
    assert.deepEqual(reaches(tool(undefined)), []);
  });

  test('runs a suite for a change to a command its job runs, or to one that runs', () => {
    const script = (name, text) => reaches(({ manifest }) => (manifest.scripts[name] = `${manifest.scripts[name] ?? ''}${text}`));
    for (const [suite, names] of Object.entries(COMMANDS)) {
      for (const name of names) {
        assert.ok(base.manifest.scripts[name], name);
        assert.deepEqual(script(name, ' --flag'), [suite], name);
        assert.deepEqual(reaches(({ manifest }) => delete manifest.scripts[name]), [suite], `${name} removed`);
        // npm runs these before and after it.
        assert.deepEqual(script(`pre${name}`, 'node a.js'), [suite], `pre${name}`);
        assert.deepEqual(script(`post${name}`, 'node a.js'), [suite], `post${name}`);
      }
    }
    for (const name of ['build:chromium', 'build:firefox', 'prebuild:firefox']) assert.deepEqual(script(name, ' --flag'), ALL, name);
  });

  test('runs both suites for any other change to what the two files say', () => {
    for (const change of [
      ({ manifest }) => (manifest.overrides['js-yaml'] = '99.0.0'),
      ({ manifest }) => (manifest.overrides.ws = '8.0.0'),
      ({ manifest }) => delete manifest.overrides,
      both((entry) => (entry.engines.node = '>=99')),
      ({ manifest }) => (manifest.engines.node = '>=99'),
      ({ lockfile }) => (lockfile.packages[''].engines.node = '>=99'),
      ({ manifest }) => (manifest.packageManager = 'npm@99.0.0'),
      ({ manifest }) => (manifest.type = 'module'),
      ({ manifest }) => (manifest.workspaces = ['packages/*']),
      both((entry) => (entry.dependencies = { ws: '8.0.0' })),
      both((entry) => (entry.optionalDependencies = { bufferutil: '4.0.9' })),
      ({ lockfile }) => (lockfile.requires = false)
    ]) {
      assert.deepEqual(reaches(change), ALL, String(change));
    }
  });

  test("runs both suites when it can't read the files whole, on either side", () => {
    const broken = [
      ({ lockfile }) => (lockfile.lockfileVersion = 2),
      ({ lockfile }) => (lockfile.lockfileVersion = 4),
      ({ lockfile }) => delete lockfile.packages,
      ({ lockfile }) => delete lockfile.packages[''],
      ({ lockfile }) => delete lockfile.packages[`${TOP}playwright-core`],
      ({ manifest }) => delete manifest.scripts,
      both((entry) => delete entry.devDependencies)
    ];
    for (const change of broken) {
      // In the change, and in both versions alike.
      assert.deepEqual(reaches(change), ALL, String(change));
      assert.deepEqual(reaches(() => {}, change), ALL, `${change} on both sides`);
    }
    for (const suite of ALL) {
      for (const missing of ['from', 'to']) {
        const read = (commit) => {
          if (commit === missing) throw new Error('not there');
          return base;
        };
        assert.equal(packagesReach(suite, ['from', 'to'], { read, say: quiet }), true, `${suite}, ${missing}`);
      }
      // Either file, or both, as something else than what npm writes, alike
      // in the two versions.
      for (const other of [null, [], {}, '', 7]) {
        for (const read of [() => other, () => ({ ...base, manifest: other }), () => ({ ...base, lockfile: other })]) {
          assert.equal(packagesReach(suite, ['from', 'to'], { read, say: quiet }), true, `${suite}, ${JSON.stringify(other)}, ${read}`);
        }
      }
      // With no commits to compare.
      assert.equal(packagesReach(suite, null), true, suite);
    }
  });
});
