'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const { afterEach, describe, test } = require('node:test');
const { JSDOM } = require('jsdom');

const { FakeAudioContext } = require('./helpers/content-harness');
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
let engineWork = { timers: new Set(), rateReports: 0, delays: [] };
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
  const work = { timers: new Set(), rateReports: 0, delays: [] };
  engineWork = work;
  const { setTimeout: windowSetTimeout, clearTimeout: windowClearTimeout } = window;
  window.setTimeout = (callback, delay, ...args) => {
    const id = windowSetTimeout(() => {
      work.timers.delete(id);
      callback(...args);
    }, delay);
    work.timers.add(id);
    work.delays.push(delay);
    return id;
  };
  window.clearTimeout = (id) => {
    work.timers.delete(id);
    windowClearTimeout(id);
  };
  const playbackRate = Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate');
  Object.defineProperty(window.HTMLMediaElement.prototype, 'playbackRate', {
    ...playbackRate,
    set(value) {
      const before = playbackRate.get.call(this);
      playbackRate.set.call(this, value);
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

  return { apply, dom, media, statusMessages, timerDelays: work.delays, warnings, window };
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
});
