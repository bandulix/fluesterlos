import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { validateGuestJoinInput } from "../src/guestAuth.js";
import { computeCombinedInvoiceTotals } from "../src/invoices.js";
import { promptPayPayload } from "../src/promptpay.js";
import { resultsCsv, resultsXlsx, type EventResults } from "../src/results.js";
import {
  gewerkTableUrl,
  itemTableUrl,
  pdfMoney,
  renderTableCardsPdf,
  resolveBrandLogoPath,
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
});
