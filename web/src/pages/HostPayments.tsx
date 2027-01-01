import { FormEvent, useEffect, useState } from "react";
import { API_BASE, api, uploadForm } from "../lib/api";
import { DEFAULT_EVENT_TZ, formatInZone } from "../lib/time";
import { formatAmount, parseCurrency } from "../lib/money";

export type HostSettings = {
  promptpayId: string;
  payeeName: string;
  hasQrImage: boolean;
  defaultTimezone?: string;
  donationThreshold?: number;
  mercyDisplayName?: string;
  mercyInstructions?: string;
  mercyBankDetails?: string;
  mercyPaymentLink?: string;
  mercyReceiptNote?: string;
  mercyHasQr?: boolean;
  wolfgangDisplayName?: string;
  wolfgangPromptpayId?: string;
  wolfgangHasQr?: boolean;
  donationPlaceholders?: {
    example?: boolean;
    label?: string;
    mercyDisplayName?: string;
    mercyInstructions?: string;
    mercyBankDetails?: string;
    mercyPaymentLink?: string;
    mercyReceiptNote?: string;
    wolfgangDisplayName?: string;
    wolfgangPromptpayId?: string;
  };
};

import type { ConfirmPaymentOptions, PaymentMethod } from "../lib/deskText";
export type { ConfirmPaymentOptions, PaymentMethod } from "../lib/deskText";

export const METHOD_LABEL: Record<PaymentMethod, string> = {
  qr: "QR",
  promptpay: "QR / PromptPay",
  cash: "Cash",
  manual: "Cash / Manual",
  bank_transfer: "Bank transfer",
};

import type { DeskStatusFilter, HostInvoice } from "../lib/deskText";
import { deskHandoverText, filterDeskInvoices, missingVoucherPdfs, voucherPdfWarning } from "../lib/deskText";
export type { DeskStatusFilter, EmailStatus, HostInvoice } from "../lib/deskText";
export { afterPaidMessage, deskHandoverText, emailStatusText, filterDeskInvoices, missingVoucherPdfs, voucherPdfWarning } from "../lib/deskText";

export type InvoiceSummary = {
  invoices: number;
  paid: number;
  partial?: number;
  slipsAwaitingReview?: number;
  totalAmount: number;
  paidAmount: number;
  items: number;
  handedOver: number;
};

export async function uploadHostQr(file: File) {
  const form = new FormData();
  form.append("file", file);
  return uploadForm("/api/host/settings/qr", form);
}

export function PaymentSettingsCard(props: {
  promptpayId: string;
  payeeName: string;
  settings: HostSettings | null;
  busy: boolean;
  setPromptpayId: (v: string) => void;
  setPayeeName: (v: string) => void;
  onSave: (e: FormEvent) => void;
  onQrUpload: (file: File) => void;
  /** Shown right under the Save button after a successful save. */
  savedNote?: string | null;
}) {
  const {
    promptpayId,
    payeeName,
    settings,
    busy,
    setPromptpayId,
    setPayeeName,
    onSave,
    onQrUpload,
  } = props;
  return (
    <div className="card">
      <h2>Static QR Code / Payment Settings</h2>
      <p className="muted">
        Upload one static host QR image shown on all consolidated guest invoices. Guests scan it and
        enter their total amount manually with their Participant Reference ID (e.g. FL-042). No dynamic QR or Stripe/card.
      </p>
      <label>
        Static host QR image (shown on guest invoices)
        <input
          type="file"
          accept="image/*"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onQrUpload(f);
          }}
        />
      </label>
      {settings?.hasQrImage ? (
        <p className="muted">
          Static QR on file —{" "}
          <a href={`${API_BASE}/api/host/settings/qr`} target="_blank" rel="noreferrer">
            preview
          </a>
        </p>
      ) : (
        <p className="banner warn">No static QR uploaded yet — guests will be directed to the payment desk.</p>
      )}
      <form className="stack" onSubmit={onSave}>
        <label>
          Payee name (shown above the QR on guest invoices)
          <input value={payeeName} onChange={(e) => setPayeeName(e.target.value)} />
        </label>
        <label>
          Optional PromptPay ID (reference only)
          <input
            value={promptpayId}
            onChange={(e) => setPromptpayId(e.target.value)}
            placeholder="08xxxxxxxx"
          />
        </label>
        <div className="row">
          <button className="button secondary" disabled={busy}>
            Save payment settings
          </button>
          {props.savedNote && (
            <span className="saved-note" role="status">
              {props.savedNote}
            </span>
          )}
        </div>
      </form>
    </div>
  );
}

export function DonationChannelsCard(props: { settings: HostSettings | null; busy: boolean; onSaved: () => void }) {
  const ph = props.settings?.donationPlaceholders;
  const [threshold, setThreshold] = useState(String(props.settings?.donationThreshold ?? 10000));
  const [mercyName, setMercyName] = useState(props.settings?.mercyDisplayName ?? "");
  const [mercyInstructions, setMercyInstructions] = useState(props.settings?.mercyInstructions ?? "");
  const [mercyBank, setMercyBank] = useState(props.settings?.mercyBankDetails ?? "");
  const [mercyLink, setMercyLink] = useState(props.settings?.mercyPaymentLink ?? "");
  const [mercyNote, setMercyNote] = useState(props.settings?.mercyReceiptNote ?? "");
  const [wolfName, setWolfName] = useState(props.settings?.wolfgangDisplayName ?? "");
  const [wolfId, setWolfId] = useState(props.settings?.wolfgangPromptpayId ?? "");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const s = props.settings;
    if (!s) return;
    setThreshold(String(s.donationThreshold ?? 10000));
    setMercyName(s.mercyDisplayName ?? "");
    setMercyInstructions(s.mercyInstructions ?? "");
    setMercyBank(s.mercyBankDetails ?? "");
    setMercyLink(s.mercyPaymentLink ?? "");
    setMercyNote(s.mercyReceiptNote ?? "");
    setWolfName(s.wolfgangDisplayName ?? "");
    setWolfId(s.wolfgangPromptpayId ?? "");
  }, [props.settings]);

  async function onSave(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNote(null);
    const amount = Number(threshold);
    if (!Number.isFinite(amount) || amount <= 0) {
      setError("Enter a threshold above 0.");
      return;
    }
    try {
      await api("/api/host/settings", {
        method: "PUT",
        body: JSON.stringify({
          donationThreshold: amount,
          mercyDisplayName: mercyName,
          mercyInstructions,
          mercyBankDetails: mercyBank,
          mercyPaymentLink: mercyLink,
          mercyReceiptNote: mercyNote,
          wolfgangDisplayName: wolfName,
          wolfgangPromptpayId: wolfId,
        }),
      });
      setNote("Donation channels saved. Fields you leave empty stay empty.");
      props.onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function onQr(channel: "mercy" | "wolfgang", file: File) {
    setError(null);
    const form = new FormData();
    form.append("file", file);
    try {
      await uploadForm(`/api/host/settings/donation-qr/${channel}`, form);
      setNote(channel === "mercy" ? "Mercy Centre QR uploaded." : "Wolfgang QR uploaded.");
      props.onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="card">
      <h2>Donation payment channels</h2>
      <p className="muted">
        Fund-a-Need only. A guest’s donation total at or above the threshold is paid via Mercy Centre
        (they can issue a donation receipt). Below it, via Wolfgang’s QR. Auction lots keep the PromptPay settings above.
        {ph?.label ? ` ${ph.label}.` : ""}
      </p>
      <form className="stack" onSubmit={onSave}>
        <label>
          Threshold (THB). Amounts equal to this go to Mercy Centre.
          <input value={threshold} inputMode="decimal" onChange={(e) => setThreshold(e.target.value)} />
        </label>
        <h3>Mercy Centre</h3>
        <label>
          Display name
          <input value={mercyName} placeholder={ph?.mercyDisplayName} onChange={(e) => setMercyName(e.target.value)} />
        </label>
        <label>
          Instructions
          <textarea value={mercyInstructions} placeholder={ph?.mercyInstructions} rows={2} onChange={(e) => setMercyInstructions(e.target.value)} />
        </label>
        <label>
          Bank account details
          <textarea value={mercyBank} placeholder={ph?.mercyBankDetails} rows={3} onChange={(e) => setMercyBank(e.target.value)} />
        </label>
        <label>
          Payment link
          <input value={mercyLink} placeholder={ph?.mercyPaymentLink} onChange={(e) => setMercyLink(e.target.value)} />
        </label>
        <label>
          Donation receipt note
          <input value={mercyNote} placeholder={ph?.mercyReceiptNote} onChange={(e) => setMercyNote(e.target.value)} />
        </label>
        <h3>Wolfgang’s QR</h3>
        <label>
          Display name
          <input value={wolfName} placeholder={ph?.wolfgangDisplayName} onChange={(e) => setWolfName(e.target.value)} />
        </label>
        <label>
          PromptPay ID (optional — builds a QR for the exact donation total when no image is uploaded)
          <input value={wolfId} placeholder={ph?.wolfgangPromptpayId} onChange={(e) => setWolfId(e.target.value)} />
        </label>
        <button className="button secondary" disabled={props.busy}>Save donation channels</button>
        {note && <p className="saved-note" role="status">{note}</p>}
        {error && <p className="banner warn">{error}</p>}
      </form>
      <label>
        Mercy Centre QR image
        <input type="file" accept="image/*" onChange={(e) => { const f = e.target.files?.[0]; if (f) onQr("mercy", f); }} />
      </label>
      {props.settings?.mercyHasQr && (
        <p className="muted"><a href={`${API_BASE}/api/host/settings/donation-qr/mercy`} target="_blank" rel="noreferrer">Preview Mercy Centre QR</a></p>
      )}
      <label>
        Wolfgang QR image
        <input type="file" accept="image/*" onChange={(e) => { const f = e.target.files?.[0]; if (f) onQr("wolfgang", f); }} />
      </label>
      {props.settings?.wolfgangHasQr && (
        <p className="muted"><a href={`${API_BASE}/api/host/settings/donation-qr/wolfgang`} target="_blank" rel="noreferrer">Preview Wolfgang QR</a></p>
      )}
    </div>
  );
}

function SlipPreviewModal(props: {
  inv: HostInvoice;
  ccy: ReturnType<typeof parseCurrency>;
  busy: boolean;
  onClose: () => void;
  onConfirm: (id: string, opts: ConfirmPaymentOptions) => void;
}) {
  const { inv, ccy, busy, onClose, onConfirm } = props;
  const slipUrl = `${API_BASE}/api/host/invoices/${inv.id}/payslip`;
  const paid = inv.status === "paid";
  const [note, setNote] = useState(inv.paymentNote ?? "");
  const [partialAmt, setPartialAmt] = useState(inv.paidAmount != null ? String(inv.paidAmount) : "");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const parsedPartial = Number(partialAmt.replace(/,/g, ""));
  const partialValue = partialAmt.trim() && Number.isFinite(parsedPartial) && parsedPartial > 0 ? parsedPartial : null;

  return (
    <div
      className="desk-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Payment slip for ${inv.guestName}`}
      onClick={onClose}
    >
      <div className="desk-modal" onClick={(e) => e.stopPropagation()}>
        <div className="row between">
          <div>
            <h3>
              {inv.guestName}
              {inv.participantRef && <span className="pill desk-ref-pill">{inv.participantRef}</span>}
            </h3>
            <p className="muted" style={{ margin: 0 }}>
              <strong>{formatAmount(inv.total, ccy)}</strong>
              {inv.guestEmail ? ` · ${inv.guestEmail}` : ""}
              {inv.guestPhone ? ` · ${inv.guestPhone}` : ""}
            </p>
          </div>
          <button type="button" className="button secondary" onClick={onClose} aria-label="Close preview">
            Close
          </button>
        </div>
        <div className="desk-modal-media">
          {inv.payslipIsPdf ? (
            <iframe title={`Payment slip PDF for ${inv.guestName}`} src={slipUrl} className="desk-modal-pdf" />
          ) : (
            <img src={slipUrl} alt={`Payment slip from ${inv.guestName}`} className="desk-modal-img" />
          )}
        </div>
        {!paid && (
          <div className="desk-modal-controls">
            <input
              type="text"
              className="desk-note-input"
              value={note}
              maxLength={1000}
              placeholder="Note (e.g. partial transfer, ref check, cash split…)"
              onChange={(e) => setNote(e.target.value)}
            />
            <input
              type="text"
              inputMode="decimal"
              className="desk-partial-input"
              value={partialAmt}
              placeholder="Partial amt (optional)"
              onChange={(e) => setPartialAmt(e.target.value)}
            />
          </div>
        )}
        <div className="row between">
          <a className="button secondary" href={slipUrl} target="_blank" rel="noreferrer">
            Open full size ↗
          </a>
          {!paid ? (
            <div className="row">
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => {
                  onConfirm(inv.id, { status: "paid", method: "qr", confirmedWithoutSlip: false, note });
                  onClose();
                }}
              >
                ✓ Paid (QR)
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => {
                  onConfirm(inv.id, {
                    status: "partial",
                    method: "qr",
                    confirmedWithoutSlip: false,
                    paidAmount: partialValue,
                    note,
                  });
                  onClose();
                }}
              >
                ◑ Partial Payment
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => {
                  onConfirm(inv.id, { status: "paid", method: "manual", confirmedWithoutSlip: true, note });
                  onClose();
                }}
              >
                💵 Cash / Manual
              </button>
            </div>
          ) : (
            <span className="pill status-paid">Paid</span>
          )}
        </div>
      </div>
    </div>
  );
}

function InvoiceRow(props: {
  inv: HostInvoice;
  busy: boolean;
  ccy: ReturnType<typeof parseCurrency>;
  tz: string;
  eventCode: string;
  onPreviewSlip: (inv: HostInvoice) => void;
  onConfirm: (id: string, opts: ConfirmPaymentOptions) => void;
  onSaveNote: (id: string, note: string) => void;
  onHandover: (id: string, itemId: string, handedOver: boolean) => Promise<void>;
  onSendEmail: (id: string) => void;
}) {
  const { inv, busy, ccy, tz, eventCode, onPreviewSlip, onConfirm, onSaveNote, onHandover, onSendEmail } = props;
  const [note, setNote] = useState(inv.paymentNote ?? "");
  const [partialAmt, setPartialAmt] = useState(inv.paidAmount != null && inv.status === "partial" ? String(inv.paidAmount) : "");
  const [partialOpen, setPartialOpen] = useState(inv.status === "partial");
  const [partialError, setPartialError] = useState<string | null>(null);
  // Optimistic handover state: the box flips immediately; only that box is disabled while saving.
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setNote(inv.paymentNote ?? "");
    if (inv.status === "partial") {
      setPartialAmt(inv.paidAmount != null ? String(inv.paidAmount) : "");
      setPartialOpen(true);
    }
  }, [inv.id, inv.paymentNote, inv.paidAmount, inv.status]);

  const paid = inv.status === "paid";
  const partial = inv.status === "partial";
  const slipReview = inv.status === "payslip_uploaded";
  const hasVouchers = inv.lines.some((l) => l.kind === "voucher");
  const slipUrl = `${API_BASE}/api/host/invoices/${inv.id}/payslip`;
  const noteDirty = note.trim() !== (inv.paymentNote ?? "").trim();

  // With the optimistic ticks applied, so the hint updates the moment a box is ticked.
  const desk = paid
    ? deskHandoverText({
        ...inv,
        lines: inv.lines.map((l) =>
          l.itemId in optimistic ? { ...l, handedOverAt: optimistic[l.itemId] ? l.handedOverAt ?? "now" : null } : l,
        ),
      })
    : "";
  const pdfWarning = voucherPdfWarning(inv);
  const missingPdfs = missingVoucherPdfs(inv).length;

  async function toggle(itemId: string, next: boolean) {
    setOptimistic((o) => ({ ...o, [itemId]: next }));
    setPending((p) => ({ ...p, [itemId]: true }));
    try {
      await onHandover(inv.id, itemId, next);
    } catch {
      setOptimistic((o) => ({ ...o, [itemId]: !next }));
    } finally {
      setPending((p) => ({ ...p, [itemId]: false }));
      // Server data is reloaded by the parent; drop the override once it is in.
      setOptimistic((o) => {
        const { [itemId]: _drop, ...rest } = o;
        return rest;
      });
    }
  }

  function submitPartial() {
    setPartialError(null);
    const trimmed = partialAmt.trim();
    let parsed: number | null = null;
    if (trimmed) {
      const n = Number(trimmed.replace(/,/g, ""));
      if (!Number.isFinite(n) || n <= 0) {
        setPartialError("Enter a partial amount above 0, or leave blank.");
        return;
      }
      if (n > inv.total + 0.001) {
        setPartialError(`Partial amount cannot exceed ${formatAmount(inv.total, ccy)}.`);
        return;
      }
      parsed = n;
    }
    onConfirm(inv.id, {
      status: "partial",
      method: inv.hasPayslip ? "qr" : "manual",
      confirmedWithoutSlip: true,
      paidAmount: parsed,
      note,
    });
  }

  return (
    <div className={`card nested desk-invoice${slipReview ? " is-slip-review" : ""}${partial ? " is-partial" : ""}`}>
      <div className="desk-hero">
        <strong className="desk-amount">{formatAmount(inv.total, ccy)}</strong>
        {inv.participantRef && <span className="pill desk-ref-pill">{inv.participantRef}</span>}
        <span className={`pill status-${inv.status}`}>
          {paid
            ? `Paid${inv.paymentMethod ? ` · ${METHOD_LABEL[inv.paymentMethod]}` : ""}`
            : partial
              ? `Partial${inv.paidAmount != null ? ` · ${formatAmount(inv.paidAmount, ccy)} paid` : ""}`
              : slipReview
                ? "Slip uploaded — review"
                : "Unpaid"}
        </span>
      </div>
      <p>
        <strong>{inv.guestName}</strong>
        {inv.guestEmail ? ` · ${inv.guestEmail}` : " · no email"}
        {inv.guestPhone ? ` · ${inv.guestPhone}` : ""}
        {" · "}
        <button
          type="button"
          className="link-button"
          onClick={() => navigator.clipboard?.writeText(inv.participantRef || inv.id).catch(() => undefined)}
        >
          Copy ref
        </button>
        {missingPdfs > 0 && (
          <>
            {" "}
            <span className="pill warn" title="Attach the voucher PDF to the item before handing over or emailing">
              {missingPdfs === 1 ? "voucher PDF missing" : `${missingPdfs} voucher PDFs missing`}
            </span>
          </>
        )}
      </p>

      {/* Fast Admin Payment Bar: 1-click slip preview right beside Paid (QR) / Partial / Cash-Manual + Note */}
      <div className="desk-slip-review">
        {inv.hasPayslip && (
          <button
            type="button"
            className="desk-slip-thumb-btn"
            onClick={() => onPreviewSlip(inv)}
            title="Click to inspect full-size payment slip"
          >
            {inv.payslipIsPdf ? (
              <span className="desk-slip-pdf-badge">PDF Slip</span>
            ) : (
              <img
                src={slipUrl}
                alt={`Payment slip thumbnail for ${inv.guestName}`}
                className="desk-slip-thumb"
                loading="lazy"
              />
            )}
            <span className="desk-slip-zoom">1-click slip preview</span>
          </button>
        )}

        <div className="desk-fast-pay">
          <div className="desk-slip-actions">
            {inv.hasPayslip && (
              <button type="button" className="button secondary" onClick={() => onPreviewSlip(inv)}>
                Preview slip
              </button>
            )}
            {!paid && (
              <>
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  onClick={() =>
                    onConfirm(inv.id, {
                      status: "paid",
                      method: "qr",
                      confirmedWithoutSlip: !inv.hasPayslip,
                      note,
                    })
                  }
                >
                  ✓ Paid (QR)
                </button>
                <button
                  type="button"
                  className={`button secondary${partialOpen ? " is-selected" : ""}`}
                  disabled={busy}
                  onClick={() => setPartialOpen((v) => !v)}
                >
                  ◑ Partial Payment
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() =>
                    onConfirm(inv.id, {
                      status: "paid",
                      method: "manual",
                      confirmedWithoutSlip: true,
                      note,
                    })
                  }
                >
                  💵 Cash / Manual
                </button>
              </>
            )}
          </div>

          {!paid && partialOpen && (
            <div className="desk-partial-row">
              <label className="desk-partial-field">
                <span>Paid amount (optional)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={partialAmt}
                  placeholder={`e.g. ${Math.round(inv.total / 2)}`}
                  onChange={(e) => {
                    setPartialAmt(e.target.value);
                    if (partialError) setPartialError(null);
                  }}
                />
              </label>
              <button type="button" className="button" disabled={busy} onClick={submitPartial}>
                Save Partial Payment
              </button>
              {partialError && <span className="error">{partialError}</span>}
            </div>
          )}

          <div className="desk-note-row">
            <label className="desk-note-field">
              <span className="sr-only">Payment note</span>
              <input
                type="text"
                className="desk-note-input"
                value={note}
                maxLength={1000}
                placeholder="Note (e.g. partial transfer, paid cash at table, bank ref…)"
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="button secondary"
              disabled={busy || !noteDirty}
              onClick={() => onSaveNote(inv.id, note)}
            >
              Save note
            </button>
          </div>
        </div>
      </div>

      <ul className="stack">
        {inv.lines.map((l) => {
          const checked = optimistic[l.itemId] ?? Boolean(l.handedOverAt);
          return (
            <li key={l.itemId} className="line-row">
              <label className="line-row" title={paid ? "" : "Mark the invoice paid before handing over"}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!paid || Boolean(pending[l.itemId])}
                  onChange={(e) => toggle(l.itemId, e.target.checked)}
                />
                Handed over
              </label>
              <span>
                {l.title} — {formatAmount(l.amount, ccy)}
                {l.sponsorName ? ` · ${l.sponsorName}` : ""}
              </span>
              <span className={`pill kind-${l.kind}`}>{l.kind === "physical" ? "physical" : "voucher"}</span>
              {l.kind === "voucher" && !l.hasVoucher && <span className="pill">PDF missing</span>}
              {l.kind === "voucher" && l.hasVoucher && (
                <a href={`${API_BASE}/api/host/events/${eventCode}/items/${l.itemId}/voucher`} target="_blank" rel="noreferrer">
                  Voucher PDF
                </a>
              )}
              {l.handedOverAt && checked && <span className="muted">{formatInZone(l.handedOverAt, tz)}</span>}
            </li>
          );
        })}
        {(inv.gewerke ?? []).map((g) => (
          <li key={g.gewerkId} className="line-row">
            <span>
              {g.title} — {formatAmount(g.amount, ccy)}
              {g.projectTitle ? ` · ${g.projectTitle}` : ""}
            </span>
            <span className="pill">school Gewerk</span>
          </li>
        ))}
        {(inv.donations ?? []).map((d) => (
          <li key={d.needId} className="line-row">
            <span>
              {d.title} — {formatAmount(d.amount, ccy)}
              {d.beneficiary ? ` · ${d.beneficiary}` : ""}
            </span>
            <span className="pill">donation</span>
            <span className="muted">no item delivered</span>
          </li>
        ))}
      </ul>
      {((inv.donations?.length ?? 0) > 0 || (inv.gewerke?.length ?? 0) > 0) && (
        <p className="muted">
          {inv.lines.length > 0 && `Lots ${formatAmount(inv.lotsTotal ?? inv.lines.reduce((s, l) => s + l.amount, 0), ccy)}`}
          {inv.lines.length > 0 && (inv.gewerke?.length ?? 0) > 0 ? " · " : ""}
          {(inv.gewerke?.length ?? 0) > 0 &&
            `Gewerke ${formatAmount(inv.gewerkeTotal ?? inv.gewerke!.reduce((s, g) => s + g.amount, 0), ccy)}`}
          {(inv.lines.length > 0 || (inv.gewerke?.length ?? 0) > 0) && (inv.donations?.length ?? 0) > 0 ? " · " : ""}
          {(inv.donations?.length ?? 0) > 0 &&
            `Donations ${formatAmount(inv.donationsTotal ?? inv.donations!.reduce((s, d) => s + d.amount, 0), ccy)}`}
          {inv.donationChannelLabel ? ` · ${inv.donationChannelLabel}` : ""}
          {inv.donationChannelSource === "override" ? " (override)" : ""}
          {inv.receiptName ? ` · receipt name: ${inv.receiptName}` : ""}
        </p>
      )}
      {pdfWarning && <p className="banner warn">{pdfWarning}</p>}
      {desk && <p className="banner">{desk}</p>}
      <div className="row">
        {paid && hasVouchers && inv.guestEmail && (
          <button type="button" className="button secondary" disabled={busy} onClick={() => onSendEmail(inv.id)}>
            {inv.vouchersEmailedAt ? "Resend email" : "Send email"}
          </button>
        )}
        {inv.paidAt && (
          <span className="muted">
            Paid {formatInZone(inv.paidAt, tz)}
            {inv.paidBy ? ` by ${inv.paidBy}` : ""}
          </span>
        )}
        {inv.vouchersEmailedAt && <span className="muted">Emailed {formatInZone(inv.vouchersEmailedAt, tz)}</span>}
      </div>
    </div>
  );
}

export function InvoicesCard(props: {
  invoices: HostInvoice[];
  busy: boolean;
  currency?: string;
  timezone?: string;
  eventCode: string;
  onRefresh: () => void;
  onConfirm: (id: string, opts: ConfirmPaymentOptions) => void;
  onSaveNote: (id: string, note: string) => void;
  onHandover: (id: string, itemId: string, handedOver: boolean) => Promise<void>;
  onSendEmail: (id: string) => void;
}) {
  const { invoices, busy, onRefresh } = props;
  const ccy = parseCurrency(props.currency);
  const tz = props.timezone || DEFAULT_EVENT_TZ;
  const [filter, setFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<DeskStatusFilter>("all");
  const [previewInv, setPreviewInv] = useState<HostInvoice | null>(null);
  const [updatedAt, setUpdatedAt] = useState(() => Date.now());
  useEffect(() => {
    setUpdatedAt(Date.now());
  }, [invoices]);

  const slipReviewCount = invoices.filter((i) => i.status === "payslip_uploaded").length;
  const partialCount = invoices.filter((i) => i.status === "partial").length;
  const unpaidCount = invoices.filter((i) => i.status === "unpaid").length;
  const paidCount = invoices.filter((i) => i.status === "paid").length;
  const shown = filterDeskInvoices(invoices, statusFilter, filter);

  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h2>Payment desk</h2>
          <p className="muted desk-updated">Updated {formatInZone(updatedAt, tz)}</p>
        </div>
        <button type="button" className="button secondary" onClick={onRefresh} disabled={busy}>
          Refresh
        </button>
      </div>
      <p className="muted">
        One combined invoice per guest (won auction lots + school building Gewerke + donations).
        Inspect uploaded slips right beside Paid (QR), Partial Payment, and Cash / Manual actions.
      </p>
      {slipReviewCount > 0 && statusFilter !== "slip_review" && (
        <div className="banner desk-slip-alert">
          <span>
            <strong>{slipReviewCount}</strong>{" "}
            {slipReviewCount === 1 ? "payment slip uploaded — awaiting review" : "payment slips uploaded — awaiting review"}
          </span>
          <button type="button" className="button" onClick={() => setStatusFilter("slip_review")}>
            Review slips ({slipReviewCount})
          </button>
        </div>
      )}
      {invoices.length > 0 && (
        <>
          <div className="desk-filter-bar" role="tablist" aria-label="Filter invoices by status">
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === "all"}
              className={`desk-filter-btn${statusFilter === "all" ? " is-active" : ""}`}
              onClick={() => setStatusFilter("all")}
            >
              All ({invoices.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === "slip_review"}
              className={`desk-filter-btn is-review${statusFilter === "slip_review" ? " is-active" : ""}${slipReviewCount > 0 ? " has-pending" : ""}`}
              onClick={() => setStatusFilter("slip_review")}
            >
              Slip uploaded — review ({slipReviewCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === "partial"}
              className={`desk-filter-btn${statusFilter === "partial" ? " is-active" : ""}`}
              onClick={() => setStatusFilter("partial")}
            >
              Partial ({partialCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === "unpaid"}
              className={`desk-filter-btn${statusFilter === "unpaid" ? " is-active" : ""}`}
              onClick={() => setStatusFilter("unpaid")}
            >
              Unpaid ({unpaidCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === "paid"}
              className={`desk-filter-btn${statusFilter === "paid" ? " is-active" : ""}`}
              onClick={() => setStatusFilter("paid")}
            >
              Paid ({paidCount})
            </button>
          </div>
          <label>
            Find guest
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Name, ref (FL-042), email, phone or note" />
          </label>
        </>
      )}
      {invoices.length === 0 && <p className="muted">No invoices yet (created when the auction closes).</p>}
      {invoices.length > 0 && shown.length === 0 && (
        <p className="muted">No invoices match this filter.</p>
      )}
      {shown.map((inv) => (
        <InvoiceRow
          key={inv.id}
          inv={inv}
          busy={busy}
          ccy={ccy}
          tz={tz}
          eventCode={props.eventCode}
          onPreviewSlip={setPreviewInv}
          onConfirm={props.onConfirm}
          onSaveNote={props.onSaveNote}
          onHandover={props.onHandover}
          onSendEmail={props.onSendEmail}
        />
      ))}
      {previewInv && (
        <SlipPreviewModal
          inv={previewInv}
          ccy={ccy}
          busy={busy}
          onClose={() => setPreviewInv(null)}
          onConfirm={props.onConfirm}
        />
      )}
    </div>
  );
}

export function EventStatusSummary(props: { code: string; summary: InvoiceSummary | null; currency?: string }) {
  const ccy = parseCurrency(props.currency);
  const s = props.summary;
  // Host notes may contain personal data: off by default, so a shared export doesn't leak names.
  const [includeNotes, setIncludeNotes] = useState(false);
  const notesQuery = includeNotes ? "?notes=1" : "";
  return (
    <div className="stack">
      {s ? (
        <div className="status-summary">
          <span><strong>{s.paid}/{s.invoices}</strong> invoices paid</span>
          {(s.slipsAwaitingReview ?? 0) > 0 && (
            <span className="pill status-payslip_uploaded">
              {s.slipsAwaitingReview} slip{s.slipsAwaitingReview === 1 ? "" : "s"} awaiting review
            </span>
          )}
          <span><strong>{formatAmount(s.paidAmount, ccy)}</strong> of {formatAmount(s.totalAmount, ccy)} collected</span>
          <span><strong>{s.handedOver}/{s.items}</strong> items handed over</span>
        </div>
      ) : (
        <p className="muted">Payment and handover status appears when the auction closes.</p>
      )}
      <p className="row export-row">
        <span className="muted">Results export:</span>
        <a href={`${API_BASE}/api/host/events/${props.code}/results.xlsx${notesQuery}`}>Excel (.xlsx)</a>
        <a href={`${API_BASE}/api/host/events/${props.code}/results.csv${notesQuery}`}>CSV</a>
        <label className="inline-check" title="Host-only notes can contain names (e.g. “Organized by …”). Leave off for exports you share.">
          <input type="checkbox" checked={includeNotes} onChange={(e) => setIncludeNotes(e.target.checked)} /> Include host notes
        </label>
      </p>
    </div>
  );
}
