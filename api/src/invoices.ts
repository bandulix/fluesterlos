import { pool } from "./db.js";
import { auctionStatus, formatMoney, money, parseCurrency } from "./auction.js";
import { readDataFile } from "./storage.js";
import { sendMail, smtpConfigured } from "./mail.js";
import { routeForGuest } from "./donationRoute.js";

export type InvoiceStatus = "unpaid" | "payslip_uploaded" | "partial" | "paid";

/** Format a participant reference ID like "FL-042" from guestNo (or invoice id fallback). */
export function formatParticipantRef(
  guestNo: number | null | undefined,
  invoiceId?: string | null,
): string {
  if (typeof guestNo === "number" && Number.isFinite(guestNo) && guestNo > 0) {
    return `FL-${String(Math.floor(guestNo)).padStart(3, "0")}`;
  }
  const tail = String(invoiceId ?? "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return tail ? `FL-${tail}` : "FL-000";
}

function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

/** Pure sum helper for combining won auction lots, Gewerke pledges, and Fund-a-Need donations. */
export function computeCombinedInvoiceTotals(opts: {
  lots: Array<{ amount: number | string }>;
  gewerke: Array<{ amount: number | string }>;
  donations: Array<{ amount: number | string }>;
}) {
  const lotsTotal = money(opts.lots.reduce((s, l) => s + money(l.amount), 0));
  const gewerkeTotal = money(opts.gewerke.reduce((s, g) => s + money(g.amount), 0));
  const donationsTotal = money(opts.donations.reduce((s, d) => s + money(d.amount), 0));
  const total = money(lotsTotal + gewerkeTotal + donationsTotal);
  return { lotsTotal, gewerkeTotal, donationsTotal, total };
}

/** Invoices only exist for final results: the auction must be closed. */
export async function assertEventClosed(eventId: string) {
  const { rows } = await pool.query("SELECT starts_at, ends_at FROM events WHERE id = $1", [eventId]);
  const ev = rows[0] as { starts_at: Date; ends_at: Date } | undefined;
  if (!ev) throw httpError(404, "Event not found");
  if (auctionStatus(ev.starts_at, ev.ends_at) !== "closed") {
    throw httpError(409, "Invoices are available after the auction closes");
  }
}

/**
 * Create/refresh one combined invoice per guest covering:
 *  - all won auction lots,
 *  - all School Building Gewerke pledges,
 *  - all Fund-a-Need pledges.
 * Only runs once the auction is closed. Paid invoices are never touched; unpaid invoices
 * of guests who no longer owe anything are removed.
 */
export async function ensureInvoicesForEvent(eventId: string) {
  await assertEventClosed(eventId);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize per event: many winners open their invoice right at close.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`invoices:${eventId}`]);

    const winners = await client.query(
      `SELECT i.id AS item_id, i.title AS item_title, i.voucher_pdf_path,
              b.guest_id, b.amount
       FROM items i
       JOIN LATERAL (
         SELECT guest_id, amount FROM bids
         WHERE item_id = i.id
         ORDER BY amount DESC, created_at ASC
         LIMIT 1
       ) b ON true
       WHERE i.event_id = $1`,
      [eventId],
    );

    const donationRows = await client.query(
      `SELECT n.id AS need_id, n.title, n.beneficiary, p.guest_id, SUM(p.amount) AS amount
       FROM pledges p
       JOIN needs n ON n.id = p.need_id
       WHERE n.event_id = $1 AND p.undone_at IS NULL AND p.voided_at IS NULL
       GROUP BY n.id, n.title, n.beneficiary, p.guest_id`,
      [eventId],
    );

    const gewerkRows = await client.query(
      `SELECT gw.id AS gewerk_id, pr.title AS project_title, gw.title, pl.guest_id, SUM(pl.amount) AS amount
       FROM project_pledges pl
       JOIN gewerke gw ON gw.id = pl.gewerk_id
       JOIN projects pr ON pr.id = gw.project_id
       WHERE pr.event_id = $1 AND pl.payment_status <> 'void'
       GROUP BY gw.id, pr.title, gw.title, pl.guest_id`,
      [eventId],
    );

    type Bag = {
      lots: Array<{ item_id: string; item_title: string; amount: number; voucher_pdf_path: string | null }>;
      donations: Array<{ need_id: string; title: string; beneficiary: string; amount: number }>;
      gewerke: Array<{ gewerk_id: string; project_title: string; title: string; amount: number }>;
    };
    const byGuest = new Map<string, Bag>();
    const bagFor = (gid: string): Bag => {
      const existing = byGuest.get(gid);
      if (existing) return existing;
      const created: Bag = { lots: [], donations: [], gewerke: [] };
      byGuest.set(gid, created);
      return created;
    };
    for (const row of winners.rows) {
      bagFor(row.guest_id as string).lots.push({
        item_id: row.item_id,
        item_title: row.item_title,
        amount: money(row.amount),
        voucher_pdf_path: row.voucher_pdf_path,
      });
    }
    for (const row of donationRows.rows) {
      bagFor(row.guest_id as string).donations.push({
        need_id: row.need_id,
        title: row.title,
        beneficiary: row.beneficiary ?? "",
        amount: money(row.amount),
      });
    }
    for (const row of gewerkRows.rows) {
      bagFor(row.guest_id as string).gewerke.push({
        gewerk_id: row.gewerk_id,
        project_title: row.project_title ?? "",
        title: row.title,
        amount: money(row.amount),
      });
    }

    await client.query(
      `DELETE FROM invoices
       WHERE event_id = $1 AND status NOT IN ('paid', 'partial') AND NOT (guest_id = ANY($2::uuid[]))`,
      [eventId, [...byGuest.keys()]],
    );

    for (const [guestId, bag] of byGuest) {
      const { lotsTotal, gewerkeTotal, donationsTotal, total } = computeCombinedInvoiceTotals(bag);
      const existing = await client.query(
        "SELECT id, status FROM invoices WHERE event_id = $1 AND guest_id = $2",
        [eventId, guestId],
      );
      if (existing.rows[0]?.status === "paid") continue;

      let invoiceId: string;
      if (existing.rows[0]) {
        invoiceId = existing.rows[0].id;
        await client.query(
          `UPDATE invoices SET total = $1, lots_total = $2, donations_total = $3, gewerke_total = $4,
             receipt_name = COALESCE(invoices.receipt_name, (SELECT receipt_name FROM guests WHERE id = $5)),
             status = CASE WHEN status IN ('payslip_uploaded', 'partial') THEN status ELSE 'unpaid' END
           WHERE id = $6`,
          [total, lotsTotal, donationsTotal, gewerkeTotal, guestId, invoiceId],
        );
        await client.query("DELETE FROM invoice_lines WHERE invoice_id = $1", [invoiceId]);
        await client.query("DELETE FROM invoice_donations WHERE invoice_id = $1", [invoiceId]);
        await client.query("DELETE FROM invoice_gewerke WHERE invoice_id = $1", [invoiceId]);
      } else {
        const ins = await client.query(
          `INSERT INTO invoices (event_id, guest_id, total, lots_total, donations_total, gewerke_total, status, receipt_name)
           VALUES ($1, $2, $3, $4, $5, $6, 'unpaid', (SELECT receipt_name FROM guests WHERE id = $2))
           RETURNING id`,
          [eventId, guestId, total, lotsTotal, donationsTotal, gewerkeTotal],
        );
        invoiceId = ins.rows[0].id;
      }
      for (const line of bag.lots) {
        await client.query(
          `INSERT INTO invoice_lines (invoice_id, item_id, amount)
           VALUES ($1, $2, $3)
           ON CONFLICT (invoice_id, item_id) DO UPDATE SET amount = EXCLUDED.amount`,
          [invoiceId, line.item_id, line.amount],
        );
      }
      for (const line of bag.donations) {
        await client.query(
          `INSERT INTO invoice_donations (invoice_id, need_id, title, beneficiary, amount)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (invoice_id, need_id) DO UPDATE
             SET amount = EXCLUDED.amount, title = EXCLUDED.title, beneficiary = EXCLUDED.beneficiary`,
          [invoiceId, line.need_id, line.title, line.beneficiary, line.amount],
        );
      }
      for (const line of bag.gewerke) {
        await client.query(
          `INSERT INTO invoice_gewerke (invoice_id, gewerk_id, project_title, title, amount)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (invoice_id, gewerk_id) DO UPDATE
             SET amount = EXCLUDED.amount, project_title = EXCLUDED.project_title, title = EXCLUDED.title`,
          [invoiceId, line.gewerk_id, line.project_title, line.title, line.amount],
        );
      }
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export type PaymentMethod = "cash" | "bank_transfer" | "promptpay" | "qr" | "manual";
export const PAYMENT_METHODS: PaymentMethod[] = ["cash", "bank_transfer", "promptpay", "qr", "manual"];

const LINE_SELECT = `
  SELECT il.item_id, il.amount, il.handed_over_at, il.handed_over_by,
         i.title, i.description, i.kind, i.voucher_pdf_path, i.sort_order,
         s.id AS sponsor_id, s.name AS sponsor_name, s.logo_path AS sponsor_logo_path
  FROM invoice_lines il
  JOIN items i ON i.id = il.item_id
  LEFT JOIN sponsors s ON s.id = i.sponsor_id
  WHERE il.invoice_id = $1
  ORDER BY i.sort_order, i.created_at`;

export type InvoiceDonationRow = {
  need_id: string;
  title: string;
  beneficiary: string;
  amount: string | number;
};

export type InvoiceGewerkRow = {
  gewerk_id: string;
  project_title: string;
  title: string;
  amount: string | number;
};

async function donationRows(invoiceId: string): Promise<InvoiceDonationRow[]> {
  const { rows } = await pool.query(
    `SELECT need_id, title, beneficiary, amount FROM invoice_donations WHERE invoice_id = $1 ORDER BY title`,
    [invoiceId],
  );
  return rows as InvoiceDonationRow[];
}

async function gewerkRows(invoiceId: string): Promise<InvoiceGewerkRow[]> {
  const { rows } = await pool.query(
    `SELECT gewerk_id, project_title, title, amount FROM invoice_gewerke WHERE invoice_id = $1 ORDER BY project_title, title`,
    [invoiceId],
  );
  return rows as InvoiceGewerkRow[];
}

export type InvoiceLineRow = {
  item_id: string;
  amount: string | number;
  handed_over_at: Date | null;
  handed_over_by: string | null;
  title: string;
  description: string;
  kind: "voucher" | "physical";
  voucher_pdf_path: string | null;
  sort_order: number;
  sponsor_id: string | null;
  sponsor_name: string | null;
  sponsor_logo_path: string | null;
};

export async function getGuestInvoice(eventId: string, guestId: string) {
  await ensureInvoicesForEvent(eventId);
  const inv = await pool.query(
    `SELECT inv.*, g.name AS guest_name, g.first_name AS guest_first_name, g.surname AS guest_surname,
            g.email AS guest_email, g.phone AS guest_phone, g.guest_no AS guest_no
     FROM invoices inv
     JOIN guests g ON g.id = inv.guest_id
     WHERE inv.event_id = $1 AND inv.guest_id = $2`,
    [eventId, guestId],
  );
  const invoice = inv.rows[0];
  if (!invoice) return null;
  const lines = await pool.query(LINE_SELECT, [invoice.id]);
  return {
    invoice,
    lines: lines.rows as InvoiceLineRow[],
    donations: await donationRows(invoice.id),
    gewerke: await gewerkRows(invoice.id),
  };
}

export async function listEventInvoices(eventId: string) {
  await ensureInvoicesForEvent(eventId);
  const { rows } = await pool.query(
    `SELECT inv.*, g.name AS guest_name, g.first_name AS guest_first_name, g.surname AS guest_surname,
            g.email AS guest_email, g.phone AS guest_phone, g.guest_no AS guest_no
     FROM invoices inv
     JOIN guests g ON g.id = inv.guest_id
     WHERE inv.event_id = $1
     ORDER BY
       CASE inv.status WHEN 'payslip_uploaded' THEN 0 WHEN 'partial' THEN 1 WHEN 'unpaid' THEN 2 ELSE 3 END,
       lower(g.name)`,
    [eventId],
  );
  const result = [];
  for (const invoice of rows) {
    const lines = await pool.query(LINE_SELECT, [invoice.id]);
    result.push({
      invoice,
      lines: lines.rows as InvoiceLineRow[],
      donations: await donationRows(invoice.id),
      gewerke: await gewerkRows(invoice.id),
    });
  }
  return result;
}

async function loadInvoice(invoiceId: string) {
  const { rows } = await pool.query(
    `SELECT inv.*, g.name AS guest_name, g.first_name AS guest_first_name, g.surname AS guest_surname,
            g.email AS guest_email, g.phone AS guest_phone, g.guest_no AS guest_no,
            e.title AS event_title, e.currency
     FROM invoices inv
     JOIN guests g ON g.id = inv.guest_id
     JOIN events e ON e.id = inv.event_id
     WHERE inv.id = $1`,
    [invoiceId],
  );
  if (!rows[0]) throw httpError(404, "Invoice not found");
  return rows[0];
}

/**
 * Payment desk: mark an invoice paid or partially paid with a method and optional note.
 * Cash / manual needs no payslip; bank transfer / PromptPay / QR need the guest's payslip,
 * or the host explicitly confirming they checked the transfer themselves (confirmedWithoutSlip).
 */
export async function markInvoicePaid(
  invoiceId: string,
  opts: {
    status?: "paid" | "partial";
    method: PaymentMethod;
    confirmedWithoutSlip?: boolean;
    paidAmount?: number | null;
    note?: string | null;
    hostEmail?: string;
  },
) {
  const pre = await loadInvoice(invoiceId);
  await assertEventClosed(pre.event_id);
  const targetStatus = opts.status ?? "paid";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM invoices WHERE id = $1 FOR UPDATE", [invoiceId]);
    const invoice = rows[0];
    const total = money(invoice.total);
    const hasNoteInput = opts.note !== undefined;
    const cleanNote = hasNoteInput
      ? String(opts.note ?? "").trim().slice(0, 1000)
      : String(invoice.payment_note ?? "");

    if (invoice.status === "paid") {
      if (hasNoteInput && targetStatus === "paid") {
        await client.query("UPDATE invoices SET payment_note = $2 WHERE id = $1", [invoiceId, cleanNote]);
      }
      await client.query("COMMIT");
      return {
        alreadyPaid: true,
        status: "paid" as const,
        paidAmount: invoice.paid_amount != null ? money(invoice.paid_amount) : total,
        paymentNote: cleanNote,
      };
    }

    if (targetStatus === "partial") {
      let nextPaidAmount: number | null =
        invoice.paid_amount != null ? money(invoice.paid_amount) : null;
      if (opts.paidAmount !== undefined) {
        if (opts.paidAmount === null) {
          nextPaidAmount = null;
        } else {
          const parsedAmt = money(opts.paidAmount);
          if (!(parsedAmt > 0)) {
            await client.query("ROLLBACK");
            throw httpError(400, "Partial payment amount must be greater than 0");
          }
          if (parsedAmt > total + 0.001) {
            await client.query("ROLLBACK");
            throw httpError(400, "Partial payment amount cannot exceed the invoice total");
          }
          nextPaidAmount = parsedAmt;
        }
      }
      await client.query(
        `UPDATE invoices SET status = 'partial',
           payment_method = $2, paid_by = $3,
           paid_amount = $4, payment_note = $5
         WHERE id = $1`,
        [invoiceId, opts.method, opts.hostEmail ?? null, nextPaidAmount, cleanNote],
      );
      await client.query("COMMIT");
      return {
        alreadyPaid: false,
        status: "partial" as const,
        paidAmount: nextPaidAmount,
        paymentNote: cleanNote,
      };
    }

    if (
      opts.method !== "cash" &&
      opts.method !== "manual" &&
      !invoice.payslip_path &&
      !opts.confirmedWithoutSlip
    ) {
      await client.query("ROLLBACK");
      throw httpError(
        409,
        "No payslip uploaded — for bank transfer / PromptPay / QR confirm that you checked the transfer, or choose cash / manual",
      );
    }
    const donationsTotal = money(invoice.donations_total ?? 0);
    const route = donationsTotal > 0 ? await routeForGuest(invoice.event_id, invoice.guest_id) : null;
    await client.query(
      `UPDATE invoices SET status = 'paid', paid_at = COALESCE(paid_at, now()),
         payment_method = $2, paid_by = $3,
         paid_amount = $4, payment_note = $5,
         donation_channel = $6, donation_channel_source = $7
       WHERE id = $1`,
      [
        invoiceId,
        opts.method,
        opts.hostEmail ?? null,
        total,
        cleanNote,
        route?.channel ?? null,
        route?.source ?? null,
      ],
    );
    await client.query(
      `UPDATE project_pledges pl SET payment_status = 'paid'
       FROM gewerke gw
       JOIN projects pr ON pr.id = gw.project_id
       WHERE pl.gewerk_id = gw.id AND pr.event_id = $1 AND pl.guest_id = $2 AND pl.payment_status <> 'void'`,
      [invoice.event_id, invoice.guest_id],
    );
    await client.query("COMMIT");
    return {
      alreadyPaid: false,
      status: "paid" as const,
      paidAmount: total,
      paymentNote: cleanNote,
    };
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch { /* */ }
    throw e;
  } finally {
    client.release();
  }
}

/** Persist or edit the admin payment note on an invoice without changing payment status. */
export async function updateInvoicePaymentNote(invoiceId: string, note: string) {
  await loadInvoice(invoiceId);
  const cleanNote = String(note ?? "").trim().slice(0, 1000);
  await pool.query("UPDATE invoices SET payment_note = $2 WHERE id = $1", [invoiceId, cleanNote]);
  return { paymentNote: cleanNote };
}

export type EmailStatus =
  | "sent"
  | "already_sent"
  | "no_email"
  | "smtp_not_configured"
  | "voucher_pdf_missing"
  | "not_paid";

/**
 * Sends the winner's confirmation email for a paid invoice: voucher items get their PDF
 * attached, physical items say "collect at the desk". Mixed wins & pledges are one email.
 * Not sent (status says why) if the guest has no email, SMTP is missing, or a voucher PDF is missing.
 */
export async function sendWinnerEmail(invoiceId: string, opts: { force?: boolean } = {}) {
  const invoice = await loadInvoice(invoiceId);
  const lines = (await pool.query(LINE_SELECT, [invoiceId])).rows as InvoiceLineRow[];
  const missing = lines.filter((l) => l.kind === "voucher" && !l.voucher_pdf_path).map((l) => l.title);
  const result = (emailStatus: EmailStatus, emailed = 0) => ({ emailStatus, emailed, missingVoucherPdfs: missing });

  if (invoice.status !== "paid") return result("not_paid");
  if (invoice.vouchers_emailed_at && !opts.force) return result("already_sent");
  if (!invoice.guest_email) return result("no_email");
  if (!smtpConfigured()) return result("smtp_not_configured");
  if (missing.length) return result("voucher_pdf_missing");

  const currency = parseCurrency(invoice.currency);
  const donations = await donationRows(invoiceId);
  const gewerke = await gewerkRows(invoiceId);
  const attachments = [];
  for (const line of lines) {
    if (line.kind !== "voucher" || !line.voucher_pdf_path) continue;
    const content = await readDataFile(line.voucher_pdf_path);
    const safe = String(line.title).replace(/[^\w.\-]+/g, "_").slice(0, 80) || "voucher";
    attachments.push({ filename: `${safe}.pdf`, content, contentType: "application/pdf" });
  }
  const physical = lines.filter((l) => l.kind === "physical");
  const itemLines = lines
    .map((l) => {
      const sponsor = l.sponsor_name ? ` (by ${l.sponsor_name})` : "";
      const how = l.kind === "physical" ? "please collect it at the desk" : "voucher PDF attached";
      return `- ${l.title}${sponsor}: ${formatMoney(l.amount, currency)} — ${how}`;
    })
    .join("\n");
  const gewerkText = gewerke
    .map(
      (g) =>
        `- School Building (${g.project_title ? `${g.project_title} · ` : ""}${g.title}): ${formatMoney(g.amount, currency)}`,
    )
    .join("\n");
  const donationText = donations
    .map(
      (d) =>
        `- Donation: ${d.title}${d.beneficiary ? ` (${d.beneficiary})` : ""}: ${formatMoney(d.amount, currency)} — no item delivered`,
    )
    .join("\n");

  const summaryBlocks = [itemLines, gewerkText, donationText].filter(Boolean).join("\n");

  await sendMail({
    to: invoice.guest_email,
    subject: `Payment received — ${invoice.event_title}`,
    text:
      `Hi ${invoice.guest_name},\n\n` +
      `Thank you! We received your payment for "${invoice.event_title}" ` +
      `(total ${formatMoney(invoice.total, currency)}).\n\n` +
      `${summaryBlocks}\n\n` +
      (donations.length || gewerke.length
        ? `Donations & school building pledges support the charity directly (nothing is handed over). This note can support a donation receipt`
          + `${invoice.receipt_name ? ` in the name of ${invoice.receipt_name}` : ""}.\n\n`
        : "") +
      (physical.length
        ? `Please collect your item${physical.length > 1 ? "s" : ""} at the desk — bring this email or your phone.\n\n`
        : "") +
      `— Thai.GER Supporters Bangkok · FlüsterLos\n`,
    attachments,
  });
  await pool.query("UPDATE invoices SET vouchers_emailed_at = now() WHERE id = $1", [invoiceId]);
  return result("sent", attachments.length);
}

/** Mark one won item as handed over (or undo). Only for paid invoices. */
export async function setHandedOver(invoiceId: string, itemId: string, handedOver: boolean, hostEmail?: string) {
  const invoice = await loadInvoice(invoiceId);
  if (invoice.status !== "paid") throw httpError(409, "Mark the invoice paid before handing over");
  const { rows } = await pool.query(
    `UPDATE invoice_lines
     SET handed_over_at = CASE WHEN $3 THEN COALESCE(handed_over_at, now()) ELSE NULL END,
         handed_over_by = CASE WHEN $3 THEN COALESCE(handed_over_by, $4) ELSE NULL END
     WHERE invoice_id = $1 AND item_id = $2
     RETURNING handed_over_at`,
    [invoiceId, itemId, handedOver, hostEmail ?? null],
  );
  if (!rows[0]) throw httpError(404, "Item is not on this invoice");
  return { handedOverAt: rows[0].handed_over_at ? new Date(rows[0].handed_over_at).toISOString() : null };
}
