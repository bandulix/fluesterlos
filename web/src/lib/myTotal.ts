import type { GuestMe, LivePayload } from "./api";
import { itemStatus, type EventStatus } from "./bidLogic";
import { seedText } from "./projectCopy";

export type OverviewBadgeStatus = "leading" | "outbid" | "won" | "pledged";
export type OverviewItemKind = "auction" | "gewerk" | "need";

export type GuestOverviewItem = {
  id: string;
  kind: OverviewItemKind;
  title: string;
  subtitle?: string;
  amount: number;
  status: OverviewBadgeStatus;
  countedInTotal: boolean;
};

export type MyTotalSummary = {
  /** Sum of all Typ B fixed pledges (School building Gewerke + Fund-a-Need donations). */
  fixedPledgesTotal: number;
  /** Sum of all currently leading or won Typ A auction lots (outbid lots excluded). */
  leadingBidsTotal: number;
  /** Consolidated current total = fixedPledgesTotal + leadingBidsTotal. */
  currentTotal: number;
  leadingCount: number;
  outbidCount: number;
  wonCount: number;
  pledgedCount: number;
  items: GuestOverviewItem[];
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Pure helper computing a guest's live "My Total" breakdown (Typ B fixed pledges + leading/won
 * Typ A auction bids) and the full "My Overview" item list with status badges.
 */
export function computeMyTotalSummary(
  live: Pick<LivePayload, "items" | "projects" | "needs"> | null | undefined,
  me: GuestMe | null | undefined,
  eventStatus: EventStatus = "open",
  overrideProjectPledges?: Record<string, number>,
): MyTotalSummary {
  const items: GuestOverviewItem[] = [];
  let fixedPledgesTotal = 0;
  let leadingBidsTotal = 0;
  let leadingCount = 0;
  let outbidCount = 0;
  let wonCount = 0;
  let pledgedCount = 0;

  if (!live || !me) {
    return {
      fixedPledgesTotal: 0,
      leadingBidsTotal: 0,
      currentTotal: 0,
      leadingCount: 0,
      outbidCount: 0,
      wonCount: 0,
      pledgedCount: 0,
      items: [],
    };
  }

  // 1) Typ A auction lots (leading, won, or outbid)
  for (const lot of live.items) {
    const st = itemStatus(lot, me);
    if (!st) continue;
    const settled = eventStatus === "closed" || Boolean(lot.closed);
    const amount = round2(lot.bidCount > 0 ? lot.highBid : lot.startingBid);
    if (st === "winning") {
      const badge: OverviewBadgeStatus = settled ? "won" : "leading";
      if (badge === "won") wonCount += 1;
      else leadingCount += 1;
      leadingBidsTotal = round2(leadingBidsTotal + amount);
      items.push({
        id: `lot:${lot.id}`,
        kind: "auction",
        title: lot.title,
        amount,
        status: badge,
        countedInTotal: true,
      });
    } else {
      outbidCount += 1;
      items.push({
        id: `lot:${lot.id}`,
        kind: "auction",
        title: lot.title,
        amount,
        status: "outbid",
        countedInTotal: false,
      });
    }
  }

  // 2) Typ B School Building Gewerke pledges
  const gewerkMap = new Map<string, number>();
  for (const p of me.projectPledges ?? []) {
    if (p.amount > 0) gewerkMap.set(p.gewerkId, round2((gewerkMap.get(p.gewerkId) ?? 0) + p.amount));
  }
  if (overrideProjectPledges) {
    for (const [gewerkId, amount] of Object.entries(overrideProjectPledges)) {
      if (amount > 0) gewerkMap.set(gewerkId, round2(amount));
    }
  }
  const gewerkLookup = new Map<string, { title: string; projectTitle: string }>();
  for (const proj of live.projects ?? []) {
    const projectTitle = seedText(proj.copyKey, "title", proj.title);
    for (const gw of proj.gewerke) {
      gewerkLookup.set(gw.id, {
        title: seedText(gw.copyKey, "title", gw.title),
        projectTitle,
      });
    }
  }
  for (const [gewerkId, amount] of gewerkMap.entries()) {
    if (!(amount > 0)) continue;
    const meta = gewerkLookup.get(gewerkId);
    fixedPledgesTotal = round2(fixedPledgesTotal + amount);
    pledgedCount += 1;
    items.push({
      id: `gewerk:${gewerkId}`,
      kind: "gewerk",
      title: meta?.title ?? gewerkId,
      subtitle: meta?.projectTitle,
      amount,
      status: "pledged",
      countedInTotal: true,
    });
  }

  // 3) Typ B Fund-a-Need pledges (grouped per need)
  const needTotals = new Map<string, number>();
  for (const pledge of me.pledges ?? []) {
    if (pledge.amount > 0) {
      needTotals.set(pledge.needId, round2((needTotals.get(pledge.needId) ?? 0) + pledge.amount));
    }
  }
  const needLookup = new Map((live.needs ?? []).map((n) => [n.id, n]));
  for (const [needId, amount] of needTotals.entries()) {
    if (!(amount > 0)) continue;
    const need = needLookup.get(needId);
    fixedPledgesTotal = round2(fixedPledgesTotal + amount);
    pledgedCount += 1;
    items.push({
      id: `need:${needId}`,
      kind: "need",
      title: need?.title ?? needId,
      subtitle: need?.beneficiary || undefined,
      amount,
      status: "pledged",
      countedInTotal: true,
    });
  }

  // Sort: won & leading first, then pledged, then outbid last.
  const order: Record<OverviewBadgeStatus, number> = {
    won: 0,
    leading: 1,
    pledged: 2,
    outbid: 3,
  };
  items.sort((a, b) => order[a.status] - order[b.status] || b.amount - a.amount);

  return {
    fixedPledgesTotal,
    leadingBidsTotal,
    currentTotal: round2(fixedPledgesTotal + leadingBidsTotal),
    leadingCount,
    outbidCount,
    wonCount,
    pledgedCount,
    items,
  };
}

/** Client-side fallback formatter for Participant Reference IDs like "FL-042". */
export function formatParticipantRef(
  guestNo: number | null | undefined,
  invoiceId?: string | null,
): string {
  if (typeof guestNo === "number" && Number.isFinite(guestNo) && guestNo > 0) {
    return `FL-${String(Math.floor(guestNo)).padStart(3, "0")}`;
  }
  const tail = String(invoiceId ?? "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return tail ? `FL-${tail}` : "FL-000";
}
