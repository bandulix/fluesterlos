import { FormEvent, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, assetUrl, clearGuestToken, getGuestToken, Gewerk, GuestMe, Project } from "../lib/api";
import { joinPathWithDeepLink } from "../lib/joinLogic";
import { SchoolBuilding } from "../guest/SchoolBuilding";
import { formatAmount, parseCurrency } from "../lib/money";
import { useLive } from "../lib/useLive";
import { plural, t } from "../i18n";
import { seedText } from "../lib/projectCopy";
import { nextOpenTrade, pledgePresets } from "../lib/projectLogic";
import { GuestHeader } from "../guest/GuestHeader";
import { GuestMenu } from "../guest/GuestMenu";
import { BrandFooter } from "../components/BrandFooter";
import { useNow } from "../guest/useNow";
import "../guest/guest.css";

export function ProjectsPage() {
  const { code = "" } = useParams();
  const nav = useNavigate();
  const [searchParams] = useSearchParams();
  const deepGewerkId = searchParams.get("gewerk");
  const deepHandled = useRef<string | null>(null);
  const { live, error, clockOffsetMs } = useLive(code);
  const now = useNow(clockOffsetMs);
  const [openId, setOpenId] = useState<string | null>(null);
  const [mine, setMine] = useState<Record<string, number>>({});
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [named, setNamed] = useState(false);
  const [publicName, setPublicName] = useState("");
  const [showAmount, setShowAmount] = useState(false);
  const [guestName, setGuestName] = useState("");
  const [guestEmail, setGuestEmail] = useState<string | null>(null);
  const token = getGuestToken(code);

  useEffect(() => {
    if (!token) return;
    api<GuestMe>(`/api/events/${code}/me`, {}, token)
      .then((res) => {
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
  const next = project ? nextOpenTrade(project.gewerke) : null;
  const presets = gewerk ? pledgePresets(gewerk.remaining) : [];

  async function pledge(mode: "full" | "partial", raw?: number) {
    if (!gewerk) return;
    setBusy(true);
    setFormError(null);
    setNote(null);
    try {
      const res = await api<{ pledge: { amount: number; gewerkId?: string } }>(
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
        token,
      );
      setMine((prev) => ({ ...prev, [gewerk.id]: (prev[gewerk.id] ?? 0) + res.pledge.amount }));
      setNote(t("project.pledgeRecorded", { amount: formatAmount(res.pledge.amount, ccy) }));
      setAmount("");
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function onPartial(e: FormEvent) {
    e.preventDefault();
    const n = Number(String(amount).replace(/,/g, ""));
    if (!gewerk) return;
    if (!(n > 0) || n > gewerk.remaining + 0.001) {
      setFormError(t("project.tooMuch", { amount: formatAmount(gewerk.remaining, ccy) }));
      return;
    }
    void pledge("partial", n);
  }

  const hasMyPledges = Object.values(mine).some((v) => v > 0);

  return (
    <section className={`g-page g-board${next && !gewerk ? " has-dock" : ""}`}>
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
              <h2>{seedText(gewerk.copyKey, "title", gewerk.title)}</h2>
              <button type="button" className="g-sheet-x" aria-label={t("install.dismiss")} onClick={() => setOpenId(null)}>×</button>
            </div>
            <PhotoFrame src={gewerk.photoUrl} alt={seedText(gewerk.copyKey, "title", gewerk.title)} pending={t("project.tradePhotoPending")} />
            {gewerk.placeholder && <p className="g-placeholder">{t("project.placeholderNote")}</p>}
            <p className="g-muted">{seedText(gewerk.copyKey, "description", gewerk.description)}</p>
            <p className="g-visit">{t("project.visitShort")}</p>
            <p className="g-price-label">{t("project.target")}</p>
            <p className="g-project-figure">{formatAmount(gewerk.target, ccy)}</p>
            <div className="g-progress" aria-hidden="true"><span style={{ width: `${gewerk.percent}%` }} /></div>
            <p>
              {formatAmount(gewerk.raised, ccy)} {t("project.of", { amount: formatAmount(gewerk.target, ccy) })}
              {" · "}
              {plural("project.oneDonor", "project.donors", gewerk.donorCount)}
            </p>
            {mine[gewerk.id] ? <p className="g-yours-pledge">{t("project.yours", { amount: formatAmount(mine[gewerk.id], ccy) })}</p> : null}
            {(gewerk.donors.length > 0 || (gewerk.anonymousGifts ?? 0) > 0) && (
              <div className="g-supported">
                <p className="g-kicker">{t("donate.supported")}</p>
                {gewerk.donors.length > 0 && (
                  <ul>
                    {gewerk.donors.map((d, i) => (
                      <li key={`${d.name}-${i}`}>
                        <span>{d.name}</span>
                        {d.amount != null && <strong>{formatAmount(d.amount, ccy)}</strong>}
                      </li>
                    ))}
                  </ul>
                )}
                {(gewerk.anonymousGifts ?? 0) > 0 && (
                  <p className="g-muted">{plural("donate.anonGift", "donate.anonGifts", gewerk.anonymousGifts ?? 0)}</p>
                )}
              </div>
            )}
            {!token ? (
              <p><Link className="g-primary" to={joinPathWithDeepLink(code, { gewerk: gewerk.id })}>{t("project.joinToGive")}</Link></p>
            ) : gewerk.funded ? (
              <p className="g-funded">{t("project.fundedAlready")}</p>
            ) : (
              <>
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
                <div className="g-sheet-actions">
                  {presets.length > 0 && (
                    <div className="g-presets" role="group" aria-label={t("project.presets")}>
                      {presets.map((n) => (
                        <button key={n} type="button" className={amount === String(n) ? "is-on" : ""} onClick={() => setAmount(String(n))}>
                          {formatAmount(n, ccy)}
                        </button>
                      ))}
                    </div>
                  )}
                  <button type="button" className="g-primary" disabled={busy} onClick={() => void pledge("full")}>
                    {t("project.takeoverCta", { amount: formatAmount(gewerk.remaining, ccy) })}
                  </button>
                  <button type="submit" className="g-secondary" disabled={busy || !amount.trim()}>
                    {t("project.partialSave", { amount: amount.trim() ? formatAmount(Number(amount.replace(/,/g, "")) || 0, ccy) : "" })}
                  </button>
                </div>
              </>
            )}
            {formError && <p className="g-error" role="alert">{formError}</p>}
            {note && <p className="g-ok" role="status">{note}</p>}
          </form>
        </div>
      )}
      {next && !gewerk && (
        <div className="g-pledge-dock">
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
        {project.gewerke.map((g) => (
          <li key={g.id}>
            <button type="button" className={openId === g.id ? "is-open" : ""} onClick={() => onOpen(g.id)}>
              <GewerkLine gewerk={g} ccy={ccy} mine={mine[g.id]} />
            </button>
          </li>
        ))}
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
  return (
    <>
      <span className="g-gewerk-name">
        {seedText(gewerk.copyKey, "title", gewerk.title)}
        {gewerk.placeholder && <em>{t("project.placeholder")}</em>}
      </span>
      <span className="g-progress" aria-hidden="true"><span style={{ width: `${gewerk.percent}%` }} /></span>
      <span className="g-gewerk-meta">
        {formatAmount(gewerk.raised, ccy)} / {formatAmount(gewerk.target, ccy)}
        {gewerk.funded ? ` · ${t("project.funded")}` : ` · ${t("project.remaining", { amount: formatAmount(gewerk.remaining, ccy) })}`}
        {mine ? ` · ${t("project.yours", { amount: formatAmount(mine, ccy) })}` : ""}
      </span>
    </>
  );
}
