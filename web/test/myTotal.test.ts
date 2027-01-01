import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { GuestMe, LivePayload } from "../src/lib/api";
import { quickBidChips } from "../src/lib/bidLogic";
import { filterDeskInvoices, type HostInvoice } from "../src/lib/deskText";
import { computeMyTotalSummary, formatParticipantRef } from "../src/lib/myTotal";

const sampleLive: Pick<LivePayload, "items" | "projects" | "needs"> = {
  items: [
    {
      id: "lot-lead",
      title: "Boutique Hotel Weekend",
      description: "",
      photoUrl: null,
      startingBid: 2000,
      minIncrement: 200,
      buyNow: null,
      sortOrder: 0,
      highBid: 3500,
      highBidder: "Anna",
      leaderKey: "me-key",
      bidCount: 4,
    },
    {
      id: "lot-outbid",
      title: "Signed Jersey",
      description: "",
      photoUrl: null,
      startingBid: 1000,
      minIncrement: 100,
      buyNow: null,
      sortOrder: 1,
      highBid: 2200,
      highBidder: "Ben",
      leaderKey: "other-key",
      bidCount: 3,
    },
    {
      id: "lot-closed-win",
      title: "Wine Tasting Voucher",
      description: "",
      photoUrl: null,
      startingBid: 1500,
      minIncrement: 100,
      buyNow: null,
      sortOrder: 2,
      highBid: 1800,
      highBidder: "Anna",
      leaderKey: "me-key",
      bidCount: 2,
      closed: true,
    },
    {
      id: "lot-unbid",
      title: "Spa Voucher",
      description: "",
      photoUrl: null,
      startingBid: 1000,
      minIncrement: 100,
      buyNow: null,
      sortOrder: 3,
      highBid: 1000,
      highBidder: null,
      leaderKey: null,
      bidCount: 0,
    },
  ],
  projects: [
    {
      id: "proj-1",
      title: "School building",
      description: "",
      photoUrl: null,
      sortOrder: 0,
      placeholder: false,
      target: 100_000,
      raised: 25_000,
      remaining: 75_000,
      percent: 25,
      funded: false,
      donorCount: 3,
      gewerke: [
        {
          id: "gw-roof",
          title: "Roof",
          description: "",
          photoUrl: null,
          sortOrder: 0,
          placeholder: false,
          target: 50_000,
          raised: 10_000,
          remaining: 40_000,
          percent: 20,
          funded: false,
          donorCount: 1,
          donors: [],
        },
      ],
    },
  ],
  needs: [
    {
      id: "need-lunch",
      title: "School lunches",
      beneficiary: "Mercy Centre",
      description: "",
      photoUrl: null,
      targetAmount: 20_000,
      minPledge: 500,
      suggestedAmounts: [1000, 2500],
      unitLabel: null,
      unitAmount: null,
      capAtTarget: false,
      endsAt: null,
      open: true,
      sortOrder: 0,
      example: false,
      raised: 2500,
      donorCount: 1,
      pledgeCount: 2,
      percent: 12.5,
      barPercent: 12.5,
      fullyFunded: false,
      overFunded: false,
      label: "",
    },
  ],
};

const sampleMe: GuestMe = {
  guest: {
    id: "g-1",
    name: "Anna Müller",
    email: "anna@example.org",
    phone: null,
  },
  leaderKey: "me-key",
  bidItemIds: ["lot-lead", "lot-outbid", "lot-closed-win"],
  projectPledges: [{ gewerkId: "gw-roof", amount: 5000 }],
  pledges: [
    { id: "p-1", needId: "need-lunch", amount: 1000, units: null, anonymous: false, createdAt: "", canUndo: false },
    { id: "p-2", needId: "need-lunch", amount: 1500, units: null, anonymous: false, createdAt: "", canUndo: false },
  ],
};

describe("My Total calculation & My Overview status badges", () => {
  it("sums Typ B fixed pledges + leading/won Typ A bids and excludes outbid lots", () => {
    const summary = computeMyTotalSummary(sampleLive, sampleMe, "open");
    // Fixed pledges: 5,000 (Roof) + 1,000 + 1,500 (School lunches) = 7,500
    expect(summary.fixedPledgesTotal).toBe(7500);
    // Leading/won Typ A: 3,500 (leading) + 1,800 (closed lot won) = 5,300; outbid (2,200) excluded!
    expect(summary.leadingBidsTotal).toBe(5300);
    expect(summary.currentTotal).toBe(12800);
    expect(summary.leadingCount).toBe(1);
    expect(summary.wonCount).toBe(1);
    expect(summary.outbidCount).toBe(1);
    expect(summary.pledgedCount).toBe(2);

    const byId = Object.fromEntries(summary.items.map((it) => [it.id, it]));
    expect(byId["lot:lot-lead"]).toMatchObject({ status: "leading", amount: 3500, countedInTotal: true });
    expect(byId["lot:lot-closed-win"]).toMatchObject({ status: "won", amount: 1800, countedInTotal: true });
    expect(byId["lot:lot-outbid"]).toMatchObject({ status: "outbid", amount: 2200, countedInTotal: false });
    expect(byId["gewerk:gw-roof"]).toMatchObject({ status: "pledged", amount: 5000, countedInTotal: true });
    expect(byId["need:need-lunch"]).toMatchObject({ status: "pledged", amount: 2500, countedInTotal: true });
  });

  it("flips leading auction lots to Won when the event closes", () => {
    const closed = computeMyTotalSummary(sampleLive, sampleMe, "closed");
    expect(closed.leadingCount).toBe(0);
    expect(closed.wonCount).toBe(2);
    expect(closed.leadingBidsTotal).toBe(5300);
    expect(closed.currentTotal).toBe(12800);
    expect(closed.items.find((i) => i.id === "lot:lot-lead")?.status).toBe("won");
  });

  it("applies local project pledge overrides cleanly on ProjectsPage", () => {
    const summary = computeMyTotalSummary(sampleLive, sampleMe, "open", { "gw-roof": 12000 });
    expect(summary.fixedPledgesTotal).toBe(14500);
    expect(summary.currentTotal).toBe(19800);
  });
});

describe("Typ A quick-bid chips", () => {
  it("generates currency-appropriate 1-tap increments (+500 / +1,000 for THB, +20 / +50 for EUR/USD)", () => {
    expect(quickBidChips(1100, "THB")).toEqual([
      { kind: "min", amount: 1100, delta: 0 },
      { kind: "plus", amount: 1600, delta: 500 },
      { kind: "plus", amount: 2100, delta: 1000 },
    ]);
    expect(quickBidChips(50, "EUR")).toEqual([
      { kind: "min", amount: 50, delta: 0 },
      { kind: "plus", amount: 70, delta: 20 },
      { kind: "plus", amount: 100, delta: 50 },
    ]);
    expect(quickBidChips(100, "USD")).toEqual([
      { kind: "min", amount: 100, delta: 0 },
      { kind: "plus", amount: 120, delta: 20 },
      { kind: "plus", amount: 150, delta: 50 },
    ]);
  });
});

describe("Static QR consolidated checkout & participant reference", () => {
  it("formats participant reference IDs as FL-XXX with fallback when guestNo is absent", () => {
    expect(formatParticipantRef(42)).toBe("FL-042");
    expect(formatParticipantRef(7)).toBe("FL-007");
    expect(formatParticipantRef(1234)).toBe("FL-1234");
    expect(formatParticipantRef(null, "a1b2c3d4-0000-0000-0000-000000000000")).toBe("FL-A1B2C3");
  });

  it("InvoicePage renders ONLY static host QR image and never imports dynamic QRCodeCanvas", () => {
    const src = readFileSync(new URL("../src/pages/InvoicePage.tsx", import.meta.url), "utf8");
    expect(src).not.toContain("QRCodeCanvas");
    expect(src).not.toContain("qrcode.react");
    expect(src).toContain("hostQrSrc");
    expect(src).toContain("participantRef");
    expect(src).toContain("inv.manualAmountNote");
    expect(src).toContain("inv.noStaticQr");
  });
});

describe("Admin fast payment desk filters (partial, participantRef, paymentNote)", () => {
  const mk = (over: Partial<HostInvoice>): HostInvoice => ({
    id: "inv-1",
    participantRef: "FL-042",
    guestId: "g-1",
    guestName: "Anna Müller",
    guestEmail: "anna@example.org",
    guestPhone: null,
    total: 5000,
    paidAmount: null,
    paymentNote: "",
    status: "unpaid",
    paymentMethod: null,
    paidBy: null,
    hasPayslip: false,
    paidAt: null,
    vouchersEmailedAt: null,
    lines: [],
    ...over,
  });

  it("filters partial payments and matches participant reference and payment notes in search", () => {
    const list = [
      mk({ id: "i-partial", participantRef: "FL-042", status: "partial", paidAmount: 2000, paymentNote: "Rest in cash tomorrow" }),
      mk({ id: "i-paid", participantRef: "FL-007", status: "paid", paidAmount: 5000, paymentMethod: "qr" }),
    ];
    expect(filterDeskInvoices(list, "partial", "").map((i) => i.id)).toEqual(["i-partial"]);
    expect(filterDeskInvoices(list, "all", "FL-042").map((i) => i.id)).toEqual(["i-partial"]);
    expect(filterDeskInvoices(list, "all", "tomorrow").map((i) => i.id)).toEqual(["i-partial"]);
  });
});
