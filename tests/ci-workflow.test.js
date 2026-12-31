'use strict';

// Runs the classification and gate scripts from .github/workflows/ci.yml, and
// the audio workflow's own classification, with bash, the way GitHub Actions
// does, in throwaway Git repositories.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { describe, test } = require('node:test');
const { BROWSER_JOB, POLICY_VERSION, readMap } = require('../scripts/classify-ci-changes');
const uiConfig = require('../playwright.ui.config');

const { gitFixtureEnv } = require('./helpers/git-fixture');
const { root } = require('./helpers/load-script');

const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
const audioWorkflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'audio-capture-trial.yml'), 'utf8');
const CLASSIFIER = 'scripts/classify-ci-changes.js';
const MAP = 'checks.json';

// The text of a job, from its key to the next job.
function jobText(name) {
  const match = new RegExp(`^ {2}${name}:\\n[\\s\\S]*?(?=^ {2}\\S|(?![\\s\\S]))`, 'm').exec(workflow);
  assert.ok(match, `no ${name} job`);
  return match[0];
}

// The text of each of a job's steps.
const jobSteps = (job) => job.split(/\n(?= {6}- name: )/).slice(1);

// The commands checks.json gives the browser job, with test:ui once for each
// browser its configuration has.
function browserCommands(browsers) {
  const commands = Object.values(readMap().checks).filter((check) => check.job === BROWSER_JOB).flatMap((check) => check.run);
  return [...new Set(commands)]
    .flatMap((command) => (command === 'npm run test:ui' ? browsers.map((name) => `${command} -- --project=${name}`) : command))
    .sort();
}

// The test commands the browser job runs on each system, one entry for each
// time a part runs it. A step whose condition isn't one part's runs in all.
function partCommands(job) {
  const steps = jobSteps(job).flatMap((step) => {
    const command = /^ {8}run: (npm run test:.*)$/m.exec(step)?.[1];
    return command ? { command, part: /^ {8}if: matrix\.part == '([\w-]+)'$/m.exec(step)?.[1] } : [];
  });
  const parts = /^ {8}part: \[(.*)\]$/m.exec(job)?.[1].split(', ') ?? [];
  return parts.flatMap((part) => steps.filter((step) => (step.part ?? part) === part).map((step) => step.command)).sort();
}

// The run: | block of the step with this id, without its indentation.
function stepScript(id, text = workflow) {
  const lines = text.split('\n');
  const idLine = lines.findIndex((line) => line.trim() === `id: ${id}`);
  assert.notEqual(idLine, -1, `no step with id ${id}`);
  const runLine = lines.findIndex((line, index) => index > idLine && /^\s+run: \|$/.test(line));
  assert.ok(!lines.slice(idLine, runLine).some((line) => /^\s+- name:/.test(line)), `step ${id} has no run block`);
  const indent = lines[runLine].search(/\S/);
  const body = [];
  for (const line of lines.slice(runLine + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    body.push(line);
  }
  const bodyIndent = Math.min(...body.filter((line) => line.trim()).map((line) => line.search(/\S/)));
  return body.map((line) => line.slice(bodyIndent)).join('\n').trimEnd() + '\n';
}

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slowed-reverb-ci-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Like GitHub's bash steps: bash --noprofile --norc -eo pipefail <file>.
function runStep(t, id, { cwd, env, text }) {
  const dir = temporary(t);
  const script = path.join(dir, 'step.sh');
  const output = path.join(dir, 'output');
  fs.writeFileSync(script, stepScript(id, text));
  fs.writeFileSync(output, '');
  fs.mkdirSync(path.join(dir, 'runner-temp'));
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
    cwd: cwd ?? dir,
    encoding: 'utf8',
    env: {
      PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      HOME: dir,
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: path.join(dir, 'runner-temp'),
      ...env
    }
  });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/s).slice(0, 2))
  );
  return { status: result.status, outputs, log: result.stdout + result.stderr };
}

const legacyClassifier = `'use strict';
process.stdout.write('full=false\\nbrowser=false\\n');
`;
const lenientClassifier = `'use strict';
if (process.argv[2] === '--policy-version') process.stdout.write('${POLICY_VERSION}\\n');
else process.stdout.write(process.argv[2] + '=false\\n');
`;

// A map by which nothing needs the browser tests.
const lenientMap = JSON.stringify({
  checks: {
    repo: { by: 'ci', job: 'repository-checks', run: ['npm run check'], about: 'Every change.' },
    'audio-hosted': { by: 'workflow', workflow: '.github/workflows/audio-capture-trial.yml', about: 'The audio suites.' }
  },
  rules: [{ about: 'Everything.', paths: ['**'], needs: ['repo'] }]
});

// A throwaway repository whose first commit has the real classifier and map.
function repository(
  t,
  { classifier = fs.readFileSync(path.join(root, CLASSIFIER), 'utf8'), map = fs.readFileSync(path.join(root, MAP), 'utf8') } = {}
) {
  const dir = temporary(t);
  const env = gitFixtureEnv(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  const repo = {
    dir,
    git,
    write(file, text) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    },
    commit(message) {
      git('add', '--all');
      git('commit', '--quiet', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    classify(env) {
      return runStep(t, 'changes', { cwd: dir, env });
    },
    pullRequest(base, head) {
      return repo.classify({ EVENT_NAME: 'pull_request', BASE_SHA: base, HEAD_SHA: head });
    },
    // The audio workflow's step for the same pull request.
    audio(base, head) {
      return runStep(t, 'audio-changes', { cwd: dir, env: { BASE_SHA: base, HEAD_SHA: head }, text: audioWorkflow });
    },
    // The repository's own package files with a change to one lockfile entry.
    updatePackage(name, version) {
      const lockfile = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
      lockfile.packages[`node_modules/${name}`].version = version;
      repo.write('package-lock.json', JSON.stringify(lockfile));
    }
  };
  git('init', '--quiet', '--initial-branch=main');
  // Rename detection on, as Git's default for git diff, so the test shows the
  // workflow turns it off.
  git('config', 'diff.renames', 'true');
  repo.write('extension/runtime.js', 'console.log("the audio engine");\n'.repeat(20));
  repo.write('README.md', '# Readme\n');
  repo.write('site/index.html', '<p>Site</p>\n');
  for (const file of ['package.json', 'package-lock.json']) repo.write(file, fs.readFileSync(path.join(root, file), 'utf8'));
  if (classifier !== null) repo.write(CLASSIFIER, classifier);
  if (map !== null) repo.write(MAP, map);
  repo.base = repo.commit('Base');
  return repo;
}

describe('CI workflow structure', () => {
  test('runs the repository checks for every change, whatever the classification says', () => {
    const job = jobText('repository-checks');
    assert.doesNotMatch(job, /^\s+if:/m);
    assert.doesNotMatch(job, /^\s+needs:/m);
    assert.match(job, /run: npm run check/);
  });

  test('routes the browser tests and the gate by the same classification outputs', () => {
    assert.match(jobText('classify'), /browser: \$\{\{ steps\.changes\.outputs\.browser \}\}/);
    assert.match(jobText('classify'), /policy: \$\{\{ steps\.changes\.outputs\.policy \}\}/);
    assert.match(jobText('browser-smoke'), /^ {4}if: needs\.classify\.outputs\.browser == 'true'$/m);
    const gate = jobText('required-gate');
    assert.match(gate, /name: Lint, test, and package/);
    assert.match(gate, /if: \$\{\{ always\(\) \}\}/);
    assert.match(gate, /BROWSER_REQUIRED: \$\{\{ needs\.classify\.outputs\.browser \}\}/);
    assert.match(gate, /POLICY: \$\{\{ needs\.classify\.outputs\.policy \}\}/);
    assert.match(gate, /REPOSITORY_RESULT: \$\{\{ needs\.repository-checks\.result \}\}/);
  });

  // Each part of the job has a runner of its own on each system, so a command
  // no part runs would go unnoticed: every part would still pass.
  test('the parts of the browser job run each of its commands once on each system, and test:ui once in each browser', () => {
    const job = jobText('browser-smoke');
    const expected = browserCommands(uiConfig.projects.map(({ name }) => name));
    assert.deepEqual(partCommands(job), expected);
    assert.doesNotMatch(job, /^ {8}exclude:/m);
    // A command that failed has to fail its part, and so the job.
    assert.doesNotMatch(job, /^ {4}continue-on-error:/m);
    for (const step of jobSteps(job).filter((text) => text.includes('npm run test:'))) assert.doesNotMatch(step, /continue-on-error/);

    // A part, a command or a browser left out is found, and so is a command
    // that runs in the wrong part, in every part or in one that isn't there.
    const [, parts] = /^ {8}part: \[(.*)\]$/m.exec(job);
    const conditions = [...new Set(job.match(/^ {8}if: matrix\.part == '[\w-]+'\n(?= {8}(?:env:\n.*\n {8})?run: npm run test:)/gm))];
    assert.equal(conditions.length, parts.split(', ').length);
    const broken = [
      ...parts.split(', ').map((part) => [`[${parts}]`, `[${parts.split(', ').filter((other) => other !== part).join(', ')}]`]),
      ...expected.map((command) => [`        run: ${command}\n`, '        run: true\n']),
      ['--project=firefox', '--project=chromium'],
      ['npm run test:ui -- --project=chromium', 'npm run test:ui'],
      ...conditions.flatMap((condition) => [
        [condition, ''],
        [condition, "        if: matrix.part == 'pages'\n"]
      ])
    ];
    for (const [from, to] of broken) {
      const changed = job.replace(from, to);
      assert.notEqual(changed, job, from);
      assert.notDeepEqual(partCommands(changed), expected, `${from} → ${to}`);
    }
    assert.notDeepEqual(partCommands(job), browserCommands(['chromium', 'firefox', 'webkit']));
  });

  // Firefox plays the website's demo only through a sound device: on Ubuntu
  // its part must start one before the website tests and run the playing
  // tests; only Windows, which has none, may leave them out of Gecko.
  test("the browser job plays the website's demo in Firefox on Ubuntu, through a null sink", () => {
    const job = jobText('browser-smoke');
    assert.match(job, / {8}include:\n {10}- os: ubuntu-latest\n {12}firefox-playback: run\n {10}- os: windows-latest\n {12}firefox-playback: omit\n/);
    assert.equal(job.match(/firefox-playback: /g).length, 2);

    const steps = jobSteps(job);
    const index = (pattern) => {
      const found = steps.findIndex((step) => pattern.test(step));
      assert.notEqual(found, -1, String(pattern));
      return found;
    };
    const sink = steps[index(/- name: Start a PulseAudio null sink/)];
    assert.match(sink, /^ {8}if: runner\.os == 'Linux' && matrix\.part == 'pages-firefox'$/m);
    assert.match(sink, /^ {8}timeout-minutes: \d+$/m);
    assert.match(sink, /pactl load-module module-null-sink sink_name=site_demo/);
    assert.match(sink, /pactl set-default-sink site_demo/);
    const ui = steps[index(/run: npm run test:ui -- --project=firefox$/m)];
    assert.match(ui, /^ {10}SLOWED_REVERB_UI_FIREFOX_PLAYBACK: \$\{\{ matrix\.firefox-playback \}\}$/m);
    assert.match(ui, /^ {8}if: matrix\.part == 'pages-firefox'$/m);
    assert.ok(index(/Start a PulseAudio null sink/) < index(/run: npm run test:ui -- --project=firefox$/m));
    assert.equal(workflow.match(/SLOWED_REVERB_UI_FIREFOX_PLAYBACK/g).length, 1);
  });

  // GitHub's Azure mirror sent the sound server's packages slowly enough to
  // run out of the sink step's time; the job takes them from Ubuntu's own
  // archive, set up before anything is installed with APT.
  test("the browser job takes Ubuntu's packages from Ubuntu's archive before installing any", () => {
    // The first step that uses APT, read from its lines that aren't comments:
    // apt-get itself, or Playwright installing the browser's libraries.
    const usesApt = (step) =>
      step
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .some((line) => /\bapt-get\b|playwright install(?:-deps| [^\n]*--with-deps)/.test(line));
    const order = (job) => {
      const all = jobSteps(job);
      return {
        archive: all.findIndex((step) => /^ {8}run: bash scripts\/ci-package-downloads\.sh$/m.test(step)),
        apt: all.findIndex(usesApt),
        all
      };
    };

    const { archive, apt, all } = order(jobText('browser-smoke'));
    assert.notEqual(archive, -1, 'no step runs scripts/ci-package-downloads.sh');
    assert.notEqual(apt, -1, 'no step uses APT');
    assert.ok(archive < apt, `step ${apt} uses APT before the archive is set up in step ${archive}`);
    assert.match(all[archive], /^ {6}- name: Download Ubuntu packages from Ubuntu's archive$/m);
    assert.match(all[archive], /^ {8}if: runner\.os == 'Linux'$/m);
    assert.match(all[archive], /^ {8}timeout-minutes: \d+$/m);

    // An APT step put first is found, and a commented-out command isn't.
    const early = jobText('browser-smoke').replace(
      /(\n {6}- name: Download Ubuntu packages)/,
      "\n      - name: Install something\n        run: sudo apt-get -q install jq\n$1"
    );
    assert.ok(order(early).apt < order(early).archive);
    assert.equal(usesApt("      - name: A note\n        # sudo apt-get install jq\n        run: echo hi"), false);
  });

  test('keeps read-only permissions and the scripts free of GitHub expressions', () => {
    assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
    assert.doesNotMatch(workflow, /secrets\./);
    assert.doesNotMatch(workflow, /pull_request_target/);
    for (const id of ['changes', 'gate']) assert.doesNotMatch(stepScript(id), /\$\{\{/, id);
    assert.doesNotMatch(stepScript('audio-changes', audioWorkflow), /\$\{\{/);
  });

  test('asks for the policy version the classifier answers', () => {
    const asked = new RegExp(`\\[\\[ "\\$version" != ${POLICY_VERSION} \\]\\]`);
    assert.match(stepScript('changes'), asked);
    assert.match(stepScript('audio-changes', audioWorkflow), asked);
  });
});

describe('CI classification step', () => {
  test('uses the base policy for a PRIVACY.md-only pull request', (t) => {
    const repo = repository(t);
    repo.write('PRIVACY.md', '# Privacy\n');
    const result = repo.pullRequest(repo.base, repo.commit('Privacy'));

    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.outputs, { policy: 'base', browser: 'false' });
  });

  test('a rename lists the removed runtime file, so it still runs the browser tests', (t) => {
    const repo = repository(t);
    repo.git('mv', 'extension/runtime.js', 'docs.md');
    const head = repo.commit('Rename');

    // Git's rename detection would list only the new name.
    assert.equal(repo.git('diff', '--name-only', '-z', `${repo.base}...${head}`), 'docs.md\0');

    const result = repo.pullRequest(repo.base, head);
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.outputs, { policy: 'base', browser: 'true' });
  });

  test('a deleted runtime file runs the browser tests', (t) => {
    const repo = repository(t);
    repo.git('rm', '--quiet', 'extension/runtime.js');
    repo.write('README.md', '# Readme\n\nUpdated.\n');
    const result = repo.pullRequest(repo.base, repo.commit('Delete'));

    assert.deepEqual(result.outputs, { policy: 'base', browser: 'true' });
  });

  test('mixed changes take the highest tier', (t) => {
    const repo = repository(t);
    repo.write('README.md', '# Readme\n\nUpdated.\n');
    repo.write('store-assets/LISTING.md', '# Listing\n');
    repo.write('tests/notes.test.js', '// A test.\n');
    const docsAndTests = repo.commit('Docs and tests');
    assert.deepEqual(repo.pullRequest(repo.base, docsAndTests).outputs, { policy: 'base', browser: 'false' });

    repo.write('extension/runtime.js', 'console.log("changed");\n');
    assert.deepEqual(repo.pullRequest(repo.base, repo.commit('Runtime')).outputs, { policy: 'base', browser: 'true' });
  });

  test(
    'reads paths with spaces and newlines whole',
    { skip: process.platform === 'win32' && 'Windows file names cannot hold newlines' },
    (t) => {
      const repo = repository(t);
      // Split at the newline, this would look like a change to extension/.
      repo.write('tests/odd name\nextension/b.js', 'test file\n');
      const result = repo.pullRequest(repo.base, repo.commit('Odd name'));

      assert.equal(result.status, 0, result.log);
      assert.deepEqual(result.outputs, { policy: 'base', browser: 'false' });
    }
  );

  test('a website change runs the browser tests', (t) => {
    const repo = repository(t);
    repo.write('site/index.html', '<p>New site</p>\n');

    assert.deepEqual(repo.pullRequest(repo.base, repo.commit('Site')).outputs, { policy: 'base', browser: 'true' });
  });

  test('runs everything when the comparison is empty', (t) => {
    const repo = repository(t);
    const result = repo.pullRequest(repo.base, repo.commit('Empty'));

    assert.deepEqual(result.outputs, { policy: 'base', browser: 'true' });
  });

  test("the pull request's own classifier doesn't decide its checks", (t) => {
    const repo = repository(t);
    repo.write(CLASSIFIER, lenientClassifier);
    repo.write('extension/runtime.js', 'console.log("changed");\n');
    const head = repo.commit('Tampered classifier');

    // Run as the head would, the classifier skips the browser tests.
    const headDecision = spawnSync(process.execPath, [path.join(repo.dir, CLASSIFIER), 'browser', repo.base, head], {
      input: 'extension/runtime.js\0',
      encoding: 'utf8'
    });
    assert.equal(headDecision.stdout, 'browser=false\n');

    const result = repo.pullRequest(repo.base, head);
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.outputs, { policy: 'base', browser: 'true' });
  });

  test("the base commit's classifier decides, even when it is the lenient one", (t) => {
    const repo = repository(t, { classifier: lenientClassifier });
    repo.write(CLASSIFIER, fs.readFileSync(path.join(root, CLASSIFIER), 'utf8'));
    repo.write('extension/runtime.js', 'console.log("changed");\n');

    assert.deepEqual(repo.pullRequest(repo.base, repo.commit('Stricter classifier')).outputs, {
      policy: 'base',
      browser: 'false'
    });
  });

  test("the pull request's own map doesn't decide its checks", (t) => {
    const repo = repository(t);
    repo.write(MAP, lenientMap);
    repo.write('extension/runtime.js', 'console.log("changed");\n');
    const head = repo.commit('Tampered map');

    // Run as the head would, with its own map, the classifier skips the
    // browser tests.
    const headDecision = spawnSync(process.execPath, [path.join(repo.dir, CLASSIFIER), 'browser', repo.base, head], {
      input: `extension/runtime.js\0${MAP}\0`,
      encoding: 'utf8'
    });
    assert.equal(headDecision.stdout, 'browser=false\n');

    const result = repo.pullRequest(repo.base, head);
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.outputs, { policy: 'base', browser: 'true' });

    // The map's change alone runs them too.
    repo.git('checkout', '--quiet', repo.base, '--', 'extension/runtime.js');
    assert.deepEqual(repo.pullRequest(repo.base, repo.commit('Only the map')).outputs, { policy: 'base', browser: 'true' });
  });

  test("the base commit's map decides, even when it is the lenient one", (t) => {
    const repo = repository(t, { map: lenientMap });
    repo.write(MAP, fs.readFileSync(path.join(root, MAP), 'utf8'));
    repo.write('extension/runtime.js', 'console.log("changed");\n');

    assert.deepEqual(repo.pullRequest(repo.base, repo.commit('Stricter map')).outputs, {
      policy: 'base',
      browser: 'false'
    });
  });

  test('runs everything when the base has the classifier but no map', (t) => {
    const repo = repository(t, { map: null });
    repo.write('PRIVACY.md', '# Privacy\n');
    const result = repo.pullRequest(repo.base, repo.commit('Privacy'));

    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.outputs, { policy: 'none', browser: 'true' });
    assert.match(result.log, /The baseline has no checks\.json, so every check runs/);
  });

  test("fails when the base's map can't be read whole", (t) => {
    for (const map of ['{', '{"checks": {}, "rules": []}', lenientMap.replace('"**"', '"!**"')]) {
      const repo = repository(t, { map });
      repo.write('PRIVACY.md', '# Privacy\n');
      const result = repo.pullRequest(repo.base, repo.commit('Privacy'));

      assert.notEqual(result.status, 0, map);
      assert.deepEqual(result.outputs, {}, map);
    }
  });

  test('runs everything when the base has no classifier or one without a policy version', (t) => {
    for (const classifier of [null, legacyClassifier]) {
      const repo = repository(t, { classifier });
      repo.write('PRIVACY.md', '# Privacy\n');
      const result = repo.pullRequest(repo.base, repo.commit('Privacy'));

      assert.equal(result.status, 0, result.log);
      assert.deepEqual(result.outputs, { policy: 'none', browser: 'true' }, String(classifier));
      assert.match(result.log, /every check runs/);
    }
  });

  test('fails when the base classifier fails or prints something unexpected', (t) => {
    const versioned = (body) => `'use strict';
if (process.argv[2] === '--policy-version') process.stdout.write('${POLICY_VERSION}\\n');
else ${body}
`;
    for (const classifier of [
      versioned("process.stdout.write('browser=maybe\\n');"),
      versioned("process.stdout.write('browser=false\\nbrowser=true\\n');"),
      versioned("process.stdout.write('');"),
      versioned('process.exit(1);'),
      "'use strict';\nprocess.exit(3);\n"
    ]) {
      const repo = repository(t, { classifier });
      repo.write('PRIVACY.md', '# Privacy\n');
      const result = repo.pullRequest(repo.base, repo.commit('Privacy'));

      assert.notEqual(result.status, 0, classifier);
      assert.deepEqual(result.outputs, {}, classifier);
    }
  });

  test('fails on whitespace errors', (t) => {
    const repo = repository(t);
    repo.write('README.md', '# Readme   \n');
    const result = repo.pullRequest(repo.base, repo.commit('Trailing spaces'));

    assert.notEqual(result.status, 0);
    assert.deepEqual(result.outputs, {});
  });

  test('pushes use the policy from before the push, or run everything without one', (t) => {
    const repo = repository(t);
    repo.write('PRIVACY.md', '# Privacy\n');
    const head = repo.commit('Privacy');

    assert.deepEqual(repo.classify({ EVENT_NAME: 'push', BEFORE_SHA: repo.base, HEAD_SHA: head }).outputs, {
      policy: 'base',
      browser: 'false'
    });
    assert.deepEqual(repo.classify({ EVENT_NAME: 'push', BEFORE_SHA: '0'.repeat(40), HEAD_SHA: head }).outputs, {
      policy: 'none',
      browser: 'true'
    });
  });

  test("a push doesn't repeat the browser tests its pull request ran, unless it changes the caches", (t) => {
    const repo = repository(t);
    const push = (before, head) => repo.classify({ EVENT_NAME: 'push', BEFORE_SHA: before, HEAD_SHA: head });
    repo.write('extension/runtime.js', 'console.log("changed");\n');
    const runtime = repo.commit('Runtime');
    const result = push(repo.base, runtime);
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.outputs, { policy: 'merged', browser: 'false' });
    assert.match(result.log, /The pull request ran the browser tests on these files/);
    // The pull request itself runs them.
    assert.deepEqual(repo.pullRequest(repo.base, runtime).outputs, { policy: 'base', browser: 'true' });

    // main's caches are named after the lockfile, and this workflow decides
    // what is in them.
    let before = runtime;
    for (const file of ['package-lock.json', '.github/workflows/ci.yml']) {
      repo.write(file, '{}\n');
      const head = repo.commit(file);
      assert.deepEqual(push(before, head).outputs, { policy: 'base', browser: 'true' }, file);
      before = head;
    }
    // Also a lockfile's change its pull request didn't need them for.
    repo.updatePackage('eslint', '1.0.0');
    before = repo.commit('A lockfile that reads');
    repo.updatePackage('eslint', '99.0.0');
    const tool = repo.commit('Update a tool');
    assert.deepEqual(repo.pullRequest(before, tool).outputs, { policy: 'base', browser: 'false' });
    assert.deepEqual(push(before, tool).outputs, { policy: 'base', browser: 'true' });

    // Without a policy to read, a push still runs everything.
    const bare = repository(t, { classifier: null });
    bare.write('extension/runtime.js', 'console.log("changed");\n');
    const outputs = bare.classify({ EVENT_NAME: 'push', BEFORE_SHA: bare.base, HEAD_SHA: bare.commit('Runtime') }).outputs;
    assert.deepEqual(outputs, { policy: 'none', browser: 'true' });
  });

  test('manual runs run everything and other events fail', (t) => {
    const repo = repository(t);
    assert.deepEqual(repo.classify({ EVENT_NAME: 'workflow_dispatch', HEAD_SHA: repo.base }).outputs, {
      policy: 'manual',
      browser: 'true'
    });

    const other = repo.classify({ EVENT_NAME: 'schedule', HEAD_SHA: repo.base });
    assert.notEqual(other.status, 0);
    assert.deepEqual(other.outputs, {});
  });
});

describe('a pull request that changes the package files', () => {
  // What CI and the audio workflow each decide.
  const decide = (repo, base, head) => {
    const [ci, audio] = [repo.pullRequest(base, head), repo.audio(base, head)];
    assert.equal(ci.status, 0, ci.log);
    assert.equal(audio.status, 0, audio.log);
    return { ...ci.outputs, ...audio.outputs, log: ci.log + audio.log };
  };
  const decided = (repo, base, head, expected) => {
    const { log, ...outputs } = decide(repo, base, head);
    assert.deepEqual(outputs, { policy: 'base', ...expected }, log);
    return log;
  };
  const NEITHER = { browser: 'false', audio: 'false' };
  const BOTH = { browser: 'true', audio: 'true' };

  test("runs neither suite for a tool's update, and says so", (t) => {
    const repo = repository(t);
    repo.updatePackage('eslint', '99.0.0');
    const log = decided(repo, repo.base, repo.commit('Update a tool'), NEITHER);
    assert.match(log, /^::notice::The audio suites aren't needed: nothing they load or run changed\.$/m);
    // With a file that needs a suite beside it, that suite runs.
    repo.write('site/index.html', '<p>New site</p>\n');
    decided(repo, repo.base, repo.commit('And the site'), { browser: 'true', audio: 'false' });
    repo.write('extension/content.js', 'changed();\n');
    decided(repo, repo.base, repo.commit('And the extension'), BOTH);
  });

  test('runs both for a package they load', (t) => {
    const repo = repository(t);
    repo.updatePackage('playwright-core', '99.0.0');
    decided(repo, repo.base, repo.commit('Update Playwright'), BOTH);
  });

  test("compares with where the branch left main, not with what main has since", (t) => {
    const repo = repository(t);
    repo.updatePackage('eslint', '99.0.0');
    const head = repo.commit('Update a tool');
    repo.git('switch', '--quiet', '--detach', repo.base);
    repo.updatePackage('ws', '99.0.0');
    decided(repo, repo.commit('Later on main'), head, NEITHER);
  });

  test('runs both when either file is gone, new, or not one it can read', (t) => {
    for (const file of ['package.json', 'package-lock.json']) {
      const repo = repository(t);
      repo.git('rm', '--quiet', file);
      const without = repo.commit('Remove it');
      assert.match(decided(repo, repo.base, without, BOTH), /Can't tell what the change to the packages reaches/);
      repo.git('checkout', '--quiet', repo.base, '--', file);
      decided(repo, without, repo.commit('Add it'), BOTH);
      // tests/ci-changes.test.js has the other ways a file can be odd.
      repo.write(file, '{');
      decided(repo, repo.base, repo.commit('Break it'), BOTH);
    }
  });

  test("the pull request's own classifier and map don't decide", (t) => {
    const repo = repository(t);
    repo.write(CLASSIFIER, lenientClassifier);
    repo.write(MAP, lenientMap);
    repo.updatePackage('ws', '99.0.0');
    decided(repo, repo.base, repo.commit('Tampered policy'), BOTH);
  });
});

describe("the audio workflow's classification step", () => {
  const change = (t, options) => {
    const repo = repository(t, options);
    repo.updatePackage('eslint', '99.0.0');
    return [repo, repo.commit('Update a tool')];
  };

  test('runs the suites when the base has a policy in another format', (t) => {
    const older = `'use strict';\nprocess.stdout.write(process.argv[2] === '--policy-version' ? '3\\n' : 'browser=false\\n');\n`;
    const [repo, head] = change(t, { classifier: older });
    const result = repo.audio(repo.base, head);
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.outputs, { audio: 'true' });
    assert.match(result.log, /another format, so the audio suites run/);
  });

  // The suites' own condition runs them after a failure here
  // (tests/audio-workflow.test.js).
  test('fails, and decides nothing, without a base commit or a policy it can read', (t) => {
    const [whole, head] = change(t);
    for (const base of ['', '0'.repeat(40)]) {
      const result = whole.audio(base, head);
      assert.notEqual(result.status, 0, base);
      assert.deepEqual(result.outputs, {}, base);
    }
    const versioned = (body) => `if (process.argv[2] === '--policy-version') process.stdout.write('${POLICY_VERSION}\\n');\nelse ${body}\n`;
    for (const options of [
      { classifier: null },
      { map: null },
      { map: lenientMap.replace('audio-hosted', 'audio-other') },
      { classifier: versioned('process.exit(1);') },
      { classifier: versioned("process.stdout.write('browser=false\\n');") }
    ]) {
      const [repo, changed] = change(t, options);
      const result = repo.audio(repo.base, changed);
      assert.notEqual(result.status, 0, JSON.stringify(options));
      assert.deepEqual(result.outputs, {}, JSON.stringify(options));
    }
  });
});

describe('CI required gate', () => {
  const passing = {
    CLASSIFY_RESULT: 'success',
    REPOSITORY_RESULT: 'success',
    POLICY: 'base',
    BROWSER_REQUIRED: 'false',
    BROWSER_RESULT: 'skipped',
    EVENT_NAME: 'pull_request'
  };
  const gate = (t, changes) => runStep(t, 'gate', { env: { ...passing, ...changes } });

  test('passes when the base policy skipped the browser tests and everything else passed', (t) => {
    const result = gate(t, {});
    assert.equal(result.status, 0, result.log);
  });

  test('passes when the required browser tests passed', (t) => {
    for (const POLICY of ['base', 'none', 'manual']) {
      const result = gate(t, { POLICY, BROWSER_REQUIRED: 'true', BROWSER_RESULT: 'success' });
      assert.equal(result.status, 0, `${POLICY}: ${result.log}`);
    }
  });

  test("counts on a pull request's browser tests only for a push", (t) => {
    const merged = { POLICY: 'merged', BROWSER_REQUIRED: 'false', BROWSER_RESULT: 'skipped' };
    assert.equal(gate(t, { ...merged, EVENT_NAME: 'push' }).status, 0);
    for (const EVENT_NAME of ['pull_request', 'workflow_dispatch', '']) {
      assert.notEqual(gate(t, { ...merged, EVENT_NAME }).status, 0, EVENT_NAME);
    }
    assert.notEqual(gate(t, { ...merged, EVENT_NAME: 'push', BROWSER_RESULT: 'failure' }).status, 0);
  });

  test('fails unless the classification and the repository checks succeeded', (t) => {
    for (const result of ['failure', 'cancelled', 'skipped', '']) {
      assert.notEqual(gate(t, { CLASSIFY_RESULT: result }).status, 0, `classify ${result}`);
      assert.notEqual(gate(t, { REPOSITORY_RESULT: result }).status, 0, `repository checks ${result}`);
    }
  });

  test('fails when required browser tests did not pass', (t) => {
    for (const BROWSER_RESULT of ['failure', 'cancelled', 'skipped', '']) {
      assert.notEqual(gate(t, { BROWSER_REQUIRED: 'true', BROWSER_RESULT }).status, 0, BROWSER_RESULT);
    }
  });

  test('fails on missing, malformed or conflicting classification outputs', (t) => {
    for (const changes of [
      { BROWSER_REQUIRED: '' },
      { BROWSER_REQUIRED: 'TRUE' },
      { BROWSER_REQUIRED: 'no' },
      { BROWSER_REQUIRED: 'false ' },
      { POLICY: '' },
      { POLICY: 'head' },
      { POLICY: 'none' },
      { POLICY: 'manual' },
      { BROWSER_RESULT: 'success' }
    ]) {
      assert.notEqual(gate(t, changes).status, 0, JSON.stringify(changes));
    }
  });

  test('a documentation-only change still needs its repository checks to pass', (t) => {
    const repo = repository(t);
    repo.write('PRIVACY.md', '# Privacy\n');
    const { outputs } = repo.pullRequest(repo.base, repo.commit('Privacy'));
    const decided = { POLICY: outputs.policy, BROWSER_REQUIRED: outputs.browser, BROWSER_RESULT: 'skipped' };

    assert.equal(gate(t, decided).status, 0);
    assert.notEqual(gate(t, { ...decided, REPOSITORY_RESULT: 'skipped' }).status, 0);
    assert.notEqual(gate(t, { ...decided, REPOSITORY_RESULT: 'failure' }).status, 0);
  });
});
