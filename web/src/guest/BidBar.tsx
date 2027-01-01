import { FormEvent, useState } from "react";
import { t } from "../i18n";
import { quickBidChips } from "../lib/bidLogic";
import { formatAmount, type Currency } from "../lib/money";
import { customBidAmount } from "../lib/p2";
import { useBottomBarSpace } from "./useBottomBarSpace";

/** Sticky quick-bid chips + custom amount and Bid for the live lot. Reserves its own height so it does not cover the list. */
export function BidBar({
  title,
  min,
  ccy,
  busy,
  retrying,
  onBid,
  stacked = false,
}: {
  title: string;
  min: number;
  ccy: Currency;
  busy: boolean;
  retrying?: boolean;
  onBid: (amount: number) => void;
  stacked?: boolean;
}) {
  const ref = useBottomBarSpace<HTMLFormElement>();
  const [raw, setRaw] = useState("");
  const parsed = raw.trim() === "" ? ({ ok: true, amount: min } as const) : customBidAmount(raw, min);
  const chips = quickBidChips(min, ccy);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (parsed.ok) {
      onBid(parsed.amount);
      setRaw("");
    }
  }

  return (
    <form ref={stacked ? undefined : ref} className={`g-bidbar${stacked ? " is-stacked" : ""}`} onSubmit={submit}>
      <p className="g-bidbar-title">{title}</p>
      {chips.length > 0 && (
        <div className="g-bidbar-chips" role="group" aria-label={t("bid.quickLabel")}>
          {chips.map((chip) => (
            <button
              key={`${chip.kind}-${chip.amount}`}
              type="button"
              className={`g-quick-bid-chip${chip.kind === "min" ? " is-min" : ""}`}
              disabled={busy}
              onClick={() => {
                setRaw("");
                onBid(chip.amount);
              }}
            >
              {chip.kind === "min"
                ? t("bid.quickMin", { amount: formatAmount(chip.amount, ccy) })
                : `${t("bid.quickPlus", { delta: formatAmount(chip.delta, ccy) })} · ${formatAmount(chip.amount, ccy)}`}
            </button>
          ))}
        </div>
      )}
      <label className="g-sr" htmlFor="g-custom-bid">{t("bar.custom")}</label>
      <input
        id="g-custom-bid"
        inputMode="decimal"
        placeholder={formatAmount(min, ccy)}
        value={raw}
        onChange={(e) => setRaw(e.target.value)}
        aria-invalid={!parsed.ok}
      />
      {!parsed.ok && <p className="g-inline-error">{t("bar.tooLow", { amount: formatAmount(min, ccy) })}</p>}
      <button type="submit" className="g-bid" disabled={busy || !parsed.ok}>
        {retrying ? t("app.retrying") : busy ? t("bid.sending") : t("bar.bid")}
      </button>
    </form>
  );
}
