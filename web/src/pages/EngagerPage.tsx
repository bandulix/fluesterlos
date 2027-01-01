import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { QRCodeSVG } from "qrcode.react";
import { formatAmount, parseCurrency } from "../lib/money";
import { assetUrl } from "../lib/api";
import { seedText } from "../lib/projectCopy";
import { SchoolBuilding } from "../guest/SchoolBuilding";
import type { Need, Project, Sponsor } from "../lib/api";
import { useLive } from "../lib/useLive";
import { bigScreenFrame, raisedSplit, recognitionMoves } from "../lib/pledgeLogic";
import { crossedMilestone, type MilestonePercent } from "../lib/projectLogic";
import { auctionClock, donationEndParts } from "../lib/auctionClock";
import { DEFAULT_EVENT_TZ } from "../lib/time";
import { AuctionClock } from "../components/AuctionClock";
import { PaddleStage } from "../components/PaddleStage";
import { roomMain } from "../lib/paddleLogic";
import { brand } from "../brand";
import { BrandMark } from "../components/BrandMark";
import { SponsorBadge } from "../components/SponsorBadge";
import { BOARD_PAGE_MS, chunk, gridFit, hotItemIds, pageCount, pageSlice, shortJoin, spotlightAt, topLot } from "../lib/bigScreen";
import { asScreenLang, countLabel, translate, type ScreenLang } from "../i18n";
import { Dual, Line } from "../components/ScreenLine";
import { cardMeta, fundedPhrase, pledgeLine, spotAmount, spotLabel, spotSub } from "../lib/screenPhrases";

const CARD_MIN_W = 300;
/** Narrower cards on 1024-wide displays, so a page still holds 8+. */
const CARD_MIN_W_SMALL = 260;
const CARD_H = 84;
const SPOTLIGHT_MS = 6000;
/** 720p: title, price and meta must sit inside the card, so a short board drops a row. */
const CARD_H_COMPACT = 76;
const GRID_GAP = 10;
const SPONSOR_PAGE_MS = 6000;

function usePrefersReducedMotion(): boolean {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduce, setReduce] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setReduce(mq.matches);
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, []);
  return reduce;
}

/** Element size, kept current with a ResizeObserver (callback ref: works for elements that mount later). */
function useSize<T extends HTMLElement>(): [(el: T | null) => void, { w: number; h: number }] {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, size];
}

/** Compact sponsor tile: logo + name in one short row, or a name-only chip. */
function SponsorTile({ sponsor }: { sponsor: Sponsor }) {
  return (
    <div className={`sponsor-tile${sponsor.logoUrl ? "" : " is-text"}`}>
      {sponsor.logoUrl && (
        <span className="sponsor-tile-logo">
          <img src={assetUrl(sponsor.logoUrl)} alt="" />
        </span>
      )}
      <span className="sponsor-tile-name">{sponsor.name}</span>
    </div>
  );
}

/**
 * One row of sponsors, never taller than the strip. If they don't fit: a slow marquee, or — with
 * reduced motion — static pages that change every few seconds.
 */
function SponsorStrip({ sponsors, reduceMotion, screenLang }: { sponsors: Sponsor[]; reduceMotion: boolean; screenLang: ScreenLang }) {
  const [rowRef, size] = useSize<HTMLDivElement>();
  const measureRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState(false);
  const [perPage, setPerPage] = useState(sponsors.length);
  const [page, setPage] = useState(0);

  useLayoutEffect(() => {
    const m = measureRef.current;
    if (!m || !size.w) return;
    const tiles = Array.from(m.children) as HTMLElement[];
    const total = tiles.reduce((n, t) => n + t.offsetWidth + 16, 0);
    setOverflow(total > size.w);
    const avg = tiles.length ? total / tiles.length : 1;
    setPerPage(Math.max(1, Math.floor(size.w / avg)));
  }, [size.w, sponsors]);

  const pages = chunk(sponsors, perPage);
  useEffect(() => {
    if (!overflow || !reduceMotion || pages.length < 2) return;
    const id = setInterval(() => setPage((p) => (p + 1) % pages.length), SPONSOR_PAGE_MS);
    return () => clearInterval(id);
  }, [overflow, reduceMotion, pages.length]);

  const mode = !overflow ? "static" : reduceMotion ? "paged" : "marquee";
  const shown = mode === "paged" ? pages[page % pages.length] ?? [] : sponsors;
  return (
    <section className={`sponsor-strip is-${mode}`} aria-label={translate(screenLang === "both" ? "en" : screenLang, "screen.sponsors")}>
      <h3><Line mode={screenLang} k="screen.sponsorThanks" /></h3>
      <div className="sponsor-viewport" ref={rowRef}>
        {/* Hidden copy to measure natural widths. */}
        <div className="sponsor-measure" ref={measureRef} aria-hidden="true">
          {sponsors.map((sp) => (
            <SponsorTile key={sp.id} sponsor={sp} />
          ))}
        </div>
        <div className="sponsor-row" style={mode === "marquee" ? { animationDuration: `${Math.max(20, sponsors.length * 3)}s` } : undefined}>
          {shown.map((sp) => (
            <SponsorTile key={sp.id} sponsor={sp} />
          ))}
          {mode === "marquee" &&
            sponsors.map((sp) => (
              <div key={`dup-${sp.id}`} aria-hidden="true" className="sponsor-dup">
                <SponsorTile sponsor={sp} />
              </div>
            ))}
        </div>
      </div>
    </section>
  );
}

function NeedSpotlight({ need, money, spotlight, screenLang }: { need: Need; money: (n: number) => string; spotlight: boolean; screenLang: ScreenLang }) {
  const progress = (lang: "en" | "th" | "de") =>
    `${fundedPhrase(lang, need)} · ${translate(lang, "screen.of", { amount: money(need.targetAmount) })} · ${countLabel(lang, "screen.oneDonor", "screen.donors", need.donorCount)}`;
  return (
    <div className="need-spot">
      {need.photoUrl ? <img className="highlight-photo" src={assetUrl(need.photoUrl)} alt="" /> : <span className="board-thumb need-spot-gift" aria-hidden="true">🎁</span>}
      <div>
        <p className="muted">{spotlight ? <Line mode={screenLang} k="screen.fundSpot" /> : <Line mode={screenLang} k="screen.fund" />}</p>
        <h2>{need.title}</h2>
        {need.example && <p className="example-flag"><Line mode={screenLang} k="screen.example" /></p>}
        <p className="muted">{need.beneficiary}</p>
        <div className="need-bar" role="progressbar" aria-valuenow={Math.round(need.barPercent)} aria-valuemin={0} aria-valuemax={100} aria-label={progress(screenLang === "de" ? "de" : "en")}>
          <span style={{ width: `${need.barPercent}%` }} />
        </div>
        <p className="big-amount">{money(need.raised)}</p>
        <p className="muted spot-sub">
          <Dual mode={screenLang} text={progress} />
        </p>
      </div>
    </div>
  );
}

function joinLine(lang: "en" | "th" | "de", where: string) {
  const text = translate(lang, "screen.joinAt", { where });
  const slash = where.lastIndexOf("/");
  const code = slash >= 0 ? where.slice(slash + 1) : "";
  if (!code || !text.endsWith(code)) return <>{text}</>;
  return (
    <>
      {text.slice(0, -code.length)}
      <span className="join-code">{code}</span>
    </>
  );
}

function JoinAt({ mode, where }: { mode: ScreenLang; where: string }) {
  if (mode === "both") {
    return (
      <span className="bi">
        <span>{joinLine("en", where)}</span>
        <small lang="th">{joinLine("th", where)}</small>
      </span>
    );
  }
  const lang = mode === "th" || mode === "de" ? mode : "en";
  return <span>{joinLine(lang, where)}</span>;
}

/** Ink for every word but the last, which is red. CSS uppercases the stored title. */
function TitleLockup({ title, thai }: { title: string; thai: string | null }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let lastWidth = -1;
    const fit = () => {
      const width = el.clientWidth;
      if (width < 8 || width === lastWidth) return;
      lastWidth = width;
      el.dataset.fit = "0";
      el.style.fontSize = "";
      if (el.scrollWidth <= width + 1) return;
      el.dataset.fit = "1";
      if (el.scrollWidth <= el.clientWidth + 1) return;
      let size = parseFloat(getComputedStyle(el).fontSize);
      while (size > 32 && el.scrollWidth > el.clientWidth + 1) {
        size -= 1;
        el.style.fontSize = `${size}px`;
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    let cancelled = false;
    document.fonts.ready.then(() => {
      if (cancelled) return;
      lastWidth = -1;
      fit();
    });
    return () => {
      cancelled = true;
      ro.disconnect();
    };
  }, [title, thai]);
  const parts = title.trim().split(/\s+/).filter(Boolean);
  const last = parts.pop() ?? title;
  return (
    <h1 ref={ref} className="engager-lockup" data-fit="0">
      <span className="engager-title">
        {parts.length > 0 && <span className="engager-title-lead">{parts.join(" ")}</span>}
        <span className="engager-title-last">{last}</span>
      </span>
      {thai && (
        <span className="engager-title-th" lang="th">
          {thai}
        </span>
      )}
    </h1>
  );
}

/**
 * Render only as many list rows as fit in the list box. The list must be a flex child with
 * min-height: 0 so clientHeight is the free slot, not the content height.
 */
function useFitCount(itemCount: number, dep: unknown) {
  const ref = useRef<HTMLUListElement | null>(null);
  const rowH = useRef(0);
  const [count, setCount] = useState(itemCount);
  const itemRef = useRef(itemCount);
  if (itemRef.current !== itemCount) {
    itemRef.current = itemCount;
    setCount(itemCount);
  }
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame = 0;
    const fit = () => {
      const available = el.clientHeight;
      const kids = [...el.children] as HTMLElement[];
      if (kids[0] && kids[0].offsetHeight > 0) rowH.current = kids[0].offsetHeight;
      // An empty list cannot be measured. If the slot has room, draw one row and fit again.
      if (kids.length === 0) {
        if (itemCount > 0 && count === 0 && available >= 8) setCount(1);
        return;
      }
      // Shorter than one row: show nothing rather than a clipped price.
      if (available < 8 || (rowH.current > 0 && available + 1 < rowH.current)) {
        if (count !== 0) setCount(0);
        return;
      }
      const gap = kids.length >= 2 ? Math.max(0, kids[1].offsetTop - kids[0].offsetTop - kids[0].offsetHeight) : 0;
      let used = 0;
      let n = 0;
      for (const kid of kids) {
        const h = kid.offsetHeight;
        if (h < 1) continue;
        const next = used + (n > 0 ? gap : 0) + h;
        if (next > available + 1) break;
        used = next;
        n += 1;
      }
      if (n === kids.length && kids.length < itemCount) {
        const nextH = kids[kids.length - 1].offsetHeight;
        if (used + gap + nextH <= available + 1) {
          setCount(kids.length + 1);
          return;
        }
      }
      if (n !== count) setCount(n);
    };
    fit();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    ro.observe(el);
    void document.fonts?.ready.then(() => requestAnimationFrame(fit));
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [count, itemCount, dep]);
  return [ref, Math.min(count, itemCount)] as const;
}

/** One headline, then the thank-you, the night's total, and the bid tally. Closed-early is only a note. */
function ClosedHero(props: {
  screenLang: ScreenLang;
  total: string;
  bids: number;
  lots: number;
  donors: number;
  closedEarly: boolean;
  donations: ReturnType<typeof donationEndParts>;
}) {
  const { screenLang, total, bids, lots, donors, closedEarly, donations } = props;
  return (
    <div className="closed-hero" role="status">
      <p className="closed-thanks"><Line mode={screenLang} k="screen.thanks" /></p>
      <p className="closed-total">{total}</p>
      <p className="closed-tally">
        <Dual
          mode={screenLang}
          text={(lang) => {
            const parts = [
              countLabel(lang, "bid.oneBid", "bid.bids", bids),
              countLabel(lang, "bid.oneLot", "bid.lots", lots),
            ];
            if (donors > 0) parts.push(countLabel(lang, "screen.oneDonor", "screen.donors", donors));
            return parts.join(" · ");
          }}
        />
      </p>
      <p className="closed-line"><Line mode={screenLang} k="screen.biddingClosed" /></p>
      {closedEarly && (
        <p className="closed-note"><Line mode={screenLang} k="screen.closedEarly" /></p>
      )}
      {donations && (
        <p className="closed-note">
          {donations.kind === "closed" ? (
            <Line mode={screenLang} k="screen.donationsClosed" />
          ) : (
            <Line mode={screenLang} k="screen.donationsUntil" vars={{ time: donations.time }} />
          )}
        </p>
      )}
    </div>
  );
}

/** The last minute lives once, in the centre. The side is what the room can cheer. */
function Finale(props: {
  screenLang: ScreenLang;
  seconds: number;
  reduceMotion: boolean;
  total: string;
  lots: Array<{ id: string; title: string; amount: string; leader: string | null }>;
}) {
  const { screenLang, seconds, reduceMotion, total, lots } = props;
  const [lotsRef, lotCount] = useFitCount(lots.length, `${lots.map((l) => l.id).join()}-${screenLang}`);
  const shownLots = lots.slice(0, lotCount);
  return (
    <div className="finale">
      <div className={`auction-takeover${reduceMotion ? " is-still" : ""}`} role="timer" aria-label={`${seconds}`}>
        <p className="auction-clock-kicker"><Line mode={screenLang} k="screen.final" /></p>
        <p className="auction-seconds">{seconds}</p>
      </div>
      <section className="panel finale-cheer">
        <p className="muted"><Line mode={screenLang} k="screen.raised" /></p>
        <p className="huge">{total}</p>
        {lots.length > 0 && (
          <>
            <p className="finale-kicker"><Line mode={screenLang} k="screen.closingNow" /></p>
            <ul className="finale-lots" ref={lotsRef}>
              {shownLots.map((it) => (
                <li key={it.id}>
                  <span>
                    <b className="lot-title">{it.title}</b>
                    {it.leader && <small>{it.leader}</small>}
                  </span>
                  <strong>{it.amount}</strong>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

/** Persistent School Building mission & live progress bar — always visible whenever a project exists. */
function SchoolMissionBar({
  project,
  money,
  screenLang,
  reduceMotion,
  pulse,
}: {
  project: Project;
  money: (n: number) => string;
  screenLang: ScreenLang;
  reduceMotion: boolean;
  pulse: boolean;
}) {
  const pct = Math.max(0, Math.min(100, project.percent));
  return (
    <section
      className={`school-mission-bar${pulse ? " is-pulse" : ""}${reduceMotion ? " is-still" : ""}${project.funded ? " is-complete" : ""}`}
      aria-label={translate(screenLang === "de" ? "de" : "en", "screen.project")}
    >
      <div className="school-mission-head">
        <div className="school-mission-id">
          <span className="school-mission-icon" aria-hidden="true">🏫</span>
          <strong className="school-mission-title">
            <Dual mode={screenLang} text={(lang) => seedText(project.copyKey, "title", project.title, lang)} />
          </strong>
          <span className="school-mission-kicker">
            <Line mode={screenLang} k="screen.missionKicker" />
          </span>
        </div>
        <div className="school-mission-stats">
          <span className="school-mission-pct">{pct}%</span>
          <span className="school-mission-figures">
            <strong>{money(project.raised)}</strong> / {money(project.target)}
            {project.remaining > 0 && (
              <em className="school-mission-togo">
                {" · "}
                <Line mode={screenLang} k="screen.missionToGo" vars={{ amount: money(project.remaining) }} />
              </em>
            )}
          </span>
        </div>
      </div>
      <div
        className="school-mission-track"
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${pct}%`}
      >
        <span className="school-mission-fill" style={{ width: `${pct}%` }} />
        <i style={{ left: "25%" }} aria-hidden="true" />
        <i style={{ left: "50%" }} aria-hidden="true" />
        <i style={{ left: "75%" }} aria-hidden="true" />
      </div>
    </section>
  );
}

type ActivityCallout = {
  id: number;
  kind: "bid" | "gewerk" | "pledge";
  funded?: boolean;
  amount: string;
  renderText: (lang: "en" | "th" | "de") => string;
};

type MilestoneBanner = {
  percent: MilestonePercent;
  raised: number;
  target: number;
  title: string;
  copyKey?: string | null;
};

const MILESTONE_KEY: Record<MilestonePercent, "screen.milestone25" | "screen.milestone50" | "screen.milestone75" | "screen.milestone100"> = {
  25: "screen.milestone25",
  50: "screen.milestone50",
  75: "screen.milestone75",
  100: "screen.milestone100",
};

export function EngagerPage() {
  const { code = "" } = useParams();
  const {
    live,
    error,
    flashKey,
    lastBid,
    lastPledge,
    pledgeKey,
    lastProjectPledge,
    projectPledgeKey,
    extendedKey,
    clockOffsetMs,
  } = useLive(code);
  const reduceMotion = usePrefersReducedMotion();
  const [antiSnipeExtended, setAntiSnipeExtended] = useState(false);
  const [flash, setFlash] = useState(false);
  const [flashItem, setFlashItem] = useState<string | null>(null);
  const [glowItem, setGlowItem] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  /** Item that just got a bid: shown in the spotlight until the next rotation. */
  const [pinned, setPinned] = useState<string | null>(null);
  const [pinNeeds, setPinNeeds] = useState(false);
  const [pinProject, setPinProject] = useState(false);
  const [missionPulse, setMissionPulse] = useState(false);
  const [celebrateId, setCelebrateId] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityCallout | null>(null);
  const [milestone, setMilestone] = useState<MilestoneBanner | null>(null);
  const prevProjectPct = useRef<number | null>(null);
  const [page, setPage] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [clockTick, setClockTick] = useState(0);
  const [rising, setRising] = useState<string[]>([]);
  const prevDonors = useRef<{ name: string; rank: number }[]>([]);
  const donorsSeen = useRef(false);
  const [boardRef, boardSize] = useSize<HTMLDivElement>();
  const items = useMemo(() => live?.items ?? [], [live]);

  useEffect(() => {
    if (!flashKey) return;
    setFlash(true);
    const itemId = lastBid?.itemId ?? null;
    setFlashItem(itemId);
    setGlowItem(itemId);
    // A new bid puts that item in the spotlight right away (for a full rotation slot).
    if (itemId) setPinned(itemId);
    if (lastBid) {
      const ccyNow = parseCurrency(live?.event.currency);
      const amtStr = formatAmount(lastBid.amount, ccyNow);
      const bidSnap = lastBid;
      setActivity({
        id: Date.now(),
        kind: "bid",
        amount: amtStr,
        renderText: (lang) =>
          translate(lang, "screen.activityBid", {
            amount: amtStr,
            title: bidSnap.itemTitle,
            name: bidSnap.guestName || translate(lang, "screen.guest"),
          }),
      });
    }
    const t = setTimeout(() => {
      setFlash(false);
      setFlashItem(null);
    }, 900);
    const glow = setTimeout(() => setGlowItem(null), 3000);
    return () => {
      clearTimeout(t);
      clearTimeout(glow);
    };
  }, [flashKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!pledgeKey || !lastPledge) return;
    setPinNeeds(true);
    const ccyNow = parseCurrency(live?.event.currency);
    const amtStr = formatAmount(lastPledge.amount, ccyNow);
    const pledgeSnap = lastPledge;
    setActivity({
      id: Date.now(),
      kind: "pledge",
      funded: pledgeSnap.hitTarget,
      amount: amtStr,
      renderText: (lang) =>
        translate(lang, "screen.pledged", {
          name: pledgeSnap.anonymous || !pledgeSnap.guestName ? translate(lang, "screen.guest") : pledgeSnap.guestName,
          amount: amtStr,
        }),
    });
    if (lastPledge.hitTarget) setCelebrateId(lastPledge.needId);
    const clear = window.setTimeout(() => setCelebrateId(null), reduceMotion ? 4000 : 8000);
    return () => window.clearTimeout(clear);
  }, [pledgeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!projectPledgeKey || !lastProjectPledge) return;
    setPinProject(true);
    setMissionPulse(true);
    const ccyNow = parseCurrency(live?.event.currency);
    const amtStr = formatAmount(lastProjectPledge.amount, ccyNow);
    const snap = lastProjectPledge;
    setActivity({
      id: Date.now(),
      kind: "gewerk",
      funded: snap.funded,
      amount: amtStr,
      renderText: (lang) => {
        const who = snap.anonymous || !snap.guestName ? translate(lang, "screen.guest") : snap.guestName;
        const tradeTitle = seedText(snap.copyKey, "title", snap.gewerkTitle, lang);
        return snap.funded
          ? translate(lang, "screen.activityGewerkFunded", { title: tradeTitle, name: who })
          : translate(lang, "screen.activityGewerk", { name: who, amount: amtStr, title: tradeTitle });
      },
    });
    const pulseDone = window.setTimeout(() => setMissionPulse(false), 1800);
    return () => window.clearTimeout(pulseDone);
  }, [projectPledgeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!extendedKey) return;
    setAntiSnipeExtended(true);
    const id = window.setTimeout(() => setAntiSnipeExtended(false), 20_000);
    return () => window.clearTimeout(id);
  }, [extendedKey]);

  useEffect(() => {
    if (!activity) return;
    const id = window.setTimeout(() => setActivity(null), reduceMotion ? 3200 : 5500);
    return () => window.clearTimeout(id);
  }, [activity, reduceMotion]);

  useEffect(() => {
    const proj = live?.projects?.[0];
    if (!proj) return;
    if (prevProjectPct.current == null) {
      prevProjectPct.current = proj.percent;
      return;
    }
    const prev = prevProjectPct.current;
    prevProjectPct.current = proj.percent;
    const hit = crossedMilestone(prev, proj.percent);
    if (!hit) return;
    setMissionPulse(true);
    setMilestone({
      percent: hit,
      raised: proj.raised,
      target: proj.target,
      title: proj.title,
      copyKey: proj.copyKey,
    });
    const clearMilestone = window.setTimeout(() => setMilestone(null), reduceMotion ? 4000 : 7500);
    const clearPulse = window.setTimeout(() => setMissionPulse(false), 2200);
    return () => {
      window.clearTimeout(clearMilestone);
      window.clearTimeout(clearPulse);
    };
  }, [live?.projects, reduceMotion]);

  useEffect(() => {
    if (items.length === 0 && (live?.needs?.length ?? 0) === 0 && (live?.projects?.length ?? 0) === 0) return;
    const id = setInterval(() => {
      setPinned(null);
      setPinNeeds(false);
      setPinProject(false);
      setStep((s) => s + 1);
    }, SPOTLIGHT_MS);
    return () => clearInterval(id);
  }, [items.length, live?.needs?.length, live?.projects?.length, pinned, pinNeeds, pinProject]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const id = setInterval(() => setClockTick((n) => n + 1), 250);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const donors = live?.topDonors ?? [];
    if (!donorsSeen.current) {
      donorsSeen.current = Boolean(live);
      if (live) prevDonors.current = donors;
      return;
    }
    const moved = recognitionMoves(prevDonors.current, donors);
    prevDonors.current = donors;
    if (!moved.length) return;
    setRising(moved);
    const id = window.setTimeout(() => setRising([]), reduceMotion ? 0 : 4500);
    return () => window.clearTimeout(id);
  }, [live, reduceMotion]);

  const minCardH = typeof window !== "undefined" && window.innerHeight <= 820 && window.innerWidth > 900 ? CARD_H_COMPACT : CARD_H;
  const minCardW = typeof window !== "undefined" && window.innerWidth < 1200 ? CARD_MIN_W_SMALL : CARD_MIN_W;
  const fit = gridFit(boardSize.w, boardSize.h, minCardW, minCardH, GRID_GAP);
  const cardH = fit.cardH;
  const pages = pageCount(items.length, fit.perPage);
  // One steady 8 s clock for paging. It must not depend on the measured layout: before, every
  // resize of the board (e.g. the spotlight above changing height) restarted the interval, so
  // pages advanced only every 10–15 s.
  useEffect(() => {
    // Paging is how every item gets seen, so it runs with reduced motion too — just without the fade.
    const id = setInterval(() => setPage((p) => p + 1), BOARD_PAGE_MS);
    return () => clearInterval(id);
  }, []);

  const hot = useMemo(() => hotItemIds(items, live?.recentBids ?? [], now), [items, live, now]);
  const rankOf = useMemo(() => {
    const top = [...items].filter((it) => it.bidCount > 0).sort((a, b) => b.highBid - a.highBid || a.sortOrder - b.sortOrder).slice(0, 3);
    return new Map(top.map((it, i) => [it.id, i + 1]));
  }, [items]);

  const screenLang = asScreenLang(live?.event.screenLanguage);
  useEffect(() => {
    const root = document.documentElement;
    const prev = root.lang;
    const had = root.dataset.screenLang;
    root.dataset.screenLang = "1";
    root.lang = screenLang === "th" ? "th" : screenLang === "de" ? "de" : "en";
    return () => {
      root.lang = prev;
      if (!had) delete root.dataset.screenLang;
    };
  }, [screenLang]);

  const bidCount = live?.recentBids?.length ?? 0;
  const [feedRef, feedCount] = useFitCount(Math.min(bidCount, 7), `${screenLang}-${live?.event.status ?? ""}`);

  if (!live) return <div className="engager"><p><Line mode={screenLang} k="screen.loading" /> {error}</p></div>;
  const ccy = parseCurrency(live.event.currency);
  const money = (n: number) => formatAmount(n, ccy);
  const joinUrl = live.event.joinUrl;
  const isLive = live.event.status === "open";
  const closed = live.event.status === "closed";
  const tz = live.event.timezone || DEFAULT_EVENT_TZ;
  const needs = live.needs ?? [];
  const spotlightNeed = needs.find((n) => n.id === live.event.spotlightNeedId) ?? null;
  const donorsOn = live.event.donorRecognition !== false && live.event.topDonorsOnScreen !== false;
  const spotlightDonors = Boolean(live.event.spotlightTopDonors) && live.event.donorRecognition !== false;
  const projects = live.projects ?? [];
  const primaryProject = projects[0] ?? null;
  const baseFrame = bigScreenFrame(step, needs.length, Boolean(spotlightNeed), pinNeeds, donorsOn, spotlightDonors, projects.length);
  const frame = pinProject && primaryProject && !spotlightNeed && !spotlightDonors ? "projects" : baseFrame;
  const topDonors = live.topDonors ?? [];
  const serverNow = Date.now() + clockOffsetMs + clockTick * 0;
  const clock = auctionClock({
    status: live.event.status,
    startsAt: live.event.startsAt,
    endsAt: live.event.endsAt,
    now: serverNow,
    closedEarly: live.event.closedEarly,
  });
  const featuredNeed = spotlightNeed ?? (needs.length ? needs[step % needs.length] : null);
  const raised = raisedSplit(live.stats);
  const showSplit = needs.length > 0 || raised.donations > 0;
  const celebrate = needs.find((n) => n.id === celebrateId) ?? null;
  const ticker = live.recentPledges ?? [];
  const highlight = closed
    ? topLot(items)
    : ((pinned && items.find((it) => it.id === pinned)) || spotlightAt(step, items, live.recentBids));
  const sponsors = [...new Map(items.filter((i) => i.sponsor).map((i) => [i.sponsor!.id, i.sponsor!])).values()];
  const curPage = page % pages;
  const pageItems = boardSize.w ? pageSlice(items, curPage, fit.perPage) : [];
  // A card shorter than its text would hide the price. Show whole rows, or none.
  const rowBudget = cardH >= minCardH
    ? Math.floor((Math.max(0, boardSize.h) + GRID_GAP) / (cardH + GRID_GAP))
    : 0;
  const shown = pageItems.slice(0, Math.max(0, rowBudget) * fit.cols);
  const pageLabel = (lang: "en" | "th" | "de") => translate(lang, "screen.page", { n: curPage + 1, m: pages });

  return (
    <div className={`engager lang-${screenLang}${isLive ? " is-live" : ""}${closed ? " is-closed" : ""}${flash ? " bid-flash" : ""}${reduceMotion ? " reduce-motion" : ""}${spotlightNeed ? " is-spotlight" : ""}`}>
      <header>
        <div className="engager-brand">
          <BrandMark />
          <span className="engager-slash" aria-hidden="true" />
          <div className="engager-titleblock">
            <TitleLockup
              title={live.event.title}
              thai={screenLang === "both" || screenLang === "th" ? translate("th", "screen.titleTh") : null}
            />
            <p className={`live-status${closed ? " is-closed" : ""}`}>
              <span className="live-status-dot" aria-hidden="true" />
              {screenLang === "both" ? (
                <span className="bi">
                  <span>{translate("en", closed ? "screen.closed" : "screen.live")}</span>
                  <span className="live-status-sep" aria-hidden="true">·</span>
                  <small lang="th">{translate("th", closed ? "screen.closed" : "screen.live")}</small>
                </span>
              ) : (
                <Line mode={screenLang} k={closed ? "screen.closed" : "screen.live"} />
              )}
            </p>
          </div>
        </div>
        <div className="engager-bar-meta">
          {joinUrl && <JoinAt mode={screenLang} where={shortJoin(joinUrl)} />}
          <span className="engager-bar-site">
            {brand.name} · {brand.siteHost}
          </span>
        </div>
      </header>
      <div className="engager-stage">
      {primaryProject && (
        <SchoolMissionBar
          project={primaryProject}
          money={money}
          screenLang={screenLang}
          reduceMotion={reduceMotion}
          pulse={missionPulse}
        />
      )}
      {closed ? (
        <ClosedHero
          screenLang={screenLang}
          total={money(showSplit ? raised.total : live.stats.totalHighBids)}
          bids={live.stats.totalBids}
          lots={live.stats.itemCount}
          donors={live.stats.donorCount ?? 0}
          closedEarly={Boolean(live.event.closedEarly)}
          donations={donationEndParts({
            needsEndsAt: live.event.needsEndsAt,
            auctionEndsAt: live.event.endsAt,
            timezone: tz,
            now: serverNow,
          })}
        />
      ) : roomMain({ countdownTakeover: clock.takeover, paddleStatus: live.paddle?.status }) !== "countdown" && (
        <AuctionClock
          startsAt={live.event.startsAt}
          endsAt={live.event.endsAt}
          status={live.event.status}
          closedEarly={live.event.closedEarly}
          needsEndsAt={live.event.needsEndsAt}
          timezone={live.event.timezone}
          now={serverNow}
          reduceMotion={reduceMotion}
          screenLang={screenLang}
          extendedNotice={antiSnipeExtended}
        />
      )}

      {roomMain({ countdownTakeover: clock.takeover, paddleStatus: live.paddle?.status }) === "paddle" && live.paddle ? (
        <PaddleStage paddle={live.paddle} ccy={ccy} reduceMotion={reduceMotion} screenLang={screenLang} />
      ) : roomMain({ countdownTakeover: clock.takeover, paddleStatus: live.paddle?.status }) === "countdown" ? (
        <Finale
          screenLang={screenLang}
          seconds={clock.seconds}
          reduceMotion={reduceMotion}
          total={money(showSplit ? raised.total : live.stats.totalHighBids)}
          lots={[...items]
            .filter((it) => it.bidCount > 0)
            .sort((a, b) => b.highBid - a.highBid || a.sortOrder - b.sortOrder)
            .slice(0, 4)
            .map((it) => ({ id: it.id, title: it.title, amount: money(it.highBid), leader: it.highBidder }))}
        />
      ) : (
      <div className="engager-main">
      <div className="engager-top">
        {!closed && (
        <section className={`panel totals${flash ? " bid-flash" : ""}`}>
          <p className="muted"><Line mode={screenLang} k="screen.raised" /></p>
          <p className="huge">{money(showSplit ? raised.total : live.stats.totalHighBids)}</p>
          <p className="muted">
            <Dual
              mode={screenLang}
              text={(lang) => {
                const parts = [
                  countLabel(lang, "bid.oneBid", "bid.bids", live.stats.totalBids),
                  countLabel(lang, "bid.oneLot", "bid.lots", live.stats.itemCount),
                ];
                if ((live.stats.donorCount ?? 0) > 0) parts.push(countLabel(lang, "screen.oneDonor", "screen.donors", live.stats.donorCount ?? 0));
                return parts.join(" · ");
              }}
            />
          </p>
        </section>
        )}

        <section className={`panel highlight${flash ? " bid-flash" : ""}${frame === "needs" ? " is-need" : ""}${frame === "donors" ? " is-donors" : ""}${frame === "projects" ? " is-project" : ""}`}>
          {frame === "projects" && projects[0] ? (
            <div className="project-spot">
              {projects[0].photoUrl ? (
                <img className="project-photo" src={assetUrl(projects[0].photoUrl)} alt="" />
              ) : (
                <div className="project-photo-pending" role="img">
                  <Line mode={screenLang} k="project.photoPending" />
                </div>
              )}
              <div>
                <p className="muted"><Line mode={screenLang} k="screen.project" />{projects[0].placeholder ? " · " : ""}{projects[0].placeholder && <Line mode={screenLang} k="project.placeholder" />}</p>
                <h2><Dual mode={screenLang} text={(lang) => seedText(projects[0].copyKey, "title", projects[0].title, lang)} /></h2>
                <p className="big-amount">{projects[0].percent}%</p>
                <p className="spot-label"><Line mode={screenLang} k="project.roomGive" /></p>
                <p className="muted spot-sub">
                  <Line mode={screenLang} k="screen.projectProgress" vars={{ percent: projects[0].percent }} />
                  {" · "}
                  {money(projects[0].raised)} / {money(projects[0].target)}
                </p>
                {projects[0].countsAuction && (projects[0].auctionRaised ?? 0) > 0 && (
                  <p className="muted spot-sub">
                    <Line mode={screenLang} k="project.auction" />
                    {" · "}
                    {money(projects[0].auctionRaised ?? 0)}
                  </p>
                )}
              </div>
            </div>
          ) : frame === "donors" ? (
            <div className="donor-spot">
              <p className="muted">{spotlightDonors ? <Line mode={screenLang} k="screen.donorsSpot" /> : <Line mode={screenLang} k="screen.topDonors" />}</p>
              {topDonors[0] ? (
                <>
                  <h2 className={rising.includes(topDonors[0].name) ? "is-rise" : ""}>{topDonors[0].name}</h2>
                  {topDonors[0].amount != null && <p className="big-amount">{money(topDonors[0].amount)}</p>}
                  <p className="muted spot-sub"><Line mode={screenLang} k="screen.largest" /></p>
                </>
              ) : (
                <p className="muted"><Line mode={screenLang} k="screen.topEmpty" /></p>
              )}
            </div>
          ) : frame === "needs" && featuredNeed ? (
            <NeedSpotlight need={featuredNeed} money={money} spotlight={Boolean(spotlightNeed)} screenLang={screenLang} />
          ) : closed ? (
            <div className="highlight-row is-result">
              <div className="highlight-text">
                <p className="muted"><Line mode={screenLang} k="screen.topLot" /></p>
                {highlight ? (
                  <h2 className="lot-title">{highlight.title}</h2>
                ) : (
                  <p className="muted"><Line mode={screenLang} k="screen.noBidsClosed" /></p>
                )}
              </div>
              {highlight && (
                <div className="highlight-sale">
                  <p className="spot-sale">
                    <span className="spot-label"><Dual mode={screenLang} text={(lang) => spotLabel(lang, highlight, true)} /></span>
                    <span className="big-amount">{money(spotAmount(highlight))}</span>
                  </p>
                  {highlight.bidCount > 0 && (
                    <p className="muted spot-sub">
                      <Dual mode={screenLang} text={(lang) => translate(lang, "screen.wonBy", { name: highlight.highBidder ?? "—" })} />
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : highlight ? (
            <div className="highlight-row">
              {highlight.photoUrl && <img className="highlight-photo" src={assetUrl(highlight.photoUrl)} alt="" />}
              <div className="highlight-text">
                <p className="muted">{hot.includes(highlight.id) ? <>🔥 <Line mode={screenLang} k="screen.hot" /></> : <Line mode={screenLang} k="screen.featuring" />}</p>
                <h2 className="lot-title">{highlight.title}</h2>
                <SponsorBadge sponsor={highlight.sponsor} size="lg" mode={screenLang} />
                <p className="spot-label"><Dual mode={screenLang} text={(lang) => spotLabel(lang, highlight, false)} /></p>
                <p className="big-amount">{money(spotAmount(highlight))}</p>
                <p className="muted spot-sub"><Dual mode={screenLang} text={(lang) => spotSub(lang, highlight, false)} /></p>
              </div>
            </div>
          ) : (
            <p className="muted"><Line mode={screenLang} k="screen.addItems" /></p>
          )}
        </section>

        {joinUrl && !closed && (
          <section className="panel join-qr">
            <p className="join-qr-title">
              <Line mode={screenLang} k={primaryProject ? "screen.scanSchool" : "screen.scan"} />
            </p>
            <p className="join-qr-sub">
              <Line mode={screenLang} k="screen.scanSub" />
            </p>
            <div className="join-qr-code">
              <QRCodeSVG value={joinUrl} size={230} marginSize={2} level="M" title={`${translate(screenLang === "de" ? "de" : "en", primaryProject ? "screen.scanSchool" : "screen.scan")}: ${joinUrl}`} />
            </div>
            <p className="join-qr-url">{shortJoin(joinUrl)}</p>
          </section>
        )}
      </div>

      {activity && (
        <div
          key={activity.id}
          className={`engager-callout is-${activity.kind}${activity.funded ? " is-funded" : ""}${reduceMotion ? " is-still" : ""}`}
          role="status"
          aria-live="polite"
        >
          <span className="engager-callout-icon" aria-hidden="true">
            {activity.kind === "gewerk" ? (activity.funded ? "🏆" : "🏫") : activity.kind === "pledge" ? "💛" : "🔥"}
          </span>
          <span className="engager-callout-text">
            <Dual mode={screenLang} text={activity.renderText} />
          </span>
          <strong className="engager-callout-amount">{activity.amount}</strong>
        </div>
      )}

      {milestone && (
        <div className={`milestone-celebrate${reduceMotion ? " is-still" : ""}`} role="status" aria-live="assertive">
          {!reduceMotion && (
            <div className="paddle-confetti" aria-hidden="true">
              {Array.from({ length: 18 }, (_, i) => (
                <i key={i} />
              ))}
            </div>
          )}
          <div className="milestone-card">
            <p className="milestone-kicker">
              <span aria-hidden="true">{milestone.percent === 100 ? "🏆" : "🎉"}</span>{" "}
              <Line mode={screenLang} k="screen.milestoneKicker" />
            </p>
            <h2 className="milestone-pct">
              <Line mode={screenLang} k="screen.milestoneTitle" vars={{ percent: milestone.percent }} />
            </h2>
            <p className="milestone-sub">
              <Line mode={screenLang} k={MILESTONE_KEY[milestone.percent]} />
            </p>
            <p className="milestone-figures">
              <strong>{money(milestone.raised)}</strong> / {money(milestone.target)}
            </p>
          </div>
        </div>
      )}

      {ticker.length > 0 && (
        <div className="pledge-ticker-wrap">
          <div className={`pledge-ticker${reduceMotion ? " is-static" : ""}`} aria-live="polite">
            {(reduceMotion ? ticker.slice(0, 1) : [...ticker, ...ticker]).map((p, i) => (
              <span key={`${p.id}-${i}`}>
                <Dual mode={screenLang} text={(lang) => pledgeLine(lang, p, money)} />
              </span>
            ))}
          </div>
        </div>
      )}

      {celebrate && (
        <div className={`fund-celebrate${reduceMotion ? " is-still" : ""}`} role="status">
          <p><Line mode={screenLang} k="screen.fully" /></p>
          <h2>{celebrate.title}</h2>
          <p className="big-amount">{money(celebrate.raised)}</p>
        </div>
      )}

      <div className="engager-bottom">
        <section className="panel items-board">
          <div className="board-head">
            <h3>
              {frame === "projects" ? <Line mode={screenLang} k="screen.gewerke" /> : frame === "donors" ? <Line mode={screenLang} k="screen.topDonors" /> : frame === "needs" ? <Line mode={screenLang} k="screen.fundBoard" /> : closed ? <Line mode={screenLang} k="screen.results" /> : <Line mode={screenLang} k="screen.allItems" />}{" "}
              <span className="muted">({frame === "projects" ? (projects[0]?.gewerke.length ?? 0) : frame === "donors" ? topDonors.length : frame === "needs" ? needs.length : items.length})</span>
            </h3>
            {frame === "auction" && pages > 1 && (
              <div className="board-pager" aria-label={pageLabel(screenLang === "de" ? "de" : "en")}>
                <span className="muted">
                  {curPage * fit.perPage + 1}–{Math.min(items.length, (curPage + 1) * fit.perPage)} of {items.length}
                </span>
                <span className="board-dots" aria-hidden="true">
                  {Array.from({ length: pages }, (_, i) => (
                    <i key={i} className={i === curPage ? "is-on" : undefined} />
                  ))}
                </span>
              </div>
            )}
          </div>
          <div className="board-body" ref={boardRef}>
          {frame === "projects" && projects[0] ? (
            <div className="project-scene">
              <SchoolBuilding
                variant="room"
                trades={projects[0].gewerke}
                nameOf={(g) => <Dual mode={screenLang} text={(lang) => seedText(g.copyKey, "title", g.title, lang)} />}
              />
              {(projects[0].publicDonors?.length ?? 0) > 0 && (
                <p className="project-public">
                  <Line mode={screenLang} k="donate.supported" />
                  {" · "}
                  {projects[0].publicDonors!.map((d) => (d.amount != null ? `${d.name} ${money(d.amount)}` : d.name)).join(" · ")}
                </p>
              )}
              {(projects[0].anonymousGifts ?? 0) > 0 && (
                <p className="muted project-public">
                  <Line
                    mode={screenLang}
                    k={(projects[0].anonymousGifts ?? 0) === 1 ? "donate.anonGift" : "donate.anonGifts"}
                    vars={{ n: projects[0].anonymousGifts ?? 0 }}
                  />
                </p>
              )}
            </div>
          ) : frame === "donors" ? (
            <ol className="donor-board">
              {topDonors.map((d) => (
                <li key={`${d.rank}-${d.name}`} className={`tier-${d.tier}${rising.includes(d.name) ? " is-rise" : ""}`}>
                  <span className="donor-rank">{d.rank}</span>
                  <span className="donor-name">{d.name}</span>
                  {d.amount != null && <strong>{money(d.amount)}</strong>}
                </li>
              ))}
              {topDonors.length === 0 && <li className="muted"><Line mode={screenLang} k="screen.noDonors" /></li>}
            </ol>
          ) : frame === "needs" ? (
            <ul className="need-board">
              {needs.map((n) => (
                <li key={n.id} className={n.id === featuredNeed?.id ? "is-on" : ""}>
                  <div className="need-board-top">
                    {n.photoUrl ? <img src={assetUrl(n.photoUrl)} alt="" /> : <span className="board-thumb" aria-hidden="true">🎁</span>}
                    <div>
                      <p className="board-title">{n.title}</p>
                      <p className="board-meta">{n.beneficiary}</p>
                    </div>
                    <p className="board-amount">{money(n.raised)}</p>
                  </div>
                  <div className="need-bar" role="progressbar" aria-valuenow={Math.round(n.barPercent)} aria-valuemin={0} aria-valuemax={100} aria-label={fundedPhrase("en", n)}>
                    <span style={{ width: `${n.barPercent}%` }} />
                  </div>
                  <p className="board-meta">
                    <Dual
                      mode={screenLang}
                      text={(lang) => `${fundedPhrase(lang, n)} · ${countLabel(lang, "screen.oneDonor", "screen.donors", n.donorCount)}`}
                    />
                  </p>
                </li>
              ))}
            </ul>
          ) : (
          <ul
            className="board-grid"
            key={reduceMotion ? "static" : `p-${curPage}`}
            style={{ gridTemplateColumns: `repeat(${fit.cols}, minmax(0, 1fr))`, gridAutoRows: `${cardH}px`, ["--card-h" as string]: `${cardH}px` }}
          >
            {shown.map((it) => {
              const isHot = !closed && hot.includes(it.id);
              const rank = closed ? undefined : rankOf.get(it.id);
              return (
                <li
                  key={it.id}
                  className={`board-item${flashItem === it.id ? " is-flash" : ""}${glowItem === it.id ? " is-glow" : ""}${isHot ? " is-hot" : ""}`}
                >
                  {rank != null && <span className={`board-rank rank-${rank}`}>{rank}</span>}
                  {it.photoUrl ? <img src={assetUrl(it.photoUrl)} alt="" /> : <span className="board-thumb" aria-hidden="true">🎁</span>}
                  <div>
                    <p className="board-title">
                      {isHot && !rank && <span className="hot-badge"><Line mode={screenLang} k="screen.hotBadge" /></span>}
                      {it.title}
                    </p>
                    <p className="board-amount">{money(it.bidCount ? it.highBid : it.startingBid)}</p>
                    <p className="board-meta"><Dual mode={screenLang} text={(lang) => cardMeta(lang, it, closed)} /></p>
                  </div>
                </li>
              );
            })}
          </ul>
          )}
          </div>
        </section>

        {!closed && (
        <section className="panel feed">
          <h3><Line mode={screenLang} k="screen.latest" /></h3>
          {live.recentBids.length === 0 ? (
            <p className="muted"><Line mode={screenLang} k="screen.firstBid" /></p>
          ) : (
            <ul ref={feedRef}>
              {live.recentBids.slice(0, feedCount).map((b, i) => (
                <li key={`${b.createdAt}-${i}`} className={i === 0 ? "is-latest" : undefined}>
                  <strong>{money(b.amount)}</strong>
                  <span>
                    <b className="lot-title">{b.itemTitle}</b>
                    <small>{b.guestName}</small>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        )}
      </div>
      </div>
      )}
      </div>

      {sponsors.length > 0 && <SponsorStrip sponsors={sponsors} reduceMotion={reduceMotion} screenLang={screenLang} />}
    </div>
  );
}
