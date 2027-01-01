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
import { resolveGuestJoinTarget, validateGuestJoinInput } from "../src/guestAuth.js";
import { computeCombinedInvoiceTotals } from "../src/invoices.js";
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
      requireHost: async () => ({ email: "host@example.org" }),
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
