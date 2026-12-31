(() => {
  if (window.__slowedReverbSpotifyMain) return;
  window.__slowedReverbSpotifyMain = true;

  const CHANNEL = 'SLOWED_REVERB_SPOTIFY';
  const BRIDGE_CHECK_EVENT = `${CHANNEL}_CHECK`;
  const BRIDGE_CHECK_MS = 250;
  // The version this code was released as, which the bridge compares with
  // its own. This engine stays in an open tab when the extension is updated,
  // and Firefox can later put the new bridge next to it (when the extension
  // is turned off and on again). tests/settings.test.js keeps this equal to
  // the bridge's and the manifest's version.
  const VERSION = '1.2.1';
  // Copies of SlowedReverbSettings.DEFAULTS and BOUNDS (settings.js). This script
  // stays self-contained because its registration outlives extension updates;
  // tests/settings.test.js keeps the copies equal.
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

  const mediaElements = new Set();
  const startedMedia = new WeakSet();
  const pipelines = new WeakMap();
  // The pipeline of each audio context, one to a player.
  const contextPipelines = new WeakMap();
  let settings = { ...NEUTRAL_SETTINGS };
  let enabled = false;
  let processingUnavailable = false;
  let impulseResponse = null;
  let saturationCurve = null;
  let bridgeCheckTimer = null;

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
  // How long nothing may have played before the engine lets the context sleep
  // (tendPipeline). A paused song costs as much as one that plays. The
  // longest echo takes about 30 seconds to die away, and after 30 seconds of
  // silence Chromium closes the sound device by itself. So by a minute
  // nothing is cut off, and waking opens the device no more often than before.
  // Firefox keeps the device open for as long as the context runs, which also
  // keeps the computer awake, and there a song that wakes it has to wait
  // (hold), so shorter pauses are left alone.
  const IDLE_MS = FIREFOX ? 300000 : 60000;
  // How long the engine rests before it tries a sound output that failed
  // again, and how long it gives one that hasn't answered. Headphones can
  // take two seconds, and Chromium waits five after the Mac has slept.
  const RETRY_MS = 1000;
  const START_MS = 10000;
  // How long a song waits for the context in Firefox. The Mac's speakers take
  // about 50 ms to open, and headphones up to two seconds.
  const HOLD_MS = 3000;
  const nativePlaybackRate = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
  // Not in an old Chromium, which doesn't say when the sound output has failed.
  const SLEEPS = FIREFOX
    ? Boolean(nativePlaybackRate?.get && nativePlaybackRate.set)
    : 'onerror' in (window.AudioContext?.prototype ?? {});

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
    const pipeline = contextPipelines.get(context);
    // A sleeping context's clock stands still: a fade or a silent gap would
    // wait there and be heard in the next song. Nothing can be heard now, so
    // the setting goes straight to where it would end.
    if (pipeline.asleep) {
      const { value } = points.at(-1);
      param.cancelScheduledValues(0);
      param.value = value;
      paths.set(param, [{ time: 0, value, ramp: false }]);
      return;
    }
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
    // Nor may it go to sleep partway through.
    pipeline.fineAt = window.performance.now();
  }

  function smoothTo(context, param, value) {
    const start = context.currentTime + SCHEDULE_AHEAD_SECONDS;
    schedulePath(context, param, start, [{ time: start + SMOOTHING_SECONDS, value, ramp: true }]);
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

  function createImpulseResponse(context) {
    const length = Math.floor(context.sampleRate * 2);
    const buffer = context.createBuffer(2, length, context.sampleRate);

    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let index = 0; index < length; index++) {
        samples[index] =
          (Math.random() * 2 - 1) * Math.pow(1 - index / length, 2.5);
      }
    }

    return buffer;
  }

  function createSaturationCurve(drive = 4, sampleCount = 1024) {
    const curve = new Float32Array(sampleCount);
    const normalize = Math.tanh(drive);

    for (let index = 0; index < sampleCount; index++) {
      const sample = (index * 2) / (sampleCount - 1) - 1;
      curve[index] = Math.tanh(drive * sample) / normalize;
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
  // down first, by three quarters of the largest of the three boosts.
  //
  // Three quarters is about what a boost adds to a song's loudest moments:
  // Bass at +8 dB raised the peaks of the two songs measured by 6.3 and
  // 6.6 dB, because a band's boost is only whole away from its edge. The
  // whole boost would keep every pitch from reaching the limiter louder
  // than it came, but made a song with Bass up 2 to 3 dB quieter than this
  // for no gain: with three quarters, the hardest kicks take the music down
  // by 1 dB at Bass +12 dB, and by 0.5 dB with the equalizer flat. With
  // half, they took it down by 2 to 4 dB again at Bass +8 dB and over, and
  // a little of the muffling could be heard again; with three quarters it
  // couldn't (the owner's listening, in Chromium).
  const EQUALIZER_TURN_DOWN = 0.75;

  function limiterHeadroom({ eqLow, eqMid, eqHigh }) {
    return 10 ** ((-EQUALIZER_TURN_DOWN * Math.max(0, eqLow, eqMid, eqHigh)) / 20);
  }
  // ---- End of the limiter stage ----

  function connectStereoWidth(context, input, widthGain) {
    const splitter = context.createChannelSplitter(2);
    const merger = context.createChannelMerger(2);
    const mid = context.createGain();
    const side = context.createGain();
    const sideInverted = createGain(context, -1);
    const left = context.createGain();
    const right = context.createGain();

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

  // Reverb and saturation are most of the work of the whole graph, and a
  // browser does it also while the gain after them is 0. So the equalizer
  // leads to each only from the moment a setting uses it. For the rest of the
  // song it stays, so a slider moved to 0 and back, or the effect turned off
  // and on, sounds as if both were always there. (The echo costs next to
  // nothing and always is.)
  function feedUsedEffects(pipeline, used) {
    if (used.saturation > 0) feed(pipeline, pipeline.saturator);
    if (used.reverb > 0) {
      if (pipeline.convolver.buffer) feed(pipeline, pipeline.convolver);
      else buildReverb(pipeline);
    }
  }

  // As a song starts, silence is all that goes into the graph, so whatever
  // the settings don't use can leave it without being cut off.
  function restUnusedEffects(pipeline, used) {
    if (!(used.saturation > 0)) rest(pipeline, pipeline.saturator);
    if (!(used.reverb > 0)) rest(pipeline, pipeline.convolver);
  }

  function feed(pipeline, node) {
    if (pipeline.fed.has(node)) return;
    pipeline.equalized.connect(node);
    pipeline.fed.add(node);
  }

  function rest(pipeline, node) {
    if (pipeline.fed.delete(node)) pipeline.equalized.disconnect(node);
  }

  // Each player has a context of its own. One made after the sound output
  // changed can run at another sample rate, and a convolver refuses an
  // impulse response made for a different one.
  function impulseFor(context) {
    if (impulseResponse?.sampleRate !== context.sampleRate) impulseResponse = createImpulseResponse(context);
    return impulseResponse;
  }

  // In a task of its own, after the one that schedules the change it is for.
  // This can hold up the page for longer than changes are scheduled ahead, and
  // in Firefox the page's audio clock stands still until the task is over, so
  // in the same task they would come too late, and jump. Should it fail, the
  // song plays on without reverb, and the next change tries again.
  function buildReverb(pipeline) {
    pipeline.reverbTimer ??= window.setTimeout(() => {
      pipeline.reverbTimer = null;
      pipeline.convolver.buffer = impulseFor(pipeline.context);
      feed(pipeline, pipeline.convolver);
    }, 0);
  }

  // Crossfades between the unchanged path and the effect. While the output
  // has to stay silent (a player change on its way, or a player just routed
  // in), both fade out, and the crossfade happens when the silence ends.
  function setPipelineEnabled(pipeline, active) {
    const { context } = pipeline;
    const now = context.currentTime;
    const silentUntil = pipeline.pendingPlayback ? Infinity : pipeline.quietUntil;
    const outputs = [
      [pipeline.bypass.gain, active ? 0 : 1],
      [pipeline.processed.gain, active ? 1 : 0]
    ];

    for (const [param, value] of outputs) {
      if (silentUntil <= now) {
        smoothTo(context, param, value);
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
      schedulePath(context, param, start, points);
    }
  }

  // Spotify sets its player back to normal speed every few seconds, and to 0
  // while it seeks. Putting the effect's speed back after each of those is a
  // change away from normal speed, which Firefox hides only with a silent
  // gap, heard as a skip. So the speed Spotify sets on a player this engine knows is kept as a
  // request: while the effect is on, 0 goes through and any other speed keeps
  // the effect's, so the player never changes; while it is off, the request
  // is the speed. The engine sets the player itself through the original
  // setter, which Spotify's requests don't reach.
  const pageRates = new WeakMap();
  // The pitch correction Spotify's player had before the effect changed it,
  // for each player the effect has changed and not given back yet. Any other
  // player is left alone: a podcast at 1.5x needs its own pitch correction,
  // or its voices are raised.
  const ownPitchModes = new WeakMap();

  // The player's own speed, past Spotify's requests: for one that is held
  // (hold), the speed it is given back.
  function getNativeRate(media) {
    return nativePlaybackRate.get.call(media) || (pipelines.get(media)?.heldRate ?? 0);
  }

  function setNativeRate(media, rate) {
    if (nativePlaybackRate?.set) nativePlaybackRate.set.call(media, rate);
    else media.playbackRate = rate;
    const pipeline = pipelines.get(media);
    if (!pipeline || pipeline.heldRate === null) return;
    pipeline.heldRate = rate;
    hold(pipeline);
  }

  // The speed the player should run at: the effect's, or Spotify's own when
  // the effect is off or Spotify is holding the player still.
  function playbackRateFor(media, effectSpeed) {
    const pageRate = pageRates.get(media) ?? 1;
    if (effectSpeed === null || pageRate === 0) return pageRate;
    return playerSpeed(media, effectSpeed);
  }

  function effectSpeedFor(media) {
    return enabled && startedMedia.has(media) ? settings.speed : null;
  }

  // The pitch correction for a player the effect no longer changes: its own,
  // or none while it can't be heard, at normal speed or held still. Chromium
  // clicks at a change of it even there, so putting it back would take a
  // silent gap each time the effect is turned off, and another when it is
  // turned on again. It is put back once Spotify asks for another speed.
  function pitchModeWithoutEffect(media, speed) {
    return speed === 0 || speed === 1 ? NEUTRAL_SETTINGS.keepPitch : ownPitchModes.get(media);
  }

  function keepSpotifyRates(media) {
    if (!nativePlaybackRate?.get || !nativePlaybackRate.set) return;
    Object.defineProperty(media, 'playbackRate', {
      configurable: true,
      enumerable: true,
      get() {
        return getNativeRate(this);
      },
      set(value) {
        const rate = Number(value);
        // Anything the player wouldn't take goes to it as is, to fail as usual.
        if (!Number.isFinite(rate) || rate < 0) {
          nativePlaybackRate.set.call(this, value);
          return;
        }
        pageRates.set(this, rate);
        // A change of the effect waiting for the output to fade out already
        // holds the speed it will set, so it is planned again with this one.
        if (pipelines.get(this)?.pendingPlayback) {
          applySettings(this);
          return;
        }
        const target = playbackRateFor(this, effectSpeedFor(this));
        if (Math.abs(getNativeRate(this) - target) > SAME_SPEED) setNativeRate(this, target);
      }
    });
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

  function setPlayback(media, speed, keepPitch) {
    try {
      if (Math.abs(media.playbackRate - speed) > SAME_SPEED) setNativeRate(media, speed);
      media.preservesPitch = keepPitch;
      media.mozPreservesPitch = keepPitch;
      media.webkitPreservesPitch = keepPitch;
    } catch {}
    // With its own speed and pitch correction back, it is Spotify's alone.
    if (effectSpeedFor(media) === null && keepPitch === ownPitchModes.get(media)) ownPitchModes.delete(media);
  }

  // Drops a player change still waiting for the output to fade out. Any
  // silence still needed for an earlier change stays.
  function cancelPendingPlayback(pipeline) {
    pipeline.pendingPlayback = null;
  }

  // Sets the crossfade and the player's speed and pitch mode. A change that
  // makes the player click waits until the output has faded out. While the
  // context sleeps there is nothing to fade out.
  function changePlayback(media, pipeline, active, speed, keepPitch) {
    const waiting = pipeline.pendingPlayback;
    cancelPendingPlayback(pipeline);

    if (pipeline.asleep || !playbackClicks(media, speed, keepPitch)) {
      setPipelineEnabled(pipeline, active);
      setPlayback(media, speed, keepPitch);
      return;
    }

    const change = () => {
      // Timed from the change itself, in case this ran late, and scheduled
      // first, since changing the player can run this file's code again.
      pipeline.quietUntil = Math.max(
        pipeline.quietUntil,
        pipeline.context.currentTime + PLAYER_CLICK_SECONDS
      );
      setPipelineEnabled(pipeline, active);
      setPlayback(media, speed, keepPitch);
    };
    // While a change is waiting, the output stays silent. One that takes the
    // place of another keeps its fade and its time.
    if (waiting) {
      waiting.change = change;
      pipeline.pendingPlayback = waiting;
      return;
    }
    const next = { change };
    pipeline.pendingPlayback = next;
    setPipelineEnabled(pipeline, active);
    window.setTimeout(() => {
      if (pipeline.pendingPlayback !== next) return;
      pipeline.pendingPlayback = null;
      next.change();
    }, PLAYER_CHANGE_DELAY_MS);
  }

  function createPipeline(media) {
    if (processingUnavailable) return null;

    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      const context = new AudioContext();
      const source = context.createMediaElementSource(media);
      const stereoInput = context.createGain();
      stereoInput.channelCount = 2;
      stereoInput.channelCountMode = 'explicit';
      stereoInput.channelInterpretation = 'speakers';

      const eqLow = createFilter(context, 'lowshelf', 200);
      const eqMid = createFilter(context, 'peaking', 1000, 1);
      const eqHigh = createFilter(context, 'highshelf', 4000);
      const convolver = context.createConvolver();
      // Firefox can leave the first second of a song silent as its player is
      // routed in. After a reload it did in 20 of 40 starts with the reverb
      // built a moment later, and in 1 of 40 with it built here (Firefox 162,
      // an uncompressed song; a compressed one never lost anything). So in
      // Firefox it is built now, also when no setting uses it yet.
      if (FIREFOX) convolver.buffer = impulseFor(context);

      const delay = context.createDelay(1);
      delay.delayTime.value = 0.35;
      const saturator = context.createWaveShaper();
      saturationCurve ??= createSaturationCurve();
      saturator.curve = saturationCurve;
      saturator.oversample = '4x';

      const pan = context.createStereoPanner();
      const dry = createGain(context, 1);
      const wet = createGain(context, 0);
      const echo = createGain(context, 0);
      const saturation = createGain(context, 0);
      const width = createGain(context, 1);
      const mixed = createGain(context, 1);
      // Both start silent; the first crossfade brings in the sound.
      const bypass = createGain(context, 0);
      const processed = createGain(context, 0);

      source.connect(stereoInput);
      source.connect(bypass).connect(context.destination);
      stereoInput.connect(eqLow);
      eqLow.connect(eqMid);
      eqMid.connect(eqHigh);

      // What the song itself and every effect are made from. It leads to the
      // reverb and the saturation once they are used (feedUsedEffects).
      const equalized = eqHigh;

      equalized.connect(dry).connect(mixed);
      convolver.connect(wet).connect(mixed);
      equalized.connect(delay);
      delay.connect(createGain(context, 0.35)).connect(delay);
      delay.connect(echo).connect(mixed);
      saturator.connect(saturation).connect(mixed);
      connectLimiter(context, connectStereoWidth(context, mixed, width).connect(pan))
        .connect(processed)
        .connect(context.destination);

      const pipeline = {
        media,
        context,
        eqLow,
        eqMid,
        eqHigh,
        dry,
        wet,
        echo,
        saturation,
        width,
        mixed,
        pan,
        bypass,
        processed,
        equalized,
        convolver,
        saturator,
        // Which of the two the equalizer leads to.
        fed: new Set(),
        reverbTimer: null,
        // Silent until then: the player's click from a change, or Firefox's
        // gap when a player is first routed in, has passed by this time.
        quietUntil: context.currentTime + CAPTURE_SILENCE_SECONDS,
        pendingPlayback: null,
        // Whether this engine, and not the browser, has suspended the context.
        // In Firefox until it runs again, in Chromium until it is asked to.
        asleep: false,
        // When it was last all right: running for a song, just woken or changed.
        fineAt: window.performance.now(),
        // Only in Firefox: the speed to give a held player back, the limit on
        // its wait, and whether it was ever held.
        heldRate: null,
        waitTimer: null,
        wasHeld: false
      };
      pipelines.set(media, pipeline);
      contextPipelines.set(context, pipeline);
      if (SLEEPS && !FIREFOX) context.addEventListener('error', () => handleOutputError(pipeline));
      return pipeline;
    } catch (error) {
      processingUnavailable = true;
      console.warn('Slowed & Reverb: Spotify audio effects are unavailable', error);
      notifyStatus();
      return null;
    }
  }

  // Whether the player is playing, by its own account. One that is buffering,
  // seeking or cut off from the network counts: it goes on by itself, and in
  // Chromium only while the context runs.
  function plays({ media }) {
    return !media.paused && !media.ended;
  }

  // For whatever may mean that a song starts. The engine's own sleep ends
  // only if one does; a context the browser holds back is always asked for.
  function resumePipeline(pipeline) {
    if (!pipeline || (pipeline.asleep && !plays(pipeline))) return;
    const { asleep, context } = pipeline;
    if (FIREFOX && asleep) {
      wake(pipeline);
      return;
    }
    if (asleep || context.state === 'suspended') context.resume().catch(() => {});
    pipeline.asleep = false;
    pipeline.fineAt = window.performance.now();
  }

  function sleep(pipeline) {
    pipeline.asleep = true;
    pipeline.context.suspend().catch(() => {});
  }

  // Firefox's players don't wait for the context as Chromium's do. A song that
  // woke it would run on unheard until the sound device is open, and lose its
  // beginning. So while the context sleeps, the engine holds its player at
  // speed 0. There it can be played, paused, moved and given another song as
  // ever, but stays where it is. What Spotify and the rest of this engine set
  // and read meanwhile is the speed it is given back (setNativeRate) once the
  // context runs, or after HOLD_MS if it doesn't by then: a song without
  // sound is what Firefox plays when there is no output, and one that stands
  // still is worse.
  function hold(pipeline) {
    const { media } = pipeline;
    const rate = nativePlaybackRate.get.call(media);
    if (rate === 0 && pipeline.heldRate !== null) return true;
    pipeline.heldRate = rate;
    pipeline.wasHeld = true;
    nativePlaybackRate.set.call(media, 0);
    if (nativePlaybackRate.get.call(media) === 0) return true;
    // Another extension can stand in the way, and settle for a slow speed.
    pipeline.heldRate = null;
    setNativeRate(media, rate);
    return false;
  }

  // Another extension can set a speed of its own on a held player, or read the
  // 0 and put it back long after, and a podcast with the effect off would stand
  // still for good. Undone with every check on the bridge and not at once, so
  // that two scripts that disagree don't go around in circles.
  function undoOutsideSpeed(pipeline) {
    const { media, heldRate, wasHeld } = pipeline;
    if (heldRate !== null) hold(pipeline);
    else if (wasHeld && nativePlaybackRate.get.call(media) === 0) {
      setNativeRate(media, playbackRateFor(media, effectSpeedFor(media)));
    }
  }

  // Ends the wait, and doesn't hold the player again until the context has
  // run: with no output at all, not every song should wait.
  function letGo(pipeline) {
    const { media, heldRate } = pipeline;
    window.clearTimeout(pipeline.waitTimer);
    pipeline.waitTimer = null;
    pipeline.heldRate = null;
    // It isn't 0 when another song has just been loaded, at normal speed.
    if (heldRate !== null && nativePlaybackRate.get.call(media) === 0) setNativeRate(media, heldRate);
  }

  // Firefox answers resume() once the context runs, and not before, so with no
  // output it never does. Asked again after each wait for as long as the song
  // plays.
  function wake(pipeline) {
    if (pipeline.heldRate !== null) hold(pipeline);
    if (pipeline.waitTimer !== null) return;
    pipeline.waitTimer = window.setTimeout(() => letGo(pipeline), HOLD_MS);
    pipeline.context.resume().then(() => {
      pipeline.asleep = false;
      pipeline.fineAt = window.performance.now();
      letGo(pipeline);
    }, () => letGo(pipeline));
  }

  // The one rule: while a player plays, its context runs, and once it hasn't
  // for a minute, the context sleeps. Asked with every check on the bridge,
  // it goes by what the player and the context say of themselves then, and
  // not by which events came or what was asked for before. So whatever went
  // wrong, a song that plays gets its sound back by itself.
  function tendPipeline(pipeline) {
    if (FIREFOX) {
      tendInFirefox(pipeline);
      return;
    }
    const { asleep, context, fineAt } = pipeline;
    const running = context.state === 'running';
    const sinceFine = window.performance.now() - fineAt;
    if (!plays(pipeline)) {
      if (running && sinceFine >= IDLE_MS) sleep(pipeline);
    } else if (running) {
      pipeline.fineAt = window.performance.now();
    } else if (sinceFine >= (asleep ? RETRY_MS : START_MS)) {
      // From the start: see handleOutputError.
      if (!asleep) sleep(pipeline);
      resumePipeline(pipeline);
    }
  }

  // The same rule for Firefox, where the engine only ever wakes its own sleep:
  // whatever else stops the context there, a song plays on without it.
  function tendInFirefox(pipeline) {
    const now = window.performance.now();
    undoOutsideSpeed(pipeline);
    if (pipeline.asleep) {
      if (plays(pipeline)) wake(pipeline);
    } else if (plays(pipeline)) {
      pipeline.fineAt = now;
    } else if (pipeline.context.state === 'running' && now - pipeline.fineAt >= IDLE_MS) {
      if (hold(pipeline)) sleep(pipeline);
      else pipeline.fineAt = now;
    }
  }

  // When the sound output fails just as the context starts, Chromium doesn't
  // try it again, whatever resume() asks, until the context is suspended.
  // The rule does, after a rest, because the output may stay broken. It is
  // asked here too, for a tab hidden so long that the check on the bridge runs
  // once a minute, and a little late, so that the rest is over.
  function handleOutputError(pipeline) {
    sleep(pipeline);
    window.setTimeout(() => tendPipeline(pipeline), RETRY_MS + 100);
  }

  function applySettings(media) {
    const existingPipeline = pipelines.get(media);
    // Restored state arrives during page startup. Firefox must finish Spotify's
    // encrypted-media initialization before this extension touches the element.
    const active = enabled && startedMedia.has(media);
    if (!ownPitchModes.has(media)) {
      if (!active) return;
      // What the player gets back when the effect is turned off.
      ownPitchModes.set(media, media.preservesPitch);
      pageRates.set(media, media.playbackRate);
    }

    const speed = playbackRateFor(media, active ? settings.speed : null);
    const keepPitch = active ? settings.keepPitch : pitchModeWithoutEffect(media, speed);

    // The graph comes first, so a change of speed can wait for its output to
    // fade out. Without a graph only the speed can change.
    const activePipeline = active ? (existingPipeline ?? createPipeline(media)) : existingPipeline;
    if (!activePipeline) {
      setPlayback(media, speed, keepPitch);
      return;
    }

    changePlayback(media, activePipeline, active, speed, keepPitch);
    if (!active) return;
    resumePipeline(activePipeline);

    const { context } = activePipeline;
    smoothTo(context, activePipeline.eqLow.gain, settings.eqLow);
    smoothTo(context, activePipeline.eqMid.gain, settings.eqMid);
    smoothTo(context, activePipeline.eqHigh.gain, settings.eqHigh);
    // Room under the limiter for what the equalizer turns up.
    smoothTo(context, activePipeline.mixed.gain, limiterHeadroom(settings));
    feedUsedEffects(activePipeline, settings);
    const reverbMix = settings.reverb / 100;
    smoothTo(context, activePipeline.wet.gain, reverbMix * 0.7);
    smoothTo(context, activePipeline.dry.gain, 1 - reverbMix * 0.3);
    smoothTo(context, activePipeline.echo.gain, (settings.echo / 100) * 0.5);
    smoothTo(context, activePipeline.saturation.gain, (settings.saturation / 100) * 0.6);
    smoothTo(context, activePipeline.width.gain, settings.width / 100);
    smoothTo(context, activePipeline.pan.pan, settings.pan / 100);
  }

  function notifyStatus() {
    const processingActive =
      enabled &&
      [...mediaElements].some((media) => startedMedia.has(media) && pipelines.has(media));
    window.postMessage(
      {
        channel: CHANNEL,
        type: 'STATUS',
        version: VERSION,
        playerDetected: mediaElements.size > 0,
        effectsUnavailable: processingUnavailable,
        processingActive
      },
      '*'
    );
  }

  function registerMedia(media) {
    if (!(media instanceof HTMLMediaElement) || mediaElements.has(media)) return;
    mediaElements.add(media);
    keepSpotifyRates(media);
    media.addEventListener('play', () => {
      const pipeline = pipelines.get(media);
      if (pipeline) restUnusedEffects(pipeline, enabled ? settings : NEUTRAL_SETTINGS);
      applySettings(media);
      resumePipeline(pipelines.get(media));
    });
    media.addEventListener('playing', () => {
      startedMedia.add(media);
      applySettings(media);
      resumePipeline(pipelines.get(media));
      notifyStatus();
    });
    // A held player that gets another song is back at normal speed, and another
    // extension can set a speed of its own (undoOutsideSpeed), which only
    // matters at once if the song plays.
    for (const type of ['loadstart', 'ratechange']) {
      media.addEventListener(type, () => {
        const pipeline = pipelines.get(media);
        if (!pipeline || pipeline.heldRate === null) return;
        if (type === 'loadstart' || !media.paused) hold(pipeline);
      });
    }
    media.addEventListener('ratechange', () => applySettings(media));
    media.addEventListener('loadedmetadata', () => applySettings(media));
    notifyStatus();
  }

  const originalPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    registerMedia(this);
    return originalPlay.apply(this, args);
  };

  const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  if (srcDescriptor?.get && srcDescriptor.set) {
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: srcDescriptor.configurable,
      enumerable: srcDescriptor.enumerable,
      get: srcDescriptor.get,
      set(value) {
        registerMedia(this);
        return srcDescriptor.set.call(this, value);
      }
    });
  }

  const originalCreateElement = document.createElement;
  document.createElement = function (tagName, ...args) {
    const element = originalCreateElement.call(this, tagName, ...args);
    if (typeof tagName === 'string' && ['audio', 'video'].includes(tagName.toLowerCase())) {
      registerMedia(element);
    }
    return element;
  };

  const OriginalAudio = window.Audio;
  if (OriginalAudio) {
    window.Audio = new Proxy(OriginalAudio, {
      apply(target, thisArg, args) {
        const media = Reflect.apply(target, thisArg, args);
        registerMedia(media);
        return media;
      },
      construct(target, args, newTarget) {
        const media = Reflect.construct(target, args, newTarget);
        registerMedia(media);
        return media;
      }
    });
  }

  function applyToAll(nextSettings, nextEnabled) {
    settings = normalizeSettings(nextSettings);
    enabled = nextEnabled === true;
    for (const media of mediaElements) applySettings(media);
    notifyStatus();
  }

  // The extension's bridge cancels this event while the extension is running.
  // When the extension is turned off, removed or updated, Firefox removes the
  // bridge and Chromium leaves it running without access to the extension,
  // and this engine stays in the page either way. Dispatching an event is
  // synchronous, so a slow or throttled tab cannot miss an answer.
  function bridgeAnswers() {
    return !document.dispatchEvent(new Event(BRIDGE_CHECK_EVENT, { cancelable: true }));
  }

  function watchBridge() {
    if (bridgeCheckTimer !== null) return;
    bridgeCheckTimer = window.setInterval(() => {
      for (const media of mediaElements) {
        if (SLEEPS && pipelines.has(media)) tendPipeline(pipelines.get(media));
      }
      if (bridgeAnswers()) return;

      // The rule goes on until the context runs, and leaves it running. In
      // Firefox no player may stay held by an engine nobody looks after, so the
      // context is asked for with no song too.
      const rests = ({ asleep, context }) => (FIREFOX ? asleep : context.state === 'suspended');
      const resting = [...mediaElements].map((media) => pipelines.get(media)).filter((pipeline) => pipeline && rests(pipeline));
      if (FIREFOX) resting.forEach(wake);
      if (!SLEEPS || resting.length === 0) {
        window.clearInterval(bridgeCheckTimer);
        bridgeCheckTimer = null;
      } else if (!enabled) return;
      applyToAll(NEUTRAL_SETTINGS, false);
    }, BRIDGE_CHECK_MS);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.channel !== CHANNEL) return;

    if (event.data.type === 'BRIDGE_READY') {
      // Also a bridge that Firefox injects again when the extension comes back.
      watchBridge();
      window.postMessage({ channel: CHANNEL, type: 'READY', bridgeCheck: true, version: VERSION }, '*');
      notifyStatus();
    } else if (event.data.type === 'APPLY') {
      watchBridge();
      applyToAll(event.data.settings, event.data.enabled);
    }
  });

  document.addEventListener('click', () => {
    for (const media of mediaElements) resumePipeline(pipelines.get(media));
  });

  for (const media of document.querySelectorAll('audio, video')) registerMedia(media);
  window.postMessage({ channel: CHANNEL, type: 'READY', bridgeCheck: true, version: VERSION }, '*');
  notifyStatus();
})();
