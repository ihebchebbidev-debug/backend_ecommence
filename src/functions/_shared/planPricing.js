// Server-side plan prices and upgrade-quote math, mirroring the web's
// src/lib/billingPlans.ts. The platform bills natively in Tunisian dinars (TND):
// plan prices and upgrade quotes are all TND, with no USD list price or conversion.
// Kept in step with billingPlans.ts so what the seller is shown is what we charge.

export const PLAN_PRICES = {
  essentiel: { monthlyTnd: 0, annualTnd: null },
  expansion: { monthlyTnd: 276, annualTnd: 2760 },
  performance: { monthlyTnd: 555, annualTnd: 5550 },
  prestige: { monthlyTnd: 775, annualTnd: 7750 },
};

export const PLAN_NAMES = {
  essentiel: 'Essentiel', expansion: 'Expansion', performance: 'Performance', prestige: 'Prestige',
};

export const PLAN_CODES = ['essentiel', 'expansion', 'performance', 'prestige'];

const RANK = { essentiel: 0, expansion: 1, performance: 2, prestige: 3 };
const round2 = (n) => Math.round(n * 100) / 100;

/** Monthly upgrade: full monthly difference, no proration. */
function monthlyUpgradeCost(from, to) {
  return Math.max(0, (PLAN_PRICES[to]?.monthlyTnd ?? 0) - (PLAN_PRICES[from]?.monthlyTnd ?? 0));
}

/** Annual upgrade: (annual difference / 12) × remaining cycles including the current one. */
function annualUpgradeCost(from, to, remaining) {
  const diff = (PLAN_PRICES[to]?.annualTnd ?? 0) - (PLAN_PRICES[from]?.annualTnd ?? 0);
  return round2(Math.max(0, diff) / 12 * remaining);
}

/** Whole monthly cycles left until a paid annual period ends (current one included), 1–12. */
export function remainingCycles(periodEnd, now = new Date()) {
  if (!periodEnd) return 12;
  const end = new Date(periodEnd);
  if (!(end > now)) return 12;
  const months = (end.getUTCFullYear() - now.getUTCFullYear()) * 12 + end.getUTCMonth() - now.getUTCMonth()
    + (end.getUTCDate() > now.getUTCDate() ? 1 : 0);
  return Math.min(12, Math.max(1, months));
}

/**
 * Price to charge for moving to `to` on the chosen cycle (mirrors billingPlans.upgradeQuote):
 * - monthly target: monthly difference (no proration);
 * - annual → annual upgrade: (annual difference / 12) × remaining cycles;
 * - anything else to annual: the full annual price upfront.
 * Returns null when nothing is due (same plan, lower plan or Essentiel target).
 */
export function upgradeQuote(from, fromCycle, to, toCycle, periodEnd, now = new Date()) {
  if (!PLAN_PRICES[to] || !PLAN_PRICES[from]) return null;
  if (to === 'essentiel' || RANK[to] < RANK[from]) return null;
  if (toCycle === 'monthly') {
    if (from === to) return null;
    const amount = monthlyUpgradeCost(from, to);
    return amount > 0 ? { amount, kind: 'monthly', cycles: null } : null;
  }
  if (fromCycle === 'annual' && from !== 'essentiel') {
    if (from === to) return null;
    const cycles = remainingCycles(periodEnd, now);
    const amount = annualUpgradeCost(from, to, cycles);
    return amount > 0 ? { amount, kind: 'annual_prorated', cycles } : null;
  }
  const amount = PLAN_PRICES[to]?.annualTnd ?? 0;
  return amount > 0 ? { amount, kind: 'annual_full', cycles: null } : null;
}
