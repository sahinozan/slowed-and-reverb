'use strict';

// The audible defects this project has fixed, put back into disposable
// copies of the build for the audio regression suite's controls (README.md
// in this folder). Each control runs the check that should catch its
// defect and must fail with the problems listed, and with no problem of
// the clock or the recorder, so the check is shown to hear the defect and
// not to fail for some other reason.
//
// The engines have changed since, and the old files don't run with today's
// content scripts (they report no version, so today's extension keeps them
// off), so most defects are put back narrowly in today's code:
//   exact: the old lines themselves, in place of the lines that fixed them;
//   narrow: today's code changed to behave as the old code did, in the
//     way that was heard;
//   surrogate: a change that causes the same symptom by a different route,
//     because the old route no longer exists.
// `browsers` lists where the defect was heard; a control runs only there.
// `sites` lists the engines it was put back into, each checked on its own.
// `changes` picks the changes of settings a `transitions` control makes
// (CHANGES in regression.js), so it doesn't sit through the rest of them.
// `keptMs` is how long a copy keeps a reverb that isn't used.
// `expect` lists the problems it must cause in each of them ({ code,
// during }: the problem's message names the action or steady stretch where
// it was heard, or one of a list of them).
//
// Not here: the limiter turning loud, bright music down in Firefox (its
// compressor reacts to treble as if it were louder than it is). The suite's
// song is two quiet low tones, which can't set that off, and a song that
// could would be loud treble played aloud in Firefox. Its check and control
// are in e2e/ui/limiter.spec.js, which renders the limiter without sound.

const both = ['chromium', 'firefox'];

// Today's engines, changed to set every value straight away and change the
// player at once, as before 02ef174.
function straightChanges(file, smoothTo, now) {
  return [
    {
      file,
      find: `function smoothTo(${smoothTo}) {`,
      replace: `function smoothTo(${smoothTo}) {\n    param.cancelScheduledValues(0);\n    param.setValueAtTime(value, ${now});\n    return;`,
      label: 'every setting jumps straight to its new value'
    },
    {
      file,
      find: 'function playbackClicks(media, speed, keepPitch) {',
      replace: 'function playbackClicks(media, speed, keepPitch) {\n    return false;',
      label: 'the player changes at once, without fading the output out'
    },
    {
      file,
      find: 'const CAPTURE_SILENCE_SECONDS = FIREFOX ? 0.25 : 0;',
      replace: 'const CAPTURE_SILENCE_SECONDS = 0;',
      label: 'no silence while a player is first routed in'
    }
  ];
}

function startFromNow(file) {
  return {
    file,
    find: 'const value = pathValue(path, start);\n    param.cancelScheduledValues(start);\n    param.linearRampToValueAtTime(value, start);',
    replace: 'const value = param.value;\n    param.cancelScheduledValues(start);\n    param.setValueAtTime(value, start);',
    label: "a change starts from the setting's value now, as before 3fbb1c3"
  };
}

// The controls for the reverb needn't sit through the 10 s the engines keep
// it for (`keptMs` in an entry, for the check to wait as long).
const SHORT_KEPT_MS = 1000;

function keptShorter(file) {
  return {
    file,
    find: 'const BRANCH_KEPT_MS = 10000;',
    replace: `const BRANCH_KEPT_MS = ${SHORT_KEPT_MS};`,
    label: 'an unused reverb is let go sooner, to make the control shorter'
  };
}

const HISTORY = [
  {
    id: '02ef174',
    commit: '02ef174',
    defect: 'Clicks when the effect or its settings change: values set straight away, and the player changed while it could be heard',
    kind: 'narrow',
    browsers: both,
    check: 'transitions',
    changes: ['overlapping changes', 'turn off', 'turn on'],
    sites: ['youtube', 'spotify'],
    mutations: [
      ...straightChanges('youtube-main.js', 'param, value', 'audioContext.currentTime'),
      ...straightChanges('spotify-main.js', 'context, param, value', 'context.currentTime')
    ],
    // A value set straight away clicks as loudly as the wave is far from 0
    // at that instant, so one change can come out small: in 23 Chromium
    // runs, keeping the pitch clicked at as little as 0.061 and once not at
    // all. Turning the effect off is one such change too: in 13 runs of
    // both browsers at 4c8f568 (52 recordings), it clicked at as little as
    // 0.136, and once, in Firefox on YouTube, not at all, because the
    // switch fell where the wave crossed 0 (a step of 0.023). Turning it
    // on clicked at 0.227 or more, and the overlapping changes, eight of
    // them, 4 to 8 times every time, at 0.49 or more. So this asks for the
    // overlapping changes and for either end of turning the effect off and
    // on, not both.
    expect: [
      { code: 'click', during: 'during overlapping changes' },
      { code: 'click', during: ['during turn off', 'during turn on'] }
    ]
  },
  {
    // Not a defect from the past: the control for the rule that Firefox's
    // player may change speed at once only while it stays on one side of
    // normal speed, or, with the pitch kept, goes from one side to the
    // other. With the rule widened to every change of speed, the changes
    // across normal speed with the pitch following are made while they can
    // be heard.
    id: 'speed-across-normal',
    commit: null,
    defect: "A click in Firefox when the speed changes from one side of normal speed to the other: the player changed while it could be heard",
    kind: 'surrogate',
    note: 'Never shipped. It is what the engines would do if every change of speed were made at once, as the changes away from normal speed are.',
    browsers: ['firefox'],
    check: 'transitions',
    changes: ['speed 1.1, across normal speed', 'speed 1, landing beside normal speed from above', 'speed 0.9, back across normal speed'],
    sites: ['youtube', 'spotify'],
    mutations: [
      {
        file: 'youtube-main.js',
        find: 'if (!FIREFOX) return false;',
        replace: 'return false;',
        label: 'every change of speed is made at once'
      },
      {
        file: 'spotify-main.js',
        find: 'if (!FIREFOX) return false;',
        replace: 'return false;',
        label: 'every change of speed is made at once'
      }
    ],
    // In 90 changes to, from or across normal speed with no fade, in
    // Firefox 159 and 160, 89 were over the click threshold and one, from
    // 0.8 to normal speed, was at 0.036. Every change from one side to the
    // other was at 0.53 or more, so the control asks for those.
    expect: [{ code: 'click', during: ['during speed 1.1, across normal speed', 'during speed 0.9, back across normal speed'] }]
  },
  {
    // The silent gap Firefox had whenever the speed landed on normal speed,
    // until the engines began to land just beside it (issue #173). Put back
    // by giving the player normal speed itself: the engines then go silent
    // for the change, as they must for a change to normal speed, where the
    // check allows no silence.
    id: 'speed-onto-normal',
    commit: null,
    defect: 'A silent gap in Firefox when the speed lands on normal speed: the player was given normal speed itself, which it clicks at, so the engines went silent around the change',
    kind: 'narrow',
    note: 'In every version before the engines landed beside normal speed. No commit is named because this control came with the fix.',
    browsers: ['firefox'],
    check: 'transitions',
    changes: ['speed 1, landing beside normal speed'],
    sites: ['youtube', 'spotify'],
    mutations: [
      {
        file: 'youtube-main.js',
        find: 'if (!FIREFOX || speedSide(speed) !== 0) return speed;',
        replace: 'return speed;',
        label: 'normal speed is given to the player as it is'
      },
      {
        file: 'spotify-main.js',
        find: 'if (!FIREFOX || speedSide(speed) !== 0) return speed;',
        replace: 'return speed;',
        label: 'normal speed is given to the player as it is'
      }
    ],
    expect: [{ code: 'gap', during: 'during speed 1, landing beside normal speed' }]
  },
  {
    // Turning the extension off puts the player back after a short wait,
    // once the output has faded out. A player that started in that wait
    // ran the engine again, which dropped the waiting change, and the page
    // was left with the effect's speed. Chromium isn't here: with the pitch
    // mode unchanged its player doesn't click at a change of speed, so the
    // engine puts it back at once and nothing waits.
    id: 'off-while-starting',
    commit: null,
    defect: "After the extension was turned off, YouTube kept the effect's speed when a player started in the moment before the engine put it back",
    kind: 'exact',
    note: 'In every version from 02ef174, which made the player change wait for the output to fade out, until the change that added this control, which names no commit for that reason. The line that dropped the waiting change is put back.',
    browsers: ['firefox'],
    check: 'turning the extension off as a player starts',
    sites: ['youtube'],
    mutations: [
      {
        file: 'youtube-main.js',
        find: '        // (changePlayback).\n        setPipelineEnabled(pipeline, false);',
        replace: '        cancelPendingPlayback(pipeline);\n        setPipelineEnabled(pipeline, false);',
        label: 'a player that starts drops the change that puts the player back'
      }
    ],
    expect: [{ code: 'not-restored', during: 'turn the extension off' }]
  },
  {
    id: '3fbb1c3',
    commit: '3fbb1c3',
    defect: 'Jumps when changes overlap: a change started from where the setting was 20 ms before it began',
    kind: 'exact',
    note: 'The first of its two fixes; the silence deadline it also fixed is left as it is today.',
    browsers: both,
    check: 'transitions',
    changes: ['overlapping changes'],
    sites: ['youtube', 'spotify'],
    mutations: [startFromNow('youtube-main.js'), startFromNow('spotify-main.js')],
    expect: [{ code: 'click', during: 'during overlapping changes' }]
  },
  {
    // Not a defect from the past: the control for feeding the reverb only
    // while it is in use. With reverb at 0 it is out of the graph, and one
    // that didn't come back when it is turned up would leave the song dry
    // with nothing else wrong.
    id: 'reverb-stays-out',
    commit: null,
    defect: 'No reverb when it is turned up from 0 during a song, or when the effect is turned back on: it was never put back into the graph',
    kind: 'surrogate',
    note: 'Never shipped. The engines no longer connect the reverb when a setting uses it.',
    browsers: both,
    check: 'the reverb coming into use',
    keptMs: SHORT_KEPT_MS,
    sites: ['youtube', 'spotify'],
    mutations: ['youtube-main.js', 'spotify-main.js'].flatMap((file) => [
      keptShorter(file),
      {
        file,
        find: 'if (wanted[setting] > 0) startBranch(branch);',
        replace: 'if (wanted[setting] > 0) continue;',
        label: 'a branch taken into use is not connected'
      }
    ]),
    expect: [
      { code: 'channel-silent', during: 'after the song with reverb turned up' },
      { code: 'channel-silent', during: 'after the song with the effect on again' }
    ]
  },
  {
    // Found in review, before it shipped. Firefox's audio clock stands still
    // for the page during a task, so a fade scheduled in the task that also
    // builds the reverb comes too late and jumps. How often depends on how
    // long the build takes, which is made long enough here (60 ms, as on a
    // slow computer) for it to happen every time. Chromium's clock moves on.
    id: 'reverb-built-with-its-change',
    commit: null,
    defect: 'A click in Firefox when the effect is turned back on with reverb: the reverb was built in the same task as the fades, which then came too late',
    kind: 'narrow',
    note: 'Never shipped. No commit is named because this control came with the change.',
    browsers: ['firefox'],
    check: 'the reverb coming into use',
    keptMs: SHORT_KEPT_MS,
    sites: ['youtube', 'spotify'],
    mutations: ['youtube-main.js', 'spotify-main.js'].flatMap((file) => [
      keptShorter(file),
      {
        file,
        find: 'if (branch.slowToStart) branch.startTimer = window.setTimeout(start, 0);\n    else start();',
        replace: 'start();\n    for (const from = performance.now(); branch.slowToStart && performance.now() - from < 60;);',
        label: 'the reverb is built at once, slowly, among the changes'
      }
    ]),
    // Turning reverb up only turns the song down a little, which this song's
    // tones can hide, so the control asks for turning the effect on.
    expect: [{ code: 'click', during: 'during turn on' }]
  },
  {
    id: '74032cc',
    commit: '74032cc',
    defect: "Spotify skipped every 12 to 13 s in Firefox: its own speed resets were undone by a change the engine hid with silence",
    kind: 'narrow',
    note: "Spotify's speed writes go to the player again; the engine then puts its speed back on every ratechange, as before.",
    browsers: ['firefox'],
    check: "Spotify's speed resets",
    sites: ['spotify'],
    mutations: [
      {
        file: 'spotify-main.js',
        find: 'function keepSpotifyRates(media) {',
        replace: 'function keepSpotifyRates(media) {\n    return;',
        label: "Spotify's speed writes reach the player"
      }
    ],
    expect: [{ code: 'gap', during: 'during Spotify resets the speed three times' }]
  },
  {
    id: '9cde26c',
    commit: '9cde26c',
    defect: 'The Spotify player stayed stopped when Spotify asked for normal speed while a change of the effect was waiting',
    kind: 'exact',
    browsers: both,
    check: 'a speed request during a waiting change',
    sites: ['spotify'],
    mutations: [
      {
        file: 'spotify-main.js',
        find: '        if (pipelines.get(this)?.pendingPlayback) {\n          applySettings(this);\n          return;\n        }',
        replace: '        if (rate !== 0 && pipelines.get(this)?.pendingPlayback) return;',
        label: 'a waiting change keeps the speed it planned, as before 9cde26c'
      }
    ],
    expect: [
      { code: 'gap', during: 'during turn off while Spotify holds the player' },
      { code: 'media-rate', during: 'off:' }
    ]
  },
  {
    id: '134e1c0',
    commit: '134e1c0',
    defect: "The effects kept playing after the extension was turned off in Chromium's extensions page",
    kind: 'surrogate',
    note: "Before 134e1c0 nothing noticed the extension was gone. Today the engines ask the isolated scripts, which Chromium leaves running; here those keep answering as if it were still on.",
    browsers: ['chromium'],
    check: 'turning the extension off',
    sites: ['youtube', 'spotify'],
    mutations: [
      {
        file: 'content.js',
        find: 'if (extensionRunning()) event.preventDefault();',
        replace: 'event.preventDefault();',
        label: 'answers for the extension after it is gone'
      },
      {
        file: 'spotify-bridge.js',
        find: 'if (api.runtime?.id) event.preventDefault();',
        replace: 'event.preventDefault();',
        label: 'answers for the extension after it is gone'
      }
    ],
    expect: [{ code: 'not-restored', during: 'turn the extension off' }]
  },
  {
    id: '1127987',
    commit: '1127987',
    defect: "Spotify's effects kept playing after Firefox turned the extension off, since Firefox removes the bridge that should have turned them off",
    kind: 'surrogate',
    note: "Before 1127987 the bridge turned the engine off itself, which Firefox's removal of the bridge prevented. Here the engine stops checking for its bridge, which has the same result.",
    browsers: ['firefox'],
    check: 'turning the extension off',
    sites: ['spotify'],
    mutations: [
      {
        file: 'spotify-main.js',
        find: 'function bridgeAnswers() {',
        replace: 'function bridgeAnswers() {\n    return true;',
        label: 'the engine never notices its bridge is gone'
      }
    ],
    expect: [{ code: 'not-restored', during: 'turn the extension off' }]
  },
  {
    id: '9a900c4-stranded',
    commit: '9a900c4',
    defect: 'After the extension was turned off, a captured YouTube player that the page took out and put back stayed silent',
    kind: 'narrow',
    browsers: both,
    check: 'turning the extension off',
    sites: ['youtube'],
    mutations: [
      {
        file: 'youtube-main.js',
        find: '    if (!bridgeConnected) {\n      if (pipeline && connectPipeline(media, pipeline)) {',
        replace: '    if (!bridgeConnected) {\n      if (pipeline?.connected) {',
        label: 'without the extension, a player taken out of the page is not connected again'
      }
    ],
    expect: [{ code: 'gap', during: 'during the page takes its player out' }]
  },
  {
    id: '9a900c4-speed',
    commit: '9a900c4',
    defect: "After the extension was turned off, the engine still reset YouTube's own speed to 1x whenever a player started",
    kind: 'narrow',
    browsers: both,
    check: 'turning the extension off',
    sites: ['youtube'],
    mutations: [
      {
        file: 'youtube-main.js',
        find: '    if (!bridgeConnected) {\n      if (pipeline && connectPipeline(media, pipeline)) {',
        replace:
          '    if (!bridgeConnected) {\n      setPlayback(media, NEUTRAL_SETTINGS.speed, NEUTRAL_SETTINGS.keepPitch);\n      if (pipeline && connectPipeline(media, pipeline)) {',
        label: 'without the extension, a starting player is set back to normal speed'
      }
    ],
    expect: [{ code: 'tone-missing', during: 'put back at 1.25x:' }]
  },
  {
    id: '0cad7f4',
    commit: '0cad7f4',
    defect: "After an update, the new YouTube scripts used the previous version's engine still in the page",
    kind: 'narrow',
    browsers: both,
    check: 'an update',
    sites: ['youtube'],
    mutations: [
      {
        file: 'content.js',
        find: 'if (event.data.version !== VERSION) engineOutdated = true;',
        replace: '',
        label: 'any engine is accepted, whatever its version'
      }
    ],
    expect: [
      { code: 'old-engine-ran', during: "the previous version's engine was used" },
      { code: 'tone-missing', during: 'kept off until a reload:' }
    ]
  },
  {
    id: '4565b80',
    commit: '4565b80',
    defect: "After an update and turning the extension off and on, Firefox's new Spotify bridge used the previous version's engine",
    kind: 'narrow',
    browsers: ['firefox'],
    check: 'an update',
    sites: ['spotify'],
    mutations: [
      {
        file: 'spotify-bridge.js',
        find: 'if (event.data.version !== VERSION) engineOutdated = true;',
        replace: '',
        label: 'any engine is accepted, whatever its version'
      }
    ],
    expect: [
      { code: 'old-engine-ran', during: "the previous version's engine was used" },
      { code: 'tone-missing', during: 'kept off until a reload:' }
    ]
  }
];

// Why a control wasn't caught, empty if it was. `results` are the checks it
// ran, [{ site, problems }], in order: there has to be one for each of the
// entry's sites, and each has to fail with every problem the entry lists,
// on its own, and with none of `invalidCodes` (a recording or setup that
// failed says nothing about the sound).
function controlVerdict(entry, results, invalidCodes) {
  const failures = [];
  const ran = results.map((result) => result.site);
  if (ran.join(',') !== entry.sites.join(',')) failures.push(`ran on ${ran.join(', ') || 'no site'}, wanted ${entry.sites.join(', ')}`);
  for (const { site, problems } of results) {
    const listed = problems.map(({ code, message }) => `${code}: ${message}`);
    // `during` is one action, or a list of actions any one of which will do.
    for (const { code, during } of entry.expect) {
      const actions = [].concat(during);
      if (!problems.some((problem) => problem.code === code && actions.some((action) => problem.message.includes(action)))) {
        failures.push(`${site}: should fail with ${code} in ${actions.map((action) => `"${action}"`).join(' or ')}; got ${JSON.stringify(listed)}`);
      }
    }
    const invalid = problems.filter((problem) => invalidCodes.includes(problem.code));
    if (invalid.length) {
      failures.push(`${site}: must fail for its sound, not its measurement or setup: ${JSON.stringify(invalid.map(({ code, message }) => `${code}: ${message}`))}`);
    }
  }
  return failures;
}

module.exports = { HISTORY, controlVerdict };
