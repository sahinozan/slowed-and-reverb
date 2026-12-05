'use strict';

// The site's demo signal chain. It mirrors the extension's audio engine in
// extension/youtube-main.js so what you hear is what the extension does: an
// <audio> element carries speed and pitch (playbackRate and preservesPitch,
// exactly as on YouTube), then the same EQ, reverb, echo, saturation, width,
// pan and limiter with the same numbers. The loop is a short excerpt of a
// Creative Commons song served from this site.

window.SRDemo = (function () {
  const BPM = 80;
  const NEUTRAL = Object.freeze({
    speed: 1, reverb: 0, echo: 0, pan: 0, width: 100,
    keepPitch: false, saturation: 0, eqLow: 0, eqMid: 0, eqHigh: 0
  });

  // Copied from extension/youtube-main.js.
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

  let context = null;
  let media = null;
  let pipeline = null;
  let loopUrl = null;
  let loading = false;
  let error = null;
  let wanted = { settings: { ...NEUTRAL }, enabled: false };
  const listeners = new Set();

  function snapshot() {
    return {
      playing: Boolean(media && !media.paused),
      loading,
      error,
      settings: wanted.settings,
      enabled: wanted.enabled
    };
  }
  function emit() { for (const fn of listeners) fn(snapshot()); }

  /* ---- Loop ------------------------------------------------------------ */

  // 24 seconds (8 bars at 80 bpm) of "Start Again" by Alex Beroza featuring
  // Snowflake & Subliminal, CC BY 3.0, https://ccmixter.org/files/AlexBeroza/31670.
  // Cut from 2:29.46 to 2:53.46, level reduced, with the first 20 ms crossfaded
  // into what follows the cut so the seam is silent. See assets/audio/CREDITS.txt.
  const LOOP_SRC = new URL('assets/audio/start-again-loop.mp3', document.currentScript.src).href;

  // Decoded and rewritten as WAV because an <audio> element loops a WAV
  // without a gap, which it does not promise for MP3.
  async function loadLoop() {
    const response = await fetch(LOOP_SRC);
    if (!response.ok) throw new Error(`Demo loop: HTTP ${response.status}`);
    const decoder = new OfflineAudioContext(2, 1, 44100);
    return decoder.decodeAudioData(await response.arrayBuffer());
  }

  function wavBlob(buffer) {
    const channels = buffer.numberOfChannels;
    const frames = buffer.length;
    const bytes = 44 + frames * channels * 2;
    const view = new DataView(new ArrayBuffer(bytes));
    const ascii = (offset, text) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    ascii(0, 'RIFF'); view.setUint32(4, bytes - 8, true); ascii(8, 'WAVE');
    ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, channels, true); view.setUint32(24, buffer.sampleRate, true);
    view.setUint32(28, buffer.sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true);
    ascii(36, 'data'); view.setUint32(40, frames * channels * 2, true);
    const data = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c));
    let offset = 44;
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < channels; c++) {
        const s = Math.max(-1, Math.min(1, data[c][i]));
        view.setInt16(offset, s < 0 ? s * 32768 : s * 32767, true);
        offset += 2;
      }
    }
    return new Blob([view], { type: 'audio/wav' });
  }

  /* ---- Signal chain (mirrors createPipeline in youtube-main.js) -------- */

  function createGain(value = 1) {
    const node = context.createGain();
    node.gain.value = value;
    return node;
  }

  function createFilter(type, frequency, q) {
    const node = context.createBiquadFilter();
    node.type = type;
    node.frequency.value = frequency;
    if (q !== undefined) node.Q.value = q;
    node.gain.value = 0;
    return node;
  }

  function createImpulseResponse(duration, decay) {
    const length = Math.floor(context.sampleRate * duration);
    const impulse = context.createBuffer(2, length, context.sampleRate);
    for (let c = 0; c < 2; c++) {
      const data = impulse.getChannelData(c);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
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

  function connectStereoWidth(input, widthGain) {
    const splitter = context.createChannelSplitter(2);
    const merger = context.createChannelMerger(2);
    const mid = context.createGain();
    const side = context.createGain();
    const sideInverted = createGain(-1);
    const left = context.createGain();
    const right = context.createGain();

    input.connect(splitter);
    splitter.connect(createGain(0.5), 0).connect(mid);
    splitter.connect(createGain(0.5), 1).connect(mid);
    splitter.connect(createGain(0.5), 0).connect(side);
    splitter.connect(createGain(-0.5), 1).connect(side);
    side.connect(widthGain);
    mid.connect(left);
    widthGain.connect(left);
    mid.connect(right);
    widthGain.connect(sideInverted).connect(right);
    left.connect(merger, 0, 0);
    right.connect(merger, 0, 1);
    return merger;
  }

  function buildPipeline() {
    context = new AudioContext();
    media = new Audio(loopUrl);
    media.loop = true;
    media.addEventListener('play', emit);
    media.addEventListener('pause', emit);

    const source = context.createMediaElementSource(media);
    const stereoInput = context.createGain();
    stereoInput.channelCount = 2;
    stereoInput.channelCountMode = 'explicit';
    stereoInput.channelInterpretation = 'speakers';

    const eqLow = createFilter('lowshelf', EQ_LOW_FREQUENCY);
    const eqMid = createFilter('peaking', EQ_MID_FREQUENCY, EQ_MID_Q);
    const eqHigh = createFilter('highshelf', EQ_HIGH_FREQUENCY);

    const convolver = context.createConvolver();
    convolver.buffer = createImpulseResponse(REVERB_DURATION, REVERB_DECAY);

    const delay = context.createDelay(1.0);
    delay.delayTime.value = ECHO_DELAY_SECONDS;

    const saturator = context.createWaveShaper();
    saturator.curve = createSaturationCurve(SATURATION_DRIVE);
    saturator.oversample = '4x';

    const pan = context.createStereoPanner();
    const dry = createGain(1);
    const wet = createGain(0);
    const echo = createGain(0);
    const saturation = createGain(0);
    const width = createGain(1);
    const mixed = createGain(1);
    const bypass = createGain(0);
    const processed = createGain(1);

    source.connect(stereoInput);
    source.connect(bypass).connect(context.destination);
    // The Bass band comes last, so the bass a boost adds can be eased off by
    // itself (see the limiter stage).
    stereoInput.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(eqLow);
    const ease = connectBassEase(context, eqHigh, eqLow);
    const equalized = ease.output;
    equalized.connect(dry).connect(mixed);
    equalized.connect(convolver).connect(wet).connect(mixed);
    equalized.connect(delay);
    delay.connect(createGain(ECHO_FEEDBACK)).connect(delay);
    delay.connect(echo).connect(mixed);
    equalized.connect(saturator).connect(saturation).connect(mixed);
    connectLimiter(context, connectStereoWidth(mixed, width).connect(pan))
      .connect(processed)
      .connect(context.destination);

    pipeline = { eqLow, eqMid, eqHigh, bassEase: ease, dry, wet, echo, saturation, width, mixed, pan, bypass, processed };
  }

  // Mirrors applySettings in youtube-main.js.
  function applyNow() {
    if (!pipeline) return;
    const { settings, enabled } = wanted;
    const s = enabled ? settings : NEUTRAL;

    media.playbackRate = s.speed;
    media.preservesPitch = s.keepPitch;
    pipeline.bypass.gain.value = enabled ? 0 : 1;
    pipeline.processed.gain.value = enabled ? 1 : 0;
    if (!enabled) return;

    pipeline.eqLow.gain.value = s.eqLow;
    pipeline.eqMid.gain.value = s.eqMid;
    pipeline.eqHigh.gain.value = s.eqHigh;
    const reverbMix = s.reverb / 100;
    const dry = 1 - reverbMix * REVERB_DRY_DUCK;
    const echo = (s.echo / 100) * ECHO_WET_SCALE;
    const saturation = (s.saturation / 100) * SATURATION_WET_SCALE;
    const headroom = limiterHeadroom(s);
    const gains = bassEaseGains(s.eqLow, headroom, dry, echo, saturation, s.pan / 100);
    setBassEase(pipeline.bassEase, pipeline.mixed, headroom, gains, (param, value, wait) => param.setValueAtTime(value, context.currentTime + wait));
    pipeline.wet.gain.value = reverbMix * REVERB_WET_SCALE;
    pipeline.dry.gain.value = dry;
    pipeline.echo.gain.value = echo;
    pipeline.saturation.gain.value = saturation;
    pipeline.width.gain.value = s.width / 100;
    pipeline.pan.pan.value = s.pan / 100;
  }

  /* ---- Public --------------------------------------------------------- */

  function apply(settings, enabled) {
    wanted = { settings: { ...NEUTRAL, ...settings }, enabled: Boolean(enabled) };
    applyNow();
    emit();
  }

  // Never rejects. A failure is reported in the state instead: 'blocked' when
  // the browser refused to start playback (an autoplay rule, for example),
  // 'failed' for anything else.
  async function play() {
    if (loading) return;
    loading = true;
    error = null;
    emit();
    try {
      if (!loopUrl) loopUrl = URL.createObjectURL(wavBlob(await loadLoop()));
      if (!pipeline) buildPipeline();
      await context.resume();
      applyNow();
      await media.play();
    } catch (reason) {
      if (media) media.pause();
      error = reason && reason.name === 'NotAllowedError' ? 'blocked' : 'failed';
    } finally {
      loading = false;
      emit();
    }
  }

  function pause() {
    if (media) media.pause();
    emit();
  }

  return {
    BPM,
    apply,
    play,
    pause,
    toggle: () => (media && !media.paused ? pause() : play()),
    subscribe(fn) { listeners.add(fn); fn(snapshot()); return () => listeners.delete(fn); },
    get state() { return snapshot(); }
  };
}());
