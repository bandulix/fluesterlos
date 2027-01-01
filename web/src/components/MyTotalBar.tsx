import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { GuestMe, LivePayload } from "../lib/api";
import type { EventStatus } from "../lib/bidLogic";
import { formatAmount, type Currency } from "../lib/money";
import {
  computeMyTotalSummary,
  type OverviewBadgeStatus,
  type OverviewItemKind,
} from "../lib/myTotal";
import { t } from "../i18n";
import { useBottomBarSpace } from "../guest/useBottomBarSpace";

function badgeLabel(status: OverviewBadgeStatus): string {
  switch (status) {
    case "leading":
      return t("totalBar.statusLeading");
    case "outbid":
      return t("totalBar.statusOutbid");
    case "won":
      return t("totalBar.statusWon");
    case "pledged":
      return t("totalBar.statusPledged");
  }
}

function kindLabel(kind: OverviewItemKind): string {
  switch (kind) {
    case "auction":
      return t("totalBar.kindAuction");
    case "gewerk":
      return t("totalBar.kindGewerk");
    case "need":
      return t("totalBar.kindNeed");
  }
}

export type MyTotalBarProps = {
  live: Pick<LivePayload, "items" | "projects" | "needs">;
  me: GuestMe;
  ccy: Currency;
  eventStatus: EventStatus;
  invoiceHref?: string;
  /** Optional local Gewerke pledge map (keeps ProjectsPage instant after a new pledge). */
  overrideProjectPledges?: Record<string, number>;
  /**
   * When rendered inside a shared `.g-bottom-stack` alongside BidBar or the pledge dock,
   * set `stacked={true}` so the parent stack controls fixed positioning & bottom clearance.
   */
  stacked?: boolean;
};

/**
 * Shared mobile-first "My Total" / "Mein Gesamtbetrag" sticky bottom bar.
 * Shows Fixed Pledges (Typ B), Leading Bids (Typ A), and Current Total (Typ B + leading Typ A).
 * Tapping opens the "My Overview" / "Meine Übersicht" drawer with status badges per item.
 */
export function MyTotalBar({
  live,
  me,
  ccy,
  eventStatus,
  invoiceHref,
  overrideProjectPledges,
  stacked = false,
}: MyTotalBarProps) {
  const [open, setOpen] = useState(false);
  const barRef = useBottomBarSpace<HTMLDivElement>();
  const summary = computeMyTotalSummary(live, me, eventStatus, overrideProjectPledges);
  const fmt = (n: number) => formatAmount(n, ccy);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <div
        ref={stacked ? undefined : barRef}
        className={`g-totalbar-wrap${stacked ? " is-stacked" : ""}`}
      >
        <button
          type="button"
          className="g-totalbar"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          <div className="g-totalbar-split">
            <span className="g-totalbar-metric">
              <small>{t("totalBar.pledges")}</small>
              <strong>{fmt(summary.fixedPledgesTotal)}</strong>
            </span>
            <span className="g-totalbar-metric">
              <small>{t("totalBar.leading")}</small>
              <strong>{fmt(summary.leadingBidsTotal)}</strong>
            </span>
          </div>
          <div className="g-totalbar-total">
            <small>{t("totalBar.label")}</small>
            <strong>{fmt(summary.currentTotal)}</strong>
          </div>
          <span className="g-totalbar-chevron" aria-hidden="true">▲</span>
        </button>
      </div>

      {open && (
        <div
          className="g-sheet-back"
          role="dialog"
          aria-modal="true"
          aria-labelledby="my-overview-title"
          onClick={() => setOpen(false)}
        >
          <div className="g-sheet g-overview-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="g-sheet-bar">
              <h2 id="my-overview-title">{t("totalBar.openOverview")}</h2>
              <button
                type="button"
                className="g-sheet-x"
                aria-label={t("install.dismiss")}
                onClick={() => setOpen(false)}
              >
                ×
              </button>
            </div>

            <div className="g-overview-totals">
              <div>
                <span>{t("totalBar.pledges")}</span>
                <strong>{fmt(summary.fixedPledgesTotal)}</strong>
              </div>
              <div>
                <span>{t("totalBar.leading")}</span>
                <strong>{fmt(summary.leadingBidsTotal)}</strong>
              </div>
              <div className="is-grand">
                <span>{t("totalBar.total")}</span>
                <strong>{fmt(summary.currentTotal)}</strong>
              </div>
            </div>

            <p className="g-muted g-small">{t("totalBar.overviewSub")}</p>
            <p className="g-checkout-note g-small">{t("checkout.earlyNote")}</p>

            {summary.items.length === 0 ? (
              <p className="g-empty">{t("totalBar.empty")}</p>
            ) : (
              <ul className="g-overview-list">
                {summary.items.map((item) => (
                  <li key={item.id} className={`g-overview-row is-${item.status}`}>
                    <div className="g-overview-info">
                      <div className="g-overview-top">
                        <span className={`g-overview-badge is-${item.status}`}>
                          {badgeLabel(item.status)}
                        </span>
                        <span className="g-overview-kind">{kindLabel(item.kind)}</span>
                      </div>
                      <strong className="g-overview-title">{item.title}</strong>
                      {item.subtitle && <span className="g-muted g-small">{item.subtitle}</span>}
                    </div>
                    <strong className={`g-overview-amount${item.countedInTotal ? "" : " is-excluded"}`}>
                      {fmt(item.amount)}
                    </strong>
                  </li>
                ))}
              </ul>
            )}

            {eventStatus === "closed" && invoiceHref && summary.currentTotal > 0 && (
              <div className="g-sheet-actions">
                <Link to={invoiceHref} className="g-primary" onClick={() => setOpen(false)}>
                  {t("totalBar.goInvoice")}
                </Link>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
