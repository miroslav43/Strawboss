// Trip transition map (SSOT consulted by TripsService.validateTransition) —
// dependency-free `node --test` against the compiled package (build packages first).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const d = require('../dist/index.js');

test('loaded can DEPART, AUX_COMPLETE or CANCEL', () => {
  const t = d.getAvailableTransitions('loaded');
  assert.ok(t.includes('DEPART'));
  assert.ok(t.includes('AUX_COMPLETE'));
  assert.ok(t.includes('CANCEL'));
});

test('AUX_COMPLETE is only legal from loaded', () => {
  for (const s of [
    'planned',
    'loading',
    'in_transit',
    'arrived',
    'delivering',
    'delivered',
    'completed',
    'cancelled',
    'disputed',
  ]) {
    assert.ok(!d.getAvailableTransitions(s).includes('AUX_COMPLETE'), s);
  }
});

test('the XState machine agrees: loaded + AUX_COMPLETE -> completed', () => {
  const actor = d.createTripMachine({ tripId: 't1', status: 'loaded' });
  actor.start();
  // The machine starts at `planned`; walk it to `loaded` through the REGISTER_LOAD shortcut.
  actor.send({ type: 'REGISTER_LOAD', baleCount: 10 });
  assert.equal(actor.getSnapshot().value, 'loaded');
  actor.send({ type: 'AUX_COMPLETE' });
  assert.equal(actor.getSnapshot().value, 'completed');
  assert.equal(actor.getSnapshot().context.status, 'completed');
});

test('a cancelled trip has no transitions', () => {
  assert.deepEqual(d.getAvailableTransitions('cancelled'), []);
});
