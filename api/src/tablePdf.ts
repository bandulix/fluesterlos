import { existsSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { pool } from "./db.js";
import { money, parseCurrency, type Currency } from "./auction.js";

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;

// Thai.GER Supporters Bangkok print palette
const COLORS = {
  ink: "#141414",
  muted: "#5A5A5A",
  body: "#2D2D2D",
  red: "#D72228",
  redDark: "#A9161C",
  gold: "#F7A410",
  warmPaper: "#FAF8F5",
  border: "#E2DDD5",
  stripeBlack: "#000000",
  stripeRed: "#DD0000",
  stripeGold: "#FFCE00",
  white: "#FFFFFF",
} as const;

export type TablePdfItemCard = {
  kind: "item";
  lotNumber: number;
  id: string;
  title: string;
  description: string;
  sponsorName?: string | null;
  startingBid: number;
  buyNow?: number | null;
  retailValue?: number | null;
  itemKind?: "voucher" | "physical";
  currency: Currency;
  eventTitle: string;
  eventCode: string;
  url: string;
};

export type TablePdfGewerkCard = {
  kind: "gewerk";
  gewerkNumber: number;
  id: string;
  projectTitle: string;
  title: string;
  description: string;
  targetAmount: number;
  currency: Currency;
  eventTitle: string;
  eventCode: string;
  url: string;
};

export type TablePdfCard = TablePdfItemCard | TablePdfGewerkCard;

export function resolveBrandLogoPath(): string | null {
  const candidates = [
    process.env.BRAND_LOGO_PATH,
    path.resolve(import.meta.dirname, "../../web/public/brand/thaiger/logo-320.png"),
    path.resolve(process.cwd(), "web/public/brand/thaiger/logo-320.png"),
    path.resolve(process.cwd(), "../web/public/brand/thaiger/logo-320.png"),
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function itemTableUrl(publicUrl: string, eventCode: string, itemId: string): string {
  const base = publicUrl.replace(/\/+$/, "");
  return `${base}/e/${encodeURIComponent(eventCode)}?item=${encodeURIComponent(itemId)}`;
}

export function gewerkTableUrl(publicUrl: string, eventCode: string, gewerkId: string): string {
  const base = publicUrl.replace(/\/+$/, "");
  return `${base}/e/${encodeURIComponent(eventCode)}/projects?gewerk=${encodeURIComponent(gewerkId)}`;
}

/** PDF-safe currency formatting (avoids WinAnsi missing-glyph boxes for Thai Baht symbol). */
export function pdfMoney(amount: number, currency: Currency): string {
  const rounded = money(amount);
  const whole = Math.abs(rounded - Math.round(rounded)) < 0.005;
  const formatted = rounded.toLocaleString("en-US", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  });
  return `${currency} ${formatted}`;
}

/** Clean text for standard WinAnsi PDF fonts while preserving German umlauts & European punctuation. */
function pdfText(raw: string): string {
  return String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u0E3F/g, "THB ")
    .trim();
}

function drawTricolourStripe(doc: PDFKit.PDFDocument, y: number, height: number) {
  const third = A4_WIDTH / 3;
  doc.save();
  doc.rect(0, y, third, height).fill(COLORS.stripeBlack);
  doc.rect(third, y, third, height).fill(COLORS.stripeRed);
  doc.rect(third * 2, y, A4_WIDTH - third * 2, height).fill(COLORS.stripeGold);
  doc.restore();
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "card";
}

async function drawTableCardPage(
  doc: PDFKit.PDFDocument,
  card: TablePdfCard,
  logoPath: string | null,
) {
  const marginX = 44;
  const contentWidth = A4_WIDTH - marginX * 2;

  // Crisp white page background + top Thai.GER tricolour stripe
  doc.rect(0, 0, A4_WIDTH, A4_HEIGHT).fill(COLORS.white);
  drawTricolourStripe(doc, 0, 8);

  // Header: Thai.GER Supporters Bangkok logo + brand lockup
  if (logoPath) {
    try {
      doc.image(logoPath, marginX, 24, { fit: [152, 74], valign: "center" });
    } catch {
      // Skip logo if unreadable on disk
    }
  }

  doc
    .font("Helvetica-Bold")
    .fontSize(13)
    .fillColor(COLORS.ink)
    .text("THAI.GER SUPPORTERS BANGKOK", marginX + 165, 30, {
      width: contentWidth - 165,
      align: "right",
    });
  doc
    .font("Helvetica-Bold")
    .fontSize(9.5)
    .fillColor(COLORS.red)
    .text("SCORING FOR CHARITY  ·  SINCE 2010", marginX + 165, 48, {
      width: contentWidth - 165,
      align: "right",
    });
  doc
    .font("Helvetica")
    .fontSize(10.5)
    .fillColor(COLORS.muted)
    .text(pdfText(card.eventTitle), marginX + 165, 66, {
      width: contentWidth - 165,
      align: "right",
      lineBreak: false,
      ellipsis: true,
    });

  // Header rule
  doc
    .moveTo(marginX, 110)
    .lineTo(A4_WIDTH - marginX, 110)
    .lineWidth(1)
    .strokeColor(COLORS.border)
    .stroke();

  // Category badge pill
  const isItem = card.kind === "item";
  const badgeText = isItem
    ? `AUCTION LOT #${card.lotNumber}  ·  ${card.itemKind === "physical" ? "PRIZE" : "VOUCHER & PRIZE"}`
    : `SCHOOL BUILDING  ·  GEWERK #${card.gewerkNumber}`;
  doc.font("Helvetica-Bold").fontSize(10);
  const badgeWidth = Math.min(contentWidth, doc.widthOfString(badgeText) + 28);
  doc.roundedRect(marginX, 126, badgeWidth, 24, 12).fill(isItem ? COLORS.red : COLORS.gold);
  doc
    .fillColor(isItem ? COLORS.white : COLORS.ink)
    .text(badgeText, marginX + 14, 133, { width: badgeWidth - 28, lineBreak: false });

  // Main title
  const titleText = pdfText(card.title);
  const titleFontSize = titleText.length > 52 ? 22 : 27;
  doc
    .font("Helvetica-Bold")
    .fontSize(titleFontSize)
    .fillColor(COLORS.ink)
    .text(titleText, marginX, 162, {
      width: contentWidth,
      height: 86,
      ellipsis: true,
      lineGap: 3,
    });

  // Sponsor or project sub-header
  let descTop = 256;
  if (isItem && card.sponsorName?.trim()) {
    doc
      .font("Helvetica-Bold")
      .fontSize(12.5)
      .fillColor(COLORS.redDark)
      .text(`Donated by ${pdfText(card.sponsorName)}`, marginX, 252, {
        width: contentWidth,
        lineBreak: false,
        ellipsis: true,
      });
    descTop = 276;
  } else if (!isItem && card.projectTitle.trim()) {
    doc
      .font("Helvetica-Bold")
      .fontSize(12.5)
      .fillColor(COLORS.redDark)
      .text(`Project: ${pdfText(card.projectTitle)}`, marginX, 252, {
        width: contentWidth,
        lineBreak: false,
        ellipsis: true,
      });
    descTop = 276;
  }

  // Description
  const descText = pdfText(card.description);
  if (descText) {
    doc
      .font("Helvetica")
      .fontSize(12)
      .fillColor(COLORS.body)
      .text(descText, marginX, descTop, {
        width: contentWidth,
        height: 376 - descTop,
        ellipsis: true,
        lineGap: 3,
      });
  }

  // Key price / target callout box
  const boxY = 384;
  const boxH = 68;
  doc.roundedRect(marginX, boxY, contentWidth, boxH, 10).fill(COLORS.warmPaper);
  doc.roundedRect(marginX, boxY, contentWidth, boxH, 10).lineWidth(1).strokeColor(COLORS.border).stroke();
  doc.rect(marginX, boxY + 8, 5, boxH - 16).fill(COLORS.gold);

  const metrics: Array<{ label: string; value: string; accent?: boolean }> = [];
  if (isItem) {
    const isFixed = card.buyNow != null && card.buyNow <= card.startingBid;
    metrics.push({
      label: isFixed ? "FIXED PRICE" : "STARTING BID",
      value: pdfMoney(card.startingBid, card.currency),
      accent: true,
    });
    if (card.buyNow != null && !isFixed) {
      metrics.push({ label: "BUY NOW", value: pdfMoney(card.buyNow, card.currency) });
    }
    if (card.retailValue != null && card.retailValue > 0) {
      metrics.push({ label: "ESTIMATED VALUE", value: pdfMoney(card.retailValue, card.currency) });
    }
  } else {
    metrics.push({
      label: "FUNDING TARGET",
      value: pdfMoney(card.targetAmount, card.currency),
      accent: true,
    });
    metrics.push({
      label: "PARTICIPATION",
      value: "Full or Partial Pledge",
    });
  }

  const colW = (contentWidth - 36) / metrics.length;
  metrics.forEach((m, idx) => {
    const cx = marginX + 20 + idx * colW;
    doc
      .font("Helvetica-Bold")
      .fontSize(9)
      .fillColor(COLORS.muted)
      .text(m.label, cx, boxY + 14, { width: colW - 8, lineBreak: false });
    doc
      .font("Helvetica-Bold")
      .fontSize(m.accent ? 19 : 15)
      .fillColor(m.accent ? COLORS.ink : COLORS.body)
      .text(m.value, cx, boxY + 31, { width: colW - 8, lineBreak: false, ellipsis: true });
  });

  // Large scannable QR code centered
  const qrBuffer = await QRCode.toBuffer(card.url, {
    type: "png",
    width: 640,
    margin: 2,
    errorCorrectionLevel: "M",
    color: { dark: COLORS.ink, light: COLORS.white },
  });

  const qrCardW = 248;
  const qrCardH = 236;
  const qrCardX = (A4_WIDTH - qrCardW) / 2;
  const qrCardY = 470;
  doc.roundedRect(qrCardX, qrCardY, qrCardW, qrCardH, 14).fill(COLORS.white);
  doc.roundedRect(qrCardX, qrCardY, qrCardW, qrCardH, 14).lineWidth(1.5).strokeColor(COLORS.ink).stroke();

  const qrSize = 212;
  doc.image(qrBuffer, qrCardX + (qrCardW - qrSize) / 2, qrCardY + (qrCardH - qrSize) / 2, {
    width: qrSize,
    height: qrSize,
  });

  // Clear guest instructions below QR
  const ctaHeadline = isItem
    ? "SCAN QR CODE TO SEE CURRENT HIGHEST BID & PLACE YOUR BID"
    : "SCAN QR CODE TO SEE LIVE PROGRESS & SUPPORT THIS GEWERK";
  const ctaSubline = isItem
    ? "Open your phone camera, scan the code, enter your name & email, and bid live."
    : "Open your phone camera, scan the code, enter your name & email, and pledge any amount.";

  doc
    .font("Helvetica-Bold")
    .fontSize(12.5)
    .fillColor(COLORS.red)
    .text(ctaHeadline, marginX, 722, { width: contentWidth, align: "center" });
  doc
    .font("Helvetica")
    .fontSize(10.5)
    .fillColor(COLORS.body)
    .text(ctaSubline, marginX, 744, { width: contentWidth, align: "center" });
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(COLORS.muted)
    .text(card.url, marginX, 766, { width: contentWidth, align: "center", lineBreak: false, ellipsis: true });

  // Footer + bottom tricolour stripe
  doc
    .moveTo(marginX, 794)
    .lineTo(A4_WIDTH - marginX, 794)
    .lineWidth(0.75)
    .strokeColor(COLORS.border)
    .stroke();
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(COLORS.muted)
    .text(
      "Thai.GER Supporters Bangkok  ·  thaigersupporters.info  ·  All auction wins & pledges combine on your end-of-event PromptPay invoice",
      marginX,
      804,
      { width: contentWidth, align: "center", lineBreak: false, ellipsis: true },
    );
  drawTricolourStripe(doc, A4_HEIGHT - 8, 8);
}

/**
 * Generates a single- or multi-page A4 PDF buffer containing one printable table card per entry.
 */
export async function renderTableCardsPdf(
  cards: TablePdfCard[],
  opts: { title?: string; logoPath?: string | null } = {},
): Promise<Buffer> {
  if (!cards.length) {
    throw Object.assign(new Error("No items or Gewerke to print"), { statusCode: 404 });
  }
  const logoPath = opts.logoPath !== undefined ? opts.logoPath : resolveBrandLogoPath();
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    autoFirstPage: false,
    info: {
      Title: opts.title || "Thai.GER Supporters Bangkok — Table QR Cards",
      Author: "Thai.GER Supporters Bangkok · FlüsterLos",
    },
  });

  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  for (const card of cards) {
    doc.addPage({ size: "A4", margin: 0 });
    await drawTableCardPage(doc, card, logoPath);
  }
  doc.end();
  return done;
}

type EventRow = { id: string; code: string; title: string; currency?: string };

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export function registerTablePdfRoutes(
  app: FastifyInstance,
  deps: {
    codeOf: (raw: string) => string;
    getEventByCode: (code: string) => Promise<EventRow | undefined>;
    requireHost: (req: FastifyRequest) => Promise<unknown>;
    publicUrl: string;
  },
) {
  const { codeOf, getEventByCode, requireHost, publicUrl } = deps;

  async function hostAndEvent(req: FastifyRequest, reply: FastifyReply) {
    try {
      await requireHost(req);
    } catch {
      reply.code(401).send({ error: "Unauthorized" });
      return null;
    }
    const event = await getEventByCode(codeOf((req.params as { code: string }).code));
    if (!event) {
      reply.code(404).send({ error: "Event not found" });
      return null;
    }
    return event;
  }

  async function loadItemCards(event: EventRow, itemId?: string): Promise<TablePdfItemCard[]> {
    const currency = parseCurrency(event.currency);
    const { rows } = await pool.query(
      `SELECT i.id, i.title, i.description, i.starting_bid, i.buy_now, i.retail_value, i.kind,
              s.name AS sponsor_name,
              ROW_NUMBER() OVER (ORDER BY i.sort_order, i.created_at) AS lot_no
       FROM items i
       LEFT JOIN sponsors s ON s.id = i.sponsor_id
       WHERE i.event_id = $1
       ORDER BY i.sort_order, i.created_at`,
      [event.id],
    );
    const filtered = itemId ? rows.filter((r) => r.id === itemId) : rows;
    return filtered.map((r) => ({
      kind: "item" as const,
      lotNumber: Number(r.lot_no),
      id: r.id as string,
      title: r.title as string,
      description: (r.description as string) ?? "",
      sponsorName: (r.sponsor_name as string | null) ?? null,
      startingBid: money(r.starting_bid),
      buyNow: r.buy_now == null ? null : money(r.buy_now),
      retailValue: r.retail_value == null ? null : money(r.retail_value),
      itemKind: r.kind === "physical" ? "physical" : "voucher",
      currency,
      eventTitle: event.title,
      eventCode: event.code,
      url: itemTableUrl(publicUrl, event.code, r.id as string),
    }));
  }

  async function loadGewerkCards(event: EventRow, gewerkId?: string): Promise<TablePdfGewerkCard[]> {
    const currency = parseCurrency(event.currency);
    const { rows } = await pool.query(
      `SELECT gw.id, gw.title, gw.description, gw.target_amount, pr.title AS project_title,
              ROW_NUMBER() OVER (ORDER BY pr.sort_order, pr.created_at, gw.sort_order, gw.created_at) AS gw_no
       FROM gewerke gw
       JOIN projects pr ON pr.id = gw.project_id
       WHERE pr.event_id = $1
       ORDER BY pr.sort_order, pr.created_at, gw.sort_order, gw.created_at`,
      [event.id],
    );
    const filtered = gewerkId ? rows.filter((r) => r.id === gewerkId) : rows;
    return filtered.map((r) => ({
      kind: "gewerk" as const,
      gewerkNumber: Number(r.gw_no),
      id: r.id as string,
      projectTitle: (r.project_title as string) ?? "",
      title: r.title as string,
      description: (r.description as string) ?? "",
      targetAmount: money(r.target_amount),
      currency,
      eventTitle: event.title,
      eventCode: event.code,
      url: gewerkTableUrl(publicUrl, event.code, r.id as string),
    }));
  }

  function sendPdf(reply: FastifyReply, buf: Buffer, filename: string) {
    return reply
      .header("Content-Disposition", `attachment; filename="${filename}"`)
      .header("Cache-Control", "no-store")
      .type("application/pdf")
      .send(buf);
  }

  /** Single Auction Lot A4 table PDF. */
  app.get("/api/host/events/:code/items/:itemId/table-pdf", async (req, reply) => {
    const event = await hostAndEvent(req, reply);
    if (!event) return;
    const itemId = (req.params as { itemId: string }).itemId;
    if (!isUuid(itemId)) return reply.code(404).send({ error: "Item not found" });
    const cards = await loadItemCards(event, itemId);
    if (!cards.length) return reply.code(404).send({ error: "Item not found" });
    const buf = await renderTableCardsPdf(cards, { title: `${event.title} — Lot #${cards[0].lotNumber}` });
    return sendPdf(reply, buf, `lot-${cards[0].lotNumber}-${slugify(cards[0].title)}.pdf`);
  });

  /** Multi-page A4 table PDF pack for all Auction Lots in the event. */
  app.get("/api/host/events/:code/items/table-pdfs", async (req, reply) => {
    const event = await hostAndEvent(req, reply);
    if (!event) return;
    const cards = await loadItemCards(event);
    if (!cards.length) return reply.code(404).send({ error: "No auction items in this event" });
    const buf = await renderTableCardsPdf(cards, { title: `${event.title} — All Auction Lots` });
    return sendPdf(reply, buf, `table-cards-lots-${event.code}.pdf`);
  });

  /** Single School Building Gewerk A4 table PDF. */
  app.get("/api/host/events/:code/gewerke/:gewerkId/table-pdf", async (req, reply) => {
    const event = await hostAndEvent(req, reply);
    if (!event) return;
    const gewerkId = (req.params as { gewerkId: string }).gewerkId;
    if (!isUuid(gewerkId)) return reply.code(404).send({ error: "Gewerk not found" });
    const cards = await loadGewerkCards(event, gewerkId);
    if (!cards.length) return reply.code(404).send({ error: "Gewerk not found" });
    const buf = await renderTableCardsPdf(cards, { title: `${event.title} — ${cards[0].title}` });
    return sendPdf(reply, buf, `gewerk-${cards[0].gewerkNumber}-${slugify(cards[0].title)}.pdf`);
  });

  /** Multi-page A4 table PDF pack for all School Building Gewerke in the event. */
  app.get("/api/host/events/:code/projects/table-pdfs", async (req, reply) => {
    const event = await hostAndEvent(req, reply);
    if (!event) return;
    const cards = await loadGewerkCards(event);
    if (!cards.length) return reply.code(404).send({ error: "No Gewerke in this event" });
    const buf = await renderTableCardsPdf(cards, { title: `${event.title} — School Building Gewerke` });
    return sendPdf(reply, buf, `table-cards-gewerke-${event.code}.pdf`);
  });

  /** Combined multi-page A4 table PDF pack (all Auction Lots + all School Building Gewerke). */
  app.get("/api/host/events/:code/table-pdfs", async (req, reply) => {
    const event = await hostAndEvent(req, reply);
    if (!event) return;
    const scope = String((req.query as { scope?: string } | undefined)?.scope ?? "all").toLowerCase();
    const cards: TablePdfCard[] = [];
    if (scope === "all" || scope === "items") {
      cards.push(...(await loadItemCards(event)));
    }
    if (scope === "all" || scope === "gewerke") {
      cards.push(...(await loadGewerkCards(event)));
    }
    if (!cards.length) return reply.code(404).send({ error: "No items or Gewerke to generate PDFs for" });
    const buf = await renderTableCardsPdf(cards, { title: `${event.title} — Table QR Cards` });
    return sendPdf(reply, buf, `table-cards-${event.code}.pdf`);
  });
}
