import { describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import Fastify from "fastify";
import { pool } from "../src/db.js";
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
