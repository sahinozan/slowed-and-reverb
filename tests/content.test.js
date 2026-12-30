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
  // 0, so each is in the graph only while it is in use and for 10 s after.
  // (Some real time passes too, so the checks just before that leave 2 s.)
  const PLAIN = { ...SETTINGS, reverb: 0, saturation: 0 };
  const BRANCH_KEPT_MS = 10_000;
  const NEITHER = { reverb: 0, impulse: false, saturation: 0, echo: 2 };
  const REVERB = { ...NEITHER, reverb: 1, impulse: true };
  const SATURATION = { ...NEITHER, saturation: 1 };
  const BOTH = { ...REVERB, saturation: 1 };

  // A page with the effect on.
  async function pageWith(t, settings) {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    const set = (next, enabled = true, options) =>
      harness.dispatch({ type: 'UPDATE_AUDIO', settings: next, enabled }, options);
    await set(settings);
    return { harness, set, context: harness.getContext(), atWork: () => branchesAtWork(harness.getContext()) };
  }

  test('never builds or feeds the reverb or the saturation for settings without them', async (t) => {
    const { set, context, atWork } = await pageWith(t, { ...PLAIN, echo: 0 });
    assert.deepEqual(atWork(), [NEITHER]);
    await set(PLAIN);
    await set(PLAIN, false);
    await set(PLAIN);
    assert.deepEqual(atWork(), [NEITHER]);
    assert.equal(context.convolvers[0].builds, 0);
    assert.equal(context.buffers.length, 0);
  });

  test('feeds the reverb and the saturation while they are in use and lets each go 10 s after', async (t) => {
    const { harness, set, context, atWork } = await pageWith(t, SETTINGS);
    assert.deepEqual(atWork(), [BOTH]);
    // Where the saturation's and the reverb's own gains go to 0.
    const [wet, saturation] = [context.gains[2].gain, context.gains[4].gain];

    await set({ ...SETTINGS, saturation: 0 });
    assert.equal(saturation.value, 0);
    await harness.letTimePass(BRANCH_KEPT_MS - 2000);
    assert.deepEqual(atWork(), [BOTH]);
    await harness.letTimePass(2000);
    assert.deepEqual(atWork(), [REVERB]);

    await set({ ...SETTINGS, reverb: 0 });
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(wet.value, 0);
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [SATURATION]);

    // Turned up again, it is built again, from the same impulse response.
    await set(SETTINGS);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(wet.value, 0.35);
    assert.equal(context.convolvers[0].builds, 2);
    assert.equal(context.buffers.length, 1);
  });

  test('keeps the reverb through a slider dragged to 0 and back', async (t) => {
    const { harness, set, context, atWork } = await pageWith(t, SETTINGS);
    for (const reverb of [20, 0, 20, 0, 0, 40, 0]) {
      await set({ ...SETTINGS, reverb }, true, { advance: 0.016 });
      assert.deepEqual(atWork(), [BOTH]);
    }
    await harness.letTimePass(BRANCH_KEPT_MS - 2000);
    // Up again just before it would have gone: it stays from then on.
    await set(SETTINGS);
    await harness.letTimePass(3 * BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(context.convolvers[0].builds, 1);
  });

  test('lets the reverb and the saturation go 10 s after the effect is turned off', async (t) => {
    const { harness, set, context, atWork } = await pageWith(t, SETTINGS);
    // Off and on again to compare: nothing was let go.
    await set(SETTINGS, false);
    await harness.letTimePass(BRANCH_KEPT_MS - 2000);
    await set(SETTINGS);
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(context.convolvers[0].builds, 1);

    await set(SETTINGS, false);
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [NEITHER]);
    await set(SETTINGS);
    assert.deepEqual(atWork(), [BOTH]);

    // The extension itself turned off. The 10 s count from the player's own
    // change, 40 ms later.
    await harness.turnOff();
    await harness.letTimePass(40);
    FakeAudioContext.advance(1);
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [NEITHER]);
  });

  test('never cuts the reverb off before the audio clock has played its fade', async (t) => {
    const { harness, set, context, atWork } = await pageWith(t, SETTINGS);
    const wet = context.gains[2].gain;

    // The context was suspended as the fade began, and runs again just
    // before the wait is over: the fade is still to be played.
    await set({ ...SETTINGS, reverb: 0 }, true, { advance: 0 });
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.equal(wet.value, 0.35);
    assert.deepEqual(atWork(), [BOTH]);
    FakeAudioContext.advance(1);
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.equal(wet.value, 0);
    assert.deepEqual(atWork(), [SATURATION]);

    // One that stays suspended plays nothing, so there is nothing to wait
    // for, and no timer is left to wake a sleeping page.
    await set({ ...SETTINGS, reverb: 0, saturation: 0 }, true, { advance: 0 });
    context.state = 'suspended';
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [NEITHER]);
  });

  test('lets the reverb of a player taken out of the page go at once, and only that one', async (t) => {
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
    assert.deepEqual(atWork(), [NEITHER, BOTH]);

    // Paused is not gone: a paused player's reverb stays for when it goes on.
    second.dispatchEvent(new harness.window.Event('pause'));
    await harness.letTimePass(3 * BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [NEITHER, BOTH]);

    harness.window.document.body.appendChild(harness.media);
    await waitFor(() => context.sources[0].connections.length > 0);
    await harness.letTimePass(0);
    assert.deepEqual(atWork(), [BOTH, BOTH]);
    assert.equal(context.buffers.length, 1);
  });

  // Freeing what the reverb holds stops the clock of every audio worklet for
  // a moment in Chromium.
  test('frees what an unused reverb holds only while no song plays', async (t) => {
    const { harness, set, context, atWork } = await pageWith(t, SETTINGS);
    let paused = false;
    Object.defineProperty(harness.media, 'paused', { configurable: true, get: () => paused });
    const pause = () => {
      paused = true;
      harness.media.dispatchEvent(new harness.window.Event('pause'));
    };
    const RESTING = { ...NEITHER, impulse: true };

    // Out of the graph during the song, and back without being built again.
    for (const [settings, enabled] of [[PLAIN, true], [SETTINGS, false]]) {
      await set(settings, enabled);
      await harness.letTimePass(BRANCH_KEPT_MS);
      assert.deepEqual(atWork(), [RESTING]);
      await set(SETTINGS);
      assert.deepEqual(atWork(), [BOTH]);
    }
    assert.equal(context.convolvers[0].builds, 1);
    // One in use stays when the song is paused.
    pause();
    assert.deepEqual(atWork(), [BOTH]);
    paused = false;

    await set(PLAIN);
    await harness.letTimePass(BRANCH_KEPT_MS);
    assert.deepEqual(atWork(), [RESTING]);
    pause();
    assert.deepEqual(atWork(), [NEITHER]);
  });

  // In Firefox a change scheduled in the task that builds the reverb jumps
  // (countInTask in content-harness.js).
  test('builds the reverb in a task that schedules no change', async (t) => {
    const { harness, set, context } = await pageWith(t, SETTINGS);
    await set(PLAIN);
    await harness.letTimePass(BRANCH_KEPT_MS);
    // Turned up during a song.
    await set(SETTINGS);
    await set(SETTINGS, false);
    await harness.letTimePass(BRANCH_KEPT_MS);
    // The effect turned on again.
    await set(SETTINGS);
    assert.equal(context.convolvers[0].builds, 3);
    assert.equal(context.changesHeldUp, 0);
  });

  test('is only without its reverb while the page is slow to build it, and calls it off when it is no longer wanted', async (t) => {
    const { harness, set, context, atWork } = await pageWith(t, PLAIN);
    const wet = context.gains[2].gain;
    // Straight to the engine, with no time passing after it.
    const send = (settings, enabled = true) => harness.window.dispatchEvent(
      new harness.window.MessageEvent('message', {
        source: harness.window,
        data: { channel: 'SLOWED_REVERB_YOUTUBE', type: 'APPLY', settings, enabled }
      })
    );

    // All but the reverb itself is on its way at once.
    send(SETTINGS);
    assert.deepEqual(atWork(), [SATURATION]);
    assert.equal(wet.valueAt(context.currentTime + 1), 0.35);
    // Changes and the effect turned off before it was built.
    send(SETTINGS);
    send({ ...SETTINGS, reverb: 0 });
    await harness.letTimePass(100);
    assert.equal(context.convolvers[0].builds, 0);
    send(SETTINGS);
    send(SETTINGS, false);
    await harness.letTimePass(100);
    assert.equal(context.convolvers[0].builds, 0);

    // Wanted by several changes in a row, it is built once.
    for (const reverb of [10, 20, 30, 40]) send({ ...SETTINGS, reverb });
    await harness.letTimePass(100);
    assert.deepEqual(atWork(), [BOTH]);
    assert.equal(context.convolvers[0].builds, 1);

    // One that couldn't be built is tried again at the next change.
    await set({ ...SETTINGS, reverb: 0 });
    await harness.letTimePass(BRANCH_KEPT_MS);
    const errors = [];
    harness.window.addEventListener('error', (event) => {
      event.preventDefault();
      errors.push(event.message);
    });
    context.sampleRate = 24;
    send(SETTINGS);
    await waitFor(() => errors.length > 0);
    assert.match(errors[0], /NotSupportedError/);
    context.sampleRate = FakeAudioContext.sampleRate;
    await set(SETTINGS);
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
    const harness = await createContentHarness({
      remembered: {
        enabled: true,
        settings: SETTINGS,
        url: 'https://www.youtube.com/watch?v=previous'
      }
    });
    t.after(() => close(harness));

    assert.equal(harness.media.playbackRate, SETTINGS.speed);
    assert.equal(
      harness.runtimeMessages.some(
        (message) => message.type === 'CONTENT_STATE_CHANGED' && message.enabled === true
      ),
      true
    );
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

  test('attaches a replacement player whose metadata loaded before insertion', async (t) => {
    const harness = await createContentHarness();
    t.after(() => close(harness));
    await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });

    harness.media.remove();
    const replacement = harness.window.document.createElement('audio');
    Object.defineProperties(replacement, {
      duration: { configurable: true, value: 240 },
      mediaKeys: { configurable: true, value: null },
      readyState: { configurable: true, value: 1 }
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

  test('initializes safely before the document body exists', async (t) => {
    const harness = await createContentHarness({ withMedia: false, withoutBody: true });
    t.after(() => close(harness));

    assert.equal(harness.runtimeMessage.listeners.length, 1);
    assert.equal(harness.context, undefined);
  });
});
