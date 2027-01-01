import { describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import Fastify from "fastify";
import { pool } from "../src/db.js";
import {
  ANTI_SNIPING_EXTENSION_SECONDS,
  BUY_NOW_DISABLED_ERROR,
  computeAntiSnipingEndsAt,
  publicBidderName,
  shouldTriggerAntiSniping,
} from "../src/auction.js";
import { registerRestRoutes } from "../src/rest.js";
import { registerEventControlRoutes } from "../src/eventControls.js";
import { registerProjectRoutes } from "../src/projectRoutes.js";
import { presentSupporters, type GiftRow } from "../src/projects.js";
import { resolveGuestJoinTarget, validateGuestJoinInput } from "../src/guestAuth.js";
import { computeCombinedInvoiceTotals, formatParticipantRef } from "../src/invoices.js";
import { registerInvoiceGuestRoutes } from "../src/invoiceGuestRoutes.js";
import { registerInvoiceHostRoutes } from "../src/invoiceHostRoutes.js";
import { promptPayPayload } from "../src/promptpay.js";
import { resultsCsv, resultsXlsx, type EventResults } from "../src/results.js";
import {
  gewerkTableUrl,
  itemTableUrl,
  pdfMoney,
  registerTablePdfRoutes,
  renderSchoolPosterPdf,
  renderTableCardsPdf,
  resolveBrandLogoPath,
  schoolPosterUrl,
  type TablePdfCard,
} from "../src/tablePdf.js";

describe("mandatory first name, surname, and email join validation", () => {
  it("requires firstName, surname, and valid email (phone optional/nullable)", () => {
    const ok = validateGuestJoinInput({
      firstName: "  Anna ",
      surname: " Müller  ",
      email: "  Anna.Mueller@Example.ORG ",
    });
    expect(ok).toEqual({
      ok: true,
      firstName: "Anna",
      surname: "Müller",
      email: "anna.mueller@example.org",
      displayName: "Anna Müller",
      name: "Anna Müller",
      phone: null,
    });
  });

  it("rejects missing firstName, surname, or invalid email with clear field errors", () => {
    const empty = validateGuestJoinInput({ firstName: "", surname: " ", email: "" });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.fields.firstName).toMatch(/first name/i);
      expect(empty.fields.surname).toMatch(/surname/i);
      expect(empty.fields.email).toMatch(/email/i);
    }

    const badEmail = validateGuestJoinInput({
      firstName: "Max",
      surname: "Mustermann",
      email: "not-an-email",
    });
    expect(badEmail.ok).toBe(false);
    if (!badEmail.ok) {
      expect(badEmail.fields.email).toMatch(/valid email/i);
    }
  });

  it("handles optional mobile number: empty/null stays nullable, valid normalizes to E.164, invalid fails with field error", () => {
    // Empty string, whitespace, or null -> phone stays null
    for (const phone of [undefined, null, "", "   "]) {
      const res = validateGuestJoinInput({
        firstName: "Anna",
        surname: "Müller",
        email: "anna@example.org",
        phone,
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.phone).toBeNull();
    }

    // Valid Thai local number -> normalized with default TH country code
    const thai = validateGuestJoinInput({
      firstName: "Anna",
      surname: "Müller",
      email: "anna@example.org",
      phone: "081 234 5678",
    });
    expect(thai.ok).toBe(true);
    if (thai.ok) expect(thai.phone).toBe("+66812345678");

    // Valid international number -> normalized to E.164
    const intl = validateGuestJoinInput({
      firstName: "Anna",
      surname: "Müller",
      email: "anna@example.org",
      phone: "+49 151 23456789",
    });
    expect(intl.ok).toBe(true);
    if (intl.ok) expect(intl.phone).toBe("+4915123456789");

    // Invalid non-empty mobile numbers -> clear 400 validation error
    for (const bad of ["123", "not-a-phone", "081 234", 12345]) {
      const res = validateGuestJoinInput({
        firstName: "Anna",
        surname: "Müller",
        email: "anna@example.org",
        phone: bad,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.fields.phone).toMatch(/valid phone/i);
        expect(res.error).toMatch(/valid phone/i);
      }
    }
  });

  it("resolves (event_id, phone) uniqueness cleanly for same guest vs another guest vs pre-added phone-only guest", () => {
    const anna = { id: "g-anna", email: "anna@example.org", phone: "+66812345678", claimed_at: new Date("2026-01-01T00:00:00Z") };
    const ben = { id: "g-ben", email: "ben@example.org", phone: null, claimed_at: new Date("2026-01-01T00:00:00Z") };
    const preAdded = { id: "g-vip", email: null, phone: "+66899998888", claimed_at: null };
    const claimedPhoneOnly = {
      id: "g-legacy-claimed",
      email: null,
      phone: "+66899997777",
      claimed_at: new Date("2026-01-01T00:00:00Z"),
    };

    // Same guest re-joining with their own phone succeeds
    expect(resolveGuestJoinTarget(anna, anna)).toEqual({ ok: true, targetId: "g-anna" });
    // Existing guest adding an unused phone succeeds
    expect(resolveGuestJoinTarget(ben, undefined)).toEqual({ ok: true, targetId: "g-ben" });
    // Brand-new guest with unused phone succeeds
    expect(resolveGuestJoinTarget(undefined, undefined)).toEqual({ ok: true, targetId: null });
    // Host pre-added unclaimed phone-only guest (email: null, claimed_at: null) can be claimed cleanly
    expect(resolveGuestJoinTarget(undefined, preAdded)).toEqual({ ok: true, targetId: "g-vip" });
    // Already-claimed phone-only guest (email: null, claimed_at set) cannot be claimed by an unverified caller
    expect(resolveGuestJoinTarget(undefined, claimedPhoneOnly)).toMatchObject({
      ok: false,
      statusCode: 409,
    });
    // Existing guest attempting to take another guest's phone returns 409 conflict
    expect(resolveGuestJoinTarget(ben, anna)).toMatchObject({
      ok: false,
      statusCode: 409,
    });
    // New email attempting to use a phone already registered to another guest returns 409 conflict
    expect(resolveGuestJoinTarget(undefined, anna)).toMatchObject({
      ok: false,
      statusCode: 409,
    });
  });
});

describe("combined end-of-event invoice total (lots + Gewerke + Need pledges)", () => {
  it("combines won auction lots, school building Gewerke pledges, and Fund-a-Need pledges into one PromptPay total", () => {
    const totals = computeCombinedInvoiceTotals({
      lots: [{ amount: 3500 }, { amount: 1500 }],
      gewerke: [{ amount: 10000 }],
      donations: [{ amount: 2500 }],
    });
    expect(totals).toEqual({
      lotsTotal: 5000,
      gewerkeTotal: 10000,
      donationsTotal: 2500,
      total: 17500,
    });

    const qr = promptPayPayload("0812345678", totals.total);
    expect(qr).toContain("17500.00");
  });

  it("exports email-only guests (no phone) and Gewerke pledges cleanly to CSV and Excel", async () => {
    const sample: EventResults = {
      closed: true,
      timezone: "Asia/Bangkok",
      zoneLabel: "Asia/Bangkok, UTC+7",
      rows: [
        {
          lot: 1,
          item: "Boutique Hotel Weekend",
          type: "voucher",
          sponsor: "Bangkok Riverside Hotel",
          retailValue: 12000,
          winner: "Anna Müller",
          phone: "",
          email: "anna@example.org",
          amount: 5500,
          currency: "THB",
          paid: "yes",
          method: "PromptPay",
          paidAt: new Date("2026-10-24T14:30:00Z"),
          handedOver: "no",
          handedOverAt: null,
          notes: "",
        },
      ],
      pledges: [],
      gewerke: [
        {
          project: "Schulgebäude",
          gewerk: "Dach",
          donor: "Anna Müller",
          firstName: "Anna",
          surname: "Müller",
          phone: "",
          email: "anna@example.org",
          amount: 10000,
          kind: "partial",
          paid: "yes",
          currency: "THB",
        },
      ],
    };

    const csv = resultsCsv(sample);
    expect(csv).toContain("anna@example.org");
    expect(csv).toContain("School Building Gewerke");
    expect(csv).toContain("Dach");

    const xlsxBuf = await resultsXlsx(sample, "Thai.GER Charity Gala");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as unknown as ArrayBuffer);
    expect(wb.getWorksheet("Results")?.getRow(2).getCell(8).value).toBe("anna@example.org");
    expect(wb.getWorksheet("Gewerke")?.getRow(2).getCell(2).value).toBe("Dach");
    expect(wb.getWorksheet("Gewerke")?.getRow(2).getCell(8).value).toBe(10000);
  });
});

describe("A4 table PDF generation with QR codes", () => {
  it("builds exact deep-link URLs and finds the Thai.GER logo on disk", () => {
    expect(itemTableUrl("https://auction.thaigersupporters.info/", "gala26", "lot-123")).toBe(
      "https://auction.thaigersupporters.info/e/gala26?item=lot-123",
    );
    expect(gewerkTableUrl("https://auction.thaigersupporters.info", "gala26", "gw-456")).toBe(
      "https://auction.thaigersupporters.info/e/gala26/projects?gewerk=gw-456",
    );
    expect(pdfMoney(12500, "THB")).toBe("THB 12,500");
    expect(resolveBrandLogoPath()).toMatch(/logo-320\.png$/);
  });

  it("generates a valid single-lot A4 PDF (%PDF-) with Thai.GER styling and QR code", async () => {
    const buf = await renderTableCardsPdf([
      {
        kind: "item",
        lotNumber: 1,
        id: "11111111-1111-4111-8111-111111111111",
        title: "2 Nights Deluxe Suite at Bangkok Riverside Hotel",
        description: "Includes daily breakfast for two and sunset river cruise.",
        sponsorName: "Riverside Hospitality Group",
        startingBid: 4500,
        buyNow: 12000,
        retailValue: 15000,
        itemKind: "voucher",
        currency: "THB",
        eventTitle: "Thai.GER Charity Gala 2026",
        eventCode: "gala26",
        url: itemTableUrl("https://auction.thaigersupporters.info", "gala26", "11111111-1111-4111-8111-111111111111"),
      },
    ]);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(buf.subarray(buf.length - 32).toString("ascii")).toContain("%%EOF");
    expect(buf.length).toBeGreaterThan(5000);
  });

  it("generates a multi-page A4 PDF pack combining auction lots and school building Gewerke", async () => {
    const cards: TablePdfCard[] = [
      {
        kind: "item",
        lotNumber: 1,
        id: "11111111-1111-4111-8111-111111111111",
        title: "Signed Match Jersey",
        description: "Official match-worn Thai.GER Supporters jersey.",
        sponsorName: "Thai.GER Supporters",
        startingBid: 2000,
        itemKind: "physical",
        currency: "THB",
        eventTitle: "Thai.GER Charity Gala 2026",
        eventCode: "gala26",
        url: itemTableUrl("https://auction.thaigersupporters.info", "gala26", "11111111-1111-4111-8111-111111111111"),
      },
      {
        kind: "gewerk",
        gewerkNumber: 1,
        id: "22222222-2222-4222-8222-222222222222",
        projectTitle: "Schulgebäude",
        title: "Dach / Roof",
        description: "Roof structure and weatherproof covering for the Romklao preschool building.",
        targetAmount: 450000,
        currency: "THB",
        eventTitle: "Thai.GER Charity Gala 2026",
        eventCode: "gala26",
        url: gewerkTableUrl("https://auction.thaigersupporters.info", "gala26", "22222222-2222-4222-8222-222222222222"),
      },
    ];
    const buf = await renderTableCardsPdf(cards, { title: "All Table Cards" });
    const text = buf.toString("latin1");
    expect(buf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    // Two A4 pages generated:
    const pageMatches = text.match(/\/Type \/Page\b/g) ?? [];
    expect(pageMatches.length).toBe(2);
  });

  it("generates a valid single-page A4 School Building Poster PDF (%PDF-) pointing to /e/<code>/projects", async () => {
    const url = schoolPosterUrl("https://auction.thaigersupporters.info/", "gala26");
    expect(url).toBe("https://auction.thaigersupporters.info/e/gala26/projects");

    const buf = await renderSchoolPosterPdf({
      eventTitle: "Thai.GER Charity Gala 2026",
      eventCode: "gala26",
      url,
      projectTitle: "Schulgebäude",
      targetAmount: 1_960_000,
      currency: "THB",
    });
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    expect(buf.subarray(buf.length - 32).toString("ascii")).toContain("%%EOF");
    expect(buf.length).toBeGreaterThan(5000);
    const pageMatches = buf.toString("latin1").match(/\/Type \/Page\b/g) ?? [];
    expect(pageMatches.length).toBe(1);
  });

  it("serves GET /api/host/events/:id/school-poster.pdf with host auth for both event UUID and code", async () => {
    const eventId = "33333333-3333-4333-8333-333333333333";
    const eventRow = {
      id: eventId,
      code: "gala26",
      title: "Thai.GER Charity Gala 2026",
      currency: "THB",
    };
    const app = Fastify({ logger: false });
    let authed = false;
    registerTablePdfRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) => (code === "gala26" ? eventRow : undefined),
      requireHost: async () => {
        if (!authed) throw new Error("Unauthorized");
        return { email: "host@example.org" };
      },
      publicUrl: "https://auction.thaigersupporters.info",
    });
    await app.ready();

    const querySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string) => {
      if (typeof sql === "string" && sql.includes("FROM events WHERE id = $1")) {
        return { rows: [eventRow] };
      }
      return { rows: [{ title: "Schulgebäude", target_total: "1960000" }] };
    }) as unknown as typeof pool.query);

    try {
      const unauth = await app.inject({
        method: "GET",
        url: `/api/host/events/${eventId}/school-poster.pdf`,
      });
      expect(unauth.statusCode).toBe(401);

      authed = true;
      for (const key of [eventId, "gala26"]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/host/events/${key}/school-poster.pdf`,
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toContain("application/pdf");
        expect(res.headers["content-disposition"]).toContain("school-poster-gala26.pdf");
        expect(res.rawPayload.subarray(0, 5).toString("ascii")).toBe("%PDF-");
      }
    } finally {
      querySpy.mockRestore();
      await app.close();
    }
  });
});

describe("Typ A classic auction: anti-sniping, buy-now disabled, bid history & concurrency (unit)", () => {
  it("triggers anti-sniping (+120s) strictly when 0 < endsAt - now <= 120s", () => {
    const now = new Date("2027-01-01T20:00:00.000Z");
    expect(shouldTriggerAntiSniping(new Date("2027-01-01T20:02:00.000Z"), now)).toBe(true);
    expect(shouldTriggerAntiSniping(new Date("2027-01-01T20:00:01.000Z"), now)).toBe(true);
    expect(shouldTriggerAntiSniping(new Date("2027-01-01T20:02:01.000Z"), now)).toBe(false);
    expect(shouldTriggerAntiSniping(new Date("2027-01-01T20:00:00.000Z"), now)).toBe(false);
    expect(shouldTriggerAntiSniping(new Date("2027-01-01T19:59:59.000Z"), now)).toBe(false);

    const extended = computeAntiSnipingEndsAt(new Date("2027-01-01T20:01:00.000Z"), now);
    expect(extended.toISOString()).toBe("2027-01-01T20:03:00.000Z");
  });

  it("publicBidderName returns display name/pseudonym and never leaks email or phone", () => {
    expect(publicBidderName({ name: "TigerFan", displayName: "Anna Müller", guestNo: 7 })).toBe("TigerFan");
    expect(publicBidderName({ name: "anna@example.org", displayName: "Anna Müller", guestNo: 7 })).toBe("Anna Müller");
    expect(publicBidderName({ name: "anna@example.org", displayName: "+66812345678", guestNo: 7 })).toBe("Guest 7");
    expect(publicBidderName({ name: "081 234 5678", displayName: null, guestNo: 12 })).toBe("Guest 12");
    expect(publicBidderName({ name: "", displayName: "", guestNo: null })).toBe("Guest");
  });

  it("rejects POST /buy-now with 410, rejects host buyNow creation, extends +120s in final 120s, and serializes concurrent Promise.all bids", async () => {
    const eventId = "11111111-1111-4111-8111-111111111111";
    const itemId = "22222222-2222-4222-8222-222222222222";
    const startsAt = new Date(Date.now() - 60_000);
    let endsAt = new Date(Date.now() + 60_000); // 60s remaining -> inside anti-sniping window

    const guests = new Map(
      Array.from({ length: 5 }, (_, i) => [
        `tok-${i}`,
        {
          id: `00000000-0000-4000-8000-00000000000${i + 1}`,
          event_id: eventId,
          name: `Pseudonym ${i + 1}`,
          display_name: `Guest ${i + 1}`,
          guest_no: i + 1,
          email: `secret${i + 1}@example.org`,
          phone: `+6681000000${i}`,
          token: `tok-${i}`,
        },
      ]),
    );

    const storedBids: Array<{ id: string; item_id: string; guest_id: string; amount: number; created_at: Date }> = [];
    // Simple mutex to emulate Postgres row-level FOR UPDATE serialization in unit test.
    let lockChain = Promise.resolve();
    const acquireLock = async () => {
      let release!: () => void;
      const next = new Promise<void>((r) => {
        release = r;
      });
      const prev = lockChain;
      lockChain = lockChain.then(() => next);
      await prev;
      return release;
    };

    const app = Fastify({ logger: false });
    const multipartPlugin = (await import("@fastify/multipart")).default;
    await app.register(multipartPlugin);

    registerRestRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) =>
        code === "gala26"
          ? { id: eventId, code: "gala26", title: "Gala", starts_at: startsAt, ends_at: endsAt, currency: "THB" }
          : undefined,
      buildLivePayload: async () => ({
        event: { id: eventId, code: "gala26", endsAt: endsAt.toISOString() },
        items: [
          {
            id: itemId,
            buyNow: null,
            soldViaBuyNow: false,
            highBid: storedBids.length ? Math.max(...storedBids.map((b) => b.amount)) : 1000,
            bidCount: storedBids.length,
            bidHistory: [...storedBids]
              .sort((a, b) => b.amount - a.amount)
              .map((b) => ({
                id: b.id,
                amount: b.amount,
                bidderName: [...guests.values()].find((g) => g.id === b.guest_id)?.name ?? "Guest",
                createdAt: b.created_at.toISOString(),
              })),
          },
        ],
      }),
      requireHost: async () => ({ id: "host-1", email: "host@example.org", role: "owner" as const }),
    });
    await app.ready();

    const poolQuerySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (typeof sql === "string" && sql.includes("FROM guests WHERE token = $1")) {
        const g = guests.get(String(params?.[0] ?? ""));
        return { rows: g ? [g] : [] };
      }
      return { rows: [] };
    }) as unknown as typeof pool.query);

    let extUpdates = 0;
    const poolConnectSpy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      let release: (() => void) | null = null;
      let stagedBid: (typeof storedBids)[number] | null = null;
      let stagedEndsAt: Date | null = null;
      return {
        query: async (sql: string, params?: unknown[]) => {
          const s = sql.trim();
          if (s === "BEGIN") {
            release = await acquireLock();
            return { rows: [] };
          }
          if (s === "COMMIT") {
            if (stagedBid) storedBids.push(stagedBid);
            if (stagedEndsAt) endsAt = stagedEndsAt;
            stagedBid = null;
            stagedEndsAt = null;
            release?.();
            release = null;
            return { rows: [] };
          }
          if (s === "ROLLBACK") {
            stagedBid = null;
            stagedEndsAt = null;
            release?.();
            release = null;
            return { rows: [] };
          }
          if (s.includes("FROM events WHERE id = $1 FOR UPDATE")) {
            return { rows: [{ starts_at: startsAt, ends_at: endsAt, db_now: new Date() }] };
          }
          if (s.includes("FROM items WHERE id = $1 AND event_id = $2 FOR UPDATE")) {
            return {
              rows: [
                {
                  id: itemId,
                  event_id: eventId,
                  title: "Classic Lot",
                  starting_bid: "1000",
                  min_increment: "100",
                  buy_now: null,
                  closed_at: null,
                },
              ],
            };
          }
          if (s.includes("COALESCE(MAX(amount), $1) AS high FROM bids")) {
            const max = storedBids.length ? Math.max(...storedBids.map((b) => b.amount)) : Number(params?.[0] ?? 1000);
            return { rows: [{ high: String(max) }] };
          }
          if (s.includes("SELECT COUNT(*)::int AS c FROM bids")) {
            return { rows: [{ c: storedBids.length }] };
          }
          if (s.startsWith("INSERT INTO bids")) {
            const amount = Number(params?.[2]);
            stagedBid = {
              id: `bid-${storedBids.length + 1}-${amount}`,
              item_id: itemId,
              guest_id: String(params?.[1]),
              amount,
              created_at: new Date(),
            };
            return { rows: [stagedBid] };
          }
          if (s.includes("SELECT guest_id, amount, created_at FROM bids")) {
            const all = stagedBid ? [...storedBids, stagedBid] : storedBids;
            return { rows: all };
          }
          if (s.includes("FROM max_bids")) {
            return { rows: [] };
          }
          if (s.includes("SELECT guest_id FROM bids WHERE item_id = $1 ORDER BY amount DESC")) {
            const all = stagedBid ? [...storedBids, stagedBid] : storedBids;
            const top = [...all].sort((a, b) => b.amount - a.amount)[0];
            return { rows: top ? [{ guest_id: top.guest_id }] : [] };
          }
          if (s.includes("COALESCE(MAX(amount), 0) AS high FROM bids")) {
            const all = stagedBid ? [...storedBids, stagedBid] : storedBids;
            const max = all.length ? Math.max(...all.map((b) => b.amount)) : 0;
            return { rows: [{ high: String(max) }] };
          }
          if (s.includes("UPDATE events SET ends_at = GREATEST(ends_at, now()) + make_interval")) {
            extUpdates += 1;
            const secs = Number(params?.[1] ?? ANTI_SNIPING_EXTENSION_SECONDS);
            stagedEndsAt = new Date(Math.max(endsAt.getTime(), Date.now()) + secs * 1000);
            return { rows: [{ ends_at: stagedEndsAt }] };
          }
          return { rows: [] };
        },
        release: () => {
          release?.();
          release = null;
        },
      };
    }) as unknown as typeof pool.connect);

    try {
      // 1) Buy-now endpoint returns 410 Gone
      const bn = await app.inject({
        method: "POST",
        url: `/api/events/gala26/items/${itemId}/buy-now`,
        payload: {},
      });
      expect(bn.statusCode).toBe(410);
      expect(bn.json().error).toBe(BUY_NOW_DISABLED_ERROR);

      // 2) Host item creation with buyNow returns 400
      const boundary = "----unitbuynow";
      const formBody = [
        `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nLot\r\n`,
        `--${boundary}\r\nContent-Disposition: form-data; name="startingBid"\r\n\r\n1000\r\n`,
        `--${boundary}\r\nContent-Disposition: form-data; name="minIncrement"\r\n\r\n100\r\n`,
        `--${boundary}\r\nContent-Disposition: form-data; name="buyNow"\r\n\r\n3000\r\n`,
        `--${boundary}--\r\n`,
      ].join("");
      const badCreate = await app.inject({
        method: "POST",
        url: "/api/host/events/gala26/items",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        payload: formBody,
      });
      expect(badCreate.statusCode).toBe(400);
      expect(badCreate.json().error).toBe(BUY_NOW_DISABLED_ERROR);

      // 3) Concurrent Promise.all bids inside final 60s:
      //    All 5 race at 1000 -> exactly 1 wins AND triggers atomic +120s anti-sniping extension!
      const beforeEnd = endsAt.getTime();
      const raceSame = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          app.inject({
            method: "POST",
            url: "/api/events/gala26/bids",
            headers: { "x-guest-token": `tok-${i}` },
            payload: { itemId, amount: 1000 },
          }),
        ),
      );
      const winners = raceSame.filter((r) => r.statusCode === 200);
      const losers = raceSame.filter((r) => r.statusCode === 400);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(4);
      expect(winners[0].json()).toMatchObject({ ok: true, amount: 1000, buyNow: false, extended: true });
      expect(extUpdates).toBe(1);
      expect(endsAt.getTime() - beforeEnd).toBeGreaterThanOrEqual(119_000);

      // 4) Concurrent Promise.all strictly-increasing bids now outside 120s (~180s left):
      //    No lost updates, final highBid = 1500, and no further anti-sniping extension.
      const ladder = await Promise.all(
        [1100, 1200, 1300, 1400, 1500].map((amt, i) =>
          app.inject({
            method: "POST",
            url: "/api/events/gala26/bids",
            headers: { "x-guest-token": `tok-${i}` },
            payload: { itemId, amount: amt },
          }),
        ),
      );
      const acceptedLadder = ladder.filter((r) => r.statusCode === 200);
      expect(acceptedLadder.length).toBeGreaterThanOrEqual(1);
      for (const r of acceptedLadder) {
        expect(r.json().extended).toBe(false);
      }
      expect(Math.max(...storedBids.map((b) => b.amount))).toBe(1500);
      expect(extUpdates).toBe(1);
    } finally {
      poolQuerySpy.mockRestore();
      poolConnectSpy.mockRestore();
      await app.close();
    }
  });
});

describe("Typ B trade funding: supporters list formatting & hard cap concurrency (unit)", () => {
  it("formats per-Gewerk supporters newest-first, hides amounts when show_amount is false, and never leaks anonymous PII/email/phone", () => {
    const rows: GiftRow[] = [
      {
        id: "p-oldest",
        gewerk_id: "g-1",
        guest_id: "u-1",
        amount: "2000.00",
        guest_name: "Anna Secret",
        anonymous: true,
        public_name: "Anna Secret",
        show_amount: false,
        recognition_hidden: false,
        created_at: "2027-01-01T18:00:00.000Z",
      },
      {
        id: "p-middle",
        gewerk_id: "g-1",
        guest_id: "u-2",
        amount: "3500.00",
        guest_name: "Ben Weber",
        anonymous: false,
        public_name: "Familie Weber",
        show_amount: false,
        recognition_hidden: false,
        created_at: "2027-01-01T18:05:00.000Z",
      },
      {
        id: "p-email-leak",
        gewerk_id: "g-1",
        guest_id: "u-3",
        amount: "1500.00",
        guest_name: "leak@example.org",
        anonymous: false,
        public_name: "leak@example.org",
        show_amount: true,
        recognition_hidden: false,
        created_at: "2027-01-01T18:07:00.000Z",
      },
      {
        id: "p-phone-leak",
        gewerk_id: "g-1",
        guest_id: "u-4",
        amount: "1000.00",
        guest_name: "+66812345678",
        anonymous: false,
        public_name: "+66812345678",
        show_amount: true,
        recognition_hidden: false,
        created_at: "2027-01-01T18:08:00.000Z",
      },
      {
        id: "p-newest",
        gewerk_id: "g-1",
        guest_id: "u-5",
        amount: "5000.00",
        guest_name: "Clara Berger",
        anonymous: false,
        public_name: "Clara Berger",
        show_amount: true,
        recognition_hidden: false,
        created_at: "2027-01-01T18:10:00.000Z",
      },
    ];

    const supporters = presentSupporters(rows, true);
    expect(supporters).toEqual([
      {
        id: "p-newest",
        name: "Clara Berger",
        amount: 5000,
        anonymous: false,
        createdAt: "2027-01-01T18:10:00.000Z",
      },
      {
        id: "p-phone-leak",
        name: "A guest",
        amount: null,
        anonymous: true,
        createdAt: "2027-01-01T18:08:00.000Z",
      },
      {
        id: "p-email-leak",
        name: "A guest",
        amount: null,
        anonymous: true,
        createdAt: "2027-01-01T18:07:00.000Z",
      },
      {
        id: "p-middle",
        name: "Familie Weber",
        amount: null,
        anonymous: false,
        createdAt: "2027-01-01T18:05:00.000Z",
      },
      {
        id: "p-oldest",
        name: "A guest",
        amount: null,
        anonymous: true,
        createdAt: "2027-01-01T18:00:00.000Z",
      },
    ]);
    const serialized = JSON.stringify(supporters);
    expect(serialized).not.toContain("Anna Secret");
    expect(serialized).not.toContain("leak@example.org");
    expect(serialized).not.toContain("+66812345678");

    // When donor_recognition is disabled on the event, every supporter becomes anonymous.
    const allHidden = presentSupporters(rows, false);
    expect(allHidden.every((s) => s.anonymous && s.name === "A guest" && s.amount === null)).toBe(true);
  });

  it("enforces hard cap atomically under concurrent Promise.all pledges (FOR UPDATE), locks at 100%, and rejects subsequent pledges with 409", async () => {
    const eventId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const gewerkId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const targetAmount = 10_000;

    const guests = new Map(
      Array.from({ length: 6 }, (_, i) => [
        `ptok-${i}`,
        {
          id: `10000000-0000-4000-8000-00000000000${i + 1}`,
          event_id: eventId,
          name: `Guest ${i + 1}`,
          token: `ptok-${i}`,
        },
      ]),
    );

    const storedPledges: Array<{
      id: string;
      gewerk_id: string;
      guest_id: string;
      amount: number;
      kind: "partial" | "full";
      payment_status: string;
      anonymous: boolean;
      public_name: string;
      show_amount: boolean;
      created_at: Date;
    }> = [];

    let lockChain = Promise.resolve();
    const acquireLock = async () => {
      let release!: () => void;
      const next = new Promise<void>((r) => {
        release = r;
      });
      const prev = lockChain;
      lockChain = lockChain.then(() => next);
      await prev;
      return release;
    };

    const app = Fastify({ logger: false });
    registerProjectRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) => (code === "gala26" ? { id: eventId, code: "gala26" } : undefined),
      buildLivePayload: async () => {
        const raised = storedPledges.reduce((sum, p) => sum + p.amount, 0);
        const remaining = Math.max(0, targetAmount - raised);
        return {
          projects: [
            {
              id: "proj-1",
              title: "Schulgebäude",
              copyKey: "school",
              target: targetAmount,
              raised,
              remaining,
              percent: Math.min(100, Math.round((raised / targetAmount) * 1000) / 10),
              funded: remaining <= 0,
              gewerke: [
                {
                  id: gewerkId,
                  title: "Dach",
                  copyKey: "roof",
                  target: targetAmount,
                  raised,
                  remaining,
                  percent: Math.min(100, Math.round((raised / targetAmount) * 1000) / 10),
                  funded: remaining <= 0,
                  supporters: presentSupporters(
                    storedPledges.map((p) => ({
                      id: p.id,
                      gewerk_id: p.gewerk_id,
                      guest_id: p.guest_id,
                      amount: String(p.amount),
                      guest_name: [...guests.values()].find((g) => g.id === p.guest_id)?.name ?? "Guest",
                      anonymous: p.anonymous,
                      public_name: p.public_name,
                      show_amount: p.show_amount,
                      recognition_hidden: false,
                      created_at: p.created_at,
                    })),
                    true,
                  ),
                },
              ],
            },
          ],
        };
      },
      requireHost: async () => ({ id: "host-1", email: "host@example.org", role: "owner" as const }),
    });
    await app.ready();

    const poolQuerySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (typeof sql === "string" && sql.includes("FROM guests WHERE token = $1")) {
        const g = guests.get(String(params?.[0] ?? ""));
        return { rows: g ? [g] : [] };
      }
      return { rows: [] };
    }) as unknown as typeof pool.query);

    let forUpdateCalls = 0;
    const poolConnectSpy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      let release: (() => void) | null = null;
      let staged: (typeof storedPledges)[number] | null = null;
      return {
        query: async (sql: string, params?: unknown[]) => {
          const s = sql.trim();
          if (s === "BEGIN") {
            release = await acquireLock();
            return { rows: [] };
          }
          if (s === "COMMIT") {
            if (staged) storedPledges.push(staged);
            staged = null;
            release?.();
            release = null;
            return { rows: [] };
          }
          if (s === "ROLLBACK") {
            staged = null;
            release?.();
            release = null;
            return { rows: [] };
          }
          if (s.includes("FROM gewerke g") && s.includes("FOR UPDATE")) {
            forUpdateCalls += 1;
            return { rows: [{ id: gewerkId, target_amount: String(targetAmount) }] };
          }
          if (s.includes("COALESCE(SUM(amount), 0) AS raised FROM project_pledges")) {
            const sum = storedPledges.reduce((acc, p) => acc + p.amount, 0);
            return { rows: [{ raised: String(sum) }] };
          }
          if (s.startsWith("INSERT INTO project_pledges")) {
            staged = {
              id: `pl-${storedPledges.length + 1}`,
              gewerk_id: String(params?.[0]),
              guest_id: String(params?.[1]),
              amount: Number(params?.[2]),
              kind: params?.[3] as "partial" | "full",
              payment_status: "recorded",
              anonymous: Boolean(params?.[4]),
              public_name: String(params?.[5] ?? ""),
              show_amount: Boolean(params?.[6]),
              created_at: new Date(Date.now() + storedPledges.length * 1000),
            };
            return {
              rows: [
                {
                  ...staged,
                  amount: String(staged.amount),
                  payment_provider: null,
                  payment_ref: null,
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => {
          release?.();
          release = null;
        },
      };
    }) as unknown as typeof pool.connect);

    try {
      // Seed 7,000 -> 3,000 remaining
      const first = await app.inject({
        method: "POST",
        url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
        headers: { "x-guest-token": "ptok-0" },
        payload: { mode: "partial", amount: 7_000, namedPublicly: true, publicName: "First Donor", showAmount: true },
      });
      expect(first.statusCode).toBe(200);

      // Concurrent Promise.all near 100%: five guests try 2,000 each against 3,000 remaining.
      // Only 1 succeeds (9,000 raised, 1,000 remaining); the other 4 fail with 400 (> remaining).
      const racePartial = await Promise.all(
        [1, 2, 3, 4, 5].map((i) =>
          app.inject({
            method: "POST",
            url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
            headers: { "x-guest-token": `ptok-${i}` },
            payload: { mode: "partial", amount: 2_000, namedPublicly: false },
          }),
        ),
      );
      expect(racePartial.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(racePartial.filter((r) => r.statusCode === 400)).toHaveLength(4);
      expect(storedPledges.reduce((s, p) => s + p.amount, 0)).toBe(9_000);

      // Concurrent Promise.all exact completion: four guests race to fund the last 1,000.
      // Exactly 1 wins and locks funded: true; the other 3 fail with 409.
      const raceCap = await Promise.all(
        [1, 2, 3, 4].map((i) =>
          app.inject({
            method: "POST",
            url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
            headers: { "x-guest-token": `ptok-${i}` },
            payload: { mode: "partial", amount: 1_000, namedPublicly: true, publicName: `Finisher ${i}`, showAmount: true },
          }),
        ),
      );
      const capWinners = raceCap.filter((r) => r.statusCode === 200);
      const capRejected = raceCap.filter((r) => r.statusCode === 409);
      expect(capWinners).toHaveLength(1);
      expect(capRejected).toHaveLength(3);
      expect(storedPledges.reduce((s, p) => s + p.amount, 0)).toBe(10_000);
      expect(capWinners[0].json().live.projects[0].gewerke[0]).toMatchObject({
        raised: 10_000,
        remaining: 0,
        percent: 100,
        funded: true,
      });

      // Subsequent pledge after 100% funded is rejected with 409.
      const afterCap = await app.inject({
        method: "POST",
        url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
        headers: { "x-guest-token": "ptok-0" },
        payload: { mode: "full" },
      });
      expect(afterCap.statusCode).toBe(409);
      expect(forUpdateCalls).toBeGreaterThanOrEqual(11);
    } finally {
      poolQuerySpy.mockRestore();
      poolConnectSpy.mockRestore();
      await app.close();
    }
  });
});

describe("Feature Cycle 3: Static QR consolidated checkout & fast admin payment statuses (unit)", () => {
  it("formats participant reference IDs as FL-XXX from guestNo with clean invoice-id fallback", () => {
    expect(formatParticipantRef(1)).toBe("FL-001");
    expect(formatParticipantRef(42)).toBe("FL-042");
    expect(formatParticipantRef(105)).toBe("FL-105");
    expect(formatParticipantRef(null, "9f8e7d6c-1111-4111-8111-111111111111")).toBe("FL-9F8E7D");
  });

  it("serves static QR checkout with participantRef FL-042 and no dynamic QR payload required", async () => {
    const eventId = "44444444-4444-4444-8444-444444444444";
    const guestId = "55555555-5555-4555-8555-555555555555";
    const invoiceId = "66666666-6666-4666-8666-666666666666";
    const startsAt = new Date(Date.now() - 7_200_000);
    const endsAt = new Date(Date.now() - 60_000); // closed

    const app = Fastify({ logger: false });
    registerInvoiceGuestRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) =>
        code === "gala26"
          ? { id: eventId, code: "gala26", title: "Gala 2026", starts_at: startsAt, ends_at: endsAt, currency: "THB" }
          : undefined,
    });
    await app.ready();

    const poolQuerySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string) => {
      const s = sql.trim();
      if (s.includes("FROM guests WHERE token = $1")) {
        return {
          rows: [
            {
              id: guestId,
              event_id: eventId,
              name: "Anna Müller",
              email: "anna@example.org",
              phone: null,
              guest_no: 42,
              receipt_name: null,
            },
          ],
        };
      }
      if (s.includes("SELECT starts_at, ends_at FROM events WHERE id = $1")) {
        return { rows: [{ starts_at: startsAt, ends_at: endsAt }] };
      }
      if (s.includes("FROM invoices inv") && s.includes("WHERE inv.event_id = $1 AND inv.guest_id = $2")) {
        return {
          rows: [
            {
              id: invoiceId,
              event_id: eventId,
              guest_id: guestId,
              total: "12500.00",
              lots_total: "7500.00",
              gewerke_total: "5000.00",
              donations_total: "0.00",
              status: "unpaid",
              payslip_path: null,
              paid_at: null,
              paid_amount: null,
              payment_note: "",
              payment_method: null,
              vouchers_emailed_at: null,
              receipt_name: null,
              donation_channel: null,
              donation_channel_source: null,
              guest_name: "Anna Müller",
              guest_email: "anna@example.org",
              guest_phone: null,
              guest_no: 42,
            },
          ],
        };
      }
      if (s.includes("FROM invoice_lines il")) {
        return {
          rows: [
            {
              item_id: "77777777-7777-4777-8777-777777777777",
              amount: "7500.00",
              handed_over_at: null,
              handed_over_by: null,
              title: "Hotel Stay",
              description: "",
              kind: "voucher",
              voucher_pdf_path: null,
              sort_order: 0,
              sponsor_id: null,
              sponsor_name: null,
              sponsor_logo_path: null,
            },
          ],
        };
      }
      if (s.includes("FROM invoice_gewerke")) {
        return {
          rows: [
            {
              gewerk_id: "88888888-8888-4888-8888-888888888888",
              project_title: "Schulgebäude",
              title: "Dach",
              amount: "5000.00",
            },
          ],
        };
      }
      if (s.includes("FROM invoice_donations")) {
        return { rows: [] };
      }
      if (s.includes("SELECT promptpay_id, payee_name, qr_image_path FROM host_settings")) {
        // Static QR image uploaded, NO promptpay_id -> promptpayPayload stays null!
        return {
          rows: [{ promptpay_id: null, payee_name: "Thai.GER Supporters", qr_image_path: "qr/host-qr.png" }],
        };
      }
      if (s.includes("FROM host_settings WHERE id = 1")) {
        return {
          rows: [
            {
              donation_threshold: "10000",
              mercy_display_name: "",
              mercy_instructions: "",
              mercy_bank_details: "",
              mercy_payment_link: "",
              mercy_qr_path: null,
              mercy_receipt_note: "",
              wolfgang_display_name: "",
              wolfgang_qr_path: null,
              wolfgang_promptpay_id: null,
            },
          ],
        };
      }
      return { rows: [] };
    }) as unknown as typeof pool.query);

    const poolConnectSpy = vi.spyOn(pool, "connect").mockImplementation((async () => ({
      query: async (sql: string) => {
        if (sql.includes("SELECT id, status FROM invoices")) {
          return { rows: [{ id: invoiceId, status: "unpaid" }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    })) as unknown as typeof pool.connect);

    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/events/gala26/invoice",
        headers: { "x-guest-token": "guest-tok-42" },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.invoice).toMatchObject({
        id: invoiceId,
        participantRef: "FL-042",
        total: 12500,
        lotsTotal: 7500,
        gewerkeTotal: 5000,
      });
      expect(body.payment).toMatchObject({
        staticQrOnly: true,
        participantRef: "FL-042",
        promptpayPayload: null,
        hasHostQrImage: true,
        hostQrImageUrl: "/api/events/gala26/payment-qr-image",
      });
    } finally {
      poolQuerySpy.mockRestore();
      poolConnectSpy.mockRestore();
      await app.close();
    }
  });

  it("persists admin partial payment (paidAmount + payment_note), note updates, and final QR / cash-manual confirmation", async () => {
    const eventId = "44444444-4444-4444-8444-444444444444";
    const guestId = "55555555-5555-4555-8555-555555555555";
    const invoiceId = "66666666-6666-4666-8666-666666666666";
    const startsAt = new Date(Date.now() - 7_200_000);
    const endsAt = new Date(Date.now() - 60_000);

    const state = {
      id: invoiceId,
      event_id: eventId,
      guest_id: guestId,
      total: "10000.00",
      donations_total: "0.00",
      status: "unpaid" as "unpaid" | "payslip_uploaded" | "partial" | "paid",
      payment_method: null as string | null,
      paid_by: null as string | null,
      paid_amount: null as number | null,
      payment_note: "",
      payslip_path: null as string | null,
      paid_at: null as Date | null,
      vouchers_emailed_at: null as Date | null,
      guest_name: "Anna Müller",
      guest_email: null as string | null,
      guest_phone: null as string | null,
      guest_no: 42,
      event_title: "Gala 2026",
      currency: "THB",
    };

    const app = Fastify({ logger: false });
    registerInvoiceHostRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) =>
        code === "gala26"
          ? { id: eventId, code: "gala26", title: "Gala 2026", starts_at: startsAt, ends_at: endsAt, currency: "THB" }
          : undefined,
      requireHost: async () => ({ id: "h-1", email: "admin@example.org", role: "owner" as const }),
    });
    await app.ready();

    const poolQuerySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      const s = sql.trim();
      if (s.includes("FROM invoices inv") && s.includes("WHERE inv.id = $1")) {
        return { rows: [{ ...state }] };
      }
      if (s.includes("SELECT starts_at, ends_at FROM events WHERE id = $1")) {
        return { rows: [{ starts_at: startsAt, ends_at: endsAt }] };
      }
      if (s.startsWith("UPDATE invoices SET payment_note = $2 WHERE id = $1")) {
        state.payment_note = String(params?.[1] ?? "");
        return { rows: [] };
      }
      if (s.includes("FROM invoice_lines il")) {
        return { rows: [] };
      }
      return { rows: [] };
    }) as unknown as typeof pool.query);

    const poolConnectSpy = vi.spyOn(pool, "connect").mockImplementation((async () => ({
      query: async (sql: string, params?: unknown[]) => {
        const s = sql.trim();
        if (s.includes("SELECT * FROM invoices WHERE id = $1 FOR UPDATE")) {
          return { rows: [{ ...state }] };
        }
        if (s.startsWith("UPDATE invoices SET status = 'partial'")) {
          state.status = "partial";
          state.payment_method = String(params?.[1] ?? "manual");
          state.paid_by = (params?.[2] as string | null) ?? null;
          state.paid_amount = (params?.[3] as number | null) ?? null;
          state.payment_note = String(params?.[4] ?? "");
          return { rows: [] };
        }
        if (s.startsWith("UPDATE invoices SET status = 'paid'")) {
          state.status = "paid";
          state.paid_at = new Date();
          state.payment_method = String(params?.[1] ?? "qr");
          state.paid_by = (params?.[2] as string | null) ?? null;
          state.paid_amount = (params?.[3] as number | null) ?? null;
          state.payment_note = String(params?.[4] ?? "");
          return { rows: [] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    })) as unknown as typeof pool.connect);

    try {
      // 1) Partial payment with paidAmount > total is rejected with 400
      const tooHigh = await app.inject({
        method: "POST",
        url: `/api/host/invoices/${invoiceId}/confirm-payment`,
        payload: { status: "partial", method: "manual", paidAmount: 15000, note: "Too much" },
      });
      expect(tooHigh.statusCode).toBe(400);

      // 2) Record Partial Payment (Teilzahlung) with paidAmount & payment_note
      const partial = await app.inject({
        method: "POST",
        url: `/api/host/invoices/${invoiceId}/confirm-payment`,
        payload: {
          status: "partial",
          method: "manual",
          paidAmount: 4000,
          note: "4,000 THB cash at desk, rest by QR tomorrow",
        },
      });
      expect(partial.statusCode).toBe(200);
      expect(partial.json()).toMatchObject({
        ok: true,
        status: "partial",
        paidAmount: 4000,
        paymentNote: "4,000 THB cash at desk, rest by QR tomorrow",
      });
      expect(state.status).toBe("partial");
      expect(state.paid_amount).toBe(4000);
      expect(state.payment_note).toBe("4,000 THB cash at desk, rest by QR tomorrow");

      // 3) Edit note cleanly via PATCH /note without altering status
      const editedNote = await app.inject({
        method: "PATCH",
        url: `/api/host/invoices/${invoiceId}/note`,
        payload: { note: "Remaining 6,000 THB arriving via QR ref FL-042" },
      });
      expect(editedNote.statusCode).toBe(200);
      expect(editedNote.json()).toEqual({
        ok: true,
        paymentNote: "Remaining 6,000 THB arriving via QR ref FL-042",
      });
      expect(state.status).toBe("partial");
      expect(state.payment_note).toBe("Remaining 6,000 THB arriving via QR ref FL-042");

      // 4) Finalize as Paid (QR) keeping/updating note
      const paidQr = await app.inject({
        method: "POST",
        url: `/api/host/invoices/${invoiceId}/confirm-payment`,
        payload: {
          status: "paid",
          method: "qr",
          confirmedWithoutSlip: true,
          note: "Settled in full via QR ref FL-042",
        },
      });
      expect(paidQr.statusCode).toBe(200);
      expect(paidQr.json()).toMatchObject({
        ok: true,
        status: "paid",
        alreadyPaid: false,
        paidAmount: 10000,
        paymentNote: "Settled in full via QR ref FL-042",
      });
      expect(state.status).toBe("paid");
      expect(state.payment_method).toBe("qr");
      expect(state.paid_amount).toBe(10000);
      expect(state.payment_note).toBe("Settled in full via QR ref FL-042");
    } finally {
      poolQuerySpy.mockRestore();
      poolConnectSpy.mockRestore();
      await app.close();
    }
  });
});

describe("Feature Cycle 4: Idempotency keys, typo bid cancellation & manual Gewerk lock (unit)", () => {
  it("replays bid with same Idempotency-Key (200 OK, idempotentReplay: true) without double-bidding", async () => {
    const eventId = "11111111-1111-4111-8111-111111111111";
    const itemId = "22222222-2222-4222-8222-222222222222";
    const guestId = "33333333-3333-4333-8333-333333333333";
    const startsAt = new Date(Date.now() - 60_000);
    const endsAt = new Date(Date.now() + 3_600_000);

    const storedBids: Array<{
      id: string;
      event_id: string;
      item_id: string;
      guest_id: string;
      amount: number;
      idempotency_key: string | null;
      created_at: Date;
    }> = [];

    const app = Fastify({ logger: false });
    registerRestRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) =>
        code === "gala26"
          ? { id: eventId, code: "gala26", title: "Gala 2026", starts_at: startsAt, ends_at: endsAt, currency: "THB" }
          : undefined,
      buildLivePayload: async () => ({
        event: { id: eventId, code: "gala26", status: "open", endsAt: endsAt.toISOString() },
        items: [
          {
            id: itemId,
            highBid: storedBids.length ? Math.max(...storedBids.map((b) => b.amount)) : 1000,
            bidCount: storedBids.length,
          },
        ],
      }),
      requireHost: async () => ({ id: "host-1", email: "host@example.org", role: "owner" as const }),
    });
    await app.ready();

    const poolQuerySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM guests WHERE token = $1") && params?.[0] === "tok-anna") {
        return { rows: [{ id: guestId, event_id: eventId, name: "Anna", display_name: "Anna", guest_no: 1, token: "tok-anna" }] };
      }
      return { rows: [] };
    }) as unknown as typeof pool.query);

    const poolConnectSpy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      let staged: (typeof storedBids)[number] | null = null;
      return {
        query: async (sql: string, params?: unknown[]) => {
          const s = sql.trim();
          if (s === "BEGIN") return { rows: [] };
          if (s === "COMMIT") {
            if (staged) storedBids.push(staged);
            staged = null;
            return { rows: [] };
          }
          if (s === "ROLLBACK") {
            staged = null;
            return { rows: [] };
          }
          if (s.includes("FROM events WHERE id = $1 FOR UPDATE")) {
            return { rows: [{ starts_at: startsAt, ends_at: endsAt, db_now: new Date() }] };
          }
          if (s.includes("b.idempotency_key = $3")) {
            const found = storedBids.find(
              (b) => b.event_id === String(params?.[0]) && b.guest_id === String(params?.[1]) && b.idempotency_key === String(params?.[2]),
            );
            return { rows: found ? [{ id: found.id, item_id: found.item_id, amount: String(found.amount), created_at: found.created_at }] : [] };
          }
          if (s.includes("FROM items WHERE id = $1 AND event_id = $2 FOR UPDATE")) {
            return { rows: [{ id: itemId, event_id: eventId, title: "Hotel Stay", starting_bid: "1000", min_increment: "100", buy_now: null, closed_at: null }] };
          }
          if (s.includes("COALESCE(MAX(amount), $1) AS high FROM bids")) {
            const max = storedBids.length ? Math.max(...storedBids.map((b) => b.amount)) : Number(params?.[0] ?? 1000);
            return { rows: [{ high: String(max) }] };
          }
          if (s.includes("SELECT COUNT(*)::int AS c FROM bids")) {
            return { rows: [{ c: storedBids.length }] };
          }
          if (s.startsWith("INSERT INTO bids")) {
            staged = {
              id: `bid-${storedBids.length + 1}`,
              item_id: String(params?.[0]),
              guest_id: String(params?.[1]),
              amount: Number(params?.[2]),
              event_id: String(params?.[3]),
              idempotency_key: (params?.[4] as string | null) ?? null,
              created_at: new Date(),
            };
            return { rows: [staged] };
          }
          if (s.includes("SELECT guest_id, amount, created_at FROM bids")) {
            const all = staged ? [...storedBids, staged] : storedBids;
            return { rows: all };
          }
          if (s.includes("FROM max_bids")) return { rows: [] };
          if (s.includes("SELECT guest_id FROM bids WHERE item_id = $1 ORDER BY amount DESC")) {
            const all = staged ? [...storedBids, staged] : storedBids;
            const top = [...all].sort((a, b) => b.amount - a.amount)[0];
            return { rows: top ? [{ guest_id: top.guest_id }] : [] };
          }
          if (s.includes("COALESCE(MAX(amount), 0) AS high FROM bids")) {
            const all = staged ? [...storedBids, staged] : storedBids;
            const max = all.length ? Math.max(...all.map((b) => b.amount)) : 0;
            return { rows: [{ high: String(max) }] };
          }
          return { rows: [] };
        },
        release: () => undefined,
      };
    }) as unknown as typeof pool.connect);

    try {
      const first = await app.inject({
        method: "POST",
        url: "/api/events/gala26/bids",
        headers: { "x-guest-token": "tok-anna", "idempotency-key": "bid-key-001" },
        payload: { itemId, amount: 1200 },
      });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ ok: true, bidId: "bid-1", amount: 1200 });
      expect(storedBids).toHaveLength(1);

      // Replay with same header key -> 200 OK + idempotentReplay: true, NO second bid created!
      const replayHeader = await app.inject({
        method: "POST",
        url: "/api/events/gala26/bids",
        headers: { "x-guest-token": "tok-anna", "idempotency-key": "bid-key-001" },
        payload: { itemId, amount: 1200 },
      });
      expect(replayHeader.statusCode).toBe(200);
      expect(replayHeader.json()).toMatchObject({
        ok: true,
        idempotentReplay: true,
        bidId: "bid-1",
        amount: 1200,
      });
      expect(storedBids).toHaveLength(1);

      // Replay via JSON body idempotencyKey also works
      const replayBody = await app.inject({
        method: "POST",
        url: "/api/events/gala26/bids",
        headers: { "x-guest-token": "tok-anna" },
        payload: { itemId, amount: 1200, idempotencyKey: "bid-key-001" },
      });
      expect(replayBody.statusCode).toBe(200);
      expect(replayBody.json()).toMatchObject({ ok: true, idempotentReplay: true, bidId: "bid-1" });
      expect(storedBids).toHaveLength(1);

      // Different idempotency key places a fresh higher bid
      const next = await app.inject({
        method: "POST",
        url: "/api/events/gala26/bids",
        headers: { "x-guest-token": "tok-anna", "idempotency-key": "bid-key-002" },
        payload: { itemId, amount: 1500 },
      });
      expect(next.statusCode).toBe(200);
      expect(next.json()).toMatchObject({ ok: true, bidId: "bid-2", amount: 1500 });
      expect(storedBids).toHaveLength(2);
    } finally {
      poolQuerySpy.mockRestore();
      poolConnectSpy.mockRestore();
      await app.close();
    }
  });

  it("replays Gewerk pledge with same Idempotency-Key without double-pledging, and enforces manual host lock/unlock", async () => {
    const eventId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const gewerkId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const guestId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const targetAmount = 10_000;
    let locked = false;

    const storedPledges: Array<{
      id: string;
      gewerk_id: string;
      guest_id: string;
      amount: number;
      kind: "partial" | "full";
      payment_status: string;
      anonymous: boolean;
      public_name: string;
      show_amount: boolean;
      idempotency_key: string | null;
    }> = [];

    const app = Fastify({ logger: false });
    registerProjectRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) => (code === "gala26" ? { id: eventId, code: "gala26" } : undefined),
      buildLivePayload: async () => {
        const raised = storedPledges.reduce((s, p) => s + p.amount, 0);
        return {
          projects: [
            {
              id: "p-1",
              title: "Schulgebäude",
              target: targetAmount,
              raised,
              remaining: Math.max(0, targetAmount - raised),
              percent: Math.min(100, Math.round((raised / targetAmount) * 1000) / 10),
              gewerke: [
                {
                  id: gewerkId,
                  title: "Dach",
                  locked,
                  target: targetAmount,
                  raised,
                  remaining: Math.max(0, targetAmount - raised),
                  percent: Math.min(100, Math.round((raised / targetAmount) * 1000) / 10),
                  funded: raised >= targetAmount,
                },
              ],
            },
          ],
        };
      },
      requireHost: async () => ({ id: "host-1", email: "host@example.org", role: "owner" as const }),
    });
    await app.ready();

    const poolQuerySpy = vi.spyOn(pool, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM guests WHERE token = $1") && params?.[0] === "ptok-1") {
        return { rows: [{ id: guestId, event_id: eventId, name: "Clara", token: "ptok-1" }] };
      }
      if (sql.includes("UPDATE gewerke g SET")) {
        if (typeof params?.[7] === "boolean") locked = params[7];
        return { rowCount: 1, rows: [] };
      }
      return { rows: [] };
    }) as unknown as typeof pool.query);

    const poolConnectSpy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      let staged: (typeof storedPledges)[number] | null = null;
      return {
        query: async (sql: string, params?: unknown[]) => {
          const s = sql.trim();
          if (s === "BEGIN") return { rows: [] };
          if (s === "COMMIT") {
            if (staged) storedPledges.push(staged);
            staged = null;
            return { rows: [] };
          }
          if (s === "ROLLBACK") {
            staged = null;
            return { rows: [] };
          }
          if (s.includes("FROM gewerke g") && s.includes("FOR UPDATE")) {
            return { rows: [{ id: gewerkId, target_amount: String(targetAmount), locked }] };
          }
          if (s.includes("FROM project_pledges") && s.includes("idempotency_key = $3")) {
            const found = storedPledges.find(
              (p) => p.gewerk_id === String(params?.[0]) && p.guest_id === String(params?.[1]) && p.idempotency_key === String(params?.[2]),
            );
            return {
              rows: found
                ? [{ ...found, amount: String(found.amount), payment_provider: null, payment_ref: null }]
                : [],
            };
          }
          if (s.includes("COALESCE(SUM(amount), 0) AS raised FROM project_pledges")) {
            const sum = storedPledges.reduce((acc, p) => acc + p.amount, 0);
            return { rows: [{ raised: String(sum) }] };
          }
          if (s.startsWith("INSERT INTO project_pledges")) {
            staged = {
              id: `pl-${storedPledges.length + 1}`,
              gewerk_id: String(params?.[0]),
              guest_id: String(params?.[1]),
              amount: Number(params?.[2]),
              kind: params?.[3] as "partial" | "full",
              payment_status: "recorded",
              anonymous: Boolean(params?.[4]),
              public_name: String(params?.[5] ?? ""),
              show_amount: Boolean(params?.[6]),
              idempotency_key: (params?.[7] as string | null) ?? null,
            };
            return { rows: [{ ...staged, amount: String(staged.amount), payment_provider: null, payment_ref: null }] };
          }
          return { rows: [] };
        },
        release: () => undefined,
      };
    }) as unknown as typeof pool.connect);

    try {
      // 1) Initial pledge with Idempotency-Key
      const first = await app.inject({
        method: "POST",
        url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
        headers: { "x-guest-token": "ptok-1", "idempotency-key": "pledge-key-01" },
        payload: { mode: "partial", amount: 4_000 },
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().pledge).toMatchObject({ id: "pl-1", amount: 4_000 });
      expect(storedPledges).toHaveLength(1);

      // 2) Replay with same Idempotency-Key -> 200 OK + idempotentReplay: true, NO duplicate pledge
      const replay = await app.inject({
        method: "POST",
        url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
        headers: { "x-guest-token": "ptok-1", "idempotency-key": "pledge-key-01" },
        payload: { mode: "partial", amount: 4_000 },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({
        ok: true,
        idempotentReplay: true,
        pledge: { id: "pl-1", amount: 4_000 },
      });
      expect(storedPledges).toHaveLength(1);

      // 3) Host locks the Gewerk -> new pledges rejected with 409 "This trade is locked by the host"
      const lockRes = await app.inject({
        method: "PATCH",
        url: `/api/host/events/gala26/gewerke/${gewerkId}`,
        payload: { locked: true },
      });
      expect(lockRes.statusCode).toBe(200);
      expect(lockRes.json().live.projects[0].gewerke[0].locked).toBe(true);

      const blocked = await app.inject({
        method: "POST",
        url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
        headers: { "x-guest-token": "ptok-1", "idempotency-key": "pledge-key-02" },
        payload: { mode: "partial", amount: 2_000 },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error).toBe("This trade is locked by the host");
      expect(storedPledges).toHaveLength(1);

      // 4) Host unlocks the Gewerk -> pledges succeed again
      const unlockRes = await app.inject({
        method: "PATCH",
        url: `/api/host/events/gala26/gewerke/${gewerkId}`,
        payload: { locked: false },
      });
      expect(unlockRes.statusCode).toBe(200);
      expect(unlockRes.json().live.projects[0].gewerke[0].locked).toBe(false);

      const afterUnlock = await app.inject({
        method: "POST",
        url: `/api/events/gala26/gewerke/${gewerkId}/pledges`,
        headers: { "x-guest-token": "ptok-1", "idempotency-key": "pledge-key-02" },
        payload: { mode: "partial", amount: 2_000 },
      });
      expect(afterUnlock.statusCode).toBe(200);
      expect(storedPledges).toHaveLength(2);
    } finally {
      poolQuerySpy.mockRestore();
      poolConnectSpy.mockRestore();
      await app.close();
    }
  });

  it("cancels a typo bid inside a transaction (FOR UPDATE on items) and restores the previous highest bid", async () => {
    const eventId = "11111111-1111-4111-8111-111111111111";
    const itemId = "22222222-2222-4222-8222-222222222222";
    const bid1Id = "aaaaaaaa-1111-4111-8111-111111111111";
    const typoBidId = "bbbbbbbb-2222-4222-8222-222222222222";
    const startsAt = new Date(Date.now() - 60_000);
    const endsAt = new Date(Date.now() + 3_600_000);

    let bids = [
      { id: bid1Id, item_id: itemId, guest_id: "g-1", guest_name: "Anna", amount: 2_500, created_at: new Date(Date.now() - 30_000) },
      { id: typoBidId, item_id: itemId, guest_id: "g-2", guest_name: "Ben", amount: 250_000, created_at: new Date(Date.now() - 5_000) },
    ];
    let itemLockedForUpdate = false;
    let authorized = true;

    const app = Fastify({ logger: false });
    registerEventControlRoutes(app, {
      codeOf: (raw) => raw.trim().toLowerCase(),
      getEventByCode: async (code) =>
        code === "gala26" ? { id: eventId, code: "gala26", starts_at: startsAt, ends_at: endsAt } : undefined,
      buildLivePayload: async () => {
        const sorted = [...bids].sort((a, b) => b.amount - a.amount);
        const top = sorted[0];
        return {
          event: { id: eventId, code: "gala26", status: "open" },
          items: [
            {
              id: itemId,
              title: "Hotel Stay",
              startingBid: 1_000,
              highBid: top ? top.amount : 1_000,
              highBidder: top ? top.guest_name : null,
              bidCount: bids.length,
            },
          ],
        };
      },
      requireHost: async () => {
        if (!authorized) throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
        return { id: "host-1", email: "host@example.org", role: "owner" as const };
      },
    });
    await app.ready();

    const poolConnectSpy = vi.spyOn(pool, "connect").mockImplementation((async () => {
      let pendingDeleteId: string | null = null;
      return {
        query: async (sql: string, params?: unknown[]) => {
          const s = sql.trim();
          if (s === "BEGIN") return { rows: [] };
          if (s === "COMMIT") {
            if (pendingDeleteId) bids = bids.filter((b) => b.id !== pendingDeleteId);
            pendingDeleteId = null;
            return { rows: [] };
          }
          if (s === "ROLLBACK") {
            pendingDeleteId = null;
            return { rows: [] };
          }
          if (s.includes("FROM bids b") && s.includes("WHERE b.id = $1")) {
            const found = bids.find((b) => b.id === String(params?.[0]));
            return { rows: found ? [found] : [] };
          }
          if (s.includes("FROM items WHERE id = $1 AND event_id = $2 FOR UPDATE")) {
            itemLockedForUpdate = true;
            return { rows: [{ id: itemId, starting_bid: "1000" }] };
          }
          if (s.startsWith("DELETE FROM bids WHERE id = $1")) {
            pendingDeleteId = String(params?.[0]);
            return { rows: [] };
          }
          if (s.includes("FROM bids WHERE item_id = $1 ORDER BY amount DESC")) {
            const remaining = bids.filter((b) => b.id !== pendingDeleteId).sort((a, b) => b.amount - a.amount);
            return { rows: remaining[0] ? [{ id: remaining[0].id, amount: String(remaining[0].amount), guest_id: remaining[0].guest_id }] : [] };
          }
          return { rows: [] };
        },
        release: () => undefined,
      };
    }) as unknown as typeof pool.connect);

    try {
      // Unauthenticated request -> 401
      authorized = false;
      const unauth = await app.inject({
        method: "DELETE",
        url: `/api/host/events/gala26/bids/${typoBidId}`,
      });
      expect(unauth.statusCode).toBe(401);

      // Authenticated host cancels typo bid (250,000) -> previous bid (2,500 by Anna) restored!
      authorized = true;
      const del = await app.inject({
        method: "DELETE",
        url: `/api/host/events/gala26/bids/${typoBidId}`,
      });
      expect(del.statusCode).toBe(200);
      expect(itemLockedForUpdate).toBe(true);
      expect(del.json()).toMatchObject({
        ok: true,
        cancelledBidId: typoBidId,
        itemId,
        restoredHighBid: 2_500,
      });
      expect(del.json().live.items[0]).toMatchObject({
        highBid: 2_500,
        highBidder: "Anna",
        bidCount: 1,
      });

      // Deleting the same bid again -> 404
      const missing = await app.inject({
        method: "DELETE",
        url: `/api/host/events/gala26/bids/${typoBidId}`,
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      poolConnectSpy.mockRestore();
      await app.close();
    }
  });
});
