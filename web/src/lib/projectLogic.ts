import type { Currency } from "./money";

/** Progress for one trade or a whole project. Amounts are minor-unit safe to the cent. */
export function tradeProgress(target: number, raised: number) {
  const goal = Math.round(target * 100) / 100;
  const got = Math.round(raised * 100) / 100;
  const remaining = Math.round(Math.max(0, goal - got) * 100) / 100;
  const percent = goal > 0 ? Math.min(100, Math.round((got / goal) * 1000) / 10) : 0;
  return { target: goal, raised: got, remaining, percent, funded: goal > 0 && remaining <= 0 };
}

export function projectProgress(trades: Array<{ target: number; raised: number }>) {
  const target = trades.reduce((sum, t) => sum + t.target, 0);
  const raised = trades.reduce((sum, t) => sum + t.raised, 0);
  return tradeProgress(target, raised);
}

const PLEDGE_ANCHORS = [1_000, 5_000, 10_000, 25_000, 50_000];

/** Set amounts below what is still open. The full remainder stays its own button. */
export function pledgePresets(remaining: number): number[] {
  const open = Math.round(remaining);
  return PLEDGE_ANCHORS.filter((n) => n > 0 && n < open).slice(0, 4);
}

export type QuickPledgeChip = {
  amount: number;
  kind: "preset" | "complete";
};

const QUICK_ANCHORS: Record<Currency, { standard: number[]; small: number[] }> = {
  THB: { standard: [1_000, 2_500, 5_000, 10_000], small: [250, 500] },
  EUR: { standard: [25, 50, 100, 250], small: [10, 20] },
  USD: { standard: [25, 50, 100, 250], small: [10, 20] },
};

/**
 * 1-tap quick-pledge chips for a Gewerk: currency-appropriate preset amounts strictly below
 * `remaining`, plus a "Complete Gewerk" chip whenever `remaining > 0`.
 */
export function quickPledgeChips(remaining: number, currency: Currency = "THB"): QuickPledgeChip[] {
  const open = Math.round(Math.max(0, remaining) * 100) / 100;
  if (open <= 0) return [];
  const cfg = QUICK_ANCHORS[currency] ?? QUICK_ANCHORS.THB;
  const standard = cfg.standard.filter((n) => n > 0 && n < open);
  const picks = standard.length > 0 ? standard : cfg.small.filter((n) => n > 0 && n < open);
  const chips: QuickPledgeChip[] = picks.slice(0, 4).map((amount) => ({ amount, kind: "preset" }));
  chips.push({ amount: open, kind: "complete" });
  return chips;
}

export const MILESTONES = [25, 50, 75, 100] as const;
export type MilestonePercent = (typeof MILESTONES)[number];

/** Returns the highest school-building funding milestone (25/50/75/100) crossed between two percentages. */
export function crossedMilestone(prevPercent: number, nextPercent: number): MilestonePercent | null {
  if (!Number.isFinite(prevPercent) || !Number.isFinite(nextPercent) || nextPercent <= prevPercent) {
    return null;
  }
  let hit: MilestonePercent | null = null;
  for (const m of MILESTONES) {
    if (prevPercent < m && nextPercent >= m) hit = m;
  }
  return hit;
}

/** The open trade closest to finished (skipping funded and host-locked trades). */
export function nextOpenTrade<T extends { remaining: number; percent: number; locked?: boolean }>(trades: T[]): T | null {
  const open = trades.filter((t) => !t.locked && t.remaining > 0);
  if (!open.length) return null;
  return [...open].sort((a, b) => b.percent - a.percent || a.remaining - b.remaining)[0];
}

export type GewerkSupporterView = {
  id: string;
  name: string;
  amount: number | null;
  anonymous: boolean;
  createdAt?: string;
};

export type ResolvedSupporter = {
  id: string;
  label: string;
  amount: number | null;
  anonymous: boolean;
  createdAt?: string;
};

/**
 * Resolves a Gewerk's supporters list (preferring the ordered `supporters` array from the API,
 * falling back to legacy `donors` + `anonymousGifts` for older payloads).
 * Anonymous entries always render with the localized `anonymousLabel`.
 */
export function resolveGewerkSupporters(
  gewerk: {
    supporters?: GewerkSupporterView[];
    donors?: Array<{ name: string; amount: number | null }>;
    anonymousGifts?: number;
  },
  anonymousLabel: string,
): ResolvedSupporter[] {
  if (Array.isArray(gewerk.supporters)) {
    return gewerk.supporters.map((s) => {
      const cleanName = s.name.trim();
      const anonymous = Boolean(s.anonymous) || !cleanName;
      return {
        id: s.id,
        label: anonymous ? anonymousLabel : cleanName,
        amount: s.amount,
        anonymous,
        createdAt: s.createdAt,
      };
    });
  }
  const list: ResolvedSupporter[] = [];
  for (let i = 0; i < (gewerk.donors?.length ?? 0); i++) {
    const d = gewerk.donors![i];
    list.push({ id: `donor-${i}`, label: d.name, amount: d.amount, anonymous: false });
  }
  for (let i = 0; i < (gewerk.anonymousGifts ?? 0); i++) {
    list.push({ id: `anon-${i}`, label: anonymousLabel, amount: null, anonymous: true });
  }
  return list;
}

/** Distinguishes manual host lock from 100%-funded lock. */
export function gewerkLockReason(gewerk: { funded: boolean; remaining: number; locked?: boolean }): "host_locked" | "funded" | null {
  if (gewerk.locked) return "host_locked";
  if (gewerk.funded || gewerk.remaining <= 0) return "funded";
  return null;
}

/** True when a Gewerk is locked by the host OR has reached 100% funding and pledge controls must be disabled. */
export function isGewerkPledgeLocked(gewerk: { funded: boolean; remaining: number; locked?: boolean }): boolean {
  return gewerkLockReason(gewerk) !== null;
}
