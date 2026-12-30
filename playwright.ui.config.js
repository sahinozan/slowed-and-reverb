'use strict';

// The popup's layout and the website, rendered as pages in Chromium and in
// Firefox's engine, Gecko. Chromium is Playwright's own build, as for
// npm run test:e2e; Firefox is the installed one, as for npm run test:firefox,
// driven over WebDriver BiDi (Playwright's "moz-firefox" channel). Set
// FIREFOX_BIN to use a Firefox other than the usual install. Nothing here
// loads the extension: e2e/extension.spec.js does that, under
// playwright.config.js. See docs/testing.md.

const { defineConfig, devices } = require('@playwright/test');

function firefoxPath() {
  if (process.env.FIREFOX_BIN) return process.env.FIREFOX_BIN;
  if (process.platform === 'darwin') return '/Applications/Firefox.app/Contents/MacOS/firefox';
  if (process.platform === 'win32') return 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
  return '/usr/bin/firefox';
}

// The website's demo plays only through a sound device, and in Firefox its
// audio clock doesn't start without one. GitHub's Windows runners have none,
// so CI's Windows job sets SLOWED_REVERB_UI_FIREFOX_PLAYBACK=omit and the
// tests tagged @playback run there in Chromium alone; everywhere else,
// including CI's Ubuntu job (which starts a PulseAudio null sink), they run
// in both engines. Any other value is a mistake, so it stops the run.
function firefoxPlayback() {
  const value = process.env.SLOWED_REVERB_UI_FIREFOX_PLAYBACK;
  if (value === undefined || value === 'run') return 'run';
  if (value === 'omit') return 'omit';
  throw new Error(`SLOWED_REVERB_UI_FIREFOX_PLAYBACK must be "run" or "omit", not "${value}"`);
}

const omitFirefoxPlayback = firefoxPlayback() === 'omit';
if (omitFirefoxPlayback && process.env.TEST_WORKER_INDEX === undefined) {
  console.warn('SLOWED_REVERB_UI_FIREFOX_PLAYBACK=omit: the tests tagged @playback run in Chromium only.');
}

module.exports = defineConfig({
  testDir: './e2e/ui',
  testMatch: '*.spec.js',
  // Any four tests at a time, each in a browser of its own. The tests share
  // nothing, also within a file: each worker serves the website and the popup
  // on ports of its own. GitHub's runners run two files at a time: four
  // browsers fill their 4 cores and finish no sooner.
  fullyParallel: !process.env.CI,
  workers: process.env.CI ? 2 : 4,
  forbidOnly: Boolean(process.env.CI),
  // As in playwright.config.js: a test that passes only on its retry fails.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: Boolean(process.env.CI),
  reporter: process.env.CI
    ? [['line'], ['html', { open: 'never', outputFolder: 'playwright-report/ui' }]]
    : [['line']],
  outputDir: 'test-results/ui',
  timeout: 30_000,
  use: {
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure'
  },
  projects: [
    {
      name: 'chromium',
      // Tests of what only the Firefox build shows run in Gecko alone.
      grepInvert: /@firefox-build/,
      use: {
        ...devices['Desktop Chrome'],
        channel: 'chromium',
        launchOptions: {
          // Playwright starts Chromium without its sandbox unless asked. On a
          // Mac the sandbox needs no setup, so it stays on there. CI's Linux
          // and Windows runners are left as they were.
          chromiumSandbox: process.platform === 'darwin',
          // The website's demo plays, silently. No name outside this machine
          // resolves, so nothing can connect out even past the tests' own
          // request blocking (e2e/ui/site.spec.js). The camera and microphone
          // are stand-ins: no test uses them, but Chromium otherwise asks
          // macOS about the real ones, and it can't quit until macOS answers,
          // which can take 20 seconds.
          args: [
            '--mute-audio',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
            '--use-fake-device-for-media-stream'
          ]
        }
      }
    },
    {
      name: 'firefox',
      ...(omitFirefoxPlayback ? { grepInvert: /@playback/ } : {}),
      use: {
        ...devices['Desktop Firefox'],
        channel: 'moz-firefox',
        launchOptions: {
          executablePath: firefoxPath(),
          firefoxUserPrefs: {
            'media.volume_scale': '0.0',
            'network.dns.disablePrefetch': true,
            'network.http.speculative-parallel-limit': 0,
            'network.prefetch-next': false
          }
        }
      }
    }
  ]
});
