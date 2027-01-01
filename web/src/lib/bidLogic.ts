import type { GuestMe, LiveItem } from "./api";
import type { Currency } from "./money";

export type QuickBidChip = {
  kind: "min" | "plus";
  amount: number;
  delta: number;
};

const QUICK_BID_INCREMENTS: Record<Currency, [number, number]> = {
  THB: [500, 1000],
  EUR: [20, 50],
  USD: [20, 50],
};

/**
 * 1-tap quick-bid chips for Typ A lots: minimum next bid (`minNext`), plus two
 * currency-appropriate increments (e.g. +500 / +1,000 for THB, +20 / +50 for EUR/USD).
 */
export function quickBidChips(minNext: number, currency: Currency = "THB"): QuickBidChip[] {
  const base = Math.round(Math.max(0, minNext) * 100) / 100;
  if (!(base > 0)) return [];
  const [step1, step2] = QUICK_BID_INCREMENTS[currency] ?? QUICK_BID_INCREMENTS.THB;
  return [
    { kind: "min", amount: base, delta: 0 },
    { kind: "plus", amount: Math.round((base + step1) * 100) / 100, delta: step1 },
    { kind: "plus", amount: Math.round((base + step2) * 100) / 100, delta: step2 },
  ];
}

export type ItemStatus = "winning" | "outbid" | null;
export type FilterKey = "all" | "mine" | "winning" | "outbid" | "watching";
export const FILTERS: FilterKey[] = ["all", "mine", "winning", "outbid", "watching"];
/** After the close "Mine" is redundant: All / Won / Not won, plus lots the guest was watching. */
export const CLOSED_FILTERS: FilterKey[] = ["all", "winning", "outbid", "watching"];
export function filtersFor(closed: boolean): FilterKey[] {
  return closed ? CLOSED_FILTERS : FILTERS;
}

/** Which edges of a horizontal chip row still have chips out of view. */
export function chipScrollEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): { left: boolean; right: boolean } {
  const hidden = scrollWidth - clientWidth;
  if (hidden <= 2) return { left: false, right: false };
  return { left: scrollLeft > 2, right: scrollLeft < hidden - 2 };
}

/** The next valid bid: starting bid when nobody bid yet, else high + increment. */
export function minNextBid(it: Pick<LiveItem, "bidCount" | "startingBid" | "highBid" | "minIncrement">): number {
  return it.bidCount === 0 ? it.startingBid : it.highBid + it.minIncrement;
}

export function itemStatus(it: Pick<LiveItem, "id" | "leaderKey">, me: GuestMe | null | undefined): ItemStatus {
  if (!me?.leaderKey) return null;
  if (it.leaderKey && it.leaderKey === me.leaderKey) return "winning";
  if (me.bidItemIds?.includes(it.id)) return "outbid";
  return null;
}

export function filterItems<T extends Pick<LiveItem, "id" | "leaderKey">>(
  items: T[],
  filter: FilterKey,
  me: GuestMe | null | undefined,
  watchedIds: readonly string[] = [],
): T[] {
  if (filter === "all") return items;
  if (filter === "watching") return items.filter((it) => watchedIds.includes(it.id));
  return items.filter((it) => {
    const st = itemStatus(it, me);
    if (filter === "mine") return st !== null;
    return st === filter;
  });
}

export function filterCounts(
  items: Array<Pick<LiveItem, "id" | "leaderKey">>,
  me: GuestMe | null | undefined,
  watchedIds: readonly string[] = [],
): Record<FilterKey, number> {
  const c: Record<FilterKey, number> = { all: items.length, mine: 0, winning: 0, outbid: 0, watching: 0 };
  for (const it of items) {
    const st = itemStatus(it, me);
    if (st) c.mine += 1;
    if (st === "winning") c.winning += 1;
    if (st === "outbid") c.outbid += 1;
    if (watchedIds.includes(it.id)) c.watching += 1;
  }
  return c;
}

type Biddable = Pick<LiveItem, "bidCount" | "startingBid" | "highBid" | "minIncrement"> & { buyNow?: number | null };

/**
 * The amount on the big button: the guest's stepped amount, never below the current minimum
 * (the high bid may have moved while they looked). Classic auctions have no buy-now cap.
 */
export function effectiveAmount(chosen: number | undefined, it: Biddable): number {
  const min = minNextBid(it);
  return chosen == null || chosen < min ? min : chosen;
}

/** +/- stepper: one increment at a time, clamped at the minimum next bid. */
export function stepAmount(current: number, dir: 1 | -1, it: Biddable): number {
  return effectiveAmount(current + dir * it.minIncrement, it);
}

export function canStepDown(current: number, it: Biddable): boolean {
  return current > minNextBid(it);
}

export function canStepUp(_current: number, _it: Biddable): boolean {
  return true;
}

/** Buy-now / fixed-price is disabled for Typ A classic auctions. */
export function isFixedPrice(_it?: Pick<LiveItem, "buyNow" | "startingBid">): boolean {
  return false;
}

/** Buy-now is disabled for Typ A classic auctions. */
export function onlyBuyNow(_it?: Biddable): boolean {
  return false;
}

/** Items that just went from "winning" to "outbid" (for the banner + vibration). */
export function newlyOutbid(prev: Record<string, ItemStatus>, next: Record<string, ItemStatus>): string[] {
  return Object.keys(next).filter((id) => prev[id] === "winning" && next[id] === "outbid");
}

export function statusMap(items: Array<Pick<LiveItem, "id" | "leaderKey">>, me: GuestMe | null | undefined): Record<string, ItemStatus> {
  const out: Record<string, ItemStatus> = {};
  for (const it of items) out[it.id] = itemStatus(it, me);
  return out;
}

export function wonItems<T extends Pick<LiveItem, "id" | "leaderKey">>(items: T[], me: GuestMe | null | undefined): T[] {
  return items.filter((it) => itemStatus(it, me) === "winning");
}

/** Server clock minus device clock (ms), so countdowns follow the server, not a wrong phone clock. */
export function clockOffset(serverNowIso: string | undefined, receivedAt: number): number {
  const s = serverNowIso ? Date.parse(serverNowIso) : NaN;
  return Number.isFinite(s) ? s - receivedAt : 0;
}

/** Short haptic nudge where supported (Android); silently nothing on iOS / LINE. */
export function vibrate(pattern: number | number[]): void {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") navigator.vibrate(pattern);
  } catch {
    /* ignore */
  }
}

export type EventStatus = "scheduled" | "open" | "closed";

/** Status at `now` (server-corrected): the board flips at the exact second without waiting for a push. */
export function statusAt(ev: { status: EventStatus; startsAt: string; endsAt: string }, now: number): EventStatus {
  if (ev.status === "closed") return "closed";
  const start = Date.parse(ev.startsAt);
  const end = Date.parse(ev.endsAt);
  if (Number.isFinite(end) && now >= end) return "closed";
  if (ev.status === "scheduled" && Number.isFinite(start) && now < start) return "scheduled";
  return "open";
}

export type LotTone = "winning" | "outbid" | "sold" | "lost" | null;

/**
 * What a lot card should say once a lot can take no more bids.
 * A lot closed on its own is settled the same way as a closed auction:
 * the leader has the hammer, everyone else did not win, and the live ring comes off.
 */
export function lotFace(input: {
  auctionClosed: boolean;
  lotClosed: boolean;
  sold: boolean;
  bidCount: number;
  status: ItemStatus;
}): {
  tone: LotTone;
  badge: "bid.yours" | "bid.soldShort" | "bid.won" | "bid.winning" | "bid.lost" | "bid.outbid" | null;
  icon: "" | "✓ " | "↑ ";
  price: "bid.winningBid" | "bid.current" | "bid.starting";
  leader: "bid.wonBy" | "bid.leading" | null;
  ring: boolean;
  showTopBid: boolean;
} {
  const settled = input.auctionClosed || input.lotClosed;
  const over = settled || input.sold;
  const tone: LotTone = input.sold
    ? input.status === "winning" ? "winning" : "sold"
    : settled && input.status === "outbid" ? "lost" : input.status;
  const badge = input.sold
    ? input.status === "winning" ? "bid.yours" as const : "bid.soldShort" as const
    : input.status === "winning"
      ? (settled ? "bid.won" as const : "bid.winning" as const)
      : input.status === "outbid"
        ? (settled ? "bid.lost" as const : "bid.outbid" as const)
        : null;
  const icon = input.sold ? "" : tone === "winning" ? "✓ " : tone === "outbid" ? "↑ " : "";
  const price = input.bidCount === 0 ? "bid.starting" as const : over ? "bid.winningBid" as const : "bid.current" as const;
  const leader = input.bidCount > 0 && !input.sold ? (over ? "bid.wonBy" as const : "bid.leading" as const) : null;
  return {
    tone,
    badge,
    icon,
    price,
    leader,
    ring: !over,
    showTopBid: !over && input.bidCount > 0,
  };
}

/** "1:05:09", "05:09" — hours only when needed. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
