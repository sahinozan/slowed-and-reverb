'use strict';

// Checks the audio capture trial's measurements (e2e/audio-capture/metrics.js)
// against computed signals, that its health checks reject bad windows, and
// that its requests to the extension's test driver end. No browser or sound
// device is involved.

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');
const vm = require('node:vm');

const { applyThroughExtension } = require('../e2e/audio-capture/harness');
const {
  captureProblems,
  channelStats,
  compareLevels,
  dominantTone,
  maxSilentRunMs,
  measureWindow,
  toneAmplitudes,
  toneNear,
  windowed
} = require('../e2e/audio-capture/metrics');
const { root } = require('./helpers/load-script');

const RATE = 48_000;

function sine(hz, amplitude, seconds = 1, rate = RATE) {
  const samples = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < samples.length; i++) samples[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  return samples;
}

function encode(samples) {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');
}

// One tone's amplitude by itself (Goertzel, Hann window), written plainly: what
// toneAmplitudes works out for four tones at a time.
function amplitudeAlone(samples, hz) {
  const coefficient = 2 * Math.cos((2 * Math.PI * hz) / RATE);
  let previous = 0;
  let beforePrevious = 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const weight = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (samples.length - 1));
    const current = samples[i] * weight + coefficient * previous - beforePrevious;
    beforePrevious = previous;
    previous = current;
    sum += weight;
  }
  const power = previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious;
  return (2 * Math.sqrt(Math.max(0, power))) / sum;
}

// Two page snapshots one second apart, as the trial's observer reports
// them, with the recorded samples in between.
function window({ left, right, contextAdvance = 1, state = 'running', lostFrames = 0, overflowFrames = 0, spanned, media } = {}) {
  const frames = left.length;
  const recorder = (nextFrame, lost, overflow, contextFrame) => ({
    ready: true,
    error: null,
    workletSampleRate: RATE,
    firstContextFrame: 0,
    nextFrame,
    lostFrames: lost,
    overflowFrames: overflow,
    contextFrameGaps: 0,
    emptyInputBlocks: 0,
    nonStereoBlocks: 0,
    blockSizes: [128],
    maxArrivalGapMs: 43,
    lastBatch: { startFrame: nextFrame - 2048, frames: 2048, contextFrame: contextFrame - 2048 }
  });
  const context = (currentTime) => ({ state, currentTime, sampleRate: RATE, destination: null });
  const player = (clock) =>
    media === null ? null : { clock, paused: false, ended: false, muted: false, volume: 1, playbackRate: 1, ...media };
  const before = {
    wallMs: 1000,
    contextCount: 1,
    errors: [],
    context: context(5),
    recorder: recorder(4096, 0, 0, 4096),
    media: player(2)
  };
  const after = {
    wallMs: 2000,
    contextCount: 1,
    errors: [],
    context: context(5 + contextAdvance),
    recorder: recorder(4096 + frames, lostFrames, overflowFrames, 4096 + (spanned ?? frames)),
    media: player(2 + (media?.advance ?? 1))
  };
  const read = { from: 4096, to: 4096 + frames, sampleRate: RATE, channels: [encode(left), encode(right)] };
  return { before, after, read };
}

function problemCodes(parts, expect, tones) {
  return captureProblems(measureWindow(parts.before, parts.after, parts.read, { tones }), expect, parts.read).map(
    (problem) => problem.code
  );
}

const STEREO = {
  channels: [
    { tones: [{ hz: 440, min: 0.2, max: 0.3 }, { hz: 660, min: 0, max: 0.005 }] },
    { tones: [{ hz: 660, min: 0.2, max: 0.3 }] }
  ]
};
const STEREO_TONES = [[440, 660], [660]];

describe('audio capture trial measurements', () => {
  test('reads the level and frequency of a known tone', () => {
    const tone = sine(352, 0.25);
    const near = toneNear(tone, RATE, 352);
    assert.ok(Math.abs(near.hz - 352) < 0.2, JSON.stringify(near));
    assert.ok(Math.abs(near.amplitude - 0.25) < 0.0025, JSON.stringify(near));
    assert.ok(toneNear(tone, RATE, 528).amplitude < 0.001);

    const mixed = sine(528, 0.1).map((value, i) => value + tone[i]);
    assert.ok(Math.abs(dominantTone(mixed, RATE).hz - 352) < 0.2);
  });

  // Not nearly the same: a check's limits were set from readings made one
  // tone at a time, so reading four together mustn't move any of them.
  test('read four tones at a time exactly as one at a time', () => {
    const samples = sine(440, 0.25, 0.2);
    // A little of everything besides the tone, the same on every run.
    let seed = 1;
    for (let i = 0; i < samples.length; i++) {
      seed = (seed * 16_807) % 2_147_483_647;
      samples[i] += (seed / 2_147_483_647 - 0.5) * 0.1;
    }
    const shared = windowed(samples);
    for (const four of [[40, 439.95, 440, 440.05], [616, 880, 1_234.5, 4_000], [440, 440, 440, 440]]) {
      assert.deepEqual(toneAmplitudes(shared, RATE, four), four.map((hz) => amplitudeAlone(samples, hz)));
    }
  });

  test('counts non-finite and clipped samples and finds silent stretches', () => {
    const samples = sine(440, 0.5, 0.1);
    assert.ok(Math.abs(channelStats(samples).rms - 0.5 / Math.SQRT2) < 0.001);
    samples[10] = NaN;
    samples[11] = Infinity;
    samples[12] = 1.5;
    const stats = channelStats(samples);
    assert.equal(stats.nonFinite, 2);
    assert.equal(stats.clipped, 1);

    const left = sine(440, 0.25);
    left.fill(0, RATE / 4, RATE / 4 + RATE / 10);
    const silentRun = maxSilentRunMs(left, new Float32Array(left.length), RATE);
    assert.ok(silentRun >= 90 && silentRun <= 100, String(silentRun));
  });

  test('a healthy stereo window has no problems', () => {
    const parts = window({ left: sine(440, 0.25), right: sine(660, 0.25), media: {} });
    assert.deepEqual(problemCodes(parts, { ...STEREO, media: { rate: 1 } }, STEREO_TONES), []);
  });

  test("an error the observer records fails the window, also one recorded after the window's last snapshot", () => {
    const error = 'the page asked an audio context for something it must not read';
    const parts = window({ left: sine(440, 0.25), right: sine(660, 0.25) });
    const atEnd = { ...parts, after: { ...parts.after, errors: [error] } };
    assert.deepEqual(problemCodes(atEnd, STEREO, STEREO_TONES), ['observer-error']);
    // The read comes after the last snapshot and carries the errors as they
    // stand then (capture-observer.js).
    const afterEnd = { ...parts, read: { ...parts.read, errors: [error] } };
    assert.deepEqual(problemCodes(afterEnd, STEREO, STEREO_TONES), ['observer-error']);
    // Told once when both have it.
    const both = measureWindow(parts.before, atEnd.after, afterEnd.read, { tones: STEREO_TONES });
    assert.deepEqual(both.errors, [error]);
  });

  test('silence, swapped channels and a muted player are not healthy', () => {
    const silent = window({ left: new Float32Array(RATE), right: new Float32Array(RATE) });
    assert.ok(problemCodes(silent, {}).includes('no-signal'));

    const swapped = window({ left: sine(660, 0.25), right: sine(440, 0.25) });
    assert.ok(problemCodes(swapped, STEREO, STEREO_TONES).includes('tone-missing'));

    const muted = window({ left: sine(440, 0.25), right: sine(660, 0.25), media: { muted: true } });
    assert.deepEqual(problemCodes(muted, { media: { rate: 1 } }), ['media-muted']);
  });

  test('looks for the strongest tone only where the sound is wrong, and keeps it', () => {
    const parts = window({ left: sine(660, 0.25), right: sine(660, 0.25) });
    const m = measureWindow(parts.before, parts.after, parts.read, { tones: STEREO_TONES });
    const strongest = { hz: 660, amplitude: 0.25 };
    assert.deepEqual(captureProblems(m, STEREO, parts.read).map((problem) => problem.message), [
      'channel 0: 440 Hz at 0 (wanted 0.2 to 0.3), strongest 660 Hz at 0.25',
      'channel 0: 660 Hz at 0.25 (wanted 0 to 0.005), strongest 660 Hz at 0.25'
    ]);
    assert.deepEqual(m.channels.map((channel) => channel.dominant), [strongest, undefined]);

    // A window nothing was recorded in has no tone to name.
    const none = window({ left: new Float32Array(0), right: new Float32Array(0) });
    assert.deepEqual(problemCodes({ ...none, read: null }, STEREO, STEREO_TONES), ['no-frames', 'no-signal', 'tone-missing', 'tone-missing']);
  });

  test('a stopped clock, lost frames or bad samples fail, whatever the signal', () => {
    const tones = { left: sine(440, 0.25), right: sine(660, 0.25) };
    assert.ok(problemCodes(window({ ...tones, contextAdvance: 0, state: 'suspended' })).includes('clock-stalled'));
    assert.ok(problemCodes(window({ ...tones, state: 'suspended' })).includes('not-running'));
    assert.ok(problemCodes(window({ ...tones, overflowFrames: 2048 })).includes('frames-lost'));
    assert.ok(problemCodes(window({ ...tones, spanned: RATE + 2048 })).includes('frame-mismatch'));

    const left = sine(440, 0.25);
    left[100] = NaN;
    assert.ok(problemCodes(window({ left, right: tones.right })).includes('non-finite'));

    const short = window({ left: sine(440, 0.25, 0.25), right: sine(660, 0.25, 0.25) });
    assert.ok(problemCodes(short).includes('frames-stalled'));
  });

  test('a player at the wrong speed fails', () => {
    const parts = window({ left: sine(352, 0.25), right: sine(528, 0.25), media: { advance: 1 } });
    assert.ok(problemCodes(parts, { media: { rate: 0.8 } }).includes('media-rate'));
  });
});

describe('audio capture trial level comparison', () => {
  const tones = [[440, 660], [660]];
  const measure = (left, right) => {
    const parts = window({ left, right });
    return measureWindow(parts.before, parts.after, parts.read, { tones });
  };
  const healthy = () => measure(sine(440, 0.25), sine(660, 0.25));
  const picks = [['stereo', 0, 440], ['stereo', 1, 660]];
  const run = (label, list) => ({ label, results: { stereo: list } });

  test('matching levels match, and silence counts as a change', () => {
    const same = compareLevels(run('a', [healthy(), healthy()]), run('b', [healthy()]), picks);
    assert.deepEqual(same.invalid, []);
    assert.equal(same.affected, false);
    assert.deepEqual(same.rows.map((row) => row.differenceDb), [0, 0]);

    // A muted run that records real silence, with a sound clock and
    // recorder, is a valid result: every level is missing.
    const silence = new Float32Array(RATE);
    const silent = compareLevels(run('a', [healthy()]), run('b', [measure(silence, silence)]), picks);
    assert.deepEqual(silent.invalid, []);
    assert.equal(silent.affected, true);
    assert.deepEqual(silent.rows.map((row) => [row.b, row.differenceDb]), [[0, null], [0, null]]);

    const quieter = compareLevels(run('a', [healthy()]), run('b', [measure(sine(440, 0.1), sine(660, 0.25))]), picks);
    assert.equal(quieter.affected, true);
    assert.ok(Math.abs(quieter.rows[0].differenceDb + 7.96) < 0.05, JSON.stringify(quieter.rows));
  });

  test('a window that is not valid data, on either side, makes the comparison invalid', () => {
    const corrupt = () => {
      const left = sine(440, 0.25);
      left[0] = NaN;
      return measure(left, sine(660, 0.25));
    };
    for (const [reference, compared, side] of [
      [[healthy()], [healthy(), corrupt()], 'b stereo window 2'],
      [[corrupt()], [healthy()], 'a stereo window 1']
    ]) {
      const result = compareLevels(run('a', reference), run('b', compared), picks);
      assert.equal(result.rows, null);
      assert.equal(result.affected, null);
      assert.equal(result.invalid.length, 1, JSON.stringify(result.invalid));
      assert.match(result.invalid[0], new RegExp(`^${side}: non-finite: 1 samples are not finite`));
    }

    const stalled = window({ left: sine(440, 0.25), right: sine(660, 0.25), contextAdvance: 0 });
    const clock = compareLevels(
      run('a', [healthy()]),
      run('b', [measureWindow(stalled.before, stalled.after, stalled.read, { tones })]),
      picks
    );
    assert.match(clock.invalid.join(), /clock-stalled/);

    assert.deepEqual(compareLevels(run('a', [healthy()]), run('b', []), picks).invalid, ['b stereo: no measurements']);
  });
});

// A page whose evaluate() runs the function in a fresh context and copies
// the result out, as the browser does with a serialized function, with a
// stand-in for the test driver. `live` counts the page's listeners and
// timers that are still set.
function driverPage(driver) {
  const listeners = new Set();
  const live = { listeners: 0, timers: new Set() };
  const post = (data) =>
    setImmediate(() => {
      if (data?.type === 'APPLY') driver?.(data, post);
      for (const listener of [...listeners]) listener({ data });
    });
  const page = {
    live,
    evaluate: async (fn, arg) =>
      structuredClone(await vm.runInNewContext(`(${fn})(arg)`, {
        arg,
        window: {
          addEventListener: (type, listener) => {
            assert.equal(type, 'message');
            listeners.add(listener);
            live.listeners = listeners.size;
          },
          removeEventListener: (type, listener) => {
            listeners.delete(listener);
            live.listeners = listeners.size;
          },
          postMessage: post
        },
        setTimeout: (callback, ms) => {
          const timer = setTimeout(() => {
            live.timers.delete(timer);
            callback();
          }, ms);
          live.timers.add(timer);
          return timer;
        },
        clearTimeout: (timer) => {
          live.timers.delete(timer);
          clearTimeout(timer);
        }
      }))
  };
  return page;
}

describe('audio capture trial requests to the extension', () => {
  const options = { timeoutMs: 200, backstopMs: 200 };
  const assertCleanedUp = (page) => {
    assert.equal(page.live.listeners, 0, 'the page kept its message listener');
    assert.equal(page.live.timers.size, 0, 'the page kept its timer');
  };

  test('returns the reply with the request ID, ignoring others', { timeout: 5_000 }, async () => {
    const page = driverPage(({ channel, id }, post) => {
      post({ channel, type: 'RESULT', id: `${id}-other`, reply: JSON.stringify({ error: 'not this request' }) });
      post({ channel: 'ELSEWHERE', type: 'RESULT', id, reply: JSON.stringify({ error: 'not this channel' }) });
      post({ channel, type: 'RESULT', id, reply: JSON.stringify({ result: { success: true } }) });
    });
    assert.deepEqual(await applyThroughExtension(page, { speed: 0.8 }, true, options), { success: true });
    assertCleanedUp(page);
  });

  test('fails by its deadline when no driver answers', { timeout: 5_000 }, async () => {
    const page = driverPage(null);
    const started = Date.now();
    await assert.rejects(
      applyThroughExtension(page, { speed: 0.8 }, true, options),
      /applying settings failed: no reply from the extension's test driver within 200 ms/
    );
    assert.ok(Date.now() - started < 1_000);
    assertCleanedUp(page);
  });

  test('fails on a reply it cannot read, or a reported error', { timeout: 5_000 }, async () => {
    const garbled = driverPage(({ channel, id }, post) => post({ channel, type: 'RESULT', id, reply: '{not json' }));
    await assert.rejects(
      applyThroughExtension(garbled, { speed: 0.8 }, true, options),
      /applying settings failed: the test driver's reply couldn't be read/
    );
    assertCleanedUp(garbled);

    const refused = driverPage(({ channel, id }, post) =>
      post({ channel, type: 'RESULT', id, reply: JSON.stringify({ error: 'no permission' }) })
    );
    await assert.rejects(applyThroughExtension(refused, {}, true, options), /applying settings failed: no permission/);
    assertCleanedUp(refused);
  });

  test('fails by its deadline when the page stops answering', { timeout: 5_000 }, async () => {
    const page = { evaluate: () => new Promise(() => {}) };
    await assert.rejects(
      applyThroughExtension(page, {}, true, options),
      /applying settings failed: the page didn't finish the request within 400 ms/
    );
  });
});

describe('audio capture trial files', () => {
  // The trial needs a sound device and runs only through its own scripts.
  test('stay out of npm test and the Playwright smoke tests', () => {
    const files = fs.readdirSync(path.join(root, 'e2e', 'audio-capture'));
    const playwrightDefault = /\.(spec|test)\.[cm]?[jt]sx?$/;
    const nodeTestDefault = /(^test(-.+)?\.[cm]?js$)|([.\-_]test\.[cm]?js$)/;
    assert.ok(files.includes('chromium-trial.js'));
    for (const file of files) {
      assert.doesNotMatch(file, playwrightDefault, file);
      assert.doesNotMatch(file, nodeTestDefault, file);
    }
    // Each Playwright config names its own files (tests/e2e-config.test.js
    // checks what they list), and neither reaches into the audio suites.
    for (const file of ['playwright.config.js', 'playwright.ui.config.js']) {
      const config = fs.readFileSync(path.join(root, file), 'utf8');
      assert.doesNotMatch(config, /audio-capture/, file);
    }
  });
});
