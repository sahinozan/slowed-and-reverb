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
    const on = Boolean(media && !media.paused);
    // A song that starts early may not have arrived yet, or can run out, or its
    // download can break off. Going back to its start isn't that.
    const silent = startsEarly && on && !media.seeking &&
      (media.readyState < media.HAVE_FUTURE_DATA || Boolean(media.error));
    // Once it has played, it can be paused while it waits for the rest.
    const waiting = silent && media.played.length > 0;
    return {
      playing: on && !silent,
      waiting,
      loading: loading && !waiting,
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

  async function fetchLoop() {
    const response = await fetch(LOOP_SRC);
    if (!response.ok) throw new Error(`Demo loop: HTTP ${response.status}`);
    return response;
  }

  // Decoded and rewritten as WAV because an <audio> element loops a WAV
  // without a gap, which it does not promise for MP3.
  async function loadLoop() {
    const decoder = new OfflineAudioContext(2, 1, 44100);
    return decoder.decodeAudioData(await (await fetchLoop()).arrayBuffer());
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

  async function wholeSong() {
    return URL.createObjectURL(wavBlob(await loadLoop()));
  }

  /* ---- Early start ----------------------------------------------------- */

  // Chromium can play the song while it downloads. This only brings the start
  // forward: if anything goes wrong with it, the page gives it up and loads the
  // whole song first, as every other browser does.
  let startsEarly = window.navigator.userAgent.includes('Chrome/') &&
    Boolean(window.MediaSource?.isTypeSupported('audio/mpeg'));

  // As if nothing had been played yet, in a browser that can't start early.
  function giveUpEarlyStart() {
    startsEarly = false;
    if (context) context.close();
    loopUrl = context = media = pipeline = null;
  }

  const LOOP_SECONDS = 24;
  // The silence the encoder put before the song. A decoder adds 529 samples
  // more, which Chromium takes out by itself.
  const LOOP_LEAD_IN = 576 / 44100;

  // Tells, piece by piece, whether the song can play from `position` on: the
  // rest has to be here before it's needed, even if the download gets half as
  // fast. The download's speed is taken from each earlier piece on, and the
  // slowest counts, because the first pieces can come all at once, from the
  // browser's cache for example.
  function downloadWatch(size) {
    const earlier = [];
    let bytes = 0;
    return (piece, position) => {
      const now = window.performance.now();
      bytes += piece.length;
      const speeds = earlier
        .filter(({ time }) => now - time >= 100)
        .map((from) => (bytes - from.bytes) / (now - from.time) * 1000);
      earlier.push({ time: now, bytes });
      const songSpeed = wanted.enabled ? wanted.settings.speed : 1;
      const secondsLeft = (LOOP_SECONDS - position) / songSpeed;
      return speeds.length > 0 && 2 * (size - bytes) / Math.min(...speeds) < secondsLeft;
    };
  }

  // An address that plays the song while it arrives. Given the MP3's own
  // address, Chromium would wait for all of it.
  function songInPieces() {
    const source = new window.MediaSource();
    source.addEventListener('sourceopen', async () => {
      const player = media;
      const pieces = [];
      try {
        const buffer = source.addSourceBuffer('audio/mpeg');
        buffer.timestampOffset = -LOOP_LEAD_IN;
        buffer.appendWindowEnd = LOOP_SECONDS;
        const handOver = async () => {
          for (const piece of pieces.splice(0)) {
            buffer.appendBuffer(piece);
            await new Promise((resolve) => buffer.addEventListener('updateend', resolve, { once: true }));
          }
        };

        const response = await fetchLoop();
        const canStart = downloadWatch(Number(response.headers.get('content-length')) || Infinity);
        let started = false;
        let played = false;
        for await (const piece of response.body) {
          pieces.push(piece);
          const canPlay = canStart(piece, player.currentTime);
          // If the song runs out all the same, it doesn't go on with each piece,
          // stopping again and again: it has to be able to start once more.
          if (player.readyState >= player.HAVE_FUTURE_DATA) played = true;
          else if (played) started = played = false;
          started ||= canPlay;
          if (started) await handOver();
        }
        await handOver();
        source.endOfStream();
      } catch {
        // The <audio> element reports it as its error.
        if (source.readyState === 'open') source.endOfStream('network');
      }
    }, { once: true });
    return URL.createObjectURL(source);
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

  // A paused song's graph costs as much as a playing one, for as long as the
  // page is open. So the context is suspended once nothing has played for a
  // minute, and play() resumes it before it starts the song. The longest tail,
  // the echo's, takes 30 seconds to reach zero, and after 30 seconds of silence
  // Chromium closes the sound device by itself. So nothing is cut off, and a
  // short pause is as it was.
  const REST_MS = 60000;
  let restTimer = null;
  let resting = false;

  function restLater() {
    window.clearTimeout(restTimer);
    restTimer = window.setTimeout(() => {
      if (!media?.paused || loading) return;
      resting = true;
      context.suspend();
    }, REST_MS);
  }

  function buildPipeline() {
    context = new AudioContext();
    media = new Audio(loopUrl);
    media.loop = true;
    media.addEventListener('play', emit);
    media.addEventListener('pause', emit);
    if (startsEarly) {
      media.addEventListener('waiting', emit);
      media.addEventListener('playing', emit);
      // The download broke off, or the browser can't use what arrived.
      media.addEventListener('error', async ({ target }) => {
        // A start() that still waits for the song goes on by itself.
        if (loading) target.pause();
        if (loading || target !== media) return;
        // Until all of the song is here, the visitor can still press pause.
        emit();
        const whole = target.paused ? null : await wholeSong().catch(() => null);
        if (loading || target !== media) return;
        const goesOn = !target.paused;
        giveUpEarlyStart();
        loopUrl = whole;
        if (goesOn) play();
      });
    }
    media.addEventListener('pause', restLater);
    // The browser can start the song by itself, for a media key for example.
    // Firefox's wouldn't wait for the context, and its first moment would be
    // lost, so that start goes through play() too.
    media.addEventListener('play', () => {
      window.clearTimeout(restTimer);
      if (!resting) return;
      media.pause();
      play();
    });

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
    stereoInput.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(dry).connect(mixed);
    eqHigh.connect(convolver).connect(wet).connect(mixed);
    eqHigh.connect(delay);
    delay.connect(createGain(ECHO_FEEDBACK)).connect(delay);
    delay.connect(echo).connect(mixed);
    eqHigh.connect(saturator).connect(saturation).connect(mixed);
    connectLimiter(context, connectStereoWidth(mixed, width).connect(pan))
      .connect(processed)
      .connect(context.destination);

    pipeline = { eqLow, eqMid, eqHigh, dry, wet, echo, saturation, width, mixed, pan, bypass, processed };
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
    pipeline.mixed.gain.value = limiterHeadroom(s);
    const reverbMix = s.reverb / 100;
    pipeline.wet.gain.value = reverbMix * REVERB_WET_SCALE;
    pipeline.dry.gain.value = 1 - reverbMix * REVERB_DRY_DUCK;
    pipeline.echo.gain.value = (s.echo / 100) * ECHO_WET_SCALE;
    pipeline.saturation.gain.value = (s.saturation / 100) * SATURATION_WET_SCALE;
    pipeline.width.gain.value = s.width / 100;
    pipeline.pan.pan.value = s.pan / 100;
  }

  /* ---- Public --------------------------------------------------------- */

  function apply(settings, enabled) {
    wanted = { settings: { ...NEUTRAL, ...settings }, enabled: Boolean(enabled) };
    applyNow();
    emit();
  }

  async function start() {
    if (startsEarly && !loopUrl) {
      try {
        loopUrl = songInPieces();
      } catch {
        // The MediaSource can't be made: an add-on can replace it, for example.
        giveUpEarlyStart();
      }
    }
    if (!loopUrl) loopUrl = await wholeSong();
    if (!pipeline) buildPipeline();
    // If the sound output fails as the context starts, Chromium's resume()
    // never settles: only an error event tells.
    await new Promise((resolve, reject) => {
      context.addEventListener('error', reject, { once: true });
      context.resume().then(resolve, reject);
    });
    resting = false;
    applyNow();
    try {
      // The download can have broken off by now: play() would wait for ever.
      if (media.error) throw media.error;
      await media.play();
    } catch (reason) {
      if (!startsEarly || reason.name === 'NotAllowedError') throw reason;
      // Paused again while it waited for the rest of the song.
      if (media.played.length > 0 && !media.error) return;
      giveUpEarlyStart();
      await start();
    }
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
      await start();
    } catch (reason) {
      if (media) {
        media.pause();
        restLater();
        // Chromium tries a failed output again only after a suspend().
        if (context.state === 'suspended') context.suspend();
      }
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
