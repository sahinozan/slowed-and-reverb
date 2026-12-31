'use strict';

// A song after a long pause, in the installed Firefox: the part of
// npm run test:audio:firefox that records nothing (firefox-regression.js
// loads it, and it also runs by itself with node --test). Both engines let
// their audio context sleep then, and hold the player until the sound output
// is open again (hold in extension/youtube-main.js and spotify-main.js), so
// that the song loses nothing and never stands still for good. The unit tests
// say when, with a player and a context of their own; here it goes through
// Firefox's.
//
// Firefox has a preference that makes every sound output slow to open, as
// headphones are, and one for its volume, which is 0 here: nothing is heard.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');

const { firefoxBrowser } = require('./browsers');
const { startTrialServer } = require('./fixture');
const { ENGINE_SETTINGS, applyThroughExtension, clickStart, prepareTrialExtension, root, waitFor } = require('./harness');

const SPEED = ENGINE_SETTINGS.speed;
const SITES = {
  YouTube: { url: 'youtubeUrl', file: 'youtube-main.js', holds: 'if (holdPlayers()) sleep();', only: 'if (true) sleep();' },
  Spotify: { url: 'spotifyUrl', file: 'spotify-main.js', holds: 'if (hold(pipeline)) sleep(pipeline);', only: 'if (true) sleep(pipeline);' }
};
// The engines wait five minutes for this, and players three seconds for it.
const SLEEP_SOON = Object.values(SITES).map(({ file }) => (
  { file, find: 'FIREFOX ? 300000 : 60000', replace: 'FIREFOX ? 1000 : 60000', label: 'sleeps after a second' }
));
const SLOW_MS = 1500;
const TOO_SLOW_MS = 6000;
const HOLD_MS = 3000;
// Between a start and the page hearing of it.
const NEAR_SECONDS = 0.1;

const ARTIFACTS = path.join(root, 'test-results', 'audio-regression', 'firefox-sleep');

// In the page, before its scripts: the engine's context, and where the player
// is each time the context starts to run.
function watchContext() {
  const { AudioContext } = window;
  const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
  const player = () => document.getElementById('player');
  const watch = (window.watch = { context: null, ran: null, startedAt: 0 });
  window.AudioContext = class extends AudioContext {
    constructor(...args) {
      super(...args);
      watch.context = this;
      this.addEventListener('statechange', () => {
        if (this.state === 'running') watch.ran = { at: player().currentTime, afterMs: performance.now() - watch.startedAt };
      });
    }
  };
  watch.start = () => {
    watch.ran = null;
    watch.startedAt = performance.now();
    player().play();
  };
  watch.now = () => ({
    state: watch.context?.state,
    ran: watch.ran,
    at: player().currentTime,
    afterMs: performance.now() - watch.startedAt,
    speed: native.get.call(player()),
    told: player().playbackRate
  });
}

function defineSleep(title, slowMs, run) {
  describe(title, () => {
    const browser = firefoxBrowser({
      addonManager: true,
      preferences: { 'media.cubeb.slow_stream_init_ms': slowMs, 'media.volume_scale': '0.0' }
    });
    let server;
    let tempRoot;

    before(async () => {
      fs.mkdirSync(ARTIFACTS, { recursive: true });
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'slowed-reverb-sleep-'));
      server = await startTrialServer();
      await browser.start({ extensionDir: copy('engine'), artifacts: ARTIFACTS });
    });

    after(async () => {
      await browser.stop();
      await server?.close();
      if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    function copy(name, ...mutations) {
      return prepareTrialExtension(path.join(tempRoot, name), browser.target, { mutations: [...SLEEP_SOON, ...mutations] }).extensionDir;
    }

    async function playingSong(site) {
      const page = await browser.newPage('about:blank');
      await page.evaluateOnNewDocument(watchContext);
      await page.goto(`${server[SITES[site].url]}long`);
      if (site === 'Spotify') {
        // Registered by the extension for the page, which the first load can
        // come before.
        await waitFor(async () => {
          if (await page.evaluate(() => window.__slowedReverbSpotifyMain === true)) return true;
          await page.reload();
          return false;
        }, 10_000, "the extension's registered Spotify engine never ran in the page");
      }
      await clickStart(page);
      const applied = await applyThroughExtension(page, ENGINE_SETTINGS, true);
      assert.equal(applied?.success, true, JSON.stringify(applied));
      const song = {
        page,
        now: () => page.evaluate(() => window.watch.now()),
        start: () => page.evaluate(() => window.watch.start()),
        async until(check, what, timeoutMs = 10_000) {
          let last;
          await waitFor(async () => check((last = await song.now())), timeoutMs, what).catch((error) => {
            throw new Error(`${error.message}: ${JSON.stringify(last)}`);
          });
          return last;
        },
        // Paused until the context sleeps; resolves with where.
        async sleeps() {
          await page.evaluate(() => document.getElementById('player').pause());
          const { at, told } = await song.until(({ state }) => state === 'suspended', 'the context never slept');
          assert.equal(told, SPEED);
          return at;
        },
        // Plays on from there once the output is open, and not before.
        async playsFrom(from, speed = SPEED) {
          const { ran } = await song.until((now) => now.ran, 'the context never ran');
          console.log(`  ran after ${Math.round(ran.afterMs)} ms, ${Math.round((ran.at - from) * 1000)} ms into the song`);
          assert.ok(ran.afterMs > slowMs * 0.8, `the output wasn't slow: ${ran.afterMs} ms`);
          assert.ok(Math.abs(ran.at - from) < NEAR_SECONDS, `the song was at ${ran.at} when it could be heard, not at ${from}`);
          const later = await song.until(({ at }) => at > from + 0.5, 'the song stood still');
          assert.deepEqual([later.speed, later.told], [speed, speed]);
        }
      };
      await song.until(({ state, speed, at }) => state === 'running' && speed === SPEED && at > 0.5, 'the effect never played');
      return song;
    }

    run({ browser, copy, playingSong });
  });
}

defineSleep('a song after a long pause, with a slow sound output', SLOW_MS, ({ browser, copy, playingSong }) => {
  for (const site of Object.keys(SITES)) {
    test(`${site}: goes on where it was, and so do the next song and a seek while it waits`, async () => {
      const song = await playingSong(site);
      let from = await song.sleeps();
      await song.start();
      await song.playsFrom(from);

      // As YouTube loads a song, around the speed it reads.
      await song.sleeps();
      await song.page.evaluate(() => {
        const player = document.getElementById('player');
        player.src = '/tone-b-long.wav';
        const speed = player.playbackRate;
        player.load();
        player.playbackRate = speed;
        window.watch.start();
      });
      await song.playsFrom(0);

      // As Spotify seeks, with the player held still by the page too.
      await song.sleeps();
      await song.start();
      from = 7;
      await song.page.evaluate(async (at) => {
        const player = document.getElementById('player');
        const speed = player.playbackRate;
        player.playbackRate = 0;
        player.currentTime = at;
        await new Promise((resolve) => player.addEventListener('seeked', resolve, { once: true }));
        player.playbackRate = speed;
      }, from);
      await song.playsFrom(from);
      await song.page.close();
    });

    test(`${site}: goes on when the extension is turned off while it waits`, async () => {
      const song = await playingSong(site);
      const from = await song.sleeps();
      await song.start();
      await browser.disable();
      await song.playsFrom(from, 1);
      await browser.enable();
      await song.page.close();
    });
  }

  test('controls: lose the beginning when an engine lets the context sleep without holding the player', async () => {
    await browser.useExtension(copy('control', ...Object.values(SITES).map(({ file, holds, only }) => (
      { file, find: holds, replace: only, label: 'no hold' }
    ))));
    for (const site of Object.keys(SITES)) {
      const song = await playingSong(site);
      const from = await song.sleeps();
      await song.start();
      const { ran } = await song.until((now) => now.ran, 'the context never ran');
      console.log(`  ${site}: ${Math.round((ran.at - from) * 1000)} ms lost`);
      assert.ok(ran.at - from > (SLOW_MS / 1000) * SPEED * 0.5, `only ${ran.at - from} s lost`);
      await song.page.close();
    }
  });
});

defineSleep('a song after a long pause, with a sound output that takes too long', TOO_SLOW_MS, ({ playingSong }) => {
  for (const site of Object.keys(SITES)) {
    test(`${site}: goes on without it after three seconds`, async () => {
      const song = await playingSong(site);
      const from = await song.sleeps();
      await song.start();
      const moved = await song.until(({ at }) => at > from + 0.05, 'the song stood still');
      console.log(`  moved after ${Math.round(moved.afterMs)} ms`);
      assert.equal(moved.ran, null);
      assert.ok(moved.afterMs > HOLD_MS * 0.9 && moved.afterMs < HOLD_MS + 1500, `${moved.afterMs} ms`);
      assert.deepEqual([moved.speed, moved.told], [SPEED, SPEED]);
      await song.until(({ ran }) => ran, 'the context never ran', TOO_SLOW_MS + 5000);
      await song.page.close();
    });
  }
});
