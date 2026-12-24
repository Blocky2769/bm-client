// node bmUpdate.test.mjs — the rules of the update check (kit 1.0). The screen parts are checked in a real browser.
import assert from 'node:assert/strict';
import { older, judge, mayBeQuiet, AWAY_MS } from './bmUpdate.js';

assert.equal(older('0.9.0', '0.10.0'), true, 'numbers, not letters');
assert.equal(older('v0.10.0 · abc1234', '0.10.0'), false);
assert.equal(older('1.0.0', '0.99.99'), false);
assert.equal(older('1.0.0', undefined), false, 'no minimum set');
assert.equal(older('rubbish', '1.0.0'), false);

const me = 'v0.272.0 · 8bbdbce';
assert.equal(judge(me, { build: me }), null, 'same build');
assert.deepEqual(judge(me, { build: 'v0.273.0 · 1111111' }), { build: 'v0.273.0 · 1111111', required: false });
assert.deepEqual(judge(me, { build: 'v0.272.0 · 2222222' }), { build: 'v0.272.0 · 2222222', required: false }, 'same number, new build');
assert.deepEqual(judge(me, { build: 'v0.271.0 · 3333333' }), { build: 'v0.271.0 · 3333333', required: false }, 'taken back to an older one');
assert.equal(judge(me, { build: 'v0.273.0 · 1111111', min: '0.273.0' }).required, true);
assert.equal(judge(me, { build: 'v0.273.0 · 1111111', min: '0.272.0' }).required, false, 'the minimum itself is fine');
assert.equal(judge(me, { build: 'v0.273.0 · 1111111', min: '9.0.0' }).required, false, 'a mistyped minimum never locks people out');
for (const bad of [null, undefined, {}, { build: 7 }, { build: '' }, { build: 'soon' }]) assert.equal(judge(me, bad), null, 'unreadable file');
assert.equal(judge('v0.272.0 · local', { build: 'v0.273.0 · 1111111' }), null, 'a developer copy');

const calm = { auto: true, busy: false, awayMs: AWAY_MS, untouched: false, triedBefore: false };
assert.equal(mayBeQuiet(calm), true);
assert.equal(mayBeQuiet({ ...calm, auto: false }), false, 'apps that must always ask');
assert.equal(mayBeQuiet({ ...calm, busy: true }), false);
assert.equal(mayBeQuiet({ ...calm, awayMs: AWAY_MS - 1 }), false, 'just looked at an SMS code');
assert.equal(mayBeQuiet({ ...calm, awayMs: 0, untouched: true }), true, 'only just opened');
assert.equal(mayBeQuiet({ ...calm, triedBefore: true }), false, 'never a loop');
console.log('bmUpdate: all rules pass');
