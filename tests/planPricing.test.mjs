// Pins the server-side subscription quote math (used by create-payment) to the
// same results the website shows the seller (src/lib/billingPlans.ts upgradeQuote).
import test from 'node:test';
import assert from 'node:assert/strict';
import { upgradeQuote, PLAN_PRICES } from '../src/functions/_shared/planPricing.js';

const now = new Date('2026-01-15T00:00:00Z');

test('monthly upgrade charges the monthly difference, no proration', () => {
  const q = upgradeQuote('essentiel', 'monthly', 'expansion', 'monthly', null, now);
  assert.equal(q.kind, 'monthly');
  assert.equal(q.amount, PLAN_PRICES.expansion.monthlyTnd); // 276
  const q2 = upgradeQuote('expansion', 'monthly', 'performance', 'monthly', null, now);
  assert.equal(q2.amount, 555 - 276);
});

test('same plan or downgrade or Essentiel target is not payable', () => {
  assert.equal(upgradeQuote('expansion', 'monthly', 'expansion', 'monthly', null, now), null);
  assert.equal(upgradeQuote('performance', 'monthly', 'expansion', 'monthly', null, now), null);
  assert.equal(upgradeQuote('expansion', 'monthly', 'essentiel', 'monthly', null, now), null);
});

test('moving to annual from a monthly/essentiel plan charges full annual upfront', () => {
  const q = upgradeQuote('essentiel', 'monthly', 'performance', 'annual', null, now);
  assert.equal(q.kind, 'annual_full');
  assert.equal(q.amount, PLAN_PRICES.performance.annualTnd); // 5550
});

test('annual -> annual upgrade is prorated by remaining whole cycles', () => {
  // ~6 whole cycles left of a paid year
  const periodEnd = '2026-07-20T00:00:00Z';
  const q = upgradeQuote('expansion', 'annual', 'performance', 'annual', periodEnd, now);
  assert.equal(q.kind, 'annual_prorated');
  const diff = PLAN_PRICES.performance.annualTnd - PLAN_PRICES.expansion.annualTnd; // 2790
  const expected = Math.round(diff / 12 * q.cycles * 100) / 100;
  assert.equal(q.amount, expected);
  assert.ok(q.cycles >= 1 && q.cycles <= 12);
});

test('prestige target from Essentiel monthly charges its monthly price', () => {
  const q = upgradeQuote('essentiel', 'monthly', 'prestige', 'monthly', null, now);
  assert.equal(q.amount, 775);
});
