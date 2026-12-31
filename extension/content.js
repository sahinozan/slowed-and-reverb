// The YouTube side of the extension in the isolated world. It passes the
// extension's settings to the audio engine in the page's world
// (youtube-main.js, injected first) and reports the engine's state back.
(() => {
  // Popup, shortcuts, and navigation recovery may all inject into the same document.
  if (window.__slowedReverbInjected) return;
  window.__slowedReverbInjected = true;

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const CHANNEL = 'SLOWED_REVERB_YOUTUBE';
  const BRIDGE_CHECK_EVENT = `${CHANNEL}_CHECK`;
  // The engine answers within a task or two; no answer means it never loaded.
  const ENGINE_TIMEOUT_MS = 2000;
  // The version this code was released as. The engine reports the version
  // it came with, to compare with this one. A store rolls back to earlier
  // code by putting it out again with only the manifest's version raised, so
  // this is not read from the manifest. tests/settings.test.js keeps it equal
  // to the manifest's version in the repository.
  const VERSION = '1.2.1';

  // The defaults from settings.js, which is injected before this file; they also
  // mean "effect off".
  const NEUTRAL_SETTINGS = SlowedReverbSettings.DEFAULTS;

  const isSupportedHost =
    location.protocol === 'https:' &&
    (location.hostname === 'www.youtube.com' || location.hostname === 'music.youtube.com');

  let currentSettings = { ...NEUTRAL_SETTINGS };
  let effectEnabled = false;
  let stateRevision = 0;
  let nextRequestId = 1;
  const pendingRequests = new Map();
  // The engine stays in an open tab when the extension is updated, and the
  // new version's engine then stops at its guard, so this script can find
  // the previous version's engine in the page. That one works the way its
  // version did, so it is kept off until the page is reloaded. Until the
  // engine has answered once, nothing turns it on.
  let engineAnswered = false;
  let engineOutdated = false;

  function extensionRunning() {
    return Boolean(api.runtime?.id);
  }

  function notifyStateChanged(engineState) {
    if (!extensionRunning()) return;
    api.runtime
      .sendMessage({
        type: 'CONTENT_STATE_CHANGED',
        enabled: effectEnabled,
        settings: currentSettings,
        origin: location.origin,
        playerDetected: engineState.playerDetected,
        processingActive: engineState.processingActive
      })
      .catch(() => {});
  }

  // Sends a request to the engine and resolves with its state, or with null
  // if the engine never answers.
  function askEngine(message) {
    const requestId = nextRequestId++;
    return new Promise((resolve) => {
      let timer;
      const startLimit = () => {
        timer = window.setTimeout(() => {
          pendingRequests.delete(requestId);
          resolve(null);
        }, ENGINE_TIMEOUT_MS);
      };
      // A page that is still loading can be too busy to answer in time.
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startLimit, { once: true });
      } else {
        startLimit();
      }
      pendingRequests.set(requestId, (state) => {
        window.clearTimeout(timer);
        document.removeEventListener('DOMContentLoaded', startLimit);
        resolve(state);
      });
      window.postMessage({ channel: CHANNEL, ...message, requestId }, '*');
    });
  }

  function adoptEngineState(state) {
    // The engine turns the effect off on media it cannot change. A state from
    // before a newer change from the extension says nothing about that change.
    if (state && !state.enabled && state.revision === stateRevision) effectEnabled = false;
  }

  // Resolves with false if the engine never answers. Turning the effect on
  // first asks an engine that hasn't answered yet, since its answer says
  // which version it is.
  function checkEngine() {
    if (engineAnswered || !effectEnabled) return Promise.resolve(true);
    return askEngine({ type: 'GET_STATE' }).then((state) => state !== null);
  }

  function applyToEngine() {
    return checkEngine()
      .then((answers) => {
        if (!answers) return null;
        if (engineOutdated) effectEnabled = false;
        return askEngine({
          type: 'APPLY',
          settings: currentSettings,
          enabled: effectEnabled,
          revision: stateRevision
        });
      })
      .then((state) => {
        adoptEngineState(state);
        return state;
      });
  }

  // Gives the engine what this script holds.
  function startEngine() {
    const enabled = effectEnabled;
    return applyToEngine().then((state) => {
      // Reporting "off" here would overwrite the remembered state for the next reload.
      if (enabled && state) notifyStateChanged(state);
      return state;
    });
  }

  function blockReasonOf(state) {
    if (!isSupportedHost) return 'unsupportedSite';
    if (!state) return 'unsupported';
    return engineOutdated ? 'outdated' : state.blockReason;
  }

  function describeState(state) {
    const reason = blockReasonOf(state);
    const playerDetected = Boolean(state?.playerDetected);
    const processingActive = Boolean(state?.processingActive);
    return {
      blocked: reason !== null,
      blockReason: reason,
      playerDetected,
      processingActive,
      pending: reason === null && effectEnabled && !processingActive
    };
  }

  function handleEngineMessage(event) {
    // Chromium leaves this script running without the extension after it is
    // turned off, and messaging it then throws.
    if (!extensionRunning()) return;
    if (event.source !== window || event.data?.channel !== CHANNEL) return;
    if (event.data.type !== 'STATE') return;
    engineAnswered = true;
    // Engines from 1.1.1 and earlier report no version.
    if (event.data.version !== VERSION) engineOutdated = true;

    const state = {
      revision: event.data.revision,
      enabled: event.data.enabled === true,
      blockReason: event.data.blockReason ?? null,
      live: event.data.live === true,
      playerDetected: event.data.playerDetected === true,
      processingActive: event.data.processingActive === true
    };
    const resolve = pendingRequests.get(event.data.requestId);
    if (resolve) {
      pendingRequests.delete(event.data.requestId);
      resolve(state);
    }
    // An engine that has been told nothing yet is off because of that, and
    // reporting it would overwrite the remembered state.
    if (event.data.notify && state.revision !== null) {
      adoptEngineState(state);
      notifyStateChanged(state);
    }
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'UPDATE_AUDIO') {
      stateRevision++;
      currentSettings = message.settings;
      effectEnabled = Boolean(message.enabled);
      if (!isSupportedHost) {
        effectEnabled = false;
        sendResponse({ success: false, ...describeState(null) });
        return true;
      }
      const revision = stateRevision;
      applyToEngine().then((state) => {
        const description = describeState(state);
        if (description.blocked && revision === stateRevision) effectEnabled = false;
        sendResponse({ success: !description.blocked, ...description });
      });
    } else if (message.type === 'GET_STATE') {
      const answer = isSupportedHost ? askEngine({ type: 'GET_STATE' }) : Promise.resolve(null);
      answer.then((state) => {
        // The tab can go to another page between the two injections. This
        // script is then in the new page alone, and the engine that a later
        // injection brings has yet to be told what this script holds.
        const told = !state || !effectEnabled || state.revision === stateRevision;
        return told ? state : startEngine().then((started) => started ?? state);
      }).then((state) => {
        sendResponse({
          enabled: effectEnabled,
          settings: currentSettings,
          live: Boolean(state?.live),
          ...describeState(state)
        });
      });
    } else if (message.type === 'YOUTUBE_PERMISSION_REVOKED') {
      stateRevision++;
      effectEnabled = false;
      const done = isSupportedHost ? applyToEngine() : Promise.resolve();
      done.then(() => sendResponse({ success: true, enabled: false }));
    }
    return true;
  });

  // The engine checks with this event that the extension is still running,
  // and turns itself off when nothing answers (see youtube-main.js).
  document.addEventListener(BRIDGE_CHECK_EVENT, (event) => {
    if (extensionRunning()) event.preventDefault();
  });

  if (!isSupportedHost) return;

  window.addEventListener('message', handleEngineMessage);
  window.postMessage({ channel: CHANNEL, type: 'BRIDGE_READY' }, '*');

  const restoreRevision = stateRevision;
  api.runtime
    .sendMessage({ type: 'GET_TAB_STATE', url: location.origin })
    .catch(() => null)
    .then((remembered) => {
      // A newer change from the popup wins over the remembered state.
      if (stateRevision !== restoreRevision) return;
      // Kept with the effect off too: a later report from this page would
      // otherwise store the defaults over them.
      if (remembered) currentSettings = remembered.settings;
      if (remembered?.enabled) {
        effectEnabled = true;
      }
      return startEngine();
    });
})();
