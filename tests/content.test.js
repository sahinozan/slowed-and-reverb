'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { FakeAudioContext, branchesAtWork, createContentHarness, inputsOf } = require('./helpers/content-harness');
const { flushPromises, waitFor } = require('./helpers/browser-api');

const SETTINGS = {
  speed: 0.7,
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

const REMEMBERED = { enabled: true, settings: SETTINGS, url: 'https://www.youtube.com/watch?v=previous' };

// The two gains that play to the speakers: the unchanged path, then the effect.
function outputGains(context) {
  return context.gains.filter((node) =>
    node.connections.some((connection) => connection.target === context.destination)
  );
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

function close(harness) {
  harness.dom.window.close();
}

describe('content script audio processing', () => {
  test('builds the audio graph and applies every setting', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));

    assert.equal(harness.context, undefined);

    assert.equal(
      (await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true })).success,
      true
    );

    const { context, media } = harness;
    assert.equal(context.sources.length, 1);
    assert.equal(media.crossOrigin, null);
    assert.equal(media.playbackRate, 0.7);
    assert.equal(media.preservesPitch, true);
    assert.equal(context.gains[0].channelCount, 2);
    assert.equal(context.gains[0].channelCountMode, 'explicit');
    assert.equal(context.gains[0].channelInterpretation, 'speakers');
    assert.deepEqual(
      context.filters.map(({ type, frequency, Q, gain }) => ({
        type,
        frequency: frequency.value,
        q: Q.value,
        gain: gain.value
      })),
      [
        { type: 'lowshelf', frequency: 200, q: 0, gain: 2 },
        { type: 'peaking', frequency: 1000, q: 1, gain: -3 },
        { type: 'highshelf', frequency: 4000, q: 0, gain: 4 }
      ]
    );
    assert.equal(context.gains[1].gain.value, 0.85);
    assert.equal(context.gains[2].gain.value, 0.35);
    assert.equal(context.gains[3].gain.value, 0.2);
    assert.equal(context.gains[4].gain.value, 0.18);
    assert.equal(context.gains[5].gain.value, 1.5);
    // The mix on its way to the limiter, turned down by three quarters of
    // the largest equalizer boost (4 dB here): see the limiter stage.
    assert.equal(context.gains[6].connections[0].target.type, 'splitter');
    assert.equal(context.gains[6].gain.value, 10 ** (-3 / 20));
    assert.equal(context.panners[0].pan.value, -0.25);
    assert.equal(context.waveShapers[0].curve.length, 1024);
    assert.deepEqual(
      ['threshold', 'knee', 'ratio', 'attack', 'release'].map(
        (key) => context.compressors[0][key].value
      ),
      [-3, 3, 20, 0.003, 0.25]
    );
  });

  test('fades settings instead of switching them', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const context = harness.getContext();
    const processed = outputGains(context)[1];

    await harness.dispatch({
      type: 'UPDATE_AUDIO',
      settings: { ...SETTINGS, reverb: 0, speed: 0.9 },
      enabled: true
    });
    // Changes start 20 ms ahead and take 25 ms.
    assert.deepEqual(ramps(context.gains[2].gain).at(-1), { to: 0, endTime: 1.045 });
    // Chromium changes speed without a click, so the output carries on.
    assert.deepEqual(ramps(processed.gain).at(-1), { to: 1, endTime: 1.045 });
    assert.equal(harness.media.playbackRate, 0.9);
  });

  test('stays silent while the player changes its pitch mode', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const context = harness.getContext();
    const [bypass, processed] = outputGains(context);

    const answer = harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: false });
    // Until the output has faded out, the player keeps its pitch mode. The
    // wait is short on purpose: the check is that nothing has changed yet.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(harness.media.preservesPitch, true);
    await answer;

    assert.equal(harness.media.preservesPitch, false);
    // Both fade out over 10 ms, stay silent 80 ms, then fade to their new level.
    assert.deepEqual(ramps(bypass.gain).slice(-2), [
      { to: 0, endTime: 1.03 },
      { to: 1, endTime: 1.105 }
    ]);
    assert.deepEqual(ramps(processed.gain).slice(-2), [
      { to: 0, endTime: 1.03 },
      { to: 0, endTime: 1.105 }
    ]);
  });

  test('carries on from a change still under way without jumping', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const context = harness.getContext();
    const wet = context.gains[2].gain;

    // Reverb up, then back down while the first fade is still under way.
    await harness.dispatch(
      { type: 'UPDATE_AUDIO', settings: { ...SETTINGS, reverb: 100 }, enabled: true },
      { advance: 0 }
    );
    context.currentTime = 1.03;
    await harness.dispatch(
      { type: 'UPDATE_AUDIO', settings: { ...SETTINGS, reverb: 0 }, enabled: true },
      { advance: 0 }
    );

    assert.equal(wet.valueAt(1.05), 0.7);
    assert.equal(wet.valueAt(1.2), 0);
    assert.ok(largestStep(wet, 1, 1.2) < 0.05);
  });

  test('keeps a fading-out output silent when another change arrives', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const context = harness.getContext();
    const processed = outputGains(context)[1];

    // A change of pitch mode fades the output out from 1.02 to 1.03 s; a
    // reverb change arrives halfway through.
    await harness.dispatch(
      { type: 'UPDATE_AUDIO', settings: { ...SETTINGS, keepPitch: false }, enabled: true },
      { advance: 0 }
    );
    context.currentTime = 1.025;
    await harness.dispatch(
      { type: 'UPDATE_AUDIO', settings: { ...SETTINGS, keepPitch: false, reverb: 0 }, enabled: true },
      { advance: 0 }
    );

    assert.equal(processed.gain.valueAt(1.05), 0);
    assert.equal(processed.gain.valueAt(1.2), 1);
    // The 10 ms fade-out moves 0.1 a millisecond; a jump would be far more.
    assert.ok(largestStep(processed.gain, 1, 1.2) <= 0.1 + 1e-9);
  });

  test('keeps the silence an earlier change needs when a later one is taken back', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const context = harness.getContext();
    const processed = outputGains(context)[1];
    const withPitch = (keepPitch) => ({
      type: 'UPDATE_AUDIO',
      settings: { ...SETTINGS, keepPitch },
      enabled: true
    });

    // The player changes its pitch mode at 1.00 s, so its click needs
    // silence until 1.08 s.
    await harness.dispatch(withPitch(false), { advance: 0 });
    // Another change is asked for, then taken back before it happens.
    const askedFor = harness.dispatch(withPitch(true), { advance: 0 });
    await harness.dispatch(withPitch(false), { advance: 0 });
    await askedFor;

    assert.equal(harness.media.preservesPitch, false);
    assert.equal(processed.gain.valueAt(1.07), 0);
    assert.equal(processed.gain.valueAt(1.2), 1);
  });

  // The reverb and the saturation are most of what the graph costs, also at
  // 0, so each is in the graph only from its first use in a song.
  const PLAIN = { ...SETTINGS, reverb: 0, saturation: 0 };
  const NEITHER = { reverb: 0, impulse: false, saturation: 0, echo: 2 };
  const SATURATION = { ...NEITHER, saturation: 1 };
  const BOTH = { ...SATURATION, reverb: 1, impulse: true };
  // Out of the graph, with nothing to build when it is used again.
  const RESTING = { ...NEITHER, impulse: true };

  // A page with the effect on.
  async function pageWith(t, settings) {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    const { window } = harness;
    const set = (next, enabled = true, options) =>
      harness.dispatch({ type: 'UPDATE_AUDIO', settings: next, enabled }, options);
    // Straight to the engine, with no time passing after it.
    const send = (next, enabled = true) => window.dispatchEvent(
      new window.MessageEvent('message', {
        source: window,
        data: { channel: 'SLOWED_REVERB_YOUTUBE', type: 'APPLY', settings: next, enabled }
      })
    );
    const startSong = () => harness.media.dispatchEvent(new window.Event('play'));
    await set(settings);
    return { harness, set, send, startSong, context: harness.getContext(), atWork: () => branchesAtWork(harness.getContext()) };
  }

  test('never builds or feeds the reverb or the saturation for settings without them', async (t) => {
    const { set, startSong, context, atWork } = await pageWith(t, { ...PLAIN, echo: 0 });
    assert.deepEqual(atWork(), [NEITHER]);
    await set(PLAIN);
    startSong();
    await set(PLAIN, false);
    await set(PLAIN);
    assert.deepEqual(atWork(), [NEITHER]);
    assert.equal(context.convolvers[0].builds, 0);
    assert.equal(context.buffers.length, 0);
  });

  // Out of the graph, the reverb would start again without its tail.
  test('keeps the reverb and the saturation for the rest of the song once they were used', async (t) => {
    const { harness, set, context, atWork } = await pageWith(t, PLAIN);
    await set({ ...PLAIN, saturation: 50 });
    assert.deepEqual(atWork(), [SATURATION]);
    for (const [settings, enabled] of [[SETTINGS, true], [PLAIN, true], [SETTINGS, true], [SETTINGS, false], [PLAIN, false], [SETTINGS, true], [PLAIN, true]]) {
      await set(settings, enabled);
      await harness.letTimePass(60_000);
      assert.deepEqual(atWork(), [BOTH]);
    }
    harness.media.dispatchEvent(new harness.window.Event('pause'));
    await harness.turnOff();
    await harness.letTimePass(60_000);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(context.convolvers[0].builds, 1);
  });

  test('takes out of the graph what the settings do not use when a song starts', async (t) => {
    const { harness, set, startSong, context, atWork } = await pageWith(t, SETTINGS);
    // Used, so it stays, with the tail it has.
    startSong();
    assert.deepEqual(atWork(), [BOTH]);

    await set({ ...SETTINGS, reverb: 0 });
    startSong();
    startSong();
    assert.deepEqual(atWork(), [{ ...RESTING, saturation: 1 }]);
    // Back at its next use, at once and without being built again.
    await set(SETTINGS);
    assert.deepEqual(atWork(), [BOTH]);

    await set(SETTINGS, false);
    startSong();
    assert.deepEqual(atWork(), [RESTING]);
    await set(SETTINGS);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(context.gains[2].gain.value, 0.35);

    // The extension itself turned off.
    await harness.turnOff();
    startSong();
    assert.deepEqual(atWork(), [RESTING]);
    assert.equal(context.convolvers[0].builds, 1);
  });

  test("frees the reverb of a player taken out of the page, and only that one's", async (t) => {
    const { harness, context, atWork } = await pageWith(t, SETTINGS);
    const second = harness.window.document.createElement('audio');
    Object.defineProperties(second, {
      duration: { configurable: true, value: 120 },
      mediaKeys: { configurable: true, value: null },
      readyState: { configurable: true, value: 2 }
    });
    harness.window.document.body.appendChild(second);
    await waitFor(() => context.sources.length === 2);
    await harness.letTimePass(0);
    assert.deepEqual(atWork(), [BOTH, BOTH]);

    harness.media.remove();
    await waitFor(() => context.sources[0].connections.length === 0);
    assert.deepEqual(atWork(), [SATURATION, BOTH]);

    harness.window.document.body.appendChild(harness.media);
    await waitFor(() => context.sources[0].connections.length > 0);
    await harness.letTimePass(0);
    assert.deepEqual(atWork(), [BOTH, BOTH]);
    assert.equal(context.buffers.length, 1);
  });

  // In Firefox a change scheduled in the task that builds the reverb jumps
  // (countInTask in content-harness.js).
  test('builds the reverb in a task that schedules no change', async (t) => {
    for (const enabled of [true, false]) {
      const { set, context } = await pageWith(t, PLAIN);
      await set(PLAIN, enabled);
      await set(SETTINGS);
      assert.equal(context.convolvers[0].builds, 1);
      assert.equal(context.changesHeldUp, 0);
    }
  });

  test('is only without its reverb until the page has built it, however late, and builds it once', async (t) => {
    const { harness, send, context, atWork } = await pageWith(t, PLAIN);
    send(SETTINGS);
    // All but the reverb itself is on its way at once.
    assert.deepEqual(atWork(), [SATURATION]);
    assert.equal(context.gains[2].gain.valueAt(context.currentTime + 1), 0.35);
    // Turned off and on, and up and down, before it is built.
    send(SETTINGS, false);
    send(SETTINGS);
    for (const reverb of [0, 10, 0, 40]) send({ ...SETTINGS, reverb });
    await harness.letTimePass(1000);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(context.convolvers[0].builds, 1);
  });

  // The song itself is not to notice.
  test('plays on without reverb when it cannot be built, and tries again at the next change', async (t) => {
    const { harness, send, startSong, context, atWork } = await pageWith(t, PLAIN);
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
    const outputs = outputGains(context).map(({ gain }) => gain);
    send({ ...PLAIN, saturation: 50 });
    for (const [index, [fail, mend]] of failures.entries()) {
      fail();
      send(SETTINGS);
      await waitFor(() => errors.length === index + 1);
      FakeAudioContext.advance(1);
      assert.equal(branchesAtWork(context)[0].reverb, 0);
      assert.deepEqual(outputs.map(({ value }) => value), [0, 1]);
      mend();
    }
    startSong();
    await harness.letTimePass(0);
    assert.equal(errors.length, failures.length);
    assert.deepEqual(atWork(), [BOTH]);
  });

  // An effect fed from another node than the song would miss whatever is
  // added to the graph between the two.
  test('feeds the reverb, the saturation and the echo from the node that feeds the song', async (t) => {
    const { context } = await pageWith(t, SETTINGS);
    const song = inputsOf(context, context.gains[1]);
    assert.equal(song.length, 1);
    assert.deepEqual(inputsOf(context, context.convolvers[0]), song);
    assert.deepEqual(inputsOf(context, context.waveShapers[0]), song);
    assert.ok(inputsOf(context, context.delays[0]).includes(song[0]));
  });

  // Firefox's player clicks when its speed goes to normal speed itself or
  // away from it, and, when the pitch follows the speed, from one side of
  // normal speed to the other. The output is silent around such a change.
  const FIREFOX_AGENT = 'Mozilla/5.0 (Macintosh; rv:158.0) Gecko/20100101 Firefox/158.0';
  const PITCH_FOLLOWS = { ...SETTINGS, keepPitch: false };
  const SILENT_GAP = [
    { to: 0, endTime: 1.03 },
    { to: 1, endTime: 1.105 }
  ];
  const BELOW_NORMAL = 1 - 0.0001;
  const ABOVE_NORMAL = 1 + 0.0001;
  // A Firefox page with the effect on, and what tells whether a change made
  // from here on fades the output out.
  async function firefoxWith(t, settings) {
    const harness = await createContentHarness({ userAgent: FIREFOX_AGENT });
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings, enabled: true });
    const processed = outputGains(harness.getContext())[1];
    let from = ramps(processed.gain).length;
    return {
      harness,
      processed,
      set: (speed, enabled = true) =>
        harness.dispatch({ type: 'UPDATE_AUDIO', settings: { ...settings, speed }, enabled }),
      // Whether the output was faded out since the last time this was asked.
      fadedOut() {
        const faded = ramps(processed.gain).slice(from).some((ramp) => ramp.to === 0);
        from = ramps(processed.gain).length;
        return faded;
      }
    };
  }

  test('stays silent while Firefox changes the speed across normal speed, with the pitch following', async (t) => {
    const { harness, processed, set } = await firefoxWith(t, PITCH_FOLLOWS);

    await set(1.1);
    assert.equal(harness.media.playbackRate, 1.1);
    assert.deepEqual(ramps(processed.gain).slice(-2), SILENT_GAP);
  });

  test('changes the speed at once in Firefox across normal speed, with the pitch kept', async (t) => {
    const { harness, processed, set, fadedOut } = await firefoxWith(t, SETTINGS);

    await set(1.1);
    assert.equal(harness.media.playbackRate, 1.1);
    assert.equal(fadedOut(), false);
    for (const time of [1.01, 1.03, 1.06, 1.1, 1.2]) assert.equal(processed.gain.valueAt(time), 1);
  });

  // Normal speed itself is what clicks, and a speed a ten-thousandth beside
  // it does not. So a change to normal speed lands beside it, on the side
  // the player is on, with no gap; and going back the way it came has none.
  for (const [title, from, landed] of [
    ['below', 0.7, BELOW_NORMAL],
    ['above', 1.2, ABOVE_NORMAL]
  ]) {
    for (const [pitch, settings] of [['following', PITCH_FOLLOWS], ['kept', SETTINGS]]) {
      test(`lands just beside normal speed in Firefox from ${title}, with the pitch ${pitch}`, async (t) => {
        const { harness, processed, set, fadedOut } = await firefoxWith(t, { ...settings, speed: from });

        await set(1);
        assert.equal(harness.media.playbackRate, landed);
        assert.equal(fadedOut(), false);
        // Asked for again, it stays where it landed.
        await set(1);
        assert.equal(harness.media.playbackRate, landed);

        await set(from);
        assert.equal(harness.media.playbackRate, from);
        assert.equal(fadedOut(), false);
        for (const time of [1.01, 1.03, 1.06, 1.1, 1.2]) assert.equal(processed.gain.valueAt(time), 1);
      });
    }
  }

  test('stays silent in Firefox from beside normal speed to its other side, with the pitch following', async (t) => {
    const { harness, processed, set, fadedOut } = await firefoxWith(t, PITCH_FOLLOWS);
    await set(1);
    assert.equal(harness.media.playbackRate, BELOW_NORMAL);
    assert.equal(fadedOut(), false);

    // The second change, so a second later on the test's clock.
    await set(1.01);
    assert.equal(harness.media.playbackRate, 1.01);
    assert.deepEqual(ramps(processed.gain).slice(-2), [
      { to: 0, endTime: 2.03 },
      { to: 1, endTime: 2.105 }
    ]);
    fadedOut();

    // And landing on normal speed from there is on the upper side.
    await set(1);
    assert.equal(harness.media.playbackRate, ABOVE_NORMAL);
    assert.equal(fadedOut(), false);
  });

  test('changes the speed at once in Firefox from beside normal speed to its other side, with the pitch kept', async (t) => {
    const { harness, set, fadedOut } = await firefoxWith(t, SETTINGS);
    await set(1);
    assert.equal(harness.media.playbackRate, BELOW_NORMAL);

    await set(1.01);
    assert.equal(harness.media.playbackRate, 1.01);
    assert.equal(fadedOut(), false);
  });

  // The player's own normal speed is not beside it: a player that is there
  // when the effect asks for normal speed stays there, and leaving clicks.
  test('stays silent while Firefox changes the speed away from normal speed', async (t) => {
    const { harness, processed, set } = await firefoxWith(t, { ...SETTINGS, speed: 1 });
    assert.equal(harness.media.playbackRate, 1);

    await set(1.01);
    assert.equal(harness.media.playbackRate, 1.01);
    assert.deepEqual(ramps(processed.gain).slice(-2), SILENT_GAP);
  });

  // With the effect off the player is the page's again, at normal speed
  // itself, and getting there from beside it clicks like any other way.
  test('goes back to normal speed itself, in silence, when the effect is turned off beside it in Firefox', async (t) => {
    const { harness, set } = await firefoxWith(t, PITCH_FOLLOWS);
    await set(1);
    assert.equal(harness.media.playbackRate, BELOW_NORMAL);

    // The second change, so a second later on the test's clock. The
    // unchanged path, which takes over, is silent while the player changes.
    await set(1, false);
    assert.equal(harness.media.playbackRate, 1);
    const [unchanged, processed] = outputGains(harness.getContext());
    assert.equal(unchanged.gain.valueAt(2.07), 0);
    assert.equal(processed.gain.valueAt(2.07), 0);
    assert.equal(unchanged.gain.valueAt(2.3), 1);
  });

  test('gives a live stream normal speed itself in Firefox', async (t) => {
    const harness = await createContentHarness({
      userAgent: FIREFOX_AGENT,
      duration: Number.POSITIVE_INFINITY
    });
    t.after(() => close(harness));
    harness.media.playbackRate = 0.7;

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    assert.equal(harness.media.playbackRate, 1);
  });

  test('leaves normal speed as it is in Chromium', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: PITCH_FOLLOWS, enabled: true });

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: { ...PITCH_FOLLOWS, speed: 1 }, enabled: true });
    assert.equal(harness.media.playbackRate, 1);
  });

  // Whether a change fades goes by where the two speeds are, not by how
  // near normal speed they are: a small step on one side doesn't, and one
  // from just below it to just above it does.
  test('fades in Firefox by where the speeds are, not by how near normal speed they are', async (t) => {
    const { harness, set, fadedOut } = await firefoxWith(t, { ...PITCH_FOLLOWS, speed: 0.9989 });

    await set(0.9991);
    assert.equal(harness.media.playbackRate, 0.9991);
    assert.equal(fadedOut(), false);

    await set(1.0009);
    assert.equal(harness.media.playbackRate, 1.0009);
    assert.equal(fadedOut(), true);
  });

  // A change that stays below normal speed, or stays above it, makes no
  // click there, so the player changes at once and nothing is faded out.
  for (const [title, from, to] of [
    ['a small step below normal speed', 0.7, 0.71],
    ['a large step below normal speed', 0.5, 0.9],
    ['a step above normal speed', 1.5, 1.1]
  ]) {
    test(`changes the speed at once in Firefox for ${title}`, async (t) => {
      const harness = await createContentHarness({
        userAgent: 'Mozilla/5.0 (Macintosh; rv:158.0) Gecko/20100101 Firefox/158.0'
      });
      t.after(() => close(harness));
      await harness.dispatch({ type: 'UPDATE_AUDIO', settings: { ...SETTINGS, speed: from }, enabled: true });
      const processed = outputGains(harness.getContext())[1];
      const before = ramps(processed.gain).length;

      await harness.dispatch({ type: 'UPDATE_AUDIO', settings: { ...SETTINGS, speed: to }, enabled: true });
      assert.equal(harness.media.playbackRate, to);
      assert.equal(ramps(processed.gain).slice(before).some((ramp) => ramp.to === 0), false);
      for (const time of [1.01, 1.03, 1.06, 1.1, 1.2]) assert.equal(processed.gain.valueAt(time), 1);
    });
  }

  test('returns the graph to neutral values when disabled', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: false });

    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.media.preservesPitch, false);
    const outputGains = harness.context.gains.filter((node) =>
      node.connections.some((connection) => connection.target === harness.context.destination)
    );
    assert.deepEqual(outputGains.map((node) => node.gain.value), [1, 0]);
  });

  test('returns the graph to neutral when YouTube permission is revoked', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const response = await harness.dispatch({ type: 'YOUTUBE_PERMISSION_REVOKED' });

    assert.equal(response.success, true);
    assert.equal(response.enabled, false);
    assert.equal(harness.media.playbackRate, 1);
    assert.equal((await harness.dispatch({ type: 'GET_STATE' })).enabled, false);
    const outputGains = harness.context.gains.filter((node) =>
      node.connections.some((connection) => connection.target === harness.context.destination)
    );
    assert.deepEqual(outputGains.map((node) => node.gain.value), [1, 0]);
  });

  test('returns the graph to neutral when the extension is turned off', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    harness.runtimeMessages.length = 0;
    await harness.turnOff();
    // The player's speed and pitch mode change once the output has faded out.
    await waitFor(() => harness.media.playbackRate === 1 && harness.media.preservesPitch === false);
    // Let the fades back to the unchanged path play out.
    FakeAudioContext.advance(1);

    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.media.preservesPitch, false);
    const outputGains = harness.context.gains.filter((node) =>
      node.connections.some((connection) => connection.target === harness.context.destination)
    );
    assert.deepEqual(outputGains.map((node) => node.gain.value), [1, 0]);

    // The orphaned script leaves the page's own speed alone, captures no new
    // players and no longer messages the extension.
    harness.media.playbackRate = 1.5;
    harness.media.dispatchEvent(new harness.window.Event('play'));
    harness.window.document.dispatchEvent(new harness.window.Event('yt-navigate-finish'));
    harness.window.document.body.append(harness.window.document.createElement('video'));
    // Nothing should happen, so this waits a fixed time: longer than the
    // engine takes to notice a new player.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(harness.media.playbackRate, 1.5);
    assert.deepEqual(harness.runtimeMessages, []);
    assert.equal(harness.context.sources.length, 1);
  });

  // Holds the engine's wait before it changes a player (40 ms, for the
  // output to fade out) until the test ends it, so that what happens in
  // that wait doesn't depend on real time.
  function holdPlayerChanges(window) {
    const setTimeout = window.setTimeout.bind(window);
    const waiting = [];
    window.setTimeout = (callback, delay, ...rest) =>
      delay === 40 ? waiting.push(callback) : setTimeout(callback, delay, ...rest);
    return {
      get waiting() {
        return waiting.length;
      },
      end() {
        while (waiting.length) waiting.shift()();
      }
    };
  }
  const outputLevels = (harness) =>
    harness.context.gains
      .filter((node) => node.connections.some((connection) => connection.target === harness.context.destination))
      .map((node) => node.gain.value);

  // Turning the extension off puts the player back once the output has faded
  // out, which is a wait. A player that starts in that wait (a new song)
  // runs the engine again, without the extension by then, and that must not
  // drop the putting back: the page would be left with the effect's speed.
  for (const [title, options, settings, landed] of [
    ['beside normal speed in Firefox', { userAgent: FIREFOX_AGENT }, { ...PITCH_FOLLOWS, speed: 1 }, BELOW_NORMAL],
    ["at the effect's speed in Firefox", { userAgent: FIREFOX_AGENT }, { ...PITCH_FOLLOWS, speed: 0.8 }, 0.8],
    ["at the effect's speed and pitch mode in Chromium", {}, { ...SETTINGS, speed: 0.8 }, 0.8]
  ]) {
    test(`puts the player back when it starts again just as the extension is turned off, ${title}`, async (t) => {
      const harness = await createContentHarness(options);
      t.after(() => close(harness));
      await harness.dispatch({ type: 'UPDATE_AUDIO', settings: { ...settings, speed: 0.9 }, enabled: true });
      await harness.dispatch({ type: 'UPDATE_AUDIO', settings, enabled: true });
      assert.equal(harness.media.playbackRate, landed);

      const changes = holdPlayerChanges(harness.window);
      await harness.turnOff();
      // Waiting for the output to fade out.
      assert.equal(changes.waiting, 1);
      assert.equal(harness.media.playbackRate, landed);
      harness.media.dispatchEvent(new harness.window.Event('play'));
      changes.end();

      assert.equal(harness.media.playbackRate, 1);
      assert.equal(harness.media.preservesPitch, false);
      FakeAudioContext.advance(1);
      assert.deepEqual(outputLevels(harness), [1, 0]);
    });
  }

  // Without the extension the page sets its own speed. One it changes to
  // while the putting back is still waiting stands; the pitch mode, which
  // only the engine changed, still goes back.
  test('leaves a speed the page changes to just as the extension is turned off', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    assert.equal(harness.media.preservesPitch, true);

    const changes = holdPlayerChanges(harness.window);
    await harness.turnOff();
    assert.equal(changes.waiting, 1);
    harness.media.playbackRate = 1.25;
    harness.media.dispatchEvent(new harness.window.Event('play'));
    changes.end();

    assert.equal(harness.media.playbackRate, 1.25);
    assert.equal(harness.media.preservesPitch, false);
  });

  // The engine sees the player's speed, not who set it. A page that sets
  // the speed the player already has can't be told from one that set
  // nothing, so the player is put back, as when no player starts at all.
  test("puts the player back when the page sets the speed it already had as the extension is turned off", async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

    const changes = holdPlayerChanges(harness.window);
    await harness.turnOff();
    harness.media.playbackRate = SETTINGS.speed;
    harness.media.dispatchEvent(new harness.window.Event('play'));
    changes.end();

    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.media.preservesPitch, false);
  });

  // A change to the effect that is still waiting when the extension goes is
  // replaced by the one that puts the player back, for every player in the
  // page. One that is out of the page just then keeps its waiting change,
  // which must come to nothing: the effect is not put on a player after the
  // extension has gone.
  test('drops a waiting change to the effect for a player that was out of the page when the extension was turned off', async (t) => {
    const harness = await createContentHarness({ userAgent: FIREFOX_AGENT });
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: { ...PITCH_FOLLOWS, speed: 0.8 }, enabled: true });
    const source = harness.context.sources[0];

    const changes = holdPlayerChanges(harness.window);
    // Across normal speed, so the player waits for the output to fade out.
    await harness.dispatch(
      { type: 'UPDATE_AUDIO', settings: { ...PITCH_FOLLOWS, speed: 1.1, keepPitch: true }, enabled: true },
      { advance: 0 }
    );
    assert.equal(changes.waiting, 1);
    assert.equal(harness.media.playbackRate, 0.8);

    harness.media.remove();
    await waitFor(() => source.connections.length === 0);
    await harness.turnOff();
    harness.window.document.body.appendChild(harness.media);
    harness.window.document.dispatchEvent(new harness.window.Event('yt-navigate-finish'));
    await waitFor(() => source.connections.length > 0);
    changes.end();

    // Neither the speed nor the pitch mode the effect asked for.
    assert.equal(harness.media.playbackRate, 0.8);
    assert.equal(harness.media.preservesPitch, false);
    FakeAudioContext.advance(1);
    assert.deepEqual(outputLevels(harness), [1, 0]);
  });

  // The engine handles 32 players at a time. One beyond that, with a change
  // to the effect still waiting from when it was handled, is put back
  // directly when the effect is turned off, and the waiting change must
  // not undo that.
  test('drops a waiting change to the effect for a player it can no longer handle when the effect is turned off', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    const { document } = harness.window;
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: PITCH_FOLLOWS, enabled: true });
    const source = harness.context.sources[0];

    const changes = holdPlayerChanges(harness.window);
    // A change of pitch mode, so the player waits for the output to fade out.
    await harness.dispatch(
      { type: 'UPDATE_AUDIO', settings: { ...SETTINGS, speed: 0.9 }, enabled: true },
      { advance: 0 }
    );
    assert.equal(changes.waiting, 1);
    changes.end();
    assert.equal(harness.media.preservesPitch, true);
    await harness.dispatch(
      { type: 'UPDATE_AUDIO', settings: { ...PITCH_FOLLOWS, speed: 0.9 }, enabled: true },
      { advance: 0 }
    );
    assert.equal(changes.waiting, 1);

    // Out of the page, and 32 other players take its place.
    harness.media.remove();
    await waitFor(() => source.connections.length === 0);
    for (let index = 0; index < 32; index++) {
      const other = document.createElement('audio');
      Object.defineProperties(other, {
        duration: { configurable: true, value: 300 },
        mediaKeys: { configurable: true, value: null },
        readyState: { configurable: true, value: 2 }
      });
      document.body.append(other);
    }
    await waitFor(() => harness.context.sources.length === 33);
    document.body.appendChild(harness.media);
    document.dispatchEvent(new harness.window.Event('yt-navigate-finish'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(source.connections.length, 0);

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: PITCH_FOLLOWS, enabled: false }, { advance: 0 });
    assert.equal(harness.media.playbackRate, 1);
    changes.end();

    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.media.preservesPitch, false);
  });

  // A speed chosen in YouTube's own player, which keeps the pitch, is the
  // page's until the effect has changed that player (issue #229).
  const EFFECT_OFF = {
    type: 'UPDATE_AUDIO',
    settings: { speed: 1, reverb: 0, echo: 0, pan: 0, width: 100, keepPitch: false, saturation: 0, eqLow: 0, eqMid: 0, eqHigh: 0 },
    enabled: false
  };
  const EFFECT_ON = { type: 'UPDATE_AUDIO', settings: PITCH_FOLLOWS, enabled: true };
  const playback = ({ playbackRate, preservesPitch }) => ({ playbackRate, preservesPitch });
  const YOUTUBES_OWN = { playbackRate: 1.5, preservesPitch: true };
  const PUT_BACK = { playbackRate: 1, preservesPitch: false };

  function addNextPlayer(harness) {
    const media = harness.window.document.createElement('video');
    Object.defineProperties(media, {
      duration: { configurable: true, value: 300 },
      mediaKeys: { configurable: true, value: null },
      readyState: { configurable: true, value: 2 }
    });
    Object.assign(media, YOUTUBES_OWN);
    harness.window.document.body.append(media);
    return media;
  }

  test("leaves the speed set in YouTube's own player alone while the effect was never on", async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    const { document, Event } = harness.window;
    // The scripts going into the page change nothing yet.
    assert.deepEqual(playback(harness.media), { playbackRate: 1, preservesPitch: true });
    harness.media.playbackRate = 1.5;

    // What the popup does when it opens.
    await harness.dispatch({ type: 'GET_STATE' });
    await harness.dispatch(EFFECT_OFF);
    assert.deepEqual(playback(harness.media), YOUTUBES_OWN);

    // The next song, in the same player and in another.
    document.dispatchEvent(new Event('yt-navigate-finish'));
    harness.media.dispatchEvent(new Event('play'));
    const next = addNextPlayer(harness);
    await harness.dispatch(EFFECT_OFF);
    await harness.turnOff();
    assert.deepEqual(playback(harness.media), YOUTUBES_OWN);
    assert.deepEqual(playback(next), YOUTUBES_OWN);
    assert.equal(harness.context, undefined);
  });

  test('leaves a player alone that was still loading when the effect was turned off', async (t) => {
    const harness = await createContentHarness({ readyState: 0 });
    t.after(() => close(harness));
    const { media, window } = harness;
    media.playbackRate = 1.5;
    await harness.dispatch(EFFECT_ON);
    await harness.dispatch(EFFECT_OFF);

    Object.defineProperty(media, 'readyState', { configurable: true, value: 2 });
    for (const type of ['loadedmetadata', 'loadeddata']) media.dispatchEvent(new window.Event(type));
    assert.deepEqual(playback(media), YOUTUBES_OWN);

    // Once the effect has changed it, turning the effect off puts it back.
    await harness.dispatch(EFFECT_ON);
    assert.equal(media.playbackRate, SETTINGS.speed);
    await harness.dispatch(EFFECT_OFF);
    assert.deepEqual(playback(media), PUT_BACK);
  });

  // The first change waits for the output to fade out like any other. By
  // then the player's sound goes through the graph, so it has to come back
  // through the unchanged path.
  for (const [what, turnOff] of [
    ['effect', (harness) => harness.dispatch(EFFECT_OFF)],
    ['extension', (harness) => harness.turnOff()]
  ]) {
    test(`leaves a player alone when the ${what} is turned off before its first change`, async (t) => {
      const harness = await createContentHarness();
      t.after(() => close(harness));
      harness.media.playbackRate = 1.5;
      const changes = holdPlayerChanges(harness.window);
      await harness.dispatch(EFFECT_ON, { advance: 0 });
      // Another change takes the place of the one that waits.
      await harness.dispatch({ ...EFFECT_ON, settings: { ...PITCH_FOLLOWS, speed: 0.8 } }, { advance: 0 });
      assert.equal(changes.waiting, 1);
      await turnOff(harness);
      changes.end();

      assert.deepEqual(playback(harness.media), YOUTUBES_OWN);
      FakeAudioContext.advance(1);
      assert.deepEqual(outputLevels(harness), [1, 0]);
    });
  }

  // A slider dragged as the effect is first turned on sends a change every few
  // milliseconds. They all wait for the one fade-out: a new wait for each
  // would keep the song silent until the slider stops.
  for (const [browser, options, soundBack] of [
    ['Chromium', {}, 0.145],
    ['Firefox', { userAgent: FIREFOX_AGENT }, 0.275]
  ]) {
    test(`keeps to the first change's wait in ${browser} while more changes follow it at the first turn-on`, async (t) => {
      const harness = await createContentHarness(options);
      t.after(() => close(harness));
      harness.media.playbackRate = 1.5;
      const processed = () => outputGains(harness.context)[1].gain;

      // Each wait ends on the test's own clock, 40 ms after it began.
      let now = 0;
      const waits = [];
      const setTimeout = harness.window.setTimeout.bind(harness.window);
      harness.window.setTimeout = (callback, delay, ...rest) =>
        delay === 40 ? waits.push({ callback, due: now + delay }) : setTimeout(callback, delay, ...rest);
      function goTo(ms) {
        while (waits[0]?.due <= ms) {
          const { callback, due } = waits.shift();
          harness.context.currentTime = due / 1000;
          callback();
        }
        now = ms;
        if (harness.context) harness.context.currentTime = ms / 1000;
      }

      // A change every 15 ms, for longer than the silence lasts.
      const speedAt = (ms) => 0.6 + ms / 1000;
      const LAST = 390;
      for (let ms = 0; ms <= LAST; ms += 15) {
        goTo(ms);
        // The first one's wait ends at 40 ms, with what was asked for last.
        const expected = ms < 40 ? YOUTUBES_OWN : { playbackRate: speedAt(ms - 15), preservesPitch: false };
        assert.deepEqual(playback(harness.media), expected);
        await harness.dispatch(
          { ...EFFECT_ON, settings: { ...PITCH_FOLLOWS, speed: speedAt(ms), eqLow: ms / 100 } },
          { advance: 0 }
        );
        // Each change starts the rest of the fade-in anew, so not quite 1.
        if (ms / 1000 >= soundBack + 0.045) assert.ok(processed().value > 0.9, `silent at ${ms} ms`);
      }

      assert.equal(processed().valueAt(soundBack - 0.025), 0);
      goTo(1000);
      assert.equal(harness.media.playbackRate, speedAt(LAST));
      assert.equal(processed().value, 1);
      assert.equal(harness.context.filters[0].gain.value, LAST / 100);
    });
  }

  test('leaves a player alone whose sound could not be captured', async (t) => {
    const harness = await createContentHarness({ mediaSourceError: new Error('captured already') });
    t.after(() => close(harness));
    harness.media.playbackRate = 1.5;

    assert.equal((await harness.dispatch(EFFECT_ON)).success, false);
    await harness.dispatch(EFFECT_OFF);
    assert.deepEqual(playback(harness.media), YOUTUBES_OWN);
  });

  test('puts back only the players the effect has changed, also one that was out of the page', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    const { document, Event } = harness.window;
    await harness.dispatch(EFFECT_ON);
    const source = harness.context.sources[0];
    harness.media.remove();
    await waitFor(() => source.connections.length === 0);
    await harness.dispatch(EFFECT_OFF);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);

    // The next song's player, and the one before it back in the page.
    const next = addNextPlayer(harness);
    document.body.append(harness.media);
    document.dispatchEvent(new Event('yt-navigate-finish'));
    assert.deepEqual(playback(harness.media), PUT_BACK);
    assert.deepEqual(playback(next), YOUTUBES_OWN);
    assert.equal(harness.context.sources.length, 1);
  });

  // The effect's first change to a player comes right after its capture, and
  // the silence for the capture covers both.
  test("stays silent while Firefox first takes over a player at YouTube's own speed", async (t) => {
    const harness = await createContentHarness({ userAgent: FIREFOX_AGENT });
    t.after(() => close(harness));
    harness.media.playbackRate = 1.5;
    await harness.dispatch(EFFECT_OFF);
    const changes = holdPlayerChanges(harness.window);
    await harness.dispatch(EFFECT_ON, { advance: 0 });
    assert.equal(changes.waiting, 1);
    assert.deepEqual(playback(harness.media), YOUTUBES_OWN);
    harness.context.currentTime = 0.04;
    changes.end();
    assert.equal(harness.media.playbackRate, SETTINGS.speed);

    const [unchanged, processed] = outputGains(harness.context);
    for (const time of [0.04, 0.1, 0.2, 0.25]) {
      assert.equal(unchanged.gain.valueAt(time), 0);
      assert.equal(processed.gain.valueAt(time), 0);
    }
    assert.equal(unchanged.gain.valueAt(0.3), 0);
    assert.equal(processed.gain.valueAt(0.3), 1);
    // The 25 ms fade-in, and no jump.
    assert.ok(largestStep(processed.gain, 0, 0.4) <= 0.04 + 1e-9);
  });

  test('reconnects captured media unchanged after the extension is turned off', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const source = harness.context.sources[0];
    harness.media.remove();
    await waitFor(() => source.connections.length === 0);

    await harness.turnOff();
    harness.media.playbackRate = 1.25;
    harness.window.document.body.appendChild(harness.media);
    await waitFor(() => source.connections.length > 0);

    FakeAudioContext.advance(1);
    const outputGains = harness.context.gains.filter((node) =>
      node.connections.some((connection) => connection.target === harness.context.destination)
    );
    assert.deepEqual(outputGains.map((node) => node.gain.value), [1, 0]);
    assert.equal(harness.media.playbackRate, 1.25);
  });

  test('reuses captured media when the extension is turned off and on again', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    await harness.reinject();
    // The player's speed changes back once the output has faded out.
    await waitFor(() => harness.media.playbackRate === 1);

    const response = await harness.dispatch({
      type: 'UPDATE_AUDIO',
      settings: SETTINGS,
      enabled: true
    });
    assert.equal(response.success, true);
    assert.equal(response.processingActive, true);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    // One graph per player: a second one would play next to the first.
    assert.equal(harness.context.sources.length, 1);
    const outputGains = harness.context.gains.filter((node) =>
      node.connections.some((connection) => connection.target === harness.context.destination)
    );
    assert.deepEqual(outputGains.map((node) => node.gain.value), [0, 1]);
  });

  // An update leaves the engine in open tabs, and the new version's copy
  // stops at its guard, so the new content.js finds the previous engine. A
  // store's rollback is an update too: it puts earlier code out again, with
  // only the version in the manifest raised.
  const updates = [
    ['an update', { version: '99.0.1' }],
    ['a store rollback', { manifestVersion: '99.0.1' }]
  ];
  for (const [update, copy] of updates) {
    test(`keeps the previous version's engine off after ${update}`, async (t) => {
      const harness = await createContentHarness({
        engineVersion: '99.0.0',
        version: '99.0.0',
        // The new content.js asks for this again as soon as it starts.
        remembered: { enabled: true, settings: SETTINGS, url: 'https://www.youtube.com/watch?v=example' }
      });
      t.after(() => close(harness));

      assert.equal(harness.media.playbackRate, SETTINGS.speed);
      const sent = harness.pageMessages.length;
      await harness.reinject(copy);
      // The player's speed changes back once the output has faded out.
      await waitFor(() => harness.media.playbackRate === 1);

      const state = await harness.dispatch({ type: 'GET_STATE' });
      assert.equal(state.enabled, false);
      assert.equal(state.blocked, true);
      assert.equal(state.blockReason, 'outdated');
      const response = await harness.dispatch({
        type: 'UPDATE_AUDIO',
        settings: SETTINGS,
        enabled: true
      });
      assert.equal(response.success, false);
      assert.equal(response.blocked, true);
      assert.equal(response.blockReason, 'outdated');
      const turnedOn = harness.pageMessages
        .slice(sent)
        .filter(({ type, enabled }) => type === 'APPLY' && enabled);
      assert.deepEqual(turnedOn, []);
      assert.equal(harness.media.playbackRate, 1);
      assert.deepEqual(outputGains(harness.context).map((node) => node.gain.value), [1, 0]);
    });
  }

  // After a store's rollback, a page loaded again gets content.js and the
  // engine from the same earlier code, under a manifest that says a later
  // version than that code.
  test('turns on the engine it came with when the manifest says another version', async (t) => {
    const harness = await createContentHarness({
      manifestVersion: '99.0.1',
      remembered: { enabled: true, settings: SETTINGS, url: 'https://www.youtube.com/watch?v=example' }
    });
    t.after(() => close(harness));

    // The effect comes back on its own after the reload.
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    const state = await harness.dispatch({ type: 'GET_STATE' });
    assert.equal(state.enabled, true);
    assert.equal(state.blocked, false);
    const response = await harness.dispatch({
      type: 'UPDATE_AUDIO',
      settings: SETTINGS,
      enabled: true
    });
    assert.equal(response.success, true);
    assert.equal(response.processingActive, true);
    assert.deepEqual(outputGains(harness.context).map((node) => node.gain.value), [0, 1]);
  });

  test('never turns on an engine from 1.1.1 or earlier, which reports no version', async (t) => {
    // The remembered state and the popup both ask for the effect before the
    // engine has answered.
    const harness = await createContentHarness({
      engineVersion: undefined,
      remembered: { enabled: true, settings: SETTINGS, url: 'https://www.youtube.com/watch?v=previous' },
      settle: false
    });
    t.after(() => close(harness));

    const response = await harness.dispatch({
      type: 'UPDATE_AUDIO',
      settings: SETTINGS,
      enabled: true
    });
    assert.equal(response.success, false);
    assert.equal(response.blockReason, 'outdated');
    assert.equal((await harness.dispatch({ type: 'GET_STATE' })).blockReason, 'outdated');
    const turnedOn = harness.pageMessages.filter(({ type, enabled }) => type === 'APPLY' && enabled);
    assert.deepEqual(turnedOn, []);
    assert.equal(harness.media.playbackRate, 1);
  });

  test('a late answer to the startup request does not undo a newer change', async (t) => {
    // Lets content.js receive the remembered state and ask the engine to
    // apply it, without letting the engine answer yet.
    const harness = await createContentHarness({ settle: false });
    t.after(() => close(harness));
    for (let index = 0; index < 10; index++) await Promise.resolve();

    const response = await harness.dispatch({
      type: 'UPDATE_AUDIO',
      settings: SETTINGS,
      enabled: true
    });
    assert.equal(response.success, true);

    const state = await harness.dispatch({ type: 'GET_STATE' });
    assert.equal(state.enabled, true);
    assert.equal(state.processingActive, true);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
  });

  test('restores remembered state after reinjection', async (t) => {
    const harness = await createContentHarness({ remembered: REMEMBERED });
    t.after(() => close(harness));

    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(
      harness.runtimeMessages.some(
        (message) => message.type === 'CONTENT_STATE_CHANGED' && message.enabled === true
      ),
      true
    );
  });

  test('restores remembered state while the page is still loading', async (t) => {
    const harness = await createContentHarness({ remembered: REMEMBERED, state: 'loading' });
    t.after(() => close(harness));

    assert.equal(harness.media.playbackRate, SETTINGS.speed);
  });

  // A busy page can take longer than content.js gives the engine to answer.
  test('waits for the engine for as long as the page is loading', async (t) => {
    const harness = await createContentHarness({ engineComesLater: true, state: 'loading' });
    t.after(() => close(harness));
    let answer = null;
    const change = harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    change.then((response) => {
      answer = response;
    });
    await harness.letTimePass(10_000);
    assert.equal(answer, null);

    // From then on it has the usual time to answer.
    harness.window.document.dispatchEvent(new harness.window.Event('DOMContentLoaded'));
    await harness.letTimePass(1900);
    assert.equal(answer, null);
    await harness.letTimePass(200);
    assert.equal((await change).blockReason, 'unsupported');
  });

  // The tab can go to another page between the two injections. content.js is
  // then in the new page without the engine, which the next injection brings,
  // and the background script asks for the state after every injection.
  test('gives the effect to an engine that comes after content.js stopped waiting for it', async (t) => {
    const harness = await createContentHarness({ engineComesLater: true, remembered: REMEMBERED });
    t.after(() => close(harness));
    await harness.letTimePass(5000);
    assert.equal(harness.media.playbackRate, 1);

    harness.injectEngine();
    const state = await harness.dispatch({ type: 'GET_STATE' });
    assert.equal(state.enabled, true);
    assert.equal(state.processingActive, true);
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(harness.context.sources.length, 1);
    const reports = harness.runtimeMessages.filter(({ type }) => type === 'CONTENT_STATE_CHANGED');
    assert.deepEqual(reports.map(({ enabled, processingActive }) => [enabled, processingActive]), [[true, true]]);
  });

  // YouTube says it has gone to a page while that page is still loading.
  // Reported, "off" would replace the state remembered for the next reload.
  test('does not report an engine that has not been told the remembered state', async (t) => {
    let tell;
    const remembered = new Promise((resolve) => {
      tell = resolve;
    });
    const harness = await createContentHarness({ remembered });
    t.after(() => close(harness));
    harness.window.document.dispatchEvent(new harness.window.Event('yt-navigate-finish'));
    await harness.letTimePass(100);
    tell(REMEMBERED);
    await harness.letTimePass(200);

    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    const reports = harness.runtimeMessages.filter(({ type }) => type === 'CONTENT_STATE_CHANGED');
    assert.ok(reports.length > 0 && reports.every(({ enabled }) => enabled));
  });

  test('a change from the popup wins over a remembered one told after it', async (t) => {
    let tell;
    const remembered = new Promise((resolve) => {
      tell = resolve;
    });
    const harness = await createContentHarness({ remembered });
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: { ...SETTINGS, speed: 0.9 }, enabled: true });
    tell(REMEMBERED);
    await harness.letTimePass(200);
    assert.equal(harness.media.playbackRate, 0.9);
  });

  test('does not alter speed or pitch on live media', async (t) => {
    const harness = await createContentHarness({ duration: Number.POSITIVE_INFINITY });
    t.after(() => close(harness));

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const state = await harness.dispatch({ type: 'GET_STATE' });

    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.media.preservesPitch, false);
    assert.equal(state.live, true);
    assert.equal(state.enabled, true);
    assert.equal(harness.context.gains[2].gain.value, 0.35);
  });

  // The background script stores what the page reports as the tab's last
  // settings, for the popup and "Toggle last preset" (issue #230).
  test('reports the remembered settings, and not the defaults, when the effect was left off', async (t) => {
    const harness = await createContentHarness({ remembered: { enabled: false, settings: SETTINGS } });
    t.after(() => close(harness));
    const reports = () =>
      harness.runtimeMessages.filter(({ type }) => type === 'CONTENT_STATE_CHANGED');
    assert.equal(harness.media.playbackRate, 1);
    assert.equal(reports().length, 0);

    // YouTube goes to another video without loading a new page.
    harness.window.document.dispatchEvent(new harness.window.Event('yt-navigate-finish'));
    await waitFor(() => reports().length > 0);

    assert.equal(reports()[0].enabled, false);
    assert.deepEqual(reports()[0].settings, SETTINGS);
    assert.equal(harness.media.playbackRate, 1);
    assert.equal(harness.context, undefined);
  });

  test('gives a live stream normal speed when its mark comes while the page loads', async (t) => {
    const harness = await createContentHarness({ state: 'loading' });
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    const { document } = harness.window;
    const badge = document.createElement('span');
    badge.className = 'ytp-live-badge-is-livehead';
    document.body.append(badge);

    harness.window.dispatchEvent(new harness.window.Event('load'));
    await harness.letTimePass(100);
    assert.equal(harness.media.playbackRate, 1);
    assert.equal((await harness.dispatch({ type: 'GET_STATE' })).live, true);
  });

  test('changes nothing that is heard when a page has loaded with the effect on', async (t) => {
    const harness = await createContentHarness({ state: 'loading' });
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const { context, media } = harness;
    const settingsOf = () => [...context.gains, ...context.filters].map((node) => node.gain);
    const before = settingsOf().map((param) => param.value);
    let playerChanges = 0;
    media.addEventListener('ratechange', () => playerChanges++);

    const from = context.currentTime;
    harness.window.dispatchEvent(new harness.window.Event('load'));
    await harness.letTimePass(100);

    assert.equal(playerChanges, 0);
    assert.equal(context.sources.length, 1);
    settingsOf().forEach((param, index) => {
      assert.ok(Math.abs(param.value - before[index]) < 1e-9);
      assert.ok(largestStep(param, from, from + 0.2) < 1e-9);
    });
  });

  test('reports every site outside the release support list as unsupported', async (t) => {
    const urls = [
      'https://www.twitch.tv/example',
      'https://clips.twitch.tv/ExampleClip',
      'https://soundcloud.com/artist/song',
      'https://music.apple.com/album/example',
      'https://open.spotify.com/track/1',
      'https://studio.youtube.com/',
      'https://m.youtube.com/watch?v=example',
      'http://www.youtube.com/watch?v=example'
    ];

    for (const url of urls) {
      const harness = await createContentHarness({ url, withMedia: false });
      t.after(() => close(harness));
      const state = await harness.dispatch({ type: 'GET_STATE' });
      assert.equal(state.blocked, true);
      assert.equal(state.blockReason, 'unsupportedSite');
    }
  });

  test('does not attach media on unsupported sites to Web Audio', async (t) => {
    for (const url of ['https://www.twitch.tv/example', 'https://soundcloud.com/a/b']) {
      const harness = await createContentHarness({ url });
      t.after(() => close(harness));

      await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

      assert.equal(harness.context, undefined);
      assert.equal(harness.media.crossOrigin, null);
    }
  });

  test('detects media protected with MediaKeys without creating a graph', async (t) => {
    const harness = await createContentHarness({ mediaKeys: {} });
    t.after(() => close(harness));

    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const state = await harness.dispatch({ type: 'GET_STATE' });

    assert.equal(state.blocked, true);
    assert.equal(state.blockReason, 'drm');
    assert.equal(harness.context, undefined);
  });

  test('reports ordinary Web Audio conflicts as unsupported rather than DRM', async (t) => {
    const error = new Error('media source already connected');
    error.name = 'InvalidStateError';
    const harness = await createContentHarness({ mediaSourceError: error });
    t.after(() => close(harness));

    const response = await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

    assert.equal(response.success, false);
    assert.equal(response.blockReason, 'unsupported');
    assert.equal((await harness.dispatch({ type: 'GET_STATE' })).blockReason, 'unsupported');
    assert.equal(harness.warnings.length, 1);
  });

  test('ignores duplicate injections into the same document', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    assert.equal(harness.runtimeMessage.listeners.length, 1);
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

    harness.window.eval(harness.source);
    await flushPromises();

    assert.equal(harness.runtimeMessage.listeners.length, 1);
    assert.equal(harness.context.sources.length, 1);
  });

  test('processes media elements added after the initial injection', async (t) => {
    const harness = await createContentHarness({ withMedia: false });
    t.after(() => close(harness));
    const initial = await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    assert.equal(initial.playerDetected, false);
    assert.equal(initial.processingActive, false);
    assert.equal(initial.pending, true);

    const media = harness.window.document.createElement('audio');
    Object.defineProperties(media, {
      duration: { configurable: true, value: 120 },
      mediaKeys: { configurable: true, value: null },
      readyState: { configurable: true, value: 2 }
    });
    media.playbackRate = 1;
    harness.window.document.body.appendChild(media);
    await waitFor(() => media.playbackRate === SETTINGS.speed);
    await waitFor(() =>
      harness.runtimeMessages.some(
        (message) => message.type === 'CONTENT_STATE_CHANGED' && message.processingActive === true
      )
    );

    assert.equal(harness.getContext().sources.length, 1);
    const state = await harness.dispatch({ type: 'GET_STATE' });
    assert.equal(state.playerDetected, true);
    assert.equal(state.processingActive, true);
    assert.equal(state.pending, false);
  });

  test('attaches a replacement player whose first sound loaded before insertion', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

    harness.media.remove();
    const replacement = harness.window.document.createElement('audio');
    Object.defineProperties(replacement, {
      duration: { configurable: true, value: 240 },
      mediaKeys: { configurable: true, value: null },
      readyState: { configurable: true, value: 2 }
    });
    replacement.playbackRate = 1;
    harness.window.document.body.appendChild(replacement);
    await waitFor(() => replacement.playbackRate === SETTINGS.speed);

    assert.equal(harness.context.sources.length, 2);
    const state = await harness.dispatch({ type: 'GET_STATE' });
    assert.equal(state.playerDetected, true);
    assert.equal(state.processingActive, true);
    assert.equal(state.pending, false);
  });

  // Firefox refuses a protected player its keys once the engine has taken it,
  // and the song then never starts. A site sets them after the metadata, and
  // there is nothing to play before they are set.
  for (const [title, readyState, keys, expected] of [
    ['takes a player once it has something to play', 0, null, { sources: 1, rate: SETTINGS.speed, reason: null }],
    ['leaves a player alone that gets its keys after its metadata', 0, {}, { sources: 0, rate: 1, reason: 'drm' }],
    ['leaves a player alone that still waits for its keys when the effect is turned on', 1, {}, { sources: 0, rate: 1, reason: 'drm' }]
  ]) {
    test(title, async (t) => {
      const harness = await createContentHarness({ readyState });
      t.after(() => close(harness));
      const { media } = harness;
      const loads = (event, properties) => {
        for (const [name, value] of Object.entries(properties)) Object.defineProperty(media, name, { configurable: true, value });
        media.dispatchEvent(new harness.window.Event(event));
      };
      await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
      if (readyState === 0) {
        assert.equal(harness.context, undefined);
        loads('loadedmetadata', { readyState: 1 });
      }

      // The context is open by the time the song starts.
      assert.equal(harness.context.sources.length, 0);
      assert.equal((await harness.dispatch({ type: 'GET_STATE' })).pending, true);

      loads('loadeddata', { readyState: 2, mediaKeys: keys });
      const state = await harness.dispatch({ type: 'GET_STATE' });
      assert.equal(harness.context.sources.length, expected.sources);
      assert.equal(media.playbackRate, expected.rate);
      assert.equal(state.blockReason, expected.reason);
    });
  }

  test('reapplies speed when a reused media element starts playing', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

    harness.media.playbackRate = 1;
    harness.media.dispatchEvent(new harness.window.Event('play'));

    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(harness.context.sources.length, 1);
  });

  test('restores neutral speed when reused media becomes live', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    assert.equal(harness.media.playbackRate, SETTINGS.speed);

    Object.defineProperty(harness.media, 'duration', {
      configurable: true,
      value: Number.POSITIVE_INFINITY
    });
    harness.media.dispatchEvent(new harness.window.Event('play'));
    // The change of pitch mode waits for the output to fade out.
    await waitFor(() => harness.media.playbackRate === 1 && harness.media.preservesPitch === false);

    assert.equal((await harness.dispatch({ type: 'GET_STATE' })).live, true);
  });

  test('disconnects removed media and reuses its pipeline if reattached', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    const source = harness.context.sources[0];
    assert.ok(source.connections.length > 0);

    harness.media.remove();
    await waitFor(() => source.connections.length === 0);

    harness.window.document.body.appendChild(harness.media);
    await waitFor(() => source.connections.length > 0);
    assert.equal(harness.context.sources.length, 1);
  });

  test('shares reverb data and caps active pipelines on media-heavy pages', async (t) => {
    const harness = await createContentHarness({ withMedia: false });
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

    for (let index = 0; index < 40; index++) {
      const media = harness.window.document.createElement('audio');
      Object.defineProperties(media, {
        duration: { configurable: true, value: 120 },
        mediaKeys: { configurable: true, value: null },
        readyState: { configurable: true, value: 2 }
      });
      harness.window.document.body.appendChild(media);
    }
    // The engine takes in every new player at once.
    await waitFor(() => harness.context?.sources.length > 0);
    await harness.letTimePass(0);

    assert.equal(harness.context.sources.length, 32);
    assert.ok(harness.context.convolvers.every(({ builds }) => builds === 1));
    assert.equal(harness.context.buffers.length, 1);
  });

  // The engine puts its audio context to sleep once no captured player has
  // played for a minute, and wakes it for the next song. A song that stays
  // silent is far worse than a context that runs for nothing, so these say
  // when it has to be awake as much as when it may sleep.
  const MINUTE = 60_000;
  // Until the first check after a minute.
  const OVER_A_MINUTE = MINUTE + 1000;
  const ON = { type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true };
  const OFF = { type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: false };
  // What a player says of itself, which is what the engine goes by.
  function setPlayer(media, state) {
    for (const [name, value] of Object.entries(state)) {
      Object.defineProperty(media, name, { configurable: true, value });
    }
  }
  function tell(harness, type, media = harness.media) {
    media.dispatchEvent(new harness.window.Event(type));
  }
  async function play(harness, media) {
    setPlayer(media ?? harness.media, { paused: false, ended: false });
    tell(harness, 'play', media);
    await flushPromises();
    tell(harness, 'playing', media);
  }
  function pause(harness, media) {
    setPlayer(media ?? harness.media, { paused: true });
    tell(harness, 'pause', media);
  }
  // A page whose song plays with the effect on, or has been paused for so
  // long that the context sleeps.
  async function playingHarness(t, options) {
    const harness = await createContentHarness(options);
    t.after(() => close(harness));
    setPlayer(harness.media, { paused: false });
    await harness.dispatch(ON);
    await harness.letTimePass(1000);
    harness.context.asked.length = 0;
    return harness;
  }
  async function sleepingHarness(t, options) {
    const harness = await playingHarness(t, options);
    pause(harness);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.equal(harness.context.state, 'suspended');
    harness.context.asked.length = 0;
    return harness;
  }
  function addPlayer(harness, state) {
    const media = harness.window.document.createElement('audio');
    setPlayer(media, { duration: 300, mediaKeys: null, readyState: 2, ...state });
    harness.window.document.body.append(media);
    return media;
  }

  for (const [title, stop] of [
    ['is paused', (harness) => pause(harness)],
    ['has ended', (harness) => {
      setPlayer(harness.media, { ended: true });
      tell(harness, 'ended');
    }],
    // Loading another song stops a player without a pause event.
    ['is unloaded', (harness) => {
      setPlayer(harness.media, { paused: true });
      tell(harness, 'emptied');
    }],
    ['is taken out of the page', (harness) => harness.media.remove()]
  ]) {
    test(`lets the audio context sleep a minute after the song ${title}`, async (t) => {
      const harness = await playingHarness(t);
      stop(harness);
      await harness.letTimePass(MINUTE - 1000);
      assert.deepEqual(harness.context.asked, []);
      await harness.letTimePass(2000);
      assert.deepEqual(harness.context.asked, ['suspend']);
      // And no more is asked of it for as long as nothing plays.
      await harness.letTimePass(MINUTE);
      assert.deepEqual(harness.context.asked, ['suspend']);
    });
  }

  test('sleeps with the effect turned off as well', async (t) => {
    const harness = await playingHarness(t);
    await harness.dispatch(OFF);
    pause(harness);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(harness.context.asked, ['suspend']);
    await play(harness);
    assert.deepEqual(harness.context.asked, ['suspend', 'resume']);
    assert.deepEqual(outputLevels(harness), [1, 0]);
  });

  test('leaves shorter pauses alone, however many', async (t) => {
    const harness = await playingHarness(t);
    for (let index = 0; index < 3; index++) {
      pause(harness);
      await harness.letTimePass(MINUTE - 1000);
      await play(harness);
      await harness.letTimePass(1000);
    }
    assert.deepEqual(harness.context.asked, []);
  });

  // In Chromium a player whose sound goes into the graph moves on only while
  // the context runs, so one that is waiting for data would wait for ever.
  test('keeps the audio context running while the song waits for data', async (t) => {
    const harness = await playingHarness(t);
    setPlayer(harness.media, { readyState: 1 });
    tell(harness, 'waiting');
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(harness.context.asked, []);
  });

  test('keeps running for one player while another is paused', async (t) => {
    const harness = await playingHarness(t);
    const other = addPlayer(harness, { paused: false });
    await waitFor(() => harness.context.sources.length === 2);
    pause(harness);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(harness.context.asked, []);

    pause(harness, other);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(harness.context.asked, ['suspend']);
    // Either one wakes it.
    await play(harness, other);
    assert.deepEqual(harness.context.asked, ['suspend', 'resume']);
  });

  // Each of these has to be enough by itself.
  for (const [title, signal] of [
    ['its play event', (harness) => tell(harness, 'play')],
    ['a click', (harness) => harness.window.document.dispatchEvent(new harness.window.Event('click'))],
    ['no event at all', (harness) => harness.letTimePass(300)]
  ]) {
    test(`wakes for a song that starts, from ${title}`, async (t) => {
      const harness = await sleepingHarness(t);
      setPlayer(harness.media, { paused: false });
      await signal(harness);
      await flushPromises();
      assert.deepEqual(harness.context.asked, ['resume']);
      assert.equal(harness.context.state, 'running');
      // Awake for as long as it plays.
      await harness.letTimePass(OVER_A_MINUTE);
      assert.deepEqual(harness.context.asked, ['resume']);
    });
  }

  test('wakes for a song that starts just as the context goes to sleep', async (t) => {
    const harness = await playingHarness(t);
    pause(harness);
    // Up to the moment the engine asks, when a browser still says "running".
    let asked = false;
    const { suspend } = harness.context;
    harness.context.suspend = function () {
      const done = suspend.call(this);
      assert.equal(this.state, 'running');
      setPlayer(harness.media, { paused: false });
      tell(harness, 'play');
      asked = true;
      return done;
    };
    await harness.letTimePass(OVER_A_MINUTE);
    assert.ok(asked);
    await flushPromises();
    assert.deepEqual(harness.context.asked, ['suspend', 'resume']);
    assert.equal(harness.context.state, 'running');
  });

  test('sleeps on through clicks and page changes while nothing plays', async (t) => {
    const harness = await sleepingHarness(t);
    const { document, Event } = harness.window;
    for (let index = 0; index < 3; index++) {
      document.dispatchEvent(new Event('click'));
      document.dispatchEvent(new Event('yt-navigate-finish'));
      // YouTube reuses its player for the next song, at normal speed.
      harness.media.playbackRate = 1;
      tell(harness, 'emptied');
      tell(harness, 'loadedmetadata');
      await harness.letTimePass(1000);
    }
    assert.deepEqual(harness.context.asked, []);
  });

  // The clock of a sleeping context stands still, so a fade or a silent gap
  // set on it would only run, and be heard, once the next song has begun. And
  // waking it for a change would open the sound device with nothing to play.
  for (const [title, message, kept] of [
    ['a setting', { ...ON, settings: { ...SETTINGS, reverb: 100 } }, { wet: 0.7, outputs: [0, 1], keepPitch: true }],
    ['a change of pitch mode', { ...ON, settings: { ...SETTINGS, keepPitch: false } }, { outputs: [0, 1], keepPitch: false }],
    ['the effect turned off', OFF, { outputs: [1, 0], keepPitch: false }]
  ]) {
    test(`has ${title} in place for the next song without waking`, async (t) => {
      const harness = await sleepingHarness(t);
      const { context, media } = harness;
      const wet = context.gains[2].gain;
      const outputs = outputGains(context).map(({ gain }) => gain);
      const now = context.currentTime;
      const wetKept = kept.wet ?? wet.value;
      const heard = () => {
        for (let time = now; time < now + 0.4; time += 0.005) {
          assert.deepEqual(outputs.map((gain) => gain.valueAt(time)), kept.outputs);
          assert.equal(wet.valueAt(time), wetKept);
        }
      };
      await harness.dispatch(message, { advance: 0 });
      assert.equal(media.preservesPitch, kept.keepPitch);
      await harness.letTimePass(1000);
      heard();
      assert.deepEqual(context.asked, []);

      await play(harness);
      assert.deepEqual(context.asked, ['resume']);
      assert.equal(context.currentTime, now);
      heard();
    });
  }

  test('never goes to sleep on a change that is still waiting', async (t) => {
    const harness = await playingHarness(t);
    pause(harness);
    await harness.letTimePass(MINUTE - 300);
    await harness.dispatch({ ...ON, settings: { ...SETTINGS, keepPitch: false } });
    assert.equal(harness.media.preservesPitch, false);
    await harness.letTimePass(1000);
    assert.deepEqual(harness.context.asked, []);
    await harness.letTimePass(MINUTE);
    assert.deepEqual(harness.context.asked, ['suspend']);
    assert.deepEqual(outputLevels(harness), [0, 1]);
  });

  for (const [title, end] of [
    ['the extension is turned off', (harness) => harness.turnOff()],
    ['YouTube permission is revoked', (harness) => harness.dispatch({ type: 'YOUTUBE_PERMISSION_REVOKED' })]
  ]) {
    test(`puts a sleeping player back when ${title}, and still wakes for it`, async (t) => {
      const harness = await sleepingHarness(t);
      await end(harness);
      assert.equal(harness.media.playbackRate, 1);
      assert.equal(harness.media.preservesPitch, false);
      assert.deepEqual(outputLevels(harness), [1, 0]);
      await harness.letTimePass(1000);
      assert.deepEqual(harness.context.asked, []);

      await play(harness);
      assert.deepEqual(harness.context.asked, ['resume']);
      assert.deepEqual(outputLevels(harness), [1, 0]);
    });
  }

  test('wakes for a player that is put back into the page playing', async (t) => {
    const harness = await sleepingHarness(t);
    const source = harness.context.sources[0];
    harness.media.remove();
    await waitFor(() => source.connections.length === 0);
    // It starts before the engine has seen that it is back.
    harness.window.document.body.append(harness.media);
    await play(harness);
    assert.deepEqual(harness.context.asked, []);
    await waitFor(() => source.connections.length > 0);
    assert.deepEqual(harness.context.asked, ['resume']);
  });

  test('wakes for a new player only once it plays', async (t) => {
    const harness = await sleepingHarness(t);
    const { context } = harness;
    const paused = addPlayer(harness, { paused: true });
    await waitFor(() => context.sources.length === 2);
    addPlayer(harness, { paused: true });
    await waitFor(() => context.sources.length === 3);
    assert.deepEqual(context.asked, []);
    // Each has its effect in place all the same.
    assert.deepEqual(outputGains(context).map(({ gain }) => gain.value), [0, 1, 0, 1, 0, 1]);
    await play(harness, paused);
    assert.deepEqual(context.asked, ['resume']);

    pause(harness, paused);
    await harness.letTimePass(OVER_A_MINUTE);
    addPlayer(harness, { paused: false });
    await waitFor(() => context.sources.length === 4);
    assert.deepEqual(context.asked, ['resume', 'suspend', 'resume']);
  });

  // Whatever keeps the context from running, a song that plays gets it back
  // without another sign from the page.
  for (const [title, answer] of [
    ['refuses', () => Promise.reject(new Error('NotAllowedError'))],
    ['does not answer', () => new Promise(() => {})]
  ]) {
    test(`starts over after ten seconds when the browser ${title}`, async (t) => {
      const harness = await sleepingHarness(t);
      const { context } = harness;
      context.held = answer();
      setPlayer(harness.media, { paused: false });
      tell(harness, 'play');
      // Not over and over: Chromium keeps every request, and warns of each.
      await harness.letTimePass(9000);
      assert.deepEqual(context.asked, ['resume']);
      context.held = null;
      await harness.letTimePass(2000);
      assert.deepEqual(context.asked, ['resume', 'suspend', 'resume']);
      assert.equal(context.state, 'running');
    });
  }

  test('starts a context that stopped by itself while a song plays', async (t) => {
    const harness = await playingHarness(t);
    harness.context.state = 'suspended';
    await harness.letTimePass(11_000);
    assert.equal(harness.context.state, 'running');
  });

  // The sound output can fail just as the context starts, as when Chromium's
  // sound service ends. Chromium then tries it again only after a suspend().
  test('tries a sound output that failed again, for a song and not too often', async (t) => {
    const harness = await sleepingHarness(t);
    const { context } = harness;
    const start = async () => {
      setPlayer(harness.media, { paused: false });
      tell(harness, 'play');
      await flushPromises();
    };
    context.failures = 3;
    await start();
    assert.deepEqual(context.asked, ['resume', 'suspend']);
    await harness.letTimePass(900);
    assert.deepEqual(context.asked, ['resume', 'suspend']);
    await harness.letTimePass(400);
    assert.deepEqual(context.asked, ['resume', 'suspend', 'resume', 'suspend']);

    // Nothing to try it for, until a song starts again.
    pause(harness);
    await harness.letTimePass(5000);
    assert.equal(context.asked.length, 4);
    // Which counts at once. This is the third to fail.
    await start();
    assert.deepEqual(context.asked.slice(4), ['resume', 'suspend']);
    await harness.letTimePass(1300);
    assert.equal(context.state, 'running');
    assert.deepEqual(outputLevels(harness), [0, 1]);
  });

  // In a tab hidden for over five minutes the check on the bridge runs once a
  // minute, which is too long to wait.
  test('tries a sound output that failed again without the check on the bridge', async (t) => {
    const harness = await sleepingHarness(t);
    const { context, window } = harness;
    context.failures = 3;
    setPlayer(harness.media, { paused: false });
    tell(harness, 'play');
    await flushPromises();
    window.clearInterval(harness.bridgeTimer());
    await harness.letTimePass(3500);
    assert.equal(context.failures, 0);
    assert.equal(context.state, 'running');
  });

  // A page stays open when the extension is updated, and its songs have to be
  // heard with nothing but the page's old engine there.
  test('goes on looking for a song once the extension is gone, until one plays', async (t) => {
    const harness = await sleepingHarness(t);
    const { context, media } = harness;
    await harness.turnOff();
    await harness.letTimePass(5000);
    assert.deepEqual(context.asked, []);
    // No event says so, and the browser doesn't answer at first.
    context.held = new Promise(() => {});
    setPlayer(media, { paused: false });
    await harness.letTimePass(1000);
    context.held = null;
    await harness.letTimePass(10_000);
    assert.deepEqual(context.asked, ['resume', 'suspend', 'resume']);
    assert.equal(context.state, 'running');
    assert.equal(media.playbackRate, 1);
    assert.deepEqual(outputLevels(harness), [1, 0]);

    // From then on the context just runs.
    pause(harness);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.equal(context.asked.length, 3);
    assert.equal(harness.bridgeTimer(), undefined);
  });

  test('leaves nothing of a silent gap behind when the sound output fails in it', async (t) => {
    const harness = await playingHarness(t);
    const { context } = harness;
    const outputs = outputGains(context).map(({ gain }) => gain);
    await harness.dispatch({ ...ON, settings: { ...SETTINGS, keepPitch: false } }, { advance: 0 });
    await harness.letTimePass(50);
    assert.equal(harness.media.preservesPitch, false);
    context.listeners.get('error')();
    await harness.dispatch({ ...ON, settings: { ...SETTINGS, keepPitch: false } }, { advance: 0 });
    const now = context.currentTime;
    for (let time = now; time < now + 0.4; time += 0.005) {
      assert.deepEqual(outputs.map((gain) => gain.valueAt(time)), [0, 1]);
    }
  });

  test('sleeps as soon when the same settings are sent again', async (t) => {
    const harness = await playingHarness(t);
    pause(harness);
    await harness.letTimePass(MINUTE / 2);
    await harness.dispatch(ON);
    await harness.letTimePass(MINUTE / 2 + 1000);
    assert.deepEqual(harness.context.asked, ['suspend']);
  });

  test('still starts a context the browser held back at a click, with nothing playing', async (t) => {
    const harness = await playingHarness(t);
    pause(harness);
    harness.context.state = 'suspended';
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(harness.context.asked, []);
    harness.window.document.dispatchEvent(new harness.window.Event('click'));
    assert.deepEqual(harness.context.asked, ['resume']);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(harness.context.asked, ['resume', 'suspend']);
  });

  // The context is opened as soon as a player has its metadata, and a film's
  // keys come after that. Nothing ever plays in it then.
  test('lets a context sleep that was opened for a player with keys', async (t) => {
    const harness = await createContentHarness({ readyState: 0 });
    t.after(() => close(harness));
    await harness.letTimePass(OVER_A_MINUTE);
    await harness.dispatch(ON);
    setPlayer(harness.media, { readyState: 1 });
    tell(harness, 'loadedmetadata');
    setPlayer(harness.media, { readyState: 2, mediaKeys: {}, paused: false });
    tell(harness, 'loadeddata');
    assert.equal(harness.context.sources.length, 0);
    await harness.letTimePass(MINUTE - 1000);
    assert.deepEqual(harness.context.asked, []);
    await harness.letTimePass(2000);
    assert.deepEqual(harness.context.asked, ['suspend']);

    // The effect turned on for the next video, which has no keys.
    const video = addPlayer(harness, { paused: true });
    await harness.dispatch(ON);
    assert.equal(harness.context.sources.length, 1);
    assert.deepEqual(harness.context.asked, ['suspend']);
    await play(harness, video);
    assert.deepEqual(harness.context.asked, ['suspend', 'resume']);
    assert.deepEqual(outputLevels(harness), [0, 1]);
  });

  // A setting can put an effect into the graph while the context's clock
  // stands still, and one it no longer uses leaves as the song wakes it.
  test('changes which effects are at work around the sleep', async (t) => {
    const harness = await sleepingHarness(t);
    const { context } = harness;
    const atWork = () => branchesAtWork(context);
    await harness.dispatch({ ...ON, settings: PLAIN });
    await harness.letTimePass(0);
    assert.deepEqual(atWork(), [BOTH]);
    assert.deepEqual(context.asked, []);
    await play(harness);
    assert.deepEqual(context.asked, ['resume']);
    assert.deepEqual(atWork(), [RESTING]);

    pause(harness);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(context.asked, ['resume', 'suspend']);
    await harness.dispatch(ON);
    await harness.letTimePass(0);
    assert.deepEqual(atWork(), [BOTH]);
    assert.deepEqual(context.asked, ['resume', 'suspend']);
    await play(harness);
    assert.deepEqual(context.asked, ['resume', 'suspend', 'resume']);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(context.gains[2].gain.value, 0.35);
    assert.deepEqual(outputLevels(harness), [0, 1]);
  });

  // Which doesn't say when the sound output fails.
  test('keeps the audio context running in an old Chromium', async (t) => {
    delete FakeAudioContext.prototype.onerror;
    t.after(() => (FakeAudioContext.prototype.onerror = null));
    const harness = await playingHarness(t);
    assert.equal(harness.context.listeners.size, 0);
    pause(harness);
    await harness.letTimePass(OVER_A_MINUTE);
    assert.deepEqual(harness.context.asked, []);
  });

  // In Firefox a player doesn't wait for the context, and a song that woke it
  // would lose its beginning while the sound device opens. So the engine holds
  // every captured player at speed 0 while the context sleeps, and gives it
  // its speed back once the context runs. Two things must never happen: a song
  // that runs on unheard, and, far worse, one that is left standing still.
  describe('while the audio context sleeps in Firefox', () => {
    const FIVE_MINUTES = 5 * MINUTE;
    const OVER_FIVE_MINUTES = FIVE_MINUTES + 1000;
    const SPEED = SETTINGS.speed;
    const NEVER = new Promise(() => {});

    // The speed Firefox itself plays at, which other extensions see too.
    const native = (harness) =>
      Object.getOwnPropertyDescriptor(harness.window.HTMLMediaElement.prototype, 'playbackRate');
    const realSpeed = (harness, media = harness.media) => native(harness).get.call(media);
    const setFromOutside = (harness, speed, media = harness.media) => native(harness).set.call(media, speed);
    // Loading puts a player back to normal speed and stops it, as the page's
    // own load() does, and tells of it a moment later.
    function load(harness, media = harness.media) {
      setPlayer(media, { paused: true, ended: false });
      setFromOutside(harness, 1, media);
      tell(harness, 'loadstart', media);
    }
    // A sound output that opens when the test says so.
    function openLater({ context }) {
      let open;
      context.held = new Promise((resolve) => (open = resolve));
      return async () => {
        context.held = null;
        context.state = 'running';
        open();
        await flushPromises();
      };
    }
    // Nothing of the hold is left on the player, and it has this speed.
    function isFree(harness, speed, media = harness.media) {
      assert.equal(realSpeed(harness, media), speed);
      assert.equal(media.playbackRate, speed);
      assert.equal(Object.hasOwn(media, 'playbackRate'), false);
    }
    function isHeld(harness, speed, media = harness.media) {
      assert.equal(realSpeed(harness, media), 0);
      assert.equal(media.playbackRate, speed);
    }
    async function asleepInFirefox(t) {
      const harness = await playingHarness(t, { userAgent: FIREFOX_AGENT });
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.equal(harness.context.state, 'suspended');
      harness.context.asked.length = 0;
      return harness;
    }
    // Told to play, with the sound output still opening.
    async function waitingInFirefox(t) {
      const harness = await asleepInFirefox(t);
      const open = openLater(harness);
      await play(harness);
      isHeld(harness, SPEED);
      return { harness, open };
    }

    test('holds the song, after five minutes and not before', async (t) => {
      const harness = await playingHarness(t, { userAgent: FIREFOX_AGENT });
      assert.equal(harness.context.listeners.size, 0);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      pause(harness);
      await harness.letTimePass(FIVE_MINUTES - 1000);
      assert.deepEqual(harness.context.asked, []);
      isFree(harness, SPEED);
      await harness.letTimePass(2000);
      assert.deepEqual(harness.context.asked, ['suspend']);
      isHeld(harness, SPEED);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.deepEqual(harness.context.asked, ['suspend']);
      isHeld(harness, SPEED);
    });

    // Each of these has to be enough by itself.
    for (const [title, signal] of [
      ['its play event', (harness) => tell(harness, 'play')],
      ['a click', (harness) => harness.window.document.dispatchEvent(new harness.window.Event('click'))],
      ['no event at all', (harness) => harness.letTimePass(300)]
    ]) {
      test(`lets a song go once the sound output is open, from ${title}`, async (t) => {
        const harness = await asleepInFirefox(t);
        const open = openLater(harness);
        setPlayer(harness.media, { paused: false });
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
        assert.deepEqual(outputLevels(harness), [0, 1]);
      });
    }

    // Firefox answers resume() only once the context runs, so with no sound
    // output it never does.
    test('lets a song go after three seconds without a sound output, and holds no other', async (t) => {
      const harness = await asleepInFirefox(t);
      const { context, media } = harness;
      const open = openLater(harness);
      await play(harness);
      await harness.letTimePass(2900);
      isHeld(harness, SPEED);
      await harness.letTimePass(200);
      isFree(harness, SPEED);
      // Asked for again as long as it plays, but not over and over.
      await harness.letTimePass(9000);
      assert.ok(context.asked.length >= 3 && context.asked.length <= 5, String(context.asked));
      assert.ok(context.asked.every((asked) => asked === 'resume'));
      isFree(harness, SPEED);

      // Nor does the next song wait, or another player, or a new start.
      load(harness);
      await play(harness);
      isFree(harness, SPEED);
      const other = addPlayer(harness, { paused: false });
      await waitFor(() => context.sources.length === 2);
      isFree(harness, SPEED, other);
      pause(harness, other);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      await play(harness);
      isFree(harness, SPEED);

      // The output is back. The next sleep is one like the first.
      await open();
      isFree(harness, SPEED);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.equal(context.state, 'suspended');
      isHeld(harness, SPEED);
      await play(harness);
      isFree(harness, SPEED);
      assert.equal(media.paused, false);
    });

    test('lets a song go at once when the browser refuses the context', async (t) => {
      const harness = await asleepInFirefox(t);
      harness.context.held = Promise.reject(new Error('InvalidStateError'));
      await play(harness);
      await flushPromises();
      isFree(harness, SPEED);
    });

    test('lets a song go when asking for the context fails outright', async (t) => {
      const harness = await asleepInFirefox(t);
      harness.window.addEventListener('error', (event) => event.preventDefault());
      harness.context.resume = () => {
        throw new Error('it failed');
      };
      await play(harness);
      await harness.letTimePass(3100);
      assert.equal(realSpeed(harness), SPEED);
    });

    // Its page stays open with the engine in it, and nobody looks after it.
    for (const [title, start] of [
      ['asleep', async (t) => ({ harness: await asleepInFirefox(t) })],
      ['waiting for the sound output', waitingInFirefox]
    ]) {
      for (const [output, answer] of [['opens', 'opens'], ['never opens', NEVER]]) {
        test(`lets every player go for good when the extension is gone while ${title} and the output ${output}`, async (t) => {
          const { harness, open } = await start(t);
          const { context } = harness;
          if (answer === NEVER) context.held = NEVER;
          await harness.turnOff();
          if (answer !== NEVER) await open?.();
          await harness.letTimePass(answer === NEVER ? 3100 : 0);
          isFree(harness, 1);
          assert.equal(harness.media.preservesPitch, false);
          assert.deepEqual(outputLevels(harness), [1, 0]);

          // Whatever comes then, no player is held again.
          pause(harness);
          await harness.letTimePass(OVER_FIVE_MINUTES);
          isFree(harness, 1);
          load(harness);
          await play(harness);
          isFree(harness, 1);
          assert.equal(context.state, answer === NEVER ? 'suspended' : 'running');
          // Asked for until it runs, whatever kept it from running before.
          if (answer === NEVER) {
            pause(harness);
            context.held = null;
            await harness.letTimePass(4000);
            assert.equal(context.state, 'running');
          }
          await harness.letTimePass(300);
          assert.equal(harness.bridgeTimer(), undefined);
        });
      }
    }

    test('holds again after the extension is back', async (t) => {
      const harness = await asleepInFirefox(t);
      await harness.reinject();
      isFree(harness, 1);
      await harness.dispatch(ON);
      await harness.letTimePass(1000);
      isFree(harness, SPEED);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      isHeld(harness, SPEED);
      await play(harness);
      isFree(harness, SPEED);
    });

    // YouTube plays every song in the same player. As it loads one it reads
    // the player's speed and sets it again, and a 0 there would stay.
    for (const [title, start] of [
      ['asleep', async (t) => ({ harness: await asleepInFirefox(t) })],
      ['waiting for the sound output', waitingInFirefox]
    ]) {
      test(`holds the next song too when it is loaded while ${title}`, async (t) => {
        const { harness, open } = await start(t);
        const { media } = harness;
        const speed = media.playbackRate;
        setPlayer(media, { paused: true });
        setFromOutside(harness, 1);
        assert.equal(media.playbackRate, 1);
        media.playbackRate = speed;
        load(harness);
        isHeld(harness, 1);
        const openNow = open ?? openLater(harness);
        await play(harness);
        isHeld(harness, SPEED);
        await openNow();
        isFree(harness, SPEED);
      });
    }

    test('gives a song loaded just as the output opens its speed all the same', async (t) => {
      const { harness, open } = await waitingInFirefox(t);
      setPlayer(harness.media, { paused: true });
      setFromOutside(harness, 1);
      await open();
      isFree(harness, 1);
      tell(harness, 'loadstart');
      await play(harness);
      // After the fade a change of speed waits for.
      await harness.letTimePass(100);
      isFree(harness, SPEED);
    });

    test('keeps the song through a seek, a pause and another start while it waits', async (t) => {
      const { harness, open } = await waitingInFirefox(t);
      const { context } = harness;
      for (const type of ['seeking', 'seeked']) tell(harness, type);
      pause(harness);
      await harness.letTimePass(500);
      await play(harness);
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

    test('waits for a song that starts just as the context goes to sleep', async (t) => {
      const harness = await playingHarness(t, { userAgent: FIREFOX_AGENT });
      pause(harness);
      const { context } = harness;
      const { suspend } = context;
      let open;
      context.suspend = function () {
        const done = suspend.call(this);
        open = openLater(harness);
        setPlayer(harness.media, { paused: false });
        tell(harness, 'play');
        return done;
      };
      await harness.letTimePass(OVER_FIVE_MINUTES);
      assert.deepEqual(context.asked, ['suspend', 'resume']);
      isHeld(harness, SPEED);
      await open();
      isFree(harness, SPEED);
    });

    test('gives back the speed the page or a setting chose meanwhile, and never a 0', async (t) => {
      const harness = await asleepInFirefox(t);
      const { media } = harness;
      media.playbackRate = 1.25;
      isHeld(harness, 1.25);
      // From a script that saw the 0 and puts back what it saw.
      media.playbackRate = 0;
      isHeld(harness, 1.25);
      assert.throws(() => { media.playbackRate = 'fast'; }, { name: 'TypeError' });
      isHeld(harness, 1.25);
      await harness.dispatch({ ...ON, settings: { ...SETTINGS, speed: 0.6 } });
      isHeld(harness, 0.6);
      await harness.dispatch(OFF);
      isHeld(harness, 1);
      await play(harness);
      isFree(harness, 1);
    });

    // Other extensions work outside the page, past what the page is told. One
    // that heard of the 0 could remember it for every song to come.
    test('takes a speed from another extension, and never tells it of the 0', async (t) => {
      const harness = await playingHarness(t, { userAgent: FIREFOX_AGENT });
      const heard = [];
      harness.window.document.addEventListener('ratechange', () => heard.push(realSpeed(harness)), true);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      isHeld(harness, SPEED);
      assert.deepEqual(heard, []);
      setFromOutside(harness, 1.5);
      await harness.letTimePass(300);
      isHeld(harness, 1.5);
      assert.deepEqual(heard, [1.5]);

      // Just before the song starts, with no event that says so.
      const open = openLater(harness);
      setFromOutside(harness, 1.6);
      await flushPromises();
      setPlayer(harness.media, { paused: false });
      await harness.letTimePass(300);
      isHeld(harness, 1.6);
      // Once it has, not even until the next check.
      setFromOutside(harness, 1.4);
      await harness.letTimePass(0);
      isHeld(harness, 1.4);
      await open();
      isFree(harness, 1.4);
      assert.ok(!heard.includes(0), String(heard));
    });

    test('gives a song its speed again when another extension puts back the 0 it read', async (t) => {
      const { harness, open } = await waitingInFirefox(t);
      const read = realSpeed(harness);
      await open();
      isFree(harness, SPEED);
      setFromOutside(harness, read);
      await harness.letTimePass(300);
      isFree(harness, SPEED);

      // Also onto the next song, and with no sound output.
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      harness.context.held = NEVER;
      load(harness);
      await play(harness);
      await harness.letTimePass(3100);
      isFree(harness, SPEED);
      setFromOutside(harness, read);
      await harness.letTimePass(300);
      isFree(harness, SPEED);
    });

    test("leaves a player alone that the engine hasn't taken", async (t) => {
      const harness = await asleepInFirefox(t);
      const other = harness.window.document.createElement('audio');
      harness.window.document.body.append(other);
      setPlayer(other, { paused: true, ended: false });
      load(harness, other);
      setPlayer(other, { paused: false });
      tell(harness, 'play', other);
      await harness.letTimePass(5000);
      assert.equal(harness.context.sources.length, 1);
      isFree(harness, 1, other);
    });

    test('holds a player that comes during the sleep, and frees one that goes', async (t) => {
      const harness = await asleepInFirefox(t);
      const { context, media } = harness;
      const paused = addPlayer(harness, { paused: true });
      await waitFor(() => context.sources.length === 2);
      isHeld(harness, SPEED, paused);
      assert.deepEqual(context.asked, []);

      const [source] = context.sources;
      media.remove();
      await waitFor(() => source.connections.length === 0);
      isFree(harness, SPEED);
      harness.window.document.body.append(media);
      await waitFor(() => source.connections.length > 0);
      isHeld(harness, SPEED);

      const open = openLater(harness);
      const playing = addPlayer(harness, { paused: false });
      await waitFor(() => context.sources.length === 3);
      isHeld(harness, SPEED, playing);
      assert.deepEqual(context.asked, ['resume']);
      await open();
      for (const player of [media, paused, playing]) isFree(harness, SPEED, player);
    });

    // Then the context runs on, as it always did.
    for (const [title, take] of [
      ['has a speed of its own in the page', (harness) => {
        Object.defineProperty(harness.media, 'playbackRate', { configurable: true, writable: true, value: 1.3 });
      }],
      ["can't be changed", (harness) => Object.preventExtensions(harness.media)]
    ]) {
      test(`keeps the context running when a player ${title}`, async (t) => {
        const harness = await playingHarness(t, { userAgent: FIREFOX_AGENT });
        const other = addPlayer(harness, { paused: true });
        await waitFor(() => harness.context.sources.length === 2);
        take(harness);
        pause(harness);
        await harness.letTimePass(1000);
        let changes = 0;
        other.addEventListener('ratechange', () => changes++);
        await harness.letTimePass(2 * OVER_FIVE_MINUTES);
        assert.deepEqual(harness.context.asked, []);
        isFree(harness, SPEED, other);
        // Tried again only every five minutes: held and given back each time.
        assert.ok(changes <= 4, String(changes));
        assert.notEqual(realSpeed(harness), 0);
      });
    }

    test('keeps the context running when speed 0 is not let through', async (t) => {
      const harness = await createContentHarness({ userAgent: FIREFOX_AGENT, engineComesLater: true });
      t.after(() => close(harness));
      const { prototype } = harness.window.HTMLMediaElement;
      const { get, set } = native(harness);
      Object.defineProperty(prototype, 'playbackRate', {
        configurable: true,
        get,
        set(speed) {
          set.call(this, Math.max(0.1, speed));
        }
      });
      harness.injectEngine();
      setPlayer(harness.media, { paused: true });
      await harness.dispatch(ON);
      const { context } = harness;
      context.asked.length = 0;
      await harness.letTimePass(2 * OVER_FIVE_MINUTES);
      assert.deepEqual(context.asked, []);
      isFree(harness, SPEED);
    });

    test('gives a player its speed back whatever the page did to it meanwhile', async (t) => {
      for (const [change, own] of [
        [(media) => Object.freeze(media)],
        [(media) => delete media.playbackRate],
        [(media) => Object.defineProperty(media, 'playbackRate', { configurable: true, get: () => 1.3, set() {} }), 1.3]
      ]) {
        const harness = await asleepInFirefox(t);
        let paused = true;
        Object.defineProperty(harness.media, 'paused', { configurable: true, get: () => paused });
        change(harness.media);
        paused = false;
        tell(harness, 'play');
        await harness.letTimePass(300);
        assert.notEqual(realSpeed(harness), 0);
        setFromOutside(harness, 0.9);
        await harness.letTimePass(300);
        assert.equal(realSpeed(harness), 0.9);
        assert.equal(harness.media.playbackRate, own ?? 0.9);
      }
    });

    // Whatever else keeps the context from running there, songs play on.
    test('never holds a player for a context it did not put to sleep', async (t) => {
      const harness = await playingHarness(t, { userAgent: FIREFOX_AGENT });
      harness.context.state = 'suspended';
      await harness.letTimePass(20_000);
      isFree(harness, SPEED);
      pause(harness);
      await harness.letTimePass(OVER_FIVE_MINUTES);
      isFree(harness, SPEED);
      assert.deepEqual(harness.context.asked, []);
      // Nor does the engine wait for it once the extension is gone.
      await harness.turnOff();
      await harness.letTimePass(300);
      assert.equal(harness.bridgeTimer(), undefined);
    });
  });

  test('initializes safely before the document body exists', async (t) => {
    const harness = await createContentHarness({ withMedia: false, withoutBody: true });
    t.after(() => close(harness));

    assert.equal(harness.runtimeMessage.listeners.length, 1);
    assert.equal(harness.context, undefined);
  });

  // Firefox puts the scripts into a page as soon as its first bytes are
  // there, which can be before it has any element.
  test('finds the player of a page that had no root element yet', async (t) => {
    const harness = await createContentHarness({ withMedia: false, withoutRoot: true });
    t.after(() => close(harness));
    const { document } = harness.window;
    assert.ok(document.documentElement === null);
    const initial = await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
    assert.equal(initial.pending, true);

    const root = document.createElement('html');
    root.innerHTML = '<body><audio></audio></body>';
    const media = root.querySelector('audio');
    Object.defineProperties(media, {
      duration: { configurable: true, value: 120 },
      mediaKeys: { configurable: true, value: null },
      readyState: { configurable: true, value: 2 }
    });
    media.playbackRate = 1;
    document.appendChild(root);
    await waitFor(() => media.playbackRate === SETTINGS.speed);
    assert.equal((await harness.dispatch({ type: 'GET_STATE' })).processingActive, true);
  });
});
