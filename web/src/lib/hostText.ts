import type { LiveItem } from "./api";
import { Currency, formatAmount } from "./money";

/** Host item list: "Starting ฿2,000 · no bids", "High ฿2,400 · 3 bids". Classic Typ A auctions have no buy-now/fixed-price. */
export function hostPriceLine(
  it: Pick<LiveItem, "highBid" | "startingBid" | "bidCount"> & { soldViaBuyNow?: boolean; buyNow?: number | null },
  ccy: Currency,
): string {
  if (!it.bidCount) return `Starting ${formatAmount(it.startingBid, ccy)} · no bids`;
  return `High ${formatAmount(it.highBid, ccy)} · ${it.bidCount} bid${it.bidCount === 1 ? "" : "s"}`;
}
