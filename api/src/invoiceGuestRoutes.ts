import type { FastifyInstance } from "fastify";
import { pool } from "./db.js";
import { auctionStatus, money, parseCurrency } from "./auction.js";
import { formatParticipantRef, getGuestInvoice } from "./invoices.js";
import { promptPayPayload } from "./promptpay.js";
import { saveUpload } from "./storage.js";
import { guestFromRequest } from "./guestAuth.js";
import { getHostSettings } from "./invoiceHostRoutes.js";
import { buildDonationPayment, channelLabel, getDonationSettings, routeForGuest } from "./donationRoute.js";
import { sponsorLogoUrl } from "./sponsors.js";

type EventRow = { id: string; code: string; title: string; starts_at: Date; ends_at: Date; currency?: string };

async function readMultipartFile(req: import("fastify").FastifyRequest) {
  const file = await req.file();
  if (!file) return null;
  const buffer = await file.toBuffer();
  return { filename: file.filename, mimetype: file.mimetype, buffer };
}

export function registerInvoiceGuestRoutes(
  app: FastifyInstance,
  deps: {
    codeOf: (raw: string) => string;
    getEventByCode: (code: string) => Promise<EventRow | undefined>;
  },
) {
  const { codeOf, getEventByCode } = deps;

  app.get("/api/events/:code/invoice", async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) {
      return reply.code(401).send({ error: "Join the event first" });
    }
    const status = auctionStatus(event.starts_at, event.ends_at);
    const currency = parseCurrency(event.currency);
    if (status !== "closed") {
      // No invoice while bids can still change the winners.
      return {
        event: { id: event.id, code: event.code, title: event.title, status, currency },
        invoice: null,
        message: "Invoices are available after the auction closes",
      };
    }
    const data = await getGuestInvoice(event.id, guest.id);
    if (!data) {
      return {
        event: { id: event.id, code: event.code, title: event.title, status, currency },
        invoice: null,
        message: "Nothing to pay — no winning bids or pledges on your account.",
      };
    }
    const settings = await getHostSettings();
    const donationSettings = await getDonationSettings();
    const lotsTotal = data.invoice.lots_total == null
      ? money(data.lines.reduce((s, l) => s + money(l.amount), 0))
      : money(data.invoice.lots_total);
    const gewerkeTotal = data.invoice.gewerke_total == null
      ? money(data.gewerke.reduce((s, g) => s + money(g.amount), 0))
      : money(data.invoice.gewerke_total);
    const donationsTotal = data.invoice.donations_total == null
      ? money(data.donations.reduce((s, l) => s + money(l.amount), 0))
      : money(data.invoice.donations_total);
    const total = money(data.invoice.total);
    // One combined PromptPay QR covering all won auction lots + Gewerke pledges + Fund-a-Need pledges.
    let promptpayPayloadStr: string | null = null;
    if (settings.promptpay_id && total > 0) {
      try {
        promptpayPayloadStr = promptPayPayload(settings.promptpay_id, currency === "THB" ? total : undefined);
      } catch {
        promptpayPayloadStr = null;
      }
    }
    const liveRoute = await routeForGuest(event.id, guest.id);
    const storedChannel = data.invoice.donation_channel === "mercy" || data.invoice.donation_channel === "wolfgang"
      ? data.invoice.donation_channel
      : null;
    const route = liveRoute
      ? data.invoice.status === "paid" && storedChannel
        ? {
            ...liveRoute,
            channel: storedChannel,
            source: data.invoice.donation_channel_source === "override" ? "override" as const : "threshold" as const,
            label: channelLabel(
              storedChannel,
              storedChannel === "mercy" ? donationSettings.mercyDisplayName : donationSettings.wolfgangDisplayName,
            ),
          }
        : liveRoute
      : null;
    const donationPayment = route
      ? buildDonationPayment({
          eventCode: event.code,
          donationsTotal,
          route,
          currency,
          settings: donationSettings,
        })
      : null;
    const participantRef = formatParticipantRef(
      (data.invoice.guest_no as number | null | undefined) ?? guest.guest_no,
      data.invoice.id,
    );
    const paidAmount =
      data.invoice.paid_amount != null
        ? money(data.invoice.paid_amount)
        : data.invoice.status === "paid"
          ? total
          : null;
    return {
      event: { id: event.id, code: event.code, title: event.title, status, currency },
      invoice: {
        id: data.invoice.id,
        participantRef,
        total,
        paidAmount,
        paymentNote: (data.invoice.payment_note as string | null) ?? "",
        status: data.invoice.status,
        hasPayslip: Boolean(data.invoice.payslip_path),
        paidAt: data.invoice.paid_at ? new Date(data.invoice.paid_at).toISOString() : null,
        lotsTotal,
        gewerkeTotal,
        donationsTotal,
        donationPayment,
        receiptName: (data.invoice.receipt_name as string | null) ?? (guest.receipt_name ?? null),
        lines: data.lines.map((l) => ({
          itemId: l.item_id,
          title: l.title,
          description: l.description,
          amount: money(l.amount),
          kind: l.kind,
          sponsor: l.sponsor_id
            ? { id: l.sponsor_id, name: l.sponsor_name, logoUrl: sponsorLogoUrl(l.sponsor_id, l.sponsor_logo_path) }
            : null,
          handedOverAt: l.handed_over_at ? new Date(l.handed_over_at).toISOString() : null,
        })),
        gewerke: data.gewerke.map((g) => ({
          gewerkId: g.gewerk_id,
          projectTitle: g.project_title,
          title: g.title,
          amount: money(g.amount),
          kind: "gewerk" as const,
        })),
        donations: data.donations.map((d) => ({
          needId: d.need_id,
          title: d.title,
          beneficiary: d.beneficiary,
          amount: money(d.amount),
          kind: "donation" as const,
        })),
        paymentMethod: data.invoice.payment_method ?? null,
        vouchersEmailedAt: data.invoice.vouchers_emailed_at
          ? new Date(data.invoice.vouchers_emailed_at).toISOString()
          : null,
      },
      guest: {
        email: guest.email,
        // Voucher PDFs go by email: ask for one if they won a voucher and have none on file.
        needsEmail: !guest.email && data.lines.some((l) => l.kind === "voucher"),
        hasPhysical: data.lines.some((l) => l.kind === "physical"),
      },
      payment: {
        payeeName: settings.payee_name ?? "",
        promptpayId: settings.promptpay_id ?? "",
        promptpayPayload: promptpayPayloadStr,
        staticQrOnly: true,
        participantRef,
        hasHostQrImage: Boolean(settings.qr_image_path),
        hostQrImageUrl: settings.qr_image_path
          ? `/api/events/${event.code}/payment-qr-image`
          : null,
      },
    };
  });

  app.post("/api/events/:code/invoice/payslip", async (req, reply) => {
    const code = codeOf((req.params as { code: string }).code);
    const event = await getEventByCode(code);
    if (!event) return reply.code(404).send({ error: "Event not found" });
    const guest = await guestFromRequest(req as never);
    if (!guest || guest.event_id !== event.id) {
      return reply.code(401).send({ error: "Join the event first" });
    }
    if (auctionStatus(event.starts_at, event.ends_at) !== "closed") {
      return reply.code(409).send({ error: "Invoices are available after the auction closes" });
    }
    const data = await getGuestInvoice(event.id, guest.id);
    if (!data) return reply.code(404).send({ error: "No invoice for this guest" });
    if (data.invoice.status === "paid") {
      return reply.code(400).send({ error: "Invoice already marked paid" });
    }
    const uploaded = await readMultipartFile(req);
    if (!uploaded) return reply.code(400).send({ error: "Payslip file required" });
    const rel = await saveUpload("payslips", uploaded.filename, uploaded.buffer, data.invoice.id);
    await pool.query(
      `UPDATE invoices
       SET payslip_path = $1,
           status = CASE WHEN status = 'partial' THEN 'partial' ELSE 'payslip_uploaded' END
       WHERE id = $2 AND status != 'paid'`,
      [rel, data.invoice.id],
    );
    return { ok: true, status: data.invoice.status === "partial" ? "partial" : "payslip_uploaded" };
  });
}
