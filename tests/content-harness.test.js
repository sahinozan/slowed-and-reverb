'use strict';

// The fake audio graph the engines' tests share (helpers/content-harness.js):
// what a failed comparison of its nodes prints. Node prints both sides of one
// whole, and a graph whose links it follows took 70 GB to print.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { createContentHarness } = require('./helpers/content-harness');

const SETTINGS = {
  speed: 0.7, reverb: 50, echo: 40, pan: -25, width: 150,
  keepPitch: true, saturation: 30, eqLow: 2, eqMid: -3, eqHigh: 4
};

test("a failed comparison of the engine's audio nodes stays small", async (t) => {
  const harness = await createContentHarness();
  t.after(() => harness.window.close());
  await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
  const { gains, sources } = harness.context;
  const targets = gains[0].connections.map(({ target }) => target);
  assert.ok(gains.length > 10 && targets.length > 0, 'the engine built its graph');

  // Checked before anything is compared: a link that Node follows is what
  // makes printing a node take all the memory there is.
  for (const node of [...gains, ...sources]) {
    assert.ok(!Object.keys(node).includes('connections'), 'a node prints its connections');
    assert.ok(!Object.keys(node.gain).includes('context'), 'a setting prints its context');
  }

  for (const compare of [
    () => assert.equal(gains[0], gains[1]),
    () => assert.deepEqual(targets, [gains[1], gains[2]]),
    () => assert.equal(harness.context, undefined)
  ]) {
    assert.throws(compare, (error) => error.code === 'ERR_ASSERTION' && error.message.length < 100_000);
  }
});

test('two nodes never compare as equal', async (t) => {
  const harness = await createContentHarness();
  t.after(() => harness.window.close());
  await harness.dispatch({ type: 'UPDATE_AUDIO', settings: SETTINGS, enabled: true });
  const [first, second] = [harness.context.createGain(), harness.context.createGain()];

  assert.deepEqual(first, first);
  assert.notDeepEqual(first, second);
});
