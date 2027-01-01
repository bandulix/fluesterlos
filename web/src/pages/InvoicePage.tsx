import { ChangeEvent, FormEvent, useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, assetUrl, getGuestToken, uploadForm } from "../lib/api";
import type { ItemKind, Sponsor } from "../lib/api";
import { formatAmount, parseCurrency } from "../lib/money";
import { formatParticipantRef } from "../lib/myTotal";
import { saveImage } from "../lib/saveImage";
import { listTitles } from "../lib/listTitles";
import { formatInZone } from "../lib/time";
import { t } from "../i18n";
import { LangSwitch } from "../guest/LangSwitch";
import { brand } from "../brand";
import { BrandMark } from "../components/BrandMark";
import { BrandFooter } from "../components/BrandFooter";
import { Toast, ToastMessage } from "../components/Toast";
import "../guest/guest.css";

/** The API placeholder, shown in the guest's language. A host-written note stays as entered. */
const MERCY_RECEIPT_PLACEHOLDER = "A donation receipt is issued by Mercy Centre.";

function receiptCopy(note: string): string {
  return note === MERCY_RECEIPT_PLACEHOLDER ? t("inv.mercyReceipt") : note;
}

function payMethodLabel(method: string | null | undefined, hasStaticQr: boolean): string {
  if (method === "cash") return t("inv.cash");
  if (method === "manual") return t("inv.manual");
  if (method === "bank_transfer") return t("inv.bank");
  if (method === "qr") return t("inv.qr");
  if (method === "promptpay") return t("inv.promptpay");
  if (hasStaticQr) return t("inv.qr");
  return t("inv.deskPay");
}

type InvoiceResponse = {
  event: { id: string; code: string; title: string; status: string; currency?: string };
  invoice: null | {
    id: string;
    participantRef?: string;
    total: number;
    paidAmount?: number | null;
    paymentNote?: string;
    status: "unpaid" | "payslip_uploaded" | "partial" | "paid";
    hasPayslip: boolean;
    paidAt: string | null;
    lotsTotal?: number;
    gewerkeTotal?: number;
    donationsTotal?: number;
    donationPayment?: {
      channel: "mercy" | "wolfgang";
      source: "threshold" | "override";
      threshold: number;
      donationsTotal: number;
      displayName: string;
      instructions: string;
      bankDetails: string;
      paymentLink: string | null;
      receiptNote: string;
      needsReceipt: boolean;
      hasQrImage: boolean;
      qrImageUrl: string | null;
      promptpayPayload: string | null;
      detailsMissing: boolean;
    } | null;
    receiptName?: string | null;
    lines: Array<{
      itemId: string;
      title: string;
      description: string;
      amount: number;
      kind: ItemKind;
      sponsor: Sponsor | null;
      handedOverAt: string | null;
    }>;
    gewerke?: Array<{
      gewerkId: string;
      projectTitle: string;
      title: string;
      amount: number;
      kind: "gewerk";
    }>;
    donations?: Array<{
      needId: string;
      title: string;
      beneficiary: string;
      amount: number;
      kind: "donation";
    }>;
    paymentMethod: string | null;
    vouchersEmailedAt: string | null;
  };
  guest?: { email: string | null; needsEmail: boolean; hasPhysical: boolean };
  message?: string;
  payment?: {
    payeeName: string;
    promptpayId?: string;
    promptpayPayload?: string | null;
    staticQrOnly?: boolean;
    participantRef?: string;
    hasHostQrImage: boolean;
    hostQrImageUrl: string | null;
  };
};

const emailLaterKey = (code: string) => `fl_email_later_${code.toLowerCase()}`;

export function InvoicePage() {
  const { code = "" } = useParams();
  const nav = useNavigate();
  const token = getGuestToken(code);
  const [data, setData] = useState<InvoiceResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [uploading, setUploading] = useState(false);
  const [savingEmail, setSavingEmail] = useState(false);
  const [email, setEmail] = useState("");
  const [editingEmail, setEditingEmail] = useState(false);
  const [emailLater, setEmailLater] = useState(() => sessionStorage.getItem(emailLaterKey(code)) === "1");
  const [receiptName, setReceiptName] = useState("");
  const [savingReceipt, setSavingReceipt] = useState(false);
  const clearToast = useCallback(() => setToast(null), []);
  const say = (text: string) => setToast({ id: Date.now(), text });

  const load = useCallback(async () => {
    const res = await api<InvoiceResponse>(`/api/events/${code}/invoice`, {}, token);
    setData(res);
    setEmail((prev) => prev || res.guest?.email || "");
    setReceiptName((prev) => prev || res.invoice?.receiptName || "");
  }, [code, token]);

  useEffect(() => {
    if (!token) {
      nav(`/e/${code}`, { replace: true });
      return;
    }
    load().catch((err) => setError((err as Error).message));
  }, [token, code, nav, load]);

  async function onPayslip(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      await uploadForm(`/api/events/${code}/invoice/payslip`, form, token);
      say(t("inv.slipUploaded"));
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
    }
  }

  async function onEmail(e: FormEvent) {
    e.preventDefault();
    setSavingEmail(true);
    setError(null);
    try {
      await api(`/api/events/${code}/me/email`, { method: "PUT", body: JSON.stringify({ email }) }, token);
      say(t("inv.emailSaved", { email }));
      setEditingEmail(false);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingEmail(false);
    }
  }

  async function onReceipt(e: FormEvent) {
    e.preventDefault();
    setSavingReceipt(true);
    setError(null);
    try {
      await api(`/api/events/${code}/me/receipt-name`, { method: "PUT", body: JSON.stringify({ name: receiptName }) }, token);
      if (email.trim()) {
        await api(`/api/events/${code}/me/email`, { method: "PUT", body: JSON.stringify({ email }) }, token);
      }
      say(t("inv.receiptSaved", { name: receiptName.trim() }));
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingReceipt(false);
    }
  }

  async function onSaveQr(src: string | null | undefined) {
    if (!src) return;
    try {
      await saveImage(src, `payment-qr-${code}.png`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function onCopyRef(refId: string) {
    navigator.clipboard?.writeText(refId).then(
      () => say(t("inv.refCopied", { ref: refId })),
      () => undefined,
    );
  }

  if (!data && !error) {
    return (
      <section className="g-page">
        <p className="g-loading" role="status">{t("app.loading")}</p>
      </section>
    );
  }
  if (!data) {
    return (
      <section className="g-page">
        <p className="g-error" role="alert">{error}</p>
      </section>
    );
  }

  const inv = data.invoice;
  const pay = data.payment;
  const ccy = parseCurrency(data.event.currency);
  const fmt = (n: number) => formatAmount(n, ccy);
  const hostQrSrc = pay?.hasHostQrImage ? assetUrl(pay.hostQrImageUrl) : undefined;
  const participantRef = inv ? (inv.participantRef || pay?.participantRef || formatParticipantRef(null, inv.id)) : "";
  const hasVoucher = Boolean(inv?.lines.some((l) => l.kind === "voucher"));
  const paid = inv?.status === "paid";
  const partial = inv?.status === "partial";
  const remainingDue =
    inv && partial && inv.paidAmount != null
      ? Math.max(0, Math.round((inv.total - inv.paidAmount) * 100) / 100)
      : inv?.total ?? 0;
  const knownEmail = data.guest?.email ?? null;
  const toCollect = (inv?.lines ?? []).filter((l) => l.kind === "physical" && !l.handedOverAt).map((l) => l.title);
  // Voucher winners without an email: ask first (above payment) so it isn't missed — skippable.
  const emailFirst = hasVoucher && !knownEmail && !emailLater && !inv?.vouchersEmailedAt;

  const emailCard = hasVoucher && (
    <div className={`g-card${emailFirst ? " g-card-ask" : ""}`}>
      <h2>{t("inv.emailTitle")}</h2>
      {knownEmail && !editingEmail ? (
        <p className="g-email-row">
          <span>
            ✉ {inv?.vouchersEmailedAt ? t("inv.emailSent", { email: knownEmail }) : t("inv.emailSaved", { email: knownEmail })}
          </span>
          {!inv?.vouchersEmailedAt && (
            <button type="button" className="g-link" onClick={() => setEditingEmail(true)}>
              {t("inv.emailChange")}
            </button>
          )}
        </p>
      ) : (
        <form className="g-email-form" onSubmit={onEmail}>
          <p className="g-muted">{t("inv.emailHint")}</p>
          <label className="sr-only" htmlFor="g-email">{t("inv.emailLabel")}</label>
          <input
            id="g-email"
            className="g-big-input"
            type="email"
            inputMode="email"
            autoComplete="email"
            enterKeyHint="done"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <button className="g-primary" disabled={savingEmail}>
            {t("inv.emailSave")}
          </button>
          {emailFirst && (
            <button
              type="button"
              className="g-link g-later"
              onClick={() => {
                sessionStorage.setItem(emailLaterKey(code), "1");
                setEmailLater(true);
              }}
            >
              {t("inv.emailLater")}
            </button>
          )}
        </form>
      )}
    </div>
  );

  return (
    <section className={`g-page g-invoice${toast ? " has-toast" : ""}`}>
      <header className="g-header">
        <div className="g-header-main">
          <Link to={`/e/${code}/bid`} className="g-back" aria-label={t("inv.back")}>
            ‹
          </Link>
          <a
            href={brand.siteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="g-header-brand"
            aria-label={t("brand.homeAria")}
          >
            <BrandMark />
          </a>
          <h1 className="g-title">{data.event.title}</h1>
        </div>
        <div className="g-header-org">
          <span>{brand.name}</span>
          <a href={brand.siteUrl} target="_blank" rel="noopener noreferrer">
            {brand.siteHost} ↗
          </a>
        </div>
        <LangSwitch />
      </header>

      <div className="g-content">
        {!inv && <p className="g-info">{data.message || t("inv.nothing")}</p>}

        {inv && (
          <>
            <div className={`g-total-card is-${inv.status}`}>
              {inv.paidAt && (
                <p className="g-receipt-date">{formatInZone(inv.paidAt, Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")}</p>
              )}
              <span className="g-price-label">{paid ? t("inv.title") : t("inv.total")}</span>
              <strong className="g-total">{fmt(inv.total)}</strong>
              <span className={`g-pay-status is-${inv.status}`}>
                {paid
                  ? `✓ ${t("inv.statusPaid")}`
                  : partial
                    ? t("inv.statusPartial")
                    : inv.status === "payslip_uploaded"
                      ? t("inv.statusSlip")
                      : t("inv.statusUnpaid")}
              </span>
              {partial && inv.paidAmount != null && (
                <p className="g-muted g-small">
                  {t("inv.partialSummary", {
                    paid: fmt(inv.paidAmount),
                    total: fmt(inv.total),
                    remaining: fmt(remainingDue),
                  })}
                </p>
              )}
              {(() => {
                const hasLots = inv.lines.length > 0;
                const hasGewerke = (inv.gewerke?.length ?? 0) > 0;
                const hasDonations = (inv.donations?.length ?? 0) > 0;
                const sectionsCount = Number(hasLots) + Number(hasGewerke) + Number(hasDonations);
                const multiSection = sectionsCount > 1;
                return (
                  <>
                    {hasLots && (
                      <>
                        {multiSection && <h2 className="g-receipt-h">{t("inv.lots")}</h2>}
                        <ul className="g-lines">
                          {inv.lines.map((l) => (
                            <li key={l.itemId}>
                              <span>
                                {l.title}
                                <small>
                                  {l.kind === "physical" ? t("bid.physical") : t("bid.voucher")}
                                  {l.handedOverAt ? ` · ${t("inv.handedOver")}` : ""}
                                </small>
                              </span>
                              <strong>{fmt(l.amount)}</strong>
                            </li>
                          ))}
                        </ul>
                        {multiSection && (
                          <div className="g-subtotal">
                            <span>{t("inv.lotsSub")}</span>
                            <strong>{fmt(inv.lotsTotal ?? inv.lines.reduce((s, l) => s + l.amount, 0))}</strong>
                          </div>
                        )}
                      </>
                    )}
                    {hasGewerke && (
                      <>
                        <h2 className="g-receipt-h">{t("inv.gewerke")}</h2>
                        <ul className="g-lines">
                          {inv.gewerke!.map((g) => (
                            <li key={g.gewerkId}>
                              <span>
                                {g.title}
                                <small>
                                  {t("inv.gewerkNote")}
                                  {g.projectTitle ? ` · ${g.projectTitle}` : ""}
                                </small>
                              </span>
                              <strong>{fmt(g.amount)}</strong>
                            </li>
                          ))}
                        </ul>
                        {multiSection && (
                          <div className="g-subtotal">
                            <span>{t("inv.gewerkeSub")}</span>
                            <strong>{fmt(inv.gewerkeTotal ?? inv.gewerke!.reduce((s, g) => s + g.amount, 0))}</strong>
                          </div>
                        )}
                      </>
                    )}
                    {hasDonations && (
                      <>
                        <h2 className="g-receipt-h">{t("inv.donations")}</h2>
                        <p className="g-muted g-small">{t("inv.receiptHint")}</p>
                        <ul className="g-lines">
                          {inv.donations!.map((d) => (
                            <li key={d.needId}>
                              <span>
                                {d.title}
                                <small>
                                  {t("inv.donationNote")}
                                  {d.beneficiary ? ` · ${d.beneficiary}` : ""}
                                </small>
                              </span>
                              <strong>{fmt(d.amount)}</strong>
                            </li>
                          ))}
                        </ul>
                        {multiSection && (
                          <div className="g-subtotal">
                            <span>{t("inv.donationsSub")}</span>
                            <strong>{fmt(inv.donationsTotal ?? inv.donations!.reduce((s, d) => s + d.amount, 0))}</strong>
                          </div>
                        )}
                      </>
                    )}
                    <div className="g-due">
                      <span>{multiSection ? t("inv.grand") : paid ? t("inv.paid") : t("inv.due")}</span>
                      <strong>{fmt(inv.total)}</strong>
                    </div>
                  </>
                );
              })()}
            </div>
            <div className="g-pay-method">
              <span className="g-price-label">{t("inv.method")}</span>
              <strong>{payMethodLabel(inv.paymentMethod, Boolean(hostQrSrc))}</strong>
            </div>

            {emailFirst && emailCard}

            {!paid && inv.total > 0 && (
              <div className="g-card g-pay" id="pay">
                <h2>{t("inv.staticQrTitle")}</h2>
                {pay?.payeeName && <p className="g-muted">{t("inv.payee", { name: pay.payeeName })}</p>}

                <div className={`g-static-qr-layout${hostQrSrc ? "" : " is-no-qr"}`}>
                  {hostQrSrc ? (
                    <div className="g-static-qr-media">
                      <img className="g-qr" src={hostQrSrc} alt={t("inv.staticQrTitle")} />
                      <button type="button" className="g-secondary" onClick={() => onSaveQr(hostQrSrc)}>
                        ⬇ {t("inv.saveQr")}
                      </button>
                      <p className="g-muted g-small g-center">{t("inv.saveQrHint")}</p>
                    </div>
                  ) : (
                    <p className="g-info" role="status">
                      {t("inv.noStaticQr", { ref: participantRef, amount: fmt(remainingDue) })}
                    </p>
                  )}

                  <div className="g-static-qr-details">
                    <div className="g-static-qr-box">
                      <span className="g-price-label">{t("inv.total")}</span>
                      <strong className="g-static-qr-amount">{fmt(remainingDue)}</strong>
                    </div>
                    <div className="g-static-qr-box">
                      <span className="g-price-label">{t("inv.participantRef")}</span>
                      <div className="g-ref-row">
                        <strong className="g-static-qr-ref">{participantRef}</strong>
                        <button
                          type="button"
                          className="g-btn-small"
                          onClick={() => onCopyRef(participantRef)}
                        >
                          {t("inv.copyRef")}
                        </button>
                      </div>
                    </div>
                    <p className="g-manual-note" role="note">
                      {t("inv.manualAmountNote", { amount: fmt(remainingDue), ref: participantRef })}
                    </p>
                    {hostQrSrc && <p className="g-muted g-small">{t("inv.orDesk")}</p>}
                  </div>
                </div>

                <h2 className="g-slip-title">{t("inv.slipTitle")}</h2>
                <label className={`g-primary g-upload${uploading ? " is-busy" : ""}`}>
                  <input type="file" accept="image/*,application/pdf" className="sr-only" onChange={onPayslip} disabled={uploading} />
                  📷 {uploading ? t("inv.slipUploading") : inv.hasPayslip ? t("inv.slipReplace") : t("inv.slipButton")}
                </label>
              </div>
            )}

            {inv.donationPayment && inv.donationPayment.needsReceipt && (
              <section className="g-card g-donate-pay">
                <h2>{t("inv.receiptLabel")}</h2>
                {inv.donationPayment.receiptNote && <p>{receiptCopy(inv.donationPayment.receiptNote)}</p>}
                <form className="g-card-ask" onSubmit={onReceipt}>
                  <p className="g-muted">{t("inv.receiptHint")}</p>
                  <label className="sr-only" htmlFor="g-receipt">{t("inv.receiptLabel")}</label>
                  <input
                    id="g-receipt"
                    className="g-big-input"
                    value={receiptName}
                    onChange={(e) => setReceiptName(e.target.value)}
                    placeholder={t("inv.receiptPlaceholder")}
                    maxLength={200}
                  />
                  <label className="g-field-label" htmlFor="g-receipt-email">{t("inv.receiptEmail")}</label>
                  <input
                    id="g-receipt-email"
                    className="g-big-input"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.org"
                    maxLength={200}
                  />
                  <button className="g-primary" disabled={savingReceipt}>{t("inv.receiptSaveBoth")}</button>
                  {inv.receiptName && <p className="g-ok">{t("inv.receiptSaved", { name: inv.receiptName })}</p>}
                </form>
              </section>
            )}

            {!emailFirst && emailCard}

            {toCollect.length > 0 && <p className="g-info">🎁 {t("inv.collectItems", { items: listTitles(toCollect) })}</p>}
          </>
        )}
        {error && <p className="g-error" role="alert">{error}</p>}
        <BrandFooter variant="guest" />
      </div>
      {inv && !paid && (
        <a className="g-pay-sticky" href="#pay">{t("inv.payCta", { amount: fmt(inv.total) })}</a>
      )}
      <Toast toast={toast} onDone={clearToast} ms={2600} />
    </section>
  );
}
