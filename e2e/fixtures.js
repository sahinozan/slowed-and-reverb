'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium, test: base } = require('@playwright/test');

const { prepareTestExtension, startFixtureServer } = require('./extension-copy');

const root = path.join(__dirname, '..');
const builtExtensionDir = process.env.SLOWED_REVERB_E2E_EXTENSION_DIR
  ? path.resolve(process.env.SLOWED_REVERB_E2E_EXTENSION_DIR)
  : path.join(root, 'dist', 'chromium');

// Starts Chromium with the extension in `extensionDir`, with its profile in
// `tempRoot`, and waits for the extension's service worker.
async function launchWithExtension(tempRoot, extensionDir) {
  const context = await chromium.launchPersistentContext(path.join(tempRoot, 'profile'), {
    channel: 'chromium',
    headless: true,
    // Playwright starts Chromium without its sandbox unless asked. On a Mac
    // the sandbox needs no setup, so it stays on there. CI's Linux and
    // Windows runners are left as they were.
    chromiumSandbox: process.platform === 'darwin',
    viewport: { width: 340, height: 600 },
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      // Keeps Chromium from asking macOS about the real camera and microphone,
      // whose answer can hold up its quitting (see playwright.ui.config.js).
      '--use-fake-device-for-media-stream'
    ]
  });

  try {
    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) serviceWorker = await context.waitForEvent('serviceworker');
    const extensionId = serviceWorker.url().split('/')[2];
    return { context, extensionId, serviceWorker };
  } catch (error) {
    await context.close();
    throw error;
  }
}

const test = base.extend({
  fixtureServer: [
    async ({}, use) => {
      const server = await startFixtureServer();
      await use(server);
      await server.close();
    },
    { scope: 'worker' }
  ],
  fixtureUrl: [async ({ fixtureServer }, use) => use(fixtureServer.url), { scope: 'worker' }],
  extension: [
    async ({ fixtureServer, fixtureUrl }, use) => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'slowed-reverb-e2e-'));
      const extensionDir = prepareTestExtension(tempRoot, builtExtensionDir, 'chromium');
      let context;

      try {
        const launched = await launchWithExtension(tempRoot, extensionDir);
        context = launched.context;
        await use({ ...launched, fixtureUrl, letHeldPagesLoad: fixtureServer.letGo });
      } finally {
        await context?.close();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    },
    { scope: 'worker' }
  ]
});

module.exports = { builtExtensionDir, expect: test.expect, launchWithExtension, test };
