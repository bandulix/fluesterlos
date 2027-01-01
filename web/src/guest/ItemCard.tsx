import { memo } from "react";
import { assetUrl, LiveItem } from "../lib/api";
import { Currency, formatAmount } from "../lib/money";
import { canStepDown, canStepUp, effectiveAmount, formatRemaining, ItemStatus, lotFace, minNextBid, quickBidChips } from "../lib/bidLogic";
import { relativeAgo, ringState } from "../lib/p2";
import { dedupeDescription } from "../lib/text";
import { plural, t } from "../i18n";

export type ItemCardProps = {
  item: LiveItem;
  ccy: Currency;
  status: ItemStatus;
  eventStatus: "scheduled" | "open" | "closed";
  chosen: number | undefined;
  busy: boolean;
  retrying?: boolean;
  highlight: boolean;
  onStep: (itemId: string, dir: 1 | -1) => void;
  onBid: (item: LiveItem, amount: number) => void;
  /** Thin strip under the stepper when the last bid was too low. */
  notice?: string | null;
  /** "3m ago" for the current leader, when a recent bid is known. */
  leadAgo?: string | null;
  /** Server-synced epoch ms for relative timestamps in inline bid history. */
  now?: number;
  /** Ring for the whole night. The last five minutes turn red. */
  remainingMs?: number;
  totalMs?: number;
  watching?: boolean;
  myMax?: number | null;
  onWatch?: () => void;
  onOpenHistory?: () => void;
  onEditMax?: () => void;
  onCancelMax?: () => void;
};

function formatBidAgo(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  const ago = relativeAgo(s);
  return t(ago.key, ago.n != null ? { n: ago.n } : undefined);
}

function TimerRing({ remainingMs, totalMs }: { remainingMs: number; totalMs: number }) {
  const { fraction, urgent } = ringState(remainingMs, totalMs);
  const r = 16;
  const c = 2 * Math.PI * r;
  return (
    <span className={`g-ring${urgent ? " is-urgent" : " is-quiet"}`} aria-hidden="true">
      <svg width="48" height="48" viewBox="0 0 40 40">
        <circle className="g-ring-track" cx="20" cy="20" r={r} />
        <circle className="g-ring-value" cx="20" cy="20" r={r} strokeDasharray={c} strokeDashoffset={c * (1 - fraction)} />
      </svg>
      <span>{formatRemaining(remainingMs)}</span>
    </span>
  );
}

function ItemCardImpl({
  item: it, ccy, status, eventStatus, chosen, busy, retrying, highlight, onStep, onBid, notice, leadAgo, now,
  remainingMs, totalMs, watching, myMax, onWatch, onOpenHistory, onEditMax, onCancelMax,
}: ItemCardProps) {
  const auctionClosed = eventStatus === "closed";
  const lotClosed = Boolean(it.closed);
  const open = eventStatus === "open" && !lotClosed;
  const closed = auctionClosed;
  const amount = effectiveAmount(chosen, it);
  const fmt = (n: number) => formatAmount(n, ccy);
  const face = lotFace({ auctionClosed, lotClosed, sold: false, bidCount: it.bidCount, status });
  const shownStatus = face.tone;
  const description = dedupeDescription(it.title, it.description);
  const titleId = `item-${it.id}-title`;
  const history = it.bidHistory ?? [];
  const previewHistory = history.slice(0, 4);

  return (
    <article
      id={`item-${it.id}`}
      className={`g-item${shownStatus ? ` is-${shownStatus}` : ""}${highlight ? " is-flash" : ""}${closed && !status ? " is-done" : ""}`}
      aria-labelledby={titleId}
    >
      <div className="g-item-media">
        {it.photoUrl ? (
          <img src={assetUrl(it.photoUrl)} alt="" loading="lazy" decoding="async" />
        ) : (
          <div className="g-item-placeholder" aria-hidden="true">🎁</div>
        )}
        {face.badge && (
          <span className={`g-status g-status-${shownStatus}`} role="status">
            {face.icon}
            {t(face.badge)}
          </span>
        )}
        <span className="g-kind">{it.kind === "physical" ? t("bid.physical") : t("bid.voucher")}</span>
        {eventStatus === "open" && face.ring && remainingMs != null && totalMs != null && remainingMs > 0 && (
          <TimerRing remainingMs={remainingMs} totalMs={totalMs} />
        )}
        {onWatch && !auctionClosed && (
          <button type="button" className={`g-watch g-watch-badge${watching ? " is-on" : ""}`} aria-pressed={watching} onClick={onWatch}>
            <span aria-hidden="true">{watching ? "★" : "☆"}</span>
            {watching ? t("watch.watching") : t("watch.watch")}
          </button>
        )}
      </div>
      <div className="g-item-body">
        <h2 id={titleId}>{it.title}</h2>
        {it.sponsor && (
          <p className="g-sponsor">
            {it.sponsor.logoUrl && <img className="g-sponsor-logo" src={assetUrl(it.sponsor.logoUrl)} alt="" loading="lazy" />}
            <span>{t("bid.donatedBy", { name: it.sponsor.name })}</span>
          </p>
        )}
        {description ? <p className="g-desc">{description}</p> : null}
        {it.retailValue != null && it.retailValue > 0 ? (
          <p className="g-value">{t("bid.value", { value: fmt(it.retailValue) })}</p>
        ) : null}
        <div className="g-price">
          <div>
            <span className="g-price-label">{t(face.price)}</span>
            <strong className="g-price-value">{fmt(it.bidCount ? it.highBid : it.startingBid)}</strong>
            {face.leader && it.highBidder ? <span className="g-leading">{t(face.leader, { name: it.highBidder })}</span> : null}
          </div>
          {it.bidCount > 0 && onOpenHistory ? (
            <button type="button" className="g-price-meta g-linkish" onClick={onOpenHistory}>
              {plural("bid.oneBid", "bid.bids", it.bidCount)}
            </button>
          ) : (
            <span className="g-price-meta">{it.bidCount ? plural("bid.oneBid", "bid.bids", it.bidCount) : t("bid.noBids")}</span>
          )}
        </div>
        {face.showTopBid && it.highBidder && (
          <div className="g-topbid">
            <span>
              <span className="g-price-label">{t("bid.topBid")}</span>
              <span className="g-topbid-who">{it.highBidder}{leadAgo ? ` · ${leadAgo}` : ""}</span>
            </span>
            <strong>{fmt(it.highBid)}</strong>
          </div>
        )}

        {previewHistory.length > 0 && (
          <div className="g-bid-history" aria-label={t("bid.historyTitle")}>
            <div className="g-bid-history-head">
              <span className="g-price-label">{t("bid.historyTitle")}</span>
              {onOpenHistory && (
                <button type="button" className="g-linkish g-bid-history-all" onClick={onOpenHistory}>
                  {t("bid.historyViewAll", { n: it.bidCount || history.length })}
                </button>
              )}
            </div>
            <ol className="g-bid-history-list">
              {previewHistory.map((entry, idx) => (
                <li key={entry.id} className={idx === 0 ? "is-lead" : undefined}>
                  <span className="g-bid-history-who">
                    <span className="g-bid-history-name">{entry.bidderName}</span>
                    {now != null && (
                      <span className="g-bid-history-ago">{formatBidAgo(entry.createdAt, now)}</span>
                    )}
                  </span>
                  <strong className="g-bid-history-amt">{fmt(entry.amount)}</strong>
                </li>
              ))}
            </ol>
          </div>
        )}

        {lotClosed ? (
          <p className="g-done-label">{t("lot.closed")}</p>
        ) : closed ? (
          <p className={`g-done-label${status === "winning" ? " is-won" : ""}`}>
            {status === "winning" ? t("bid.closedWon") : status === "outbid" ? t("bid.closedLost") : t("bid.closed")}
          </p>
        ) : (
          <div className="g-actions">
            <div className="g-stepper" role="group" aria-label={it.title}>
              <button
                type="button"
                className="g-step"
                aria-label={t("bid.less")}
                disabled={!open || busy || !canStepDown(amount, it)}
                onClick={() => onStep(it.id, -1)}
              >
                −
              </button>
              <span className="g-step-amount">{fmt(amount)}</span>
              <button
                type="button"
                className="g-step"
                aria-label={t("bid.more")}
                disabled={!open || busy || !canStepUp(amount, it)}
                onClick={() => onStep(it.id, 1)}
              >
                +
              </button>
            </div>
            {notice ? <p className="g-inline-error" role="alert">{notice}</p> : null}
            {myMax != null && myMax > 0 && (
              <p className="g-maxline">
                <span>{t("max.yours", { amount: fmt(myMax) })}</span>
                <button type="button" onClick={onEditMax}>{t("max.edit")}</button>
                <button type="button" onClick={onCancelMax}>{t("max.cancel")}</button>
              </p>
            )}
            <div className="g-bid-row">
              <button
                type="button"
                className="g-bid"
                disabled={!open || busy}
                aria-busy={busy}
                onClick={() => onBid(it, amount)}
              >
                {retrying ? t("app.retrying") : busy ? t("bid.sending") : !open ? t("bid.notOpen") : t("bid.button", { amount: fmt(amount) })}
              </button>
            </div>
            {retrying && <p className="g-retrying-status" role="status" aria-live="polite">{t("app.retrying")}</p>}
            {open && (() => {
              const qChips = quickBidChips(minNextBid(it), ccy);
              return qChips.length > 0 ? (
                <div className="g-item-quick-bids" role="group" aria-label={t("bid.quickLabel")}>
                  {qChips.map((chip) => (
                    <button
                      key={`${chip.kind}-${chip.amount}`}
                      type="button"
                      className={`g-quick-bid-chip${chip.kind === "min" ? " is-min" : ""}`}
                      disabled={busy}
                      onClick={() => onBid(it, chip.amount)}
                    >
                      {chip.kind === "min"
                        ? t("bid.quickMin", { amount: fmt(chip.amount) })
                        : `${t("bid.quickPlus", { delta: fmt(chip.delta) })} (${fmt(chip.amount)})`}
                    </button>
                  ))}
                </div>
              ) : null;
            })()}
          </div>
        )}
        {open && myMax == null && onEditMax && (
          <button type="button" className="g-max-open" onClick={onEditMax}>{t("max.set")}</button>
        )}
      </div>
    </article>
  );
}

export const ItemCard = memo(ItemCardImpl);
