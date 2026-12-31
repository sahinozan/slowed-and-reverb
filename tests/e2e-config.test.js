'use strict';

// What each Playwright configuration runs, as Playwright itself lists it
// (playwright test --list, which starts no browser). npm run test:e2e must
// run only the installed extension's tests, in Chromium; npm run test:ui the
// popup layout, website and limiter tests, in Chromium and Gecko, with what
// only the Firefox build shows in Gecko alone. Neither may pick up the audio suites,
// which run under node --test, or list nothing.

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { describe, test } = require('node:test');

const { LIMITER_STAGE_FILES } = require('../e2e/limiter-stage');
const { root } = require('./helpers/load-script');

const cli = require.resolve('@playwright/test/cli');

// Runs playwright test --list, with SLOWED_REVERB_UI_FIREFOX_PLAYBACK set to
// `playback` or, when that's undefined, unset, and CI set to `ci`.
function list(config, playback, ci = '') {
  const env = { ...process.env, CI: ci, SLOWED_REVERB_POPUP_HISTORY: '' };
  delete env.SLOWED_REVERB_UI_FIREFOX_PLAYBACK;
  if (playback !== undefined) env.SLOWED_REVERB_UI_FIREFOX_PLAYBACK = playback;
  return spawnSync(process.execPath, [cli, 'test', '--list', '--reporter=json', `--config=${config}`], {
    cwd: root,
    encoding: 'utf8',
    env
  });
}

// Each listed test as "project › file › title".
function listed(config, playback) {
  const result = list(config, playback);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.errors, []);
  const tests = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const run of spec.tests) tests.push({ project: run.projectName, file: spec.file, title: spec.title });
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites) walk(suite);
  return {
    projects: report.config.projects.map((project) => project.name),
    outputFolders: [...new Set(report.config.projects.map((project) => path.relative(root, project.outputDir)))],
    tests
  };
}

const count = (tests, filter) => tests.filter(filter).length;

describe('Playwright configurations', () => {
  test('npm run test:e2e runs the installed extension tests alone, once', () => {
    const { projects, tests } = listed('playwright.config.js');

    assert.equal(projects.length, 1);
    assert.ok(tests.length >= 7, `${tests.length} tests`);
    assert.deepEqual([...new Set(tests.map(({ file }) => file))], ['extension.spec.js']);
    assert.equal(new Set(tests.map(({ title }) => title)).size, tests.length);
  });

  // Playwright empties a configuration's output folder when a run starts.
  // test-results/ also holds the audio suites' recordings and what is kept
  // from failed runs, so neither configuration may have it as its own, or
  // the other's.
  test("each writes to a folder of its own, so a run doesn't empty the other's or test-results itself", () => {
    assert.deepEqual(listed('playwright.config.js').outputFolders, [path.join('test-results', 'e2e')]);
    assert.deepEqual(listed('playwright.ui.config.js').outputFolders, [path.join('test-results', 'ui')]);
  });

  test('npm run test:ui runs the popup layout, website and limiter tests in both engines', () => {
    const { projects, tests } = listed('playwright.ui.config.js');
    const files = [...new Set(tests.map(({ file }) => path.basename(file)))].sort();
    const least = { 'limiter.spec.js': 3, 'popup-layout.spec.js': 10, 'site.spec.js': 10 };

    assert.deepEqual(projects, ['chromium', 'firefox']);
    assert.deepEqual(files, Object.keys(least));
    for (const project of projects) {
      for (const file of files) {
        assert.ok(
          count(tests, (run) => run.project === project && path.basename(run.file) === file) >= least[file],
          `${project} runs ${file}`
        );
      }
      // The limiter's tests name every file whose limiter they measure.
      for (const file of LIMITER_STAGE_FILES) {
        const measured = count(tests, (run) => run.project === project && run.title.includes(file));
        assert.ok(measured >= 3, `${project} runs ${measured} limiter tests for ${file}`);
      }
    }

    // The Firefox build's own states run in Gecko only; everything else in both.
    const firefoxOnly = tests.filter(({ title }) => title.includes('@firefox-build'));
    assert.ok(firefoxOnly.length > 0);
    assert.ok(firefoxOnly.every(({ project }) => project === 'firefox'));
    const shared = (project) => tests
      .filter((run) => run.project === project && !run.title.includes('@firefox-build'))
      .map(({ file, title }) => `${file} › ${title}`)
      .sort();
    assert.deepEqual(shared('chromium'), shared('firefox'));
  });

  // The website tests that need Firefox to play sound. They run in both
  // engines unless CI's Windows job leaves them out of Gecko, and then only
  // they are left out, by name.
  const PLAYBACK_TESTS = [
    "site.spec.js › notices when the popup's choices stop reaching the demo @playback",
    "site.spec.js › the browser turns the reels without the page's script, and they go on from where they stopped @playback",
    'site.spec.js › the demo plays and pauses, and follows the popup both ways @playback',
    'site.spec.js › the demo song loops @playback',
    'site.spec.js › the demo starts before the whole song is here where it can @playback',
    "site.spec.js › the demo's audio rests a minute after the song stops, and plays on from there @playback",
    "site.spec.js › the demo's audio starts again after the sound output failed @playback",
    "site.spec.js › the play button keeps the keyboard's focus while the song starts @playback",
    'site.spec.js › the reels stand still for a visitor who prefers reduced motion @playback',
    "site.spec.js › the song plays in a browser that can't turn the reels @playback"
  ];
  const named = (tests, project) => tests
    .filter((run) => run.project === project)
    .map(({ file, title }) => `${path.basename(file)} › ${title}`);
  const playbackTests = (tests, project) => named(tests, project).filter((title) => title.includes('@playback')).sort();

  test('npm run test:ui plays the demo in both engines unless told to leave Firefox out', () => {
    for (const playback of [undefined, 'run']) {
      const { tests } = listed('playwright.ui.config.js', playback);
      for (const project of ['chromium', 'firefox']) {
        assert.deepEqual(playbackTests(tests, project), PLAYBACK_TESTS, `${project}, SLOWED_REVERB_UI_FIREFOX_PLAYBACK=${playback}`);
      }
    }
  });

  test('SLOWED_REVERB_UI_FIREFOX_PLAYBACK=omit leaves out only the playing tests, only in Gecko', () => {
    const all = listed('playwright.ui.config.js').tests;
    const omitted = listed('playwright.ui.config.js', 'omit').tests;
    assert.deepEqual(named(omitted, 'chromium').sort(), named(all, 'chromium').sort());
    const left = new Set(named(omitted, 'firefox'));
    const missing = named(all, 'firefox').filter((title) => !left.has(title));
    assert.equal(missing.length, PLAYBACK_TESTS.length, missing.join('\n'));
    assert.deepEqual(playbackTests(omitted, 'firefox'), []);
    assert.equal(left.size, named(all, 'firefox').length - PLAYBACK_TESTS.length);
  });

  // A retry records a failed test's trace, but a test that passes only on
  // its retry still fails CI, and a stray test.only can't shrink the run.
  test('on CI both configurations retry once yet fail on flaky tests and test.only', () => {
    for (const config of ['playwright.config.js', 'playwright.ui.config.js']) {
      const result = list(config, undefined, 'true');
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout);
      assert.equal(report.config.failOnFlakyTests, true, config);
      assert.equal(report.config.forbidOnly, true, config);
      for (const project of report.config.projects) assert.equal(project.retries, 1, `${config} ${project.name}`);
    }
  });

  test('SLOWED_REVERB_UI_FIREFOX_PLAYBACK takes only "run" or "omit"', () => {
    for (const value of ['', 'skip', 'OMIT']) {
      const result = list('playwright.ui.config.js', value);
      assert.notEqual(result.status, 0, `"${value}" was accepted`);
      assert.match(result.stdout + result.stderr, /SLOWED_REVERB_UI_FIREFOX_PLAYBACK must be "run" or "omit"/);
    }
  });
});
