'use strict';

const fs = require('fs');
const { JSDOM } = require('jsdom');

const { createBrowserApi, flushPromises } = require('./browser-api');
const { loadScript, root } = require('./load-script');

async function createPopupHarness(options = {}) {
  const html = fs.readFileSync(`${root}/extension/popup.html`, 'utf8');
  const dom = new JSDOM(html, {
    url: 'https://extension.invalid/popup.html',
    runScripts: 'outside-only'
  });
  const { window } = dom;

  const harness = createBrowserApi({
    // `activeTab: null` is a window with no tab to ask.
    activeTab: options.activeTab !== undefined ? options.activeTab : {
      id: 9,
      url: 'https://www.youtube.com/watch?v=example'
    },
    local: options.local,
    session: options.session,
    manifest: options.manifest,
    grantedOrigins: options.grantedOrigins,
    permissionRequestResult: options.permissionRequestResult,
    executeScriptError: options.executeScriptError,
    runtimeResponseTimeoutMs: options.runtimeResponseTimeoutMs,
    page: options.page,
    onTabMessage(tabId, message) {
      if (options.onTabMessage) return options.onTabMessage(tabId, message);
      if (options.page) return options.page.answer(message);
      if (message.type === 'GET_STATE') return options.contentState ?? null;
      return options.applyResult ?? { success: true };
    }
  });

  if (options.localStorageUnavailable) {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new window.DOMException('Storage is disabled', 'SecurityError');
      }
    });
  } else {
    for (const [key, value] of Object.entries(options.localStorage ?? {})) {
      window.localStorage.setItem(key, value);
    }
  }

  window.chrome = harness.api;
  window.requestAnimationFrame = (callback) => {
    callback();
    return 1;
  };
  // jsdom has no layout, so nothing ever resizes.
  window.ResizeObserver = class {
    observe() {}
  };

  // For a test that needs the page changed before the popup's script runs,
  // such as its timers.
  options.beforeLoad?.(window);

  loadScript('extension/background.js', { chrome: harness.api });
  // popup.html loads settings.js before popup.js.
  window.eval(fs.readFileSync(`${root}/extension/settings.js`, 'utf8'));
  window.eval(fs.readFileSync(`${root}/extension/popup.js`, 'utf8'));
  for (let attempt = 0; attempt < 5; attempt++) await flushPromises();

  return { ...harness, dom, window };
}

module.exports = { createPopupHarness };
