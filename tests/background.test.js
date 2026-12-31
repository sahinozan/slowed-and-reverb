'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const {
  createBrowserApi,
  createYouTubePage,
  dispatchRuntimeMessage,
  flushPromises
} = require('./helpers/browser-api');
const { loadScript } = require('./helpers/load-script');

const DEFAULT_SETTINGS = {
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
};
const SLOWED = { ...DEFAULT_SETTINGS, speed: 0.8, reverb: 40 };

function setup(options = {}) {
  const harness = createBrowserApi({
    activeTab: { id: 7, url: 'https://www.youtube.com/watch?v=one' },
    ...options
  });
  options.beforeStart?.(harness);
  loadScript('extension/background.js', { chrome: harness.api, ...options.timers, ...options.globals });
  return harness;
}

function updates(calls) {
  return calls.tabMessages.filter(({ message }) => message.type === 'UPDATE_AUDIO');
}

describe('background service worker', () => {
  test('registers Spotify hooks only while optional site access is granted', async () => {
    const harness = setup({
      activeTab: { id: 7, url: 'https://open.spotify.com/track/example' }
    });

    await harness.events.installed.emit();
    assert.equal(harness.registeredContentScripts.size, 0);

    await harness.api.permissions.request({ origins: ['https://open.spotify.com/*'] });
    await flushPromises();
    assert.deepEqual([...harness.registeredContentScripts.keys()].sort(), [
      'spotify-bridge',
      'spotify-main'
    ]);
    assert.equal(harness.registeredContentScripts.get('spotify-main').world, 'MAIN');
    assert.equal(harness.registeredContentScripts.get('spotify-main').runAt, 'document_start');

    await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      { type: 'SPOTIFY_BRIDGE_READY' },
      { tab: { id: 7, url: 'https://open.spotify.com/' } }
    );

    await harness.api.permissions.remove({ origins: ['https://open.spotify.com/*'] });
    await flushPromises();
    assert.equal(harness.registeredContentScripts.size, 0);
    assert.equal(
      harness.calls.tabMessages.some(
        ({ message }) => message.type === 'SPOTIFY_PERMISSION_REVOKED'
      ),
      true
    );
  });

  test('does not clear unrelated tab state after a tracked Spotify tab navigates away', async () => {
    const settings = { ...DEFAULT_SETTINGS, reverb: 25 };
    const harness = setup({
      activeTab: { id: 7, url: 'https://www.youtube.com/watch?v=example' },
      grantedOrigins: ['https://open.spotify.com/*'],
      session: {
        'tabState:7': {
          origin: 'https://www.youtube.com',
          enabled: true,
          settings
        }
      }
    });

    await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      { type: 'SPOTIFY_BRIDGE_READY' },
      { tab: { id: 7, url: 'https://open.spotify.com/' } }
    );
    await harness.api.permissions.remove({ origins: ['https://open.spotify.com/*'] });
    await flushPromises();

    assert.deepEqual(harness.session.data['tabState:7'], {
      origin: 'https://www.youtube.com',
      enabled: true,
      settings
    });
    assert.equal(
      harness.calls.tabMessages.some(
        ({ message }) => message.type === 'SPOTIFY_PERMISSION_REVOKED'
      ),
      false
    );
  });

  test('neutralizes remembered Spotify tabs after a service worker restart', async () => {
    const harness = setup({
      grantedOrigins: ['https://open.spotify.com/*'],
      session: {
        'tabState:7': {
          origin: 'https://open.spotify.com',
          enabled: true,
          settings: SLOWED
        }
      },
      onTabMessage() {
        return { success: true };
      }
    });

    await harness.api.permissions.remove({ origins: ['https://open.spotify.com/*'] });
    await flushPromises();

    assert.equal(
      harness.calls.tabMessages.some(
        ({ message }) => message.type === 'SPOTIFY_PERMISSION_REVOKED'
      ),
      true
    );
    assert.equal(harness.session.data['tabState:7'], undefined);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);
  });

  test('reloads the active Spotify tab after optional access is granted', async () => {
    const harness = setup({
      activeTab: { id: 7, url: 'https://open.spotify.com/track/example' }
    });

    await harness.api.permissions.request({ origins: ['https://open.spotify.com/*'] });
    await flushPromises();

    assert.deepEqual(harness.calls.reloadedTabs, [7]);
    assert.deepEqual([...harness.registeredContentScripts.keys()].sort(), [
      'spotify-bridge',
      'spotify-main'
    ]);
  });

  test('routes an enabled Spotify tab through its early bridge', async () => {
    const harness = setup({
      activeTab: { id: 7, url: 'https://open.spotify.com/track/example' },
      grantedOrigins: ['https://open.spotify.com/*'],
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE'
          ? { enabled: false, settings: DEFAULT_SETTINGS, blocked: false }
          : { success: true };
      }
    });

    await harness.events.command.emit('toggle-slowed-reverb');

    assert.equal(harness.calls.executeScript.length, 0);
    assert.equal(updates(harness.calls).length, 1);
    assert.equal(updates(harness.calls)[0].message.enabled, true);
  });

  test('does not inject into sites outside the release support list', async () => {
    // Also hosts named like an object's built-in properties, and the
    // supported hosts without HTTPS.
    for (const url of [
      'https://www.twitch.tv/example',
      'https://studio.youtube.com/',
      'https://constructor/',
      'https://tostring/',
      'http://www.youtube.com/watch?v=one',
      'http://music.youtube.com/'
    ]) {
      const harness = setup({ activeTab: { id: 7, url } });

      await harness.events.command.emit('toggle-slowed-reverb');

      assert.equal(harness.calls.executeScript.length, 0);
      assert.equal(harness.calls.tabMessages.length, 0);
      assert.equal(harness.local.writes.length, 0);
    }
  });

  test('neutralizes a tracked YouTube tab when its optional permission is revoked', async () => {
    const harness = setup({
      grantedOrigins: ['https://www.youtube.com/*'],
      onTabMessage(_tabId, message) {
        if (message.type === 'GET_STATE') {
          return { enabled: false, settings: DEFAULT_SETTINGS, blocked: false };
        }
        return { success: true };
      }
    });

    await harness.events.command.emit('toggle-slowed-reverb');
    await harness.api.permissions.remove({ origins: ['https://www.youtube.com/*'] });
    await flushPromises();

    assert.equal(
      harness.calls.tabMessages.some(
        ({ message }) => message.type === 'YOUTUBE_PERMISSION_REVOKED'
      ),
      true
    );
    assert.equal(harness.session.data['tabState:7'], undefined);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);
  });

  test('neutralizes remembered YouTube tabs after a service worker restart', async () => {
    const harness = setup({
      grantedOrigins: ['https://www.youtube.com/*'],
      session: {
        'tabState:7': {
          origin: 'https://www.youtube.com',
          enabled: true,
          settings: SLOWED
        }
      },
      onTabMessage() {
        return { success: true };
      }
    });

    await harness.api.permissions.remove({ origins: ['https://www.youtube.com/*'] });
    await flushPromises();

    assert.equal(
      harness.calls.tabMessages.some(
        ({ message }) => message.type === 'YOUTUBE_PERMISSION_REVOKED'
      ),
      true
    );
    assert.equal(harness.session.data['tabState:7'], undefined);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);
  });

  test('applies the slowed preset from its keyboard command', async () => {
    const harness = setup({
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE'
          ? { enabled: false, settings: DEFAULT_SETTINGS }
          : { success: true };
      }
    });

    await harness.events.command.emit('toggle-slowed-reverb');

    assert.deepEqual(harness.local.data, SLOWED);
    assert.equal(updates(harness.calls).length, 1);
    assert.deepEqual(updates(harness.calls)[0], {
      tabId: 7,
      message: { type: 'UPDATE_AUDIO', settings: SLOWED, enabled: true }
    });
    assert.deepEqual(harness.session.data['tabState:7'], {
      origin: 'https://www.youtube.com',
      enabled: true,
      settings: SLOWED
    });
    assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);
  });

  test('keeps the toolbar icon off while a supported player is pending', async () => {
    const harness = setup({
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE'
          ? { enabled: false, settings: DEFAULT_SETTINGS }
          : {
              success: true,
              playerDetected: false,
              processingActive: false,
              pending: true
            };
      }
    });

    await harness.events.command.emit('toggle-slowed-reverb');

    assert.equal(harness.session.data['tabState:7'].enabled, true);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);
  });

  test('turns off an already active preset', async () => {
    const harness = setup({
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE'
          ? { enabled: true, settings: { ...SLOWED, speed: 0.8005 } }
          : { success: true };
      }
    });

    await harness.events.command.emit('toggle-slowed-reverb');

    assert.equal(updates(harness.calls)[0].message.enabled, false);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);
  });

  test('restores the last settings only on the same origin', async () => {
    const custom = { ...DEFAULT_SETTINGS, speed: 0.65, echo: 35 };
    const harness = setup({
      session: {
        'tabState:7': { origin: 'https://www.youtube.com', enabled: false, settings: custom }
      },
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE'
          ? { enabled: false, settings: DEFAULT_SETTINGS }
          : { success: true };
      }
    });

    await harness.events.command.emit('toggle-effect');
    assert.deepEqual(updates(harness.calls)[0].message.settings, custom);

    const crossOrigin = setup({
      activeTab: { id: 7, url: 'https://music.youtube.com/watch?v=other' },
      session: {
        'tabState:7': { origin: 'https://www.youtube.com', enabled: false, settings: custom }
      },
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE'
          ? { enabled: false, settings: DEFAULT_SETTINGS }
          : { success: true };
      }
    });

    await crossOrigin.events.command.emit('toggle-effect');
    assert.deepEqual(updates(crossOrigin.calls)[0].message.settings, SLOWED);
  });

  // A page where the effect was never used reports it as off, with every
  // setting at its default, and that is stored as what the tab had last. The
  // shortcut turned it on as it was, and nothing sounded different (issue #230).
  describe('"Toggle last preset" and settings that change nothing', () => {
    const SPOTIFY = 'https://open.spotify.com/track/example';
    const YOUTUBE = 'https://www.youtube.com/watch?v=one';
    const open = (url) => setup({
      activeTab: { id: 7, url },
      grantedOrigins: ['https://open.spotify.com/*'],
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE'
          ? { enabled: false, settings: DEFAULT_SETTINGS, blocked: false }
          : { success: true };
      }
    });
    const pageReports = async (harness, url, settings) => {
      await dispatchRuntimeMessage(
        harness.events.runtimeMessage,
        { type: 'CONTENT_STATE_CHANGED', enabled: false, settings, processingActive: false },
        { id: 'example', tab: { id: 7, url } }
      );
      await flushPromises();
    };
    const popupSends = (harness, url, settings, enabled) => dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      { type: 'APPLY_TO_TAB', tabId: 7, url, settings, enabled },
      { id: 'example', url: 'chrome-extension://example/popup.html' }
    );
    const turnedOnWith = async (harness) => {
      await harness.events.command.emit('toggle-effect');
      const { message } = updates(harness.calls).at(-1);
      assert.equal(message.enabled, true);
      return { ...message.settings };
    };

    for (const [site, url] of [['Spotify', SPOTIFY], ['YouTube', YOUTUBE]]) {
      test(`turns on Slowed + Reverb on ${site} after a page without the effect reported itself`, async () => {
        const harness = open(url);
        await pageReports(harness, url, DEFAULT_SETTINGS);
        // The report is still stored: in a tab without a record the popup
        // turns the effect on by itself.
        assert.deepEqual(harness.session.data['tabState:7'], {
          origin: new URL(url).origin,
          enabled: false,
          settings: DEFAULT_SETTINGS
        });

        assert.deepEqual(await turnedOnWith(harness), SLOWED);
      });
    }

    test('turns on Slowed + Reverb when Reset Defaults was the last change before the effect went off', async () => {
      const harness = open(YOUTUBE);
      await popupSends(harness, YOUTUBE, { ...DEFAULT_SETTINGS, speed: 0.65 }, true);
      await popupSends(harness, YOUTUBE, DEFAULT_SETTINGS, true);
      await popupSends(harness, YOUTUBE, DEFAULT_SETTINGS, false);
      assert.deepEqual(await turnedOnWith(harness), SLOWED);
    });

    test('turns a preset that was turned off back on, also after the page has reported it', async () => {
      const nightcore = { ...DEFAULT_SETTINGS, speed: 1.2 };
      const harness = open(SPOTIFY);
      await popupSends(harness, SPOTIFY, nightcore, true);
      await popupSends(harness, SPOTIFY, nightcore, false);
      await pageReports(harness, SPOTIFY, nightcore);
      assert.deepEqual(await turnedOnWith(harness), nightcore);
    });

    test('turns settings with a single change back on', async () => {
      for (const change of [{ speed: 0.99 }, { width: 160 }, { eqLow: 1 }]) {
        const settings = { ...DEFAULT_SETTINGS, ...change };
        const harness = open(YOUTUBE);
        await popupSends(harness, YOUTUBE, settings, false);
        assert.deepEqual(await turnedOnWith(harness), settings);
      }
    });
  });

  test('does nothing when the content script reports a blocked page', async () => {
    const harness = setup({
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE' ? { blocked: true, blockReason: 'drm' } : null;
      }
    });

    await harness.events.command.emit('toggle-nightcore');

    assert.equal(updates(harness.calls).length, 0);
    assert.equal(harness.local.writes.length, 0);
  });

  // A shortcut works while the popup is open, and the popup shows the tab as
  // it was when it last looked (issue #181). So the background script tells
  // it, once the change has been made.
  describe('telling an open popup about a shortcut', () => {
    const freshTab = (updateAnswer) => (_tabId, message) =>
      message.type === 'GET_STATE'
        ? { enabled: false, settings: DEFAULT_SETTINGS, blocked: false }
        : updateAnswer;
    // What the popup would hear, with how many changes the tab had been
    // sent by then.
    const listen = (options) => {
      const heard = [];
      const harness = setup({
        ...options,
        onRuntimeMessage(message) {
          // Copied, as the script's own objects aren't this file's.
          heard.push({ message: { ...message }, changesSent: updates(harness.calls).length });
        }
      });
      return { harness, heard };
    };

    test('says which tab, after the change has been sent', async () => {
      const { harness, heard } = listen({ onTabMessage: freshTab({ success: true }) });

      await harness.events.command.emit('toggle-slowed-reverb');
      assert.deepEqual(heard, [{ message: { type: 'SHORTCUT_APPLIED', tabId: 7 }, changesSent: 1 }]);

      await harness.events.command.emit('toggle-effect');
      assert.equal(heard.length, 2);
      assert.deepEqual(heard[1], { message: { type: 'SHORTCUT_APPLIED', tabId: 7 }, changesSent: 2 });
    });

    // The popup asks the tab when it hears this, so the tab must have the
    // change by then, not only have been sent it.
    test("says nothing until the tab has answered the change", async () => {
      let answerChange;
      const { harness, heard } = listen({
        onTabMessage(_tabId, message) {
          if (message.type === 'GET_STATE') {
            return { enabled: false, settings: DEFAULT_SETTINGS, blocked: false };
          }
          return new Promise((resolve) => {
            answerChange = () => resolve({ success: true });
          });
        }
      });

      const handled = harness.events.command.emit('toggle-slowed-reverb');
      for (let attempt = 0; attempt < 8; attempt++) await flushPromises();
      assert.equal(updates(harness.calls).length, 1);
      assert.deepEqual(heard, []);

      answerChange();
      await handled;
      assert.equal(heard.length, 1);
    });

    test('says so too when the tab refused the change', async () => {
      const { harness, heard } = listen({
        onTabMessage: freshTab({ success: false, blocked: true, blockReason: 'drm' })
      });

      await harness.events.command.emit('toggle-nightcore');
      assert.deepEqual(heard, [{ message: { type: 'SHORTCUT_APPLIED', tabId: 7 }, changesSent: 1 }]);
    });

    test('says nothing for a shortcut that changed nothing', async () => {
      const { harness, heard } = listen({
        onTabMessage(_tabId, message) {
          return message.type === 'GET_STATE' ? { blocked: true, blockReason: 'drm' } : null;
        }
      });

      await harness.events.command.emit('toggle-nightcore');
      assert.deepEqual(heard, []);
    });

    // With no popup open the browser rejects the message: nothing received it.
    test('changes the tab all the same when no popup is open to hear of it', async () => {
      const harness = setup({
        onTabMessage: freshTab({ success: true }),
        async onRuntimeMessage() {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
      });

      await harness.events.command.emit('toggle-slowed-reverb');
      await flushPromises();
      assert.equal(updates(harness.calls).length, 1);
      assert.equal(harness.session.data['tabState:7'].enabled, true);
    });
  });

  // The popup shows a tab as it was after a certain shortcut, and names that
  // one with each change. A change made on top of settings from before the
  // tab's last shortcut would undo the shortcut, so it is left out, and the
  // popup is told.
  // The tests here that hold an answer back wait for it with no limit of
  // real time, so the group has a deadline, which its tests share.
  describe('a change the popup made on top of settings from before a shortcut', { timeout: 20_000 }, () => {
    const NIGHTCORE = { ...DEFAULT_SETTINGS, speed: 1.2 };
    const popup = { id: 'example', url: 'chrome-extension://example/popup.html' };
    // A tab that keeps what it is set to. The script's own objects aren't
    // this file's, so settings are copied before they are compared.
    const livingTab = () => {
      const tab = { enabled: false, settings: DEFAULT_SETTINGS };
      return {
        tab,
        onTabMessage(_tabId, message) {
          if (message.type === 'GET_STATE') return { ...tab, blocked: false };
          Object.assign(tab, { enabled: message.enabled, settings: message.settings });
          return { success: true };
        }
      };
    };
    const ask = (harness, message) => dispatchRuntimeMessage(
      harness.events.runtimeMessage, message, popup, null
    );
    const change = (harness, fields) => ask(harness, {
      type: 'APPLY_TO_TAB', tabId: 7, url: 'https://www.youtube.com/watch?v=one',
      settings: SLOWED, enabled: true, ...fields
    });
    // The tab's last shortcut, as the popup is given it when it waits.
    const shortcutOf = async (harness, tabId = 7) =>
      (await ask(harness, { type: 'WAIT_FOR_TAB', tabId })).shortcut;
    const settle = async () => {
      for (let attempt = 0; attempt < 8; attempt++) await flushPromises();
    };
    // The answer, if it comes without anything else having to happen first,
    // and otherwise PENDING. A test that waited for an answer that is held
    // back would never end.
    const PENDING = Symbol('no answer yet');
    const atOnce = (answer) => Promise.race([answer, settle().then(() => PENDING)]);
    const withShortcut = async () => {
      const { tab, onTabMessage } = livingTab();
      const harness = setup({ onTabMessage, onRuntimeMessage() {} });
      const before = await shortcutOf(harness);
      await harness.events.command.emit('toggle-nightcore');
      return { harness, tab, before };
    };

    test('names each shortcut that changed a tab, and not one that changed nothing', async () => {
      const { harness, before } = await withShortcut();
      assert.equal(before, null);
      const first = await shortcutOf(harness);
      assert.equal(typeof first, 'string');
      assert.equal(await shortcutOf(harness, 8), null);

      await harness.events.command.emit('toggle-effect');
      const second = await shortcutOf(harness);
      assert.equal(typeof second, 'string');
      assert.notEqual(second, first);

      const blocked = setup({
        onTabMessage: () => ({ blocked: true, blockReason: 'drm' }),
        onRuntimeMessage() {}
      });
      await blocked.events.command.emit('toggle-nightcore');
      assert.equal(await shortcutOf(blocked), null);
    });

    test('is left out, and the popup is told', async () => {
      const { harness, tab, before } = await withShortcut();

      const answer = await change(harness, { shortcut: before });
      assert.deepEqual({ ...answer }, { success: false, superseded: true });
      assert.equal(updates(harness.calls).length, 1);
      assert.deepEqual({ ...tab.settings }, NIGHTCORE);
      assert.deepEqual({ ...harness.session.data['tabState:7'].settings }, NIGHTCORE);
    });

    test('is left out when it was made after an earlier shortcut, not the last', async () => {
      const { harness, tab } = await withShortcut();
      const first = await shortcutOf(harness);
      await harness.events.command.emit('toggle-nightcore');
      assert.equal(tab.enabled, false);

      const answer = await change(harness, { shortcut: first });
      assert.equal(answer.superseded, true);
      assert.equal(tab.enabled, false);
    });

    test('is taken when it was made on top of what the shortcut left', async () => {
      const { harness, tab } = await withShortcut();

      const answer = await change(harness, { shortcut: await shortcutOf(harness) });
      assert.equal(answer.success, true);
      assert.deepEqual({ ...tab.settings }, SLOWED);
    });

    test('is taken on a tab no shortcut has changed', async () => {
      const { harness } = await withShortcut();

      const answer = await change(harness, { tabId: 8, shortcut: null });
      assert.equal(answer.success, true);
      assert.equal(updates(harness.calls).length, 2);
    });

    // The website's popup and the tests' stand-ins name no shortcut.
    test('is taken when it names nothing', async () => {
      const { harness, tab } = await withShortcut();

      const answer = await change(harness, {});
      assert.equal(answer.success, true);
      assert.deepEqual({ ...tab.settings }, SLOWED);
    });

    // The tab's changes are made one after another, so a change of the
    // popup's that comes while the shortcut's is still being made would be
    // made after it. And what the popup reads from the tab meanwhile would
    // be from before the shortcut, so the popup is made to wait.
    test('is left out while the shortcut is still being made, and the popup waits for the shortcut', async () => {
      let answerShortcut;
      const harness = setup({
        onTabMessage(_tabId, message) {
          if (message.type === 'GET_STATE') {
            return { enabled: false, settings: DEFAULT_SETTINGS, blocked: false };
          }
          return new Promise((resolve) => {
            answerShortcut = () => resolve({ success: true });
          });
        },
        onRuntimeMessage() {}
      });
      const before = await shortcutOf(harness);
      const handled = harness.events.command.emit('toggle-nightcore');
      await settle();
      assert.equal(updates(harness.calls).length, 1);

      const answer = await atOnce(change(harness, { shortcut: before }));
      assert.notEqual(answer, PENDING);
      assert.equal(answer.superseded, true);

      const waited = shortcutOf(harness);
      assert.equal(await atOnce(waited), PENDING);

      answerShortcut();
      await handled;
      assert.equal(typeof (await atOnce(waited)), 'string');
      assert.equal(updates(harness.calls).length, 1);
    });

    // A second shortcut begins while the popup waits for the first. What
    // the popup then reads from the tab may be from before the second one,
    // so it is given the first, as when it asked, and a change it makes on
    // top of that is left out.
    test('gives the popup the shortcut that was the last when it began to wait', async () => {
      const answers = [];
      const harness = setup({
        onTabMessage(_tabId, message) {
          if (message.type === 'GET_STATE') {
            return { enabled: false, settings: DEFAULT_SETTINGS, blocked: false };
          }
          return new Promise((resolve) => answers.push(() => resolve({ success: true })));
        },
        onRuntimeMessage() {}
      });
      const first = harness.events.command.emit('toggle-nightcore');
      await settle();

      const waited = shortcutOf(harness);
      await settle();
      const second = harness.events.command.emit('toggle-slowed-reverb');
      assert.equal(await atOnce(waited), PENDING);

      answers.shift()();
      await first;
      const given = await atOnce(waited);
      assert.equal(typeof given, 'string');
      const answer = await atOnce(change(harness, { shortcut: given }));
      assert.notEqual(answer, PENDING);
      assert.equal(answer.superseded, true);

      // The second shortcut's change has reached the tab by now.
      await settle();
      answers.shift()();
      await second;
      assert.notEqual(await shortcutOf(harness), given);
    });

    // The browser stops this script when it has had nothing to do for a
    // while, and starts it again for the next message. Nothing of the
    // shortcuts is stored, so it then remembers none, and a popup that is
    // still open can go on changing the tab.
    test('is taken after the background script has been started again', async () => {
      const { tab, onTabMessage } = livingTab();
      const first = setup({ onTabMessage, onRuntimeMessage() {} });
      await first.events.command.emit('toggle-nightcore');
      const seen = await shortcutOf(first);
      assert.deepEqual(Object.keys(first.session.data), ['tabState:7']);

      const again = setup({ onTabMessage, onRuntimeMessage() {}, session: first.session.data });
      assert.equal(await shortcutOf(again), null);
      const answer = await change(again, { shortcut: seen });
      assert.equal(answer.success, true);
      assert.deepEqual({ ...tab.settings }, SLOWED);
    });

    // After a restart the count begins again. The first shortcut then must
    // not be taken for the first one of the run before, which an open popup
    // has seen.
    test('is left out after a restart when a new shortcut has changed the tab', async () => {
      const { tab, onTabMessage } = livingTab();
      const first = setup({ onTabMessage, onRuntimeMessage() {} });
      await first.events.command.emit('toggle-slowed-reverb');
      const seen = await shortcutOf(first);

      const again = setup({ onTabMessage, onRuntimeMessage() {}, session: first.session.data });
      await again.events.command.emit('toggle-nightcore');
      assert.notEqual(await shortcutOf(again), seen);
      const answer = await change(again, { shortcut: seen });
      assert.equal(answer.superseded, true);
      assert.deepEqual({ ...tab.settings }, NIGHTCORE);
    });

    test('is taken after the tab has closed and its number is used again', async () => {
      const { harness, tab, before } = await withShortcut();

      await harness.events.tabRemoved.emit(7);
      await flushPromises();
      assert.equal(await shortcutOf(harness), null);
      const answer = await change(harness, { shortcut: before });
      assert.equal(answer.success, true);
      assert.deepEqual({ ...tab.settings }, SLOWED);
    });

    test('answers the wait only for the extension\'s own pages', async () => {
      const { harness } = await withShortcut();
      const fromPage = await dispatchRuntimeMessage(
        harness.events.runtimeMessage,
        { type: 'WAIT_FOR_TAB', tabId: 7 },
        { id: 'example', tab: { id: 7, url: 'https://www.youtube.com/watch?v=one' } }
      );
      assert.equal(fromPage, undefined);
    });
  });

  test('tracks content state, answers recall requests, and forgets closed tabs', async () => {
    const harness = setup();
    const settings = { ...DEFAULT_SETTINGS, width: 160 };

    await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      {
        type: 'CONTENT_STATE_CHANGED',
        enabled: true,
        settings,
        origin: 'https://www.youtube.com'
      },
      { tab: { id: 7, url: 'https://www.youtube.com/watch?v=private' } }
    );
    await flushPromises();

    assert.deepEqual(harness.session.data['tabState:7'], {
      origin: 'https://www.youtube.com',
      enabled: true,
      settings
    });
    assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);

    const recalled = await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      { type: 'GET_TAB_STATE', url: 'https://www.youtube.com/watch?v=another' },
      { tab: { id: 7, url: 'https://www.youtube.com/watch?v=another' } }
    );
    assert.deepEqual({ ...recalled.settings }, settings);

    await harness.events.tabRemoved.emit(7);
    assert.equal(harness.session.data['tabState:7'], undefined);
  });

  test('rejects cross-tab actions from content scripts and normalizes reported settings', async () => {
    const harness = setup();

    const rejected = await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      {
        type: 'APPLY_TO_TAB',
        tabId: 99,
        url: 'https://www.youtube.com/watch?v=other',
        settings: SLOWED,
        enabled: true
      },
      { tab: { id: 7, url: 'https://www.youtube.com/watch?v=one' } }
    );

    assert.equal(rejected, undefined);
    assert.equal(harness.calls.tabMessages.length, 0);

    await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      {
        type: 'CONTENT_STATE_CHANGED',
        enabled: true,
        settings: {
          ...DEFAULT_SETTINGS,
          speed: 99,
          reverb: Number.POSITIVE_INFINITY,
          keepPitch: 'yes'
        }
      },
      { tab: { id: 7, url: 'https://www.youtube.com/watch?v=one' } }
    );
    await flushPromises();

    assert.equal(harness.session.data['tabState:7'].settings.speed, 1.5);
    assert.equal(harness.session.data['tabState:7'].settings.reverb, 0);
    assert.equal(harness.session.data['tabState:7'].settings.keepPitch, false);
  });

  test('allows packaged Chromium and Firefox popup messages with active-tab context', async () => {
    for (const popupUrl of [
      'chrome-extension://example/popup.html',
      'moz-extension://example/popup.html'
    ]) {
      const harness = setup({
        onTabMessage(_tabId, message) {
          return message.type === 'UPDATE_AUDIO' ? { success: true } : null;
        }
      });

      const response = await dispatchRuntimeMessage(
        harness.events.runtimeMessage,
        {
          type: 'APPLY_TO_TAB',
          tabId: 7,
          url: 'https://www.youtube.com/watch?v=one',
          settings: SLOWED,
          enabled: true
        },
      {
        id: 'example',
        url: popupUrl,
          tab: { id: 7, url: 'https://www.youtube.com/watch?v=one' }
        }
      );

      assert.equal(response.success, true, popupUrl);
      assert.equal(updates(harness.calls).length, 1, popupUrl);
    }
  });

  test('rejects a popup-shaped sender from a different extension', async () => {
    const harness = setup();

    const response = await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      {
        type: 'APPLY_TO_TAB',
        tabId: 7,
        url: 'https://www.youtube.com/watch?v=one',
        settings: SLOWED,
        enabled: true
      },
      { id: 'different-extension', url: 'chrome-extension://different-extension/popup.html' }
    );

    assert.equal(response, undefined);
    assert.equal(harness.calls.tabMessages.length, 0);
  });

  // Going back to a page kept in the back/forward cache reports the effect
  // and ends the page load at about the same time.
  test("keeps a report's icon when a page load that began before it ends after it", async () => {
    const harness = setup({
      activeTab: { id: 7, url: 'https://open.spotify.com/' },
      grantedOrigins: ['https://open.spotify.com/*'],
      session: {
        'tabState:7': { origin: 'https://www.youtube.com', enabled: false, settings: SLOWED }
      }
    });
    // Like a browser, answer one question to the storage after another.
    let asked = Promise.resolve();
    for (const name of ['get', 'set']) {
      const original = harness.session[name].bind(harness.session);
      harness.session[name] = (...args) => {
        asked = asked.then(flushPromises).then(() => original(...args));
        return asked;
      };
    }

    const loaded = harness.events.tabUpdated.emit(
      7,
      { status: 'complete' },
      { id: 7, url: 'https://open.spotify.com/' }
    );
    await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      {
        type: 'CONTENT_STATE_CHANGED',
        enabled: true,
        settings: SLOWED,
        origin: 'https://open.spotify.com',
        playerDetected: true,
        processingActive: true
      },
      { id: 'example', tab: { id: 7, url: 'https://open.spotify.com/' } }
    );
    await loaded;
    await asked;
    await flushPromises();

    assert.equal(harness.session.data['tabState:7'].enabled, true);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);
  });

  test('uses a validated reported origin when the browser omits the sender tab URL', async () => {
    const harness = setup();
    const settings = { ...DEFAULT_SETTINGS, pan: -50 };

    await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      {
        type: 'CONTENT_STATE_CHANGED',
        enabled: true,
        settings,
        origin: 'https://www.youtube.com'
      },
      { tab: { id: 7 } }
    );
    await flushPromises();

    const recalled = await dispatchRuntimeMessage(
      harness.events.runtimeMessage,
      { type: 'GET_TAB_STATE', url: 'https://www.youtube.com' },
      { tab: { id: 7 } }
    );

    assert.deepEqual({ ...recalled.settings }, settings);
  });

  // The browser otherwise holds the scripts back until the page has nearly
  // loaded, and a shortcut would do nothing until then.
  test('puts the scripts into the page at once, also while it loads', async () => {
    const harness = setup({
      async onTabMessage(_tabId, message) {
        if (harness.calls.executeScript.length === 0) throw new Error('Receiving end does not exist.');
        return message.type === 'GET_STATE'
          ? { enabled: false, settings: DEFAULT_SETTINGS, blocked: false, live: false }
          : { success: true };
      }
    });

    await harness.events.command.emit('toggle-slowed-reverb');
    assert.equal(updates(harness.calls).at(-1).message.settings.speed, 0.8);
    const { executeScript } = harness.calls;
    assert.deepEqual(executeScript.map(({ files }) => files).slice(0, 2), [['youtube-main.js'], ['settings.js', 'content.js']]);
    assert.ok(executeScript.every(({ injectImmediately }) => injectImmediately === true));
  });

  test('updates the icon across tab loading and activation', async () => {
    const harness = setup({
      session: {
        'tabState:7': { origin: 'https://www.youtube.com', enabled: true, settings: SLOWED }
      },
      onTabMessage(_tabId, message) {
        return message.type === 'GET_STATE' ? { enabled: true, settings: SLOWED } : null;
      }
    });

    await harness.events.tabUpdated.emit(
      7,
      { status: 'loading' },
      { url: 'https://www.youtube.com' }
    );
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);

    await harness.events.tabUpdated.emit(
      7,
      { status: 'complete' },
      { url: 'https://www.youtube.com/watch?v=example' }
    );
    assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);

    await harness.events.tabActivated.emit({ tabId: 7 });
    assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);
  });

  // As for a change of the settings: a page without a song has no effect yet.
  test('keeps the icon off when a tab is loaded or shown while the effect waits for a song', async () => {
    let processingActive = false;
    const harness = setup({
      session: {
        'tabState:7': { origin: 'https://www.youtube.com', enabled: true, settings: SLOWED }
      },
      onTabMessage: () => ({ enabled: true, settings: SLOWED, processingActive })
    });
    const icons = async () => {
      harness.calls.icons.length = 0;
      await harness.events.tabUpdated.emit(7, { status: 'complete' }, { url: 'https://www.youtube.com/' });
      await harness.events.tabActivated.emit({ tabId: 7 });
      return harness.calls.icons.map(({ path }) => path[16]);
    };

    assert.deepEqual(await icons(), ['assets/icon16-off.png', 'assets/icon16-off.png']);
    processingActive = true;
    assert.deepEqual(await icons(), ['assets/icon16.png', 'assets/icon16.png']);
  });

  // The page can stop the effect itself, on a song it can't change.
  test('turns the icon off when the page reports that its effect has stopped', async () => {
    const harness = setup();
    const iconAfterReport = async (state) => {
      await dispatchRuntimeMessage(
        harness.events.runtimeMessage,
        { type: 'CONTENT_STATE_CHANGED', settings: SLOWED, origin: 'https://www.youtube.com', ...state },
        { tab: { id: 7, url: 'https://www.youtube.com/watch?v=one' } }
      );
      await flushPromises();
      const { tabId, path } = harness.calls.icons.at(-1);
      return [harness.calls.icons.length, tabId, path[16]];
    };

    assert.deepEqual(await iconAfterReport({ enabled: true, processingActive: true }), [1, 7, 'assets/icon16.png']);
    assert.deepEqual(await iconAfterReport({ enabled: false, processingActive: false }), [2, 7, 'assets/icon16-off.png']);
    assert.equal(harness.session.data['tabState:7'].enabled, false);
  });

  // Of two quick loads, the second can come between the two injections of the
  // first. content.js is then in the new page without the audio engine, and
  // answers, but has nothing to restore the effect with.
  test('puts the audio engine into a loaded page that has only content.js', async () => {
    const engineIsIn = () => harness.calls.executeScript.some(({ files }) => files.includes('youtube-main.js'));
    const harness = setup({
      session: {
        'tabState:7': { origin: 'https://www.youtube.com', enabled: true, settings: SLOWED }
      },
      onTabMessage: () => (engineIsIn()
        ? { enabled: true, settings: SLOWED, blocked: false }
        : { enabled: true, settings: SLOWED, blocked: true, blockReason: 'unsupported' })
    });

    for (const status of ['loading', 'complete']) {
      await harness.events.tabUpdated.emit(7, { status }, { url: 'https://www.youtube.com/watch?v=example' });
    }
    assert.equal(engineIsIn(), true);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);
  });

  test('does not inject on navigation when a tab has no enabled state to restore', async () => {
    const harness = setup();

    await harness.events.tabUpdated.emit(
      7,
      { status: 'complete' },
      { url: 'https://www.youtube.com/watch?v=example' }
    );
    await harness.events.tabActivated.emit({ tabId: 7 });

    assert.equal(harness.calls.executeScript.length, 0);
    assert.equal(harness.calls.tabMessages.length, 0);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);
  });

  // Chromium starts this script for each tab event it listens to, in any tab
  // of any site. It may miss only events that change nothing for the user.
  describe('listening to the tabs', () => {
    const ALL = ['loads', 'switches', 'closes', 'new ids'];
    const YOUTUBE = 'https://www.youtube.com/watch?v=example';
    const CHROMIUM = { ServiceWorkerGlobalScope: class {} };
    const stored = (enabled) => ({
      'tabState:7': { origin: 'https://www.youtube.com', enabled, settings: SLOWED }
    });
    const settle = async () => {
      for (let attempt = 0; attempt < 8; attempt++) await flushPromises();
    };
    const listensTo = ({ events }) => Object.entries({
      loads: events.tabUpdated,
      switches: events.tabActivated,
      closes: events.tabRemoved,
      'new ids': events.tabReplaced
    }).filter(([, event]) => event.listeners.length > 0).map(([name]) => name);
    // A page answers once it has the scripts, and with the effect on.
    const begin = (options) => {
      const harness = setup({
        globals: CHROMIUM,
        onTabMessage(tabId, message) {
          const scripts = harness.calls.executeScript.filter(({ target }) => target.tabId === tabId);
          if (!scripts.some(({ files }) => files.includes('content.js'))) {
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          return message.type === 'GET_STATE' ? { enabled: true, settings: SLOWED } : { success: true };
        },
        ...options
      });
      return harness;
    };
    const apply = (harness, enabled, tabId = 7) => harness.api.runtime.sendMessage({
      type: 'APPLY_TO_TAB', tabId, url: YOUTUBE, settings: SLOWED, enabled
    });
    // Whether a reload puts the scripts and the icon back.
    const reloadRestores = async (harness) => {
      harness.calls.executeScript.length = 0;
      for (const status of ['loading', 'complete']) {
        await harness.events.tabUpdated.emit(7, { status }, { id: 7, url: YOUTUBE });
      }
      return harness.calls.executeScript.length === 2 &&
        harness.calls.icons.at(-1).path[16].endsWith('icon16.png');
    };

    test('lasts from before the effect is stored until it is off in every tab', async () => {
      const harness = begin();
      await settle();
      assert.deepEqual(listensTo(harness), []);

      let whenStored;
      const set = harness.session.set.bind(harness.session);
      harness.session.set = (values) => {
        whenStored ??= listensTo(harness);
        return set(values);
      };
      await apply(harness, true, 7);
      assert.deepEqual(whenStored, ALL);
      await apply(harness, true, 8);
      await apply(harness, false, 8);
      await settle();
      assert.deepEqual(listensTo(harness), ALL);
      assert.equal(await reloadRestores(harness), true);

      // Both tabs are remembered until they close. Till then a switch to one
      // corrects its icon, should the one for "on" have come after "off".
      await apply(harness, false, 7);
      await settle();
      assert.deepEqual(listensTo(harness), ['switches', 'closes', 'new ids']);
      await harness.events.tabRemoved.emit(7);
      await harness.events.tabRemoved.emit(8);
      await settle();
      assert.deepEqual(harness.session.data, {});
      assert.deepEqual(listensTo(harness), []);
    });

    // Chromium can throw a hidden tab's page away to save memory, and give the
    // tab a new id with that.
    test('takes the effect along when a tab gets a new id, and ends when that one closes', async () => {
      const harness = begin({ activeTab: { id: 8, url: YOUTUBE }, session: stored(true) });
      await harness.events.tabReplaced.emit(8, 7);
      await settle();
      assert.deepEqual(harness.session.data, { 'tabState:8': stored(true)['tabState:7'] });
      assert.deepEqual(listensTo(harness), ALL);

      for (const status of ['loading', 'complete']) {
        await harness.events.tabUpdated.emit(8, { status }, { id: 8, url: YOUTUBE });
      }
      assert.equal(harness.calls.executeScript.length, 2);
      assert.equal(harness.calls.icons.at(-1).tabId, 8);
      assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);

      await harness.events.tabRemoved.emit(8);
      await settle();
      assert.deepEqual(harness.session.data, {});
      assert.deepEqual(listensTo(harness), []);
    });

    test('has the state for a new id before anything asks for it, and after a second new id too', async () => {
      const harness = begin({ activeTab: { id: 9, url: YOUTUBE }, session: stored(true) });
      harness.events.tabReplaced.emit(8, 7);
      harness.events.tabReplaced.emit(9, 8);
      harness.events.tabActivated.emit({ tabId: 9 });
      const remembered = await dispatchRuntimeMessage(
        harness.events.runtimeMessage,
        { type: 'GET_TAB_STATE', url: YOUTUBE },
        { tab: { id: 9, url: YOUTUBE } }
      );
      assert.equal(remembered.enabled, true);
      await settle();
      assert.match(harness.calls.icons.at(-1).path[16], /icon16\.png$/);
      assert.deepEqual(Object.keys(harness.session.data), ['tabState:9']);
    });

    test('goes on with the other tabs when the state of one with a new id is lost', async () => {
      const other = { 'tabState:9': stored(true)['tabState:7'] };
      const harness = begin({ session: { ...stored(true), ...other } });
      const set = harness.session.set.bind(harness.session);
      harness.session.set = async () => { throw new Error('storage is full'); };
      harness.events.tabReplaced.emit(8, 7);
      await settle();
      harness.session.set = set;
      assert.deepEqual(harness.session.data, other);
      const remembered = await dispatchRuntimeMessage(
        harness.events.runtimeMessage,
        { type: 'GET_TAB_STATE', url: YOUTUBE },
        { tab: { id: 9, url: YOUTUBE } }
      );
      assert.equal(remembered.enabled, true);
    });

    test('forgets a tab that closes just as it gets a new id', async () => {
      const harness = begin({ session: stored(true) });
      harness.events.tabReplaced.emit(8, 7);
      harness.events.tabRemoved.emit(8);
      await settle();
      assert.deepEqual(harness.session.data, {});
      assert.deepEqual(listensTo(harness), []);
    });

    // The browser hands the event that starts the script only to listeners
    // that are there by the end of the script's first run.
    test('misses no event that starts the script', async () => {
      const reloaded = begin({ session: stored(true) });
      assert.equal(await reloadRestores(reloaded), true);
      await settle();
      assert.deepEqual(listensTo(reloaded), ALL);

      const closed = begin({ session: stored(false) });
      await closed.events.tabRemoved.emit(7);
      await settle();
      assert.deepEqual(closed.session.data, {});
    });

    test('goes by a change that comes while the stored states are being read', async () => {
      const harness = begin();
      await settle();
      const get = harness.session.get.bind(harness.session);
      let answer;
      harness.session.get = async (query) => {
        const states = await get(query);
        if (query === null && !answer) await new Promise((resolve) => { answer = resolve; });
        return states;
      };

      await apply(harness, false);
      await settle();
      await apply(harness, true);
      await settle();
      answer();
      await settle();
      assert.equal(await reloadRestores(harness), true);
    });

    // The state may be stored all the same.
    for (const [name, end] of [
      ['fails', () => Promise.reject(new Error('storage is gone'))],
      ['never ends', () => new Promise(() => {})]
    ]) {
      test(`goes on when reading the stored states ${name}`, async () => {
        const harness = begin({
          session: stored(true),
          beforeStart({ session }) {
            const get = session.get.bind(session);
            session.get = (query) => (query === null ? end() : get(query));
          }
        });
        await settle();
        assert.deepEqual(listensTo(harness), ALL);
        assert.equal(await reloadRestores(harness), true);
      });

      test(`goes on when storing a state ${name}`, async () => {
        const harness = begin();
        await settle();
        const set = harness.session.set.bind(harness.session);
        harness.session.set = async (values) => {
          harness.session.set = set;
          await set(values);
          return end();
        };
        apply(harness, true).catch(() => {});
        await settle();
        assert.equal(await reloadRestores(harness), true);

        await apply(harness, false, 8);
        await settle();
        assert.equal(await reloadRestores(harness), true);
      });
    }

    test('begins again when a state is stored later than a newer one', async () => {
      const harness = begin();
      await settle();
      const set = harness.session.set.bind(harness.session);
      let store;
      harness.session.set = async (values) => {
        harness.session.set = set;
        await new Promise((resolve) => { store = resolve; });
        return set(values);
      };

      apply(harness, true);
      await settle();
      await apply(harness, false, 8);
      await settle();
      store();
      await settle();
      assert.equal(await reloadRestores(harness), true);
    });

    // Firefox starts the script only for listeners that were there when it
    // started, so one that is added again could be missed.
    test('never ends in Firefox', async () => {
      const harness = begin({ globals: {}, beforeStart: ({ api }) => { delete api.tabs.onReplaced; } });
      await apply(harness, true);
      await apply(harness, false);
      await harness.events.tabRemoved.emit(7);
      await settle();
      assert.deepEqual(listensTo(harness), ['loads', 'switches', 'closes']);
    });
  });

  test('does not record activation when applying to the page fails', async () => {
    const harness = setup({
      onTabMessage(_tabId, message) {
        if (message.type === 'GET_STATE') {
          return { enabled: false, settings: DEFAULT_SETTINGS, blocked: false };
        }
        return null;
      }
    });

    await harness.events.command.emit('toggle-slowed-reverb');

    assert.equal(harness.local.writes.length, 0);
    assert.equal(harness.session.data['tabState:7'], undefined);
    assert.match(harness.calls.icons.at(-1).path[16], /icon16-off\.png$/);
  });

  // What the popup sends while a control moves.
  const change = (harness, speed, enabled = true) => harness.api.runtime.sendMessage({
    type: 'APPLY_TO_TAB',
    tabId: 7,
    url: 'https://www.youtube.com/watch?v=one',
    settings: { ...DEFAULT_SETTINGS, speed },
    enabled
  });
  const speeds = (page) => page.changes.map(({ settings }) => settings.speed);

  describe('putting the scripts into a page', () => {
    test('happens once, however many changes follow', async () => {
      const page = createYouTubePage();
      const harness = setup({ page });

      for (const speed of [0.9, 0.8, 0.7]) await change(harness, speed);

      // The engine and content.js, for the first change.
      assert.equal(harness.calls.executeScript.length, 2);
      assert.deepEqual(speeds(page), [0.9, 0.8, 0.7]);
    });

    test('happens again once the page has loaded anew', async () => {
      const page = createYouTubePage();
      const harness = setup({ page });

      await change(harness, 0.9);
      page.load();
      assert.equal((await change(harness, 0.8)).success, true);
      assert.equal(harness.calls.executeScript.length, 4);
      assert.deepEqual(speeds(page), [0.9, 0.8]);
    });

    for (const [name, missing] of [
      // Firefox removes content.js when the extension is turned off, and the
      // engine stays. Chromium's stays too, but can no longer be reached.
      ['content.js is missing next to the engine', { engine: true }],
      // The page changed between the two scripts.
      ['the engine is missing next to content.js', { bridge: true }]
    ]) {
      test(`happens when ${name}`, async () => {
        const page = createYouTubePage(missing);
        const harness = setup({ page });

        assert.equal((await change(harness, 0.8)).success, true);
        assert.deepEqual(speeds(page), [0.8]);
      });
    }

    test('fails on a page the browser keeps the extension out of', async () => {
      const page = createYouTubePage({ accessible: false });
      const harness = setup({ page });

      const answer = await change(harness, 0.8);
      assert.equal(answer.success, false);
      assert.equal(answer.blockReason, 'unsupported');
      assert.equal(harness.session.data['tabState:7'], undefined);
    });

    describe("in Firefox, where access to YouTube can be taken away while content.js still answers", () => {
      const firefox = {
        manifest: { optional_host_permissions: ['https://open.spotify.com/*', 'https://www.youtube.com/*'] },
        grantedOrigins: ['https://www.youtube.com/*']
      };

      test('no further change reaches the page', async () => {
        const page = createYouTubePage();
        const harness = setup({ ...firefox, page });
        await change(harness, 0.9);
        await change(harness, 0.8);
        assert.equal(harness.calls.executeScript.length, 2);

        harness.grantedOrigins.clear();
        page.accessible = false;
        assert.equal((await change(harness, 0.7)).success, false);
        assert.deepEqual(speeds(page), [0.9, 0.8]);
        assert.equal(page.icon, 'off');
      });

      test("a change still does with the tab's own access, from the click or the shortcut", async () => {
        const page = createYouTubePage();
        const harness = setup({ ...firefox, grantedOrigins: [], page });

        assert.equal((await change(harness, 0.9)).success, true);
        assert.equal((await change(harness, 0.8)).success, true);
        assert.deepEqual(speeds(page), [0.9, 0.8]);
      });
    });
  });

  // The page keeps the icon the browser shows; harness.calls.icons, what was
  // asked for. The second after which the page is asked for its icon is over
  // when a test says so.
  describe('the toolbar icon', () => {
    const start = (options) => {
      const waiting = [];
      const harness = setup({
        ...options,
        timers: { setTimeout: (callback) => waiting.push(callback) }
      });
      const secondOver = async () => {
        for (const callback of waiting.splice(0)) await callback();
      };
      const icons = () => harness.calls.icons.map(({ path }) => (path[16].includes('-off') ? 'off' : 'on'));
      return { harness, icons, secondOver };
    };
    const load = (harness, status) => harness.events.tabUpdated.emit(
      7, { status }, { url: 'https://www.youtube.com/watch?v=one' }
    );

    test('is set for the first change of a drag, and once more a second later', async () => {
      const page = createYouTubePage();
      const { harness, icons, secondOver } = start({ page });

      for (const speed of [0.9, 0.8, 0.7]) await change(harness, speed);
      assert.deepEqual(icons(), ['on']);
      await secondOver();
      assert.deepEqual(icons(), ['on', 'on']);
      await secondOver();
      assert.deepEqual(icons(), ['on', 'on']);
    });

    test('is set at once by each change that turns the effect on or off', async () => {
      const page = createYouTubePage();
      const { harness, icons } = start({ page });

      await change(harness, 0.9);
      await change(harness, 0.9, false);
      await change(harness, 0.8);
      assert.deepEqual(icons(), ['on', 'off', 'on']);
    });

    test('is left to the first change on Spotify too, where the page reports each one as well', async () => {
      const url = 'https://open.spotify.com/track/example';
      const { harness, icons } = start({
        activeTab: { id: 7, url },
        grantedOrigins: ['https://open.spotify.com/*'],
        async onTabMessage(_tabId, message) {
          if (message.type === 'GET_STATE') return { enabled: true, processingActive: true };
          await dispatchRuntimeMessage(
            harness.events.runtimeMessage,
            { ...message, type: 'CONTENT_STATE_CHANGED', processingActive: true },
            { tab: { id: 7, url } }
          );
          return { success: true, processingActive: true };
        }
      });

      for (const speed of [0.9, 0.8, 0.7]) {
        await harness.api.runtime.sendMessage({
          type: 'APPLY_TO_TAB', tabId: 7, url, settings: { ...DEFAULT_SETTINGS, speed }, enabled: true
        });
      }
      assert.deepEqual(icons(), ['on']);
      assert.equal(harness.session.data['tabState:7'].settings.speed, 0.7);
    });

    // Whatever takes the icon away or gets in its way during a drag, with or
    // without word of it, the tab has the right one a second later.
    for (const [name, happens, expected] of [
      ['the browser refused the first one', ({ page }) => { page.icon = 'off'; }, 'on'],
      ['the page has gone, and nothing said so', ({ page }) => page.load(), 'off'],
      ['the page has loaded again with the effect, and nothing said so', ({ page }) => {
        page.load();
        Object.assign(page, { engine: true, bridge: true, enabled: true });
      }, 'on'],
      ['the page has loaded again, and only the start of it was heard', async ({ page, harness }) => {
        page.load();
        await load(harness, 'loading');
      }, 'off'],
      ['the popup has found the page out of reach', async ({ page, harness }) => {
        page.bridge = false;
        await harness.api.runtime.sendMessage({ type: 'SET_TAB_ICON', tabId: 7, enabled: false });
        await flushPromises();
      }, 'off']
    ]) {
      test(`is right a second later when ${name}`, async () => {
        const page = createYouTubePage();
        const { harness, secondOver } = start({ page });
        for (const speed of [0.9, 0.8]) await change(harness, speed);

        await happens({ page, harness });
        await secondOver();
        assert.equal(page.icon, expected);

        // And the next change sets it as the first one did.
        await change(harness, 0.7);
        assert.equal(page.icon, 'on');
      });
    }

    test('is set at once by the first change after a load', async () => {
      const page = createYouTubePage();
      const { harness } = start({ page });
      await change(harness, 0.9);

      page.load();
      await load(harness, 'loading');
      await change(harness, 0.8);
      assert.equal(page.icon, 'on');
    });

    test('goes by a change that comes while the page is asked', async () => {
      const page = createYouTubePage();
      const { harness, secondOver } = start({ page });
      for (const speed of [0.9, 0.8]) await change(harness, speed);

      const { answer } = page;
      page.answer = async (message) => {
        const said = answer(message);
        if (message.type === 'GET_STATE') await change(harness, 0.8, false);
        return said;
      };
      await secondOver();
      assert.equal(page.icon, 'off');
    });

    test('is not set for a page that asks as the popup does', async () => {
      const { harness, icons } = start({ page: createYouTubePage() });

      await dispatchRuntimeMessage(
        harness.events.runtimeMessage,
        { type: 'SET_TAB_ICON', tabId: 7, enabled: true },
        { id: 'example', tab: { id: 7, url: 'https://www.youtube.com/watch?v=one' } }
      );
      await flushPromises();
      assert.deepEqual(icons(), []);
    });
  });

  test('serializes rapid applies and preserves the newest settings', async () => {
    const harness = setup({
      async onTabMessage(_tabId, message) {
        if (message.type !== 'UPDATE_AUDIO') return { enabled: false, settings: DEFAULT_SETTINGS };
        if (message.settings.reverb === 10) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return { success: true };
      }
    });
    const first = { ...DEFAULT_SETTINGS, reverb: 10 };
    const second = { ...DEFAULT_SETTINGS, reverb: 80 };

    await Promise.all([
      harness.api.runtime.sendMessage({
        type: 'APPLY_TO_TAB',
        tabId: 7,
        url: 'https://www.youtube.com/watch?v=one',
        settings: first,
        enabled: true
      }),
      harness.api.runtime.sendMessage({
        type: 'APPLY_TO_TAB',
        tabId: 7,
        url: 'https://www.youtube.com/watch?v=two',
        settings: second,
        enabled: true
      })
    ]);

    assert.equal(updates(harness.calls).at(-1).message.settings.reverb, 80);
    assert.equal(harness.local.data.reverb, 80);
    assert.equal(harness.session.data['tabState:7'].settings.reverb, 80);
  });
});
