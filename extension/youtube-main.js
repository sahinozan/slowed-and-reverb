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
  const HAVE_CURRENT_DATA = 2;
  const MEDIA_SETTLE_MS = 100;
  const MAX_ACTIVE_PIPELINES = 32;

  // How long nothing may have played before the engine lets the context sleep
  // (tendAudioContext). A paused song costs as much as one that plays. The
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
  // A player's speed as Firefox has it, whatever the page is told (heldSpeed).
  const nativeSpeed = FIREFOX
    ? Object.getOwnPropertyDescriptor(window.HTMLMediaElement.prototype, 'playbackRate')
    : null;
  // Not in an old Chromium, which doesn't say when the sound output has failed.
  const SLEEPS = FIREFOX
    ? Boolean(nativeSpeed?.get && nativeSpeed.set)
    : 'onerror' in (window.AudioContext?.prototype ?? {});

  let audioContext = null;
  let impulseResponse = null;
  let saturationCurve = null;
  const pipelines = new WeakMap();
  // Players whose speed and pitch mode the effect has set. Until then both are
  // the page's own, such as a speed chosen in YouTube's player.
  const changedPlayers = new WeakSet();
  const activePipelines = new Map();
  const pendingData = new WeakSet();
  let mediaProcessTimer = null;
  // Whether this engine, and not the browser, has suspended the context. In
  // Firefox until it runs again, in Chromium until it is asked to.
  let asleep = false;
  // When it was last all right: running for a song, just woken or changed.
  let fineAt = 0;
  // Only in Firefox: whether captured players are held while the context
  // sleeps, the speed to give each of them back, the one each got back last,
  // and the limit on their wait.
  let holding = false;
  const heldSpeeds = new Map();
  const freedSpeeds = new WeakMap();
  let waitTimer = null;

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

  // Whether a captured player is playing, by its own account. One that is
  // buffering, seeking or cut off from the network counts: it goes on by
  // itself, and in Chromium only while the context runs.
  function somethingPlays() {
    return [...activePipelines.keys()].some((media) => !media.paused && !media.ended);
  }

  // For whatever may mean that a song starts. The engine's own sleep ends
  // only if one does; a context the browser holds back is always asked for.
  function resumeAudioContext() {
    if (!audioContext || (asleep && !somethingPlays())) return;
    if (FIREFOX && asleep) {
      wake();
      return;
    }
    if (asleep || audioContext.state === 'suspended') audioContext.resume().catch(() => {});
    asleep = false;
    fineAt = window.performance.now();
  }

  function sleep() {
    asleep = true;
    audioContext.suspend().catch(() => {});
  }

  // Firefox's players don't wait for the context as Chromium's do. A song that
  // woke it would run on unheard until the sound device is open, and lose its
  // beginning. So while the context sleeps, the engine holds every captured
  // player at speed 0. There it can be played, paused, moved and given another
  // song as ever, but stays where it is. It gets its speed back once the
  // context runs, or after HOLD_MS if it doesn't by then: a song without sound
  // is what Firefox plays when there is no output, and one that stands still
  // is worse.
  function hold(media) {
    const speed = holding ? nativeSpeed.get.call(media) : 0;
    if (speed === 0) return;
    if (!heldSpeeds.has(media)) {
      // Something else in the page looks after this player's speed.
      if (Object.hasOwn(media, 'playbackRate') || !Object.isExtensible(media)) return;
      Object.defineProperty(media, 'playbackRate', heldSpeed);
    }
    heldSpeeds.set(media, speed);
    nativeSpeed.set.call(media, 0);
    // Another extension can stand in the way, and settle for a slow speed.
    if (nativeSpeed.get.call(media) !== 0) nativeSpeed.set.call(media, speed);
  }

  // What the page, and the rest of this engine, gets for the speed of a held
  // player: the speed it goes back to. YouTube reads the speed, loads a song
  // and sets what it read, and with a 0 the song would stand still for good.
  // So a 0 that comes back doesn't count.
  const heldSpeed = {
    configurable: true,
    enumerable: true,
    get() {
      return nativeSpeed.get.call(this) || (heldSpeeds.get(this) ?? 0);
    },
    set(speed) {
      nativeSpeed.set.call(this, speed);
      hold(this);
    }
  };

  // Whether every captured player could be held.
  function holdPlayers() {
    holding = true;
    const players = [...activePipelines.keys()];
    players.forEach(hold);
    if (players.every((media) => nativeSpeed.get.call(media) === 0)) return true;
    letGo();
    return false;
  }

  function giveBack(media) {
    const speed = heldSpeeds.get(media);
    if (!heldSpeeds.delete(media)) return;
    freedSpeeds.set(media, speed);
    if (Object.getOwnPropertyDescriptor(media, 'playbackRate')?.get === heldSpeed.get) {
      delete media.playbackRate;
    }
    // It isn't 0 when another song has just been loaded, at normal speed.
    if (nativeSpeed.get.call(media) === 0) nativeSpeed.set.call(media, speed);
  }

  // Another extension that read the 0 can put it back long after the hold, and
  // the song would stand still for good. Looked for with every check on the
  // bridge, so that two scripts that disagree don't go around in circles.
  function undoZero(media) {
    const speed = freedSpeeds.get(media);
    if (speed && nativeSpeed.get.call(media) === 0) nativeSpeed.set.call(media, speed);
  }

  // Ends the wait, and holds no player again until the context has run: with
  // no output at all, not every song should wait.
  function letGo() {
    window.clearTimeout(waitTimer);
    waitTimer = null;
    holding = false;
    [...heldSpeeds.keys()].forEach(giveBack);
  }

  // Firefox answers resume() once the context runs, and not before, so with no
  // output it never does. Asked again after each wait for as long as a song
  // plays.
  function wake() {
    [...activePipelines.keys()].forEach(hold);
    if (waitTimer !== null) return;
    waitTimer = window.setTimeout(letGo, HOLD_MS);
    audioContext.resume().then(() => {
      asleep = false;
      fineAt = window.performance.now();
      letGo();
    }, letGo);
  }

  // A held player that gets another song is back at normal speed, and another
  // extension can set a speed past heldSpeed. Nobody is told of the 0: an
  // extension could remember it as the listener's own speed.
  function handleHeldPlayer(event) {
    const media = event.target;
    if (!holding || !activePipelines.has(media)) return;
    if (event.type === 'loadstart' || !media.paused) hold(media);
    if (event.type === 'ratechange' && nativeSpeed.get.call(media) === 0) event.stopImmediatePropagation();
  }

  // The one rule: while a captured player plays, the context runs, and once
  // none has for a minute, it sleeps. Asked with every check on the bridge,
  // it goes by what the players and the context say of themselves then, and
  // not by which events came or what was asked for before. So whatever went
  // wrong, a song that plays gets its sound back by itself.
  function tendAudioContext() {
    if (!SLEEPS || !audioContext) return;
    if (FIREFOX) {
      tendInFirefox();
      return;
    }
    const running = audioContext.state === 'running';
    const sinceFine = window.performance.now() - fineAt;
    if (!somethingPlays()) {
      if (running && sinceFine >= IDLE_MS) sleep();
    } else if (running) {
      fineAt = window.performance.now();
    } else if (sinceFine >= (asleep ? RETRY_MS : START_MS)) {
      // From the start: see handleOutputError.
      if (!asleep) sleep();
      resumeAudioContext();
    }
  }

  // The same rule for Firefox, where the engine only ever wakes its own sleep:
  // whatever else stops the context there, a song plays on without it.
  function tendInFirefox() {
    const now = window.performance.now();
    if (!holding) [...activePipelines.keys()].forEach(undoZero);
    if (asleep) {
      // A speed set past heldSpeed since the last check ends a player's hold.
      if (somethingPlays()) wake();
      else [...activePipelines.keys()].forEach(hold);
    } else if (somethingPlays()) {
      fineAt = now;
    } else if (audioContext.state === 'running' && now - fineAt >= IDLE_MS) {
      if (holdPlayers()) sleep();
      else fineAt = now;
    }
  }

  // When the sound output fails just as the context starts, Chromium doesn't
  // try it again, whatever resume() asks, until the context is suspended.
  // The rule does, after a rest, because the output may stay broken. It is
  // asked here too, for a tab hidden so long that the check on the bridge runs
  // once a minute, and a little late, so that the rest is over.
  function handleOutputError() {
    sleep();
    window.setTimeout(tendAudioContext, RETRY_MS + 100);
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
    // A sleeping context's clock stands still: a fade or a silent gap would
    // wait there and be heard in the next song. Nothing can be heard now, so
    // the setting goes straight to where it would end.
    if (asleep) {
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
    if (points.some((point) => point.value !== value)) fineAt = window.performance.now();
  }

  function smoothTo(param, value) {
    const start = audioContext.currentTime + SCHEDULE_AHEAD_SECONDS;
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

  // In a task of its own, after the one that schedules the change it is for.
  // This can hold up the page for longer than changes are scheduled ahead, and
  // in Firefox the page's audio clock stands still until the task is over, so
  // in the same task they would come too late, and jump. Should it fail, the
  // song plays on without reverb, and the next change tries again.
  function buildReverb(pipeline) {
    pipeline.reverbTimer ??= window.setTimeout(() => {
      pipeline.reverbTimer = null;
      impulseResponse ??= createImpulseResponse(audioContext, REVERB_DURATION, REVERB_DECAY);
      pipeline.convolver.buffer = impulseResponse;
      feed(pipeline, pipeline.convolver);
    }, 0);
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
    changedPlayers.add(media);
    media.playbackRate = speed;
    setPitchMode(media, keepPitch);
  }

  // Drops a player change still waiting for the output to fade out. Any
  // silence still needed for an earlier change stays.
  function cancelPendingPlayback(pipeline) {
    pipeline.pendingPlayback = null;
  }

  // Sets the crossfade and the player's speed and pitch mode. A change that
  // makes the player click waits until the output has faded out. While the
  // context sleeps there is nothing to fade out.
  function changePlayback(media, pipeline, enabled, speed, keepPitch) {
    const waiting = pipeline.pendingPlayback;
    cancelPendingPlayback(pipeline);

    if (asleep || !playbackClicks(media, speed, keepPitch)) {
      setPipelineEnabled(pipeline, enabled);
      setPlayback(media, speed, keepPitch);
      return;
    }

    const speedBefore = media.playbackRate;
    const change = () => {
      // A change to the effect is made only while the effect is on and the
      // extension is there. Turning either off replaces a waiting change
      // with the one that puts the player back, except for a player the
      // effect hasn't changed yet or one it can't reach just then (out of
      // the page, or one too many), whose waiting change ends here.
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
    // While a change is waiting, the output stays silent. One that takes the
    // place of another keeps its fade and its time.
    if (waiting) {
      waiting.change = change;
      pipeline.pendingPlayback = waiting;
      return;
    }
    const next = { change };
    pipeline.pendingPlayback = next;
    setPipelineEnabled(pipeline, enabled);
    window.setTimeout(() => {
      if (pipeline.pendingPlayback !== next) return;
      pipeline.pendingPlayback = null;
      next.change();
    }, PLAYER_CHANGE_DELAY_MS);
  }

  function connectPipeline(media, pipeline) {
    if (pipeline.connected) return true;
    if (activePipelines.size >= MAX_ACTIVE_PIPELINES) return false;

    pipeline.source.connect(pipeline.stereoInput);
    pipeline.source.connect(pipeline.bypass);
    pipeline.bypass.connect(audioContext.destination);
    pipeline.processed.connect(audioContext.destination);
    media.addEventListener('play', pipeline.playListener);
    pipeline.connected = true;
    activePipelines.set(media, pipeline);
    if (asleep) {
      hold(media);
      resumeAudioContext();
    }
    return true;
  }

  function disconnectPipeline(media, pipeline) {
    if (!pipeline.connected) return;

    giveBack(media);
    pipeline.source.disconnect();
    pipeline.bypass.disconnect();
    pipeline.processed.disconnect();
    media.removeEventListener('play', pipeline.playListener);
    // Browsers can keep a player long after the page let go of it, and its
    // reverb holds about 20 MB. If the player comes back, it is built again.
    rest(pipeline, pipeline.convolver);
    pipeline.convolver.buffer = null;
    pipeline.connected = false;
    activePipelines.delete(media);
  }

  function cleanRemovedPipelines() {
    for (const [media, pipeline] of activePipelines) {
      if (!media.isConnected) disconnectPipeline(media, pipeline);
    }
  }

  function openAudioContext() {
    if (audioContext) return;
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
    if (SLEEPS && !FIREFOX) audioContext.addEventListener('error', handleOutputError);
    // Its minute begins now: the player it is opened for can still turn out to
    // be protected, and then nothing ever plays in it.
    fineAt = window.performance.now();
  }

  function createPipeline(media) {
    if (media.mediaKeys) {
      drmDetected = true;
      return null;
    }

    if (activePipelines.size >= MAX_ACTIVE_PIPELINES) return null;

    openAudioContext();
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
      stereoInput.connect(eqLow);
      eqLow.connect(eqMid);
      eqMid.connect(eqHigh);

      // What the song itself and every effect are made from. It leads to the
      // reverb and the saturation once they are used (feedUsedEffects).
      const equalized = eqHigh;

      equalized.connect(dry).connect(mixed);
      convolver.connect(wet).connect(mixed);

      equalized.connect(delay);
      delay.connect(createGain(context, ECHO_FEEDBACK)).connect(delay);
      delay.connect(echo).connect(mixed);

      saturator.connect(saturation).connect(mixed);

      connectLimiter(context, connectStereoWidth(context, mixed, width).connect(pan))
        .connect(processed)
        .connect(context.destination);

      const pipeline = {
        source,
        stereoInput,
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
        connected: true,
        playListener: null
      };
      pipeline.playListener = () => {
        resumeAudioContext();
        restUnusedEffects(pipeline, bridgeConnected && effectEnabled ? currentSettings : NEUTRAL_SETTINGS);
        applySettings(media);
      };
      pipelines.set(media, pipeline);
      activePipelines.set(media, pipeline);
      // This one may be playing already.
      if (asleep) {
        hold(media);
        resumeAudioContext();
      }

      // Reused media elements often reset playbackRate when a new track starts.
      media.addEventListener('play', pipeline.playListener);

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

    // The page's own speed and pitch mode stay. The effect's first change, if
    // it is still waiting, ends by itself (changePlayback).
    if (!effectEnabled && !changedPlayers.has(media)) {
      if (pipeline && connectPipeline(media, pipeline)) setPipelineEnabled(pipeline, false);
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
    // Room under the limiter for what the equalizer turns up.
    smoothTo(pipeline.mixed.gain, limiterHeadroom(settings));

    feedUsedEffects(pipeline, settings);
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
      // A player is taken once it has something to play, and not before: a
      // site gives a protected player its keys after the metadata, Firefox
      // refuses them for a player that has been taken, and only the keys show
      // that it is protected. A replacement player may already have fired
      // loadeddata by the time YouTube attaches it to the document, so we do
      // not wait forever for an event that has already happened.
      if (!effectEnabled || pipelines.has(media) || media.readyState >= HAVE_CURRENT_DATA) {
        applySettings(media);
      } else if (!pendingData.has(media)) {
        pendingData.add(media);
        // Opened only then, the context takes Chromium long enough for the
        // song's first 20 ms or so to be heard without the effect.
        const prepare = () => {
          if (effectEnabled && !media.mediaKeys) openAudioContext();
        };
        if (media.readyState >= HAVE_METADATA) prepare();
        else media.addEventListener('loadedmetadata', prepare, { once: true });
        media.addEventListener(
          'loadeddata',
          () => {
            pendingData.delete(media);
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

    // The document and not its root element: a page that has only begun to
    // load may not have that yet when Firefox runs this.
    observer.observe(document, { childList: true, subtree: true });

    // YouTube changes routes without replacing the document.
    document.addEventListener('yt-navigate-finish', () => {
      processMediaElements();
      postState(null, true);
    });

    // A page's mark for a live stream can come after the stream has begun to
    // play, so a player taken while the page was loading is looked at again.
    window.addEventListener('load', () => {
      if (effectEnabled) processMediaElements();
    }, { once: true });

    // Browsers may require a later page gesture before a suspended AudioContext can resume.
    document.addEventListener('click', resumeAudioContext);

    if (!FIREFOX || !SLEEPS) return;
    window.addEventListener('loadstart', handleHeldPlayer, true);
    window.addEventListener('ratechange', handleHeldPlayer, true);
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
      tendAudioContext();
      if (bridgeAnswers()) return;

      // The rule goes on until the context runs, and leaves it running.
      if (FIREFOX ? !asleep : !SLEEPS || audioContext?.state !== 'suspended') {
        window.clearInterval(bridgeCheckTimer);
        bridgeCheckTimer = null;
      }
      if (effectEnabled) {
        effectEnabled = false;
        processMediaElements();
      }
      bridgeConnected = false;
      // No player may stay held by an engine nobody looks after, so the context
      // is asked for with no song too, until it runs.
      if (FIREFOX && asleep) wake();
    }, BRIDGE_CHECK_MS);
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
      processMediaElements();
      postState(requestId);
    } else if (type === 'GET_STATE') {
      postState(requestId);
    }
  });
})();
