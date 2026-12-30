'use strict';

// Decides whether a change needs the browser smoke tests or the hosted audio
// suites, from the map of which checks a change needs (checks.json). CI
// always runs the repository checks; this only says whether one of those two
// may be skipped.
//
//   node scripts/classify-ci-changes.js <browser|audio> [<before> <after>]
//
// Reads the changed paths, NUL-separated, on standard input (git diff
// --no-renames --name-only -z, so a rename lists the old path as well as the
// new one) and prints "browser=true" or "browser=false", or the same for
// audio. With the two commits it also reads package.json and
// package-lock.json in both, from the repository it is run in, and leaves a
// change to them out when it can't reach the suite. Without them, or when it
// can't tell, a change to either file runs the suite.
//
// CI runs the copies of this file and of the map from the pull request's
// base commit, not the ones in the pull request, so a change can't choose
// its own checks. It first asks this file's copy for its policy version
// (--policy-version); a base commit without this file or the map, or with a
// copy that doesn't answer POLICY_VERSION, has no policy CI can read, so CI
// runs everything. The copies run alone from a temporary folder laid out
// like the repository (this file in scripts/, the map above it), so this
// file can't require other repository files.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const POLICY_VERSION = '4';
const MAP_FILE = path.join(__dirname, '..', 'checks.json');

// The CI job this file decides. The map names the job of each check CI runs.
const BROWSER_JOB = 'browser-smoke';
// The check the audio workflow runs.
const AUDIO_CHECK = 'audio-hosted';

const PACKAGE_FILES = ['package.json', 'package-lock.json'];
const LOCKFILE_VERSION = 3;
// The packages the two suites' own files load, and the package commands
// their jobs run. tests/checks-map.test.js keeps both equal to what the
// suites and the workflows really use.
const LOADED = ['@playwright/test', 'puppeteer-core'];
const COMMANDS = {
  browser: ['test:e2e', 'test:firefox', 'test:ui'],
  audio: ['test:audio:chromium', 'test:audio:firefox', 'test:audio-trial:chromium', 'test:audio-trial:firefox']
};

const WHO = ['ci', 'workflow', 'hand'];

// Everything the map may say. A key outside these is refused, so a
// misspelled one isn't silently left out.
const MAP_KEYS = ['about', 'checks', 'rules'];
const CHECK_KEYS = ['by', 'job', 'workflow', 'run', 'when', 'steps', 'about'];
const RULE_KEYS = ['about', 'paths', 'needs'];

// A pattern is a path, with * for part of one name, ** for anything, and
// **/ for any folders, none included. GitHub's path filters read these the
// same way; nothing else they allow (?, !, [], {}) is read here.
function patternRegExp(pattern) {
  if (typeof pattern !== 'string' || !/^[\w.*/-]+$/.test(pattern) || /\*{3}|^\/|\/$|\/\/|(^|\/)\.\.?(\/|$)/.test(pattern)) {
    throw new Error(`checks.json: "${pattern}" is not a pattern this map reads`);
  }
  const source = pattern
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(/[.\\+?^${}()|[\]]/g, '\\$&');
    })
    .join('');
  // Git allows any character in a path, a newline included.
  return new RegExp(`^${source}$`, 's');
}

function fail(message) {
  throw new Error(`checks.json: ${message}`);
}

function isText(value) {
  return typeof value === 'string' && value !== '';
}

function isStrings(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isText);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The first of an object's keys the map doesn't read, if any.
function unread(object, known) {
  return Object.keys(object).find((key) => !known.includes(key));
}

// The map, checked, with each rule's patterns ready to match. A map this
// file can't read whole decides nothing: it throws instead.
function readMap(source = fs.readFileSync(MAP_FILE, 'utf8')) {
  const map = JSON.parse(source);
  if (!isObject(map)) fail('is not an object');
  if (unread(map, MAP_KEYS)) fail(`has "${unread(map, MAP_KEYS)}", which this map doesn't read`);
  const { checks, rules } = map;
  if (!isObject(checks) || Object.keys(checks).length === 0) fail('has no checks');
  for (const [name, check] of Object.entries(checks)) {
    if (!isObject(check) || !WHO.includes(check.by)) fail(`check "${name}" doesn't say who runs it (${WHO.join(', ')})`);
    if (unread(check, CHECK_KEYS)) fail(`check "${name}" has "${unread(check, CHECK_KEYS)}", which this map doesn't read`);
    if (!isText(check.about)) fail(`check "${name}" has no description`);
    if (check.run !== undefined && !isStrings(check.run)) fail(`check "${name}" has commands that aren't text`);
    for (const key of ['job', 'workflow', 'when', 'steps']) {
      if (check[key] !== undefined && !isText(check[key])) fail(`check "${name}" has a "${key}" that isn't text`);
    }
    // What each kind of check has to say, and what only its kind may.
    if ((check.by === 'ci') !== (check.job !== undefined)) fail(`check "${name}" needs a CI job if, and only if, CI runs it`);
    if ((check.by === 'workflow') !== (check.workflow !== undefined)) {
      fail(`check "${name}" needs a workflow if, and only if, a workflow of its own runs it`);
    }
    if (check.by === 'ci' && check.run === undefined) fail(`check "${name}" has no commands for CI to run`);
    if (check.by === 'hand' && check.run === undefined && check.when === undefined) {
      fail(`check "${name}" is done by hand, so it needs commands or a condition`);
    }
    if (check.steps !== undefined && check.when === undefined) fail(`check "${name}" has steps but no condition to do them under`);
  }
  if (!Array.isArray(rules) || rules.length === 0) fail('has no rules');
  const seen = new Set();
  const read = rules.map((rule, index) => {
    const where = `rule ${index + 1}`;
    if (!isObject(rule)) fail(`${where} is not an object`);
    if (unread(rule, RULE_KEYS)) fail(`${where} has "${unread(rule, RULE_KEYS)}", which this map doesn't read`);
    if (!isText(rule.about)) fail(`${where} has no description`);
    if (!isStrings(rule.paths)) fail(`${where} has no paths`);
    if (!isStrings(rule.needs)) fail(`${where} has no checks`);
    for (const name of rule.needs) {
      if (!Object.hasOwn(checks, name)) fail(`${where} needs "${name}", which is not a check`);
    }
    if (new Set(rule.needs).size !== rule.needs.length) fail(`${where} names a check twice`);
    for (const pattern of rule.paths) {
      if (seen.has(pattern)) fail(`"${pattern}" is in two rules, and only the first would count`);
      seen.add(pattern);
    }
    return { about: rule.about, paths: rule.paths, needs: rule.needs, matchers: rule.paths.map(patternRegExp) };
  });
  return { checks, rules: read };
}

// The first rule that matches a path, or null.
function ruleFor(map, file) {
  return map.rules.find((rule) => rule.matchers.some((matcher) => matcher.test(file))) ?? null;
}

// The checks a path needs: its rule's, or every check CI decides for a path
// no rule matches.
function checksFor(map, file) {
  const rule = ruleFor(map, file);
  if (rule) return rule.needs;
  return Object.keys(map.checks).filter((name) => map.checks[name].by === 'ci');
}

// Where Node.js finds a package from another one's folder: that one's own
// copy before one further up. Null when it isn't installed.
function installedAt(installed, from, name) {
  for (let folder = from; ; folder = folder.slice(0, Math.max(0, folder.lastIndexOf('node_modules/') - 1))) {
    const key = `${folder && `${folder}/`}node_modules/${name}`;
    if (Object.hasOwn(installed, key)) return key;
    if (folder === '') return null;
  }
}

// The packages the suites load and all that those install, as the lockfile
// has them. An optional one that isn't installed is passed over; a change
// that installs it makes the two versions differ.
function packagesLoaded(installed) {
  const found = {};
  const queue = LOADED.map((name) => ({ from: '', name, needed: true }));
  for (const { from, name, needed } of queue) {
    const key = installedAt(installed, from, name);
    if (key === null && needed) throw new Error(`package-lock.json doesn't have ${name}`);
    if (key === null || Object.hasOwn(found, key)) continue;
    found[key] = installed[key];
    for (const list of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const next of Object.keys(installed[key][list] ?? {})) queue.push({ from: key, name: next, needed: list === 'dependencies' });
    }
  }
  return found;
}

// The commands every package puts in node_modules/.bin, which npm run looks
// in before the system's own: one named node or playwright would replace
// what the suites run with.
function commandsInstalled(installed) {
  return Object.entries(installed)
    .filter(([key]) => key.lastIndexOf('node_modules/') === 0)
    .flatMap(([key, { bin }]) => Object.keys(bin ?? {}).map((name) => `${name} from ${key}`));
}

// These package commands and the ones they run, with what npm runs before
// and after each.
function scriptsRun(scripts, names) {
  const found = {};
  const add = (name) => {
    if (Object.hasOwn(found, name) || !Object.hasOwn(scripts, name)) return;
    found[name] = scripts[name];
    for (const [, next] of scripts[name].matchAll(/\bnpm run ([\w:-]+)/g)) addAll(next);
  };
  const addAll = (name) => [`pre${name}`, name, `post${name}`].forEach(add);
  names.forEach(addAll);
  return found;
}

// What package.json and the lockfile's copy of it say, with only the names
// of the tools the suites don't load: their versions can change.
function withoutToolVersions({ devDependencies, ...rest }) {
  return { ...rest, tools: Object.entries(devDependencies).map(([name, version]) => (LOADED.includes(name) ? `${name}@${version}` : name)) };
}

// The part of package.json and package-lock.json a suite's result can depend
// on. Only what is known to be out of its reach is left out: the packages
// its own don't install, the tools' versions, and the commands its job
// doesn't run. It throws on a file it can't read whole.
function partFor(suite, { manifest, lockfile }) {
  if (lockfile.lockfileVersion !== LOCKFILE_VERSION) {
    throw new Error(`package-lock.json has lockfileVersion ${lockfile.lockfileVersion}, not ${LOCKFILE_VERSION}`);
  }
  const { scripts, ...rest } = manifest;
  const { packages, ...about } = lockfile;
  const { '': root, ...installed } = packages;
  return {
    manifest: withoutToolVersions(rest),
    lockfile: { ...about, root: withoutToolVersions(root) },
    scripts: scriptsRun(scripts, COMMANDS[suite]),
    packages: packagesLoaded(installed),
    commands: commandsInstalled(installed)
  };
}

// Whether a change to the package files can reach a suite. `read` gives
// both files, parsed, as they are in a commit. When it can't tell, it says
// why and that the change can.
function packagesReach(suite, commits, { read = packageFiles, say = (text) => process.stderr.write(text) } = {}) {
  if (commits === null) return true;
  try {
    const [before, after] = commits.map((commit) => partFor(suite, read(commit)));
    return !isDeepStrictEqual(before, after);
  } catch (error) {
    say(`Can't tell what the change to the packages reaches (${String(error.message).split('\n')[0]}), so the ${suite} suites run.\n`);
    return true;
  }
}

function packageFiles(commit) {
  const [manifest, lockfile] = PACKAGE_FILES.map((file) =>
    JSON.parse(execFileSync('git', ['show', `${commit}:${file}`], { encoding: 'utf8', maxBuffer: 2 ** 26, stdio: ['ignore', 'pipe', 'pipe'] }))
  );
  return { manifest, lockfile };
}

// Whether a change to these files needs a suite. An empty list means the
// comparison found nothing, which shouldn't happen for a real change, so it
// runs everything too, as a path no rule matches does.
function classifyFiles(files, map = readMap(), { suite = 'browser', commits = null } = {}) {
  if (suite === 'audio' && !Object.hasOwn(map.checks, AUDIO_CHECK)) fail(`has no check "${AUDIO_CHECK}"`);
  const decides = (name) => (suite === 'audio' ? name === AUDIO_CHECK : map.checks[name].job === BROWSER_JOB);
  const needs = (file) => ruleFor(map, file) === null || checksFor(map, file).some(decides);
  const needing = files.filter(needs);
  const packagesOnly = needing.length > 0 && needing.every((file) => PACKAGE_FILES.includes(file));
  return { [suite]: files.length === 0 || (packagesOnly ? packagesReach(suite, commits) : needing.length > 0) };
}

function parsePaths(input) {
  return input.split('\0').filter(Boolean);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--policy-version') {
    process.stdout.write(`${POLICY_VERSION}\n`);
  } else if (Object.hasOwn(COMMANDS, args[0] ?? '') && (args.length === 1 || args.length === 3)) {
    const [suite, ...commits] = args;
    const decision = classifyFiles(parsePaths(fs.readFileSync(0, 'utf8')), readMap(), { suite, commits: commits.length > 0 ? commits : null });
    process.stdout.write(`${suite}=${decision[suite]}\n`);
  } else {
    process.stderr.write(`Unexpected arguments: ${args.join(' ')}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  BROWSER_JOB,
  COMMANDS,
  LOADED,
  POLICY_VERSION,
  checksFor,
  classifyFiles,
  packagesReach,
  parsePaths,
  patternRegExp,
  readMap,
  ruleFor,
  scriptsRun
};
