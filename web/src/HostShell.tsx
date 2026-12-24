import { Link, Navigate, Route, Routes } from "react-router-dom";
import { BrandMark } from "./components/BrandMark";
import { BrandFooter } from "./components/BrandFooter";
import { brand } from "./brand";
import { HostAuthProvider, useHostAuth } from "./lib/hostAuth";
import { HostPage } from "./pages/HostPage";
import { HostInvite } from "./pages/HostInvite";

/** Host / landing area — lazy-loaded, so guests never download host code. */
export default function HostShell() {
  return (
    <HostAuthProvider>
      <HostTopbar />
      <main>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/host" element={<HostPage />} />
          <Route path="/host/invite/:token" element={<HostInvite />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <BrandFooter variant="host" />
    </HostAuthProvider>
  );
}

function HostTopbar() {
  const { auth, logout } = useHostAuth();
  return (
    <header className="topbar">
      <Link to={auth?.authenticated ? "/host" : "/"} className="brand" aria-label={`${brand.name} — Charity Auction`}>
        <BrandMark kind="lockup" />
        <span className="topbar-brand-meta">
          <span className="topbar-brand-name">{brand.name}</span>
          <span className="topbar-brand-sub">Charity Auction &amp; Fund-a-Need</span>
        </span>
        <span className="brand-word" aria-hidden={brand.lockupSrc ? true : undefined}>{brand.name}</span>
      </Link>
      <nav aria-label="Main">
        <a href={brand.siteUrl} target="_blank" rel="noopener noreferrer">
          {brand.siteHost} ↗
        </a>
        {auth?.authenticated ? (
          <>
            <Link to="/host">Auctions</Link>
            <span className="session">{auth.email}</span>
            <button type="button" className="button secondary" onClick={() => logout().catch(() => undefined)}>
              Log out
            </button>
          </>
        ) : (
          <Link to="/host" className="topbar-cta">Host login</Link>
        )}
      </nav>
    </header>
  );
}

function Home() {
  const { auth } = useHostAuth();
  if (auth === null) return <p className="muted">Loading…</p>;
  if (auth.authenticated) return <Navigate to="/host" replace />;
  return (
    <section className="tg-home-hero">
      <p className="tg-eyebrow">{brand.name}</p>
      <h1>
        Charity Auction &amp; <span>Fund-a-Need</span>
      </h1>
      <p className="tg-home-lead">
        Official silent auction and Fund-a-Need platform of {brand.name}, raising funds for the Mercy Centre’s Romklao Preschool in Khlong Toey. Scan the event QR code on your phone to bid, or sign in below to run the host desk.
      </p>
      <div className="tg-home-ctas">
        <Link className="button" to="/host">Host login</Link>
        <a className="button secondary" href={brand.siteUrl} target="_blank" rel="noopener noreferrer">
          Visit {brand.siteHost} ↗
        </a>
      </div>
      <div className="tg-home-facts">
        <div className="tg-home-fact">
          <strong>Since 2010</strong>
          <span>Scoring for Charity in Bangkok</span>
        </div>
        <div className="tg-home-fact">
          <strong>Romklao Preschool</strong>
          <span>Every baht supports Mercy Centre’s children</span>
        </div>
        <div className="tg-home-fact">
          <strong>QR → Bid → Pay</strong>
          <span>Mobile bidding, Fund-a-Need &amp; big screen</span>
        </div>
      </div>
    </section>
  );
}
