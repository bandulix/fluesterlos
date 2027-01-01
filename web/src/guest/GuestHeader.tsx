import { useLayoutEffect, useRef, type ReactNode } from "react";
import { brand } from "../brand";
import { BrandMark } from "../components/BrandMark";
import { formatRemaining, EventStatus } from "../lib/bidLogic";
import { formatTimeInZone } from "../lib/time";
import { t } from "../i18n";
import { LangSwitch } from "./LangSwitch";

/** Last word in red, the rest in ink. CSS uppercases the stored title. */
function HeaderTitle({ title }: { title: string }) {
  const words = title.trim().split(/\s+/).filter(Boolean);
  const last = words[words.length - 1] ?? "";
  const lead = words.slice(0, -1).join(" ");
  const ref = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.fontSize = "";
      let size = parseFloat(getComputedStyle(el).fontSize);
      let guard = 0;
      while (el.scrollWidth > el.clientWidth + 1 && size > 16 && guard < 24) {
        size -= 1;
        el.style.fontSize = `${size}px`;
        guard += 1;
      }
    };
    fit();
    const fonts = document.fonts?.ready.then(() => fit());
    const ro = new ResizeObserver(fit);
    if (el.parentElement) ro.observe(el.parentElement);
    return () => {
      fonts?.then(() => undefined);
      ro.disconnect();
    };
  }, [title]);
  return (
    <h1 className="g-title" title={title} ref={ref}>
      {lead ? <span className="g-title-lead">{lead}</span> : null}
      <span className="g-title-last">{last}</span>
    </h1>
  );
}

/** Sticky top: event title + server-time countdown. */
export function GuestHeader(props: {
  title: string;
  status: EventStatus;
  startsAt: string;
  endsAt: string;
  now: number;
  timezone?: string;
  closedEarly?: boolean;
  /** True briefly after an anti-sniping +2 min extension. */
  extendedNotice?: boolean;
  right?: ReactNode;
  /** Trailing slot after the countdown (the "⋯" menu). */
  menu?: ReactNode;
}) {
  const { title, status, startsAt, endsAt, now, timezone, closedEarly, extendedNotice, right, menu } = props;
  const target = status === "scheduled" ? Date.parse(startsAt) : Date.parse(endsAt);
  const remaining = target - now;
  const urgent = status === "open" && remaining > 0 && remaining <= 60_000;
  const finalFive = status === "open" && remaining > 0 && remaining <= 5 * 60_000;
  const tz = timezone || "Asia/Bangkok";
  const headerRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const apply = () => el.parentElement?.style.setProperty("--g-header-h", `${el.offsetHeight}px`);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <header className="g-header" ref={headerRef}>
      <div className="g-header-main">
        <a
          href={brand.siteUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="g-header-brand"
          aria-label={t("brand.homeAria")}
        >
          <BrandMark />
        </a>
        <HeaderTitle title={title} />
        {right}
      </div>
      <div className="g-header-org">
        <span>{brand.name}</span>
        <a href={brand.siteUrl} target="_blank" rel="noopener noreferrer">
          {brand.siteHost} ↗
        </a>
      </div>
      <div className="g-header-tools">
        <LangSwitch />
        {menu}
        <div className={`g-timer g-timer-${status}${finalFive ? " is-final" : ""}${urgent ? " is-urgent" : ""}${extendedNotice ? " is-extended" : ""}`} aria-live="off">
          {status === "closed" ? (
            <span>{closedEarly ? t("bid.closedEarly") : t("bid.ended")}</span>
          ) : (
            <>
              <span className="g-timer-label">{status === "scheduled" ? t("bid.startsIn") : t("bid.endsIn")}</span>
              <strong className="g-timer-digits">{formatRemaining(remaining)}</strong>
              <span className="g-timer-at">· {formatTimeInZone(status === "scheduled" ? startsAt : endsAt, tz)}</span>
            </>
          )}
        </div>
      </div>
      {extendedNotice && status === "open" && (
        <div className="g-extended-banner" role="status" aria-live="polite">
          <span aria-hidden="true">⏱</span> {t("bid.extended")}
        </div>
      )}
    </header>
  );
}
