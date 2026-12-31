'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const { describe, test } = require('node:test');
const { JSDOM } = require('jsdom');

const {
  createBrowserApi,
  dispatchRuntimeMessage,
  flushPromises,
  waitFor
} = require('./helpers/browser-api');
const { FakeAudioContext, releasedAs } = require('./helpers/content-harness');
const { loadScript, root } = require('./helpers/load-script');
const { createPopupHarness } = require('./helpers/popup-harness');

const { version: VERSION } = JSON.parse(fs.readFileSync(`${root}/extension/manifest.json`, 'utf8'));
const bridgeSource = fs.readFileSync(`${root}/extension/spotify-bridge.js`, 'utf8');
const engineSource = fs.readFileSync(`${root}/extension/spotify-main.js`, 'utf8');

const SETTINGS = {
  speed: 0.8,
  reverb: 40,
  echo: 0,
  pan: 0,
  width: 100,
  keepPitch: false,
  saturation: 0,
  eqLow: 0,
  eqMid: 0,
  eqHigh: 0
};

describe('Spotify isolated bridge', () => {
  test('relays extension settings and neutralizes the engine after permission removal', async (t) => {
    const dom = new JSDOM('<!doctype html><body></body>', {
      url: 'https://open.spotify.com/',
      runScripts: 'outside-only'
    });
    t.after(() => dom.window.close());
    const { window } = dom;
    const harness = createBrowserApi({ manifest: { version: VERSION } });
    const engineMessages = [];
    let engineStatus = {
      version: VERSION,
      playerDetected: true,
      effectsUnavailable: false,
      processingActive: false
    };
    let reportsOnTheWay = 0;
    window.chrome = harness.api;
    window.postMessage = (message) => {
      engineMessages.push(message);
      // Like the real engine, report the status after every change.
      if (message.type !== 'APPLY') return;
      const data = { channel: 'SLOWED_REVERB_SPOTIFY', type: 'STATUS', ...engineStatus };
      reportsOnTheWay++;
      setTimeout(() => {
        reportsOnTheWay--;
        window.eval(`window.__bridgeMessageListener({ source: window, data: ${JSON.stringify(data)} })`);
      });
    };
    const originalAddEventListener = window.addEventListener.bind(window);
    window.addEventListener = (type, listener, options) => {
      if (type === 'message') window.__bridgeMessageListener = listener;
      return originalAddEventListener(type, listener, options);
    };
    window.eval(bridgeSource);
    window.addEventListener = originalAddEventListener;
    await flushPromises();

    const iframe = window.document.createElement('iframe');
    window.document.body.appendChild(iframe);
    window.eval(`window.__bridgeMessageListener({
      source: document.querySelector('iframe').contentWindow,
      data: ${JSON.stringify({
        channel: 'SLOWED_REVERB_SPOTIFY',
        type: 'STATUS',
        playerDetected: true,
        effectsUnavailable: true
      })}
    })`);
    const stateAfterSpoof = await dispatchRuntimeMessage(harness.events.runtimeMessage, {
      type: 'GET_STATE'
    });
    assert.equal(stateAfterSpoof.playerDetected, false);
    assert.equal(stateAfterSpoof.effectsUnavailable, false);

    window.eval(`window.__bridgeMessageListener({
      source: window,
      data: { channel: 'SLOWED_REVERB_SPOTIFY', type: 'READY', bridgeCheck: true, version: '${VERSION}' }
    })`);
    const pending = await dispatchRuntimeMessage(harness.events.runtimeMessage, {
      type: 'UPDATE_AUDIO',
      enabled: true,
      settings: SETTINGS
    });
    // Wait for the engine's own report on this change, so it can't arrive
    // after the report below and undo it.
    await waitFor(() => reportsOnTheWay === 0);
    assert.equal(pending.pending, true);
    assert.equal(pending.processingActive, false);
    assert.equal(engineMessages.at(-1).type, 'APPLY');
    assert.equal(engineMessages.at(-1).enabled, true);
    assert.equal(engineMessages.at(-1).settings.speed, 0.8);

    window.eval(`window.__bridgeMessageListener({
      source: window,
      data: {
        channel: 'SLOWED_REVERB_SPOTIFY',
        type: 'STATUS',
        version: '${VERSION}',
        playerDetected: true,
        effectsUnavailable: false,
        processingActive: true
      }
    })`);
    await flushPromises();
    const active = await dispatchRuntimeMessage(harness.events.runtimeMessage, {
      type: 'GET_STATE'
    });
    assert.equal(active.processingActive, true);
    assert.equal(active.pending, false);
    assert.equal(
      harness.calls.runtimeMessages.some(
        ({ type, processingActive }) =>
          type === 'CONTENT_STATE_CHANGED' && processingActive === true
      ),
      true
    );

    // Turning the effect back on while the song plays answers with the
    // engine's report on that change, not the state from before it.
    await dispatchRuntimeMessage(harness.events.runtimeMessage, {
      type: 'UPDATE_AUDIO',
      enabled: false,
      settings: SETTINGS
    });
    await waitFor(() => reportsOnTheWay === 0);
    assert.equal(harness.calls.runtimeMessages.at(-1).processingActive, false);
    engineStatus = { ...engineStatus, processingActive: true };
    const resumed = await dispatchRuntimeMessage(harness.events.runtimeMessage, {
      type: 'UPDATE_AUDIO',
      enabled: true,
      settings: SETTINGS
    });
    assert.equal(resumed.processingActive, true);
    assert.equal(resumed.pending, false);

    await dispatchRuntimeMessage(harness.events.runtimeMessage, {
      type: 'SPOTIFY_PERMISSION_REVOKED'
    });
    await flushPromises();
    assert.equal(engineMessages.at(-1).type, 'APPLY');
    assert.equal(engineMessages.at(-1).enabled, false);
    assert.equal(
      harness.calls.runtimeMessages.some(({ type }) => type === 'SPOTIFY_BRIDGE_READY'),
      true
    );
  });

  test('answers the engine only while the extension is running', async (t) => {
    const dom = new JSDOM('<!doctype html><body></body>', {
      url: 'https://open.spotify.com/',
      runScripts: 'outside-only'
    });
    t.after(() => dom.window.close());
    const { window } = dom;
    const harness = createBrowserApi();
    const engineMessages = [];
    const pageListeners = [];
    window.chrome = harness.api;
    window.postMessage = (message) => engineMessages.push(message);
    const originalAddEventListener = window.addEventListener.bind(window);
    window.addEventListener = (type, listener, options) => {
      if (type === 'message') pageListeners.push(listener);
      return originalAddEventListener(type, listener, options);
    };
    window.eval(bridgeSource);
    await flushPromises();
    const fromEngine = (data) => {
      for (const listener of pageListeners) {
        listener({ source: window, data: { channel: 'SLOWED_REVERB_SPOTIFY', ...data } });
      }
    };
    const bridgeAnswers = () =>
      !window.document.dispatchEvent(
        new window.Event('SLOWED_REVERB_SPOTIFY_CHECK', { cancelable: true })
      );

    assert.equal(engineMessages.at(-1).type, 'BRIDGE_READY');
    assert.equal(bridgeAnswers(), true);

    // Chromium leaves the script running once the extension is turned off.
    delete harness.api.runtime.id;
    assert.equal(bridgeAnswers(), false);

    // A later engine status or restart reaches nothing that would message the extension.
    harness.calls.runtimeMessages.length = 0;
    const sentToEngine = engineMessages.length;
    fromEngine({ type: 'STATUS', playerDetected: true });
    fromEngine({ type: 'READY' });
    assert.deepEqual(harness.calls.runtimeMessages, []);
    assert.equal(engineMessages.length, sentToEngine);
  });

  // An update leaves the engine in open tabs, and Firefox puts the new bridge
  // next to it when the extension is turned off and on again. The bridge
  // asks for the effect it remembers for the tab as soon as it starts.
  const outdatedEngines = [
    ['from before the bridge check', [{ type: 'READY' }]],
    [
      'from 1.1.0, which reports no version',
      [{ type: 'READY', bridgeCheck: true }, { type: 'STATUS', playerDetected: true }]
    ],
    [
      'whose report reaches the bridge before it says it is ready',
      [{ type: 'STATUS', playerDetected: true }, { type: 'READY', bridgeCheck: true }]
    ],
    [
      'from an earlier version that reports it',
      [{ type: 'READY', bridgeCheck: true, version: '99.0.0' }],
      '99.0.1'
    ]
  ];
  for (const [engine, engineReports, bridgeVersion] of outdatedEngines) {
    test(`keeps an engine ${engine} off until the page is reloaded`, async (t) => {
      const dom = new JSDOM('<!doctype html><body></body>', {
        url: 'https://open.spotify.com/',
        runScripts: 'outside-only'
      });
      t.after(() => dom.window.close());
      const { window } = dom;
      const harness = createBrowserApi({
        manifest: { version: bridgeVersion ?? VERSION },
        onRuntimeMessage: (message) =>
          message.type === 'GET_TAB_STATE' ? { enabled: true, settings: SETTINGS } : null
      });
      const engineMessages = [];
      const pageListeners = [];
      window.chrome = harness.api;
      window.postMessage = (message) => engineMessages.push(message);
      const originalAddEventListener = window.addEventListener.bind(window);
      window.addEventListener = (type, listener, options) => {
        if (type === 'message') pageListeners.push(listener);
        return originalAddEventListener(type, listener, options);
      };
      window.eval(bridgeVersion ? releasedAs(bridgeSource, bridgeVersion) : bridgeSource);
      await flushPromises();

      for (const report of engineReports) {
        for (const listener of pageListeners) {
          listener({ source: window, data: { channel: 'SLOWED_REVERB_SPOTIFY', ...report } });
        }
      }
      const response = await dispatchRuntimeMessage(harness.events.runtimeMessage, {
        type: 'UPDATE_AUDIO',
        enabled: true,
        settings: SETTINGS
      });
      assert.deepEqual({ ...response }, { success: false, blocked: true, blockReason: 'outdated' });
      assert.equal(engineMessages.at(-1).type, 'APPLY');
      assert.equal(engineMessages.at(-1).enabled, false);
      // Nor did the remembered effect turn it on before that.
      assert.deepEqual(
        engineMessages.filter(({ type, enabled }) => type === 'APPLY' && enabled),
        []
      );

      const state = await dispatchRuntimeMessage(harness.events.runtimeMessage, {
        type: 'GET_STATE'
      });
      assert.deepEqual({ ...state }, { enabled: false, blocked: true, blockReason: 'outdated' });
    });
  }
});

// The bridge next to the real background script, with a test in the engine's
// place. `remembered` is what the background script has stored for the tab.
// With `ahead`, Chromium loads the page ahead of time while the tab still
// shows the page at that address, until show() is called.
const TAB = { id: 7, url: 'https://open.spotify.com/' };

function openReportingTab(t, { remembered, backgroundAnswers = true, ahead } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: TAB.url,
    runScripts: 'outside-only'
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const background = createBrowserApi({
    activeTab: TAB,
    grantedOrigins: ['https://open.spotify.com/*'],
    session: remembered && {
      'tabState:7': { origin: 'https://open.spotify.com', ...remembered }
    },
    onTabMessage: (_tabId, message) => dispatchRuntimeMessage(page.events.runtimeMessage, message)
  });
  loadScript('extension/background.js', { chrome: background.api });

  const tab = { background, backgroundHears: true, toEngine: [] };
  let shown = ahead ?? TAB.url;
  const page = createBrowserApi({
    async onRuntimeMessage(message) {
      if (!tab.backgroundHears) throw new Error('Receiving end does not exist.');
      if (!backgroundAnswers) return new Promise(() => {});
      return dispatchRuntimeMessage(background.events.runtimeMessage, message, {
        id: 'example',
        tab: { ...TAB, url: shown }
      });
    }
  });
  window.chrome = page.api;
  window.postMessage = (message) => tab.toEngine.push(message);
  if (ahead) window.document.prerendering = true;
  const fromEngine = async (data) => {
    window.dispatchEvent(new window.MessageEvent('message', {
      data: { channel: 'SLOWED_REVERB_SPOTIFY', version: VERSION, ...data },
      source: window
    }));
    await flushPromises();
  };
  Object.assign(tab, {
    api: page.api,
    ready: () => fromEngine({ type: 'READY', bridgeCheck: true }),
    status: (state = {}) =>
      fromEngine({
        type: 'STATUS',
        playerDetected: true,
        effectsUnavailable: false,
        processingActive: false,
        ...state
      }),
    // Everything said to the background script so far.
    asked: () => page.calls.runtimeMessages,
    // The reports since this was last asked.
    reports: () =>
      page.calls.runtimeMessages
        .splice(0)
        .filter(({ type }) => type === 'CONTENT_STATE_CHANGED')
        .map(({ enabled, processingActive }) => ({ enabled, processingActive })),
    send: (message) => dispatchRuntimeMessage(page.events.runtimeMessage, message),
    // A change from the popup, which the engine then answers with `status`.
    async change(enabled, settings, status) {
      const answer = dispatchRuntimeMessage(
        background.events.runtimeMessage,
        { type: 'APPLY_TO_TAB', tabId: TAB.id, url: TAB.url, enabled, settings },
        { id: 'example', url: 'chrome-extension://example/popup.html' }
      );
      await flushPromises();
      await tab.status(status);
      // Without the engine's answer the bridge waits a second for it.
      return Promise.race([answer, flushPromises().then(() => 'still waiting')]);
    },
    async show() {
      shown = TAB.url;
      window.document.prerendering = false;
      window.document.dispatchEvent(new window.Event('prerenderingchange'));
      await flushPromises();
    },
    showAgain(persisted) {
      const event = new window.Event('pageshow');
      Object.defineProperty(event, 'persisted', { value: persisted });
      window.dispatchEvent(event);
    },
    record: () => background.session.data['tabState:7']
  });
  window.eval(bridgeSource);
  return tab;
}

const OFF = { enabled: false, processingActive: false };
const WAITING = { enabled: true, processingActive: false };
const PLAYING = { enabled: true, processingActive: true };

// Each report starts the background script when the browser has stopped it.
describe('Spotify reports to the background script', () => {
  test('come once for a tab where the effect was never used, and its record keeps the popup from turning it on', async (t) => {
    const tab = openReportingTab(t);
    await tab.ready();
    await tab.status({ playerDetected: false });
    await flushPromises();
    assert.deepEqual(tab.reports(), [OFF]);
    // The player is made, and songs, seeks and pauses follow.
    for (let count = 0; count < 5; count++) await tab.status();
    assert.deepEqual(tab.reports(), []);

    assert.equal(tab.record().enabled, false);
    const popup = await createPopupHarness({
      activeTab: TAB,
      grantedOrigins: ['https://open.spotify.com/*'],
      session: tab.background.session.data,
      onTabMessage: (_tabId, message) => tab.send(message)
    });
    t.after(() => popup.dom.window.close());
    assert.equal(popup.window.document.getElementById('power-toggle').checked, false);
    assert.equal(popup.window.document.getElementById('power-toggle').disabled, false);
    assert.deepEqual(popup.calls.tabMessages.filter(({ message }) => message.type === 'UPDATE_AUDIO'), []);
  });

  test("don't come for a page loaded where the effect is remembered as off", async (t) => {
    const tab = openReportingTab(t, { remembered: { enabled: false, settings: SETTINGS } });
    await tab.ready();
    await tab.status({ playerDetected: false });
    await tab.status();
    assert.deepEqual(tab.reports(), []);
    assert.equal(tab.record().enabled, false);
    assert.equal(tab.record().settings.speed, SETTINGS.speed);
  });

  test('come for each change of an effect that is on, and not for songs or settings in between', async (t) => {
    const tab = openReportingTab(t);
    await tab.ready();
    await tab.status();
    tab.reports();

    const waiting = await tab.change(true, SETTINGS, { playerDetected: false });
    assert.equal(waiting.pending, true);
    assert.deepEqual(tab.reports(), [WAITING]);
    assert.match(tab.background.calls.icons.at(-1).path[16], /icon16-off\.png$/);
    // The popup words these differently, so each is news to it.
    await tab.status();
    assert.deepEqual(tab.reports(), [WAITING]);
    await tab.status({ effectsUnavailable: true });
    assert.deepEqual(tab.reports(), [WAITING]);

    await tab.status({ processingActive: true });
    assert.deepEqual(tab.reports(), [PLAYING]);
    assert.match(tab.background.calls.icons.at(-1).path[16], /icon16\.png$/);
    for (let count = 0; count < 5; count++) await tab.status({ processingActive: true });
    // The status that answers a change of the settings is no news either, and
    // the background script stores the settings it sent.
    const stepped = await tab.change(true, { ...SETTINGS, reverb: 41 }, { processingActive: true });
    assert.equal(stepped.processingActive, true);
    assert.deepEqual(tab.reports(), []);
    assert.equal(tab.record().settings.reverb, 41);

    const off = await tab.change(false, SETTINGS);
    assert.equal(off.enabled, false);
    assert.deepEqual(tab.reports(), [OFF]);
    await tab.status();
    assert.deepEqual(tab.reports(), []);
  });

  test('leave a remembered effect alone until the background script has said what it remembers', async (t) => {
    const tab = openReportingTab(t, { remembered: { enabled: true, settings: SETTINGS } });
    // The background script is slow to answer, and the page is quick.
    tab.status();
    assert.deepEqual(tab.reports(), []);
    await flushPromises();
    assert.equal(tab.record().enabled, true);

    await tab.ready();
    await tab.status({ playerDetected: false });
    assert.deepEqual(tab.reports(), [WAITING]);
    await tab.status({ processingActive: true });
    assert.deepEqual(tab.reports(), [PLAYING]);
    assert.equal(tab.record().settings.speed, SETTINGS.speed);
  });

  test('come for an effect turned on before the background script has answered', async (t) => {
    const tab = openReportingTab(t, { backgroundAnswers: false });
    await tab.ready();
    await tab.change(true, SETTINGS, { processingActive: true });
    assert.deepEqual(tab.reports(), [PLAYING]);
  });

  test('are made again with the next song when one did not arrive', async (t) => {
    const tab = openReportingTab(t, { remembered: { enabled: true, settings: SETTINGS } });
    await tab.ready();
    await tab.status();
    tab.reports();

    tab.backgroundHears = false;
    await tab.status({ processingActive: true });
    assert.deepEqual(tab.reports(), [PLAYING]);
    tab.backgroundHears = true;
    await tab.status({ processingActive: true });
    assert.deepEqual(tab.reports(), [PLAYING]);
    assert.match(tab.background.calls.icons.at(-1).path[16], /icon16\.png$/);
    await tab.status({ processingActive: true });
    assert.deepEqual(tab.reports(), []);
  });

  test('come again once the background script has forgotten the tab', async (t) => {
    const tab = openReportingTab(t, { remembered: { enabled: false, settings: SETTINGS } });
    await tab.ready();
    await tab.status();
    assert.deepEqual(tab.reports(), []);

    // Spotify's permission is taken away and given back without a reload.
    await tab.background.api.permissions.remove({ origins: ['https://open.spotify.com/*'] });
    await flushPromises();
    assert.equal(tab.record(), undefined);
    await tab.status();
    assert.deepEqual(tab.reports(), [OFF]);
    assert.equal(tab.record().enabled, false);
    await tab.status();
    assert.deepEqual(tab.reports(), []);
  });

  test('come again after a change that an engine from another version refused', async (t) => {
    const tab = openReportingTab(t);
    await tab.ready();
    await tab.status({ version: '1.0.0' });
    assert.deepEqual(tab.reports(), [OFF]);

    const answer = await tab.change(true, SETTINGS, { version: '1.0.0' });
    assert.equal(answer.blockReason, 'outdated');
    assert.deepEqual(tab.reports(), [OFF]);
    assert.equal(tab.record().enabled, false);
  });

  test('come at once from a page that is brought back as it was left', async (t) => {
    const tab = openReportingTab(t, { remembered: { enabled: true, settings: SETTINGS } });
    await tab.ready();
    await tab.status({ processingActive: true });
    tab.reports();

    // A page that is only shown for the first time has nothing to add.
    tab.showAgain(false);
    assert.deepEqual(tab.reports(), []);

    // Another site was in the tab meanwhile.
    tab.background.session.data['tabState:7'] = {
      origin: 'https://www.youtube.com',
      enabled: false,
      settings: SETTINGS
    };
    tab.showAgain(true);
    assert.deepEqual(tab.reports(), [PLAYING]);
    await flushPromises();
    assert.equal(tab.record().origin, 'https://open.spotify.com');
    assert.equal(tab.record().enabled, true);
    assert.match(tab.background.calls.icons.at(-1).path[16], /icon16\.png$/);

    // Chromium leaves the script running once the extension is turned off.
    delete tab.api.runtime.id;
    tab.showAgain(true);
    assert.deepEqual(tab.reports(), []);
  });

  test('wait for a page loaded ahead of time to be shown, and leave the page before it alone', async (t) => {
    const youtube = { origin: 'https://www.youtube.com', enabled: true, settings: SETTINGS };
    const tab = openReportingTab(t, {
      ahead: 'https://www.youtube.com/watch?v=one',
      remembered: youtube
    });
    await tab.ready();
    await tab.status({ playerDetected: false });
    assert.deepEqual(tab.reports(), []);
    assert.deepEqual(tab.record(), youtube);

    await tab.show();
    await tab.status();
    assert.deepEqual(tab.reports(), [OFF]);
    assert.equal(tab.record().origin, 'https://open.spotify.com');
    assert.equal(tab.record().enabled, false);
    // The effect was on in the page before, not in this one.
    assert.deepEqual(tab.toEngine.filter(({ enabled }) => enabled), []);
  });

  test('bring back the effect as it was when a page loaded ahead of time is shown', async (t) => {
    const tab = openReportingTab(t, {
      ahead: 'https://open.spotify.com/album/one',
      remembered: { enabled: true, settings: SETTINGS }
    });
    await tab.ready();
    await tab.status({ playerDetected: false });
    assert.deepEqual(tab.reports(), []);

    // The page in front is still in use.
    tab.background.session.data['tabState:7'].settings = { ...SETTINGS, reverb: 60 };
    await tab.show();
    await tab.status({ playerDetected: false });
    assert.deepEqual(tab.reports(), [WAITING]);
    assert.equal(tab.toEngine.at(-1).enabled, true);
    assert.equal(tab.toEngine.at(-1).settings.reverb, 60);
  });

  test('ask nothing when the extension was turned off before the page loaded ahead of time is shown', async (t) => {
    const tab = openReportingTab(t, { ahead: 'https://www.youtube.com/' });
    delete tab.api.runtime.id;
    await tab.show();
    assert.deepEqual(tab.asked(), []);
  });
});

// The real engine and bridge in one page. Messages between them arrive a
// task later, as in the browser.
async function openSpotifyPage(t, { engine = engineSource, manifestVersion = VERSION } = {}) {
  FakeAudioContext.instances = [];
  FakeAudioContext.mediaSourceError = null;
  const dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://open.spotify.com/',
    runScripts: 'outside-only'
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.AudioContext = FakeAudioContext;
  const pageMessages = [];
  window.postMessage = (data) => {
    pageMessages.push(data);
    setTimeout(() => window.dispatchEvent(new window.MessageEvent('message', { data, source: window })));
  };
  const harness = createBrowserApi({
    manifest: { version: manifestVersion },
    onRuntimeMessage: (message) =>
      message.type === 'GET_TAB_STATE' ? { enabled: true, settings: SETTINGS } : null
  });
  window.chrome = harness.api;
  window.eval(engine);
  window.eval(bridgeSource);

  const media = window.document.createElement('audio');
  Object.defineProperties(media, {
    duration: { configurable: true, value: 300 },
    mediaKeys: { configurable: true, value: {} },
    readyState: { configurable: true, value: 2 }
  });
  media.playbackRate = 1;
  media.preservesPitch = true;
  media.dispatchEvent(new window.Event('playing'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const send = (message) => dispatchRuntimeMessage(harness.events.runtimeMessage, message);
  return { media, pageMessages, reports: harness.calls.runtimeMessages, send };
}

describe('Spotify engine and bridge from one copy of the extension', () => {
  // A store rolls back by putting earlier code out again with only the
  // version in its manifest raised. Spotify's scripts are registered by
  // name, so a page loaded afterwards gets the engine and the bridge from
  // that code.
  test('turn the effect on when the manifest says another version than the code', async (t) => {
    const page = await openSpotifyPage(t, { manifestVersion: '99.0.1' });

    // The bridge brings back the effect it remembers for the tab.
    await waitFor(() => page.media.playbackRate === SETTINGS.speed);
    // The engine reports the change a moment after making it, and the bridge
    // answers with the last report it had.
    await waitFor(() => page.reports.some(({ type, processingActive }) => type === 'CONTENT_STATE_CHANGED' && processingActive));
    const state = await page.send({ type: 'GET_STATE' });
    assert.equal(state.blocked, false);
    assert.equal(state.processingActive, true);
    const response = await page.send({ type: 'UPDATE_AUDIO', enabled: true, settings: SETTINGS });
    assert.equal(response.success, true);
    assert.equal(response.processingActive, true);
  });

  // The engine of the version a store rolled back from stays in an open tab,
  // and Firefox puts the earlier code's bridge next to it when the extension
  // is turned off and on again.
  test('keep the engine of the version a store rolled back from off', async (t) => {
    const page = await openSpotifyPage(t, {
      engine: releasedAs(engineSource, '99.0.0'),
      manifestVersion: '99.0.1'
    });

    const response = await page.send({ type: 'UPDATE_AUDIO', enabled: true, settings: SETTINGS });
    assert.deepEqual({ ...response }, { success: false, blocked: true, blockReason: 'outdated' });
    assert.deepEqual(
      page.pageMessages.filter(({ type, enabled }) => type === 'APPLY' && enabled),
      []
    );
    assert.equal(page.media.playbackRate, 1);
  });
});
