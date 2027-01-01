import { FormEvent, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, apiIdempotent, assetUrl, clearGuestToken, createIdempotencyKey, getGuestToken, Gewerk, GuestMe, LivePayload, Project } from "../lib/api";
import { joinPathWithDeepLink } from "../lib/joinLogic";
import { SchoolBuilding } from "../guest/SchoolBuilding";
import { formatAmount, parseCurrency } from "../lib/money";
import { useLive } from "../lib/useLive";
import { plural, t } from "../i18n";
import { seedText } from "../lib/projectCopy";
import {
  gewerkLockReason,
  isGewerkPledgeLocked,
  nextOpenTrade,
  quickPledgeChips,
  resolveGewerkSupporters,
  tradeProgress,
} from "../lib/projectLogic";
import { GuestHeader } from "../guest/GuestHeader";
import { ConnectionBanner } from "../guest/ConnectionBanner";
import { GuestMenu } from "../guest/GuestMenu";
import { BrandFooter } from "../components/BrandFooter";
import { MyTotalBar } from "../components/MyTotalBar";
import { useBottomBarSpace } from "../guest/useBottomBarSpace";
import { useNow } from "../guest/useNow";
import "../guest/guest.css";

function ProjectsBottomStack({ children }: { children: React.ReactNode }) {
  const ref = useBottomBarSpace<HTMLDivElement>();
  return (
    <div ref={ref} className="g-bottom-stack">
      {children}
    </div>
  );
}

export function ProjectsPage() {
  const { code = "" } = useParams();
  const nav = useNavigate();
  const [searchParams] = useSearchParams();
  const deepGewerkId = searchParams.get("gewerk");
  const deepHandled = useRef<string | null>(null);
  const { live, error, connectionState, refresh, clockOffsetMs } = useLive(code);
  const now = useNow(clockOffsetMs);
  const [openId, setOpenId] = useState<string | null>(null);
  const [mine, setMine] = useState<Record<string, number>>({});
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [celebration, setCelebration] = useState<{
    amount: number;
    gewerkTitle: string;
    percent: number;
    raised: number;
    target: number;
  } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [named, setNamed] = useState(false);
  const [publicName, setPublicName] = useState("");
  const [showAmount, setShowAmount] = useState(false);
  const [me, setMe] = useState<GuestMe | null>(null);
  const [guestName, setGuestName] = useState("");
  const [guestEmail, setGuestEmail] = useState<string | null>(null);
  const token = getGuestToken(code);

  useEffect(() => {
    if (!token) return;
    api<GuestMe>(`/api/events/${code}/me`, {}, token)
      .then((res) => {
        setMe(res);
        const guest = res.guest;
        if (!guest) return;
        setGuestName(guest.name || "");
        setGuestEmail(guest.email ?? null);
        const rec = guest.recognition;
        if (!rec) return;
        setNamed(rec.namedPublicly);
        setPublicName(rec.publicName || guest.name || "");
        setShowAmount(rec.showAmount);
      })
      .catch(() => undefined);
  }, [code, token]);

  useEffect(() => {
    if (!token) return;
    api<{ gifts: Array<{ gewerkId: string; amount: number }> }>(`/api/events/${code}/me/project-pledges`, {}, token)
      .then((res) => {
        const next: Record<string, number> = {};
        for (const gift of res.gifts) next[gift.gewerkId] = gift.amount;
        setMine(next);
      })
      .catch(() => undefined);
  }, [code, token, live?.projects]);

  // Deep-link from a physical table QR (?gewerk=<id>): open that Gewerk directly.
  useEffect(() => {
    if (!deepGewerkId || !live?.projects?.length || deepHandled.current === deepGewerkId) return;
    const found = live.projects.flatMap((p) => p.gewerke).find((g) => g.id === deepGewerkId);
    if (!found) return;
    deepHandled.current = deepGewerkId;
    setOpenId(found.id);
    setFormError(null);
    setNote(null);
  }, [deepGewerkId, live?.projects]);

  async function switchUser() {
    await api(`/api/events/${code}/logout`, { method: "POST", body: "{}" }).catch(() => undefined);
    clearGuestToken(code);
    nav(joinPathWithDeepLink(code, { gewerk: deepGewerkId }), { replace: true });
  }

  if (error && !live) return <p className="g-loading">{error}</p>;
  if (!live) return <p className="g-loading" role="status">{t("app.loading")}</p>;

  const project = live.projects?.[0];
  const ccy = parseCurrency(live.event.currency);
  const gewerk = project?.gewerke.find((g) => g.id === openId) ?? null;
  const gewerkLock = gewerk ? gewerkLockReason(gewerk) : null;
  const gewerkLocked = gewerkLock !== null;
  const gewerkSupporters = gewerk ? resolveGewerkSupporters(gewerk, t("project.supporterAnonymous")) : [];
  const next = project ? nextOpenTrade(project.gewerke) : null;
  const chips = gewerk && !gewerkLocked ? quickPledgeChips(gewerk.remaining, ccy) : [];
  const parsedAmount = Number(String(amount).replace(/,/g, ""));
  const hasValidAmount = amount.trim().length > 0 && Number.isFinite(parsedAmount) && parsedAmount > 0;
  const isCompleteSelected = Boolean(gewerk && hasValidAmount && Math.abs(parsedAmount - gewerk.remaining) < 0.005);

  async function pledge(mode: "full" | "partial", raw?: number) {
    if (!gewerk || isGewerkPledgeLocked(gewerk)) return;
    const idempotencyKey = createIdempotencyKey();
    setBusy(true);
    setRetrying(false);
    setFormError(null);
    setNote(null);
    try {
      const res = await apiIdempotent<{ pledge: { amount: number; gewerkId?: string }; live?: LivePayload; idempotentReplay?: boolean }>(
        `/api/events/${code}/gewerke/${gewerk.id}/pledges`,
        {
          method: "POST",
          body: JSON.stringify({
            mode,
            amount: raw,
            namedPublicly: named,
            publicName: named ? publicName.trim() || guestName : "",
            showAmount: named && showAmount,
          }),
        },
        {
          guestToken: token,
          idempotencyKey,
          maxRetries: 2,
          onRetry: () => setRetrying(true),
        },
      );
      setMine((prev) => ({ ...prev, [gewerk.id]: (prev[gewerk.id] ?? 0) + res.pledge.amount }));
      api<GuestMe>(`/api/events/${code}/me`, {}, token)
        .then((freshMe) => setMe(freshMe))
        .catch(() => undefined);
      const updatedProject = res.live?.projects?.[0];
      const fallbackProgress = project
        ? tradeProgress(project.target, project.raised + res.pledge.amount)
        : null;
      setCelebration({
        amount: res.pledge.amount,
        gewerkTitle: seedText(gewerk.copyKey, "title", gewerk.title),
        percent: updatedProject?.percent ?? fallbackProgress?.percent ?? 0,
        raised: updatedProject?.raised ?? fallbackProgress?.raised ?? res.pledge.amount,
        target: updatedProject?.target ?? fallbackProgress?.target ?? res.pledge.amount,
      });
      setNote(t("project.pledgeRecorded", { amount: formatAmount(res.pledge.amount, ccy) }));
      setAmount("");
      setOpenId(null);
      window.scrollTo?.({ top: 0, behavior: "smooth" });
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
      setRetrying(false);
    }
  }

  function onPartial(e: FormEvent) {
    e.preventDefault();
    const n = Number(String(amount).replace(/,/g, ""));
    if (!gewerk || isGewerkPledgeLocked(gewerk)) return;
    if (!(n > 0) || n > gewerk.remaining + 0.001) {
      setFormError(t("project.tooMuch", { amount: formatAmount(gewerk.remaining, ccy) }));
      return;
    }
    if (Math.abs(n - gewerk.remaining) < 0.005) {
      void pledge("full");
      return;
    }
    void pledge("partial", n);
  }

  const hasMyPledges = Object.values(mine).some((v) => v > 0);
  const showTotalBar = Boolean(token && me?.guest && !gewerk);

  return (
    <section className={`g-page g-board${next && !gewerk ? " has-dock" : ""}${showTotalBar ? " has-total-bar" : ""}`}>
      <GuestHeader
        title={live.event.title}
        status={live.event.status}
        startsAt={live.event.startsAt}
        endsAt={live.event.endsAt}
        now={now}
        timezone={live.event.timezone}
        closedEarly={live.event.closedEarly}
        menu={
          token && guestName ? (
            <GuestMenu
              who={guestName}
              email={guestEmail}
              auctionHref={`/e/${code}/bid`}
              payHref={live.event.status === "closed" ? `/e/${code}/invoice` : undefined}
              onSwitch={switchUser}
            />
          ) : null
        }
      />
      <ConnectionBanner state={connectionState} onRetry={() => void refresh()} />
      <div className="g-content">
        <nav className="g-offer-grid" aria-label={t("offers.label")}>
          <Link className="g-offer-card" to={`/e/${code}/bid`}>
            <span className="g-offer-kicker">{plural("bid.oneLot", "bid.lots", live.items.length)}</span>
            <strong>{t("offers.auctionTitle")}</strong>
            <span className="g-offer-sub">{t("offers.auctionSub")}</span>
          </Link>
          <div className="g-offer-card is-active" aria-current="page">
            <span className="g-offer-kicker">
              {project ? `${project.percent}% · ${t("project.remaining", { amount: formatAmount(project.remaining, ccy) })}` : t("project.fundCta")}
            </span>
            <strong>{t("offers.schoolTitle")}</strong>
            <span className="g-offer-sub">{t("offers.schoolSub")}</span>
          </div>
        </nav>
        {live.event.status !== "closed" && (
          <p className="g-checkout-note">{t("checkout.earlyNote")}</p>
        )}
        {celebration && (
          <div className="g-celebrate-banner" role="status" aria-live="polite">
            <div className="g-celebrate-head">
              <strong className="g-celebrate-title">
                <span aria-hidden="true">🎉</span> {t("project.thankYouTitle")}
              </strong>
              <button
                type="button"
                className="g-celebrate-x"
                aria-label={t("install.dismiss")}
                onClick={() => setCelebration(null)}
              >
                ×
              </button>
            </div>
            <p className="g-celebrate-body">
              {t("project.thankYouBody", {
                amount: formatAmount(celebration.amount, ccy),
                title: celebration.gewerkTitle,
              })}
            </p>
            <div
              className="g-progress g-celebrate-bar"
              role="progressbar"
              aria-valuenow={Math.round(project?.percent ?? celebration.percent)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span style={{ width: `${Math.max(0, Math.min(100, project?.percent ?? celebration.percent))}%` }} />
            </div>
            <p className="g-celebrate-progress">
              {t("project.buildingNow", {
                percent: project?.percent ?? celebration.percent,
                raised: formatAmount(project?.raised ?? celebration.raised, ccy),
                target: formatAmount(project?.target ?? celebration.target, ccy),
              })}
            </p>
          </div>
        )}
        {live.event.status === "closed" && token && hasMyPledges && (
          <div className="g-result is-won">
            <div>
              <strong className="g-result-title">{t("bid.pledgesReady")}</strong>
              <span>{t("bid.thanks")}</span>
            </div>
            <Link to={`/e/${code}/invoice`} className="g-primary g-primary-inline">
              {t("inv.viewInvoice")}
            </Link>
          </div>
        )}
        {!project ? (
          <p className="g-empty">{t("project.empty")}</p>
        ) : (
          <ProjectView
            project={project}
            ccy={ccy}
            openId={openId}
            mine={mine}
            onOpen={(id) => {
              setOpenId(id);
              setFormError(null);
              setNote(null);
              setAmount("");
            }}
          />
        )}
        <BrandFooter variant="guest" />
      </div>
      {gewerk && (
        <div className="g-sheet-back" role="presentation" onClick={() => setOpenId(null)}>
          <form className="g-sheet" onClick={(e) => e.stopPropagation()} onSubmit={onPartial}>
            <div className="g-sheet-bar">
              <div className="g-sheet-title-wrap">
                <h2>{seedText(gewerk.copyKey, "title", gewerk.title)}</h2>
                {gewerkLock === "host_locked" ? (
                  <span className="g-locked-badge" role="status">🔒 {t("project.lockedBadge")}</span>
                ) : gewerkLock === "funded" ? (
                  <span className="g-funded-badge" role="status">✓ {t("project.fullyFunded")}</span>
                ) : null}
              </div>
              <button type="button" className="g-sheet-x" aria-label={t("install.dismiss")} onClick={() => setOpenId(null)}>×</button>
            </div>
            <PhotoFrame src={gewerk.photoUrl} alt={seedText(gewerk.copyKey, "title", gewerk.title)} pending={t("project.tradePhotoPending")} />
            {gewerk.placeholder && <p className="g-placeholder">{t("project.placeholderNote")}</p>}
            <p className="g-muted">{seedText(gewerk.copyKey, "description", gewerk.description)}</p>
            <p className="g-visit">{t("project.visitShort")}</p>
            <p className="g-price-label">{t("project.target")}</p>
            <p className="g-project-figure">{formatAmount(gewerk.target, ccy)}</p>
            <div className={`g-progress${gewerkLocked ? " is-funded" : ""}`} aria-hidden="true">
              <span style={{ width: `${gewerk.percent}%` }} />
            </div>
            <p className="g-gewerk-sheet-stats">
              <span>
                {formatAmount(gewerk.raised, ccy)} {t("project.of", { amount: formatAmount(gewerk.target, ccy) })}
                {" · "}
                {plural("project.oneDonor", "project.donors", gewerk.donorCount)}
              </span>
              {!gewerkLocked && (
                <strong className="g-gewerk-remaining">
                  {t("project.remaining", { amount: formatAmount(gewerk.remaining, ccy) })}
                </strong>
              )}
            </p>
            {mine[gewerk.id] ? <p className="g-yours-pledge">{t("project.yours", { amount: formatAmount(mine[gewerk.id], ccy) })}</p> : null}
            <div className="g-supported">
              <p className="g-kicker">{t("project.supportersTitle")}</p>
              {gewerkSupporters.length > 0 ? (
                <ul className="g-supporters-list">
                  {gewerkSupporters.map((s) => (
                    <li key={s.id} className={s.anonymous ? "is-anon" : ""}>
                      <span className="g-supporter-name">{s.label}</span>
                      {s.amount != null && <strong className="g-supporter-amount">{formatAmount(s.amount, ccy)}</strong>}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="g-muted g-small">{t("project.supportersEmpty")}</p>
              )}
            </div>
            {gewerkLock === "host_locked" ? (
              <>
                <div className="g-funded g-host-lock-box" role="status">
                  <span className="g-locked-badge">🔒 {t("project.lockedBadge")}</span>
                  <span>{t("project.lockedByHost")}</span>
                </div>
                <div className="g-sheet-actions">
                  <button type="button" className="g-primary g-pledge-disabled" disabled aria-disabled="true">
                    {t("project.pledgesLockedByHost")}
                  </button>
                </div>
              </>
            ) : gewerkLocked ? (
              <>
                <div className="g-funded g-funded-lock" role="status">
                  <span className="g-funded-badge">✓ {t("project.fullyFunded")}</span>
                  <span>{t("project.fundedAlready")}</span>
                </div>
                <p className="g-checkout-note g-small">{t("checkout.earlyNote")}</p>
                <div className="g-sheet-actions">
                  <button type="button" className="g-primary g-pledge-disabled" disabled aria-disabled="true">
                    {t("project.pledgesClosed")}
                  </button>
                </div>
              </>
            ) : !token ? (
              <p><Link className="g-primary" to={joinPathWithDeepLink(code, { gewerk: gewerk.id })}>{t("project.joinToGive")}</Link></p>
            ) : (
              <>
                {chips.length > 0 && (
                  <div className="g-quick-pledge">
                    <p className="g-quick-label">{t("project.quickAmounts")}</p>
                    <div className="g-presets g-quick-chips" role="group" aria-label={t("project.quickAmounts")}>
                      {chips.map((chip) => {
                        const selected = hasValidAmount && Math.abs(parsedAmount - chip.amount) < 0.005;
                        return (
                          <button
                            key={`${chip.kind}-${chip.amount}`}
                            type="button"
                            className={`g-quick-chip${chip.kind === "complete" ? " is-complete" : ""}${selected ? " is-on" : ""}`}
                            onClick={() => {
                              setFormError(null);
                              setAmount(String(chip.amount));
                            }}
                          >
                            {chip.kind === "complete"
                              ? t("project.completeChip", { amount: formatAmount(chip.amount, ccy) })
                              : formatAmount(chip.amount, ccy)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                <label className="g-partial">
                  {t("project.partialLabel")}
                  <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={t("project.partial")} />
                </label>
                <NamingChoice
                  named={named}
                  publicName={publicName}
                  showAmount={showAmount}
                  onNamed={(on) => {
                    setNamed(on);
                    if (on && !publicName.trim()) setPublicName(guestName);
                  }}
                  onPublicName={setPublicName}
                  onShowAmount={setShowAmount}
                />
                <p className="g-checkout-note g-small">{t("checkout.earlyNote")}</p>
                <div className="g-sheet-actions">
                  {hasValidAmount && !isCompleteSelected ? (
                    <button type="submit" className="g-primary" disabled={busy}>
                      {retrying ? t("app.retrying") : busy ? t("project.sending") : t("project.partialSave", { amount: formatAmount(parsedAmount, ccy) })}
                    </button>
                  ) : (
                    <button type="button" className="g-primary" disabled={busy} onClick={() => void pledge("full")}>
                      {retrying ? t("app.retrying") : busy ? t("project.sending") : t("project.takeoverCta", { amount: formatAmount(gewerk.remaining, ccy) })}
                    </button>
                  )}
                  {hasValidAmount && !isCompleteSelected && (
                    <button type="button" className="g-secondary" disabled={busy} onClick={() => void pledge("full")}>
                      {t("project.takeoverCta", { amount: formatAmount(gewerk.remaining, ccy) })}
                    </button>
                  )}
                </div>
                {retrying && <p className="g-retrying-status" role="status" aria-live="polite">{t("app.retrying")}</p>}
              </>
            )}
            {formError && <p className="g-error" role="alert">{formError}</p>}
            {note && <p className="g-ok" role="status">{note}</p>}
          </form>
        </div>
      )}
      {(showTotalBar || (next && !gewerk)) && (
        <ProjectsBottomStack>
          {showTotalBar && me && (
            <MyTotalBar
              stacked
              live={live}
              me={me}
              ccy={ccy}
              eventStatus={live.event.status}
              invoiceHref={`/e/${code}/invoice`}
              overrideProjectPledges={mine}
            />
          )}
          {next && !gewerk && (
            <div className="g-pledge-dock is-stacked">
              <button
                type="button"
                className="g-primary"
                onClick={() => {
                  setOpenId(next.id);
                  setFormError(null);
                  setNote(null);
                  setAmount("");
                }}
              >
                {t("project.giveNext", { title: seedText(next.copyKey, "title", next.title) })}
              </button>
            </div>
          )}
        </ProjectsBottomStack>
      )}
    </section>
  );
}

function ProjectView({
  project,
  ccy,
  openId,
  mine,
  onOpen,
}: {
  project: Project;
  ccy: ReturnType<typeof parseCurrency>;
  openId: string | null;
  mine: Record<string, number>;
  onOpen: (id: string) => void;
}) {
  return (
    <>
      {project.placeholder && (
        <p className="g-placeholder" role="note">
          <strong>{t("project.placeholder")}</strong> {t("project.placeholderNote")}
        </p>
      )}
      <p className="g-kicker">{t("project.kicker")}</p>
      <h2 className="g-project-title">{seedText(project.copyKey, "title", project.title)}</h2>
      <p className="g-muted">{seedText(project.copyKey, "description", project.description)}</p>
      <p className="g-visit">{t("project.visit")}</p>
      <SchoolBuilding
        trades={project.gewerke}
        onOpen={onOpen}
        nameOf={(g) => seedText(g.copyKey, "title", g.title)}
      />
      {project.photoUrl ? (
        <PhotoFrame src={project.photoUrl} alt={seedText(project.copyKey, "title", project.title)} pending={t("project.photoPending")} />
      ) : (
        <p className="g-muted">{t("project.photoPending")}</p>
      )}
      {project.countsAuction && (
        <p className="g-auction-share">
          <strong>{t("project.auction")}</strong>{" "}
          {(project.auctionRaised ?? 0) > 0 ? (
            <>
              {formatAmount(project.auctionRaised ?? 0, ccy)}
              {" · "}
              {plural("project.auctionOneLot", "project.auctionLots", project.auctionLots ?? 0)}
            </>
          ) : (
            <span className="g-muted">{t("project.auctionWaiting")}</span>
          )}
          {(project.auctionRaised ?? 0) > 0 && <span className="g-muted"> {t("project.auctionNote")}</span>}
        </p>
      )}
      <p>
        <span className="g-price-label">{t("project.progress")}</span>{" "}
        <strong>{project.percent}%</strong>
        {" · "}
        {formatAmount(project.raised, ccy)} {t("project.of", { amount: formatAmount(project.target, ccy) })}
      </p>
      <ul className="g-gewerke">
        {project.gewerke.map((g) => {
          const reason = gewerkLockReason(g);
          const classes = [
            openId === g.id ? "is-open" : "",
            reason === "funded" ? "is-funded" : "",
            reason === "host_locked" ? "is-host-locked" : "",
          ].filter(Boolean).join(" ");
          return (
            <li key={g.id}>
              <button type="button" className={classes} onClick={() => onOpen(g.id)}>
                <GewerkLine gewerk={g} ccy={ccy} mine={mine[g.id]} />
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function NamingChoice({
  named,
  publicName,
  showAmount,
  onNamed,
  onPublicName,
  onShowAmount,
}: {
  named: boolean;
  publicName: string;
  showAmount: boolean;
  onNamed: (on: boolean) => void;
  onPublicName: (value: string) => void;
  onShowAmount: (on: boolean) => void;
}) {
  return (
    <div className="g-naming">
      <p className="g-muted g-small">{t("project.nameReward")}</p>
      <label className="g-anon">
        <input type="checkbox" checked={named} onChange={(e) => onNamed(e.target.checked)} />
        {t("donate.nameMe")}
      </label>
      {named ? (
        <>
          <label className="g-field-label" htmlFor="project-public-name">{t("donate.publicName")}</label>
          <input id="project-public-name" className="g-big-input" value={publicName} maxLength={80} onChange={(e) => onPublicName(e.target.value)} />
          <p className="g-muted g-small">{t("project.publicHint")}</p>
          <label className="g-anon">
            <input type="checkbox" checked={showAmount} onChange={(e) => onShowAmount(e.target.checked)} />
            {t("donate.showAmount")}
          </label>
        </>
      ) : (
        <p className="g-muted g-small">{t("donate.asGuest")}</p>
      )}
    </div>
  );
}

function PhotoFrame({ src, alt, pending }: { src: string | null; alt: string; pending: string }) {
  if (src) return <img className="g-project-photo" src={assetUrl(src)} alt={alt} />;
  return (
    <div className="g-photo-pending" role="img" aria-label={pending}>
      <span>{pending}</span>
    </div>
  );
}

function GewerkLine({ gewerk, ccy, mine }: { gewerk: Gewerk; ccy: ReturnType<typeof parseCurrency>; mine?: number }) {
  const lockReason = gewerkLockReason(gewerk);
  const locked = lockReason !== null;
  const supporters = resolveGewerkSupporters(gewerk, t("project.supporterAnonymous"));
  const preview = supporters.slice(0, 3);
  const extraCount = Math.max(0, supporters.length - preview.length);
  return (
    <>
      <span className="g-gewerk-head">
        <span className="g-gewerk-name">
          {seedText(gewerk.copyKey, "title", gewerk.title)}
          {gewerk.placeholder && <em>{t("project.placeholder")}</em>}
        </span>
        {lockReason === "host_locked" ? (
          <span className="g-locked-badge">🔒 {t("project.lockedBadge")}</span>
        ) : lockReason === "funded" ? (
          <span className="g-funded-badge">✓ {t("project.fullyFunded")}</span>
        ) : null}
      </span>
      <span className={`g-progress${lockReason === "funded" ? " is-funded" : ""}`} aria-hidden="true">
        <span style={{ width: `${gewerk.percent}%` }} />
      </span>
      <span className="g-gewerk-meta">
        {formatAmount(gewerk.raised, ccy)} / {formatAmount(gewerk.target, ccy)}
        {lockReason === "host_locked"
          ? ` · ${t("project.lockedBadge")}`
          : locked
            ? ` · 100%`
            : ` · ${t("project.remaining", { amount: formatAmount(gewerk.remaining, ccy) })}`}
        {mine ? ` · ${t("project.yours", { amount: formatAmount(mine, ccy) })}` : ""}
      </span>
      {preview.length > 0 && (
        <span className="g-gewerk-supporters" aria-label={t("project.supportersTitle")}>
          <span className="g-gewerk-supporters-label">{t("project.supportersTitle")}:</span>
          <span className="g-gewerk-supporters-chips">
            {preview.map((s) => (
              <span key={s.id} className={`g-supporter-pill${s.anonymous ? " is-anon" : ""}`}>
                <span>{s.label}</span>
                {s.amount != null && <strong>{formatAmount(s.amount, ccy)}</strong>}
              </span>
            ))}
            {extraCount > 0 && (
              <span className="g-supporter-more">
                {t("project.supportersMore", { n: extraCount })}
              </span>
            )}
          </span>
        </span>
      )}
    </>
  );
}
