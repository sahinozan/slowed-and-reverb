'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const { performance } = require('node:perf_hooks');
const { afterEach, describe, test } = require('node:test');
const { JSDOM } = require('jsdom');

const { FakeAudioContext, branchesAtWork, inputsOf } = require('./helpers/content-harness');
const { waitFor } = require('./helpers/browser-api');
const { root } = require('./helpers/load-script');

const SETTINGS = {
  speed: 0.75,
  reverb: 50,
  echo: 40,
  pan: -25,
  width: 150,
  keepPitch: true,
  saturation: 30,
  eqLow: 2,
  eqMid: -3,
  eqHigh: 4
};

// What the engine of the current test still has to do; see setup().
let engineWork = { timers: new Set(), rateReports: 0, delays: [], long: new Map(), now: 0 };
// Closed after each test, including one that fails before closing its own:
// the bridge in setup() keeps answering, so the engine's check would keep
// running and the test process would never end.
const openWindows = new Set();

// A change of pitch mode reaches the player 40 ms after the change arrives,
// once the output has faded out (see spotify-main.js). jsdom reports a change
// of speed in a later task, like browsers, and the engine plans a waiting
// change again when it sees one. A busy test process can run either late, so
// this waits until neither is left rather than for a fixed time. Then a
// second passes on the audio clock, unless the test keeps it still, so the
// fades complete. Since this would wait out a longer delay too, it checks
// that every change the engine planned, a replanned one too, waited 40 ms.
// (The task the reverb is built in has no delay and isn't one of them.)
async function settle(advance = 1) {
  const deadline = Date.now() + 2000;
  do {
    if (Date.now() > deadline) throw new Error('The engine still had work waiting after 2 s');
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (engineWork.timers.size > 0 || engineWork.rateReports > 0);
  assert.ok(
    engineWork.delays.every((delay) => delay === 40),
    `the engine asked for delays of ${engineWork.delays.join(', ')} ms`
  );
  FakeAudioContext.advance(advance);
}

// Where each recorded change of a setting was heading, and when it got there.
function ramps(param) {
  return param.ramps.map(({ to, endTime }) => ({ to, endTime: Math.round(endTime * 1000) / 1000 }));
}

// The biggest change between two milliseconds: a fade moves a little each
// millisecond, a jump all at once.
function largestStep(param, from, to) {
  let largest = 0;
  for (let time = from; time < to; time += 0.001) {
    largest = Math.max(largest, Math.abs(param.valueAt(time + 0.001) - param.valueAt(time)));
  }
  return largest;
}

function setup(options = {}) {
  FakeAudioContext.instances = [];
  FakeAudioContext.sampleRate = 20;
  FakeAudioContext.mediaSourceError = options.mediaSourceError ?? null;
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://open.spotify.com/',
    runScripts: 'outside-only'
  });
  const { window } = dom;
  openWindows.add(window);
  if (options.userAgent) {
    Object.defineProperty(window.navigator, 'userAgent', { value: options.userAgent });
  }
  // The extension's bridge answers the engine's check every 250 ms. Without
  // an answer the engine turns itself off, so a slow test would see it stop.
  if (options.bridge !== false) {
    window.document.addEventListener('SLOWED_REVERB_SPOTIFY_CHECK', (event) => event.preventDefault());
  }
  const warnings = [];
  const statusMessages = [];
  window.AudioContext = FakeAudioContext;
  window.webkitAudioContext = FakeAudioContext;
  window.console.warn = (...args) => warnings.push(args);
  window.postMessage = (message) => statusMessages.push(message);

  // Counted for settle(): the engine's timers still to run, and changes of
  // speed jsdom has yet to report. The engine keeps the player's setter from
  // when it loads, so it uses this one. Since settle() waits for any timer,
  // the delays the engine asks for are kept for it and for tests to check.
  // One of a second or more ends only when a test lets time pass.
  const work = { timers: new Set(), rateReports: 0, delays: [], long: new Map(), now: 0 };
  engineWork = work;
  const { setTimeout: windowSetTimeout, clearTimeout: windowClearTimeout } = window;
  window.setTimeout = (callback, delay, ...args) => {
    if (delay >= 1000) {
      const long = {};
      work.long.set(long, { delay, due: work.now + delay, callback });
      return long;
    }
    const id = windowSetTimeout(() => {
      work.timers.delete(id);
      callback(...args);
    }, delay);
    work.timers.add(id);
    if (delay !== 0) work.delays.push(delay);
    return id;
  };
  window.clearTimeout = (id) => {
    if (work.long.delete(id)) return;
    work.timers.delete(id);
    windowClearTimeout(id);
  };
  // The check on the bridge runs by itself, and as often as it is due in the
  // time a test lets pass. The page's clock goes with them.
  const windowSetInterval = window.setInterval;
  window.setInterval = (callback, every) => {
    const id = windowSetInterval(callback, every);
    work.long.set(id, { due: work.now + every, callback, every });
    return id;
  };
  const windowClearInterval = window.clearInterval;
  window.clearInterval = (id) => {
    work.long.delete(id);
    windowClearInterval(id);
  };
  Object.defineProperty(window.performance, 'now', { configurable: true, value: () => performance.now() + work.now });
  async function letTimePass(ms) {
    const end = work.now + ms;
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      const [next] = [...work.long].filter(([, { due }]) => due <= end).sort(([, a], [, b]) => a.due - b.due);
      if (!next) break;
      const [id, timer] = next;
      work.now = timer.due;
      if (timer.every) timer.due += timer.every;
      else work.long.delete(id);
      timer.callback();
    }
    work.now = end;
  }
  const playbackRate = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate');
  Object.defineProperty(window.HTMLMediaElement.prototype, 'playbackRate', {
    ...playbackRate,
    set(value) {
      const before = playbackRate.get.call(this);
      playbackRate.set.call(this, options.slowest ? Math.max(options.slowest, value) : value);
      if (playbackRate.get.call(this) !== before) work.rateReports++;
    }
  });

  window.eval(fs.readFileSync(`${root}/extension/spotify-main.js`, 'utf8'));

  const media = window.document.createElement('audio');
  Object.defineProperties(media, {
    duration: { configurable: true, value: 300 },
    mediaKeys: { configurable: true, value: options.mediaKeys ?? {} },
    readyState: { configurable: true, value: 2 }
  });
  // After the engine's own listener, so a change it plans again on hearing
  // of one is already counted.
  media.addEventListener('ratechange', () => {
    work.rateReports = Math.max(0, work.rateReports - 1);
  });
  media.playbackRate = 1;
  // jsdom has no default; browsers keep the original pitch unless told not to.
  media.preservesPitch = true;

  function apply(enabled, settings = SETTINGS) {
    window.dispatchEvent(
      new window.MessageEvent('message', {
        source: window,
        data: { channel: 'SLOWED_REVERB_SPOTIFY', type: 'APPLY', enabled, settings }
      })
    );
  }

  // As in a tab hidden for long, where the check on the bridge comes too late.
  function stopChecks() {
    for (const [id, { every }] of work.long) if (every) window.clearInterval(id);
  }

  const checks = () => [...work.long.values()].filter(({ every }) => every).length;
  return { apply, checks, dom, letTimePass, media, stopChecks, statusMessages, timerDelays: work.delays, warnings, window };
}

const FIREFOX_USER_AGENT = 'Mozilla/5.0 (Macintosh; rv:158.0) Gecko/20100101 Firefox/158.0';

// The gains that reach the speakers: the unchanged path, then the effect.
function outputGains(context) {
  return context.gains.filter((node) =>
    node.connections.some(({ target }) => target === context.destination)
  );
}

// Runs the engine's timers and the audio clock together, a millisecond at a
// time, so what is heard doesn't depend on how busy the machine is. `during`
// is called each millisecond with the time since the start; the result is
// how loud the unchanged path and the effect were at each.
function runClock(harness, milliseconds, during) {
  const { window } = harness;
  const windowSetTimeout = window.setTimeout;
  const context = () => FakeAudioContext.instances[0];
  const start = context()?.currentTime ?? 0;
  const timers = [];
  const heard = [];
  let now = 0;
  window.setTimeout = (callback, delay) => timers.push({ callback, at: now + delay });
  for (; now < milliseconds; now++) {
    if (context()) context().currentTime = start + now / 1000;
    for (const timer of timers.filter(({ at }) => at === now)) timer.callback();
    during(now);
    heard.push(outputGains(context()).map(({ gain }) => gain.valueAt(context().currentTime)));
  }
  window.setTimeout = windowSetTimeout;
  return heard;
}

describe('Spotify main-world audio engine', () => {
  afterEach(() => {
    for (const window of openWindows) window.close();
    openWindows.clear();
  });

  test('captures dynamically created protected media and applies the full graph', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();

    const context = FakeAudioContext.instances[0];
    assert.equal(context.sources.length, 1);
    assert.equal(context.sources[0].media, harness.media);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(harness.media.preservesPitch, true);
    assert.deepEqual(
      context.filters.map(({ gain }) => gain.value),
      [SETTINGS.eqLow, SETTINGS.eqMid, SETTINGS.eqHigh]
    );
    assert.equal(context.gains[2].gain.value, 0.35);
    assert.equal(context.gains[3].gain.value, 0.2);
    assert.equal(context.gains[4].gain.value, 0.18);
    // The mix on its way to the limiter, turned down by three quarters of
    // the largest equalizer boost (4 dB here): see the limiter stage.
    const mixed = context.gains.find((node) => node.connections[0]?.target.type === 'splitter');
    assert.equal(mixed.gain.value, 10 ** (-3 / 20));
    assert.equal(context.panners[0].pan.value, -0.25);
    assert.equal(
      harness.statusMessages.filter(({ type }) => type === 'STATUS').at(-1).processingActive,
      true
    );

    harness.dom.window.close();
  });

  // The limiter stage (tests/limiter-stage.test.js): in Firefox a filter each
  // side of the limiter cancels the filters Firefox's compressor has.
  test('routes the effect through the limiter stage', async () => {
    const cases = [
      { filters: 0 },
      { userAgent: FIREFOX_USER_AGENT, filters: 2 },
      // The effect turned on at once, before the stage's check of the
      // browser is over: the sound then leaves the stage by a node of its
      // own, so the filters could still be taken out.
      { userAgent: FIREFOX_USER_AGENT, filters: 2, atOnce: true }
    ];
    for (const { userAgent, filters, atOnce } of cases) {
      const harness = setup({ userAgent });
      if (!atOnce) await new Promise((resolve) => setTimeout(resolve, 0));
      harness.apply(true);
      harness.media.dispatchEvent(new harness.window.Event('playing'));
      await settle();

      const context = FakeAudioContext.instances[0];
      // Compared one by one and never printed: a node leads to its whole
      // page, and printing that for a failed comparison takes all the
      // memory there is.
      const leadsTo = (node, expected, what) => {
        const targets = node.connections.map(({ target }) => target);
        assert.ok(targets.length === expected.length && targets.every((target, index) => target === expected[index]), what);
      };
      const [limiter] = context.compressors;
      const [cut, boost] = context.iirFilters;
      const processed = outputGains(context)[1];
      assert.equal(context.compressors.length, 1);
      assert.equal(context.iirFilters.length, filters);
      assert.deepEqual(
        ['threshold', 'knee', 'ratio', 'attack', 'release'].map((key) => limiter[key].value),
        [-3, 3, 20, 0.003, 0.25]
      );
      leadsTo(context.panners[0], [filters ? cut : limiter], 'the panner leads to the limiter stage');
      if (filters) {
        leadsTo(cut, [limiter], 'the cut leads to the limiter');
        leadsTo(limiter, [boost], 'the limiter leads to the boost');
        if (atOnce) {
          const [own] = boost.connections.map(({ target }) => target);
          assert.equal(own?.type, 'gain');
          leadsTo(boost, [own], 'the boost leads to one node');
          leadsTo(own, [processed], "the stage's own node leads to the effect's output");
        } else {
          leadsTo(boost, [processed], "the boost leads to the effect's output");
        }
      } else {
        leadsTo(limiter, [processed], "the limiter leads to the effect's output");
      }

      harness.dom.window.close();
    }
  });

  test('keeps the graph attached and returns it to bypass when disabled', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    harness.apply(false);
    await settle();

    const context = FakeAudioContext.instances[0];
    assert.equal(context.sources.length, 1);
    assert.equal(harness.media.playbackRate, 1);
    const destinationGains = context.gains.filter((node) =>
      node.connections.some(({ target }) => target === context.destination)
    );
    assert.deepEqual(destinationGains.map(({ gain }) => gain.value), [1, 0]);

    harness.dom.window.close();
  });

  test('stays silent while the player changes its pitch mode', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    const context = FakeAudioContext.instances[0];
    const [bypass, processed] = context.gains.filter((node) =>
      node.connections.some(({ target }) => target === context.destination)
    );

    harness.apply(false);
    // Until the output has faded out, the player keeps its pitch mode, and
    // the change waits 40 ms: long enough for the fade, and no longer.
    assert.equal(harness.media.preservesPitch, true);
    assert.deepEqual(harness.timerDelays, [40]);
    await settle();

    assert.equal(harness.media.preservesPitch, false);
    // Both fade out over 10 ms, stay silent 80 ms, then fade to their new level.
    assert.deepEqual(ramps(bypass.gain).slice(-2), [
      { to: 0, endTime: 0.03 },
      { to: 1, endTime: 0.105 }
    ]);
    assert.deepEqual(ramps(processed.gain).slice(-2), [
      { to: 0, endTime: 0.03 },
      { to: 0, endTime: 0.105 }
    ]);

    // A change of settings alone fades without the silence.
    context.currentTime = 1;
    harness.apply(true, { ...SETTINGS, reverb: 0, keepPitch: false });
    assert.deepEqual(ramps(processed.gain).at(-1), { to: 1, endTime: 1.045 });
    assert.deepEqual(ramps(context.gains[2].gain).at(-1), { to: 0, endTime: 1.045 });

    harness.dom.window.close();
  });

  // The reverb and the saturation are most of what the graph costs, also at
  // 0, so each is in the graph only from its first use in a song.
  const PLAIN = { ...SETTINGS, reverb: 0, saturation: 0 };
  const NEITHER = { reverb: 0, impulse: false, saturation: 0, echo: 2 };
  const SATURATION = { ...NEITHER, saturation: 1 };
  const BOTH = { ...SATURATION, reverb: 1, impulse: true };
  // Out of the graph, with nothing to build when it is used again.
  const RESTING = { ...NEITHER, impulse: true };
  const atWork = (context = FakeAudioContext.instances[0]) => branchesAtWork(context)[0];

  // A song playing with the effect on.
  async function songWith(settings) {
    const harness = setup();
    harness.apply(true, settings);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const startSong = () => harness.media.dispatchEvent(new harness.window.Event('play'));
    return { harness, startSong, context: FakeAudioContext.instances[0] };
  }

  test('never builds or feeds the reverb or the saturation for settings without them', async () => {
    const { harness, startSong, context } = await songWith(PLAIN);
    for (const enabled of [false, true]) {
      harness.apply(enabled, PLAIN);
      await settle();
      startSong();
      await settle();
    }
    assert.deepEqual(atWork(), NEITHER);
    assert.equal(context.convolvers[0].builds, 0);
    assert.equal(context.buffers.length, 0);
  });

  // Out of the graph, the reverb would start again without its tail.
  test('keeps the reverb and the saturation for the rest of the song once they were used', async () => {
    const { harness, context } = await songWith(PLAIN);
    harness.apply(true, { ...PLAIN, saturation: 50 });
    await settle();
    assert.deepEqual(atWork(), SATURATION);
    for (const [enabled, settings] of [[true, SETTINGS], [true, PLAIN], [true, SETTINGS], [false, SETTINGS], [false, PLAIN], [true, SETTINGS], [true, PLAIN], [false, PLAIN]]) {
      harness.apply(enabled, settings);
      await settle(60);
      assert.deepEqual(atWork(), BOTH);
    }
    harness.media.dispatchEvent(new harness.window.Event('pause'));
    await settle(60);
    assert.deepEqual(atWork(), BOTH);
    assert.equal(context.convolvers[0].builds, 1);
  });

  test('takes out of the graph what the settings do not use when a song starts', async () => {
    const { harness, startSong, context } = await songWith(SETTINGS);
    // Used, so it stays, with the tail it has.
    startSong();
    assert.deepEqual(atWork(), BOTH);

    harness.apply(true, { ...SETTINGS, reverb: 0 });
    await settle();
    startSong();
    startSong();
    assert.deepEqual(atWork(), { ...RESTING, saturation: 1 });
    // Back at its next use, at once and without being built again.
    harness.apply(true);
    assert.deepEqual(atWork(), BOTH);

    harness.apply(false);
    await settle();
    startSong();
    assert.deepEqual(atWork(), RESTING);
    harness.apply(true);
    assert.deepEqual(atWork(), BOTH);
    await settle();
    assert.equal(context.gains[2].gain.value, 0.35);
    assert.equal(context.convolvers[0].builds, 1);
  });

  // What the page does right after the player is routed in decides how often
  // Firefox leaves the start of the song silent (createPipeline).
  test('builds the reverb with the graph in Firefox, and feeds it only once it is used', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    harness.apply(true, PLAIN);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    const [context] = FakeAudioContext.instances;
    assert.equal(context.convolvers[0].builds, 1);
    assert.deepEqual(atWork(), RESTING);
    await settle();
    harness.apply(true);
    assert.deepEqual(atWork(), BOTH);
    await settle();
    assert.equal(context.convolvers[0].builds, 1);
  });

  // Every Spotify player has a context of its own, and a context runs at the
  // rate of the sound output it was made for. A convolver refuses an impulse
  // response made for another rate, and the player would stay silent.
  test('gives a player on another sound output a reverb made for its rate', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const rates = [20, 20, 24];
    for (const rate of rates.slice(1)) {
      FakeAudioContext.sampleRate = rate;
      const media = harness.window.document.createElement('audio');
      media.dispatchEvent(new harness.window.Event('playing'));
    }
    const contexts = FakeAudioContext.instances;
    await waitFor(() => contexts.every((context) => context.convolvers[0].builds > 0));

    assert.deepEqual(contexts.map((context) => context.convolvers[0].buffer.sampleRate), rates);
    assert.deepEqual(contexts.map((context) => atWork(context)), [BOTH, BOTH, BOTH]);
    // Made once for each rate, not for each player.
    assert.deepEqual(contexts.map((context) => context.buffers.length), [1, 0, 1]);
  });

  // In Firefox a change scheduled in the task that builds the reverb jumps
  // (countInTask in content-harness.js).
  test('builds the reverb in a task that schedules no change', async () => {
    for (const enabled of [true, false]) {
      const { harness, context } = await songWith(PLAIN);
      harness.apply(enabled, PLAIN);
      await settle();
      harness.apply(true);
      await settle();
      assert.equal(context.convolvers[0].builds, 1);
      assert.equal(context.changesHeldUp, 0);
    }
  });

  test('is only without its reverb until the page has built it, however late, and builds it once', async () => {
    const { harness, context } = await songWith(PLAIN);
    harness.apply(true);
    // All but the reverb itself is on its way at once.
    assert.deepEqual(atWork(), SATURATION);
    assert.equal(context.gains[2].gain.valueAt(context.currentTime + 1), 0.35);
    // Turned off and on, and up and down, before it is built.
    harness.apply(false);
    harness.apply(true);
    for (const reverb of [0, 10, 0, 40]) harness.apply(true, { ...SETTINGS, reverb });
    await settle();
    assert.deepEqual(atWork(), BOTH);
    assert.equal(context.convolvers[0].builds, 1);
  });

  // The song itself is not to notice.
  test('plays on without reverb when it cannot be built, and tries again at the next change', async () => {
    const { harness, startSong, context } = await songWith({ ...PLAIN, saturation: 50 });
    const errors = [];
    harness.window.addEventListener('error', (event) => {
      event.preventDefault();
      errors.push(event.message);
    });
    const [convolver] = context.convolvers;
    const equalized = context.filters.find(({ id }) => id === inputsOf(context, context.gains[1])[0]);
    const { connect } = equalized;
    const fails = () => {
      throw new Error('it failed');
    };
    const failures = [
      // Making the impulse response, giving it to the reverb, connecting it.
      [() => { context.createBuffer = fails; }, () => { delete context.createBuffer; }],
      [() => Object.defineProperty(convolver, 'buffer', { configurable: true, get: () => null, set: fails }), () => { delete convolver.buffer; }],
      [() => { equalized.connect = fails; }, () => { equalized.connect = connect; }]
    ];
    const outputs = outputGains(context);
    for (const [index, [fail, mend]] of failures.entries()) {
      fail();
      harness.apply(true);
      await settle();
      assert.equal(errors.length, index + 1);
      assert.equal(atWork().reverb, 0);
      assert.deepEqual(outputs.map(({ gain }) => gain.value), [0, 1]);
      mend();
    }
    startSong();
    await settle();
    assert.equal(errors.length, failures.length);
    assert.deepEqual(atWork(), BOTH);
  });

  // An effect fed from another node than the song would miss whatever is
  // added to the graph between the two.
  test('feeds the reverb, the saturation and the echo from the node that feeds the song', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const song = inputsOf(context, context.gains[1]);
    assert.equal(song.length, 1);
    assert.deepEqual(inputsOf(context, context.convolvers[0]), song);
    assert.deepEqual(inputsOf(context, context.waveShapers[0]), song);
    assert.ok(inputsOf(context, context.delays[0]).includes(song[0]));
  });

  test('carries on from a change still under way without jumping', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const wet = context.gains[2].gain;

    harness.apply(true, { ...SETTINGS, reverb: 100 });
    context.currentTime = 1.03;
    harness.apply(true, { ...SETTINGS, reverb: 0 });

    assert.equal(wet.valueAt(1.05), 0.7);
    assert.equal(wet.valueAt(1.2), 0);
    assert.ok(largestStep(wet, 1, 1.2) < 0.05);

    harness.dom.window.close();
  });

  test('keeps the silence an earlier change needs when a later one is taken back', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const processed = context.gains.filter((node) =>
      node.connections.some(({ target }) => target === context.destination)
    )[1];

    // The player changes its pitch mode at 1.00 s, so its click needs
    // silence until 1.08 s.
    harness.apply(true, { ...SETTINGS, keepPitch: false });
    await settle(0);
    // Another change is asked for, then taken back before it happens.
    harness.apply(true, { ...SETTINGS, keepPitch: true });
    harness.apply(true, { ...SETTINGS, keepPitch: false });
    await settle(0);

    assert.equal(harness.media.preservesPitch, false);
    assert.equal(processed.gain.valueAt(1.07), 0);
    assert.equal(processed.gain.valueAt(1.2), 1);

    harness.dom.window.close();
  });

  // Spotify sets its player back to normal speed every few seconds, and to 0
  // while it seeks. Firefox clicks at a change of speed to or from normal
  // speed, and putting the speed back afterward needed a silent gap, heard
  // as a skip.
  test('keeps the effect speed through Spotify setting the player to normal speed', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    harness.apply(true, { ...SETTINGS, keepPitch: false });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const processed = outputGains(context)[1];
    let rateChanges = 0;
    harness.media.addEventListener('ratechange', () => rateChanges++);

    context.currentTime = 2;
    harness.media.playbackRate = 1;
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    await settle(0);

    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(rateChanges, 0);
    for (const time of [2.02, 2.05, 2.1, 2.2]) assert.equal(processed.gain.valueAt(time), 1);

    harness.dom.window.close();
  });

  test('lets Spotify hold the player at 0 while it seeks, then keeps the effect speed', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    harness.apply(true, { ...SETTINGS, keepPitch: false });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const processed = outputGains(context)[1];

    context.currentTime = 2;
    harness.media.playbackRate = 0;
    await settle(0);
    assert.equal(harness.media.playbackRate, 0);

    context.currentTime = 3;
    harness.media.playbackRate = 1;
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    await settle(0);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    for (const time of [3.02, 3.05, 3.1, 3.2]) assert.equal(processed.gain.valueAt(time), 1);

    harness.dom.window.close();
  });

  // A change of pitch mode waits 40 ms for the output to fade out. Spotify's
  // requests in that time must reach the player when the change happens.
  test('resumes at the speed Spotify asks for during a change still waiting', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    // Spotify holds the player at 0 while it seeks, and the engine has seen it.
    harness.media.playbackRate = 0;
    await settle();
    assert.equal(harness.media.playbackRate, 0);

    // Turning the effect off changes the pitch mode, which waits; Spotify
    // asks for normal speed in the meantime.
    harness.apply(false);
    harness.media.playbackRate = 1;
    await settle();

    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.media.preservesPitch, false);

    harness.dom.window.close();
  });

  test('keeps Spotify holding the player at 0 during a change still waiting', async () => {
    const harness = setup();
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();

    harness.apply(true, { ...SETTINGS, keepPitch: false });
    harness.media.playbackRate = 0;
    await settle();

    assert.equal(harness.media.playbackRate, 0);
    assert.equal(harness.media.preservesPitch, false);

    harness.media.playbackRate = 1;
    await settle();
    assert.equal(harness.media.playbackRate, SETTINGS.speed);

    harness.dom.window.close();
  });

  // Firefox's player clicks when its speed goes to normal speed, away from
  // it, or from one side of it to the other; a change that stays on one side
  // makes no click, so it is made at once with nothing faded out.
  test('changes the speed at once in Firefox unless the change touches or crosses normal speed', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    harness.apply(true, { ...SETTINGS, keepPitch: false });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const processed = outputGains(context)[1];

    context.currentTime = 2;
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 0.76 });
    assert.equal(harness.media.playbackRate, 0.76);
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 0.95 });
    assert.equal(harness.media.playbackRate, 0.95);
    await settle();
    for (const time of [2.01, 2.03, 2.06, 2.1, 2.2]) assert.equal(processed.gain.valueAt(time), 1);

    // Across normal speed: the player waits until the output is silent.
    context.currentTime = 3;
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 1.05 });
    assert.equal(harness.media.playbackRate, 0.95);
    await settle();
    assert.equal(harness.media.playbackRate, 1.05);
    assert.equal(processed.gain.valueAt(3.07), 0);
    assert.equal(processed.gain.valueAt(3.2), 1);

    // Above it, at once again.
    context.currentTime = 4;
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 1.5 });
    assert.equal(harness.media.playbackRate, 1.5);
    await settle();
    for (const time of [4.01, 4.03, 4.06, 4.1, 4.2]) assert.equal(processed.gain.valueAt(time), 1);

    harness.dom.window.close();
  });

  // Normal speed itself is what Firefox's player clicks at; a speed a
  // ten-thousandth beside it is not. So a change to normal speed lands
  // beside it, on the side the player is on, with no gap.
  test('lands just beside normal speed in Firefox, and is silent only across it and when turned off', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    const follows = (speed) => ({ ...SETTINGS, keepPitch: false, speed });
    harness.apply(true, follows(0.9));
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const [unchanged, processed] = outputGains(context);
    const heardThrough = (second) => {
      for (const time of [0.01, 0.03, 0.07, 0.1, 0.2]) assert.equal(processed.gain.valueAt(second + time), 1);
    };

    // To normal speed from below: at once, and just below it.
    context.currentTime = 2;
    harness.apply(true, follows(1));
    assert.equal(harness.media.playbackRate, 1 - 0.0001);
    await settle();
    heardThrough(2);

    // Spotify asks for normal speed every few seconds. The player stays.
    harness.media.playbackRate = 1;
    await settle();
    assert.equal(harness.media.playbackRate, 1 - 0.0001);
    heardThrough(2);

    // Back the way it came: at once.
    context.currentTime = 3;
    harness.apply(true, follows(0.9));
    assert.equal(harness.media.playbackRate, 0.9);
    await settle();
    heardThrough(3);

    // From beside normal speed to its other side, the pitch following: the
    // player waits until the output is silent.
    context.currentTime = 4;
    harness.apply(true, follows(1));
    assert.equal(harness.media.playbackRate, 1 - 0.0001);
    harness.apply(true, follows(1.01));
    assert.equal(harness.media.playbackRate, 1 - 0.0001);
    await settle();
    assert.equal(harness.media.playbackRate, 1.01);
    assert.equal(processed.gain.valueAt(4.07), 0);
    assert.equal(processed.gain.valueAt(4.2), 1);

    // To normal speed from above: at once, and just above it.
    context.currentTime = 5;
    harness.apply(true, follows(1));
    assert.equal(harness.media.playbackRate, 1 + 0.0001);
    await settle();
    heardThrough(5);

    // Turned off, the player is Spotify's again, at normal speed itself, and
    // getting there clicks like any change to it.
    context.currentTime = 6;
    harness.apply(false);
    assert.equal(harness.media.playbackRate, 1 + 0.0001);
    await settle();
    assert.equal(harness.media.playbackRate, 1);
    assert.equal(unchanged.gain.valueAt(6.07), 0);
    assert.equal(unchanged.gain.valueAt(6.3), 1);

    harness.dom.window.close();
  });

  test('changes the speed at once in Firefox from one side of normal speed to the other, with the pitch kept', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    const kept = (speed) => ({ ...SETTINGS, keepPitch: true, speed });
    harness.apply(true, kept(0.9));
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const processed = outputGains(context)[1];

    context.currentTime = 2;
    harness.apply(true, kept(1.1));
    assert.equal(harness.media.playbackRate, 1.1);
    harness.apply(true, kept(1));
    assert.equal(harness.media.playbackRate, 1 + 0.0001);
    harness.apply(true, kept(0.99));
    assert.equal(harness.media.playbackRate, 0.99);
    await settle();
    for (const time of [2.01, 2.03, 2.07, 2.1, 2.2]) assert.equal(processed.gain.valueAt(time), 1);

    harness.dom.window.close();
  });

  // A player that is at normal speed when the effect asks for it stays on
  // it, and leaving it clicks.
  test('leaves a player at normal speed on it in Firefox, and is silent when it leaves', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 1 });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    const context = FakeAudioContext.instances[0];
    const processed = outputGains(context)[1];
    assert.equal(harness.media.playbackRate, 1);

    // Away from it, by the smallest step the popup makes.
    context.currentTime = 4;
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 1.01 });
    assert.equal(harness.media.playbackRate, 1);
    await settle();
    assert.equal(harness.media.playbackRate, 1.01);
    assert.equal(processed.gain.valueAt(4.07), 0);
    assert.equal(processed.gain.valueAt(4.2), 1);

    harness.dom.window.close();
  });

  test('lands just beside normal speed in Firefox after Spotify has held the player still', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 1 });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    assert.equal(harness.media.playbackRate, 1);

    // A seek: Spotify sets 0, then normal speed again.
    harness.media.playbackRate = 0;
    assert.equal(harness.media.playbackRate, 0);
    harness.media.playbackRate = 1;
    assert.equal(harness.media.playbackRate, 1 - 0.0001);

    harness.dom.window.close();
  });

  test('leaves normal speed as it is in Chromium', async () => {
    const harness = setup();
    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 0.9 });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();

    harness.apply(true, { ...SETTINGS, keepPitch: false, speed: 1 });
    await settle();
    assert.equal(harness.media.playbackRate, 1);

    harness.dom.window.close();
  });

  test('leaves the speed Spotify sets alone while the effect is off', async () => {
    const harness = setup({ userAgent: FIREFOX_USER_AGENT });
    harness.apply(true, { ...SETTINGS, keepPitch: false });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();
    harness.apply(false);
    await settle();
    assert.equal(harness.media.playbackRate, 1);

    harness.media.playbackRate = 1.25;
    await settle();
    assert.equal(harness.media.playbackRate, 1.25);

    harness.dom.window.close();
  });

  // A podcast at a faster speed needs its pitch correction, or its voices are
  // raised (issue #235). An effect that was never on has nothing to undo.
  test('leaves a player alone until the effect is first on', async () => {
    const harness = setup();
    const { media, window } = harness;
    media.playbackRate = 1.5;
    harness.apply(false);
    for (const type of ['loadedmetadata', 'play', 'playing']) media.dispatchEvent(new window.Event(type));
    harness.apply(false, { ...SETTINGS, speed: 0.8 });
    await settle();
    assert.equal(media.playbackRate, 1.5);
    assert.equal(media.preservesPitch, true);

    // Loading the next song sets the speed back in the browser itself, so it
    // doesn't pass through the setter the engine puts on the player.
    const { set } = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate');
    set.call(media, 1);
    await settle();
    assert.equal(media.playbackRate, 1);
    assert.equal(media.preservesPitch, true);
    for (const name of ['mozPreservesPitch', 'webkitPreservesPitch']) assert.equal(media[name], undefined);
    assert.equal(FakeAudioContext.instances.length, 0);

    // That speed is also the one the player gets back.
    harness.apply(true);
    harness.apply(false);
    await settle();
    assert.equal(media.playbackRate, 1);

    harness.dom.window.close();
  });

  test('gives a podcast its speed and pitch correction back when the effect is turned off', async () => {
    for (const userAgent of [undefined, FIREFOX_USER_AGENT]) {
      const harness = setup({ userAgent });
      const { media } = harness;
      media.playbackRate = 1.5;
      media.dispatchEvent(new harness.window.Event('playing'));
      harness.apply(true, { ...SETTINGS, keepPitch: false });
      await settle();
      assert.equal(media.playbackRate, SETTINGS.speed);
      assert.equal(media.preservesPitch, false);
      // Spotify sets the speed again every few seconds.
      media.playbackRate = 1.5;
      await settle();
      assert.equal(media.playbackRate, SETTINGS.speed);

      const context = FakeAudioContext.instances[0];
      const [unchanged] = outputGains(context);
      const off = context.currentTime;
      harness.apply(false);
      await settle();
      assert.equal(media.playbackRate, 1.5);
      assert.equal(media.preservesPitch, true);
      assert.equal(unchanged.gain.valueAt(off + 0.07), 0);
      assert.equal(unchanged.gain.valueAt(off + 0.2), 1);

      // It is Spotify's alone again: another speed changes nothing else.
      const later = context.currentTime;
      media.playbackRate = 1.2;
      await settle();
      assert.equal(media.playbackRate, 1.2);
      assert.equal(media.preservesPitch, true);
      for (const time of [0.03, 0.07, 0.2]) assert.equal(unchanged.gain.valueAt(later + time), 1);

      harness.dom.window.close();
    }
  });

  // At normal speed pitch correction can't be heard, but in Chromium changing
  // it takes a silent gap. So only the first use has one, and a player that
  // goes on to a podcast gets its pitch correction back with the speed.
  test('is silent at the first use in Chromium, not at the next, and corrects the pitch of a podcast after a song', async () => {
    const harness = setup();
    const { media } = harness;
    const follows = { ...SETTINGS, keepPitch: false };
    media.dispatchEvent(new harness.window.Event('playing'));
    harness.apply(true, follows);
    await settle();
    const context = FakeAudioContext.instances[0];
    const [unchanged, processed] = outputGains(context);
    assert.equal(processed.gain.valueAt(0.07), 0);
    assert.equal(processed.gain.valueAt(0.15), 1);

    // Off and on again: the two only cross over.
    for (const enabled of [false, true, false]) {
      const start = context.currentTime;
      harness.apply(enabled, follows);
      await settle();
      assert.equal(media.playbackRate, enabled ? SETTINGS.speed : 1);
      for (const time of [0.03, 0.07, 0.2]) {
        assert.ok(Math.abs(unchanged.gain.valueAt(start + time) + processed.gain.valueAt(start + time) - 1) < 1e-9);
      }
    }

    media.playbackRate = 1.5;
    await settle();
    assert.equal(media.playbackRate, 1.5);
    assert.equal(media.preservesPitch, true);
    assert.equal(unchanged.gain.value, 1);

    harness.dom.window.close();
  });

  // A held arrow key or a dragged slider sends a change about every 16 ms.
  // Each one that came while the first still waited once started the wait
  // again, so the song stayed silent until the changes stopped.
  test('ends the silence of the first use on time while the settings keep changing', () => {
    const harness = setup();
    const { media } = harness;
    media.dispatchEvent(new harness.window.Event('playing'));
    const settings = (time) => ({ ...SETTINGS, keepPitch: false, speed: 0.6 + time / 4000, reverb: time / 8 });
    const speeds = [];
    const heard = runClock(harness, 1000, (now) => {
      if (now <= 640 && now % 16 === 0) harness.apply(true, settings(now));
      speeds.push(media.playbackRate);
    });

    // The player changes 40 ms after the first change, to the latest speed.
    assert.equal(speeds[39], 1);
    assert.equal(speeds[40], settings(32).speed);
    assert.equal(media.preservesPitch, false);
    // Silent for its click, then back for good while the changes go on. Each
    // of them aims the fade-in anew, so its last part takes a little longer.
    const effect = heard.map(([, processed]) => processed);
    assert.ok(effect.slice(0, 120).every((level) => level === 0));
    assert.ok(effect.slice(166).every((level) => level > 0.7));
    assert.ok(effect.at(-1) === 1);
    assert.equal(media.playbackRate, settings(640).speed);
    assert.equal(FakeAudioContext.instances[0].gains[2].gain.valueAt(1), 0.8 * 0.7);

    harness.dom.window.close();
  });

  test('gives a podcast its own speed and pitch correction when the effect is turned off while a change waits', async () => {
    const harness = setup();
    const { media } = harness;
    const follows = { ...SETTINGS, keepPitch: false };
    media.playbackRate = 1.5;
    media.dispatchEvent(new harness.window.Event('playing'));

    // At the first use, before the effect has changed the player at all.
    let heard = runClock(harness, 300, (now) => {
      if (now === 0) harness.apply(true, follows);
      if (now === 25) harness.apply(false);
      assert.equal(media.playbackRate, 1.5);
      assert.equal(media.preservesPitch, true);
    });
    assert.deepEqual(heard.at(-1), [1, 0]);

    // While the effect, long on, changes its pitch mode.
    harness.apply(true, follows);
    await settle();
    assert.equal(media.playbackRate, SETTINGS.speed);
    const [unchanged, processed] = outputGains(FakeAudioContext.instances[0]);
    heard = runClock(harness, 300, (now) => {
      if (now === 0) harness.apply(true, { ...follows, keepPitch: true });
      if (now !== 25) return;
      const fades = [unchanged, processed].map(({ gain }) => gain.ramps.length);
      harness.apply(false);
      // The fade under way goes on as it is.
      assert.deepEqual([unchanged, processed].map(({ gain }) => gain.ramps.length), fades);
    });
    assert.equal(media.playbackRate, 1.5);
    assert.equal(media.preservesPitch, true);
    assert.deepEqual(heard[40], [0, 0]);
    assert.deepEqual(heard[166], [1, 0]);

    harness.dom.window.close();
  });

  test('gives back a podcast that only got the effect speed because its sound could not be captured', async () => {
    const harness = setup({ mediaSourceError: new Error('protected output unavailable') });
    const { media } = harness;
    media.playbackRate = 1.5;
    media.dispatchEvent(new harness.window.Event('playing'));
    harness.apply(true, { ...SETTINGS, keepPitch: false });
    assert.equal(media.playbackRate, SETTINGS.speed);
    assert.equal(media.preservesPitch, false);

    harness.apply(false);
    await settle();
    assert.equal(media.playbackRate, 1.5);
    assert.equal(media.preservesPitch, true);

    harness.dom.window.close();
  });

  test('keeps Spotify speed available when its Web Audio source fails', () => {
    const error = new Error('protected output unavailable');
    const harness = setup({ mediaSourceError: error });
    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));

    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(harness.warnings.length, 1);

    harness.dom.window.close();
  });

  test('does not touch restored Spotify state until encrypted playback has started', () => {
    const harness = setup();
    harness.apply(true);

    assert.equal(FakeAudioContext.instances.length, 0);
    assert.equal(harness.media.playbackRate, 1);

    harness.media.dispatchEvent(new harness.window.Event('playing'));

    assert.equal(FakeAudioContext.instances.length, 1);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);

    harness.dom.window.close();
  });

  test('normalizes untrusted page-world settings before applying them', async () => {
    const harness = setup();
    harness.apply(true, {
      speed: Number.POSITIVE_INFINITY,
      reverb: 200,
      echo: -1,
      pan: -250,
      width: 500,
      keepPitch: 'true',
      saturation: Number.NaN,
      eqLow: -30,
      eqMid: 30,
      eqHigh: '12'
    });
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await settle();

    const context = FakeAudioContext.instances[0];
    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.media.preservesPitch, false);
    assert.deepEqual(
      context.filters.map(({ gain }) => gain.value),
      [-12, 12, 0]
    );
    assert.equal(context.gains[2].gain.value, 0.7);
    assert.equal(context.gains[3].gain.value, 0);
    assert.equal(context.gains[4].gain.value, 0);
    assert.equal(context.panners[0].pan.value, -1);

    harness.dom.window.close();
  });

  test('does not enable processing for non-boolean page-world values', () => {
    const harness = setup();
    harness.apply('true');
    harness.media.dispatchEvent(new harness.window.Event('playing'));

    assert.equal(FakeAudioContext.instances.length, 0);
    assert.equal(harness.media.playbackRate, 1);
    assert.equal(
      harness.statusMessages.filter(({ type }) => type === 'STATUS').at(-1).processingActive,
      false
    );

    harness.dom.window.close();
  });

  test('turns itself off when the bridge stops answering and accepts a new one', async (t) => {
    const harness = setup({ bridge: false });
    t.after(() => harness.dom.window.close());
    const wait = () => new Promise((resolve) => setTimeout(resolve, 300));
    let bridgeRunning = true;
    harness.window.document.addEventListener('SLOWED_REVERB_SPOTIFY_CHECK', (event) => {
      if (bridgeRunning) event.preventDefault();
    });

    harness.apply(true);
    harness.media.dispatchEvent(new harness.window.Event('playing'));
    await wait();
    assert.equal(harness.media.playbackRate, SETTINGS.speed);

    // Firefox removes the bridge when the extension is turned off.
    bridgeRunning = false;
    await wait();
    // Let the fade back to the unchanged path play out.
    FakeAudioContext.advance(1);
    const context = FakeAudioContext.instances[0];
    assert.equal(harness.media.playbackRate, 1);
    assert.deepEqual(
      context.gains
        .filter((node) => node.connections.some(({ target }) => target === context.destination))
        .map(({ gain }) => gain.value),
      [1, 0]
    );
    assert.equal(
      harness.statusMessages.filter(({ type }) => type === 'STATUS').at(-1).processingActive,
      false
    );

    // Turned back on, Firefox injects a new bridge into the same page.
    bridgeRunning = true;
    harness.window.dispatchEvent(
      new harness.window.MessageEvent('message', {
        source: harness.window,
        data: { channel: 'SLOWED_REVERB_SPOTIFY', type: 'BRIDGE_READY' }
      })
    );
    assert.equal(harness.statusMessages.at(-2).type, 'READY');
    assert.equal(harness.statusMessages.at(-2).bridgeCheck, true);
    // The bridge compares these with its own version.
    const { version } = JSON.parse(fs.readFileSync(`${root}/extension/manifest.json`, 'utf8'));
    assert.equal(harness.statusMessages.at(-2).version, version);
    assert.equal(harness.statusMessages.at(-1).type, 'STATUS');
    assert.equal(harness.statusMessages.at(-1).version, version);
    harness.apply(true);
    await wait();
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(FakeAudioContext.instances.length, 1);
  });

  // The player's audio context sleeps once it hasn't played for a minute
  // (tests/content.test.js has the same for YouTube, in more detail).
  const MINUTE = 60_000;
  // Until the first check after a minute.
  const OVER_A_MINUTE = MINUTE + 1000;
  function setPlayer(harness, state, ...events) {
    for (const [name, value] of Object.entries(state)) {
      Object.defineProperty(harness.media, name, { configurable: true, value });
    }
    for (const type of events) harness.media.dispatchEvent(new harness.window.Event(type));
  }
  async function playingHarness(options) {
    const harness = setup(options);
    harness.apply(true);
    setPlayer(harness, { paused: false }, 'play', 'playing');
    await settle();
    await harness.letTimePass(1000);
    harness.context = FakeAudioContext.instances[0];
    return harness;
  }
  async function sleepingHarness() {
    const harness = await playingHarness();
    setPlayer(harness, { paused: true }, 'pause');
    await harness.letTimePass(OVER_A_MINUTE);
    assert.equal(harness.context.state, 'suspended');
    harness.context.asked.length = 0;
    return harness;
  }

  // What the engine asked of the context. It asks for the start of a song
  // twice, at its play and its playing event, which counts as once.
  function asked({ context }) {
    return context.asked.filter((request, index) => request !== context.asked[index - 1]);
  }

  for (const [title, state, event] of [
    ['is paused', { paused: true }, 'pause'],
    ['has ended', { ended: true }, 'ended'],
    ['is unloaded', { paused: true }, 'emptied']
  ]) {
    test(`lets the audio context sleep a minute after the song ${title}`, async () => {
      const harness = await playingHarness();
      setPlayer(harness, state, event);
      await harness.letTimePass(MINUTE - 1000);
      assert.deepEqual(asked(harness), []);
      await harness.letTimePass(2000);
      assert.deepEqual(asked(harness), ['suspend']);
    });
  }

  for (const [title, state, event] of [
    ['is only paused for a shorter time', { paused: false }, 'play'],
    ['waits for data', { paused: false, readyState: 1 }, 'waiting']
  ]) {
    test(`keeps the audio context running while the song ${title}`, async () => {
      const harness = await playingHarness();
      setPlayer(harness, { paused: true }, 'pause');
      await harness.letTimePass(MINUTE - 1000);
      setPlayer(harness, state, event);
      await harness.letTimePass(OVER_A_MINUTE);
      assert.deepEqual(asked(harness), []);
    });
  }

  // Which doesn't say when the sound output fails.
  test('keeps the audio context running in an old Chromium', async (t) => {
    delete FakeAudioContext.prototype.onerror;
    t.after(() => (FakeAudioContext.prototype.onerror = null));
    const harness = await playingHarness();
    assert.equal(harness.context.listeners.size, 0);
    setPlayer(harness, { paused: true }, 'pause');
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(asked(harness), []);
  });

  // Each of these is enough by itself.
  for (const [title, signal] of [
    ['its play event', (harness) => setPlayer(harness, {}, 'play')],
    ['its playing event', (harness) => setPlayer(harness, {}, 'playing')],
    ['a click', (harness) => harness.window.document.dispatchEvent(new harness.window.Event('click'))],
    ['no event at all', (harness) => harness.letTimePass(300)]
  ]) {
    test(`wakes for a song that starts, from ${title}`, async () => {
      const harness = await sleepingHarness();
      setPlayer(harness, { paused: false });
      await signal(harness);
      await settle();
      assert.deepEqual(asked(harness), ['resume']);
      await harness.letTimePass(OVER_A_MINUTE);
      assert.deepEqual(asked(harness), ['resume']);
    });
  }

  test('sleeps on through clicks and what Spotify does to a paused player', async () => {
    const harness = await sleepingHarness();
    for (let index = 0; index < 3; index++) {
      harness.window.document.dispatchEvent(new harness.window.Event('click'));
      harness.media.playbackRate = 1;
      setPlayer(harness, {}, 'emptied', 'loadedmetadata', 'ratechange');
    }
    await settle();
    assert.deepEqual(asked(harness), []);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
  });

  test('still starts a context the browser held back at a click, with nothing playing', async () => {
    const harness = await playingHarness();
    setPlayer(harness, { paused: true }, 'pause');
    harness.context.state = 'suspended';
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(asked(harness), []);
    harness.window.document.dispatchEvent(new harness.window.Event('click'));
    assert.deepEqual(asked(harness), ['resume']);
    await settle();
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(asked(harness), ['resume', 'suspend']);
  });

  // A setting can put an effect into the graph while the context's clock
  // stands still, and one it no longer uses leaves as the song wakes it.
  test('changes which effects are at work around the sleep', async () => {
    const harness = await sleepingHarness();
    harness.apply(true, { ...SETTINGS, reverb: 0, saturation: 0 });
    await settle();
    assert.deepEqual(atWork(), BOTH);
    assert.deepEqual(asked(harness), []);
    setPlayer(harness, { paused: false }, 'play', 'playing');
    await settle();
    assert.deepEqual(asked(harness), ['resume']);
    assert.deepEqual(atWork(), RESTING);

    setPlayer(harness, { paused: true }, 'pause');
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(asked(harness), ['resume', 'suspend']);
    harness.apply(true);
    await settle();
    assert.deepEqual(atWork(), BOTH);
    assert.deepEqual(asked(harness), ['resume', 'suspend']);
    setPlayer(harness, { paused: false }, 'play', 'playing');
    await settle();
    assert.deepEqual(asked(harness), ['resume', 'suspend', 'resume']);
    assert.deepEqual(atWork(), BOTH);
    assert.equal(harness.context.gains[2].gain.value, 0.35);
    assert.deepEqual(outputGains(harness.context).map(({ gain }) => gain.value), [0, 1]);
  });

  test('never goes to sleep on a change that is still waiting', async () => {
    const harness = await playingHarness();
    setPlayer(harness, { paused: true }, 'pause');
    await harness.letTimePass(MINUTE - 300);
    harness.apply(false);
    await settle();
    assert.equal(harness.media.preservesPitch, false);
    await harness.letTimePass(1000);
    assert.deepEqual(asked(harness), []);
    await harness.letTimePass(MINUTE);
    assert.deepEqual(asked(harness), ['suspend']);
  });

  for (const [title, change] of [
    ['a setting', (harness) => harness.apply(true, { ...SETTINGS, reverb: 100 })],
    ['a change of pitch mode', (harness) => harness.apply(true, { ...SETTINGS, keepPitch: false })],
    ['the effect turned off', (harness) => harness.apply(false)]
  ]) {
    test(`has ${title} in place for the next song without waking`, async () => {
      const harness = await sleepingHarness();
      const { context, media } = harness;
      const outputs = outputGains(context).map(({ gain }) => gain);
      const now = context.currentTime;
      change(harness);
      assert.equal(media.preservesPitch, title === 'a setting' ? SETTINGS.keepPitch : false);
      const wet = title === 'a setting' ? 0.7 : (SETTINGS.reverb / 100) * 0.7;
      const heard = () => {
        for (let time = now; time < now + 0.4; time += 0.005) {
          assert.deepEqual(outputs.map((gain) => gain.valueAt(time)), title === 'the effect turned off' ? [1, 0] : [0, 1]);
          assert.equal(context.gains[2].gain.valueAt(time), wet);
        }
      };
      await harness.letTimePass(1000);
      await settle();
      heard();
      assert.deepEqual(asked(harness), []);

      setPlayer(harness, { paused: false }, 'play', 'playing');
      await settle();
      assert.deepEqual(asked(harness), ['resume']);
      heard();
    });
  }

  test('leaves nothing of a silent gap behind when the sound output fails in it', async () => {
    const harness = await playingHarness();
    const { context } = harness;
    const outputs = outputGains(context).map(({ gain }) => gain);
    const changed = { ...SETTINGS, keepPitch: false };
    harness.apply(true, changed);
    await settle(0);
    assert.equal(harness.media.preservesPitch, false);
    context.listeners.get('error')();
    harness.apply(true, changed);
    const now = context.currentTime;
    for (let time = now; time < now + 0.4; time += 0.005) {
      assert.deepEqual(outputs.map((gain) => gain.valueAt(time)), [0, 1]);
    }
  });

  test('tries a sound output that failed again, for a song and not too often', async () => {
    const harness = await sleepingHarness();
    const { context } = harness;
    context.failures = 2;
    setPlayer(harness, { paused: false }, 'play');
    await harness.letTimePass(900);
    assert.deepEqual(asked(harness), ['resume', 'suspend']);
    await harness.letTimePass(400);
    assert.deepEqual(asked(harness), ['resume', 'suspend', 'resume', 'suspend']);
    // Nothing to try it for, until a song starts again.
    setPlayer(harness, { paused: true }, 'pause');
    await harness.letTimePass(5000);
    assert.equal(asked(harness).length, 4);
    setPlayer(harness, { paused: false }, 'play');
    await settle();
    assert.deepEqual(asked(harness).slice(4), ['resume']);
    assert.equal(context.state, 'running');
  });

  test('tries a sound output that failed again without the check on the bridge', async () => {
    const harness = await sleepingHarness();
    harness.context.failures = 3;
    setPlayer(harness, { paused: false }, 'play');
    harness.stopChecks();
    await harness.letTimePass(3500);
    assert.equal(harness.context.failures, 0);
    assert.equal(harness.context.state, 'running');
  });

  test('goes on looking for a song once the extension is gone, until one plays', async () => {
    const harness = await sleepingHarness();
    const { context, statusMessages, window } = harness;
    window.document.addEventListener('SLOWED_REVERB_SPOTIFY_CHECK', (event) => event.stopImmediatePropagation(), true);
    await harness.letTimePass(300);
    const told = statusMessages.length;
    await harness.letTimePass(5000);
    assert.deepEqual(asked(harness), []);
    assert.equal(statusMessages.length, told);
    // No event says so, and the sound output fails at first.
    context.failures = 2;
    setPlayer(harness, { paused: false });
    await harness.letTimePass(3000);
    assert.equal(context.failures, 0);
    assert.equal(context.state, 'running');
    assert.deepEqual(outputGains(context).map(({ gain }) => gain.value), [1, 0]);

    // From then on the context just runs.
    context.asked.length = 0;
    setPlayer(harness, { paused: true }, 'pause');
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(asked(harness), []);
  });

  // Whatever keeps the context from running, a song that plays gets it back
  // without another sign from the page.
  test('starts over after ten seconds when the browser does not answer', async () => {
    const harness = await sleepingHarness();
    const { context } = harness;
    context.held = new Promise(() => {});
    setPlayer(harness, { paused: false }, 'play');
    await harness.letTimePass(9000);
    assert.deepEqual(asked(harness), ['resume']);
    context.held = null;
    await harness.letTimePass(2000);
    assert.deepEqual(asked(harness), ['resume', 'suspend', 'resume']);
    assert.equal(context.state, 'running');
  });

  // Firefox's players don't wait for the context, so the engine holds a
  // player whose context sleeps at speed 0 (tests/content.test.js has the same
  // for YouTube). The two things that can go wrong are a song that runs on
  // unheard, and, far worse, one that is left standing still.
  describe('while the audio context sleeps in Firefox', () => {
    const FIVE_MINUTES = 5 * MINUTE;
    const OVER_FIVE_MINUTES = FIVE_MINUTES + 1000;
    const SPEED = SETTINGS.speed;
    const NEVER = new Promise(() => {});

    // The speed Firefox itself plays at, which other extensions see too.
    const native = ({ window }) => Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate');
    const realSpeed = (harness) => native(harness).get.call(harness.media);
    const setFromOutside = (harness, speed) => native(harness).set.call(harness.media, speed);
    const play = (harness) => setPlayer(harness, { paused: false, ended: false }, 'play', 'playing');
    const pause = (harness) => setPlayer(harness, { paused: true }, 'pause');
    // Loading puts a player back to normal speed and stops it, and tells of
    // it a moment later.
    function load(harness) {
      setPlayer(harness, { paused: true, ended: false });
      setFromOutside(harness, 1);
    }
    const loaded = (harness) => setPlayer(harness, {}, 'loadstart', 'loadedmetadata');
    // A sound output that opens when the test says so.
    function openLater({ context }) {
      let open;
      context.held = new Promise((resolve) => (open = resolve));
      return async () => {
        context.held = null;
        context.state = 'running';
        open();
        await settle(0);
      };
    }
    function isFree(harness, speed) {
      assert.equal(realSpeed(harness), speed);
      assert.equal(harness.media.playbackRate, speed);
    }
    function isHeld(harness, speed) {
      assert.equal(realSpeed(harness), 0);
      assert.equal(harness.media.playbackRate, speed);
    }
    async function asleepInFirefox() {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT });
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.equal(harness.context.state, 'suspended');
      harness.context.asked.length = 0;
      return { harness };
    }
    // Told to play, with the sound output still opening.
    async function waitingInFirefox() {
      const { harness } = await asleepInFirefox();
      const open = openLater(harness);
      play(harness);
      await settle(0);
      isHeld(harness, SPEED);
      return { harness, open };
    }

    test('holds the song, after five minutes and not before', async () => {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT });
      assert.equal(harness.context.listeners.size, 0);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      pause(harness);
      await harness.letTimePass(FIVE_MINUTES - 1000);
      assert.deepEqual(harness.context.asked, []);
      isFree(harness, SPEED);
      await harness.letTimePass(2000);
      isHeld(harness, SPEED);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.deepEqual(harness.context.asked, ['suspend']);
      isHeld(harness, SPEED);
    });

    // Each of these has to be enough by itself.
    for (const [title, signal] of [
      ['its play event', (harness) => setPlayer(harness, {}, 'play')],
      ['its playing event', (harness) => setPlayer(harness, {}, 'playing')],
      ['a click', (harness) => harness.window.document.dispatchEvent(new harness.window.Event('click'))],
      ['no event at all', (harness) => harness.letTimePass(300)]
    ]) {
      test(`lets a song go once the sound output is open, from ${title}`, async () => {
        const { harness } = await asleepInFirefox();
        const open = openLater(harness);
        setPlayer(harness, { paused: false });
        await signal(harness);
        await harness.letTimePass(2000);
        assert.deepEqual(harness.context.asked, ['resume']);
        isHeld(harness, SPEED);
        await open();
        isFree(harness, SPEED);
        // For good, and without a fade of its own.
        await harness.letTimePass(OVER_FIVE_MINUTES);
        isFree(harness, SPEED);
        assert.deepEqual(harness.context.asked, ['resume']);
        assert.deepEqual(outputGains(harness.context).map(({ gain }) => gain.value), [0, 1]);
      });
    }

    // Firefox answers resume() only once the context runs, so with no sound
    // output it never does.
    test('lets a song go after three seconds without a sound output, and holds no other', async () => {
      const { harness, open } = await waitingInFirefox();
      const { context } = harness;
      await harness.letTimePass(2900);
      isHeld(harness, SPEED);
      await harness.letTimePass(200);
      isFree(harness, SPEED);
      // Asked for again as long as it plays, but not over and over.
      await harness.letTimePass(9000);
      assert.ok(context.asked.length >= 3 && context.asked.length <= 5, String(context.asked));
      assert.ok(context.asked.every((request) => request === 'resume'));
      isFree(harness, SPEED);

      // Nor does the next song wait, or a new start after a pause.
      load(harness);
      loaded(harness);
      play(harness);
      await settle(0);
      isFree(harness, SPEED);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      play(harness);
      isFree(harness, SPEED);

      // The output is back. The next sleep is one like the first.
      await open();
      isFree(harness, SPEED);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.equal(context.state, 'suspended');
      isHeld(harness, SPEED);
      play(harness);
      await settle(0);
      isFree(harness, SPEED);
    });

    test('lets a song go at once when the browser refuses the context', async () => {
      const { harness } = await asleepInFirefox();
      harness.context.held = Promise.reject(new Error('InvalidStateError'));
      play(harness);
      await settle(0);
      isFree(harness, SPEED);
    });

    test('lets a song go when asking for the context fails outright', async () => {
      const { harness } = await asleepInFirefox();
      harness.window.addEventListener('error', (event) => event.preventDefault());
      harness.context.resume = () => {
        throw new Error('it failed');
      };
      setPlayer(harness, { paused: false }, 'play');
      await harness.letTimePass(3100);
      assert.equal(realSpeed(harness), SPEED);
    });

    // Its page stays open with the engine in it, and nobody looks after it.
    for (const [title, start] of [
      ['asleep', asleepInFirefox],
      ['waiting for the sound output', waitingInFirefox]
    ]) {
      for (const opens of [true, false]) {
        test(`lets the player go for good when the extension is gone while ${title} and the output ${opens ? 'opens' : 'never opens'}`, async () => {
          const { harness, open } = await start();
          const { context, statusMessages, window } = harness;
          if (!opens) context.held = NEVER;
          window.document.addEventListener('SLOWED_REVERB_SPOTIFY_CHECK', (event) => event.stopImmediatePropagation(), true);
          await harness.letTimePass(300);
          if (opens) await open?.();
          await harness.letTimePass(opens ? 0 : 3100);
          await settle(0);
          isFree(harness, 1);
          assert.deepEqual(outputGains(context).map(({ gain }) => gain.value), [1, 0]);

          // Whatever comes then, the player is not held again.
          const told = statusMessages.length;
          pause(harness);
          await harness.letTimePass(OVER_FIVE_MINUTES);
          isFree(harness, 1);
          load(harness);
          loaded(harness);
          setPlayer(harness, { paused: false }, 'play');
          await settle(0);
          isFree(harness, 1);
          assert.equal(context.state, opens ? 'running' : 'suspended');
          assert.ok(statusMessages.length - told <= 1, String(statusMessages.length - told));
          // Asked for until it runs, whatever kept it from running before.
          pause(harness);
          context.held = null;
          await harness.letTimePass(4000);
          assert.equal(context.state, 'running');
          await harness.letTimePass(300);
          assert.equal(harness.checks(), 0);
        });
      }
    }

    // Spotify sets its player back to normal speed every few seconds, and to 0
    // while it seeks.
    test("goes on after Spotify's own requests, and stands still for as long as Spotify holds it", async () => {
      const { harness, open } = await waitingInFirefox();
      const { media } = harness;
      media.playbackRate = 1;
      isHeld(harness, SPEED);
      media.playbackRate = 0;
      setPlayer(harness, {}, 'seeking');
      isHeld(harness, 0);
      media.playbackRate = 1;
      setPlayer(harness, {}, 'seeked');
      isHeld(harness, SPEED);

      // The output opens in the middle of a seek.
      media.playbackRate = 0;
      await open();
      isFree(harness, 0);
      media.playbackRate = 1;
      await settle(0);
      isFree(harness, SPEED);
      assert.throws(() => { media.playbackRate = 'fast'; }, { name: 'TypeError' });
      isFree(harness, SPEED);
    });

    for (const [title, start] of [
      ['asleep', asleepInFirefox],
      ['waiting for the sound output', waitingInFirefox]
    ]) {
      test(`holds the next song too when it is loaded while ${title}`, async () => {
        const { harness, open } = await start();
        // With the speed read and set again around it, as YouTube does.
        load(harness);
        assert.equal(harness.media.playbackRate, 1);
        harness.media.playbackRate = 1;
        assert.equal(realSpeed(harness), 0);
        load(harness);
        setPlayer(harness, {}, 'loadstart');
        assert.equal(realSpeed(harness), 0);
        loaded(harness);
        await settle(0);
        isHeld(harness, SPEED);
        const openNow = open ?? openLater(harness);
        play(harness);
        await settle(0);
        isHeld(harness, SPEED);
        await openNow();
        isFree(harness, SPEED);
      });
    }

    // With the effect off and its own pitch correction back, a player is
    // Spotify's alone: a podcast.
    async function podcast(harness, speed = 1.5) {
      harness.apply(false);
      harness.media.playbackRate = speed;
      await settle(0);
      assert.equal(harness.media.preservesPitch, true);
    }

    for (const [title, prepare, speed] of [
      ['song', () => {}, SPEED],
      ['podcast', podcast, 1]
    ]) {
      test(`gives a ${title} loaded just as the output opens its speed all the same`, async () => {
        const { harness, open } = await waitingInFirefox();
        await prepare(harness);
        load(harness);
        await open();
        loaded(harness);
        play(harness);
        await settle(0);
        isFree(harness, speed);
      });
    }

    test('keeps the song through a pause and another start while it waits', async () => {
      const { harness, open } = await waitingInFirefox();
      const { context } = harness;
      pause(harness);
      await harness.letTimePass(500);
      play(harness);
      isHeld(harness, SPEED);
      assert.deepEqual(context.asked, ['resume']);
      // Paused as the output opens, it can sleep again.
      pause(harness);
      await open();
      isFree(harness, SPEED);
      await harness.letTimePass(FIVE_MINUTES - 1000);
      assert.deepEqual(context.asked, ['resume']);
      await harness.letTimePass(2000);
      assert.deepEqual(context.asked, ['resume', 'suspend']);
      isHeld(harness, SPEED);
    });

    test('waits for a song that starts just as the context goes to sleep', async () => {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT });
      pause(harness);
      const { context } = harness;
      const { suspend } = context;
      let open;
      context.suspend = function () {
        const done = suspend.call(this);
        open = openLater(harness);
        play(harness);
        return done;
      };
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.deepEqual(context.asked, ['suspend', 'resume']);
      isHeld(harness, SPEED);
      await open();
      isFree(harness, SPEED);
    });

    test('gives back the speed a setting or Spotify chose meanwhile', async () => {
      const { harness } = await asleepInFirefox();
      harness.apply(true, { ...SETTINGS, speed: 0.6 });
      isHeld(harness, 0.6);
      harness.apply(false);
      isHeld(harness, 1);
      await podcast(harness);
      isHeld(harness, 1.5);
      // Or another extension, which works outside the page.
      setFromOutside(harness, 1.25);
      await harness.letTimePass(300);
      isHeld(harness, 1.25);
      // Just before the song starts too.
      setFromOutside(harness, 1.75);
      await settle(0);
      const open = openLater(harness);
      setPlayer(harness, { paused: false }, 'play');
      isHeld(harness, 1.75);
      await open();
      isFree(harness, 1.75);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      setFromOutside(harness, 1.25);
      setPlayer(harness, { paused: false }, 'play');
      await settle(0);
      isFree(harness, 1.25);
      assert.equal(harness.media.preservesPitch, true);
    });

    test('holds a song against another extension, and gives it its speed again when that puts back a 0', async () => {
      const { harness, open } = await waitingInFirefox();
      const read = realSpeed(harness);
      setFromOutside(harness, 1.5);
      await settle(0);
      isHeld(harness, SPEED);
      await open();
      setFromOutside(harness, read);
      await settle(0);
      isFree(harness, SPEED);
    });

    // With the effect off nothing else gives a podcast its speed again.
    test('gives a podcast its speed again when another extension puts back a 0', async () => {
      const { harness, open } = await waitingInFirefox();
      await podcast(harness);
      const read = realSpeed(harness);
      // Meanwhile it is held against that extension at once.
      setFromOutside(harness, 1.25);
      await settle(0);
      isHeld(harness, 1.25);
      harness.media.playbackRate = 1.5;
      await open();
      isFree(harness, 1.5);
      setFromOutside(harness, read);
      await harness.letTimePass(300);
      isFree(harness, 1.5);
      // Not when Spotify wants it to stand still.
      harness.media.playbackRate = 0;
      await harness.letTimePass(1000);
      isFree(harness, 0);
    });

    test('leaves a 0 alone that it has nothing to do with', async () => {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT });
      await podcast(harness);
      setFromOutside(harness, 0);
      await harness.letTimePass(1000);
      isFree(harness, 0);
    });

    test('does not go around in circles with an extension that guards its speed', async () => {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT });
      let rounds = 0;
      harness.media.addEventListener('ratechange', () => {
        if (realSpeed(harness) === SPEED) return;
        rounds++;
        // Circles that never end would hang the test.
        if (rounds < 1000) setFromOutside(harness, SPEED);
      });
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      await settle(0);
      await harness.letTimePass(5000);
      await settle(0);
      assert.ok(rounds > 0 && rounds < 30, String(rounds));
      play(harness);
      await settle(0);
      isFree(harness, SPEED);
    });

    test('sleeps while Spotify holds its player still, and goes on when Spotify does', async () => {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT });
      harness.media.playbackRate = 0;
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.equal(harness.context.state, 'suspended');
      isHeld(harness, 0);
      harness.media.playbackRate = 1;
      isHeld(harness, SPEED);
      play(harness);
      await settle(0);
      isFree(harness, SPEED);
    });

    test('keeps the context running when speed 0 is not let through', async () => {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT, slowest: 0.1 });
      await podcast(harness);
      pause(harness);
      let changes = 0;
      harness.media.addEventListener('ratechange', () => changes++);
      await harness.letTimePass(2 * OVER_FIVE_MINUTES);
      await settle(0);
      assert.deepEqual(harness.context.asked, []);
      isFree(harness, 1.5);
      // Tried again only every five minutes: held and given back each time.
      assert.ok(changes <= 4, String(changes));
    });

    // Whatever else keeps the context from running there, songs play on.
    test('never holds a player for a context it did not put to sleep', async () => {
      const harness = await playingHarness({ userAgent: FIREFOX_USER_AGENT });
      harness.context.state = 'suspended';
      await harness.letTimePass(20_000);
      isFree(harness, SPEED);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      isFree(harness, SPEED);
      assert.deepEqual(harness.context.asked, []);
      // Nor does the engine wait for it once the extension is gone.
      harness.window.document.addEventListener('SLOWED_REVERB_SPOTIFY_CHECK', (event) => event.stopImmediatePropagation(), true);
      await harness.letTimePass(300);
      assert.equal(harness.checks(), 0);
    });
  });
});
