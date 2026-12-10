import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RULES, describeBudget, eligibleSizes, floorPct, normaliseRules, parsePct, remainingPct, spend,
} from '../src/budget.ts';

test('tighter limit wins', () => {
  assert.equal(remainingPct({ fiveHour: 30, weekly: 90 }), 30);
  assert.equal(remainingPct({ fiveHour: 75, weekly: 70 }), 70);
  assert.deepEqual(eligibleSizes(remainingPct({ fiveHour: 30, weekly: 90 })), ['small']);
});

test('19 → none, 20 → small', () => {
  assert.deepEqual(eligibleSizes(19), []);
  assert.deepEqual(eligibleSizes(20), ['small']);
});

test('45 → medium + small, largest first', () => {
  assert.deepEqual(eligibleSizes(45), ['medium', 'small']);
});

test('75 and 61 → all sizes, largest first', () => {
  assert.deepEqual(eligibleSizes(75), ['large', 'medium', 'small']);
  assert.deepEqual(eligibleSizes(61), ['large', 'medium', 'small']);
  assert.deepEqual(eligibleSizes(60), ['large', 'medium', 'small']);
  assert.deepEqual(eligibleSizes(59), ['medium', 'small']);
});

test('floor is the smallest threshold', () => {
  assert.equal(floorPct(), 20);
});

test('spend subtracts from both limits and never goes below 0', () => {
  assert.deepEqual(spend({ fiveHour: 75, weekly: 70 }, 'large'), { fiveHour: 55, weekly: 50 });
  assert.deepEqual(spend({ fiveHour: 30, weekly: 90 }, 'small'), { fiveHour: 25, weekly: 85 });
  assert.deepEqual(spend({ fiveHour: 3, weekly: 15 }, 'large'), { fiveHour: 0, weekly: 0 });
});

test('spend does not mutate its input', () => {
  const b = { fiveHour: 50, weekly: 50 };
  spend(b, 'medium');
  assert.deepEqual(b, { fiveHour: 50, weekly: 50 });
});

test('parsePct accepts 0-100 and rejects everything else with a clear error', () => {
  assert.equal(parsePct('0', '--x'), 0);
  assert.equal(parsePct('100', '--x'), 100);
  assert.equal(parsePct('45%', '--x'), 45);
  for (const bad of ['-1', '101', 'abc', '']) {
    assert.throws(() => parsePct(bad, '--weekly'), /--weekly/);
  }
});

test('rules from the database are used; bad rows fall back to defaults', () => {
  const custom = normaliseRules([{ size: 'small', min_remaining_pct: 10, est_cost_pct: 1 }]);
  assert.deepEqual(eligibleSizes(15, custom), ['small']);
  assert.deepEqual(normaliseRules(null), [...DEFAULT_RULES]);
  assert.deepEqual(normaliseRules([{ size: 'huge' }]), [...DEFAULT_RULES]);
});

test('budget line names the sizes that fit', () => {
  assert.equal(
    describeBudget({ fiveHour: 45, weekly: 90 }),
    '5-hour 45% left · weekly 90% left → can take medium, small tickets',
  );
  assert.match(describeBudget({ fiveHour: 10, weekly: 90 }), /nothing fits/);
});
