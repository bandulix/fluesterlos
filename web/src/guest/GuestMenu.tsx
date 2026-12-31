import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { brand } from "../brand";
import { t } from "../i18n";
import { SwitchConfirm } from "./SwitchConfirm";

/** Small "⋯" menu in the header: who am I, offer links, change board name, switch guest. */
export function GuestMenu({
  who,
  email,
  auctionHref,
  payHref,
  projectsHref,
  onChangeName,
  onSwitch,
}: {
  who: string;
  email?: string | null;
  auctionHref?: string;
  payHref?: string;
  projectsHref?: string;
  onChangeName?: () => void;
  onSwitch: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      setConfirming(false);
      return;
    }
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="g-menu" ref={ref}>
      <button
        type="button"
        className="g-menu-btn"
        aria-label={t("menu.open")}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <div className="g-menu-panel" role="menu">
          <p className="g-menu-who">
            <span>{t("menu.biddingAs")}</span>
            <strong>{who}</strong>
            {email && !who.includes(email) && <small className="g-muted">{email}</small>}
          </p>
          {auctionHref && (
            <Link role="menuitem" className="g-menu-item" to={auctionHref} onClick={() => setOpen(false)}>
              {t("menu.auction")}
            </Link>
          )}
          {projectsHref && (
            <Link role="menuitem" className="g-menu-item" to={projectsHref} onClick={() => setOpen(false)}>
              {t("offers.schoolTitle")}
            </Link>
          )}
          {payHref && (
            <Link role="menuitem" className="g-menu-item" to={payHref} onClick={() => setOpen(false)}>
              {t("menu.pay")}
            </Link>
          )}
          {onChangeName && (
            <button
              type="button"
              role="menuitem"
              className="g-menu-item"
              onClick={() => {
                setOpen(false);
                onChangeName();
              }}
            >
              {t("menu.changeName")}
            </button>
          )}
          {confirming ? (
            <SwitchConfirm onYes={onSwitch} onNo={() => setConfirming(false)} />
          ) : (
            <button type="button" role="menuitem" className="g-menu-item" onClick={() => setConfirming(true)}>
              {t("menu.switch")}
            </button>
          )}
          <a
            role="menuitem"
            className="g-menu-item"
            href={brand.siteUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setOpen(false)}
          >
            {t("menu.mainSite")} ↗
          </a>
        </div>
      )}
    </div>
  );
}
