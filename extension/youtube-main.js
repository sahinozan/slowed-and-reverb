// YouTube's audio engine. It runs in the page's own world, injected before
// content.js, which passes it the extension's settings. Firefox removes
// content.js outright when the extension is turned off, removed or updated, but
// the page keeps the audio nodes; from here they can still be turned off.
(() => {
  // The extension may inject this again, and after it is turned off and on
  // the engine already in the page keeps the players it captured.
  if (window.__slowedReverbYouTubeMain) return;
  window.__slowedReverbYouTubeMain = true;

  const CHANNEL = 'SLOWED_REVERB_YOUTUBE';
  const BRIDGE_CHECK_EVENT = `${CHANNEL}_CHECK`;
  const BRIDGE_CHECK_MS = 250;
  // The version this code was released as, which content.js compares with
  // its own. This engine stays in an open tab when the extension is updated,
  // and the new version's copy of this file then stops at the check above,
  // leaving the new content.js to talk to this one. tests/settings.test.js
  // keeps this equal to content.js's and the manifest's version.
  const VERSION = '1.2.1';

  // Copies of SlowedReverbSettings.DEFAULTS and BOUNDS (settings.js), which
  // the page's world does not load; tests/settings.test.js keeps them equal.
  const NEUTRAL_SETTINGS = Object.freeze({
    speed: 1,
    reverb: 0,
    echo: 0,
    pan: 0,
    width: 100,
    keepPitch: false,
    saturation: 0,
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0
  });
  const SETTING_BOUNDS = Object.freeze({
    speed: Object.freeze([0.5, 1.5]),
    reverb: Object.freeze([0, 100]),
    echo: Object.freeze([0, 100]),
    pan: Object.freeze([-100, 100]),
    width: Object.freeze([0, 200]),
    saturation: Object.freeze([0, 100]),
    eqLow: Object.freeze([-12, 12]),
    eqMid: Object.freeze([-12, 12]),
    eqHigh: Object.freeze([-12, 12])
  });

  const EQ_LOW_FREQUENCY = 200;
  const EQ_MID_FREQUENCY = 1000;
  const EQ_MID_Q = 1;
  const EQ_HIGH_FREQUENCY = 4000;

  const REVERB_DURATION = 2.0;
  const REVERB_DECAY = 2.5;
  const REVERB_WET_SCALE = 0.7;
  const REVERB_DRY_DUCK = 0.3;

  const ECHO_DELAY_SECONDS = 0.35;
  const ECHO_FEEDBACK = 0.35;
  const ECHO_WET_SCALE = 0.5;

  const SATURATION_DRIVE = 4;
  const SATURATION_WET_SCALE = 0.6;

  // How long a setting takes to move to a new value. Jumping straight to it
  // makes an audible click; this is too short to hear as a fade.
  const SMOOTHING_SECONDS = 0.025;
  // Changes start this far ahead. Firefox's audio clock, as a page reads it,
  // runs behind the sound being made, so a change starting "now" would start
  // in the past and jump to partway through.
  const SCHEDULE_AHEAD_SECONDS = 0.02;

  // The player itself clicks when it changes how it plays: Firefox for a
  // change of pitch mode and for a change of speed to normal speed itself,
  // away from it, or, with the pitch following the speed, from one side of
  // it to the other; Chromium only for a change of pitch mode, about 50 ms
  // after it (measured on both). So the output fades out first, the player
  // changes once it is silent, and the output stays silent until the click
  // has passed.
  //
  // How long that is in Firefox depends on the machine. On a Mac every
  // click had ended within 40 ms of the change, and a silence of 50 ms hid
  // it; on a Linux runner one came 52 ms after the change and got through
  // that silence (Firefox 159 and 160, issue #173). So the silence stays at
  // 80 ms there too.
  //
  // A change of speed that stays below normal speed, or stays above it,
  // makes no click in Firefox, whatever its size (measured in Firefox 159
  // and 160, for changes from 0.01 to 0.4), so it is made at once: a silent
  // gap for each step would turn stepping through speeds into a stutter.
  //
  // It is normal speed itself that Firefox's player clicks at. A speed a
  // ten-thousandth beside it behaves like any other: going to it and from it
  // on one side makes no click, and with the pitch kept neither does going
  // from one side to the other (measured in Firefox 160, issue #173). So
  // while the effect is on, a change to normal speed lands that far to the
  // side the player is on (playerSpeed), 0.17 of a cent off in pitch, and
  // needs no gap. A player that is at normal speed already stays on it.
  const FIREFOX = window.navigator.userAgent.includes('Firefox');
  const BESIDE_NORMAL_SPEED = 0.0001;
  // Speeds nearer each other than this are the same speed. Well under
  // BESIDE_NORMAL_SPEED, which has to count as a change from normal speed.
  const SAME_SPEED = 0.00001;
  const DIP_FADE_SECONDS = 0.01;
  // After the fade-out has finished, with a margin for page timers.
  const PLAYER_CHANGE_DELAY_MS = 40;
  // How long the output stays silent after the player changes.
  const PLAYER_CLICK_SECONDS = 0.08;
  // Firefox also goes silent for about 165 ms, then clicks, when a player is
  // first routed into the graph.
  const CAPTURE_SILENCE_SECONDS = FIREFOX ? 0.25 : 0;

  const HAVE_METADATA = 1;
  const MEDIA_SETTLE_MS = 100;
  const MAX_ACTIVE_PIPELINES = 32;

  let audioContext = null;
  let impulseResponse = null;
  let saturationCurve = null;
  const pipelines = new WeakMap();
  const activePipelines = new Map();
  const pendingMetadata = new WeakSet();
  let mediaProcessTimer = null;

  let currentSettings = { ...NEUTRAL_SETTINGS };
  let effectEnabled = false;
  let drmDetected = false;
  let liveStreamDetected = false;
  let processingUnavailable = false;
  let playerDetected = false;
  let processingActive = false;
  // Without the extension, captured media keeps playing through the unchanged
  // path and the page sets its own speed and pitch.
  let bridgeConnected = false;
  let bridgeCheckTimer = null;
  let started = false;
  // Which change from content.js the engine's state reflects.
  let revision = null;

  function blockReason() {
    if (drmDetected) return 'drm';
    if (processingUnavailable) return 'unsupported';
    return null;
  }

  function normalizeSettings(candidate) {
    const normalized = { ...NEUTRAL_SETTINGS };
    if (!candidate || typeof candidate !== 'object') return normalized;

    for (const [key, [minimum, maximum]] of Object.entries(SETTING_BOUNDS)) {
      const value = candidate[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        normalized[key] = Math.min(maximum, Math.max(minimum, value));
      }
    }
    normalized.keepPitch = candidate.keepPitch === true;
    return normalized;
  }

  function createImpulseResponse(context, duration, decay) {
    const length = Math.floor(context.sampleRate * duration);
    const impulse = context.createBuffer(2, length, context.sampleRate);

    for (let channel = 0; channel < impulse.numberOfChannels; channel++) {
      const samples = impulse.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        samples[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }

    return impulse;
  }

  function createSaturationCurve(drive, sampleCount = 1024) {
    const curve = new Float32Array(sampleCount);
    const normalize = Math.tanh(drive);

    for (let i = 0; i < sampleCount; i++) {
      const x = (i * 2) / (sampleCount - 1) - 1;
      curve[i] = Math.tanh(drive * x) / normalize;
    }

    return curve;
  }

  // ---- Limiter stage ----
  // The same text in extension/youtube-main.js, extension/spotify-main.js and
  // site/demo-audio.js: tests/limiter-stage.test.js keeps the copies equal,
  // and e2e/ui/limiter.spec.js renders each in Chromium and in Firefox to
  // check what it does to sound.
  //
  // The limiter is a DynamicsCompressorNode. Firefox's still has filters that
  // Chromium removed in 2014 and the Web Audio standard doesn't have: four
  // stages boost the treble before the compressor and four cut it again
  // after (setEmphasisStageParameters and process in Firefox's
  // dom/media/webaudio/blink/DynamicsCompressor.cpp). The tone of the sound
  // comes out unchanged, but the compressor reacts to treble as if it were up
  // to 14 dB louder than it is and turns the whole song down for it, so loud,
  // bright music came out quieter and less clean than in Chromium. Where the
  // compressor has those filters, the same cut goes before the node and the
  // same boost after it: each pair cancels, the compressor hears the sound as
  // it is, and the limiter does what Chromium's does.
  const LIMITER = { threshold: -3, knee: 3, ratio: 20, attack: 0.003, release: 0.25 };

  function createLimiter(context) {
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = LIMITER.threshold;
    limiter.knee.value = LIMITER.knee;
    limiter.ratio.value = LIMITER.ratio;
    limiter.attack.value = LIMITER.attack;
    limiter.release.value = LIMITER.release;
    return limiter;
  }

  // Firefox's treble boost as one filter, or the cut that undoes it, as the
  // coefficients of an IIRFilterNode. Each of its four stages has one zero
  // and one pole, worked out in single precision as Firefox works them out,
  // and leaves 0 Hz as it is.
  function limiterFilter(sampleRate, boost) {
    const single = Math.fround;
    const anchor = single(15000 / single(single(sampleRate) / 2));
    const spread = single(1 - single(single(4.4) / 20));
    // A list of coefficients times one stage's (a + b/z).
    const times = (list, a, b) => [...list, 0].map((value, index) => value * a + (list[index - 1] ?? 0) * b);
    let feedforward = [1];
    let feedback = [1];
    for (const divisor of [1, 2, 4, 8]) {
      const frequency = single(anchor / divisor);
      const low = single(Math.exp(single(-single(frequency * spread) * Math.PI)));
      const high = single(Math.exp(single(-single(frequency / spread) * Math.PI)));
      // The boost has its zero at the stage's lower frequency and its pole
      // at the upper one; the cut has them the other way round.
      const zero = boost ? low : high;
      const pole = boost ? high : low;
      const gain = (1 - pole) / (1 - zero);
      feedforward = times(feedforward, gain, -gain * zero);
      feedback = times(feedback, 1, -pole);
    }
    return { feedforward, feedback };
  }

  // Whether the compressor has those filters. Only Firefox is asked, so other
  // browsers run nothing new, and Firefox is taken to have them until it has
  // answered, a few milliseconds after this script starts, or if it can't
  // answer. `known` settles once it has (the tests wait for it). Until then
  // `undo` collects, for each limiter connected in the meantime, how to take
  // its filters out again should the answer be no.
  const LIMITER_IN_FIREFOX = window.navigator.userAgent.includes('Firefox');
  const limiterFilters = { present: LIMITER_IN_FIREFOX, known: null, undo: LIMITER_IN_FIREFOX ? [] : null };

  // Half a second of a 12 kHz tone at half scale, rendered without playing
  // it, through a compressor with the limiter's settings. The tone is under
  // the threshold, so a compressor that follows the standard leaves it alone
  // and it comes out louder than it went in, by the compressor's make-up
  // gain (+1.2 dB). Firefox's turns it down (-6.3 dB in Firefox 159). Only
  // the end counts: a compressor's gain dips for the first 0.3 s of a sound.
  async function limiterTurnsTrebleDown() {
    const sampleRate = 48000;
    const frames = sampleRate / 2;
    const context = new window.OfflineAudioContext(1, frames, sampleRate);
    const tone = context.createBuffer(1, frames, sampleRate);
    const samples = tone.getChannelData(0);
    // A quarter of the sample rate: 0, 0.5, 0, -0.5 and so on.
    for (let i = 1; i < frames; i += 2) samples[i] = i % 4 === 1 ? 0.5 : -0.5;
    const source = context.createBufferSource();
    source.buffer = tone;
    source.connect(createLimiter(context)).connect(context.destination);
    source.start();
    const rendered = (await context.startRendering()).getChannelData(0);
    let power = 0;
    for (let i = frames - 4096; i < frames; i++) power += rendered[i] * rendered[i];
    // The tone's own power is 0.125.
    return power / 4096 < 0.125;
  }

  limiterFilters.known = LIMITER_IN_FIREFOX
    ? limiterTurnsTrebleDown().then(
      (turnedDown) => {
        limiterFilters.present = turnedDown;
        if (!turnedDown) limiterFilters.undo.forEach((undo) => undo());
        limiterFilters.undo = null;
      },
      () => { limiterFilters.undo = null; }
    )
    : Promise.resolve();

  // Puts the limiter after `input` and returns the node its sound leaves by.
  function connectLimiter(context, input) {
    const limiter = createLimiter(context);
    if (!limiterFilters.present) return input.connect(limiter);
    const cut = limiterFilter(context.sampleRate, false);
    const boost = limiterFilter(context.sampleRate, true);
    const before = context.createIIRFilter(cut.feedforward, cut.feedback);
    const after = context.createIIRFilter(boost.feedforward, boost.feedback);
    input.connect(before).connect(limiter).connect(after);
    if (!limiterFilters.undo) return after;
    // The browser hasn't answered yet. Cancelling filters that aren't there
    // would let peaks past the limiter, so the sound leaves by a node that
    // stays, and the filters can be taken out from around the limiter if the
    // answer is no.
    const output = context.createGain();
    after.connect(output);
    limiterFilters.undo.push(() => {
      input.disconnect(before);
      before.disconnect();
      limiter.disconnect(after);
      after.disconnect();
      input.connect(limiter).connect(output);
    });
    return output;
  }

  // How far the sound is turned down on its way to the limiter, as a gain,
  // for the equalizer's settings. A loud song is already close to the
  // limiter's threshold, so a band turned up crosses it, and a limiter turns
  // everything down while one part is too loud: with Bass at +8 dB, each
  // kick drum took the rest of the music down by 5 to 6 dB for a moment,
  // which sounded muffled (measured in Chromium). So the sound is turned
  // down first, by three quarters of the largest of the three boosts, which
  // is about what a boost adds to a song's loudest moments.
  //
  // A song the site has already turned down has that much room under the
  // limiter, so for a Bass boost only what it needs beyond that room is
  // taken off. `siteVolume` is how far the site itself has turned the song
  // down, as a gain: YouTube turns loud songs down through the player's own
  // volume, which reaches the graph before the effect does (at half volume
  // the samples that arrive are half as large, measured in Chromium and in
  // Firefox). An engine that cannot tell leaves it out, and the listener's
  // own volume slider is never counted: taking its room off the turn-down
  // would undo what the listener just did with it. Mid and Treble get no
  // such room, because only the Bass boost eases off by itself (below), and
  // without that a boost that meets room still reaches the limiter on a
  // sound that is all in its band.
  const EQUALIZER_TURN_DOWN = 0.75;

  function limiterHeadroom({ eqLow, eqMid, eqHigh }, siteVolume) {
    const room = siteVolume > 0 && siteVolume < 1 ? -20 * Math.log10(siteVolume) : 0;
    const needed = Math.max(0, EQUALIZER_TURN_DOWN * eqLow - room, EQUALIZER_TURN_DOWN * eqMid, EQUALIZER_TURN_DOWN * eqHigh);
    return 10 ** (-needed / 20);
  }

  // The Bass boost eases off by itself when a song has no room for it. How
  // much a boost adds to a song's loudest moments depends on the song (half
  // of it to nearly all of it), so no turn-down worked out from the sliders
  // fits every song, and whatever is left over the limiter's threshold makes
  // the limiter turn everything down at each kick drum. So the bass the
  // boost adds is kept apart from the rest (the sound with the shelf, less
  // the sound without it), and only that part is turned down, by as much as
  // the whole needs to stay under the threshold. The rest of the music is
  // never touched, and a song that has the room gets the whole boost.
  //
  // Nothing in a browser turns one sound down by how loud another is, but a
  // compressor works out one gain from the louder of its two channels and
  // gives it to both. Given the level of the whole sound in one channel and
  // a small steady value in the other, it puts its gain out on the second
  // channel as a signal, and that signal sets how much of the added bass
  // passes. The gain is used twice over (squared): the compressor's gain is
  // what would bring the whole sound down to the threshold, and turning only
  // a part of it down by that much isn't enough.
  //
  // `threshold` is where the whole may reach, in dB: just inside the
  // limiter's knee, where the limiter takes off half a dB at most. The gain
  // comes down over `attack` and is let back up over `release`, slowly,
  // because a gain that moves inside a bass note's wave distorts it. The
  // sound waits `lookahead` so the gain is down before a peak arrives.
  const BASS_EASE = { threshold: -2.5, ratio: 20, attack: 0.01, release: 1, lookahead: 0.02, steady: 0.001 };
  // The level detector's curves cover sound up to this many times full scale.
  const BASS_EASE_RANGE = 8;

  // Puts the easing after the equalizer. `before` is the sound without the
  // Bass shelf and `after` the sound with it, both in stereo. Returns the
  // node the sound leaves by, and three gains for bassEaseGains' values:
  // `listen`, how loud the detector hears the sound, and `eased` and
  // `plain`, how much of what the shelf changes goes through the easing and
  // how much past it. `stop` ends the detector's steady signal, which would
  // otherwise keep these nodes alive after their player is gone, and
  // `start` gives it a new one.
  function connectBassEase(context, before, after) {
    const gain = (value) => {
      const node = context.createGain();
      node.gain.value = value;
      return node;
    };
    // |v| of what is connected to the node this returns the input of.
    const size = (scale) => {
      const input = gain(scale);
      const shaper = context.createWaveShaper();
      shaper.curve = new Float32Array([1, 0, 1]);
      return { input, output: input.connect(shaper) };
    };

    const added = gain(1);
    after.connect(added);
    before.connect(gain(-1)).connect(added);

    // The louder side of the whole sound, as a level:
    // max(a, b) = (a + b + |a - b|) / 2.
    const listen = gain(0);
    after.connect(listen);
    const sides = context.createChannelSplitter(2);
    listen.connect(sides);
    const left = size(1 / BASS_EASE_RANGE);
    const right = size(1 / BASS_EASE_RANGE);
    sides.connect(left.input, 0);
    sides.connect(right.input, 1);
    const difference = size(1);
    left.output.connect(difference.input);
    right.output.connect(gain(-1)).connect(difference.input);
    const loudest = gain(BASS_EASE_RANGE / 2);
    left.output.connect(loudest);
    right.output.connect(loudest);
    difference.output.connect(loudest);

    const pair = context.createChannelMerger(2);
    loudest.connect(pair, 0, 0);
    let steady = null;
    const start = () => {
      if (steady) return;
      steady = context.createConstantSource();
      steady.offset.value = BASS_EASE.steady;
      steady.connect(pair, 0, 1);
      steady.start();
    };
    const stop = () => {
      if (!steady) return;
      steady.stop();
      steady.disconnect();
      steady = null;
    };
    start();

    // The threshold stays at 0 dB, where a compressor's own make-up gain is
    // exactly 1; `listen` turns the sound up by the threshold wanted instead
    // (bassEaseGains).
    const detector = context.createDynamicsCompressor();
    detector.channelCount = 2;
    detector.channelCountMode = 'explicit';
    detector.threshold.value = 0;
    detector.knee.value = 0;
    detector.ratio.value = BASS_EASE.ratio;
    detector.attack.value = BASS_EASE.attack;
    detector.release.value = BASS_EASE.release;
    if (limiterFilters.present) {
      // Firefox's compressor hears treble as louder than it is: the same
      // cut the limiter gets, which leaves the steady value as it is.
      const cut = limiterFilter(context.sampleRate, false);
      const filter = context.createIIRFilter(cut.feedforward, cut.feedback);
      pair.connect(filter).connect(detector);
      limiterFilters.undo?.push(() => {
        pair.disconnect(filter);
        filter.disconnect();
        pair.connect(detector);
      });
    } else {
      pair.connect(detector);
    }
    const gains = context.createChannelSplitter(2);
    detector.connect(gains);
    // 1 while the detector has nothing to do.
    const share = gain(1 / BASS_EASE.steady);
    gains.connect(share, 1);

    const wait = () => {
      const node = context.createDelay(1);
      node.delayTime.value = BASS_EASE.lookahead;
      return node;
    };
    const once = gain(0);
    const twice = gain(0);
    share.connect(once.gain);
    share.connect(twice.gain);
    const eased = gain(0);
    const plain = gain(1);
    const output = gain(1);
    before.connect(wait()).connect(output);
    const waited = added.connect(wait());
    waited.connect(eased).connect(once).connect(twice).connect(output);
    waited.connect(plain).connect(output);
    return { output, listen, eased, plain, start, stop };
  }

  // What to set the easing's three gains to, for the Bass setting, the
  // turn-down (limiterHeadroom), the gains of the dry, echo and saturation
  // paths, and Pan from -1 to 1.
  //
  // `listen` is what the sound's peaks are multiplied by on their way to
  // the limiter, over the threshold. Half of the echo's gain, because an
  // echo's peaks seldom land on the song's. Saturation adds about its own
  // gain to every loud sample whatever its size, so it takes that much of
  // the room under the threshold away. Pan puts up to all of one side onto
  // the other, and bass is nearly always the same on both sides, so it
  // counts in full: bass on one side only, panned to that side, eases off
  // more than it has to, never less. Width and the reverb's tail are not
  // counted: bass seldom differs between the sides, and the limiter after
  // this is there for what is left.
  //
  // A cut, or no boost, goes past the easing whole. The detector's gain is
  // under 1 for its first half second and for a second after a boost has
  // eased, and that would put back part of the bass a cut takes out.
  function bassEaseGains(eqLow, headroom, dry, echo, saturation, pan) {
    if (!(eqLow > 0)) return { listen: 0, eased: 0, plain: 1 };
    const threshold = 10 ** (BASS_EASE.threshold / 20);
    const panned = headroom * (1 + Math.sin((Math.PI / 2) * Math.min(1, Math.abs(pan) || 0)));
    const reaches = (panned * (dry + echo / 2)) / Math.max(0.25, 1 - (saturation * panned) / threshold);
    return { listen: reaches / threshold, eased: 1, plain: 0 };
  }

  // Sets the turn-down on `mixed` and the easing's gains. The sound reaches
  // the mix a lookahead after it passed the equalizer, so the turn-down and
  // the easing's two paths change that much later than the equalizer does.
  // Changed together with it, a Bass boost being taken away would still be
  // on its way while the turn-down was lifting already, and the limiter
  // took the whole song down for it. What the easing listens with changes
  // with the equalizer: the detector hears the sound before the wait.
  // `set(param, value, wait)` makes one change, `wait` seconds late.
  function setBassEase(ease, mixed, headroom, gains, set) {
    set(mixed.gain, headroom, BASS_EASE.lookahead);
    set(ease.listen.gain, gains.listen, 0);
    set(ease.eased.gain, gains.eased, BASS_EASE.lookahead);
    set(ease.plain.gain, gains.plain, BASS_EASE.lookahead);
  }
  // ---- End of the limiter stage ----

  function resumeAudioContext() {
    if (audioContext?.state !== 'suspended') return;
    audioContext.resume().catch(() => {});
  }

  // The path each setting is scheduled to take, as the points it reaches:
  // in a straight line from the point before (ramp), or by jumping. Firefox
  // has no cancelAndHoldAtTime, so a new change works out from this where
  // the setting will be when it starts, and carries on from exactly there.
  const paths = new WeakMap();

  function pathValue(path, time) {
    let previous = path[0];
    for (const point of path.slice(1)) {
      if (point.time > time) {
        if (!point.ramp || point.time <= previous.time) return previous.value;
        const progress = (time - previous.time) / (point.time - previous.time);
        return previous.value + (point.value - previous.value) * progress;
      }
      previous = point;
    }
    return previous.value;
  }

  // Replaces a setting's path from `start` on with `points`, keeping the old
  // path up to `start`, so a change that overlaps an earlier one never jumps.
  function schedulePath(context, param, start, points) {
    const path = paths.get(param) ?? [{ time: 0, value: param.value, ramp: false }];
    const value = pathValue(path, start);
    param.cancelScheduledValues(start);
    param.linearRampToValueAtTime(value, start);
    for (const point of points) {
      if (point.ramp) param.linearRampToValueAtTime(point.value, point.time);
      else param.setValueAtTime(point.value, point.time);
    }
    // From before `start`, only the points from the last one already played on.
    const kept = path.filter((point) => point.time < start);
    const played = kept.findLastIndex((point) => point.time <= context.currentTime);
    paths.set(param, [...kept.slice(Math.max(played, 0)), { time: start, value, ramp: true }, ...points]);
  }

  // `wait` seconds later than other changes made now, for setBassEase.
  function smoothTo(param, value, wait = 0) {
    const start = audioContext.currentTime + SCHEDULE_AHEAD_SECONDS + wait;
    schedulePath(audioContext, param, start, [
      { time: start + SMOOTHING_SECONDS, value, ramp: true }
    ]);
  }

  function createGain(context, value = 1) {
    const node = context.createGain();
    node.gain.value = value;
    return node;
  }

  function createFilter(context, type, frequency, q) {
    const node = context.createBiquadFilter();
    node.type = type;
    node.frequency.value = frequency;
    if (q !== undefined) node.Q.value = q;
    node.gain.value = 0;
    return node;
  }

  function connectStereoWidth(context, input, widthGain) {
    const splitter = context.createChannelSplitter(2);
    const merger = context.createChannelMerger(2);
    const mid = context.createGain();
    const side = context.createGain();
    const sideInverted = createGain(context, -1);
    const left = context.createGain();
    const right = context.createGain();

    // Mid/side matrix: mid=(L+R)/2, side=(L-R)/2, then scale and recombine.
    input.connect(splitter);
    splitter.connect(createGain(context, 0.5), 0).connect(mid);
    splitter.connect(createGain(context, 0.5), 1).connect(mid);
    splitter.connect(createGain(context, 0.5), 0).connect(side);
    splitter.connect(createGain(context, -0.5), 1).connect(side);

    side.connect(widthGain);

    mid.connect(left);
    widthGain.connect(left);

    mid.connect(right);
    widthGain.connect(sideInverted).connect(right);

    left.connect(merger, 0, 0);
    right.connect(merger, 0, 1);

    return merger;
  }

  // Crossfades between the unchanged path and the effect. While the output
  // has to stay silent (a player change on its way, or a player just routed
  // in), both fade out, and the crossfade happens when the silence ends.
  function setPipelineEnabled(pipeline, enabled) {
    const now = audioContext.currentTime;
    const silentUntil = pipeline.pendingPlayback ? Infinity : pipeline.quietUntil;
    const outputs = [
      [pipeline.bypass.gain, enabled ? 0 : 1],
      [pipeline.processed.gain, enabled ? 1 : 0]
    ];

    for (const [param, value] of outputs) {
      if (silentUntil <= now) {
        smoothTo(param, value);
        continue;
      }
      const start = now + SCHEDULE_AHEAD_SECONDS;
      const silentFrom = start + DIP_FADE_SECONDS;
      const points = [{ time: silentFrom, value: 0, ramp: true }];
      if (silentUntil !== Infinity) {
        const silentTo = Math.max(silentUntil, silentFrom);
        points.push(
          { time: silentTo, value: 0, ramp: false },
          { time: silentTo + SMOOTHING_SECONDS, value, ramp: true }
        );
      }
      schedulePath(audioContext, param, start, points);
    }
  }

  // Which side of normal speed a speed is on: -1 below, 1 above, 0 at it.
  function speedSide(speed) {
    return Math.sign(speed - 1);
  }

  // The speed to give the player for the effect's speed: the speed itself,
  // or for normal speed in Firefox, a speed just beside it on the side the
  // player is on.
  function playerSpeed(media, speed) {
    if (!FIREFOX || speedSide(speed) !== 0) return speed;
    return 1 + speedSide(media.playbackRate) * BESIDE_NORMAL_SPEED;
  }

  function playbackClicks(media, speed, keepPitch) {
    if (media.preservesPitch !== keepPitch) return true;
    if (Math.abs(media.playbackRate - speed) <= SAME_SPEED) return false;
    if (!FIREFOX) return false;
    const from = speedSide(media.playbackRate);
    const to = speedSide(speed);
    if (from === to) return false;
    // To normal speed or from it always clicks. From one side of it to the
    // other clicks when the pitch follows the speed, and not when it is kept.
    return from === 0 || to === 0 || !keepPitch;
  }

  function setPitchMode(media, keepPitch) {
    media.preservesPitch = keepPitch;
    media.mozPreservesPitch = keepPitch;
    media.webkitPreservesPitch = keepPitch;
  }

  function setPlayback(media, speed, keepPitch) {
    media.playbackRate = speed;
    setPitchMode(media, keepPitch);
  }

  // Drops a player change still waiting for the output to fade out. Any
  // silence still needed for an earlier change stays.
  function cancelPendingPlayback(pipeline) {
    pipeline.pendingPlayback = null;
  }

  // Sets the crossfade and the player's speed and pitch mode. A change that
  // makes the player click waits until the output has faded out.
  function changePlayback(media, pipeline, enabled, speed, keepPitch) {
    cancelPendingPlayback(pipeline);

    if (!playbackClicks(media, speed, keepPitch)) {
      setPipelineEnabled(pipeline, enabled);
      setPlayback(media, speed, keepPitch);
      return;
    }

    const speedBefore = media.playbackRate;
    const change = () => {
      if (pipeline.pendingPlayback !== change) return;
      pipeline.pendingPlayback = null;
      // A change to the effect is made only while the effect is on and the
      // extension is there. Turning either off replaces a waiting change
      // with the one that puts the player back, except for a player it
      // can't reach just then (out of the page, or one too many), whose
      // waiting change ends here.
      if (enabled && !(bridgeConnected && effectEnabled)) {
        setPipelineEnabled(pipeline, false);
        return;
      }
      // Timed from the change itself, in case this ran late, and scheduled
      // first, since changing the player can run this file's code again.
      pipeline.quietUntil = Math.max(
        pipeline.quietUntil,
        audioContext.currentTime + PLAYER_CLICK_SECONDS
      );
      setPipelineEnabled(pipeline, enabled);
      // Without the extension the page sets its own speed. If the speed is
      // not what it was when this change was planned, the page has chosen
      // one meanwhile, and it stands: only the pitch mode, which the page
      // doesn't set, goes back. (A page that sets the speed the player
      // already had can't be told from one that set nothing.)
      if (!bridgeConnected && Math.abs(media.playbackRate - speedBefore) > SAME_SPEED) {
        setPitchMode(media, keepPitch);
        return;
      }
      setPlayback(media, speed, keepPitch);
    };
    // While a change is waiting, the output stays silent.
    pipeline.pendingPlayback = change;
    setPipelineEnabled(pipeline, enabled);
    window.setTimeout(change, PLAYER_CHANGE_DELAY_MS);
  }

  function connectPipeline(media, pipeline) {
    if (pipeline.connected) return true;
    if (activePipelines.size >= MAX_ACTIVE_PIPELINES) return false;

    pipeline.source.connect(pipeline.stereoInput);
    pipeline.source.connect(pipeline.bypass);
    pipeline.bypass.connect(audioContext.destination);
    pipeline.processed.connect(audioContext.destination);
    media.addEventListener('play', pipeline.playListener);
    media.addEventListener('volumechange', pipeline.volumeListener);
    pipeline.bassEase.start();
    pipeline.connected = true;
    activePipelines.set(media, pipeline);
    return true;
  }

  function disconnectPipeline(media, pipeline) {
    if (!pipeline.connected) return;

    pipeline.source.disconnect();
    pipeline.bypass.disconnect();
    pipeline.processed.disconnect();
    media.removeEventListener('play', pipeline.playListener);
    media.removeEventListener('volumechange', pipeline.volumeListener);
    // Its steady signal would keep the easing's nodes alive for good.
    pipeline.bassEase.stop();
    pipeline.connected = false;
    activePipelines.delete(media);
  }

  function cleanRemovedPipelines() {
    for (const [media, pipeline] of activePipelines) {
      if (!media.isConnected) disconnectPipeline(media, pipeline);
    }
  }

  // How far YouTube itself has turned the song down, as a gain. YouTube
  // turns a loud song down through the player's volume, together with the
  // listener's own slider: the player's volume is the slider's value times
  // YouTube's. The slider's value (0 to 100) comes from YouTube's player,
  // the element around the video. Where it can't be read, nothing is taken
  // to be turned down.
  function siteVolume(media) {
    try {
      const slider = media.closest('.html5-video-player')?.getVolume?.();
      if (!(slider > 0 && slider <= 100) || !(media.volume > 0)) return 1;
      return Math.min(1, media.volume / (slider / 100));
    } catch {
      return 1;
    }
  }

  // Room under the limiter for what the equalizer turns up, less the room
  // YouTube's own turn-down already leaves a Bass boost, and the gains of
  // the Bass boost's easing, which follow from it.
  function applyHeadroom(media, pipeline) {
    const settings = currentSettings;
    const headroom = limiterHeadroom(settings, siteVolume(media));
    const gains = bassEaseGains(
      settings.eqLow,
      headroom,
      1 - (settings.reverb / 100) * REVERB_DRY_DUCK,
      (settings.echo / 100) * ECHO_WET_SCALE,
      (settings.saturation / 100) * SATURATION_WET_SCALE,
      settings.pan / 100
    );
    setBassEase(pipeline.bassEase, pipeline.mixed, headroom, gains, smoothTo);
  }

  function createPipeline(media) {
    if (media.mediaKeys) {
      drmDetected = true;
      return null;
    }

    if (activePipelines.size >= MAX_ACTIVE_PIPELINES) return null;

    if (!audioContext) {
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    resumeAudioContext();

    const context = audioContext;

    try {
      const source = context.createMediaElementSource(media);
      const stereoInput = context.createGain();
      stereoInput.channelCount = 2;
      stereoInput.channelCountMode = 'explicit';
      stereoInput.channelInterpretation = 'speakers';

      const eqLow = createFilter(context, 'lowshelf', EQ_LOW_FREQUENCY);
      const eqMid = createFilter(context, 'peaking', EQ_MID_FREQUENCY, EQ_MID_Q);
      const eqHigh = createFilter(context, 'highshelf', EQ_HIGH_FREQUENCY);

      const convolver = context.createConvolver();
      impulseResponse ??= createImpulseResponse(context, REVERB_DURATION, REVERB_DECAY);
      convolver.buffer = impulseResponse;

      const delay = context.createDelay(1.0);
      delay.delayTime.value = ECHO_DELAY_SECONDS;

      const saturator = context.createWaveShaper();
      saturationCurve ??= createSaturationCurve(SATURATION_DRIVE);
      saturator.curve = saturationCurve;
      saturator.oversample = '4x';

      const pan = context.createStereoPanner();
      pan.pan.value = 0;

      const dry = createGain(context, 1);
      const wet = createGain(context, 0);
      const echo = createGain(context, 0);
      const saturation = createGain(context, 0);
      const width = createGain(context, 1);
      const mixed = createGain(context, 1);
      // Both start silent; the first crossfade brings in the effect.
      const bypass = createGain(context, 0);
      const processed = createGain(context, 0);

      source.connect(stereoInput);
      source.connect(bypass).connect(context.destination);
      // The Bass shelf comes last, so that what it adds can be told apart
      // (the order of the three doesn't change the sound).
      stereoInput.connect(eqMid);
      eqMid.connect(eqHigh);
      eqHigh.connect(eqLow);
      const ease = connectBassEase(context, eqHigh, eqLow);
      const equalized = ease.output;

      equalized.connect(dry).connect(mixed);
      equalized.connect(convolver).connect(wet).connect(mixed);

      equalized.connect(delay);
      delay.connect(createGain(context, ECHO_FEEDBACK)).connect(delay);
      delay.connect(echo).connect(mixed);

      equalized.connect(saturator).connect(saturation).connect(mixed);

      connectLimiter(context, connectStereoWidth(context, mixed, width).connect(pan))
        .connect(processed)
        .connect(context.destination);

      const pipeline = {
        source,
        stereoInput,
        eqLow,
        eqMid,
        eqHigh,
        bassEase: ease,
        dry,
        wet,
        echo,
        saturation,
        width,
        mixed,
        pan,
        bypass,
        processed,
        // Silent until then: the player's click from a change, or Firefox's
        // gap when a player is first routed in, has passed by this time.
        quietUntil: context.currentTime + CAPTURE_SILENCE_SECONDS,
        pendingPlayback: null,
        connected: true,
        playListener: null,
        volumeListener: null
      };
      pipeline.playListener = () => {
        resumeAudioContext();
        applySettings(media);
      };
      // How far YouTube has turned the song down changes from song to song,
      // and reaches the page as a change of the player's volume.
      pipeline.volumeListener = () => {
        if (bridgeConnected && effectEnabled) applyHeadroom(media, pipeline);
      };
      pipelines.set(media, pipeline);
      activePipelines.set(media, pipeline);

      // Reused media elements often reset playbackRate when a new track starts.
      media.addEventListener('play', pipeline.playListener);
      media.addEventListener('volumechange', pipeline.volumeListener);

      return pipeline;
    } catch (error) {
      processingUnavailable = true;
      console.warn('Slowed & Reverb: failed to create audio pipeline', error);
      return null;
    }
  }

  function isLiveMedia(media) {
    if (media.readyState >= HAVE_METADATA && !Number.isFinite(media.duration)) return true;
    // YouTube DVR streams report a finite duration; this class marks the live head.
    return (
      (location.hostname === 'www.youtube.com' || location.hostname === 'music.youtube.com') &&
      document.querySelector('.ytp-live-badge-is-livehead') !== null
    );
  }

  function applySettings(media) {
    if (!media) return;

    let pipeline = pipelines.get(media);

    if (!bridgeConnected) {
      if (pipeline && connectPipeline(media, pipeline)) {
        // A change still waiting here is kept. Dropping it, as this once
        // did, lost the change that puts the player back when a player
        // started in its wait, and the page was left with the effect's
        // speed. A waiting change to the effect ends by itself
        // (changePlayback).
        setPipelineEnabled(pipeline, false);
      }
      return;
    }

    if (!effectEnabled) {
      const { speed, keepPitch } = NEUTRAL_SETTINGS;
      if (pipeline && connectPipeline(media, pipeline)) {
        changePlayback(media, pipeline, false, speed, keepPitch);
      } else {
        if (pipeline) cancelPendingPlayback(pipeline);
        setPlayback(media, speed, keepPitch);
      }
      return;
    }

    pipeline ??= createPipeline(media);
    if (!pipeline) return;
    if (!connectPipeline(media, pipeline)) return;

    const settings = currentSettings;
    const live = isLiveMedia(media);
    liveStreamDetected = liveStreamDetected || live;

    // A live stream plays at normal speed itself.
    const playback = live ? NEUTRAL_SETTINGS : settings;
    const speed = live ? playback.speed : playerSpeed(media, playback.speed);
    changePlayback(media, pipeline, true, speed, playback.keepPitch);

    smoothTo(pipeline.eqLow.gain, settings.eqLow);
    smoothTo(pipeline.eqMid.gain, settings.eqMid);
    smoothTo(pipeline.eqHigh.gain, settings.eqHigh);
    applyHeadroom(media, pipeline);

    const reverbMix = settings.reverb / 100;
    smoothTo(pipeline.wet.gain, reverbMix * REVERB_WET_SCALE);
    smoothTo(pipeline.dry.gain, 1 - reverbMix * REVERB_DRY_DUCK);

    smoothTo(pipeline.echo.gain, (settings.echo / 100) * ECHO_WET_SCALE);
    smoothTo(pipeline.saturation.gain, (settings.saturation / 100) * SATURATION_WET_SCALE);
    smoothTo(pipeline.width.gain, settings.width / 100);
    smoothTo(pipeline.pan.pan, settings.pan / 100);
  }

  function processMediaElements() {
    cleanRemovedPipelines();
    drmDetected = false;
    liveStreamDetected = false;
    processingUnavailable = false;
    const mediaElements = [...document.querySelectorAll('video, audio')];
    playerDetected = mediaElements.length > 0;

    for (const media of mediaElements) {
      // A replacement player may already have fired loadedmetadata by the time
      // YouTube attaches it to the document. Attach as soon as metadata exists
      // so we do not wait forever for an event that has already happened.
      if (!effectEnabled || pipelines.has(media) || media.readyState >= HAVE_METADATA) {
        applySettings(media);
      } else if (!pendingMetadata.has(media)) {
        pendingMetadata.add(media);
        media.addEventListener(
          'loadedmetadata',
          () => {
            pendingMetadata.delete(media);
            if (media.isConnected) {
              applySettings(media);
              if (blockReason()) effectEnabled = false;
              processingActive = effectEnabled && activePipelines.size > 0;
              postState(null, true);
            }
          },
          { once: true }
        );
      }
    }

    if (activePipelines.size > 0) {
      drmDetected = false;
      processingUnavailable = false;
    }
    if (blockReason()) effectEnabled = false;
    processingActive = effectEnabled && activePipelines.size > 0;
  }

  function containsMedia(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    if (node.tagName === 'VIDEO' || node.tagName === 'AUDIO') return true;
    return node.querySelector?.('video, audio') !== null;
  }

  const observer = new MutationObserver((mutations) => {
    const mediaChanged = mutations.some(
      (mutation) =>
        Array.prototype.some.call(mutation.addedNodes, containsMedia) ||
        Array.prototype.some.call(mutation.removedNodes, containsMedia)
    );
    if (!mediaChanged) return;

    window.clearTimeout(mediaProcessTimer);
    mediaProcessTimer = window.setTimeout(() => {
      processMediaElements();
      if (effectEnabled) postState(null, true);
    }, MEDIA_SETTLE_MS);
  });

  // Sends the engine's state to content.js: as the answer to a request, or,
  // with notify set, for content.js to pass on to the extension.
  function postState(requestId, notify = false) {
    window.postMessage(
      {
        channel: CHANNEL,
        type: 'STATE',
        version: VERSION,
        requestId,
        notify,
        revision,
        enabled: effectEnabled,
        blockReason: blockReason(),
        live: liveStreamDetected,
        playerDetected,
        processingActive
      },
      '*'
    );
  }

  // Starts watching the page once the extension first talks to the engine.
  function start() {
    if (started) return;
    started = true;

    observer.observe(document.documentElement, { childList: true, subtree: true });

    // YouTube changes routes without replacing the document.
    document.addEventListener('yt-navigate-finish', () => {
      processMediaElements();
      postState(null, true);
    });

    // Browsers may require a later page gesture before a suspended AudioContext can resume.
    document.addEventListener('click', resumeAudioContext);
  }

  // content.js cancels this event while the extension is running. When the
  // extension is turned off, removed or updated, Firefox removes content.js
  // and Chromium leaves it running without access to the extension, so
  // nothing cancels it. Dispatching an event is synchronous, so a slow or
  // throttled tab cannot miss an answer.
  function bridgeAnswers() {
    return !document.dispatchEvent(new Event(BRIDGE_CHECK_EVENT, { cancelable: true }));
  }

  function connectBridge() {
    bridgeConnected = true;
    start();
    if (bridgeCheckTimer !== null) return;

    bridgeCheckTimer = window.setInterval(() => {
      if (bridgeAnswers()) return;

      window.clearInterval(bridgeCheckTimer);
      bridgeCheckTimer = null;
      if (effectEnabled) {
        effectEnabled = false;
        processMediaElements();
      }
      bridgeConnected = false;
    }, BRIDGE_CHECK_MS);
  }

  function process(requestId, waitForPage) {
    const run = () => {
      processMediaElements();
      postState(requestId);
    };
    if (waitForPage && document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', run, { once: true });
    } else {
      run();
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.channel !== CHANNEL) return;
    const { type, requestId = null } = event.data;

    if (type === 'BRIDGE_READY') {
      // Also a new content.js when the extension comes back on in Firefox.
      connectBridge();
    } else if (type === 'APPLY') {
      connectBridge();
      revision = event.data.revision ?? null;
      currentSettings = normalizeSettings(event.data.settings);
      effectEnabled = event.data.enabled === true;
      // State restored after a reload waits for the page's players.
      process(requestId, event.data.restoring === true);
    } else if (type === 'GET_STATE') {
      postState(requestId);
    }
  });
})();
