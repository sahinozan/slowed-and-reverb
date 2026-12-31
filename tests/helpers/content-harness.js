'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const { performance } = require('node:perf_hooks');
const { JSDOM } = require('jsdom');

const { waitFor } = require('./browser-api');

function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) {
      listeners.push(listener);
    }
  };
}
const { root } = require('./load-script');

const { version: VERSION } = JSON.parse(fs.readFileSync(`${root}/extension/manifest.json`, 'utf8'));

// Stands for a file from another release: its VERSION becomes `version`, or
// undefined for an engine from 1.1.1 or earlier, which reports none.
function releasedAs(source, version) {
  const pattern = /const VERSION = '[^']*';/;
  if (!pattern.test(source)) throw new Error('VERSION is no longer defined the expected way');
  return source.replace(pattern, `const VERSION = ${JSON.stringify(version) ?? 'undefined'};`);
}

// Keeps a link from one fake to another out of what Node prints and
// compares. A failed assert.equal or assert.deepEqual prints both sides whole,
// and through these links a node leads to every other node over and over:
// one such failure took 70 GB of memory before it ended. The memory isn't on
// V8's heap, so --max-old-space-size doesn't stop it.
function hide(object, name, value) {
  Object.defineProperty(object, name, { value, writable: true, configurable: true, enumerable: false });
}

// Follows Web Audio's automation rules closely enough to hear a jump: each
// setting keeps its scheduled events and reports its value at its context's
// current time. Tests move that clock themselves. `ramps` records each ramp's
// target and end time.
class FakeAudioParam {
  constructor(context) {
    hide(this, 'context', context);
    this.intrinsic = 0;
    this.events = [];
    this.ramps = [];
  }

  get value() {
    return this.valueAt(this.context?.currentTime ?? 0);
  }

  // As in browsers, what is scheduled for later stays.
  set value(value) {
    this.setValueAtTime(value, this.context?.currentTime ?? 0);
  }

  valueAt(time) {
    let previous = { time: 0, value: this.intrinsic };
    for (const event of this.events) {
      if (event.time <= time) {
        previous = event;
        continue;
      }
      if (event.type !== 'ramp' || event.time <= previous.time) return previous.value;
      const progress = (time - previous.time) / (event.time - previous.time);
      return previous.value + (event.value - previous.value) * progress;
    }
    return previous.value;
  }

  insert(event) {
    const index = this.events.findIndex(({ time }) => time > event.time);
    if (index < 0) this.events.push(event);
    else this.events.splice(index, 0, event);
  }

  cancelScheduledValues(time) {
    this.events = this.events.filter((event) => event.time < time);
  }

  setValueAtTime(value, time) {
    this.insert({ type: 'set', value, time });
  }

  linearRampToValueAtTime(value, endTime) {
    this.context?.countInTask('changes');
    this.ramps.push({ to: value, endTime });
    this.insert({ type: 'ramp', value, time: endTime });
  }
}

class FakeAudioNode {
  static made = 0;

  constructor(type, context) {
    this.type = type;
    // Different for every node, so two nodes never compare as equal even
    // though their connections are left out of the comparison.
    this.id = ++FakeAudioNode.made;
    hide(this, 'connections', []);
    this.gain = new FakeAudioParam(context);
    this.frequency = new FakeAudioParam(context);
    this.Q = new FakeAudioParam(context);
    this.delayTime = new FakeAudioParam(context);
    this.pan = new FakeAudioParam(context);
    this.threshold = new FakeAudioParam(context);
    this.knee = new FakeAudioParam(context);
    this.ratio = new FakeAudioParam(context);
    this.attack = new FakeAudioParam(context);
    this.release = new FakeAudioParam(context);
  }

  connect(target, ...ports) {
    this.connections.push({ target, ports });
    return target;
  }

  disconnect(target) {
    // As browsers do.
    if (target && !this.connections.some((connection) => connection.target === target)) {
      throw new Error(`InvalidAccessError: the ${this.type} isn't connected to that ${target.type}`);
    }
    this.connections = target
      ? this.connections.filter((connection) => connection.target !== target)
      : [];
  }
}

// The reverb. `builds` counts the impulse responses it was given: browsers
// take a few milliseconds of the page's time to take one in, and hold about
// 20 MB for it until `buffer` is null again.
class FakeConvolver extends FakeAudioNode {
  builds = 0;
  #context;
  #buffer = null;

  constructor(context) {
    super('convolver', context);
    this.#context = context;
  }

  get buffer() {
    return this.#buffer;
  }

  set buffer(buffer) {
    if (buffer) {
      const { sampleRate } = this.#context;
      if (buffer.sampleRate !== sampleRate) {
        throw new Error(`NotSupportedError: a buffer at ${buffer.sampleRate} Hz in a context at ${sampleRate} Hz`);
      }
      this.builds++;
      this.#context.countInTask('builds');
    }
    this.#buffer = buffer;
  }
}

class FakeAudioContext {
  static instances = [];
  static mediaSourceError = null;
  static sampleRate = 20;

  // Lets time pass on every audio clock, so scheduled changes complete. The
  // clock of a suspended context stands still.
  static advance(seconds) {
    for (const context of FakeAudioContext.instances) {
      if (context.state === 'running') context.currentTime += seconds;
    }
  }

  constructor() {
    this.sampleRate = FakeAudioContext.sampleRate;
    this.currentTime = 0;
    this.state = 'running';
    // Every resume() and suspend(), in order.
    this.asked = [];
    // What a browser that won't let the context run answers to resume().
    this.held = null;
    // How many more times the sound output fails when the context starts.
    this.failures = 0;
    this.listeners = new Map();
    this.destination = new FakeAudioNode('destination', this);
    this.filters = [];
    this.gains = [];
    this.sources = [];
    this.compressors = [];
    this.iirFilters = [];
    this.panners = [];
    this.waveShapers = [];
    this.buffers = [];
    this.convolvers = [];
    this.delays = [];
    this.changesHeldUp = 0;
    hide(this, 'task', null);
    FakeAudioContext.instances.push(this);
  }

  // Counts the changes scheduled in a task of the page that also built a
  // reverb, before or after them (changesHeldUp). In Firefox the clock a page
  // reads stands still for as long as a task runs, and what it scheduled
  // reaches the sound when the task ends. Building a reverb can take longer
  // than changes are scheduled ahead, so such a change comes too late, and
  // jumps.
  countInTask(what) {
    if (!this.task) {
      const task = { builds: 0, changes: 0 };
      this.task = task;
      // Runs once the task is over.
      Promise.resolve().then(() => {
        this.task = null;
        if (task.builds > 0) this.changesHeldUp += task.changes;
      });
    }
    this.task[what]++;
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  // Browsers report a new state a moment after they are asked for it. As in
  // Chromium, a start whose sound output fails is told by an error event, and
  // no resume() tries again until the context has been suspended.
  async resume() {
    this.asked.push('resume');
    await null;
    if (this.held) return this.held;
    if (this.stuck) return new Promise(() => {});
    if (this.failures > 0) {
      this.failures -= 1;
      this.stuck = true;
      this.listeners.get('error')?.();
      return new Promise(() => {});
    }
    this.state = 'running';
  }

  async suspend() {
    this.asked.push('suspend');
    await null;
    this.stuck = false;
    this.state = 'suspended';
  }

  createBuffer(channels, length, sampleRate) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    const buffer = {
      numberOfChannels: channels,
      length,
      sampleRate,
      getChannelData(channel) {
        return data[channel];
      }
    };
    this.buffers.push(buffer);
    return buffer;
  }

  createMediaElementSource(media) {
    if (FakeAudioContext.mediaSourceError) throw FakeAudioContext.mediaSourceError;
    const node = new FakeAudioNode('source', this);
    node.media = media;
    this.sources.push(node);
    return node;
  }

  createBiquadFilter() {
    const node = new FakeAudioNode('filter', this);
    this.filters.push(node);
    return node;
  }

  createConvolver() {
    const node = new FakeConvolver(this);
    this.convolvers.push(node);
    return node;
  }

  createDelay() {
    const node = new FakeAudioNode('delay', this);
    this.delays.push(node);
    return node;
  }

  createWaveShaper() {
    const node = new FakeAudioNode('wave-shaper', this);
    this.waveShapers.push(node);
    return node;
  }

  createDynamicsCompressor() {
    const node = new FakeAudioNode('compressor', this);
    this.compressors.push(node);
    return node;
  }

  createIIRFilter(feedforward, feedback) {
    const node = new FakeAudioNode('iir-filter', this);
    node.feedforward = [...feedforward];
    node.feedback = [...feedback];
    this.iirFilters.push(node);
    return node;
  }

  createStereoPanner() {
    const node = new FakeAudioNode('panner', this);
    this.panners.push(node);
    return node;
  }

  createGain() {
    const node = new FakeAudioNode('gain', this);
    this.gains.push(node);
    return node;
  }

  createChannelSplitter() {
    return new FakeAudioNode('splitter', this);
  }

  createChannelMerger() {
    return new FakeAudioNode('merger', this);
  }
}
// An old Chromium doesn't have it, and never says that the output failed.
FakeAudioContext.prototype.onerror = null;

// What of the effect is at work in a context, for each of its players: how
// many connections feed the reverb, the saturation and the echo, and whether
// the reverb holds its impulse response. (The echo's own feedback is a second
// connection.) A branch no connection feeds costs a browser nothing.
function branchesAtWork(context) {
  const connections = [...context.filters, ...context.gains].flatMap((node) => node.connections);
  const feeding = (node) => connections.filter(({ target }) => target === node).length;
  return context.sources.map((source, index) => ({
    reverb: feeding(context.convolvers[index]),
    impulse: context.convolvers[index].buffer !== null,
    saturation: feeding(context.waveShapers[index]),
    echo: feeding(context.delays[index])
  }));
}

// The nodes that lead to `node`, by their ids.
function inputsOf(context, node) {
  return [...context.filters, ...context.gains].filter(({ connections }) => connections.some(({ target }) => target === node)).map(({ id }) => id);
}

async function createContentHarness(options = {}) {
  FakeAudioContext.instances = [];
  FakeAudioContext.mediaSourceError = options.mediaSourceError ?? null;
  const html = options.withMedia === false ? '<body></body>' : '<body><audio id="media"></audio></body>';
  const dom = new JSDOM(`<!doctype html>${html}`, {
    url: options.url ?? 'https://www.youtube.com/watch?v=example',
    runScripts: 'outside-only'
  });
  const { window } = dom;
  if (options.userAgent) {
    Object.defineProperty(window.navigator, 'userAgent', { value: options.userAgent });
  }
  const runtimeMessages = [];
  const warnings = [];

  Object.defineProperty(window.document, 'readyState', { configurable: true, value: options.state ?? 'complete' });
  // jsdom's own `load` comes at any time; a test sends the page's itself.
  await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
  window.AudioContext = FakeAudioContext;
  window.webkitAudioContext = FakeAudioContext;
  window.console.warn = (...args) => warnings.push(args);

  if (options.withoutBody) window.document.body.remove();
  if (options.withoutRoot) window.document.documentElement.remove();

  const media = window.document.getElementById('media');
  if (media) {
    Object.defineProperties(media, {
      duration: { configurable: true, value: options.duration ?? 300 },
      mediaKeys: { configurable: true, value: options.mediaKeys ?? null },
      readyState: { configurable: true, value: options.readyState ?? 2 }
    });
    media.playbackRate = 1;
    // jsdom has no default; browsers keep the original pitch unless told not to.
    media.preservesPitch = true;
  }

  // The page's timers, so that a test can let time pass on them without
  // waiting for it (letTimePass). They also run by themselves, when their
  // time comes.
  const timers = new Map();
  const startTimer = window.setTimeout.bind(window);
  const stopTimer = window.clearTimeout.bind(window);
  let lastTimer = 0;
  let timeSkipped = 0;
  const pageTime = () => performance.now() + timeSkipped;
  Object.defineProperty(window.performance, 'now', { configurable: true, value: pageTime });
  function addTimer(callback, delay, args, repeats) {
    const id = ++lastTimer;
    const start = () => {
      timers.set(id, { due: pageTime() + delay, run, handle: startTimer(run, delay) });
    };
    const run = () => {
      stopTimer(timers.get(id).handle);
      timers.delete(id);
      if (repeats) start();
      callback(...args);
    };
    start();
    return id;
  }
  function removeTimer(id) {
    if (timers.has(id)) stopTimer(timers.get(id).handle);
    timers.delete(id);
  }
  window.setTimeout = (callback, delay = 0, ...args) => addTimer(callback, delay, args, false);
  // The engine's check on the extension is the only one that repeats.
  let bridgeTimer = null;
  window.setInterval = (callback, delay = 0, ...args) => (bridgeTimer = addTimer(callback, delay, args, true));
  window.clearTimeout = removeTimer;
  window.clearInterval = removeTimer;

  // jsdom leaves event.source unset, which both scripts check. Keeps the
  // messages between the two scripts and counts those that haven't arrived yet.
  const pageMessages = [];
  let messagesOnTheWay = 0;
  window.postMessage = (data) => {
    pageMessages.push(data);
    messagesOnTheWay++;
    setTimeout(() => {
      messagesOnTheWay--;
      window.dispatchEvent(new window.MessageEvent('message', { data, source: window }));
    }, 0);
  };

  // The engine checks every 250 ms that the extension is still running (see
  // youtube-main.js). Whether content.js answered a check is known once the
  // check is over.
  const bridgeChecks = [];
  window.document.addEventListener('SLOWED_REVERB_YOUTUBE_CHECK', (event) => bridgeChecks.push(event));

  // A new copy of the extension's messaging, as each extension instance has.
  function connectExtension(version) {
    const runtimeMessage = createEvent();
    window.chrome = {
      runtime: {
        id: 'example',
        getManifest: () => ({ version }),
        onMessage: runtimeMessage,
        async sendMessage(message) {
          runtimeMessages.push(structuredClone(message));
          if (message.type === 'GET_TAB_STATE') return options.remembered ?? null;
          return null;
        }
      }
    };
    return runtimeMessage;
  }

  // The background script injects the page-world engine, then settings.js and
  // content.js. `engineVersion` stands for an engine from another release,
  // and undefined for one from 1.1.1 or earlier, which reports none.
  let engineSource = fs.readFileSync(`${root}/extension/youtube-main.js`, 'utf8');
  if (Object.hasOwn(options, 'engineVersion')) {
    engineSource = releasedAs(engineSource, options.engineVersion);
  }
  const settingsSource = fs.readFileSync(`${root}/extension/settings.js`, 'utf8');
  const source = fs.readFileSync(`${root}/extension/content.js`, 'utf8');
  let runtimeMessage;
  // The installed extension: `version` stands for content.js from another
  // release, and `manifestVersion` for a manifest that says another version
  // than its code, as when a store rolls back to earlier code.
  let installed;
  function install({ version, manifestVersion }) {
    installed = { version, manifestVersion: manifestVersion ?? version ?? VERSION };
  }
  install(options);

  const injectEngine = () => window.eval(engineSource);

  // `engineComesLater` leaves the engine out, for the test to inject: the tab
  // went to this page after the engine went into the one before.
  async function inject() {
    runtimeMessage = connectExtension(installed.manifestVersion);
    if (!options.engineComesLater) injectEngine();
    window.eval(settingsSource);
    window.eval(installed.version === undefined ? source : releasedAs(source, installed.version));
    // Lets content.js and the engine finish their first exchange.
    if (options.settle !== false) await waitFor(() => messagesOnTheWay === 0);
  }

  // Lets `ms` pass on the page's timers at once: those due by then run in
  // their order, each once the messages sent before it have arrived. Stops
  // early once `until` holds.
  async function letTimePass(ms, until = () => false) {
    const end = pageTime() + ms;
    for (;;) {
      do await new Promise((resolve) => setImmediate(resolve));
      while (messagesOnTheWay > 0);
      if (until()) return;
      const [next] = [...timers.values()].filter(({ due }) => due <= end).sort((a, b) => a.due - b.due);
      if (!next) break;
      timeSkipped += Math.max(0, next.due - pageTime());
      next.run();
    }
    timeSkipped += Math.max(0, end - pageTime());
  }

  // Turns the extension off as Chromium does: content.js stays in the page
  // without the extension. Resolves once the engine's next check has gone
  // unanswered, which turns the engine off.
  async function turnOff() {
    delete window.chrome.runtime.id;
    const checked = bridgeChecks.length;
    const unanswered = () => bridgeChecks.slice(checked).some((event) => !event.defaultPrevented);
    await letTimePass(1000, unanswered);
    assert.ok(unanswered(), 'the engine never checked on the extension');
  }

  try {
    await inject();
  } catch (error) {
    // The test never gets the harness to close, and the engine's timers
    // would keep the test file running.
    window.close();
    throw error;
  }

  // Resolves with the content script's answer to a message from the extension.
  // A change of pitch mode reaches the player 40 ms after the answer, once
  // the output has faded out (see youtube-main.js), so wait for it too.
  const PLAYER_CHANGE_SETTLE_MS = 60;

  // Resolves once the change has played out: a second passes on the audio
  // clock afterward unless the test keeps it still (advance: 0).
  function dispatch(message, { advance = 1 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No answer to ${message.type}`)), 3000);
      for (const listener of runtimeMessage.listeners) {
        listener(message, {}, (value) => {
          clearTimeout(timer);
          letTimePass(PLAYER_CHANGE_SETTLE_MS).then(() => {
            FakeAudioContext.advance(advance);
            resolve(value);
          }, reject);
        });
      }
    });
  }

  return {
    get context() {
      return FakeAudioContext.instances[0];
    },
    bridgeTimer: () => (timers.has(bridgeTimer) ? bridgeTimer : undefined),
    dispatch,
    dom,
    letTimePass,
    // Turns the extension off and on again without reloading the page, or
    // installs another copy of it (with the same options as the harness):
    // the old content script stays without the extension, as in Chromium,
    // and a new one is injected, as both browsers do when the popup opens.
    // The engine already in the page stays, and the new copy stops at its
    // guard.
    async reinject(copy = installed) {
      await turnOff();
      window.__slowedReverbInjected = false;
      install(copy);
      await inject();
    },
    media,
    pageMessages,
    get runtimeMessage() {
      return runtimeMessage;
    },
    runtimeMessages,
    source,
    turnOff,
    warnings,
    getContext: () => FakeAudioContext.instances[0],
    injectEngine,
    window
  };
}

module.exports = { FakeAudioContext, FakeAudioNode, branchesAtWork, createContentHarness, inputsOf, releasedAs };
