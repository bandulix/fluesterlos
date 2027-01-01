export type AuctionStatus = "scheduled" | "open" | "closed";

export const BUY_NOW_DISABLED_ERROR = "Buy-now is disabled for classic auctions";

/** Classic auction anti-sniping window and extension duration (seconds). */
export const ANTI_SNIPING_WINDOW_SECONDS = 120;
export const ANTI_SNIPING_EXTENSION_SECONDS = 120;

export const CURRENCIES = ["USD", "EUR", "THB"] as const;
export type Currency = (typeof CURRENCIES)[number];

export function parseCurrency(raw: unknown): Currency {
  const v = String(raw ?? "").toUpperCase();
  return v === "USD" || v === "EUR" || v === "THB" ? v : "THB";
}

export function formatMoney(amount: number | string, currency: Currency = "THB"): string {
  const n = money(amount);
  const symbol: Record<Currency, string> = { USD: "$", EUR: "€", THB: "฿" };
  return `${symbol[currency]}${n.toFixed(2)}`;
}

export function auctionStatus(startsAt: Date | string, endsAt: Date | string, now = new Date()): AuctionStatus {
  const start = new Date(startsAt).getTime();
  const end = new Date(endsAt).getTime();
  const t = now.getTime();
  if (t < start) return "scheduled";
  if (t >= end) return "closed";
  return "open";
}

/** True when a valid bid lands inside the final anti-sniping window (0 < endsAt - now <= windowSeconds). */
export function shouldTriggerAntiSniping(
  endsAt: Date | string,
  now: Date | string = new Date(),
  windowSeconds = ANTI_SNIPING_WINDOW_SECONDS,
): boolean {
  const remainingMs = new Date(endsAt).getTime() - new Date(now).getTime();
  return remainingMs > 0 && remainingMs <= windowSeconds * 1000;
}

/** Next auction end time after an anti-sniping extension. */
export function computeAntiSnipingEndsAt(
  endsAt: Date | string,
  now: Date | string = new Date(),
  extensionSeconds = ANTI_SNIPING_EXTENSION_SECONDS,
): Date {
  const baseMs = Math.max(new Date(endsAt).getTime(), new Date(now).getTime());
  return new Date(baseMs + extensionSeconds * 1000);
}

const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOOKS_LIKE_PHONE = /^[+\d][\d\s().-]{6,}$/;

/**
 * Public display name / pseudonym for bid history and live feeds.
 * Never leaks an email address or raw phone number.
 */
export function publicBidderName(input: {
  name?: string | null;
  displayName?: string | null;
  guestNo?: number | null;
}): string {
  const candidates = [input.name, input.displayName];
  for (const raw of candidates) {
    const clean = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (LOOKS_LIKE_EMAIL.test(clean) || clean.includes("@")) continue;
    if (LOOKS_LIKE_PHONE.test(clean)) continue;
    return clean;
  }
  return input.guestNo ? `Guest ${input.guestNo}` : "Guest";
}

export function money(n: number | string): number {
  return Math.round(Number(n) * 100) / 100;
}
