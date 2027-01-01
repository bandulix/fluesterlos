import { defaultEventTimeZone } from "./eventTime.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "./db.js";
import { auctionStatus, money } from "./auction.js";
import {
  formatParticipantRef,
  listEventInvoices,
  markInvoicePaid,
  sendWinnerEmail,
  setHandedOver,
  updateInvoicePaymentNote,
} from "./invoices.js";
import { eventResults, resultsCsv, resultsXlsx } from "./results.js";
import type { HostUser } from "./hostAuth.js";
import {
  CHANNEL_LABEL,
  DONATION_PLACEHOLDERS,
  getDonationSettings,
  listDonationRoutes,
  type DonationChannel,
} from "./donationRoute.js";
import {
  contentTypeFor,
  readDataFile,
  saveUpload,
} from "./storage.js";

type EventRow = { id: string; code: string; title: string; starts_at: Date; ends_at: Date; currency?: string };

async function readMultipartFile(req: import("fastify").FastifyRequest) {
  const file = await req.file();
  if (!file) return null;
  const buffer = await file.toBuffer();
  return { filename: file.filename, mimetype: file.mimetype, buffer };
}

export async function getHostSettings() {
  const { rows } = await pool.query(
    "SELECT promptpay_id, payee_name, qr_image_path FROM host_settings WHERE id = 1",
  );
  const row = rows[0] as
    | { promptpay_id: string | null; payee_name: string | null; qr_image_path: string | null }
    | undefined;
  return {
    promptpay_id: row?.promptpay_id || process.env.PROMPTPAY_ID || null,
    payee_name: row?.payee_name || process.env.PROMPTPAY_PAYEE_NAME || null,
    qr_image_path: row?.qr_image_path ?? null,
  };
}

async function settingsDto(s: Awaited<ReturnType<typeof getHostSettings>>) {
  const d = await getDonationSettings();
  return {
    promptpayId: s.promptpay_id ?? "",
    payeeName: s.payee_name ?? "",
    hasQrImage: Boolean(s.qr_image_path),
    defaultTimezone: defaultEventTimeZone(),
    donationThreshold: d.threshold,
    mercyDisplayName: d.mercyDisplayName,
    mercyInstructions: d.mercyInstructions,
    mercyBankDetails: d.mercyBankDetails,
    mercyPaymentLink: d.mercyPaymentLink,
    mercyReceiptNote: d.mercyReceiptNote,
    mercyHasQr: Boolean(d.mercyQrPath),
    wolfgangDisplayName: d.wolfgangDisplayName,
    wolfgangPromptpayId: d.wolfgangPromptpayId ?? "",
    wolfgangHasQr: Boolean(d.wolfgangQrPath),
    donationPlaceholders: DONATION_PLACEHOLDERS,
  };
}

async function sendDonationQr(reply: import("fastify").FastifyReply, channel: string) {
  if (channel !== "mercy" && channel !== "wolfgang") return reply.code(404).send({ error: "Unknown channel" });
  const d = await getDonationSettings();
  const stored = channel === "mercy" ? d.mercyQrPath : d.wolfgangQrPath;
  if (!stored) return reply.code(404).send({ error: "No QR image" });
  const buf = await readDataFile(stored);
  return reply.type(contentTypeFor(stored)).send(buf);
}

export function registerInvoiceHostRoutes(
  app: FastifyInstance,
  deps: {
    codeOf: (raw: string) => string;
    getEventByCode: (code: string) => Promise<EventRow | undefined>;
    requireHost: (req: import("fastify").FastifyRequest) => Promise<unknown>;
  },
) {
  const { codeOf, getEventByCode, requireHost } = deps;
  const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

  app.get("/api/host/settings", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const s = await getHostSettings();
    return settingsDto(s);
  });

  const settingsSchema = z.object({
    promptpayId: z.string().max(32).optional(),
    payeeName: z.string().max(200).optional(),
    donationThreshold: z.number().positive().max(1_000_000_000).optional(),
    mercyDisplayName: z.string().max(200).optional(),
    mercyInstructions: z.string().max(2000).optional(),
    mercyBankDetails: z.string().max(2000).optional(),
    mercyPaymentLink: z.string().max(500).optional(),
    mercyReceiptNote: z.string().max(500).optional(),
    wolfgangDisplayName: z.string().max(200).optional(),
    wolfgangPromptpayId: z.string().max(32).optional(),
  });

  app.put("/api/host/settings", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (parsed.data.promptpayId !== undefined && parsed.data.payeeName !== undefined) {
      await pool.query(
        `UPDATE host_settings SET promptpay_id = $1, payee_name = $2, updated_at = now() WHERE id = 1`,
        [parsed.data.promptpayId.trim() || null, parsed.data.payeeName.trim() || null],
      );
    } else if (parsed.data.promptpayId !== undefined) {
      await pool.query(
        `UPDATE host_settings SET promptpay_id = $1, updated_at = now() WHERE id = 1`,
        [parsed.data.promptpayId.trim() || null],
      );
    } else if (parsed.data.payeeName !== undefined) {
      await pool.query(
        `UPDATE host_settings SET payee_name = $1, updated_at = now() WHERE id = 1`,
        [parsed.data.payeeName.trim() || null],
      );
    }
    const donationSets: string[] = [];
    const donationVals: unknown[] = [];
    const put = (column: string, value: unknown) => {
      donationVals.push(value);
      donationSets.push(`${column} = $${donationVals.length}`);
    };
    const d = parsed.data;
    if (d.donationThreshold !== undefined) put("donation_threshold", d.donationThreshold);
    if (d.mercyDisplayName !== undefined) put("mercy_display_name", d.mercyDisplayName.trim());
    if (d.mercyInstructions !== undefined) put("mercy_instructions", d.mercyInstructions.trim());
    if (d.mercyBankDetails !== undefined) put("mercy_bank_details", d.mercyBankDetails.trim());
    if (d.mercyPaymentLink !== undefined) put("mercy_payment_link", d.mercyPaymentLink.trim());
    if (d.mercyReceiptNote !== undefined) put("mercy_receipt_note", d.mercyReceiptNote.trim());
    if (d.wolfgangDisplayName !== undefined) put("wolfgang_display_name", d.wolfgangDisplayName.trim());
    if (d.wolfgangPromptpayId !== undefined) put("wolfgang_promptpay_id", d.wolfgangPromptpayId.trim() || null);
    if (donationSets.length) {
      donationSets.push("updated_at = now()");
      await pool.query(`UPDATE host_settings SET ${donationSets.join(", ")} WHERE id = 1`, donationVals);
    }
    return settingsDto(await getHostSettings());
  });

  app.post("/api/host/settings/donation-qr/:channel", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const channel = (req.params as { channel: string }).channel;
    if (channel !== "mercy" && channel !== "wolfgang") return reply.code(404).send({ error: "Unknown channel" });
    const uploaded = await readMultipartFile(req);
    if (!uploaded) return reply.code(400).send({ error: "QR image file required" });
    const rel = await saveUpload("qr", uploaded.filename, uploaded.buffer, `donation-${channel}`);
    const column = channel === "mercy" ? "mercy_qr_path" : "wolfgang_qr_path";
    await pool.query(`UPDATE host_settings SET ${column} = $1, updated_at = now() WHERE id = 1`, [rel]);
    return { ok: true, channel, hasQrImage: true };
  });

  app.get("/api/host/settings/donation-qr/:channel", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    return sendDonationQr(reply, (req.params as { channel: string }).channel);
  });

  app.get("/api/events/:code/donation-qr/:channel", async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    return sendDonationQr(reply, (req.params as { channel: string }).channel);
  });

  app.post("/api/host/settings/qr", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const uploaded = await readMultipartFile(req);
    if (!uploaded) return reply.code(400).send({ error: "QR image file required" });
    const rel = await saveUpload("qr", uploaded.filename, uploaded.buffer, "host-qr");
    await pool.query(`UPDATE host_settings SET qr_image_path = $1, updated_at = now() WHERE id = 1`, [rel]);
    return { ok: true, hasQrImage: true };
  });

  app.get("/api/host/settings/qr", async (_req, reply) => {
    const s = await getHostSettings();
    if (!s.qr_image_path) return reply.code(404).send({ error: "No QR image" });
    const buf = await readDataFile(s.qr_image_path);
    return reply.type(contentTypeFor(s.qr_image_path)).send(buf);
  });

  app.get("/api/events/:code/payment-qr-image", async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const s = await getHostSettings();
    if (!s.qr_image_path) return reply.code(404).send({ error: "No QR image" });
    const buf = await readDataFile(s.qr_image_path);
    return reply.type(contentTypeFor(s.qr_image_path)).send(buf);
  });

  app.post("/api/host/events/:code/items/:itemId/voucher", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const { code, itemId } = req.params as { code: string; itemId: string };
    const event = await getEventByCode(codeOf(code));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    if (!isUuid(itemId)) return reply.code(404).send({ error: "Item not found" });
    const itemRes = await pool.query("SELECT id, kind FROM items WHERE id = $1 AND event_id = $2", [itemId, event.id]);
    if (!itemRes.rows[0]) return reply.code(404).send({ error: "Item not found" });
    if (itemRes.rows[0].kind === "physical") return reply.code(400).send({ error: "Physical items have no voucher PDF" });
    const uploaded = await readMultipartFile(req);
    if (!uploaded) return reply.code(400).send({ error: "PDF voucher required" });
    if (!uploaded.filename.toLowerCase().endsWith(".pdf") && uploaded.mimetype !== "application/pdf") {
      return reply.code(400).send({ error: "Voucher must be a PDF" });
    }
    const rel = await saveUpload("vouchers", uploaded.filename, uploaded.buffer, itemId);
    await pool.query("UPDATE items SET voucher_pdf_path = $1 WHERE id = $2", [rel, itemId]);
    return { ok: true, itemId, voucherPdfPath: rel };
  });

  app.get("/api/host/events/:code/invoices", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    if (auctionStatus(event.starts_at, event.ends_at) !== "closed") {
      return {
        event: { id: event.id, code: event.code, title: event.title },
        invoices: [],
        summary: null,
        message: "Invoices are created when the auction closes",
      };
    }
    const list = await listEventInvoices(event.id);
    const routes = await listDonationRoutes(event.id);
    const routeOf = new Map(routes.map((r) => [r.guestId, r]));
    const invoices = list.map(({ invoice, lines, donations, gewerke }) => {
      const donationsTotal = invoice.donations_total == null
        ? money(donations.reduce((s, l) => s + money(l.amount), 0))
        : money(invoice.donations_total);
      const gewerkeTotal = invoice.gewerke_total == null
        ? money(gewerke.reduce((s, g) => s + money(g.amount), 0))
        : money(invoice.gewerke_total);
      const live = routeOf.get(invoice.guest_id as string);
      const stored = invoice.donation_channel === "mercy" || invoice.donation_channel === "wolfgang"
        ? (invoice.donation_channel as DonationChannel)
        : null;
      const channel = invoice.status === "paid" && stored
        ? stored
        : donationsTotal > 0
          ? live?.channel ?? null
          : null;
      const payslipPath = (invoice.payslip_path as string | null) ?? null;
      return {
      id: invoice.id,
      participantRef: formatParticipantRef(invoice.guest_no as number | null | undefined, invoice.id),
      guestId: invoice.guest_id,
      guestName: invoice.guest_name,
      guestFirstName: (invoice.guest_first_name as string | null) ?? null,
      guestSurname: (invoice.guest_surname as string | null) ?? null,
      guestEmail: invoice.guest_email ?? null,
      guestPhone: invoice.guest_phone ?? null,
      total: money(invoice.total),
      paidAmount:
        invoice.paid_amount != null
          ? money(invoice.paid_amount)
          : invoice.status === "paid"
            ? money(invoice.total)
            : null,
      paymentNote: (invoice.payment_note as string | null) ?? "",
      lotsTotal: invoice.lots_total == null ? money(lines.reduce((s, l) => s + money(l.amount), 0)) : money(invoice.lots_total),
      gewerkeTotal,
      donationsTotal,
      donationChannel: channel,
      donationChannelLabel: channel
        ? (invoice.status === "paid" && stored ? CHANNEL_LABEL[stored] : live?.label ?? CHANNEL_LABEL[channel])
        : null,
      donationChannelSource: invoice.status === "paid" && invoice.donation_channel_source
        ? invoice.donation_channel_source
        : live?.source ?? null,
      receiptName: (invoice.receipt_name as string | null) ?? null,
      status: invoice.status,
      paymentMethod: invoice.payment_method ?? null,
      paidBy: invoice.paid_by ?? null,
      hasPayslip: Boolean(payslipPath),
      payslipIsPdf: Boolean(payslipPath && payslipPath.toLowerCase().endsWith(".pdf")),
      paidAt: invoice.paid_at ? new Date(invoice.paid_at).toISOString() : null,
      vouchersEmailedAt: invoice.vouchers_emailed_at
        ? new Date(invoice.vouchers_emailed_at).toISOString()
        : null,
      lines: lines.map((l) => ({
        itemId: l.item_id,
        title: l.title,
        description: l.description,
        amount: money(l.amount),
        kind: l.kind,
        hasVoucher: Boolean(l.voucher_pdf_path),
        sponsorName: l.sponsor_name,
        handedOverAt: l.handed_over_at ? new Date(l.handed_over_at).toISOString() : null,
      })),
      gewerke: gewerke.map((g) => ({
        gewerkId: g.gewerk_id,
        projectTitle: g.project_title,
        title: g.title,
        amount: money(g.amount),
      })),
      donations: donations.map((d) => ({
        needId: d.need_id,
        title: d.title,
        beneficiary: d.beneficiary,
        amount: money(d.amount),
      })),
    };
    });
    const allLines = invoices.flatMap((i) => i.lines);
    const summary = {
      invoices: invoices.length,
      paid: invoices.filter((i) => i.status === "paid").length,
      partial: invoices.filter((i) => i.status === "partial").length,
      slipsAwaitingReview: invoices.filter((i) => i.status === "payslip_uploaded").length,
      totalAmount: money(invoices.reduce((s, i) => s + i.total, 0)),
      paidAmount: money(
        invoices.reduce((s, i) => {
          if (i.status === "paid") return s + i.total;
          if (i.status === "partial" && i.paidAmount != null) return s + i.paidAmount;
          return s;
        }, 0),
      ),
      items: allLines.length,
      handedOver: allLines.filter((l) => l.handedOverAt).length,
    };
    return { event: { id: event.id, code: event.code, title: event.title }, invoices, summary };
  });

  app.get("/api/host/invoices/:invoiceId/payslip", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const invoiceId = (req.params as { invoiceId: string }).invoiceId;
    if (!isUuid(invoiceId)) return reply.code(404).send({ error: "Invoice not found" });
    const { rows } = await pool.query("SELECT payslip_path FROM invoices WHERE id = $1", [invoiceId]);
    const path = rows[0]?.payslip_path as string | undefined;
    if (!path) return reply.code(404).send({ error: "No payslip uploaded" });
    const buf = await readDataFile(path);
    return reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "sandbox")
      .type(contentTypeFor(path))
      .send(buf);
  });

  const confirmSchema = z.object({
    status: z.enum(["paid", "partial"]).optional().default("paid"),
    method: z.enum(["cash", "bank_transfer", "promptpay", "qr", "manual"]).optional().default("promptpay"),
    confirmedWithoutSlip: z.boolean().optional().default(false),
    paidAmount: z.number().positive().max(1_000_000_000).optional().nullable(),
    note: z.string().max(1000).optional(),
  });

  /** Payment desk: mark paid (QR / cash / manual) or partial payment with optional paidAmount & note, then email vouchers when paid. */
  app.post("/api/host/invoices/:invoiceId/confirm-payment", async (req, reply) => {
    let host: HostUser;
    try { host = (await requireHost(req)) as HostUser; } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const invoiceId = (req.params as { invoiceId: string }).invoiceId;
    if (!isUuid(invoiceId)) return reply.code(404).send({ error: "Invoice not found" });
    const parsed = confirmSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const paid = await markInvoicePaid(invoiceId, { ...parsed.data, hostEmail: host.email });
    if (paid.status === "partial") {
      return {
        ok: true,
        status: paid.status,
        alreadyPaid: false,
        paidAmount: paid.paidAmount,
        paymentNote: paid.paymentNote,
        emailStatus: "not_paid" as const,
        emailed: 0,
        missingVoucherPdfs: [] as string[],
      };
    }
    const email = await sendWinnerEmail(invoiceId);
    return {
      ok: true,
      status: paid.status,
      alreadyPaid: paid.alreadyPaid,
      paidAmount: paid.paidAmount,
      paymentNote: paid.paymentNote,
      ...email,
    };
  });

  const noteSchema = z.object({ note: z.string().max(1000) });

  /** Save/edit payment desk note on an invoice without altering payment status. */
  app.patch("/api/host/invoices/:invoiceId/note", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const invoiceId = (req.params as { invoiceId: string }).invoiceId;
    if (!isUuid(invoiceId)) return reply.code(404).send({ error: "Invoice not found" });
    const parsed = noteSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return { ok: true, ...(await updateInvoicePaymentNote(invoiceId, parsed.data.note)) };
  });

  /** (Re)send the winner email, e.g. after adding a missing voucher PDF or the guest's email. */
  app.post("/api/host/invoices/:invoiceId/send-email", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const invoiceId = (req.params as { invoiceId: string }).invoiceId;
    if (!isUuid(invoiceId)) return reply.code(404).send({ error: "Invoice not found" });
    return { ok: true, ...(await sendWinnerEmail(invoiceId, { force: true })) };
  });

  const handoverSchema = z.object({ handedOver: z.boolean() });

  app.post("/api/host/invoices/:invoiceId/lines/:itemId/handover", async (req, reply) => {
    let host: HostUser;
    try { host = (await requireHost(req)) as HostUser; } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const { invoiceId, itemId } = req.params as { invoiceId: string; itemId: string };
    if (!isUuid(invoiceId) || !isUuid(itemId)) return reply.code(404).send({ error: "Not found" });
    const parsed = handoverSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return { ok: true, ...(await setHandedOver(invoiceId, itemId, parsed.data.handedOver, host.email)) };
  });

  /** Results export (one row per lot) as CSV or Excel. */
  app.get("/api/host/events/:code/results.:format", async (req, reply) => {
    try { await requireHost(req); } catch { return reply.code(401).send({ error: "Unauthorized" }); }
    const { code, format } = req.params as { code: string; format: string };
    if (format !== "csv" && format !== "xlsx") return reply.code(404).send({ error: "Use .csv or .xlsx" });
    const event = await getEventByCode(codeOf(code));
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const results = await eventResults(event.id);
    // ?notes=1 adds the host-only Notes column (may contain names); off by default so shared exports don't leak it.
    const q = (req.query ?? {}) as { notes?: string };
    const opts = { includeNotes: q.notes === "1" || q.notes === "true" };
    const base = `results-${event.code}`;
    if (format === "csv") {
      return reply
        .header("Content-Disposition", `attachment; filename="${base}.csv"`)
        .type("text/csv; charset=utf-8")
        .send(resultsCsv(results, opts));
    }
    return reply
      .header("Content-Disposition", `attachment; filename="${base}.xlsx"`)
      .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .send(await resultsXlsx(results, event.title, opts));
  });
}
