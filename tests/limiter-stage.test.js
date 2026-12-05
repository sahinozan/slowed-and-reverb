'use strict';

// The limiter stage: the block between the "Limiter stage" comments in
// extension/youtube-main.js, extension/spotify-main.js and
// site/demo-audio.js. It is the limiter with, in Firefox, a filter each side
// of it that cancels the filters Firefox's compressor still has; how far the
// sound is turned down before it for an equalizer boost; and how a Bass
// boost eases off by itself before it. These tests run the block with a
// stand-in for the browser; what it does to sound is checked in real
// browsers by e2e/ui/limiter.spec.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');

const { FakeAudioContext, FakeAudioNode, createContentHarness } = require('./helpers/content-harness');
const { LIMITER_STAGE_FILES, limiterStage, loadLimiterStage } = require('../e2e/limiter-stage');
const { root } = require('./helpers/load-script');

const FIREFOX = 'Mozilla/5.0 (Macintosh; rv:159.0) Gecko/20100101 Firefox/159.0';
const CHROMIUM = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

// Stands for OfflineAudioContext: what it renders is the tone it was given,
// at `gain` times its level. `problem` makes it fail where a browser could.
function offlineContext({ gain = 1, problem = null } = {}) {
  const made = [];
  class FakeOfflineAudioContext {
    constructor(channels, frames, sampleRate) {
      if (problem === 'constructor') throw new Error('no offline rendering');
      Object.assign(this, { channels, frames, sampleRate, compressors: [], destination: new FakeAudioNode('destination') });
      made.push(this);
    }

    createBuffer(channels, length) {
      const data = new Float32Array(length);
      return { getChannelData: () => data };
    }

    createBufferSource() {
      this.source = new FakeAudioNode('buffer-source');
      this.source.start = () => {};
      return this.source;
    }

    createDynamicsCompressor() {
      const node = new FakeAudioNode('compressor');
      this.compressors.push(node);
      return node;
    }

    async startRendering() {
      if (problem === 'rendering') throw new Error('rendering failed');
      const tone = this.source.buffer.getChannelData(0);
      this.tone = Float32Array.from(tone);
      const rendered = tone.map((sample) => sample * gain);
      return { getChannelData: () => rendered };
    }
  }
  return { FakeOfflineAudioContext, made };
}

const stageOf = (file) => limiterStage(fs.readFileSync(path.join(root, file), 'utf8'), file);
const settingsOf = (node) => ['threshold', 'knee', 'ratio', 'attack', 'release'].map((key) => node[key].value);
const targets = (node) => node.connections.map(({ target }) => target);

// Nodes are compared one by one and never printed. A node in an engine's
// graph leads to its whole page, and printing that for a failed comparison
// (as assert.equal and assert.deepEqual do) takes all the memory there is.
function leadsTo(node, expected, what) {
  const actual = targets(node);
  assert.ok(actual.length === expected.length && actual.every((target, index) => target === expected[index]), what);
}
const same = (actual, expected, what) => assert.ok(actual === expected, what);

// A filter's response at one frequency, as [real, imaginary].
function response({ feedforward, feedback }, frequency, sampleRate) {
  const turn = (-2 * Math.PI * frequency) / sampleRate;
  const sum = (list) =>
    list.reduce(([re, im], value, index) => [re + value * Math.cos(turn * index), im + value * Math.sin(turn * index)], [0, 0]);
  const [nr, ni] = sum(feedforward);
  const [dr, di] = sum(feedback);
  const size = dr * dr + di * di;
  return [(nr * dr + ni * di) / size, (ni * dr - nr * di) / size];
}

const decibels = ([re, im]) => 20 * Math.log10(Math.hypot(re, im));

describe('limiter stage', () => {
  test('is the same text in both engines and the website demo', () => {
    const [first, ...others] = LIMITER_STAGE_FILES.map(stageOf);
    for (const [index, stage] of others.entries()) {
      assert.equal(stage, first, `${LIMITER_STAGE_FILES[index + 1]} differs from ${LIMITER_STAGE_FILES[0]}`);
    }
  });

  test('is the only place a compressor or its filters are made', () => {
    for (const file of LIMITER_STAGE_FILES) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      const rest = source.replace(stageOf(file), '');
      assert.ok(!/createDynamicsCompressor|createIIRFilter/.test(rest), `${file} makes one outside its limiter stage`);
      assert.equal(source.split('connectLimiter(').length - 1, 2, `${file} connects the limiter once`);
      assert.equal(source.split('limiterHeadroom(').length - 1, 2, `${file} turns the sound down for the equalizer once`);
      assert.equal(source.split('connectBassEase(').length - 1, 2, `${file} connects the Bass boost's easing once`);
      assert.equal(source.split('bassEaseGains(').length - 1, 2, `${file} works out the easing's gains once`);
      assert.equal(source.split('setBassEase(').length - 1, 2, `${file} sets the turn-down and the easing's gains once`);
    }
  });

  // An equalizer boost used to reach the limiter, which then turned the
  // whole song down at every loud note of the band turned up. What that does
  // to sound is checked in real browsers (e2e/ui/limiter.spec.js).
  test('turns the sound down by three quarters of the largest equalizer boost, and not at all for a cut', () => {
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
    assert.equal(stage.EQUALIZER_TURN_DOWN, 0.75);
    const decibelsFor = (eqLow, eqMid, eqHigh) => 20 * Math.log10(stage.limiterHeadroom({ eqLow, eqMid, eqHigh }));
    const cases = [
      [[0, 0, 0], 0],
      [[8, 0, 0], -6],
      [[0, 6, 0], -4.5],
      [[0, 0, 12], -9],
      [[2, -3, 4], -3],
      [[12, 12, 12], -9],
      [[8, -12, -12], -6],
      [[0.5, 0, 0], -0.375],
      [[-12, -6, -1], 0],
      [[-12, 0, -12], 0]
    ];
    for (const [settings, expected] of cases) {
      const actual = decibelsFor(...settings);
      assert.ok(Math.abs(actual - expected) < 1e-9, `${settings.join('/')} dB: turned down by ${-actual} dB, expected ${-expected}`);
    }
    assert.equal(stage.limiterHeadroom({ eqLow: 0, eqMid: 0, eqHigh: 0 }), 1, 'nothing changes with the equalizer flat');
    assert.equal(stage.limiterHeadroom({ eqLow: -12, eqMid: -12, eqHigh: -12 }), 1, 'a cut is not made up for');
  });

  // A song the site has turned down arrives with room over it. The
  // turn-down used to be taken off all the same, so a Bass boost cost
  // volume for nothing on YouTube, which turns loud songs down.
  test('takes the room the site has left off the turn-down, for Bass alone', () => {
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
    const turnDown = (settings, siteVolume) => -20 * Math.log10(stage.limiterHeadroom(settings, siteVolume));
    const bass = (eqLow) => ({ eqLow, eqMid: 0, eqHigh: 0 });
    const half = -20 * Math.log10(0.5);
    const cases = [
      // The equalizer, how far the site has turned the song down, the turn-down in dB.
      [bass(8), 1, 6],
      [bass(8), 0.5, 0],
      [bass(12), 0.5, 9 - half],
      [bass(12), 0.25, 0],
      [bass(12), 0.9, 9 + 20 * Math.log10(0.9)],
      [bass(6), 0.7, 4.5 + 20 * Math.log10(0.7)],
      [bass(0), 0.5, 0],
      [bass(-12), 0.5, 0],
      // Mid and Treble don't ease off by themselves, so they keep the
      // whole turn-down, also beside a Bass boost that has the room.
      [{ eqLow: 0, eqMid: 8, eqHigh: 0 }, 0.5, 6],
      [{ eqLow: 0, eqMid: 0, eqHigh: 12 }, 0.25, 9],
      [{ eqLow: 12, eqMid: 4, eqHigh: 0 }, 0.25, 3],
      [{ eqLow: 12, eqMid: 0, eqHigh: 8 }, 0.5, 6],
      [{ eqLow: 12, eqMid: 2, eqHigh: 0 }, 0.5, 9 - half],
      // Left out, or no volume at all, nothing is taken to be turned down.
      [bass(8), undefined, 6],
      [bass(8), 0, 6],
      [bass(8), NaN, 6],
      [bass(8), -1, 6],
      [bass(8), 2, 6]
    ];
    for (const [settings, siteVolume, expected] of cases) {
      const actual = turnDown(settings, siteVolume);
      assert.ok(
        Math.abs(actual - expected) < 1e-9,
        `${Object.values(settings).join('/')} dB with the site at ${siteVolume}: turned down by ${actual} dB, expected ${expected}`
      );
    }
    assert.equal(stage.limiterHeadroom(bass(8), 0.5), 1, 'room enough leaves the sound as it is');
  });

  // What the easing listens to is the whole sound as it will reach the
  // limiter, so that the level it holds the sound under is the limiter's.
  test('the easing listens to the sound as loud as it reaches the limiter', () => {
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
    assert.deepEqual({ ...stage.BASS_EASE }, { threshold: -2.5, ratio: 20, attack: 0.01, release: 1, lookahead: 0.02, steady: 0.001 });
    const threshold = 10 ** (-2.5 / 20);
    const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-12, `${what}: ${actual}, expected ${expected}`);
    // Bass, turn-down, dry, echo, saturation, pan.
    const listen = (...settings) => stage.bassEaseGains(...settings).listen;
    near(listen(8, 1, 1, 0, 0, 0), 1 / threshold, 'a boost alone');
    near(listen(8, 0.5, 1, 0, 0, 0), 0.5 / threshold, 'turned down by half');
    near(listen(8, 1, 0.85, 0, 0, 0), 0.85 / threshold, 'with Reverb, whose dry part is quieter');
    near(listen(8, 1, 1, 0.5, 0, 0), 1.25 / threshold, 'with Echo, counted for half');
    near(listen(8, 0.5, 1, 0, 0.3, 0), 0.5 / (1 - (0.3 * 0.5) / threshold) / threshold, 'with Saturation, which adds more the quieter the sound');
    near(listen(8, 1, 1, 0, 0.6, 0), 1 / 0.25 / threshold, 'and at most four times as much');
    near(listen(0.5, 1, 1, 0, 0, 0), 1 / threshold, 'the smallest boost');
    // Pan puts one side onto the other: all of it at either end.
    near(listen(8, 1, 1, 0, 0, 1), 2 / threshold, 'panned all the way right');
    near(listen(8, 1, 1, 0, 0, -1), 2 / threshold, 'panned all the way left');
    near(listen(8, 1, 1, 0, 0, 0.5), (1 + Math.SQRT1_2) / threshold, 'panned half way');
    near(listen(8, 0.5, 1, 0, 0.3, 1), 1 / (1 - 0.3 / threshold) / threshold, 'panned, with Saturation');
    near(listen(8, 1, 1, 0, 0, undefined), 1 / threshold, 'with no Pan given');
    for (const boost of [0.5, 8, 12]) {
      const { eased, plain } = stage.bassEaseGains(boost, 1, 1, 0, 0, 0);
      assert.deepEqual([eased, plain], [1, 0], `a boost of ${boost} dB goes through the easing`);
    }
    // A cut, or no boost, goes past the easing whole: the easing's gain
    // would put back part of the bass a cut takes out.
    for (const bass of [0, -0.5, -12, NaN, undefined]) {
      assert.deepEqual({ ...stage.bassEaseGains(bass, 1, 1, 0.5, 0.6, 1) }, { listen: 0, eased: 0, plain: 1 }, `Bass at ${bass} dB`);
    }
  });

  // The sound reaches the mix 20 ms after it passed the equalizer. With the
  // turn-down lifted together with the equalizer, taking a Bass boost away
  // had the limiter take the whole song down by 5 dB for a moment.
  test('the turn-down and the easing\'s two paths change a lookahead after the equalizer', () => {
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
    const ease = { listen: { gain: 'listen' }, eased: { gain: 'eased' }, plain: { gain: 'plain' } };
    const changes = [];
    stage.setBassEase(ease, { gain: 'mixed' }, 0.5, { listen: 0.7, eased: 1, plain: 0 }, (...change) => changes.push(change));
    assert.deepEqual(changes, [
      ['mixed', 0.5, 0.02],
      ['listen', 0.7, 0],
      ['eased', 1, 0.02],
      ['plain', 0, 0.02]
    ]);
  });

  // The easing's own graph. `before` is the sound ahead of the Bass band and
  // `after` the sound behind it: the difference is the bass a boost adds,
  // and only that is turned down, by a level worked out from the whole.
  describe("the Bass boost's easing", () => {
    function eased(stage, sampleRate = 48000) {
      const context = new FakeAudioContext();
      context.sampleRate = sampleRate;
      const before = new FakeAudioNode('filter', context);
      const after = new FakeAudioNode('filter', context);
      const ease = stage.connectBassEase(context, before, after);
      const [minus, dryWait] = targets(before);
      const [added, heard] = targets(after);
      const [addedWait] = targets(added);
      const [once] = targets(ease.eased);
      const [twice] = targets(once);
      const [steady] = context.constants;
      const [pair] = targets(steady);
      const [detector] = context.compressors;
      const share = context.gains.find((node) => node.gain.value === 1000);
      return { ...ease, context, before, after, minus, dryWait, added, heard, addedWait, once, twice, steady, pair, detector, share };
    }

    test('scales only the bass a boost adds, by a level worked out from the whole', async () => {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
      await stage.limiterFilters.known;
      const graph = eased(stage);
      const { context, output, listen, minus, dryWait, added, heard, addedWait, once, twice, steady, pair, detector, share } = graph;

      // The added bass: the sound behind the band less the sound ahead of it.
      assert.equal(minus.gain.value, -1);
      assert.equal(added.gain.value, 1);
      leadsTo(minus, [added], 'the sound ahead of the band is taken off the sound behind it');
      // Both parts wait 20 ms, so the level is known before the sound arrives.
      assert.deepEqual([dryWait.type, addedWait.type], ['delay', 'delay']);
      assert.deepEqual([dryWait.delayTime.value, addedWait.delayTime.value], [0.02, 0.02]);
      leadsTo(dryWait, [output], 'the sound ahead of the band reaches the output untouched');
      leadsTo(added, [addedWait], 'the added bass waits');
      // It goes through the easing, scaled twice, or past it: a cut is
      // never scaled. Past it until a boost is set.
      leadsTo(addedWait, [graph.eased, graph.plain], 'then goes through the easing or past it');
      leadsTo(graph.eased, [once], 'through it, it is scaled');
      leadsTo(once, [twice], 'twice');
      leadsTo(twice, [output], 'on its way to the output');
      leadsTo(graph.plain, [output], 'past it, it reaches the output as it is');
      assert.deepEqual([graph.eased.gain.value, graph.plain.gain.value], [0, 1]);
      assert.equal(output.gain.value, 1);

      // The level: a steady signal on the detector's second channel comes
      // out scaled by the gain the detector works out for the first, and is
      // brought back to 1 for a detector with nothing to do.
      same(heard, listen, 'the whole sound is listened to');
      assert.equal(listen.gain.value, 0, 'idle until a boost is set');
      assert.equal(steady.offset.value, 0.001);
      assert.equal(steady.started, true);
      assert.equal(pair.type, 'merger');
      leadsTo(pair, [detector], 'the level and the steady signal reach the detector');
      assert.deepEqual(settingsOf(detector), [0, 0, 20, 0.01, 1]);
      assert.deepEqual([detector.channelCount, detector.channelCountMode], [2, 'explicit']);
      assert.equal(context.iirFilters.length, 0);
      // Added to gains that are 0 themselves, so the level is the gain.
      assert.deepEqual([once.gain.value, twice.gain.value], [0, 0]);
      leadsTo(share, [once.gain, twice.gain], 'the level sets both gains');
      // The size of each side of the sound, for the louder of the two.
      assert.equal(context.waveShapers.length, 3);
      for (const shaper of context.waveShapers) assert.deepEqual([...shaper.curve], [1, 0, 1]);
    });

    // A source that is playing keeps itself and everything after it alive.
    // Left running, the steady signal kept the detector of every player
    // YouTube had removed (measured in Chromium).
    test('stops its steady signal when asked, and starts a new one', async () => {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
      await stage.limiterFilters.known;
      const { context, start, stop, steady, pair } = eased(stage);

      start();
      assert.equal(context.constants.length, 1, 'one that is running is left alone');
      stop();
      assert.equal(steady.stopped, true);
      leadsTo(steady, [], 'the stopped signal leads to nothing');
      stop();
      assert.equal(context.constants.length, 1, 'stopping twice does nothing more');

      start();
      const [, next] = context.constants;
      assert.equal(context.constants.length, 2);
      assert.deepEqual([next.offset.value, next.started, next.stopped], [0.001, true, undefined]);
      leadsTo(next, [pair], 'the new signal reaches the detector');
      assert.deepEqual(next.connections[0].ports, [0, 1], "on the detector's second channel");
    });

    test("in Firefox, cancels the compressor's treble boost for the detector too", async () => {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), {
        userAgent: FIREFOX,
        OfflineAudioContext: offlineContext({ gain: 10 ** (-6.25 / 20) }).FakeOfflineAudioContext
      });
      await stage.limiterFilters.known;
      const { context, pair, detector } = eased(stage);
      const [cut] = context.iirFilters;

      assert.equal(context.iirFilters.length, 1);
      leadsTo(pair, [cut], 'the cut comes before the detector');
      leadsTo(cut, [detector], 'the cut leads to the detector');
      assert.deepEqual([cut.feedforward, cut.feedback], Object.values(stage.limiterFilter(48000, false)));
    });

    test('connected before Firefox has answered, has its cut taken out when the compressor has no filters', async () => {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), {
        userAgent: FIREFOX,
        OfflineAudioContext: offlineContext({ gain: 10 ** (1.2 / 20) }).FakeOfflineAudioContext
      });
      const { context, pair, detector } = eased(stage);
      const [cut] = context.iirFilters;
      leadsTo(pair, [cut], 'the cut comes before the detector until the answer');
      await stage.limiterFilters.known;

      leadsTo(pair, [detector], 'the level reaches the detector directly');
      leadsTo(cut, [], 'the cut leads to nothing');
      assert.equal(stage.limiterFilters.undo, null);
    });

    test('connected before Firefox has answered, keeps its cut when the compressor has the filters', async () => {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), {
        userAgent: FIREFOX,
        OfflineAudioContext: offlineContext({ gain: 10 ** (-6.25 / 20) }).FakeOfflineAudioContext
      });
      const { context, pair, detector } = eased(stage);
      const [cut] = context.iirFilters;
      await stage.limiterFilters.known;

      leadsTo(pair, [cut], 'the cut comes before the detector');
      leadsTo(cut, [detector], 'the cut leads to the detector');
    });
  });

  test('leaves the limiter as it was outside Firefox, and checks nothing', async () => {
    const { FakeOfflineAudioContext, made } = offlineContext();
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM, OfflineAudioContext: FakeOfflineAudioContext });
    assert.equal(stage.limiterFilters.present, false);
    assert.equal(stage.limiterFilters.undo, null, 'nothing waits for an answer');
    await stage.limiterFilters.known;
    assert.equal(stage.limiterFilters.present, false);
    assert.equal(made.length, 0);

    const context = new FakeAudioContext();
    const input = new FakeAudioNode('gain', context);
    const output = stage.connectLimiter(context, input);

    same(output, context.compressors[0], 'the sound leaves by the limiter');
    leadsTo(input, [output], 'input leads to output');
    assert.deepEqual(settingsOf(output), [-3, 3, 20, 0.003, 0.25]);
    assert.equal(context.iirFilters.length, 0);
  });

  test('in Firefox, puts the cut before the limiter and the boost after it', async () => {
    // Firefox 159 turned the check's tone down by 6.25 dB.
    const { FakeOfflineAudioContext, made } = offlineContext({ gain: 10 ** (-6.25 / 20) });
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: FIREFOX, OfflineAudioContext: FakeOfflineAudioContext });
    assert.equal(stage.limiterFilters.present, true, 'taken to have the filters until the check answers');
    await stage.limiterFilters.known;
    assert.equal(stage.limiterFilters.present, true);

    // The check: half a second of a 12 kHz tone at half scale, through a
    // compressor with the limiter's settings.
    assert.equal(made.length, 1);
    const [check] = made;
    assert.deepEqual([check.channels, check.frames, check.sampleRate], [1, 24000, 48000]);
    assert.deepEqual([...check.tone.slice(0, 8)], [0, 0.5, 0, -0.5, 0, 0.5, 0, -0.5]);
    assert.deepEqual(settingsOf(check.compressors[0]), [-3, 3, 20, 0.003, 0.25]);
    leadsTo(check.source, [check.compressors[0]], 'check.source leads to check.compressors[0]');
    leadsTo(check.compressors[0], [check.destination], 'check.compressors[0] leads to check.destination');

    const context = new FakeAudioContext();
    context.sampleRate = 48000;
    const input = new FakeAudioNode('gain', context);
    const output = stage.connectLimiter(context, input);
    const [cut, boost] = context.iirFilters;
    const [limiter] = context.compressors;

    leadsTo(input, [cut], 'input leads to cut');
    leadsTo(cut, [limiter], 'cut leads to limiter');
    leadsTo(limiter, [boost], 'limiter leads to boost');
    same(output, boost, 'the sound leaves by the boost');
    assert.deepEqual(settingsOf(limiter), [-3, 3, 20, 0.003, 0.25]);
    assert.deepEqual([cut.feedforward, cut.feedback], Object.values(stage.limiterFilter(48000, false)));
    assert.deepEqual([boost.feedforward, boost.feedback], Object.values(stage.limiterFilter(48000, true)));
  });

  test('in a Firefox whose compressor leaves treble alone, leaves the limiter as it was', async () => {
    // A compressor that follows the standard: the tone comes out 1.2 dB louder.
    const { FakeOfflineAudioContext } = offlineContext({ gain: 10 ** (1.2 / 20) });
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: FIREFOX, OfflineAudioContext: FakeOfflineAudioContext });
    await stage.limiterFilters.known;
    assert.equal(stage.limiterFilters.present, false);

    const context = new FakeAudioContext();
    const input = new FakeAudioNode('gain', context);
    same(stage.connectLimiter(context, input), context.compressors[0], 'the sound leaves by the limiter');
    assert.equal(context.iirFilters.length, 0);
  });

  test('keeps taking Firefox to have the filters when the check cannot run', async () => {
    const cases = [
      ['no offline rendering at all', undefined],
      ['a context that cannot be made', offlineContext({ problem: 'constructor' }).FakeOfflineAudioContext],
      ['a rendering that fails', offlineContext({ problem: 'rendering' }).FakeOfflineAudioContext]
    ];
    for (const [name, OfflineAudioContext] of cases) {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: FIREFOX, OfflineAudioContext });
      await stage.limiterFilters.known;
      assert.equal(stage.limiterFilters.present, true, name);
    }
  });

  // A limiter connected in the few milliseconds before Firefox has answered
  // is given the filters. If the answer is no, they have to come out again:
  // cancelling filters that aren't there lets peaks past the limiter.
  describe('connected before Firefox has answered', () => {
    // The stage, a graph made straight away, and what the graph looks like.
    function early(offline) {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: FIREFOX, OfflineAudioContext: offline });
      const context = new FakeAudioContext();
      const input = new FakeAudioNode('gain', context);
      const output = stage.connectLimiter(context, input);
      const [before, after] = context.iirFilters;
      const [limiter] = context.compressors;
      // The filters around the limiter, and a node of its own for the sound to leave by.
      leadsTo(input, [before], 'input leads to before');
      leadsTo(before, [limiter], 'before leads to limiter');
      leadsTo(limiter, [after], 'limiter leads to after');
      leadsTo(after, [output], 'after leads to output');
      assert.equal(output.type, 'gain');
      leadsTo(output, [], 'output leads to nothing');
      return { stage, context, input, output, before, after, limiter };
    }

    test('keeps its filters when the compressor has them', async () => {
      const { stage, context, input, output, before, after, limiter } = early(offlineContext({ gain: 10 ** (-6.25 / 20) }).FakeOfflineAudioContext);
      await stage.limiterFilters.known;

      leadsTo(input, [before], 'input leads to before');
      leadsTo(before, [limiter], 'before leads to limiter');
      leadsTo(limiter, [after], 'limiter leads to after');
      leadsTo(after, [output], 'after leads to output');
      assert.equal(stage.limiterFilters.undo, null);
      // One connected after the answer needs no node of its own to leave by.
      const later = stage.connectLimiter(context, new FakeAudioNode('gain', context));
      same(later, context.iirFilters[3], 'the sound leaves by the boost');
    });

    test('has its filters taken out when the compressor has none', async () => {
      const { stage, context, input, output, before, after, limiter } = early(offlineContext({ gain: 10 ** (1.2 / 20) }).FakeOfflineAudioContext);
      await stage.limiterFilters.known;

      leadsTo(input, [limiter], 'input leads to limiter');
      leadsTo(limiter, [output], 'limiter leads to output');
      leadsTo(before, [], 'before leads to nothing');
      leadsTo(after, [], 'after leads to nothing');
      assert.equal(stage.limiterFilters.undo, null);
      // And one connected after the answer is the limiter alone.
      const later = stage.connectLimiter(context, new FakeAudioNode('gain', context));
      same(later, context.compressors[1], 'the sound leaves by the limiter');
      assert.equal(context.iirFilters.length, 2);
    });

    test('keeps its filters when the check cannot run', async () => {
      const { stage, input, output, before, after, limiter } = early(offlineContext({ problem: 'rendering' }).FakeOfflineAudioContext);
      await stage.limiterFilters.known;

      leadsTo(input, [before], 'input leads to before');
      leadsTo(limiter, [after], 'limiter leads to after');
      leadsTo(after, [output], 'after leads to output');
      assert.equal(stage.limiterFilters.undo, null);
    });
  });

  test('the cut undoes the boost exactly, and both leave the bass alone', () => {
    for (const sampleRate of [24000, 44100, 48000, 96000]) {
      const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
      const boost = stage.limiterFilter(sampleRate, true);
      const cut = stage.limiterFilter(sampleRate, false);
      assert.equal(boost.feedforward.length, 5);
      assert.equal(boost.feedback.length, 5);
      assert.equal(boost.feedback[0], 1);
      assert.equal(cut.feedback[0], 1);
      for (const frequency of [0, 100, 1000, 4000, 10000, sampleRate / 2 - 1]) {
        const [br, bi] = response(boost, frequency, sampleRate);
        const [cr, ci] = response(cut, frequency, sampleRate);
        const together = Math.hypot(br * cr - bi * ci - 1, br * ci + bi * cr);
        assert.ok(together < 1e-12, `${sampleRate} Hz, ${frequency} Hz: boost then cut is off by ${together}`);
      }
      assert.ok(Math.abs(decibels(response(boost, 0, sampleRate))) < 1e-9, `${sampleRate} Hz: 0 Hz is left alone`);
    }
  });

  // Firefox's own numbers (setEmphasisStageParameters): stages of 4.4 dB an
  // octave apart, the highest at 15 kHz. The real browser decides whether
  // they are right (e2e/ui/limiter.spec.js); this notices a change to them.
  test("the boost is Firefox's", () => {
    const stage = loadLimiterStage(stageOf(LIMITER_STAGE_FILES[0]), { userAgent: CHROMIUM });
    const expected = {
      44100: { 1000: 1.365, 4000: 7.058, 10000: 11.845, 15000: 13.454 },
      48000: { 1000: 1.366, 4000: 7.065, 10000: 11.893, 15000: 13.572 }
    };
    for (const [sampleRate, levels] of Object.entries(expected)) {
      const boost = stage.limiterFilter(Number(sampleRate), true);
      for (const [frequency, level] of Object.entries(levels)) {
        const actual = decibels(response(boost, Number(frequency), Number(sampleRate)));
        assert.ok(Math.abs(actual - level) < 0.001, `${sampleRate} Hz, ${frequency} Hz: ${actual.toFixed(4)} dB, expected ${level}`);
      }
    }
  });

  test("YouTube's engine routes the effect through it", async (t) => {
    for (const [userAgent, filters] of [[undefined, 0], [FIREFOX, 2]]) {
      const harness = await createContentHarness({ userAgent });
      t.after(() => harness.dom.window.close());
      await harness.dispatch({ type: 'UPDATE_AUDIO', settings: { speed: 0.8, reverb: 40 }, enabled: true });
      const context = harness.getContext();
      // The Bass boost's easing is connected first: its detector, and in
      // Firefox the cut ahead of it.
      const [detector, limiter] = context.compressors;
      const [easeCut, cut, boost] = filters ? context.iirFilters : [null, ...context.iirFilters];
      const processed = context.gains.filter((node) => targets(node).includes(context.destination))[1];

      assert.equal(context.compressors.length, 2);
      assert.equal(context.iirFilters.length, filters ? filters + 1 : 0);
      assert.deepEqual(settingsOf(detector), [0, 0, 20, 0.01, 1]);
      if (filters) leadsTo(easeCut, [detector], "the easing's cut leads to its detector");
      // The Bass band comes last, and the easing takes the sound from each side of it.
      const [low, , high] = context.filters;
      assert.deepEqual([low.type, high.type], ['lowshelf', 'highshelf']);
      assert.ok(targets(high).includes(low), 'the Treble band leads to the Bass band');
      assert.equal(targets(high).length, 3, 'and to the two ends of the easing');
      assert.equal(targets(low).length, 2, 'the Bass band leads to the easing alone');
      leadsTo(context.panners[0], [filters ? cut : limiter], 'the panner leads to the limiter stage');
      if (filters) {
        leadsTo(cut, [limiter], 'cut leads to limiter');
        leadsTo(limiter, [boost], 'limiter leads to boost');
        leadsTo(boost, [processed], 'boost leads to processed');
      } else {
        leadsTo(limiter, [processed], 'limiter leads to processed');
      }
    }
  });
});
