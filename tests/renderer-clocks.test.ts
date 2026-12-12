import assert from 'node:assert/strict';
import test from 'node:test';
import { getGuardTime, guardSlotEndMs } from '../src/shared/guard-time';
import { createSharedClock } from '../src/renderer/components/sharedClock';

test('a shared ticker starts on demand, pauses when hidden, and stops after the last subscriber', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  const clock = createSharedClock(1000, page);
  t.mock.timers.tick(1000);
  assert.equal(clock.getSnapshot(), 0);

  const a = t.mock.fn();
  const b = t.mock.fn();
  const offA = clock.subscribe(a);
  const offB = clock.subscribe(b);
  t.mock.timers.tick(1000);
  assert.equal(a.mock.callCount(), 2);
  assert.equal(b.mock.callCount(), 1);
  assert.equal(clock.getSnapshot(), 2000);

  page.visibilityState = 'hidden';
  page.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(9000);
  assert.equal(clock.getSnapshot(), 2000);
  assert.equal(b.mock.callCount(), 1);
  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(clock.getSnapshot(), 11_000);
  assert.equal(b.mock.callCount(), 2);

  offA();
  offB();
  t.mock.timers.tick(1000);
  assert.equal(clock.getSnapshot(), 11_000);
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(clock.getSnapshot(), 11_000);
});

test('a shared ban ticker notifies both subscribers at a cooldown deadline and returns to a 30s cadence', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const clock = createSharedClock(30_000, undefined);
  const badges: number[] = [];
  const counts: number[] = [];
  const offBadge = clock.subscribe(() => badges.push(clock.getSnapshot()));
  const offCount = clock.subscribe(() => counts.push(clock.getSnapshot()), (now) => now < 13_150 ? 13_150 : undefined);
  t.mock.timers.tick(13_149);
  assert.equal(clock.getSnapshot(), 0);
  t.mock.timers.tick(1);
  assert.equal(badges.at(-1), 13_150);
  assert.equal(counts.at(-1), 13_150);
  t.mock.timers.tick(16_850);
  assert.equal(clock.getSnapshot(), 30_000);
  offCount();
  offBadge();
});

test('a Steam offset puts the next slot boundary at the exact millisecond used for copy expiry', () => {
  const before = getGuardTime(24_999, 5);
  assert.equal(before.remainingSeconds, 1);
  assert.equal(guardSlotEndMs(before.epochSlot, 5), 25_000);
  const boundary = getGuardTime(25_000, 5);
  assert.equal(boundary.epochSlot, before.epochSlot + 1);
  assert.equal(boundary.remainingSeconds, 30);
});

test('the Guard slot follows visible 60-second wall-clock jumps on the next tick and immediately on focus', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  const window = new EventTarget();
  const clock = createSharedClock(1000, page, window);
  const readSlot = () => getGuardTime(clock.getSnapshot(), 0).epochSlot;
  const off = clock.subscribe(() => {});
  assert.equal(readSlot(), 0);

  now += 60_000;
  t.mock.timers.tick(1000);
  assert.equal(readSlot(), 2);
  now += 60_000;
  window.dispatchEvent(new Event('focus'));
  assert.equal(readSlot(), 4);
  off();

  now += 60_000;
  window.dispatchEvent(new Event('focus'));
  assert.equal(readSlot(), 4);
});
