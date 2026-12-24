import { brand } from "../brand";
import { t } from "../i18n";
import { BrandMark } from "./BrandMark";

/**
 * Official Thai.GER Supporters Bangkok footer, styled after thaigersupporters.info.
 * - variant="host": full 2-column white footer on host / landing screens.
 * - variant="guest": compact mobile-first official attribution card on guest screens.
 */
export function BrandFooter({ variant = "guest" }: { variant?: "host" | "guest" }) {
  if (variant === "host") {
    return (
      <footer className="brand-footer is-host">
        <div className="brand-footer-inner">
          <div className="brand-footer-grid">
            <div>
              <a
                href={brand.siteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="brand-footer-logo"
                aria-label={`${brand.name} — official website (opens in a new tab)`}
              >
                <BrandMark kind="lockup" alt={`${brand.name} logo`} />
              </a>
              <p className="brand-footer-title">{brand.name}</p>
              <p className="brand-footer-sub">{brand.tagline}</p>
              <p className="brand-footer-mission">
                Official charity silent auction &amp; Fund-a-Need platform supporting Mercy Centre’s Romklao Preschool in Khlong Toey.
              </p>
            </div>
            <nav className="brand-footer-links" aria-label="Thai.GER Supporters Bangkok">
              <p className="brand-footer-head">Official site</p>
              <a href={brand.siteUrl} target="_blank" rel="noopener noreferrer">
                {brand.siteHost} ↗
              </a>
              <a href={`${brand.siteUrl}/#tournament`} target="_blank" rel="noopener noreferrer">
                Charity Football Tournament ↗
              </a>
              <a href={`${brand.siteUrl}/#mercy`} target="_blank" rel="noopener noreferrer">
                Mercy Centre · Romklao Preschool ↗
              </a>
              <a href={`${brand.siteUrl}/#donate`} target="_blank" rel="noopener noreferrer">
                Donate ↗
              </a>
              <a href={`mailto:${brand.email}`}>{brand.email}</a>
            </nav>
          </div>
          <div className="brand-footer-copy">
            <span>© {brand.name}</span>
            <a href={brand.siteUrl} target="_blank" rel="noopener noreferrer">
              {brand.siteHost}
            </a>
          </div>
        </div>
      </footer>
    );
  }

  return (
    <footer className="brand-footer is-guest">
      <div className="brand-footer-inner">
        <div className="brand-footer-top">
          <a
            href={brand.siteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="brand-footer-logo"
            aria-label={t("brand.homeAria")}
          >
            <BrandMark alt={`${brand.name} logo`} />
          </a>
          <div>
            <p className="brand-footer-title">{brand.name}</p>
            <p className="brand-footer-sub">{t("brand.tagline")}</p>
          </div>
        </div>
        <p className="brand-footer-mission">{t("brand.mission")}</p>
        <div className="brand-footer-copy">
          <span>{t("brand.official")}</span>
          <a
            href={brand.siteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="brand-footer-cta"
          >
            {t("brand.visitSite")} ↗
          </a>
        </div>
      </div>
    </footer>
  );
}
