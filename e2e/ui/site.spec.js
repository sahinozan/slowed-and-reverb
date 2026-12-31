'use strict';

// The website as it is in site/, served by scripts/serve-site.js the way
// Cloudflare serves it, in Chromium and in Firefox. The home and guide pages
// run the real popup (site/popup/, a copy of extension/popup.*) in a frame,
// and the demo plays the song in site/assets/audio/ through site/demo-audio.js.
//
// Every request the pages make, WebSockets included, is checked: one to
// anywhere but the local server fails the test, and is stopped before it
// leaves the browser. So do the page's errors, console errors and failed
// local requests, except the page's icon when Firefox stops loading it
// because the theme's icon has replaced it (see ICON). No store, YouTube or
// Spotify page is opened. The browsers are muted: playing is checked by the
// song's clock and the page, not by its sound, and it needs a sound device
// (on Linux, a PulseAudio sink; CI starts a null sink). Each playing test
// attaches what the demo's audio did, step by step (demo-playback.json), so a
// song that doesn't start shows where it stopped.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { expect, test: base } = require('@playwright/test');

const { requestPathname } = require('../../scripts/request-target');
const { createSiteServer } = require('../../scripts/serve-site');

const PAGES = ['/', '/guide', '/faq', '/changelog', '/privacy'];
const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  // Narrower than the popup plus the page's margins, so the home page scales it down.
  phone: { width: 360, height: 780 },
  // The narrowest phones in use; the support address is wider than this
  // column in most fonts, so it has to wrap.
  'small phone': { width: 320, height: 640 }
};

// The tests that need Firefox to play sound through a device. CI's Windows
// runners have none, so there they run in Chromium alone (see
// playwright.ui.config.js); everywhere else they run in both engines.
const PLAYBACK = '@playback';

// The page's own icon. site/site.js swaps it for one drawn in the theme's
// colors, and Firefox stops loading the old one if it hasn't arrived yet.
const ICON = '/assets/icon.svg';

// The demo's song, and the play button's class while it waits for more of it.
const SONG = '/assets/audio/start-again-loop.mp3';
const WAITING = /\bwaiting\b/;

// Runs in every page the tests open: tells the guard each time the page
// changes its icon's address, with the theme's logo colors (styles.css) at
// that moment, so the change can be checked after the page has gone.
function watchIcon() {
  new MutationObserver((records) => {
    for (const { target } of records) {
      if (!target.matches?.('link[rel~="icon"]')) continue;
      const style = window.getComputedStyle(document.documentElement);
      window.__iconChanged({
        page: location.href,
        href: target.href,
        colors: ['--logo-light', '--logo-middle', '--logo-dark'].map((name) => style.getPropertyValue(name).trim())
      });
    }
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ['href'] });
}

// The colors an icon's image is drawn in, if it's an image site.js could
// have drawn, and whether it loads.
const readIcon = (href) => {
  const prefix = 'data:image/svg+xml,';
  let svg = '';
  try {
    if (href.startsWith(prefix)) svg = decodeURIComponent(href.slice(prefix.length));
  } catch { /* not an image of ours */ }
  const image = new DOMParser().parseFromString(svg || '<none/>', 'image/svg+xml');
  return new Promise((resolve) => {
    const result = (loaded) => resolve({
      href: href.length > 60 ? `${href.slice(0, 60)}…` : href,
      drawn: href.startsWith(prefix),
      stops: [...image.querySelectorAll('stop')].map((stop) => stop.getAttribute('stop-color')),
      loaded
    });
    const probe = new Image();
    probe.onload = () => result(probe.naturalWidth > 0);
    probe.onerror = () => result(false);
    probe.src = href;
  });
};

// Why a stopped request for the page's icon isn't explained by the theme's
// icon replacing it, or null if it is: the page that asked for it changed
// its icon to one drawn in the theme's colors at that moment, which loads.
async function iconNotReplaced(page, changes, { url, from, frame }) {
  if (!frame) return 'and no page asked for it';
  const change = changes.find((entry) => entry.frame === frame && entry.page === from && entry.href !== url);
  if (!change) return `and the page that asked for it (${from}) didn't change its icon`;
  let icon;
  try {
    icon = await page.evaluate(readIcon, change.href);
  } catch (error) {
    return `and its new icon couldn't be checked: ${error.message}`;
  }
  const themed = icon.drawn && icon.loaded && change.colors.every(Boolean) &&
    JSON.stringify(icon.stops) === JSON.stringify(change.colors);
  return themed ? null : `and the page's new icon isn't the theme's: ${JSON.stringify({ ...icon, colors: change.colors })}`;
}

const test = base.extend({
  // The local server, and the answers it's been told to hold back (see `hold`).
  siteServer: [
    async ({}, use) => {
      const server = createSiteServer();
      const [serve] = server.listeners('request');
      const holds = new Map();
      server.removeListener('request', serve);
      server.on('request', (request, response) => {
        const pathname = requestPathname(request, response, 'http://localhost');
        if (pathname === null) return;
        const hold = holds.get(pathname);
        if (!hold) return serve(request, response);
        hold.arrived();
        if (hold.after !== undefined) {
          const body = fs.readFileSync(path.join(__dirname, '..', '..', 'site', pathname));
          response.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': body.length, 'cache-control': 'no-store' });
          let sent = 0;
          hold.send = (bytes) => response.write(body.subarray(sent, sent += bytes));
          hold.send(hold.atOnce ? hold.after : 0);
          hold.sendMore = (bytes, each) => Object.assign(hold, { after: sent + bytes, each });
          const sending = setInterval(() => hold.send(sent < hold.after ? hold.each : 200), 50);
          response.on('close', () => clearInterval(sending));
          hold.released.then(() => {
            clearInterval(sending);
            if (hold.drop) request.socket.destroy();
            else response.end(body.subarray(sent));
          });
          return;
        }
        if (hold.drop) return request.socket.destroy();
        hold.released.then(() => {
          if (!response.destroyed) serve(request, response);
        });
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      await use({ url: `http://127.0.0.1:${server.address().port}`, holds });
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
    { scope: 'worker' }
  ],

  // `hold(pathname)` makes the server hold back its answers to that address,
  // the real file, until `release()`, 10 seconds or the test's end; with
  // `{ drop: true }`, it drops their connections instead. With `{ after }`, it
  // sends that many bytes of the song first, five times as fast as it plays or
  // `atOnce`, then goes on five times slower than it plays, and sends or drops
  // the rest at `release()` or after 25 seconds; `send(bytes)` sends some of it
  // at once, and `sendMore(bytes, each)` sends it in pieces, 20 a second.
  // `arrived` resolves when the first request reaches the server.
  hold: async ({ siteServer }, use) => {
    const releases = [];
    await use((pathname, { drop = false, after, atOnce = false } = {}) => {
      let arrived;
      let release;
      const entry = {
        drop,
        after,
        each: 5_000,
        atOnce,
        arrived: () => arrived(),
        released: new Promise((resolve) => { release = resolve; })
      };
      const timer = setTimeout(() => hold.release(), after === undefined ? 10_000 : 25_000);
      const hold = {
        arrived: new Promise((resolve) => { arrived = resolve; }),
        send: (bytes) => entry.send(bytes),
        sendMore: (bytes, each) => entry.sendMore(bytes, each),
        release() {
          clearTimeout(timer);
          if (siteServer.holds.get(pathname) === entry) siteServer.holds.delete(pathname);
          release();
        }
      };
      siteServer.holds.set(pathname, entry);
      releases.push(hold.release);
      return hold;
    });
    for (const release of releases) release();
  },

  siteUrl: [async ({ siteServer }, use) => use(siteServer.url), { scope: 'worker' }],

  // Blocks and records every request that isn't to the local server, and
  // records the pages' errors, console errors and failed local requests. Any
  // of them fails the test, unless the test takes them with `guard.take()`
  // (after `await guard.settle()` when the page's icon may have been stopped).
  // WebSockets need a route of their own: Chromium's don't pass through
  // context.route. Playwright routes those opened from pages and their frames,
  // not from workers; the site has neither.
  guard: [
    async ({ context, page, siteUrl }, use, testInfo) => {
      const { host, origin } = new URL(siteUrl);
      const requests = [];
      const outside = [];
      let problems = [];
      const iconChanges = [];
      const stoppedIcons = [];
      const settle = async () => {
        while (stoppedIcons.length) {
          const stopped = stoppedIcons.shift();
          const reason = await iconNotReplaced(page, iconChanges, stopped);
          if (reason) problems.push(`${stopped.failed}, ${reason}`);
        }
      };
      const where = (frame) => (frame ? frame.url() : 'a worker');

      await context.route('**/*', (route) => {
        const request = route.request();
        if (new URL(request.url()).origin === origin) return route.continue();
        outside.push(request.url());
        problems.push(`request to another site, stopped: ${request.method()} ${request.url()} (${request.resourceType()}, from ${where(request.frame())})`);
        return route.abort('blockedbyclient');
      });
      await context.routeWebSocket(() => true, (socket) => {
        if (new URL(socket.url()).host === host) {
          socket.connectToServer();
          return;
        }
        outside.push(socket.url());
        problems.push(`request to another site, stopped: WebSocket ${socket.url()}`);
        socket.close({ code: 1008, reason: 'Blocked by the test' });
      });
      await context.exposeBinding('__iconChanged', ({ frame }, change) => iconChanges.push({ frame, ...change }));
      await context.addInitScript(watchIcon);
      page.on('request', (request) => requests.push(`${request.method()} ${request.url()}`));
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
      page.on('console', (message) => {
        if (message.type() === 'error') problems.push(`console error: ${message.text()}`);
      });
      page.on('requestfailed', (request) => {
        if (outside.includes(request.url())) return;
        const error = request.failure()?.errorText;
        const failed = `request failed: ${request.url()} (${error})`;
        // Firefox stops loading the page's icon when the theme's replaces it.
        // That alone is expected, once settle() finds the page that asked for
        // it changed to the theme's icon. Chromium finishes loading the old
        // one, so all its failures count.
        if (request.url() === `${origin}${ICON}` && error === 'NS_BINDING_ABORTED') {
          let frame = null;
          try {
            frame = request.frame();
          } catch { /* not from a page */ }
          stoppedIcons.push({ failed, url: request.url(), from: request.headers().referer, frame });
          return;
        }
        problems.push(failed);
      });
      page.on('response', (response) => {
        if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
      });

      await use({
        // Checks the icon requests stopped so far (see ICON).
        settle,
        take() {
          const taken = problems;
          problems = [];
          return taken;
        }
      });

      await settle();
      await testInfo.attach('requests.txt', { body: requests.join('\n'), contentType: 'text/plain' });
      expect(problems, 'requests to other sites and browser errors').toEqual([]);
    },
    { auto: true }
  ]
});

// Records, without changing it, each step the demo takes to play (site/demo-audio.js):
// fetching the song, decoding it, resuming the audio context and starting the
// <audio> element, with when each started and how it ended, and the elements
// and contexts themselves, so a test can read the song's clock and speed and
// a failure can say which step never finished.
function recordPlayback() {
  const steps = [];
  const contexts = [];
  const played = [];
  window.__playback = { steps, contexts, played };
  const now = () => Math.round(performance.now());
  const describe = (reason) => (reason ? `${reason.name}: ${reason.message}` : String(reason));
  const track = (step, detail, promise) => {
    const entry = { step, detail, started: now(), ended: null, outcome: 'pending' };
    steps.push(entry);
    promise.then(
      (value) => Object.assign(entry, { ended: now(), outcome: 'resolved', value: typeof value === 'object' && value && 'status' in value ? `HTTP ${value.status}` : undefined }),
      (reason) => Object.assign(entry, { ended: now(), outcome: 'rejected', value: describe(reason) })
    );
    return promise;
  };
  const watch = (context) => {
    if (!contexts.includes(context)) contexts.push(context);
  };

  const fetch = window.fetch;
  window.fetch = function (input, ...rest) {
    const url = String(input instanceof Request ? input.url : input);
    const result = fetch.call(this, input, ...rest);
    return url.endsWith('.mp3') ? track('fetch the song', url, result) : result;
  };
  const decode = BaseAudioContext.prototype.decodeAudioData;
  BaseAudioContext.prototype.decodeAudioData = function (...args) {
    return track('decode the song', this.constructor.name, decode.apply(this, args));
  };
  const resume = AudioContext.prototype.resume;
  AudioContext.prototype.resume = function () {
    watch(this);
    return track('resume the audio context', `was ${this.state}`, resume.call(this));
  };
  const source = AudioContext.prototype.createMediaElementSource;
  AudioContext.prototype.createMediaElementSource = function (...args) {
    watch(this);
    return source.apply(this, args);
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!played.includes(this)) played.push(this);
    return track('start the <audio> element', `readyState ${this.readyState}`, play.call(this));
  };
}

// What the demo's audio is doing: every step, the ones still waiting, the
// audio contexts' state and clocks, the <audio> elements and the demo's own state.
// Not the contexts' output latency: reading it can stop the page in Firefox
// 160.0 on Linux (tests/output-latency.test.js).
const playbackReport = (page) => page.evaluate(() => {
  const record = window.__playback;
  if (!record) return { recorded: false };
  const at = Math.round(performance.now());
  return {
    recorded: true,
    at,
    steps: record.steps.map((step) => ({ ...step, waited: step.ended === null ? at - step.started : undefined })),
    waitingFor: record.steps.filter((step) => step.outcome === 'pending').map((step) => step.step),
    contexts: record.contexts.map((context) => ({
      state: context.state,
      currentTime: context.currentTime,
      sampleRate: context.sampleRate,
      baseLatency: context.baseLatency
    })),
    media: record.played.map((element) => ({
      currentTime: element.currentTime,
      paused: element.paused,
      playbackRate: element.playbackRate,
      readyState: element.readyState,
      networkState: element.networkState,
      error: element.error && `${element.error.code} ${element.error.message}`
    })),
    demo: window.SRDemo ? { ...window.SRDemo.state, settings: undefined } : null
  };
});

// One line for an error message: where the demo's playing stopped.
function summarize(report) {
  if (!report.recorded) return 'nothing recorded';
  const parts = [];
  if (report.waitingFor.length) parts.push(`still waiting to ${report.waitingFor.join(', ')}`);
  for (const step of report.steps.filter((entry) => entry.outcome === 'rejected')) parts.push(`${step.step}: ${step.value}`);
  if (!report.steps.length) parts.push('no step started');
  for (const [i, context] of report.contexts.entries()) {
    parts.push(`context ${i + 1} ${context.state} at ${context.currentTime.toFixed(3)}s`);
  }
  for (const [i, element] of report.media.entries()) {
    parts.push(`<audio> ${i + 1} ${element.paused ? 'paused' : 'playing'} at ${element.currentTime.toFixed(3)}s, readyState ${element.readyState}${element.error ? `, error ${element.error}` : ''}`);
  }
  if (report.demo) parts.push(`demo ${JSON.stringify(report.demo)}`);
  return parts.join('; ');
}

// The song now playing, or the last that did.
const media = (page) => page.evaluate(() => {
  const element = window.__playback.played.at(-1);
  return element
    ? { time: element.currentTime, rate: element.playbackRate, paused: element.paused }
    : null;
});

const popupFrame = (page) => page.frameLocator('#popup');

// A mouse click at the middle of a popup control, where the page draws it:
// the popup's frame may be scaled down to fit a narrow column.
async function clickInPopup(page, selector) {
  await page.locator('#popup').scrollIntoViewIfNeeded();
  const point = await page.evaluate((target) => {
    const frame = document.getElementById('popup');
    const outer = frame.getBoundingClientRect();
    const scale = outer.width / frame.offsetWidth;
    const inner = frame.contentDocument.querySelector(target).getBoundingClientRect();
    return {
      x: outer.left + (inner.left + inner.width / 2) * scale,
      y: outer.top + (inner.top + inner.height / 2) * scale
    };
  }, selector);
  await page.mouse.click(point.x, point.y);
}

// Goes to `url` and waits for the page's icon to arrive as well, for a test
// that goes on to another page. Chromium asks for the icon only once the
// page has loaded, a moment before these tests would leave it, and
// Playwright reports what a page was still loading when it was left as a
// failed request, which the guard counts.
async function gotoAndIcon(page, url) {
  const [response] = await Promise.all([
    page.goto(url),
    page.waitForEvent('requestfinished', { predicate: (request) => request.url().endsWith(ICON), timeout: 10_000 })
  ]);
  return response;
}

// `icon: true` waits for the page's icon as well, for a test that goes on
// to another page.
async function openHome(page, siteUrl, { icon = false } = {}) {
  await page.addInitScript(recordPlayback);
  if (icon) await gotoAndIcon(page, `${siteUrl}/`);
  else await page.goto(`${siteUrl}/`);
  // The popup has finished its first sync, and the page has heard from it.
  await expect(popupFrame(page).locator('body')).not.toHaveClass(/booting/);
  await expect(popupFrame(page).locator('#current-preset-label')).toHaveText('Current Preset: Slowed + Reverb');
  await expect(page.locator('#speed-out')).toHaveText('0.80×');
}

// Presses play and checks that the song's clock moves. Whatever happens, it
// attaches what the demo's audio did; on a failure, the error says where it stopped.
async function expectDemoPlays(page, { timeout = 10_000, name = 'demo-playback.json' } = {}) {
  const testInfo = test.info();
  let failure = null;
  try {
    await page.locator('#play').click();
    await expect(page.locator('#play'), 'the play button shows playing').toHaveAttribute('aria-pressed', 'true', { timeout });
    const start = (await media(page))?.time ?? 0;
    await expect
      .poll(async () => (await media(page))?.time ?? 0, { message: "the song's clock moves", timeout })
      .toBeGreaterThan(start + 0.25);
  } catch (error) {
    failure = error;
  }
  const report = await playbackReport(page);
  await testInfo.attach(name, { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
  if (failure) {
    failure.message = `${failure.message}\n\nThe demo's audio: ${summarize(report)}`;
    failure.playback = report;
    throw failure;
  }
  return report;
}

// Picks Nightcore in the popup and checks that the demo follows.
async function expectPopupDrivesDemo(page, { timeout = 5_000 } = {}) {
  await popupFrame(page).locator('[data-preset="nightcore"]').click();
  await expect(page.locator('#speed-out')).toHaveText('1.20×', { timeout });
  await expect(page.locator('#label-speed')).toHaveText('speed 1.20×', { timeout });
  await expect.poll(async () => (await media(page))?.rate, { timeout }).toBe(1.2);
}

// What the browser shows of the left and the right reel, and the animation that
// turns each (site/app.js). A play or a pause takes effect with the next frame,
// so this waits for it.
const reels = (page) => page.evaluate(() => Promise.all(['reel-left', 'reel-right'].map(async (id) => {
  const reel = document.getElementById(id);
  const [spin] = reel.getAnimations();
  while (spin?.pending) await new Promise((resolve) => setTimeout(resolve, 10));
  return {
    shown: window.getComputedStyle(reel).transform,
    state: spin?.playState,
    rate: spin?.playbackRate,
    clock: spin?.currentTime
  };
})));

test(`the demo plays and pauses, and follows the popup both ways ${PLAYBACK}`, async ({ page, siteUrl }) => {
  await page.setViewportSize(VIEWPORTS.desktop);
  await openHome(page, siteUrl);

  await expectDemoPlays(page);
  expect((await media(page)).rate).toBe(0.8);
  // The reels turn while it plays.
  const angle = async () => (await reels(page))[0].shown;
  const before = await angle();
  await expect.poll(angle).not.toBe(before);

  // The popup drives the demo...
  await expectPopupDrivesDemo(page);

  // ...and the page's fader drives the popup, which drives the demo.
  await page.locator('#speed').focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(popupFrame(page).locator('#speed-slider')).toHaveValue('1.1');
  await expect(popupFrame(page).locator('#speed-input')).toHaveValue('1.10');
  await expect(page.locator('#speed-out')).toHaveText('1.10×');
  await expect.poll(async () => (await media(page)).rate).toBe(1.1);

  // A 0.01 step in the popup reaches the demo too. The page's fader moves in
  // 0.05, so it rests on the mark nearest to that speed.
  await popupFrame(page).locator('#speed-up-btn').click();
  await expect(popupFrame(page).locator('#speed-slider')).toHaveValue('1.11');
  await expect(page.locator('#speed-out')).toHaveText('1.11×');
  await expect.poll(async () => (await media(page)).rate).toBe(1.11);
  await expect(page.locator('#speed')).toHaveValue('1.1');

  // Turning the effect off in the popup plays the song as it is.
  await popupFrame(page).locator('.header-power .switch-slider').click();
  await expect(popupFrame(page).locator('#power-status')).toHaveText('Off');
  await expect(page.locator('#speed-out')).toHaveText('1.00×');
  await expect.poll(async () => (await media(page)).rate).toBe(1);

  // The fader turns the effect back on, also when it is moved to the speed
  // the popup still holds: off, the fader rests at 1.00, and the popup's
  // slider is given the speed it already has.
  await page.locator('#speed').fill('0.9');
  await expect(popupFrame(page).locator('#power-status')).toHaveText('On');
  await expect(page.locator('#speed-out')).toHaveText('0.90×');
  await popupFrame(page).locator('.header-power .switch-slider').click();
  await expect(page.locator('#speed-out')).toHaveText('1.00×');
  await expect(page.locator('#speed')).toHaveValue('1');
  await page.locator('#speed').fill('0.9');
  await expect(popupFrame(page).locator('#power-status')).toHaveText('On');
  await expect(page.locator('#speed-out')).toHaveText('0.90×');
  await expect.poll(async () => (await media(page)).rate).toBe(0.9);
  await popupFrame(page).locator('.header-power .switch-slider').click();
  await expect(popupFrame(page).locator('#power-status')).toHaveText('Off');
  await expect.poll(async () => (await media(page)).rate).toBe(1);

  await page.locator('#play').click();
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => (await media(page)).paused).toBe(true);
  const stopped = (await media(page)).time;
  await page.waitForTimeout(300);
  expect((await media(page)).time).toBe(stopped);
  await expect(page.locator('#play-error')).toBeHidden();
});

// The page's own calls for a frame; the popup keeps its own.
function countFrames() {
  if (window !== window.top) return;
  const ask = window.requestAnimationFrame.bind(window);
  window.__framesAsked = 0;
  window.requestAnimationFrame = (callback) => {
    window.__framesAsked++;
    return ask(callback);
  };
}

test(`the browser turns the reels without the page's script, and they go on from where they stopped ${PLAYBACK}`, async ({ page, siteUrl }) => {
  await page.setViewportSize(VIEWPORTS.desktop);
  await page.addInitScript(countFrames);
  await openHome(page, siteUrl);
  const press = async (playing) => {
    await page.locator('#play').click();
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', String(playing));
  };
  // How far the middle of each reel is from the middle of its tape, in pixels.
  const offCenter = () => page.evaluate(() => Math.max(...['reel-left', 'reel-right'].flatMap((id, index) => {
    const [reel, tape] = [document.getElementById(id).querySelector('.hub'), document.querySelectorAll('.tape')[index]]
      .map((element) => element.getBoundingClientRect());
    return [reel.left + reel.right - tape.left - tape.right, reel.top + reel.bottom - tape.top - tape.bottom].map((twice) => Math.abs(twice / 2));
  })));
  const atRest = { shown: 'none' };
  expect(await reels(page)).toEqual([atRest, atRest]);

  await press(true);
  const turning = { state: 'running', rate: 0.8 };
  expect(await reels(page)).toMatchObject([turning, turning]);
  await page.setViewportSize(VIEWPORTS.phone);
  await press(false);
  const stopped = await reels(page);
  const [left, right] = stopped;
  expect(left.state).toBe('paused');
  // 110 degrees a second at the song's own speed, both alike. Firefox can stop
  // them a hundredth of a millisecond apart, and show an angle a moment older.
  expect(Math.abs(right.clock - left.clock)).toBeLessThan(1);
  const [cos, sin] = left.shown.match(/-?[\d.e-]+/g).map(Number);
  const angle = (left.clock / 1000) * 110 * (Math.PI / 180);
  expect(cos).toBeCloseTo(Math.cos(angle), 1);
  expect(sin).toBeCloseTo(Math.sin(angle), 1);
  expect(await offCenter(), 'the reels stay on the tape').toBeLessThan(1);
  await page.waitForTimeout(200);
  expect(await reels(page), 'the reels stop with the song').toEqual(stopped);

  // At another speed the reels neither jump nor lag.
  await page.locator('#speed').fill('1.2');
  await expect(page.locator('#speed-out')).toHaveText('1.20×');
  expect(await reels(page)).toEqual(stopped.map((reel) => ({ ...reel, rate: 1.2 })));
  await press(true);
  const [again] = await reels(page);
  expect(again).toMatchObject({ state: 'running', rate: 1.2 });
  expect(again.clock).toBeGreaterThanOrEqual(left.clock);
  expect(again.clock - left.clock).toBeLessThan(3_000);

  // Paused and played again before the next frame.
  await page.evaluate(() => {
    document.getElementById('play').click();
    document.getElementById('play').click();
  });
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => reels(page)).toMatchObject([{ state: 'running' }, { state: 'running' }]);
  expect(await page.evaluate(() => window.__framesAsked), 'frames the page asked for').toBe(0);
});

test(`the reels stand still for a visitor who prefers reduced motion ${PLAYBACK}`, async ({ page, siteUrl }) => {
  // Playwright can't set this in Firefox (page.emulateMedia), so the page is told.
  await page.addInitScript(() => {
    const matchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => (query === '(prefers-reduced-motion: reduce)' ? { matches: true } : matchMedia(query));
  });
  await openHome(page, siteUrl);
  await expectDemoPlays(page);
  expect(await reels(page)).toEqual([{ shown: 'none' }, { shown: 'none' }]);
});

test(`the song plays in a browser that can't turn the reels ${PLAYBACK}`, async ({ page, siteUrl }) => {
  await page.addInitScript(() => { delete window.Element.prototype.animate; });
  await openHome(page, siteUrl);
  await expectDemoPlays(page);
  await page.locator('#play').click();
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
  await expectDemoPlays(page, { name: 'demo-playback-again.json' });
  expect(await reels(page)).toEqual([{ shown: 'none' }, { shown: 'none' }]);
  await expect(page.locator('.cassette .hub')).toHaveCount(2);
  await expect(page.locator('.reels')).toHaveCount(1);
});

// The page's clock is moved on; the song's and the audio context's aren't.
test(`the demo's audio rests a minute after the song stops, and plays on from there ${PLAYBACK}`, async ({ page, siteUrl }) => {
  await page.setViewportSize(VIEWPORTS.desktop);
  await page.clock.install();
  await openHome(page, siteUrl);
  const state = () => page.evaluate(() => window.__playback.contexts[0].state);
  // The minute starts with the song's pause event, a moment after the press.
  const pause = () => page.evaluate(() => new Promise((resolve) => {
    window.__playback.played[0].addEventListener('pause', () => resolve(), { once: true });
    document.getElementById('play').click();
  }));
  const rest = async () => {
    await page.clock.fastForward('01:00');
    await expect.poll(state).toBe('suspended');
  };
  const playsOn = async () => {
    const { time } = await media(page);
    await expect.poll(async () => (await media(page)).time).toBeGreaterThan(time + 0.1);
    expect(await state()).toBe('running');
  };
  // The song starts only once the context runs, so its first moment is heard.
  const expectStartAfterResume = ([resumed, started]) => {
    expect(resumed).toMatchObject({ step: 'resume the audio context', detail: 'was suspended', outcome: 'resolved' });
    expect(started.step).toBe('start the <audio> element');
    expect(started.started).toBeGreaterThanOrEqual(resumed.ended);
  };
  const pressPlay = async () => {
    await page.locator('#play').click();
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'true');
    await playsOn();
  };

  await expectDemoPlays(page);
  await page.clock.fastForward('02:00');
  await playsOn();

  // The echo can take 30 seconds to die away, and each pause has its own
  // minute: the last one's can't end just before the next one's event arrives.
  await pause();
  await page.clock.fastForward('00:45');
  expect(await state(), 'the echo still sounds').toBe('running');
  await pressPlay();
  await page.evaluate(() => new Promise((resolve) => {
    const [song] = window.__playback.played;
    song.addEventListener('pause', (event) => {
      event.stopImmediatePropagation();
      resolve();
    }, { capture: true, once: true });
    song.pause();
  }));
  await page.clock.fastForward('00:45');
  expect(await state(), 'the echo still sounds').toBe('running');
  await page.evaluate(() => { window.__playback.played[0].dispatchEvent(new Event('pause')); });
  await page.clock.fastForward('00:45');
  expect(await state(), 'the echo still sounds').toBe('running');
  await rest();

  // What was chosen in the meantime is there from the start.
  await popupFrame(page).locator('[data-preset="nightcore"]').click();
  await expect(page.locator('#speed-out')).toHaveText('1.20×');
  expect(await state()).toBe('suspended');
  const before = (await playbackReport(page)).steps.length;
  await pressPlay();
  expect((await media(page)).rate).toBe(1.2);
  expectStartAfterResume((await playbackReport(page)).steps.slice(before));

  // Pressed in the very moment the context is suspended.
  await pause();
  await page.evaluate(() => {
    window.__playback.contexts[0].suspend();
    document.getElementById('play').click();
  });
  await playsOn();

  // Started by the browser itself, as a media key does.
  await pause();
  await rest();
  const steps = (await playbackReport(page)).steps.length;
  await page.evaluate(() => { window.__playback.played[0].play().catch(() => {}); });
  await expect.poll(async () => (await media(page)).paused).toBe(false);
  await playsOn();
  expectStartAfterResume((await playbackReport(page)).steps.slice(steps + 1));

  // A start the browser refuses leaves nothing playing either.
  await pause();
  await rest();
  await page.evaluate(() => {
    window.HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Refused by the test', 'NotAllowedError'));
  });
  await page.locator('#play').click();
  await expect(page.locator('#play-error')).toHaveText('Your browser blocked the sound. Press play again.');
  expect(await state()).toBe('running');
  await rest();
});

// Chromium starts the song with what has arrived. Every other browser waits for
// the whole song first.
test(`the demo starts before the whole song is here where it can ${PLAYBACK}`, async ({ page, siteUrl, hold, browserName }) => {
  await openHome(page, siteUrl);
  const rest = hold(SONG, { after: 200_000 });
  if (browserName === 'chromium') {
    await expectDemoPlays(page);
    rest.release();
  } else {
    await page.locator('#play').click();
    await rest.arrived;
    await expect(page.locator('#play')).toBeDisabled();
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
    rest.release();
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'true');
  }
  const { time } = await media(page);
  await expect.poll(async () => (await media(page)).time).toBeGreaterThan(time + 0.25);
  await expect(page.locator('#play-error')).toBeHidden();
});

// When the song arrives slower than it plays, it must not play in bursts.
test.describe('on a connection slower than the song', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium starts early');

  const SLOW = { 'from the start': { after: 0 }, 'after a first burst': { after: 60_000, atOnce: true } };
  for (const [name, how] of Object.entries(SLOW)) {
    test(`the demo starts late and plays through when it's slow ${name}`, async ({ page, siteUrl, hold }) => {
      await openHome(page, siteUrl);
      await page.evaluate(() => {
        window.__states = [];
        window.SRDemo.subscribe(({ playing, waiting }) => window.__states.push(waiting ? 'waiting' : playing ? 'playing' : 'off'));
      });
      const rest = hold(SONG, how);
      await page.locator('#play').click();
      await rest.arrived;
      await page.waitForTimeout(2_000);
      await expect(page.locator('#play')).toBeDisabled();
      expect(await page.evaluate(() => window.__states)).not.toContain('playing');

      rest.release();
      await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'true');
      await expect.poll(async () => (await media(page)).time).toBeGreaterThan(0.5);
      expect(await page.evaluate(() => window.__states)).not.toContain('waiting');
    });
  }

  const expectWaiting = async (page) => {
    const play = page.locator('#play');
    await expect(play).toHaveClass(WAITING, { timeout: 10_000 });
    await expect(play).toHaveAttribute('aria-label', 'Pause the demo song');
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    // JAWS, for one, may leave out what is marked busy.
    await expect(play).not.toHaveAttribute('aria-busy');
    await expect(play).toBeEnabled();
    await expect(play).toBeFocused();
  };

  test('the demo stops once and can be paused when it turns slow', async ({ page, siteUrl, hold }) => {
    await openHome(page, siteUrl);
    const play = page.locator('#play');
    const time = async () => (await media(page)).time;
    // About 4 seconds of 24, then slowly.
    const rest = hold(SONG, { after: 80_000 });
    await expectDemoPlays(page);
    await expectWaiting(page);
    const stopped = await time();
    expect(stopped).toBeGreaterThan(3.5);
    // Two more seconds of the song don't start it again: it would soon stop.
    rest.send(40_000);
    await page.waitForTimeout(1_000);
    expect(await time()).toBe(stopped);

    // Twice, as the second pause comes while the song waits to go on.
    for (const pause of ['first', 'second']) {
      await page.keyboard.press('Enter');
      await expect(play, `${pause} pause`).toHaveAttribute('aria-pressed', 'false');
      await expect(play, `${pause} pause`).not.toHaveClass(WAITING);
      await expect(play, `${pause} pause`).toBeEnabled();
      await expect(page.locator('#play-error')).toBeHidden();
      await page.keyboard.press('Enter');
      await expectWaiting(page);
    }

    rest.release();
    await expect(play).not.toHaveClass(WAITING);
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    await expect(play).toBeFocused();
    await expect.poll(time).toBeGreaterThan(stopped + 0.25);
  });

  test('the demo goes on after a hiccup before the whole song is here', async ({ page, siteUrl, hold }) => {
    await openHome(page, siteUrl);
    const rest = hold(SONG, { after: 80_000 });
    await expectDemoPlays(page);
    await expectWaiting(page);
    const { time } = await media(page);
    // As fast as at first, but the last quarter isn't sent.
    rest.sendMore(280_000, 5_000);
    await expect.poll(async () => (await media(page)).time).toBeGreaterThan(time + 0.25);
    await expect(page.locator('#play')).not.toHaveClass(WAITING);
  });

  // What is left of the song then lasts for a few seconds only, so the download
  // has to be faster than it had to be for the start.
  test("the demo doesn't stop again and again near the song's end", async ({ page, siteUrl, hold }) => {
    await openHome(page, siteUrl);
    const rest = hold(SONG, { after: 80_000 });
    await expectDemoPlays(page);
    rest.send(260_000);
    await page.waitForFunction(() => window.__playback.played[0].buffered.end(0) > 16.5);
    await page.evaluate(() => { window.__playback.played[0].currentTime = 16; });
    await expectWaiting(page);
    const { time: stopped } = await media(page);
    expect(stopped).toBeGreaterThan(16);
    // As fast as the song plays: enough for the start, but not here.
    rest.sendMore(60_000, 1_000);
    await page.waitForTimeout(2_000);
    expect((await media(page)).time).toBe(stopped);
    rest.release();
    await expect.poll(async () => (await media(page)).time).toBeGreaterThan(stopped + 0.25);
  });
});

// Each time, the song has to come the way it does in every other browser:
// downloaded whole and decoded, without another press.
test.describe('an early start that fails', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium starts early');

  const expectWholeSong = async (page) => {
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await playbackReport(page)).steps.map(({ step }) => step)).toContain('decode the song');
    const { time, rate } = await media(page);
    expect(rate, "the popup's speed").toBe(0.8);
    await expect.poll(async () => (await media(page)).time).toBeGreaterThan(time + 0.25);
    await expect(page.locator('#play-error')).toBeHidden();
  };

  const FAILURES = {
    'the browser has no MediaSource': () => { delete window.MediaSource; },
    "a MediaSource can't be made": () => {
      window.MediaSource = class extends window.MediaSource {
        constructor() {
          super();
          throw new Error('Refused by the test');
        }
      };
    },
    'the MediaSource refuses the song': () => {
      window.MediaSource.prototype.addSourceBuffer = () => { throw new Error('Refused by the test'); };
    },
    'the MediaSource stops taking the song': () => {
      const { appendBuffer } = window.SourceBuffer.prototype;
      let taken = 0;
      window.SourceBuffer.prototype.appendBuffer = function (piece) {
        taken += piece.length;
        if (taken > 60_000) throw new Error('Refused by the test');
        appendBuffer.call(this, piece);
      };
    }
  };
  for (const [name, breakIt] of Object.entries(FAILURES)) {
    test(`goes on with the whole song when ${name}`, async ({ page, siteUrl, guard, hold }) => {
      await page.addInitScript(breakIt);
      await openHome(page, siteUrl);
      const first = hold(SONG, { after: 60_000 });
      await page.locator('#play').click();
      await first.arrived;
      first.release();
      await expectWholeSong(page);
      // The first download is stopped if it's still going on.
      expect(guard.take().filter((problem) => !/start-again-loop\.mp3 \(net::ERR_ABORTED\)$/.test(problem))).toEqual([]);
    });
  }

  // Chromium's console error doesn't name the file.
  const notTheDownload = (problem) => !/start-again-loop\.mp3|ERR_(CONTENT_LENGTH_MISMATCH|EMPTY_RESPONSE)/.test(problem);

  test('goes on with the whole song when the download breaks off before the sound starts', async ({ page, siteUrl, guard, hold }) => {
    // Some sound outputs, Bluetooth ones for example, take a while to start.
    await page.addInitScript(() => {
      const { resume } = window.AudioContext.prototype;
      window.AudioContext.prototype.resume = async function () {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return resume.call(this);
      };
    });
    await openHome(page, siteUrl);
    const first = hold(SONG, { after: 60_000, drop: true });
    first.arrived.then(() => setTimeout(first.release, 200));
    await expectDemoPlays(page);
    await expectWholeSong(page);
    expect(guard.take().filter(notTheDownload)).toEqual([]);
  });

  test('goes on with the whole song when the download breaks off', async ({ page, siteUrl, guard, hold }) => {
    await openHome(page, siteUrl);
    const first = hold(SONG, { after: 100_000, drop: true });
    await expectDemoPlays(page);
    // No connection for the whole song either: the page says so.
    const second = hold(SONG, { drop: true });
    first.release();
    await expect(page.locator('#play-error')).toHaveText("The demo song couldn't play in this browser.");
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
    expect(guard.take().filter(notTheDownload)).toEqual([]);

    // It's back at the next press.
    second.release();
    await expectDemoPlays(page, { name: 'demo-playback-again.json' });
    await expectWholeSong(page);
  });

  test('can be paused while the whole song loads after the download broke off', async ({ page, siteUrl, guard, hold }) => {
    await openHome(page, siteUrl);
    const play = page.locator('#play');
    const first = hold(SONG, { after: 100_000, drop: true });
    await expectDemoPlays(page);
    const second = hold(SONG);
    first.release();
    await second.arrived;
    await expect(play).toHaveClass(WAITING);
    await expect(play).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(play).toHaveAttribute('aria-pressed', 'false');
    second.release();
    await page.waitForFunction(() => window.__playback.steps.some(({ step, ended }) => step === 'decode the song' && ended));
    await page.waitForTimeout(300);
    await expect(play).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('Enter');
    await expectWholeSong(page);
    await expect(play).toBeFocused();
    expect(guard.take().filter(notTheDownload)).toEqual([]);
  });

  test('goes on with the whole song when the download breaks off during a pause', async ({ page, siteUrl, guard, hold }) => {
    await openHome(page, siteUrl);
    const first = hold(SONG, { after: 100_000, drop: true });
    await expectDemoPlays(page);
    await page.locator('#play').click();
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
    first.release();
    await page.waitForFunction(() => window.__playback.played[0].error);
    await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#play-error')).toBeHidden();
    await page.locator('#play').click();
    await expectWholeSong(page);
    expect(guard.take().filter(notTheDownload)).toEqual([]);
  });
});

// Jumps to just before the song's end, twice: it must go on past it, and going
// back to the start isn't shown as waiting for the song.
test(`the demo song loops ${PLAYBACK}`, async ({ page, siteUrl, guard }) => {
  await openHome(page, siteUrl);
  await expectDemoPlays(page);
  await page.evaluate(() => {
    window.__waited = 0;
    window.SRDemo.subscribe(({ loading, waiting }) => { window.__waited += Number(loading || waiting); });
  });
  const time = async () => (await media(page)).time;
  for (const lap of [1, 2]) {
    const jumped = await page.evaluate(() => {
      const [song] = window.__playback.played;
      song.currentTime = 23.5;
      return song.currentTime;
    });
    expect(jumped, `lap ${lap}`).toBe(23.5);
    await expect.poll(time, `lap ${lap}`).toBeLessThan(10);
    const start = await time();
    await expect.poll(time, `lap ${lap}`).toBeGreaterThan(start + 0.25);
  }
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => window.__waited)).toBe(0);
  expect(guard.take()).toEqual([]);
});

// As in Chromium when the sound output fails: resume() never settles, only an
// error event tells, and the output is tried again only after a suspend().
test(`the demo's audio starts again after the sound output failed ${PLAYBACK}`, async ({ page, siteUrl }) => {
  await openHome(page, siteUrl);
  await expectDemoPlays(page);
  await page.locator('#play').click();
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
  await page.evaluate(async () => {
    const [context] = window.__playback.contexts;
    await context.suspend();
    let broken = true;
    context.resume = () => {
      if (!broken) return AudioContext.prototype.resume.call(context);
      setTimeout(() => context.dispatchEvent(new Event('error')));
      return new Promise(() => {});
    };
    context.suspend = () => {
      broken = false;
      return AudioContext.prototype.suspend.call(context);
    };
  });

  await page.locator('#play').click();
  await expect(page.locator('#play-error')).toHaveText("The demo song couldn't play in this browser.");
  await expect(page.locator('#play')).toBeEnabled();
  await expect(page.locator('#play')).toHaveAttribute('aria-pressed', 'false');
  await expectDemoPlays(page);
  await expect(page.locator('#play-error')).toHaveText('');
});

// Space plays and pauses, also when the audio has to wake first.
test(`the play button keeps the keyboard's focus while the song starts ${PLAYBACK}`, async ({ page, siteUrl }) => {
  await page.clock.install();
  await page.addInitScript(recordPlayback);
  const play = page.locator('#play');
  const expectPlaying = async (playing) => {
    await expect(play).toHaveAttribute('aria-pressed', String(playing));
    await expect(play).toBeEnabled();
  };
  for (const path of ['/', '/guide']) {
    await gotoAndIcon(page, `${siteUrl}${path}`);
    await expect(popupFrame(page).locator('body')).not.toHaveClass(/booting/);
    await play.focus();
    await page.keyboard.press('Space');
    await expectPlaying(true);
    await page.keyboard.press('Space');
    await expectPlaying(false);
    await expect.poll(async () => {
      await page.clock.fastForward('01:00');
      return page.evaluate(() => window.__playback.contexts[0].state);
    }).toBe('suspended');

    // A press while the song still starts changes nothing.
    await page.evaluate(() => {
      const [song] = window.__playback.played;
      const held = new Promise((resolve) => { window.__started = resolve; });
      song.play = () => {
        delete song.play;
        return song.play().then(() => held);
      };
    });
    await page.keyboard.press('Space');
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    await expect(play).toBeDisabled();
    await page.keyboard.press('Space');
    await page.evaluate(() => window.__started());
    await expectPlaying(true);
    await page.keyboard.press('Space');
    await expectPlaying(false);
  }
});

test("the popup's theme colors the page and the next page", async ({ page, siteUrl }) => {
  await page.setViewportSize(VIEWPORTS.desktop);
  await openHome(page, siteUrl, { icon: true });

  await popupFrame(page).locator('#theme-picker-btn').click();
  await popupFrame(page).locator('.theme-option[data-theme="midnight"]').click();
  await expect(popupFrame(page).locator('html')).toHaveAttribute('data-theme', 'midnight');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'midnight');

  await page.locator('.real a[href="/guide"]').click();
  await expect(page).toHaveURL(`${siteUrl}/guide`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'midnight');
  await expect(popupFrame(page).locator('body')).not.toHaveClass(/booting/);
  await expect(popupFrame(page).locator('html')).toHaveAttribute('data-theme', 'midnight');

  // The guide's popup switches to the tab of the section being read.
  await page.locator('.guide-text section[data-tab="advanced"]').scrollIntoViewIfNeeded();
  await expect(popupFrame(page).locator('#effect-tab-advanced')).toHaveAttribute('aria-selected', 'true');
  await expect(popupFrame(page).locator('#effect-panel-advanced')).toBeVisible();
});

// Where the home page's popup frame and its box are, and how tall the popup
// inside is. `reserved` is the frame's height attribute: the room the page
// keeps for the popup before it reports its height.
const homeLayout = (page) => page.evaluate(() => {
  const frame = document.getElementById('popup');
  const box = frame.parentElement;
  const column = box.parentElement;
  const rect = (element) => {
    const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  };
  return {
    reserved: Number(frame.getAttribute('height')),
    popupHeight: Math.ceil(frame.contentDocument.body.getBoundingClientRect().height),
    frameHeight: parseFloat(frame.style.height),
    frame: rect(frame),
    box: rect(box),
    column: rect(column),
    columnWidth: column.clientWidth,
    pageWidth: document.documentElement.scrollWidth,
    windowWidth: document.documentElement.clientWidth
  };
});

const scaleOf = ({ columnWidth }) => Math.min(1, columnWidth / 340);

// The frame is as tall as the popup, drawn at the column's scale. It eases
// to a new height (styles.css), so wait for it to land.
async function settledHome(page) {
  await expect.poll(async () => {
    const now = await homeLayout(page);
    return {
      heightSet: now.frameHeight - now.popupHeight,
      drawnAtScale: Math.abs(now.frame.height - now.popupHeight * scaleOf(now)) < 0.5
    };
  }, { message: "the frame takes the popup's height" }).toEqual({ heightSet: 0, drawnAtScale: true });
  return homeLayout(page);
}

// The box keeps the tallest height so far, starting from the room the page
// reserved, so the page around it doesn't move; and it holds the whole frame.
function expectBoxHolds(now, tallest, scale) {
  expect(now.box.width).toBeCloseTo(340 * scale, 1);
  expect(now.box.height, 'the box keeps the tallest height so far').toBe(Math.ceil(tallest * scale));
  expect(now.frame.left, 'the box holds the frame').toBeGreaterThanOrEqual(now.box.left - 0.5);
  expect(now.frame.top, 'the box holds the frame').toBeGreaterThanOrEqual(now.box.top - 0.5);
  expect(now.frame.right, 'the box holds the frame').toBeLessThanOrEqual(now.box.right + 0.5);
  expect(now.frame.bottom, 'the box holds the frame').toBeLessThanOrEqual(now.box.bottom + 0.5);
  expect(now.box.left).toBeGreaterThanOrEqual(now.column.left - 0.5);
  expect(now.box.right).toBeLessThanOrEqual(now.column.right + 0.5);
}

// The elements that reach past the window's right edge themselves, rather
// than through something inside them.
const widerThanWindow = (page) => page.evaluate(() => {
  const width = document.documentElement.clientWidth;
  const past = (element) => element.getBoundingClientRect().right > width + 0.5;
  const describe = (element) => {
    const { left, right } = element.getBoundingClientRect();
    const name = element.tagName.toLowerCase() + [...element.classList].map((value) => `.${value}`).join('');
    const text = element.textContent.trim().replace(/\s+/g, ' ').slice(0, 60);
    return `${name} "${text}" spans ${Math.round(left)}–${Math.round(right)}px`;
  };
  return {
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: width,
    elements: [...document.body.querySelectorAll('*')]
      .filter((element) => past(element) && ![...element.children].some(past))
      .map(describe)
  };
});

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test(`the home page holds the whole popup, on a ${name}`, async ({ page, siteUrl }) => {
    await page.setViewportSize(viewport);
    await openHome(page, siteUrl);

    const first = await settledHome(page);
    const scale = scaleOf(first);
    if (name !== 'desktop') expect(scale, 'the phone is narrow enough to scale the popup').toBeLessThan(1);
    expect(first.frame.width).toBeCloseTo(340 * scale, 1);
    let tallest = Math.max(first.reserved, first.popupHeight);
    expectBoxHolds(first, tallest, scale);
    expect(first.pageWidth, 'nothing on the page is wider than the window').toBeLessThanOrEqual(first.windowWidth);

    // My Presets is taller: the frame and its box grow with it. Back on the
    // presets, the frame shrinks again but the box keeps the tallest height,
    // so the page around it doesn't move. The clicks land where the scaled
    // popup is drawn.
    await clickInPopup(page, '#tab-custom');
    await expect(popupFrame(page).locator('#panel-custom')).toBeVisible();
    const custom = await settledHome(page);
    expect(custom.frameHeight).toBeGreaterThan(first.frameHeight);
    tallest = Math.max(tallest, custom.popupHeight);
    expectBoxHolds(custom, tallest, scale);
    await clickInPopup(page, '#tab-presets');
    await expect(popupFrame(page).locator('#panel-presets')).toBeVisible();
    const back = await settledHome(page);
    expect(back.frameHeight).toBe(first.frameHeight);
    expectBoxHolds(back, tallest, scale);
    expect(back.box.height).toBe(custom.box.height);

    // The demo's controls are on screen and usable.
    for (const control of ['#play', '#speed']) {
      const locator = page.locator(control);
      await locator.scrollIntoViewIfNeeded();
      await expect(locator).toBeInViewport({ ratio: 1 });
    }
  });

  // On Ubuntu's fonts the popup is a few pixels shorter than the room the
  // page reserves for it; here it's made shorter on purpose, so every
  // machine checks that the box keeps that room and the frame still fits.
  test(`the home page keeps the room it reserved for a shorter popup, on a ${name}`, async ({ page, siteUrl }) => {
    await page.route('**/popup/popup.css', async (route) => {
      const response = await route.fetch();
      const css = `${await response.text()}\n.scroll-area { padding-top: 0; padding-bottom: 0; }\n`;
      await route.fulfill({ response, body: css });
    });
    await page.setViewportSize(viewport);
    await openHome(page, siteUrl);

    const now = await settledHome(page);
    expect(now.popupHeight, 'setup: the popup is shorter than the room reserved for it').toBeLessThan(now.reserved);
    const scale = scaleOf(now);
    expect(now.frame.height).toBeCloseTo(now.popupHeight * scale, 0);
    expectBoxHolds(now, now.reserved, scale);
  });

  test(`every page loads from this machine alone and fits, on a ${name}`, async ({ page, siteUrl }) => {
    await page.setViewportSize(viewport);
    // Measures every page before judging, so a failure names each page and
    // the elements that make it too wide.
    const tooWide = {};
    for (const pathname of PAGES) {
      const response = await gotoAndIcon(page, `${siteUrl}${pathname}`);
      expect(response.status(), pathname).toBe(200);
      await expect(page.locator('h1'), pathname).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const widths = await widerThanWindow(page);
      if (widths.scrollWidth > widths.clientWidth || widths.elements.length) tooWide[pathname] = widths;
    }
    expect(tooWide, 'pages wider than the window, and what reaches past it').toEqual({});
  });
}

test('serves clean addresses and a 404 page, as Cloudflare does', async ({ page, siteUrl, guard }) => {
  const redirected = await gotoAndIcon(page, `${siteUrl}/guide.html`);
  expect(redirected.url()).toBe(`${siteUrl}/guide`);
  expect(redirected.status()).toBe(200);

  const missing = await page.goto(`${siteUrl}/no-such-page`);
  expect(missing.status()).toBe(404);
  await expect(page.locator('h1')).toHaveText('Page not found');
  // The 404 itself (and the browser's console line for it) is the only problem.
  const problems = guard.take();
  expect(problems).toContain(`HTTP 404: ${siteUrl}/no-such-page`);
  for (const problem of problems) expect(problem).toMatch(/404/);
});

// Asks the local server for `target` as written, over its own connection:
// a browser or fetch() would parse the address first. tests/request-target.test.js
// checks the site's own server the same way.
function ask(siteUrl, target) {
  const request = http.request({ host: '127.0.0.1', port: new URL(siteUrl).port, path: target, agent: false });
  const answer = new Promise((resolve, reject) => {
    request.on('error', reject);
    request.on('response', (response) => {
      let body = '';
      response.setEncoding('latin1');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
  });
  request.end();
  return { request, answer };
}

// The tests' own listener (siteServer), which looks up held addresses before
// the site's server answers.
test.describe('the test server', () => {
  test("answers targets it can't parse with an empty 400, without holding them", async ({ siteServer, hold }) => {
    // Addresses a broken target could be mistaken for, all held.
    const held = ['/', '//[', '/[', '/%5B', '/guide'].map((pathname) => hold(pathname));
    for (const target of ['//[', '//%5B', '//%5b', '//[::1]:99999', 'http://%5B/guide', '/\\[']) {
      expect(await ask(siteServer.url, target).answer, target).toEqual({ status: 400, body: '' });
    }
    const arrived = await Promise.race([
      ...held.map((entry) => entry.arrived.then(() => true)),
      new Promise((resolve) => setTimeout(() => resolve(false), 100))
    ]);
    expect(arrived, 'no held address was asked for').toBe(false);
    expect(siteServer.holds.size).toBe(held.length);
    for (const entry of held) entry.release();
    expect(siteServer.holds.size).toBe(0);
    expect((await ask(siteServer.url, '/guide').answer).status).toBe(200);
  });

  test('still holds answers by pathname, drops them, and lets them go after the client has left', async ({ siteServer, hold }) => {
    const guide = hold('/guide');
    const { answer } = ask(siteServer.url, '/guide?v=1');
    await guide.arrived;
    const early = await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('held'), 100))]);
    expect(early).toBe('held');
    guide.release();
    const released = await answer;
    expect(released.status).toBe(200);
    expect(released.body).toContain('<h1');

    const faq = hold('/faq', { drop: true });
    const dropped = ask(siteServer.url, '/faq').answer.then(() => 'answered', (error) => error.code);
    await faq.arrived;
    expect(await dropped).toBe('ECONNRESET');
    faq.release();

    const privacy = hold('/privacy');
    const left = ask(siteServer.url, '/privacy');
    left.answer.catch(() => {});
    await privacy.arrived;
    left.request.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    privacy.release();
    expect((await ask(siteServer.url, '/privacy').answer).status).toBe(200);
  });
});

// The checks above have to fail when the site goes wrong in these ways.
test.describe('site controls', () => {
  test('stops and reports a request to another site', async ({ page, siteUrl, guard }) => {
    await page.goto(`${siteUrl}/`);
    const results = await page.evaluate(async () => {
      const fetched = await fetch('https://example.com/stage5-probe').then(() => 'loaded', () => 'blocked');
      const image = await new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve('loaded');
        img.onerror = () => resolve('blocked');
        img.src = 'https://images.example.org/stage5-probe.png';
      });
      return { fetched, image };
    });
    expect(results).toEqual({ fetched: 'blocked', image: 'blocked' });
    const problems = guard.take();
    expect(problems).toContainEqual(expect.stringContaining('request to another site, stopped: GET https://example.com/stage5-probe'));
    expect(problems).toContainEqual(expect.stringContaining('request to another site, stopped: GET https://images.example.org/stage5-probe.png'));
  });

  test('reports errors in the page and in the popup', async ({ page, siteUrl, guard }) => {
    await openHome(page, siteUrl);
    await page.evaluate(() => {
      console.error('stage5 console probe');
      setTimeout(() => { throw new Error('stage5 page probe'); }, 0);
    });
    await page.frame({ url: /\/popup\/popup$/ }).evaluate(() => {
      setTimeout(() => { throw new Error('stage5 popup probe'); }, 0);
    });
    const problems = [];
    await expect.poll(() => {
      problems.push(...guard.take());
      return ['stage5 console probe', 'stage5 page probe', 'stage5 popup probe']
        .filter((probe) => !problems.some((problem) => problem.includes(probe)));
    }, { message: 'every probe is reported' }).toEqual([]);
  });

  test(`notices when the popup's choices stop reaching the demo ${PLAYBACK}`, async ({ page, siteUrl }) => {
    // popup-host.js without the message that tells the page what the popup applied.
    await page.route('**/popup/popup-host.js', async (route) => {
      const response = await route.fetch();
      const source = await response.text();
      const broken = source.replace(
        "post({ type: 'settings', settings: tabState.settings, enabled: tabState.enabled });\n        }",
        '}'
      );
      expect(broken, 'control setup: popup-host.js no longer matches').not.toBe(source);
      await route.fulfill({ response, body: broken });
    });
    await openHome(page, siteUrl);
    await expectDemoPlays(page);
    await expect(expectPopupDrivesDemo(page, { timeout: 1_500 })).rejects.toThrow();
    await expect(page.locator('#speed-out')).toHaveText('0.80×');
  });

  test("notices when the demo song doesn't play", async ({ page, siteUrl, guard, browserName }) => {
    await page.route(`**${SONG}`, (route) => route.fulfill({ status: 404, body: '' }));
    await openHome(page, siteUrl);
    const failure = await expectDemoPlays(page, { timeout: 1_500 }).then(() => null, (error) => error);
    expect(failure, 'the demo must not play').not.toBeNull();
    await expect(page.locator('#play-error')).toHaveText("The demo song couldn't play in this browser.");
    expect(guard.take()).toContainEqual(expect.stringMatching(/^HTTP 404: .*start-again-loop\.mp3$/));
    // The record shows the song was fetched, refused, and never started.
    // Chromium asks once more, for the whole song.
    expect(failure.playback.waitingFor).toEqual([]);
    const steps = (name) => failure.playback.steps.filter(({ step }) => step === name);
    expect(steps('fetch the song').map(({ value }) => value)).toEqual(Array(browserName === 'chromium' ? 2 : 1).fill('HTTP 404'));
    expect(steps('decode the song')).toEqual([]);
    expect(steps('start the <audio> element').filter(({ outcome }) => outcome !== 'rejected')).toEqual([]);
    expect(failure.playback.demo).toMatchObject({ loading: false, playing: false, error: 'failed' });
  });

  // A network's sign-in or block page, for example, answers with success.
  test("notices when something else arrives in the song's place", async ({ page, siteUrl }) => {
    let answer;
    await page.route(`**${SONG}`, (route) => route.fulfill(answer));
    await openHome(page, siteUrl);
    for (const given of [
      { contentType: 'text/html', body: '<!doctype html><p>Blocked</p>'.repeat(200) },
      { contentType: 'audio/mpeg', body: '' }
    ]) {
      answer = given;
      await page.locator('#play').click();
      await expect(page.locator('#play-error'), given.contentType).toHaveText("The demo song couldn't play in this browser.");
      await expect(page.locator('#play'), given.contentType).toBeEnabled();
      await expect(page.locator('#play'), given.contentType).toHaveAttribute('aria-pressed', 'false');
    }
  });

  // A song that never arrives leaves the play button waiting, as a missing
  // sound device can. The error has to say which step is still waiting.
  test('says which step a demo that never starts is waiting for', async ({ page, siteUrl }) => {
    await page.route(`**${SONG}`, () => new Promise(() => {}));
    await openHome(page, siteUrl);
    const failure = await expectDemoPlays(page, { timeout: 1_500 }).then(() => null, (error) => error);
    expect(failure, 'the demo must not play').not.toBeNull();
    expect(failure.message).toMatch(/still waiting to [^;]*fetch the song/);
    expect(failure.playback.waitingFor).toContain('fetch the song');
    expect(failure.playback.demo).toMatchObject({ loading: true, playing: false, error: null });
    await expect(page.locator('#play')).toBeDisabled();
  });

  // The server holds back the page's icon, the real file, while the page
  // changes it, as a slow connection can. Firefox then stops loading it,
  // a moment later: that's expected only when the theme's icon has replaced
  // it. Chromium finishes loading it once it arrives.
  const iconEnd = (page) => new Promise((resolve) => {
    const end = (outcome) => (request) => {
      if (request.url().endsWith(ICON)) resolve(outcome ?? request.failure().errorText);
    };
    page.on('requestfinished', end('finished'));
    page.on('requestfailed', end());
  });

  // Lets the held icon go, and returns how its request ended: in Firefox,
  // and in Chromium when the page was left, stopped before it's let go.
  async function iconEnded(icon, ended, browserName) {
    if (browserName === 'firefox') expect(await ended, 'Firefox stops loading the old icon').toBe('NS_BINDING_ABORTED');
    icon.release();
    return ended;
  }

  test("takes the page's icon stopped for the theme's", async ({ page, siteUrl, guard, hold, browserName }) => {
    const icon = hold(ICON);
    const ended = iconEnd(page);
    await openHome(page, siteUrl);
    await icon.arrived;
    await popupFrame(page).locator('#theme-picker-btn').click();
    await popupFrame(page).locator('.theme-option[data-theme="midnight"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'midnight');
    await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', /^data:image\/svg\+xml,/);
    const shown = await page.evaluate(readIcon, await page.locator('link[rel="icon"]').evaluate((link) => link.href));
    const colors = await page.evaluate(() => ['--logo-light', '--logo-middle', '--logo-dark']
      .map((name) => window.getComputedStyle(document.documentElement).getPropertyValue(name).trim()));
    expect(shown, "the theme's icon loads").toMatchObject({ drawn: true, loaded: true });
    expect(shown.stops, "the icon is in the theme's colors").toEqual(colors);
    expect(await iconEnded(icon, ended, browserName)).toBe(browserName === 'firefox' ? 'NS_BINDING_ABORTED' : 'finished');
    await guard.settle();
    expect(guard.take()).toEqual([]);
  });

  const black = '<stop stop-color="#000"/>'.repeat(3);
  for (const [name, href] of [
    ['an image in other colors', `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><defs><linearGradient id="g">${black}</linearGradient></defs><rect width="8" height="8" fill="url(#g)"/></svg>`)}`],
    ['another address', `${ICON}?again`]
  ]) {
    test(`reports the page's icon stopped for ${name}`, async ({ page, siteUrl, guard, hold, browserName }) => {
      const icon = hold(ICON);
      const ended = iconEnd(page);
      await page.goto(`${siteUrl}/`);
      await icon.arrived;
      await page.evaluate((value) => { document.querySelector('link[rel="icon"]').href = value; }, href);
      const end = await iconEnded(icon, ended, browserName);
      await guard.settle();
      const problems = guard.take();
      if (browserName !== 'firefox') {
        expect(end).toBe('finished');
        expect(problems).toEqual([]);
        return;
      }
      expect(problems).toHaveLength(1);
      const reported = `request failed: ${siteUrl}${ICON} (NS_BINDING_ABORTED), and the page's new icon isn't the theme's: `;
      expect(problems[0].startsWith(reported), problems[0]).toBe(true);
    });
  }

  // Firefox stops the icon of a page left before it arrives; with no new
  // icon from that page, that counts. For Chromium, Playwright says the
  // same: since 1.65 it reports what a page was still loading when it was
  // left as stopped, whatever the browser does with it. For Chromium the
  // guard doesn't look at whether the page changed its icon, so it counts
  // like any failed request.
  test("reports the page's icon stopped by leaving the page", async ({ page, siteUrl, guard, hold, browserName }) => {
    const icon = hold(ICON);
    const ended = iconEnd(page);
    await page.goto(`${siteUrl}/`);
    await icon.arrived;
    await page.goto(`${siteUrl}/faq`);
    const end = await iconEnded(icon, ended, browserName);
    await guard.settle();
    const problems = guard.take();
    if (browserName !== 'firefox') {
      expect(end).toBe('net::ERR_ABORTED');
      expect(problems).toEqual([`request failed: ${siteUrl}${ICON} (net::ERR_ABORTED)`]);
      return;
    }
    expect(problems).toEqual([
      `request failed: ${siteUrl}${ICON} (NS_BINDING_ABORTED), and the page that asked for it (${siteUrl}/) didn't change its icon`
    ]);
  });

  // The pages the other tests leave are left only once their icon has
  // arrived (gotoAndIcon); without that, the test above is what they'd see.
  test("waits for the page's icon before going on", async ({ page, siteUrl, guard, hold }) => {
    const icon = hold(ICON);
    let arrived = false;
    const going = gotoAndIcon(page, `${siteUrl}/`).then((response) => {
      arrived = true;
      return response;
    });
    await icon.arrived;
    await page.waitForLoadState('load');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(arrived, 'still waiting while the icon is held').toBe(false);
    icon.release();
    expect((await going).status()).toBe(200);
    await page.goto(`${siteUrl}/faq`);
    await guard.settle();
    expect(guard.take()).toEqual([]);
  });

  test("reports the page's icon when it doesn't arrive", async ({ page, siteUrl, guard, hold }) => {
    const icon = hold(ICON, { drop: true });
    const ended = iconEnd(page);
    await page.goto(`${siteUrl}/`);
    await icon.arrived;
    const error = await ended;
    expect(['finished', 'NS_BINDING_ABORTED']).not.toContain(error);
    await guard.settle();
    expect(guard.take()).toEqual([`request failed: ${siteUrl}${ICON} (${error})`]);
  });

  test('stops and reports a WebSocket to another site', async ({ page, siteUrl, guard }) => {
    // The other site is a second server on this machine, which records
    // every connection it gets: nothing must reach it.
    const reached = [];
    const endpoint = http.createServer((request, response) => {
      reached.push(`${request.method} ${request.url}`);
      response.end();
    });
    endpoint.on('connection', () => reached.push('connection'));
    endpoint.on('upgrade', (request, socket) => {
      reached.push(`upgrade ${request.url}`);
      socket.destroy();
    });
    await new Promise((resolve, reject) => {
      endpoint.once('error', reject);
      endpoint.listen(0, '127.0.0.1', resolve);
    });
    try {
      await page.goto(`${siteUrl}/`);
      const url = `ws://127.0.0.1:${endpoint.address().port}/stage5-probe`;
      const events = await page.evaluate((target) => new Promise((resolve) => {
        const seen = [];
        const socket = new WebSocket(target);
        for (const type of ['open', 'error', 'close']) {
          socket.addEventListener(type, () => {
            seen.push(type);
            if (type === 'close') resolve(seen);
          });
        }
        setTimeout(() => resolve([...seen, 'still open after 5s']), 5_000);
      }), url);
      expect(events, 'the page sees its socket closed').toContain('close');
      expect(reached, 'the other site gets nothing').toEqual([]);
      // The WebSocket route stops it in both engines, so that's the one report.
      expect(guard.take()).toEqual([`request to another site, stopped: WebSocket ${url}`]);
    } finally {
      endpoint.closeAllConnections();
      await new Promise((resolve) => endpoint.close(resolve));
    }
  });
});
