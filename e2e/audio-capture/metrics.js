'use strict';

// Measurements of recorded audio for the audio capture trial (README.md in
// this folder), and the checks that decide whether a capture is healthy.
// This file knows nothing about the extension's settings or graphs, and
// tests/audio-metrics.test.js checks it against computed signals.

// Below this RMS (-40 dBFS) a channel counts as carrying no signal. The
// trial's tones play at 0.25 (RMS 0.177, -15 dBFS).
const SIGNAL_FLOOR_RMS = 0.01;
// A 5 ms stretch quieter than this (-80 dBFS) counts as silent.
const SILENT_RMS = 1e-4;
// How far the context clock, the recorded frames and the player may run
// from the wall clock over a window. Wide on purpose: this catches a stopped
// or runaway clock, not small drift.
const CLOCK_RATE_RANGE = [0.5, 1.5];
const MEDIA_RATE_TOLERANCE = 0.15;
const ANALYSIS_SECONDS = 0.5;

function decodeChannels(read) {
  return read.channels.map((text) => {
    const bytes = Buffer.from(text, 'base64');
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return new Float32Array(copy.buffer);
  });
}

const hannWindows = new Map();
function hann(length) {
  let window = hannWindows.get(length);
  if (!window) {
    window = new Float64Array(length);
    for (let i = 0; i < length; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
    hannWindows.set(length, window);
  }
  return window;
}

// `samples` under a Hann window, and the window's sum: what the readings of
// tones in the same samples share.
function windowed(samples) {
  const window = hann(samples.length);
  const values = new Float64Array(samples.length);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    values[i] = samples[i] * window[i];
    sum += window[i];
  }
  return { values, sum };
}

// The amplitudes of the sines at four frequencies in windowed samples
// (Goertzel). A sine of amplitude A at exactly one of them reads close to A.
// Each step waits for the one before it, so a processor works through four
// frequencies side by side in about the time of one. Each is the same
// arithmetic in the same order as on its own, so the readings are the same
// to the last bit (tests/audio-metrics.test.js).
function toneAmplitudes({ values, sum }, sampleRate, hz) {
  const [c0, c1, c2, c3] = hz.map((each) => 2 * Math.cos((2 * Math.PI * each) / sampleRate));
  // a is each tone's previous value, b the one before it.
  let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    const n0 = value + c0 * a0 - b0;
    const n1 = value + c1 * a1 - b1;
    const n2 = value + c2 * a2 - b2;
    const n3 = value + c3 * a3 - b3;
    b0 = a0; b1 = a1; b2 = a2; b3 = a3;
    a0 = n0; a1 = n1; a2 = n2; a3 = n3;
  }
  const amplitude = (previous, beforePrevious, coefficient) => {
    const power = previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious;
    return (2 * Math.sqrt(Math.max(0, power))) / sum;
  };
  return [amplitude(a0, b0, c0), amplitude(a1, b1, c1), amplitude(a2, b2, c2), amplitude(a3, b3, c3)];
}

function analysisSlice(samples, sampleRate) {
  return samples.subarray(0, Math.min(samples.length, Math.round(ANALYSIS_SECONDS * sampleRate)));
}

function scan(samples, sampleRate, low, high, step) {
  let best = { hz: low, amplitude: -1 };
  if (samples.length < 2) return { hz: low, amplitude: 0 };
  const shared = windowed(samples);
  const all = [];
  for (let hz = low; hz <= high; hz += step) all.push(hz);
  for (let i = 0; i < all.length; i += 4) {
    // The last four may be padded with a frequency already in them, which
    // can't beat itself.
    const four = [0, 1, 2, 3].map((k) => all[i + k] ?? all[i]);
    toneAmplitudes(shared, sampleRate, four).forEach((amplitude, k) => {
      if (amplitude > best.amplitude) best = { hz: four[k], amplitude };
    });
  }
  return best;
}

// The strongest tone within `tolerance` (a fraction) of `hz`.
function toneNear(samples, sampleRate, hz, tolerance = 0.03) {
  const slice = analysisSlice(samples, sampleRate);
  const coarse = scan(slice, sampleRate, hz * (1 - tolerance), hz * (1 + tolerance), 0.5);
  const fine = scan(slice, sampleRate, coarse.hz - 0.5, coarse.hz + 0.5, 0.05);
  return { hz: round(fine.hz, 2), amplitude: round(fine.amplitude, 5) };
}

// The strongest tone between minHz and maxHz.
function dominantTone(samples, sampleRate, minHz = 40, maxHz = 4000) {
  const slice = analysisSlice(samples, sampleRate);
  const coarse = scan(slice, sampleRate, minHz, maxHz, 2);
  const fine = scan(slice, sampleRate, coarse.hz - 2, coarse.hz + 2, 0.05);
  return { hz: round(fine.hz, 2), amplitude: round(fine.amplitude, 5) };
}

function channelStats(samples) {
  let sumSquares = 0;
  let sum = 0;
  let peak = 0;
  let nonFinite = 0;
  let clipped = 0;
  let finite = 0;
  for (const sample of samples) {
    if (!Number.isFinite(sample)) {
      nonFinite++;
      continue;
    }
    finite++;
    sum += sample;
    sumSquares += sample * sample;
    const magnitude = Math.abs(sample);
    if (magnitude > peak) peak = magnitude;
    if (magnitude >= 1) clipped++;
  }
  return {
    rms: round(finite ? Math.sqrt(sumSquares / finite) : 0, 6),
    peak: round(peak, 6),
    mean: round(finite ? sum / finite : 0, 6),
    nonFinite,
    clipped
  };
}

// The longest run of 5 ms stretches in which both channels are silent.
function maxSilentRunMs(left, right, sampleRate) {
  const step = Math.max(1, Math.round(sampleRate * 0.005));
  let run = 0;
  let longest = 0;
  for (let start = 0; start + step <= left.length; start += step) {
    let sumSquares = 0;
    for (let i = start; i < start + step; i++) sumSquares += Math.max(left[i] ** 2, right[i] ** 2) || 0;
    if (Math.sqrt(sumSquares / step) < SILENT_RMS) {
      run += step;
      longest = Math.max(longest, run);
    } else {
      run = 0;
    }
  }
  return round((longest / sampleRate) * 1000, 1);
}

function round(value, digits) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function difference(after, before, key) {
  return (after?.[key] ?? 0) - (before?.[key] ?? 0);
}

// Turns two snapshots of the page and the samples recorded between them
// into numbers. `tones` lists, per channel, the frequencies to measure.
function measureWindow(before, after, read, { tones = [[], []] } = {}) {
  const channels = read ? decodeChannels(read) : [new Float32Array(0), new Float32Array(0)];
  const sampleRate = after.context?.sampleRate ?? read?.sampleRate ?? 0;
  const wallSeconds = (after.wallMs - before.wallMs) / 1000;
  const frames = channels[0].length;
  const contextAdvance = (after.context?.currentTime ?? 0) - (before.context?.currentTime ?? 0);
  const recorderBefore = before.recorder ?? {};
  const recorderAfter = after.recorder ?? {};
  const batchEnd = (recorder) =>
    recorder.lastBatch ? recorder.lastBatch.contextFrame + recorder.lastBatch.frames : null;
  const spanEnd = batchEnd(recorderAfter);
  const spanStart = batchEnd(recorderBefore);
  const mediaAdvance = (after.media?.clock ?? 0) - (before.media?.clock ?? 0);

  return {
    wallSeconds: round(wallSeconds, 4),
    sampleRate,
    workletSampleRate: recorderAfter.workletSampleRate ?? null,
    states: [before.context?.state ?? null, after.context?.state ?? null],
    contextAdvance: round(contextAdvance, 5),
    contextRate: round(wallSeconds > 0 ? contextAdvance / wallSeconds : 0, 4),
    frames,
    recordedSeconds: round(sampleRate ? frames / sampleRate : 0, 5),
    recordedRate: round(wallSeconds > 0 && sampleRate ? frames / sampleRate / wallSeconds : 0, 4),
    // Context frames between the last batches of the two snapshots; with
    // nothing dropped this equals `frames`.
    contextFramesSpanned: spanEnd !== null && spanStart !== null ? spanEnd - spanStart : null,
    firstContextFrame: recorderAfter.firstContextFrame ?? null,
    recorderReady: Boolean(recorderAfter.ready),
    recorderError: recorderAfter.error ?? null,
    lostFrames: difference(recorderAfter, recorderBefore, 'lostFrames'),
    overflowFrames: difference(recorderAfter, recorderBefore, 'overflowFrames'),
    contextFrameGaps: difference(recorderAfter, recorderBefore, 'contextFrameGaps'),
    emptyInputBlocks: difference(recorderAfter, recorderBefore, 'emptyInputBlocks'),
    nonStereoBlocks: difference(recorderAfter, recorderBefore, 'nonStereoBlocks'),
    frameLabelFaults: difference(recorderAfter, recorderBefore, 'frameLabelFaults'),
    staleFrameLabels: difference(recorderAfter, recorderBefore, 'staleFrameLabels'),
    // The recorder's frame numbers across the window (frameLabelProblems).
    frameLabels: read ? frameLabelProblems(before, after, channels, read.from) : [],
    blockSizes: recorderAfter.blockSizes ?? [],
    // How late the page heard about recorded audio: message timing only,
    // not a gap in the audio.
    maxMessageGapMs: round(recorderAfter.maxArrivalGapMs ?? 0, 1),
    // The observer's errors at the window's end, and any recorded after
    // that, which the read carries.
    errors: [...new Set([...(after.errors ?? []), ...(read?.errors ?? [])])],
    contextCount: after.contextCount ?? 0,
    destination: after.context?.destination ?? null,
    media: after.media
      ? {
          advance: round(mediaAdvance, 4),
          rate: round(wallSeconds > 0 ? mediaAdvance / wallSeconds : 0, 4),
          paused: after.media.paused,
          ended: after.media.ended,
          muted: after.media.muted,
          volume: after.media.volume,
          playbackRate: after.media.playbackRate
        }
      : null,
    maxSilentRunMs: frames ? maxSilentRunMs(channels[0], channels[1], sampleRate) : null,
    channels: channels.map((samples, index) => ({
      ...channelStats(samples),
      tones: (tones[index] ?? []).map((hz) => ({ expectedHz: hz, ...toneNear(samples, sampleRate, hz) }))
    }))
  };
}

// The problems with measured channels (measureWindow's or measureChannels'
// `channels`) against `expect.channels`: tones ({ hz, min, max }), a
// highest level ({ maxRms }, near-silence) or a lowest one ({ minRms }) per
// channel. `strongest` finds the strongest tone of the channel at an index.
// That takes longer than every other reading together, so it is asked only
// where the sound is wrong, and kept as that channel's `dominant`.
function signalProblems(channels, expect = {}, strongest) {
  const problems = [];
  const fail = (code, message) => problems.push({ code, message });
  (expect.channels ?? []).forEach((wanted, index) => {
    const channel = channels[index];
    if (!wanted || !channel) return;
    for (const tone of wanted.tones ?? []) {
      const found = channel.tones.find((measured) => measured.expectedHz === tone.hz);
      const amplitude = found?.amplitude ?? 0;
      if (!(amplitude >= tone.min && amplitude <= (tone.max ?? Infinity))) {
        channel.dominant ??= strongest(index);
        fail(
          'tone-missing',
          `channel ${index}: ${tone.hz} Hz at ${amplitude} (wanted ${tone.min} to ${tone.max ?? 'any'}), ` +
            `strongest ${channel.dominant?.hz} Hz at ${channel.dominant?.amplitude}`
        );
      }
    }
    if (wanted.maxRms !== undefined && !(channel.rms <= wanted.maxRms)) {
      channel.dominant ??= strongest(index);
      fail('channel-not-silent', `channel ${index}: RMS ${channel.rms} (wanted at most ${wanted.maxRms})`);
    }
    if (wanted.minRms !== undefined && !(channel.rms >= wanted.minRms)) {
      fail('channel-silent', `channel ${index}: RMS ${channel.rms} (wanted at least ${wanted.minRms})`);
    }
  });

  return problems;
}

// Every reason a measured window isn't a healthy capture. `expect.media`
// ({ rate }) asks for a playing, unmuted player at that rate; each entry of
// `expect.channels` can ask for tones ({ hz, min, max }) or near-silence
// ({ maxRms }). Tones need `read`, the one the window was measured from.
function captureProblems(m, expect = {}, read = null) {
  const problems = [];
  const fail = (code, message) => problems.push({ code, message });

  if (m.errors.length) fail('observer-error', m.errors.join('; '));
  if (m.contextCount === 0 || m.sampleRate === 0) fail('no-context', 'no audio context was observed');
  if (m.recorderError) fail('recorder-error', m.recorderError);
  if (!m.recorderReady) fail('recorder-not-ready', 'the recorder never started');
  if (m.states.some((state) => state !== 'running')) fail('not-running', `context states ${m.states.join(' -> ')}`);
  if (m.wallSeconds < 0.25) fail('window-too-short', `window of ${m.wallSeconds} s`);
  if (m.workletSampleRate !== m.sampleRate) {
    fail('sample-rate-mismatch', `recorder at ${m.workletSampleRate} Hz, context at ${m.sampleRate} Hz`);
  }
  const [low, high] = CLOCK_RATE_RANGE;
  if (!(m.contextRate >= low && m.contextRate <= high)) {
    fail('clock-stalled', `context clock advanced ${m.contextAdvance} s in ${m.wallSeconds} s`);
  }
  if (m.frames === 0) fail('no-frames', 'no frames were recorded');
  else if (!(m.recordedRate >= low && m.recordedRate <= high)) {
    fail('frames-stalled', `${m.frames} frames (${m.recordedSeconds} s) in ${m.wallSeconds} s`);
  }
  if (m.lostFrames !== 0 || m.overflowFrames !== 0) {
    fail('frames-lost', `${m.lostFrames} frames lost, ${m.overflowFrames} dropped by the recorder`);
  }
  if (m.contextFrameGaps !== 0) fail('context-gap', `${m.contextFrameGaps} skipped render blocks`);
  problems.push(...(m.frameLabels ?? []));
  if (m.contextFramesSpanned !== null && m.contextFramesSpanned !== m.frames) {
    fail('frame-mismatch', `${m.frames} frames recorded over ${m.contextFramesSpanned} context frames`);
  }
  if (m.nonStereoBlocks !== 0) fail('not-stereo', `${m.nonStereoBlocks} blocks without two channels`);
  if (m.emptyInputBlocks !== 0) fail('no-input', `${m.emptyInputBlocks} blocks with nothing connected`);
  const nonFinite = m.channels.reduce((sum, channel) => sum + channel.nonFinite, 0);
  if (nonFinite) fail('non-finite', `${nonFinite} samples are not finite`);
  if (!m.channels.some((channel) => channel.rms >= SIGNAL_FLOOR_RMS)) {
    fail('no-signal', `channel RMS ${m.channels.map((channel) => channel.rms).join(', ')}`);
  }

  const strongest = (index) => (m.frames ? dominantTone(decodeChannels(read)[index], m.sampleRate) : null);
  problems.push(...signalProblems(m.channels, expect, strongest));

  if (expect.media) {
    const media = m.media;
    if (!media) fail('no-media', 'no player on the page');
    else {
      if (media.paused || media.ended) fail('media-stopped', `paused ${media.paused}, ended ${media.ended}`);
      if (media.muted || !(media.volume > 0)) fail('media-muted', `muted ${media.muted}, volume ${media.volume}`);
      if (Math.abs(media.rate - expect.media.rate) > expect.media.rate * MEDIA_RATE_TOLERANCE) {
        fail('media-rate', `player advanced ${media.advance} s in ${m.wallSeconds} s (wanted rate ${expect.media.rate})`);
      }
    }
  }
  return problems;
}

// The problems that still leave a window's levels meaningful: silence, with
// or without anything connected, is a level like any other. Anything else
// (a failed clock or recorder, lost frames, samples that aren't numbers...)
// means the window's levels can't be trusted.
const LEVEL_PROBLEMS = ['no-signal', 'no-input'];

// Compares tone levels between two runs. `reference` and `compared` are
// { label, results }, with results[key] a list of measured windows, and
// `picks` lists [key, channel, hz]. A window that isn't valid data, on
// either side, makes the comparison invalid instead of a difference in
// level; `invalid` then says why and `rows` is null. A level more than
// `toleranceDb` apart, or missing on one side (silence), counts as affected.
function compareLevels(reference, compared, picks, toleranceDb = 1) {
  const invalid = [];
  for (const { label, results } of [reference, compared]) {
    for (const key of new Set(picks.map(([key]) => key))) {
      const list = results?.[key];
      if (!list?.length) {
        invalid.push(`${label} ${key}: no measurements`);
        continue;
      }
      list.forEach((m, index) => {
        const problems = captureProblems(m).filter((problem) => !LEVEL_PROBLEMS.includes(problem.code));
        if (problems.length) {
          invalid.push(`${label} ${key} window ${index + 1}: ${problems.map(({ code, message }) => `${code}: ${message}`).join('; ')}`);
        }
      });
    }
  }
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const level = ({ label, results }, key, channel, hz) => {
    const values = results[key].map((m) => m.channels[channel]?.tones.find((tone) => tone.expectedHz === hz)?.amplitude);
    if (values.every((value) => Number.isFinite(value) && value >= 0)) return median(values);
    invalid.push(`${label} ${key}: ${hz} Hz on channel ${channel} wasn't measured`);
    return null;
  };
  const rows = invalid.length
    ? null
    : picks.map(([key, channel, hz]) => {
        const before = level(reference, key, channel, hz);
        const after = level(compared, key, channel, hz);
        return {
          capture: key,
          channel,
          hz,
          [reference.label]: before,
          [compared.label]: after,
          differenceDb: before > 0 && after > 0 ? round(20 * Math.log10(after / before), 2) : null
        };
      });
  if (invalid.length) return { invalid, rows: null, affected: null };
  return {
    invalid,
    rows,
    affected: rows.some((row) => row.differenceDb === null || Math.abs(row.differenceDb) > toleranceDb)
  };
}

// Continuity across a recorded span (the audio regression suite, README.md
// in this folder).
//
// A click is a sample whose third difference, in either channel, is above
// CLICK_THRESHOLD. The third difference of a sine of amplitude A at f Hz is
// at most A * (2 * sin(pi * f / sampleRate)) ** 3, under 0.002 for every
// tone the suite plays (up to 990 Hz at 0.6, at 44.1 kHz). A step of size d
// in the waveform gives 2 * d, so 0.05 is a step of 0.025 (-32 dBFS). Where
// nothing was wrong, the largest measured was 0.017 (Chromium's own small
// glitch as a player changes speed); the defects the suite's controls put
// back clicked at 0.33 and more at the changes their controls check
// (README.md in this folder).
const CLICK_THRESHOLD = 0.05;
// Clicks closer together than this are one click.
const CLICK_MERGE_MS = 5;
// A silent stretch is a run of 5 ms blocks below SILENT_RMS in both channels.
const SILENCE_BLOCK_MS = 5;

function thirdDifference(samples, i) {
  return samples[i] - 3 * samples[i - 1] + 3 * samples[i - 2] - samples[i - 3];
}

// The clicks in a stereo recording, as { frame, peak, channel }, `frame`
// counted from the first sample.
function findClicks(left, right, sampleRate, threshold = CLICK_THRESHOLD) {
  const merge = Math.round((CLICK_MERGE_MS / 1000) * sampleRate);
  const clicks = [];
  for (let i = 3; i < left.length; i++) {
    let peak = 0;
    let channel = 0;
    for (const [index, samples] of [left, right].entries()) {
      const value = Math.abs(thirdDifference(samples, i));
      if (value > peak) {
        peak = value;
        channel = index;
      }
    }
    if (!(peak > threshold)) continue;
    const last = clicks[clicks.length - 1];
    if (last && i - last.lastFrame <= merge) {
      last.lastFrame = i;
      if (peak > last.peak) Object.assign(last, { peak, channel });
    } else {
      clicks.push({ frame: i, lastFrame: i, peak, channel });
    }
  }
  return clicks.map(({ frame, lastFrame, peak, channel }) => ({ frame, frames: lastFrame - frame + 1, peak: round(peak, 4), channel }));
}

// Runs of silent 5 ms blocks, as { frame, frames }.
function silentRuns(left, right, sampleRate) {
  const step = Math.max(1, Math.round((sampleRate * SILENCE_BLOCK_MS) / 1000));
  const runs = [];
  let current = null;
  for (let start = 0; start + step <= left.length; start += step) {
    let sumSquares = 0;
    for (let i = start; i < start + step; i++) sumSquares += Math.max(left[i] ** 2, right[i] ** 2) || 0;
    if (Math.sqrt(sumSquares / step) < SILENT_RMS) {
      if (current) current.frames += step;
      else runs.push((current = { frame: start, frames: step }));
    } else {
      current = null;
    }
  }
  return runs;
}

// RMS of each channel per `stepMs`, rounded, for the evidence.
function envelope(left, right, sampleRate, stepMs = 10) {
  const step = Math.max(1, Math.round((sampleRate * stepMs) / 1000));
  const out = [];
  for (let start = 0; start + step <= left.length; start += step) {
    out.push([left, right].map((samples) => round(channelStats(samples.subarray(start, start + step)).rms, 4)));
  }
  return out;
}

// measureWindow's per-channel numbers for a stretch of samples.
function measureChannels(left, right, sampleRate, tones = [[], []]) {
  return [left, right].map((samples, index) => ({
    ...channelStats(samples),
    tones: (tones[index] ?? []).map((hz) => ({ expectedHz: hz, ...toneNear(samples, sampleRate, hz) }))
  }));
}

function toneLists(expect) {
  return [0, 1].map((index) => (expect?.channels?.[index]?.tones ?? []).map((tone) => tone.hz));
}

// Whether the recorder's frame numbers can be trusted across recorded
// samples (`channels`, from recorder frame `fromFrame` to the `after`
// snapshot's next frame; from the recording's start, counting what came
// before `before`, when `fromFrame` is before it). Any frame number out of
// step that isn't a stale label (recorder-worklet.js) fails, as
// `frame-label-fault`. A stale label is taken as the frame expected only
// where the sound shows no sign of a repeated or missing block: across each
// stale run, from its first sample to 3 after it, no third difference may be
// above CLICK_THRESHOLD in either channel (`stale-label-discontinuity`;
// Chromium's own measured 0.000048, a block planted repeated or missing 0.19
// to 0.52), and the run's samples may not repeat the block before them
// (`stale-label-repeat`). Either means the recording, not the sound, can't
// be told apart, so both are measurement failures. A run the recorder
// hasn't seen catch up, or that can't be checked, is `stale-label-unverified`.
// `settled` is a later snapshot, taken so a run near the end has caught up.
// `fromRecordingStart` says the span starts with the recording, so what
// happened before `before` counts too; by default, a span whose first frame
// was recorded before `before` does. With a recording delay
// (capture-observer.js), a span that starts at the context's first frame
// can begin after `before`, past the delay's silence, so it is said.
function frameLabelProblems(before, after, channels, fromFrame, settled = after, { fromRecordingStart: told } = {}) {
  const problems = [];
  const fail = (code, message) => problems.push({ code, message });
  const start = before.recorder ?? {};
  const recorder = after.recorder ?? {};
  const later = settled?.recorder ?? recorder;
  const fromRecordingStart = told ?? fromFrame < (start.nextFrame ?? 0);
  const since = (key) => (recorder[key] ?? 0) - (fromRecordingStart ? 0 : start[key] ?? 0);
  const faults = since('frameLabelFaults');
  if (faults) {
    fail('frame-label-fault', `${faults} blocks with a frame number out of step, not a stale label (first logged: ${JSON.stringify((recorder.faultLog ?? []).slice(0, 3))})`);
  }
  const runs = since('staleRuns');
  if (!runs) return problems;
  const endFrame = recorder.nextFrame ?? 0;
  const logged = (later.staleLog ?? []).filter((run) => run.recorderFrame >= fromFrame && run.recorderFrame < endFrame);
  // A span that starts with the recording counts the runs before its first
  // frame too. Those can only be in the silence a recording delay starts
  // with (capture-observer.js), which has no sound to check, and a run
  // there that didn't catch up is a fault already.
  const earlier = fromRecordingStart ? (later.staleLog ?? []).filter((run) => run.recorderFrame < fromFrame).length : 0;
  if (logged.length + earlier !== runs) fail('stale-label-unverified', `${runs} stale runs in the span, but ${logged.length + earlier} still logged`);
  const [left, right] = channels;
  for (const run of logged) {
    const at = `stale run of ${run.blocks} at recorder frame ${run.recorderFrame} (raw ${run.contextFrame}, expected ${run.expected})`;
    if (run.recovered === false) {
      fail('frame-label-fault', `${at} didn't catch up (next raw ${run.recoveredContextFrame})`);
      continue;
    }
    if (run.recovered !== true) {
      fail('stale-label-unverified', `${at} hadn't caught up when the span was read`);
      continue;
    }
    const index = run.recorderFrame - fromFrame;
    const end = index + run.frames;
    if (index < 3 || end + 3 > left.length) {
      fail('stale-label-unverified', `${at} is too close to the span's edge to check its sound`);
      continue;
    }
    let peak = 0;
    for (let i = index; i < end + 3; i++) {
      peak = Math.max(peak, Math.abs(thirdDifference(left, i)), Math.abs(thirdDifference(right, i)));
    }
    run.peak = round(peak, 6);
    if (!(peak <= CLICK_THRESHOLD)) {
      fail('stale-label-discontinuity', `${at}: third difference ${round(peak, 4)} across it, so it may be a repeated or missing block`);
      continue;
    }
    if (index >= run.frames) {
      const same = (samples) => samples.subarray(index, end).every((value, i) => value === samples[index - run.frames + i]);
      const sounding = (samples) => samples.subarray(index, end).some((value) => value !== 0);
      if (same(left) && same(right) && (sounding(left) || sounding(right))) {
        fail('stale-label-repeat', `${at}: its samples repeat the block before it`);
      }
    }
  }
  return problems;
}

// How far before the last frame the page had received a mark may fall.
// A mark reads the context's clock; the recorded frames reach the page
// after they are played, so a mark falls after them, and in every recorded
// span so far no more than 128 frames before (Firefox's clock, read by a
// page, can run a little behind). One batch is allowed.
const MARK_SLACK_FRAMES = 2048;

// Whether marks (capture-observer.js's mark()) map to the recording as they
// should: each falls no earlier than MARK_SLACK_FRAMES before the frames the
// page already had, and no mark before the one taken ahead of it. Otherwise
// the context's clock and the recorder disagree about where an action
// happened (`mark-out-of-step`), a measurement failure. With a recording
// delay of `delayFrames` (capture-observer.js), the sound made at a mark is
// recorded that many frames later, so a mark falls that much further on.
function markProblems(marks, delayFrames = 0) {
  const problems = [];
  let previous = null;
  for (const mark of marks) {
    if (mark.recorderFrame === null || mark.recorderFrame === undefined) continue;
    const due = mark.nextFrame + delayFrames;
    if (mark.recorderFrame < due - MARK_SLACK_FRAMES) {
      problems.push({
        code: 'mark-out-of-step',
        message: `${mark.label}: at recorder frame ${mark.recorderFrame}, ${due - mark.recorderFrame} frames before the ${mark.nextFrame} already recorded` + (delayFrames ? ` and the ${delayFrames}-frame delay` : '')
      });
    }
    if (previous && mark.recorderFrame < previous.recorderFrame) {
      problems.push({ code: 'mark-out-of-step', message: `${mark.label}: at recorder frame ${mark.recorderFrame}, before "${previous.label}" at ${previous.recorderFrame}` });
    }
    previous = mark;
  }
  return problems;
}

// The wall-clock time (performance.now() in the page) at which the sound
// recorded at `recorderFrame` was made, from a snapshot: its context time
// and wall time, read together, and the recorder's mapping (frameOffset).
function soundWallMs(snapshot, recorderFrame) {
  const { context, recorder, wallMs } = snapshot;
  const madeAt = (recorderFrame + recorder.frameOffset) / context.sampleRate;
  return wallMs - (context.currentTime - madeAt) * 1000;
}

// The events of a page's log (`events`, read from the document with time
// origin `origin`) that weren't in the read before (`last`, the `read` this
// returned then): the log only grows within a document, and a reload starts
// it again. Counted, not timed, since two events can share a time.
function unreadEvents(last, { events, origin }) {
  const seen = last?.origin === origin ? last.count : 0;
  return { unread: events.slice(seen), read: { origin, count: events.length } };
}

// The player's pauses that may have interrupted a span from outside the
// check: every pause in `events`, the page's player events the span before
// it on the page didn't read (all of them, since the page opened, if none
// did), except those during one of the check's own `actions` (from its
// first mark to 100 ms after its last). Neither end is worked out from the
// clocks, which can't bound where the span's sound began closely enough (a
// page clock can lag the sound further than the marks show, and two events
// can share a time): so a pause that touched the recording is never missed,
// and one between two spans, or one whose event came late, can make a
// recording invalid that it didn't touch.
function outsidePauses({ events, actions = [], marks = [] }) {
  const byAction = (atMs) =>
    actions.some((action) => {
      const before = marks.find((mark) => mark.label === `${action.label}: before`);
      const done = marks.find((mark) => mark.label === `${action.label}: after`);
      return before && done ? atMs >= before.wallMs && atMs <= done.wallMs + 100 : false;
    });
  return events.filter((event) => event.type === 'pause' && !byAction(event.atMs));
}

// The observer's errors that none of `snapshots` holds, as a problem.
// `lists` are reads of the observer's errors made after those snapshots: a
// span's recording is read after its end snapshot, the snapshot taken once
// that has settled stands in for the end when no batch follows it, and the
// span's evidence is read after both. So the errors are read once more, as
// the last thing a span asks the page (regression.js).
function lateObserverErrors(snapshots, lists) {
  const told = new Set(snapshots.flatMap((snapshot) => snapshot?.errors ?? []));
  const late = [...new Set(lists.flatMap((list) => list ?? []))].filter((error) => !told.has(error));
  return late.length ? [{ code: 'observer-error', message: late.join('; ') }] : [];
}

// Whether a span of recorded samples is valid data: what captureProblems
// checks of a window's clock and recorder, between the page snapshots
// `before` and `after`, plus that the frames recorded before `before` from
// `fromFrame` on (a span that starts with the recording) lost nothing
// either, that the context frame each batch began at stayed in step with
// the recorder's own count (offsetChanges), and that its frame numbers can
// be trusted (frameLabelProblems, with `settled`). `channels` are the
// decoded samples from `fromFrame` to the after snapshot's next frame.
// `fromRecordingStart` is as for frameLabelProblems.
function spanHealth(before, after, channels, fromFrame, settled = after, { fromRecordingStart: told } = {}) {
  const fromRecordingStart = told ?? fromFrame < (before.recorder?.nextFrame ?? 0);
  const problems = [];
  const fail = (code, message) => problems.push({ code, message });
  const recorder = after.recorder ?? {};
  const start = before.recorder ?? {};
  // The observer's errors in either snapshot: one recorded after `after`,
  // while the recording was read, is in `settled` alone. Later ones are
  // lateObserverErrors' to find.
  const errors = [...new Set([...(after.errors ?? []), ...(settled.errors ?? [])])];
  if (errors.length) fail('observer-error', errors.join('; '));
  if (!after.context) fail('no-context', 'no audio context was observed');
  if (recorder.error) fail('recorder-error', recorder.error);
  if (!recorder.ready) fail('recorder-not-ready', 'the recorder never started');
  const states = [before.context?.state, after.context?.state];
  if (states.some((state) => state !== 'running')) fail('not-running', `context states ${states.join(' -> ')}`);
  const sampleRate = after.context?.sampleRate ?? 0;
  if (recorder.workletSampleRate !== sampleRate) {
    fail('sample-rate-mismatch', `recorder at ${recorder.workletSampleRate} Hz, context at ${sampleRate} Hz`);
  }
  const wallSeconds = (after.wallMs - before.wallMs) / 1000;
  const [low, high] = CLOCK_RATE_RANGE;
  const contextRate = wallSeconds > 0 ? ((after.context?.currentTime ?? 0) - (before.context?.currentTime ?? 0)) / wallSeconds : 0;
  if (!(contextRate >= low && contextRate <= high)) fail('clock-stalled', `context clock ran at ${round(contextRate, 3)} times the wall clock`);
  const frames = (recorder.nextFrame ?? 0) - (start.nextFrame ?? 0);
  const recordedRate = wallSeconds > 0 && sampleRate ? frames / sampleRate / wallSeconds : 0;
  if (!(recordedRate >= low && recordedRate <= high)) fail('frames-stalled', `${frames} frames in ${round(wallSeconds, 3)} s`);
  const counted = ['lostFrames', 'overflowFrames', 'contextFrameGaps', 'offsetChanges', 'nonStereoBlocks'];
  for (const key of counted) {
    const during = difference(recorder, start, key);
    const earlier = fromRecordingStart ? start[key] ?? 0 : 0;
    if (during !== 0 || earlier !== 0) {
      const code = { lostFrames: 'frames-lost', overflowFrames: 'frames-lost', contextFrameGaps: 'context-gap', offsetChanges: 'context-gap', nonStereoBlocks: 'not-stereo' }[key];
      fail(code, `${key}: ${during} during the span${earlier ? `, ${earlier} before it` : ''}`);
    }
  }
  const batchEnd = (r) => (r.lastBatch ? r.lastBatch.contextFrame + r.lastBatch.frames : null);
  if (batchEnd(recorder) !== null && batchEnd(start) !== null && batchEnd(recorder) - batchEnd(start) !== frames) {
    fail('frame-mismatch', `${frames} frames recorded over ${batchEnd(recorder) - batchEnd(start)} context frames`);
  }
  const expected = (recorder.nextFrame ?? 0) - fromFrame;
  if (channels[0].length !== expected || channels[1].length !== expected) {
    fail('frame-mismatch', `read ${channels[0].length} frames, wanted ${expected}`);
  }
  const nonFinite = channels.reduce((sum, samples) => sum + channelStats(samples).nonFinite, 0);
  if (nonFinite) fail('non-finite', `${nonFinite} samples are not finite`);
  else if (channels[0].length === expected && channels[1].length === expected) problems.push(...frameLabelProblems(before, after, channels, fromFrame, settled, { fromRecordingStart }));
  return problems;
}

// Checks a recorded span against what its actions may do. Frames are the
// recorder's own; `fromFrame` is the first sample's.
//
// `actions` are what the test did, in order: { label, startFrame, endFrame,
// allow }. startFrame is a mark taken just before the action: nothing the
// action causes can be heard earlier. endFrame is a mark taken once it was
// done. A click or silent stretch counts as the action's if it starts
// between startFrame and `allow.windowMs` after endFrame. The action may
// then cause silence of up to `allow.silenceMs` (a fade the engine makes on
// purpose, or the player stopping) and, only with `allow.clicks`, clicks
// (the page stopping a tone mid-wave, as a seek does). Anything else is a
// problem, `click` or `gap`. `allow.fromRecordingStart` marks an action
// that began before the recorder could (an audio context the action
// itself creates): its sound must start after the recording does
// (`onset-not-observed` otherwise), so nothing of it went unheard.
//
// Every other action needs `preRollMs` recorded before it, so the recorder
// was running and every frame was there before the transition began.
//
// `segments` are steady stretches between actions: { label, fromFrame,
// toFrame, expect }, checked like a window (signalProblems).
function analyzeSpan({ sampleRate, fromFrame, left, right, actions = [], segments = [], preRollMs = 100, clickThreshold = CLICK_THRESHOLD }) {
  const problems = [];
  const fail = (code, message) => problems.push({ code, message });
  const toMs = (frames) => round((frames / sampleRate) * 1000, 1);
  const toFrame = (index) => fromFrame + index;
  const length = left.length;
  const endFrame = fromFrame + length;

  for (const action of actions) {
    const inside = (frame) => frame >= fromFrame && frame <= endFrame;
    if (!inside(action.startFrame) || !inside(action.endFrame)) {
      fail('not-covered', `${action.label}: frames ${action.startFrame} to ${action.endFrame} aren't all in the recording (${fromFrame} to ${endFrame})`);
    } else if (!action.allow?.fromRecordingStart && action.startFrame - fromFrame < (preRollMs / 1000) * sampleRate) {
      fail('not-covered', `${action.label}: only ${toMs(action.startFrame - fromFrame)} ms recorded before it (wanted ${preRollMs})`);
    }
    if (action.allow?.fromRecordingStart) {
      const block = Math.round((sampleRate * SILENCE_BLOCK_MS) / 1000);
      const first = channelStats(left.subarray(0, block)).rms + channelStats(right.subarray(0, block)).rms;
      if (!(first < SILENT_RMS)) {
        fail('onset-not-observed', `${action.label}: the recording begins with sound (RMS ${round(first, 5)}), so its start wasn't recorded`);
      }
    }
  }

  const owner = (frame) =>
    actions.find((action) => {
      const windowFrames = ((action.allow?.windowMs ?? 300) / 1000) * sampleRate;
      const start = action.allow?.fromRecordingStart ? fromFrame : action.startFrame;
      return frame >= start && frame <= action.endFrame + windowFrames;
    }) ?? null;

  const clicks = findClicks(left, right, sampleRate, clickThreshold).map((click) => {
    const frame = toFrame(click.frame);
    const action = owner(frame);
    const allowed = Boolean(action?.allow?.clicks);
    if (!allowed) {
      fail('click', `click of ${click.peak} at ${toMs(frame - fromFrame)} ms (channel ${click.channel})${action ? `, during ${action.label}` : ''}`);
    }
    return { ...click, frame, atMs: toMs(frame - fromFrame), action: action?.label ?? null, allowed };
  });

  // The largest third difference where no action may click, to show how far
  // below CLICK_THRESHOLD the sound stayed.
  const clickFree = (index) => !owner(toFrame(index))?.allow?.clicks;
  let quietPeak = 0;
  for (let i = 3; i < length; i++) {
    const value = Math.max(Math.abs(thirdDifference(left, i)), Math.abs(thirdDifference(right, i)));
    if (value > quietPeak && clickFree(i)) quietPeak = value;
  }

  const silences = silentRuns(left, right, sampleRate).map((run) => {
    const frame = toFrame(run.frame);
    const durationMs = toMs(run.frames);
    const action = owner(frame);
    const allowedMs = action?.allow?.silenceMs ?? 0;
    const allowed = durationMs <= allowedMs;
    if (!allowed) {
      fail('gap', `${durationMs} ms of silence at ${toMs(frame - fromFrame)} ms` + (action ? `, during ${action.label} (allowed ${allowedMs} ms)` : ', outside any action'));
    }
    return { frame, atMs: toMs(frame - fromFrame), durationMs, action: action?.label ?? null, allowedMs, allowed };
  });

  const measured = segments.map((segment) => {
    const from = Math.max(0, segment.fromFrame - fromFrame);
    const to = Math.min(length, segment.toFrame - fromFrame);
    if (!(to - from >= 0.2 * sampleRate)) {
      fail('not-covered', `${segment.label}: only ${toMs(Math.max(0, to - from))} ms of steady sound recorded`);
      return { label: segment.label, fromMs: toMs(from), toMs: toMs(to), channels: null, problems: [] };
    }
    const steady = [left.subarray(from, to), right.subarray(from, to)];
    const channels = measureChannels(...steady, sampleRate, toneLists(segment.expect));
    const found = signalProblems(channels, segment.expect, (index) => dominantTone(steady[index], sampleRate));
    for (const problem of found) fail(problem.code, `${segment.label}: ${problem.message}`);
    return { label: segment.label, fromMs: toMs(from), toMs: toMs(to), channels, problems: found };
  });

  return { sampleRate, fromFrame, frames: length, clickThreshold, quietPeak: round(quietPeak, 5), clicks, silences, segments: measured, problems };
}

// The sine at `hz` that best fits `samples` (least squares, its phase
// free): its amplitude, and the RMS of what is left once it is taken away.
// Exact for a steady tone at `hz`, over any length.
function fitTone(samples, sampleRate, hz) {
  const step = (2 * Math.PI * hz) / sampleRate;
  let ss = 0;
  let cc = 0;
  let sc = 0;
  let ys = 0;
  let yc = 0;
  let yy = 0;
  for (let i = 0; i < samples.length; i++) {
    const sin = Math.sin(step * i);
    const cos = Math.cos(step * i);
    const y = samples[i];
    ss += sin * sin;
    cc += cos * cos;
    sc += sin * cos;
    ys += y * sin;
    yc += y * cos;
    yy += y * y;
  }
  const determinant = ss * cc - sc * sc;
  if (!(samples.length > 2 && determinant > 0)) return { amplitude: 0, residualRms: Math.sqrt(yy / Math.max(1, samples.length)) };
  const a = (ys * cc - yc * sc) / determinant;
  const b = (yc * ss - ys * sc) / determinant;
  const residual = Math.max(0, yy - (a * ys + b * yc));
  return { amplitude: Math.sqrt(a * a + b * b), residualRms: Math.sqrt(residual / samples.length) };
}

// The unchanged sound, block by block: each channel's own tone within
// DRY_LEVEL_TOLERANCE of its level (0.24 to 0.26 for the song's 0.25, as a
// steady stretch of the song itself is checked), with less than
// DRY_RESIDUAL_RMS (-46 dBFS, 3% of the tone) of anything else.
const DRY_LEVEL_TOLERANCE = 0.01;
const DRY_RESIDUAL_RMS = 0.005;
const DRY_BLOCK_MS = 10;

// When the unchanged sound came back after an action that should restore
// it: the first DRY_BLOCK_MS block, counted from the action's first mark
// (`startFrame`), from which every block up to `toFrame` has, in both
// channels, the song's own tone (`dry`: [{ hz, amplitude }] per channel) at
// its exact level and nothing else. Partial or late restoration, the wrong
// tone or the wrong channel never count. `energyOnsetMs` is when the right
// channel first carried sound for good (RMS 0.1 or more in every block),
// kept only to show how much later the exact sound was back; it isn't
// restoration. Frames are the recorder's, `fromFrame` the first sample's.
function dryRestoration({ left, right, sampleRate, fromFrame, startFrame, toFrame, dry }) {
  const step = Math.round((sampleRate * DRY_BLOCK_MS) / 1000);
  const start = startFrame - fromFrame;
  const end = Math.min(left.length, toFrame - fromFrame);
  const toMs = (index) => Math.round(((index - start) / sampleRate) * 1000);
  let restored = null;
  let energy = null;
  let lastMiss = null;
  const after = dry.map(() => ({ minAmplitude: Infinity, maxAmplitude: 0, maxResidualRms: 0 }));
  for (let block = start; block + step <= end; block += step) {
    const fits = [left, right].map((samples, channel) => fitTone(samples.subarray(block, block + step), sampleRate, dry[channel].hz));
    const ok = fits.every(
      (fit, channel) =>
        Math.abs(fit.amplitude - dry[channel].amplitude) <= DRY_LEVEL_TOLERANCE && fit.residualRms < DRY_RESIDUAL_RMS
    );
    if (!ok) {
      restored = null;
      lastMiss = { atMs: toMs(block), channels: fits.map((fit) => ({ amplitude: round(fit.amplitude, 4), residualRms: round(fit.residualRms, 4) })) };
      for (const summary of after) Object.assign(summary, { minAmplitude: Infinity, maxAmplitude: 0, maxResidualRms: 0 });
    } else {
      if (restored === null) restored = block;
      fits.forEach((fit, channel) => {
        const summary = after[channel];
        summary.minAmplitude = Math.min(summary.minAmplitude, fit.amplitude);
        summary.maxAmplitude = Math.max(summary.maxAmplitude, fit.amplitude);
        summary.maxResidualRms = Math.max(summary.maxResidualRms, fit.residualRms);
      });
    }
    const rms = channelStats(right.subarray(block, block + step)).rms;
    if (!(rms >= 0.1)) energy = null;
    else if (energy === null) energy = block;
  }
  return {
    restoredAfterMs: restored === null ? null : toMs(restored),
    energyOnsetMs: energy === null ? null : toMs(energy),
    checkedToMs: toMs(end),
    lastMiss,
    afterRestored:
      restored === null
        ? null
        : after.map((summary) => ({
            minAmplitude: round(summary.minAmplitude, 4),
            maxAmplitude: round(summary.maxAmplitude, 4),
            maxResidualRms: round(summary.maxResidualRms, 5)
          }))
  };
}

function assertHealthyCapture(m, expect, read) {
  const problems = captureProblems(m, expect, read);
  if (problems.length) {
    const error = new Error(`unhealthy capture: ${problems.map(({ code, message }) => `${code}: ${message}`).join('; ')}`);
    error.problems = problems;
    throw error;
  }
}

// An angle brought into -pi to pi.
const wrapAngle = (angle) => Math.atan2(Math.sin(angle), Math.cos(angle));

// The phase of the tone at `omega` (radians per sample) in `length` samples
// from `from`, with a Hann window, so a window that doesn't hold a whole
// number of the tone's periods gives no ripple.
function hannPhaseOf(samples, from, length, omega) {
  let re = 0;
  let im = 0;
  for (let i = 0; i < length; i++) {
    const n = from + i;
    const weight = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
    re += weight * samples[n] * Math.cos(omega * n);
    im -= weight * samples[n] * Math.sin(omega * n);
  }
  return Math.atan2(im, re);
}

// The cosine and sine of `omega` (radians per sample) times each sample's
// number, for at least `length` samples. The windows a phase is read in
// overlap, and every recording holds the same few tones, so each value is
// worked out once and kept. Only the tones used last are kept: a second of
// one takes 768 KB at 48 kHz.
const waves = new Map();
const KEPT_WAVES = 8;
function wave(omega, length) {
  let kept = waves.get(omega);
  waves.delete(omega);
  if (!kept || kept.cos.length < length) {
    // With room to spare, so windows further on don't each start it again.
    const size = Math.ceil(length * 1.5);
    const cos = new Float64Array(size);
    const sin = new Float64Array(size);
    for (let n = 0; n < size; n++) {
      cos[n] = Math.cos(omega * n);
      sin[n] = Math.sin(omega * n);
    }
    kept = { cos, sin };
  }
  waves.set(omega, kept);
  if (waves.size > KEPT_WAVES) waves.delete(waves.keys().next().value);
  return kept;
}

// The sum over a window of weight * a * b, `a` and `b` read from `from` on.
function weightedSum(window, a, b, from) {
  let sum = 0;
  for (let i = 0; i < window.length; i++) sum += window[i] * a[from + i] * b[from + i];
  return sum;
}

// The sums jointPhaseOf needs of the tones with each other, by window. They
// don't depend on the sound, and every recording is read in the same
// windows, so they are worked out once and kept.
const toneSums = new Map();

// The phase of the first of the tones at `omegas` in `length` samples from
// `from`: a least-squares fit of all of them at once, each sample weighted
// by a Hann window as in hannPhaseOf, so the others don't leak into it.
function jointPhaseOf(samples, from, length, omegas) {
  const size = omegas.length * 2;
  const window = hann(length);
  const basis = omegas.map((omega) => wave(omega, from + length)).flatMap(({ cos, sin }) => [cos, sin]);
  const key = `${from} ${length} ${omegas}`;
  if (!toneSums.has(key)) toneSums.set(key, basis.map((row) => basis.map((column) => weightedSum(window, row, column, from))));
  const matrix = toneSums.get(key).map((sums, row) => [...sums, weightedSum(window, basis[row], samples, from)]);
  // Gaussian elimination with partial pivoting.
  for (let column = 0; column < size; column++) {
    let pivot = column;
    for (let row = column + 1; row < size; row++) if (Math.abs(matrix[row][column]) > Math.abs(matrix[pivot][column])) pivot = row;
    [matrix[column], matrix[pivot]] = [matrix[pivot], matrix[column]];
    for (let row = 0; row < size; row++) {
      if (row === column) continue;
      const factor = matrix[row][column] / matrix[column][column];
      for (let k = column; k <= size; k++) matrix[row][k] -= factor * matrix[column][k];
    }
  }
  const cosine = matrix[0][size] / matrix[0][0];
  const sine = matrix[1][size] / matrix[1][1];
  // The tone is A cos(omega n + phase) = A cos(phase) cos(omega n) - A sin(phase) sin(omega n).
  return Math.atan2(-sine, cosine);
}

// Every place the tone's phase moves by `minSamples` or more, as
// { ms, samples }, from half a second in (phaseTrack's `fromMs`): the phase
// of each 20 ms is taken
// every 10 ms (with a Hann window) against the tone's frequency fitted over
// the whole span, and a
// move is the median of the 5 windows after a point against the 5 before
// it. A window with any quarter of it without the tone (in or at the edge
// of a gap) is left out. A move needs 5 windows of the tone on each side, so
// the first half second, the last 50 ms and about 50 ms on either side of a
// gap aren't looked at; moves within 50 ms of each other count as one.
// `others` are the other tones the samples hold: each window's phase is
// then fitted to all of them at once, so a tone near `hz` doesn't leak into
// it (with two tones 176 Hz apart, that leak alone moved the phase by a
// quarter of a sample every 250 ms).
function slipsIn(samples, sampleRate, hz, minSamples = 0.25, { others = [] } = {}) {
  return slipsOnTrack(phaseTrack(samples, sampleRate, hz, others), sampleRate, minSamples);
}

// The tone's phase every 10 ms from `fromMs` in (half a second unless
// given), as slipsIn reads it: `residual`, each window's phase less the
// tone's steady drift, in radians, unwrapped, and `omega`, the tone's
// frequency in radians per sample. Null with fewer than 12 windows of the
// tone.
function phaseTrack(samples, sampleRate, hz, others = [], fromMs = 500) {
  const window = Math.round(sampleRate * 0.02);
  const hop = Math.round(sampleRate * 0.01);
  const omega0 = (2 * Math.PI * hz) / sampleRate;
  const points = [];
  for (let from = Math.round((sampleRate * fromMs) / 1000); from + window <= samples.length; from += hop) {
    const quarter = Math.floor(window / 4);
    let quiet = false;
    for (let part = 0; part < 4 && !quiet; part++) {
      let energy = 0;
      for (let n = from + part * quarter; n < from + (part + 1) * quarter; n++) energy += samples[n] * samples[n];
      quiet = Math.sqrt(energy / quarter) < 0.05;
    }
    if (quiet) continue;
    const phase = others.length
      ? jointPhaseOf(samples, from, window, [omega0, ...others.map((other) => (2 * Math.PI * other) / sampleRate)])
      : hannPhaseOf(samples, from, window, omega0);
    points.push({ from, phase });
  }
  if (points.length < 12) return null;
  // The drift of the phase from window to window is the tone's frequency
  // above `hz`; the median ignores the windows across a move.
  const slopes = [];
  for (let k = 1; k < points.length; k++) {
    slopes.push(wrapAngle(points[k].phase - points[k - 1].phase) / (points[k].from - points[k - 1].from));
  }
  const slope = slopes.sort((a, b) => a - b)[Math.floor(slopes.length / 2)];
  const omega = omega0 + slope;
  let unwrapped = 0;
  const residual = points.map((point, k) => {
    if (k > 0) unwrapped += wrapAngle(point.phase - points[k - 1].phase - slope * (point.from - points[k - 1].from));
    return { from: point.from, value: unwrapped };
  });
  return { residual, omega, window, hop };
}

const medianOf = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// slipsIn's moves on a phaseTrack.
function slipsOnTrack(track, sampleRate, minSamples) {
  if (!track) return [];
  const { residual, omega, hop } = track;
  const median = medianOf;
  const moves = [];
  for (let k = 5; k + 5 <= residual.length; k++) {
    const before = median(residual.slice(k - 5, k).map(({ value }) => value));
    const after = median(residual.slice(k, k + 5).map(({ value }) => value));
    const moved = -(after - before) / omega;
    if (Math.abs(moved) >= minSamples) moves.push({ k, frame: residual[k].from, samples: moved });
  }
  // Neighboring windows see the same move: moves that follow each other
  // within 50 ms of the song (not of the windows kept, which skip gaps) are
  // one, and the largest of them is kept.
  const slips = [];
  let previous = null;
  for (const move of moves) {
    const last = slips.at(-1);
    if (last && move.frame - previous.frame <= 5 * hop) {
      if (Math.abs(move.samples) > Math.abs(last.samples)) Object.assign(last, move);
    } else {
      slips.push({ ...move });
    }
    previous = move;
  }
  return slips.map(({ frame, samples }) => ({
    ms: Math.round((frame / sampleRate) * 1000),
    samples: Math.round(samples * 100) / 100
  }));
}

// Firefox's late frame (README.md in this folder, "Limits"): 2 to 4 seconds
// after a player that is already playing is routed into a graph, Firefox
// puts a frame of silence into the song, and the song goes on a frame late.
// A recording begins when the graph's output starts, which a slow output
// device puts up to 1.8 seconds after the routing, so the frame can be
// anywhere from the recording's start on.
// In the recording that is one slip of the tones' phase, later by one frame
// of the song at the player's speed: 1.25 samples at 0.8x, for a 48 kHz song
// in a 48 kHz context. Each slip has been within LATE_FRAME_TOLERANCE of
// that so far (1.13 to 1.30 samples).
const LATE_FRAME_TOLERANCE = 0.2;
// slipsIn reports a slip at the start of the window it was found at, which
// puts the change from about 10 ms before that to 20 ms after. That isn't
// exact: a window across the change can measure slightly past it, and an
// earlier window then wins by a hair (by 1 ms, in a made-up recording).
const SLIP_PLACE_MS = [-10, 20];
// The whole move across an event is measured between the windows up to this
// long before it and after it, clear of it by NET_CLEAR_MS, so two slips
// close enough to be found as one are measured as both.
const NET_REACH_MS = 200;
const NET_CLEAR_MS = 10;

// How far the tone's phase moved, in samples, from the windows before
// `fromMs` to those after `toMs` (NET_REACH_MS each side), or null without
// five windows on each side.
function netMove(track, sampleRate, fromMs, toMs) {
  if (!track) return null;
  const at = (ms) => (ms / 1000) * sampleRate;
  const before = track.residual.filter(
    (point) => point.from + track.window <= at(fromMs - NET_CLEAR_MS) && point.from >= at(fromMs - NET_CLEAR_MS - NET_REACH_MS)
  );
  const after = track.residual.filter((point) => point.from >= at(toMs + NET_CLEAR_MS) && point.from <= at(toMs + NET_CLEAR_MS + NET_REACH_MS));
  if (before.length < 5 || after.length < 5) return null;
  const moved = medianOf(after.map((point) => point.value)) - medianOf(before.map((point) => point.value));
  return Math.round((-moved / track.omega) * 100) / 100;
}

// The slips of a recording's tones, as events: the slips of every tone of
// `tones` (a list of frequencies for each channel) within 50 ms of each
// other are one, placed where every tone's slip puts it (fromMs to toMs).
// With `lateFrame` ({ samples, fromMs, toMs }), the first event that is
// Firefox's late frame is marked `lateFrame`: every tone of `tones` slipped,
// each later by about `samples`, both as found and across the whole event
// (`net`, so two slips found as one don't pass), placed within fromMs to
// toMs. `scanFromMs` is where the scan starts (phaseTrack's `fromMs`): a
// slip can be found from 50 ms after the tones' first window, and taken as
// the late frame from about 90 ms after it, where `net` has its five
// windows before the slip.
function phaseSlips({ left, right, sampleRate, tones, lateFrame = null, scanFromMs = 500 }) {
  const found = [];
  const tracks = [];
  [left, right].forEach((samples, channel) => {
    const list = tones[channel] ?? [];
    for (const hz of list) {
      const others = list.filter((other) => other !== hz);
      const track = phaseTrack(samples, sampleRate, hz, others, scanFromMs);
      tracks.push({ channel, hz, track });
      for (const slip of slipsOnTrack(track, sampleRate, 0.25)) found.push({ channel, hz, ...slip });
    }
  });
  found.sort((a, b) => a.ms - b.ms);
  const events = [];
  for (const slip of found) {
    const last = events.at(-1);
    if (last && slip.ms - last.slips.at(-1).ms <= 50) last.slips.push(slip);
    else events.push({ slips: [slip] });
  }
  let seen = false;
  for (const event of events) {
    event.fromMs = Math.max(...event.slips.map((slip) => slip.ms + SLIP_PLACE_MS[0]));
    event.toMs = Math.min(...event.slips.map((slip) => slip.ms + SLIP_PLACE_MS[1]));
    event.net = tracks.map(({ channel, hz, track }) => ({ channel, hz, samples: netMove(track, sampleRate, event.fromMs, event.toMs) }));
    const near = (value) => value !== null && Math.abs(value - lateFrame.samples) <= LATE_FRAME_TOLERANCE;
    event.lateFrame =
      Boolean(lateFrame) &&
      !seen &&
      event.fromMs <= event.toMs &&
      event.fromMs >= lateFrame.fromMs &&
      event.toMs <= lateFrame.toMs &&
      tracks.every(({ channel, hz }) => event.slips.some((slip) => slip.channel === channel && slip.hz === hz)) &&
      event.slips.every((slip) => near(slip.samples)) &&
      event.net.every((move) => near(move.samples));
    if (event.lateFrame) seen = true;
  }
  return events;
}

// Firefox's late frame where the song itself is heard, unchanged: one frame
// of exactly 0 in both channels, put in between two frames of the song. With
// it taken out, the song around it is as smooth as any of it: its largest
// third difference stays under UNBROKEN (0.0002 at the suite's tones, where a
// click is over 0.05), and it is heard on both sides. A frame that is
// silenced, and not put in, leaves a gap in the song when it is taken out.
// Gives the frame's index, or null.
const UNBROKEN = 0.001;
const UNBROKEN_REACH = 24;
const HEARD = 0.05;
function emptyFrameAt(left, right, click) {
  // Each third difference looks back three frames, so the frame alone makes a
  // click of four at most. A longer one has something else in it.
  if (click.frames > 4) return null;
  for (let at = Math.max(UNBROKEN_REACH, click.frame - 3); at <= click.frame && at + UNBROKEN_REACH < left.length; at++) {
    if (left[at] !== 0 || right[at] !== 0) continue;
    const heard = [at - UNBROKEN_REACH, at + 1].every((from) =>
      [left, right].some((samples) => samples.subarray(from, from + UNBROKEN_REACH).some((value) => Math.abs(value) > HEARD))
    );
    if (!heard) continue;
    const unbroken = [left, right].every((samples) => {
      const around = withoutFrame(samples.subarray(at - UNBROKEN_REACH, at + UNBROKEN_REACH + 1), UNBROKEN_REACH);
      return around.every((value, i) => i < 3 || Math.abs(thirdDifference(around, i)) < UNBROKEN);
    });
    if (unbroken) return at;
  }
  return null;
}

function withoutFrame(samples, at) {
  const rest = new Float32Array(samples.length - 1);
  rest.set(samples.subarray(0, at));
  rest.set(samples.subarray(at + 1), at);
  return rest;
}

// The same frame heard through the effect, which smooths it: every tone of
// `tones` slips by `samples` at the click and nowhere near it (phaseSlips).
// `from` and `to` are the stretch around the click in which nothing else
// changes, looked at up to SLIP_REACH_MS either side.
const SLIP_REACH_MS = 300;
function slipsAsLateFrame({ left, right, sampleRate, click, tones, samples, from, to, slackMs = 5 }) {
  const reach = Math.round((SLIP_REACH_MS / 1000) * sampleRate);
  const start = Math.max(from, click.frame - reach);
  const end = Math.min(to, click.frame + reach);
  const events = phaseSlips({
    left: left.subarray(start, end),
    right: right.subarray(start, end),
    sampleRate,
    tones,
    lateFrame: { samples, fromMs: -Infinity, toMs: Infinity },
    scanFromMs: 0
  });
  const atMs = ((click.frame - start) / sampleRate) * 1000;
  return events.length === 1 && events[0].lateFrame && atMs >= events[0].fromMs - slackMs && atMs <= events[0].toMs + slackMs;
}

module.exports = {
  CLICK_THRESHOLD,
  DRY_LEVEL_TOLERANCE,
  DRY_RESIDUAL_RMS,
  LEVEL_PROBLEMS,
  MARK_SLACK_FRAMES,
  SIGNAL_FLOOR_RMS,
  analyzeSpan,
  assertHealthyCapture,
  captureProblems,
  channelStats,
  compareLevels,
  decodeChannels,
  dominantTone,
  dryRestoration,
  emptyFrameAt,
  envelope,
  findClicks,
  fitTone,
  frameLabelProblems,
  markProblems,
  maxSilentRunMs,
  measureChannels,
  lateObserverErrors,
  measureWindow,
  phaseSlips,
  signalProblems,
  silentRuns,
  outsidePauses,
  slipsAsLateFrame,
  slipsIn,
  soundWallMs,
  unreadEvents,
  spanHealth,
  toneAmplitudes,
  toneNear,
  windowed,
  withoutFrame
};
