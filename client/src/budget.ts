// Simulated donor budget. remaining % = min(5-hour left, weekly left).

import type { SizeRule, TicketSize } from './types.ts';

export const DEFAULT_RULES: readonly SizeRule[] = Object.freeze([
  { size: 'small', min_remaining_pct: 20, est_cost_pct: 5 },
  { size: 'medium', min_remaining_pct: 40, est_cost_pct: 10 },
  { size: 'large', min_remaining_pct: 60, est_cost_pct: 20 },
]);

export interface Budget {
  readonly fiveHour: number;
  readonly weekly: number;
}

/** Parses a percentage 0-100. Throws a readable error naming the option. */
export function parsePct(value: string | number | undefined, name: string): number {
  if (value === undefined || value === '') throw new Error(`${name} is required (a percentage from 0 to 100)`);
  const n = typeof value === 'number' ? value : Number(String(value).trim().replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new Error(`${name} must be a percentage from 0 to 100, got "${value}"`);
  }
  return n;
}

export function remainingPct(budget: Budget): number {
  return Math.min(budget.fiveHour, budget.weekly);
}

/** The smallest threshold: below it nothing can be claimed. */
export function floorPct(rules: readonly SizeRule[] = DEFAULT_RULES): number {
  if (rules.length === 0) return Infinity;
  return Math.min(...rules.map((r) => r.min_remaining_pct));
}

/** Sizes that fit the remaining percentage, largest threshold first. */
export function eligibleSizes(remaining: number, rules: readonly SizeRule[] = DEFAULT_RULES): TicketSize[] {
  return [...rules]
    .filter((r) => remaining >= r.min_remaining_pct)
    .sort((a, b) => b.min_remaining_pct - a.min_remaining_pct)
    .map((r) => r.size);
}

/** Returns a new budget with the size's estimated cost taken from both limits (never below 0). */
export function spend(budget: Budget, size: TicketSize, rules: readonly SizeRule[] = DEFAULT_RULES): Budget {
  const rule = rules.find((r) => r.size === size) ?? DEFAULT_RULES.find((r) => r.size === size);
  const cost = rule?.est_cost_pct ?? 0;
  return {
    fiveHour: Math.max(0, budget.fiveHour - cost),
    weekly: Math.max(0, budget.weekly - cost),
  };
}

/** Uses rows from size_rules when they look valid, else the built-in defaults. */
export function normaliseRules(rows: unknown): SizeRule[] {
  if (!Array.isArray(rows) || rows.length === 0) return [...DEFAULT_RULES];
  const valid = rows.filter(
    (r): r is SizeRule =>
      typeof r === 'object' &&
      r !== null &&
      ['small', 'medium', 'large'].includes((r as SizeRule).size) &&
      Number.isFinite((r as SizeRule).min_remaining_pct) &&
      Number.isFinite((r as SizeRule).est_cost_pct),
  );
  return valid.length > 0 ? valid.map((r) => ({ ...r })) : [...DEFAULT_RULES];
}

const fmt = (n: number): string => `${Math.round(n * 10) / 10}%`;

export function describeBudget(budget: Budget, rules: readonly SizeRule[] = DEFAULT_RULES): string {
  const sizes = eligibleSizes(remainingPct(budget), rules);
  const can = sizes.length > 0 ? `can take ${sizes.join(', ')} tickets` : `below ${fmt(floorPct(rules))}, nothing fits`;
  return `5-hour ${fmt(budget.fiveHour)} left · weekly ${fmt(budget.weekly)} left → ${can}`;
}
