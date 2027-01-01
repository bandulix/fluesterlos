import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, apiIdempotent, clearGuestToken, createIdempotencyKey, getGuestToken, GuestMe, LiveItem, maskPhone, Need } from "../lib/api";
import { joinPathWithDeepLink } from "../lib/joinLogic";
import { pledgedNeedIds, pledgeTotal, raisedSplit, recognitionMoves } from "../lib/pledgeLogic";
import { formatAmount, parseCurrency } from "../lib/money";
import { useLive } from "../lib/useLive";
import {
  effectiveAmount,
  filterCounts,
  filterItems,
  FilterKey,
  ItemStatus,
  minNextBid,
  newlyOutbid,
  statusAt,
  statusMap,
  stepAmount,
  vibrate,
  wonItems,
} from "../lib/bidLogic";
import { formatTimeInZone } from "../lib/time";
import { plural, t } from "../i18n";
import { seedText } from "../lib/projectCopy";
import { Toast, ToastMessage } from "../components/Toast";
import { BrandFooter } from "../components/BrandFooter";
import { MyTotalBar } from "../components/MyTotalBar";
import { useBottomBarSpace } from "../guest/useBottomBarSpace";
import { GuestHeader } from "../guest/GuestHeader";
import { ConnectionBanner } from "../guest/ConnectionBanner";
import { ItemCard } from "../guest/ItemCard";
import { FilterChips } from "../guest/FilterChips";
import { NameNudge } from "../guest/NameNudge";
import { GuestMenu } from "../guest/GuestMenu";
import { SwitchConfirm } from "../guest/SwitchConfirm";
import { InstallHint } from "../guest/InstallHint";
import { NeedCard, PledgeDraft } from "../guest/NeedCard";
import { RecognitionEditor } from "../guest/RecognitionEditor";
import { TopDonorsList } from "../guest/TopDonors";
import { PaddleCard } from "../guest/PaddleCard";
import { OutbidBanner } from "../guest/OutbidBanner";
import { BidHistorySheet, type HistoryBid } from "../guest/BidHistorySheet";
import { MaxBidSheet } from "../guest/MaxBidSheet";
import { BidBar } from "../guest/BidBar";
import { relativeAgo } from "../lib/p2";
import { useNow } from "../guest/useNow";
import "../guest/guest.css";

type BidError = Error & { body?: { currentHigh?: number; minNext?: number; outbid?: boolean; sold?: boolean } };

function agoLabel(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  const ago = relativeAgo(s);
  return t(ago.key, ago.n != null ? { n: ago.n } : undefined);
}

function BottomStack({ children }: { children: React.ReactNode }) {
  const ref = useBottomBarSpace<HTMLDivElement>();
  return (
    <div ref={ref} className="g-bottom-stack">
      {children}
    </div>
  );
}

const nudgeKey = (code: string) => `fl_name_nudge_${code.toLowerCase()}`;
const prefetchInvoice = () => import("./InvoicePage");

export function BidPage() {
  const { code = "" } = useParams();
  const nav = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const deepItemId = searchParams.get("item");
  const deepHandled = useRef<string | null>(null);
  const token = getGuestToken(code);
  const { live, error, connectionState, refresh, flashKey, lastBid, lastPledge, pledgeKey, extendedKey, clockOffsetMs } = useLive(code);
  const now = useNow(clockOffsetMs);
  const [antiSnipeExtended, setAntiSnipeExtended] = useState(false);
  const [me, setMe] = useState<GuestMe | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [filter, setFilter] = useState<FilterKey>("all");
  const [category, setCategory] = useState<"auction" | "donate" | "donors">("auction");
  const [rising, setRising] = useState<string[]>([]);
  const prevDonors = useRef<{ name: string; rank: number }[]>([]);
  const donorsSeen = useRef(false);
  const [donateFilter, setDonateFilter] = useState<"all" | "mine">("all");
  const [openNeed, setOpenNeed] = useState<string | null>(null);
  const [fundedId, setFundedId] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [outbid, setOutbid] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ id: string; text: string } | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [nudgeDismissed, setNudgeDismissed] = useState(() => localStorage.getItem(nudgeKey(code)) === "1");
  const [editName, setEditName] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [history, setHistory] = useState<{ bids: HistoryBid[]; soClose: { amount: number } | null } | null>(null);
  const [maxFor, setMaxFor] = useState<string | null>(null);
  const [liveLot, setLiveLot] = useState<string | null>(null);
  const prevStatus = useRef<Record<string, ItemStatus> | null>(null);
  const clearToast = useCallback(() => setToast(null), []);
  const say = useCallback((text: string) => setToast({ id: Date.now(), text }), []);

  const loadMe = useCallback(async () => {
    const res = await api<GuestMe>(`/api/events/${code}/me`, {}, token);
    if (!res.guest) {
      clearGuestToken(code);
      nav(joinPathWithDeepLink(code, { search: location.search }), { replace: true });
      return;
    }
    setMe(res);
  }, [code, token, nav, location.search]);

  useEffect(() => {
    if (!token) nav(joinPathWithDeepLink(code, { search: location.search }), { replace: true });
    else loadMe().catch(() => undefined);
  }, [token, code, nav, loadMe, location.search]);

  // Deep-link from a physical table QR (?item=<id>): scroll to and highlight that lot.
  useEffect(() => {
    if (!deepItemId || !live || deepHandled.current === deepItemId) return;
    const match = live.items.find((it) => it.id === deepItemId);
    if (!match) return;
    deepHandled.current = deepItemId;
    setCategory("auction");
    setFilter("all");
    setLiveLot(match.id);
    setFlashId(match.id);
    const scrollId = window.setTimeout(() => {
      document.getElementById(`item-${match.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 120);
    const clearId = window.setTimeout(() => setFlashId((cur) => (cur === match.id ? null : cur)), 2400);
    return () => {
      window.clearTimeout(scrollId);
      window.clearTimeout(clearId);
    };
  }, [deepItemId, live]);

  // Outbid detection: winning → outbid since the last update.
  const statuses = useMemo(() => (live && me ? statusMap(live.items, me) : null), [live, me]);
  useEffect(() => {
    if (!statuses) return;
    const prev = prevStatus.current;
    prevStatus.current = statuses;
    if (!prev) return;
    const lost = newlyOutbid(prev, statuses);
    if (lost.length) {
      setOutbid(lost[0]);
      vibrate([80, 60, 80]);
    }
  }, [statuses]);

  // Brief highlight of the item that just got a bid.
  useEffect(() => {
    if (!flashKey || !lastBid) return;
    setFlashId(lastBid.itemId);
    const id = window.setTimeout(() => setFlashId(null), 900);
    return () => window.clearTimeout(id);
  }, [flashKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Anti-sniping +2 min extension indicator (from SSE broadcast).
  useEffect(() => {
    if (!extendedKey) return;
    setAntiSnipeExtended(true);
    const id = window.setTimeout(() => setAntiSnipeExtended(false), 20_000);
    return () => window.clearTimeout(id);
  }, [extendedKey]);

  const eventStatus = live ? statusAt(live.event, now) : "scheduled";
  useEffect(() => {
    if (eventStatus !== "closed") return;
    prefetchInvoice().catch(() => undefined);
    setFilter((f) => (f === "mine" ? "all" : f)); // "Mine" isn't offered after the close
    setEditName(false);
  }, [eventStatus]);

  // "✓ Saved" replaces the name form briefly, then folds away.
  useEffect(() => {
    if (!savedName) return;
    const id = window.setTimeout(() => setSavedName(null), 2600);
    return () => window.clearTimeout(id);
  }, [savedName]);

  useEffect(() => {
    const donors = live?.topDonors ?? [];
    if (!donorsSeen.current) {
      donorsSeen.current = true;
      prevDonors.current = donors;
      return;
    }
    const moved = recognitionMoves(prevDonors.current, donors);
    prevDonors.current = donors;
    if (!moved.length) return;
    setRising(moved);
    const id = window.setTimeout(() => setRising([]), 4000);
    return () => window.clearTimeout(id);
  }, [live?.topDonors]);

  useEffect(() => {
    if (!pledgeKey || !lastPledge?.hitTarget) return;
    setFundedId(lastPledge.needId);
    setCategory("donate");
    setOpenNeed(lastPledge.needId);
    const id = window.setTimeout(() => setFundedId(null), 8000);
    return () => window.clearTimeout(id);
  }, [pledgeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const undoPledge = useCallback(
    async (pledgeId: string) => {
      setToast(null);
      try {
        await api(`/api/events/${code}/pledges/${pledgeId}`, { method: "DELETE" }, token);
        say(t("donate.undone"));
        await loadMe().catch(() => undefined);
      } catch (err) {
        const status = (err as { status?: number }).status;
        say(status === 409 || status === 404 ? t("donate.undoLate") : (err as Error).message);
      }
    },
    [code, token, loadMe, say],
  );

  const saveRecognition = useCallback(
    async (draft: { namedPublicly: boolean; publicName: string; showAmount: boolean }) => {
      setBusyId("recognition");
      try {
        await api(`/api/events/${code}/me/recognition`, { method: "PUT", body: JSON.stringify(draft) }, token);
        say(t("donate.recognitionSaved"));
        await loadMe().catch(() => undefined);
      } catch (err) {
        say((err as Error).message);
      } finally {
        setBusyId(null);
      }
    },
    [code, token, loadMe, say],
  );

  const onPledge = useCallback(
    async (need: Need, draft: PledgeDraft) => {
      const ccy = parseCurrency(live?.event.currency);
      setBusyId(need.id);
      try {
        const res = await api<{ pledgeId?: string; undoSeconds?: number; amount: number }>(
          `/api/events/${code}/pledges`,
          { method: "POST", body: JSON.stringify({ needId: need.id, ...draft }) },
          token,
        );
        const amount = res.amount;
        const pledgeId = res.pledgeId;
        const text = t("donate.toast", { amount: formatAmount(amount, ccy), title: need.title });
        setToast(
          pledgeId
            ? { id: Date.now(), text, ms: (res.undoSeconds ?? 10) * 1000, action: { label: t("bid.undo"), onClick: () => undoPledge(pledgeId) } }
            : { id: Date.now(), text },
        );
        vibrate(30);
        await loadMe().catch(() => undefined);
      } catch (err) {
        say((err as Error).message);
      } finally {
        setBusyId(null);
      }
    },
    [code, token, live?.event.currency, loadMe, undoPledge, say],
  );

  const undoBid = useCallback(
    async (bidId: string) => {
      setToast(null);
      try {
        await api(`/api/events/${code}/bids/${bidId}`, { method: "DELETE" }, token);
        say(t("bid.undone"));
        await loadMe().catch(() => undefined);
      } catch (err) {
        const status = (err as { status?: number }).status;
        say(status === 409 || status === 404 ? t("bid.undoTooLate") : (err as Error).message);
      }
    },
    [code, token, loadMe, say],
  );

  const onStep = useCallback(
    (itemId: string, dir: 1 | -1) => {
      const it = live?.items.find((x) => x.id === itemId);
      if (!it) return;
      setChosen((c) => ({ ...c, [itemId]: stepAmount(effectiveAmount(c[itemId], it), dir, it) }));
      setNotice((n) => (n?.id === itemId ? null : n));
    },
    [live],
  );

  const onBid = useCallback(
    async (it: LiveItem, amount: number) => {
      const ccy = parseCurrency(live?.event.currency);
      const idempotencyKey = createIdempotencyKey();
      setBusyId(it.id);
      setRetryingId(null);
      try {
        const res = await apiIdempotent<{
          bidId?: string;
          undoSeconds?: number;
          outbid?: boolean;
          extended?: boolean;
          endsAt?: string;
          idempotentReplay?: boolean;
        }>(
          `/api/events/${code}/bids`,
          { method: "POST", body: JSON.stringify({ itemId: it.id, amount }) },
          {
            guestToken: token,
            idempotencyKey,
            maxRetries: 2,
            onRetry: () => setRetryingId(it.id),
          },
        );
        if (res.outbid) setOutbid(it.id);
        if (res.extended) setAntiSnipeExtended(true);
        const text = res.extended
          ? t("bid.extendedToast")
          : t("bid.placedShort", { amount: formatAmount(amount, ccy), title: it.title });
        // Accidental-tap protection without an extra confirm step: a few seconds to take it back.
        const bidId = res.bidId;
        setToast(
          bidId
            ? { id: Date.now(), text, ms: (res.undoSeconds ?? 5) * 1000, action: { label: t("bid.undo"), onClick: () => undoBid(bidId) } }
            : { id: Date.now(), text },
        );
        vibrate(30);
        setChosen((c) => {
          const { [it.id]: _drop, ...rest } = c;
          return rest;
        });
        if (res.outbid) setOutbid(it.id);
        else if (outbid === it.id) setOutbid(null);
        setNotice((n) => (n?.id === it.id ? null : n));
        await loadMe().catch(() => undefined);
      } catch (err) {
        const body = (err as BidError).body;
        if (body?.outbid && body.minNext != null) {
          const text = t("bid.tooLow", { amount: formatAmount(Number(body.minNext), ccy) });
          setNotice({ id: it.id, text });
          setChosen((c) => ({ ...c, [it.id]: Number(body.minNext) }));
        } else say((err as Error).message);
      } finally {
        setBusyId(null);
        setRetryingId(null);
      }
    },
    [code, token, live?.event.currency, loadMe, outbid, undoBid, say],
  );

  async function saveName(name: string) {
    const res = await api<{ guest: NonNullable<GuestMe["guest"]> }>(
      `/api/events/${code}/me/name`,
      { method: "PUT", body: JSON.stringify({ name }) },
      token,
    );
    setMe((m) => (m ? { ...m, guest: { ...m.guest!, ...res.guest } } : m));
    setEditName(false);
    setSavedName(res.guest.name);
    // Confirmation as a toast (nothing in the list moves).
    say(t("name.savedInline", { name: res.guest.name }));
  }

  function dismissNudge() {
    localStorage.setItem(nudgeKey(code), "1");
    setNudgeDismissed(true);
  }

  async function switchUser() {
    await api(`/api/events/${code}/logout`, { method: "POST", body: "{}" }).catch(() => undefined);
    clearGuestToken(code);
    nav(`/e/${code}`, { replace: true });
  }

  if (!live) {
    return (
      <section className="g-page">
        <p className="g-loading" role="status">{error ? t("app.retrying") : t("app.loading")}</p>
      </section>
    );
  }

  const ccy = parseCurrency(live.event.currency);
  const watched = me?.watchedItemIds ?? [];
  const counts = filterCounts(live.items, me, watched);
  const visible = filterItems(live.items, filter, me, watched);
  const won = wonItems(live.items, me);
  const needs = live.needs ?? [];
  const myPledgeIds = pledgedNeedIds(me?.pledges);
  const myPledgeSum = pledgeTotal(me?.pledges);
  const myProjectSum = (me?.projectPledges ?? []).reduce((s, p) => s + p.amount, 0);
  const raised = raisedSplit(live.stats);
  const showSplit = needs.length > 0 || raised.donations > 0;
  const owes = won.length > 0 || myPledgeSum > 0 || myProjectSum > 0;
  const hasBid = (me?.bidItemIds?.length ?? 0) > 0 || myPledgeSum > 0 || myProjectSum > 0;
  const myNeeds = needs.filter((n) => myPledgeIds.includes(n.id));
  const donateNeeds = donateFilter === "mine" ? myNeeds : needs;
  const amountOn = (id: string) => (me?.pledges ?? []).filter((p) => p.needId === id).reduce((s, p) => s + p.amount, 0);
  const recognitionOn = live.event.donorRecognition !== false;
  const guestName = me?.guest?.name ?? "";
  const rec = me?.guest?.recognition;
  const needProps = {
    ccy,
    guestName,
    recognitionOn,
    initialName: rec,
  };
  const showNudge = Boolean(
    me?.guest &&
      eventStatus !== "closed" &&
      !savedName &&
      // The sheet waits until the bid toast (with Undo) is gone, so the two never overlap.
      (editName || (!me.guest.nameSet && !nudgeDismissed && hasBid && toast == null)),
  );
  const outbidItem = outbid ? live.items.find((x) => x.id === outbid) : undefined;
  const who = me?.guest
    ? `${me.guest.name}${me.guest.email ? ` (${me.guest.email})` : me.guest.phone ? ` (${maskPhone(me.guest.phone)})` : ""}`
    : "";
  const outbidVisible = Boolean(outbidItem && eventStatus === "open");

  return (
    <section className={`g-page g-board${showNudge ? " has-sheet" : ""}${toast ? " has-toast" : ""}${me?.guest ? " has-total-bar" : ""}`}>
      <GuestHeader
        title={live.event.title}
        status={eventStatus}
        startsAt={live.event.startsAt}
        endsAt={live.event.endsAt}
        now={now}
        timezone={live.event.timezone}
        closedEarly={live.event.closedEarly}
        extendedNotice={antiSnipeExtended}
        menu={
          me?.guest ? (
            <GuestMenu
              who={me.guest.name}
              email={me.guest.email}
              projectsHref={(live.projects?.length ?? 0) > 0 ? `/e/${code}/projects` : undefined}
              payHref={eventStatus === "closed" && owes ? `/e/${code}/invoice` : undefined}
              onChangeName={eventStatus !== "closed" ? () => setEditName(true) : undefined}
              onSwitch={switchUser}
            />
          ) : null
        }
      />

      <ConnectionBanner state={connectionState} onRetry={() => void refresh()} />

      {(() => {
        const lost = live.items.find((it) => watched.includes(it.id) && statuses?.[it.id] === "outbid" && outbid !== it.id);
        if (lost) return <p className="g-watch-nudge" role="status">{t("watch.outbid", { title: lost.title })}</p>;
        const left = Date.parse(live.event.endsAt) - now;
        const soon = eventStatus === "open" && left > 0 && left <= 5 * 60_000
          ? live.items.find((it) => watched.includes(it.id) && !it.closed)
          : undefined;
        return soon ? <p className="g-watch-nudge" role="status">{t("watch.closing", { title: soon.title })}</p> : null;
      })()}

      {outbidItem && outbidVisible && (
        <OutbidBanner
          title={outbidItem.title}
          amountLabel={formatAmount(outbidItem.bidCount ? outbidItem.highBid : outbidItem.startingBid, ccy)}
          actionLabel={t("bid.button", { amount: formatAmount(minNextBid(outbidItem), ccy) })}
          onJump={() => {
            const el = document.getElementById(`item-${outbidItem.id}`);
            el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
            window.setTimeout(() => el?.querySelector<HTMLButtonElement>(".g-bid")?.focus(), 280);
          }}
          onClose={() => setOutbid(null)}
        />
      )}

      <div className="g-content">
        {eventStatus === "closed" && (
          <div className={`g-result${owes ? " is-won" : ""}`}>
            {owes ? (
              <>
                <div>
                  <strong className="g-result-title">
                    {won.length ? `🎉 ${plural("bid.wonCtaOne", "bid.wonCta", won.length)}` : t("bid.pledgesReady")}
                  </strong>
                  <span>{t("bid.thanks")}</span>
                </div>
                <Link to={`/e/${code}/invoice`} className="g-primary g-primary-inline" onMouseEnter={prefetchInvoice}>
                  {t("bid.payNow")}
                </Link>
              </>
            ) : (
              <span>{t("bid.closedNoWin")}</span>
            )}
          </div>
        )}

        {eventStatus === "scheduled" && (
          <p className="g-info">{t("bid.notStarted", { time: formatTimeInZone(live.event.startsAt, live.event.timezone || "Asia/Bangkok") })}</p>
        )}

        {showNudge && me?.guest && (
          <NameNudge
            sheet
            currentName={me.guest.name}
            onSave={saveName}
            autoFocus={editName}
            onDismiss={() => (editName ? setEditName(false) : dismissNudge())}
          />
        )}

        {live.paddle && live.paddle.status !== "ended" && (
          <PaddleCard
            paddle={live.paddle}
            ccy={ccy}
            busy={busyId === "paddle"}
            onRaise={(amount) => {
              const ccyNow = parseCurrency(live.event.currency);
              setBusyId("paddle");
              api<{ pledgeId?: string; undoSeconds?: number; amount: number }>(
                `/api/events/${code}/paddle`,
                { method: "POST", body: JSON.stringify({ amount }) },
                token,
              )
                .then((res) => {
                  const text = t("paddle.toast", { amount: formatAmount(res.amount, ccyNow) });
                  setToast(
                    res.pledgeId
                      ? { id: Date.now(), text, ms: (res.undoSeconds ?? 10) * 1000, action: { label: t("bid.undo"), onClick: () => undoPledge(res.pledgeId!) } }
                      : { id: Date.now(), text },
                  );
                  vibrate(30);
                  return loadMe();
                })
                .catch((err) => say((err as Error).message))
                .finally(() => setBusyId(null));
            }}
          />
        )}

        {/* Compact clickable School Building progress strip inviting auction bidders to fund the building too */}
        {live.projects?.[0] && (() => {
          const sp = live.projects[0];
          const spPct = Math.max(0, Math.min(100, sp.percent));
          return (
            <Link className="g-school-strip" to={`/e/${code}/projects`}>
              <div className="g-school-strip-top">
                <span className="g-school-strip-title">
                  <span aria-hidden="true">🏫</span>{" "}
                  <strong>{seedText(sp.copyKey, "title", sp.title)}</strong>
                </span>
                <span className="g-school-strip-pct">{spPct}%</span>
              </div>
              <div className="g-progress g-school-strip-bar" aria-hidden="true">
                <span style={{ width: `${spPct}%` }} />
              </div>
              <div className="g-school-strip-foot">
                <span className="g-school-strip-figures">
                  {formatAmount(sp.raised, ccy)} / {formatAmount(sp.target, ccy)}
                </span>
                <span className="g-school-strip-cta">{t("bid.schoolStripCta")}</span>
              </div>
            </Link>
          );
        })()}

        {/* Two clear offer categories: Auction Lots & Vouchers vs School Building Gewerke */}
        <nav className="g-offer-grid" aria-label={t("offers.label")}>
          <button
            type="button"
            className={`g-offer-card${category === "auction" ? " is-active" : ""}`}
            aria-current={category === "auction" ? "page" : undefined}
            onClick={() => setCategory("auction")}
          >
            <span className="g-offer-kicker">{plural("bid.oneLot", "bid.lots", live.items.length)}</span>
            <strong>{t("offers.auctionTitle")}</strong>
            <span className="g-offer-sub">{t("offers.auctionSub")}</span>
          </button>
          <Link className="g-offer-card" to={`/e/${code}/projects`}>
            <span className="g-offer-kicker">
              {(live.projects?.length ?? 0) > 0
                ? `${live.projects![0].percent}% · ${t("project.remaining", { amount: formatAmount(live.projects![0].remaining, ccy) })}`
                : t("project.fundCta")}
            </span>
            <strong>
              {(live.projects?.length ?? 0) > 0
                ? `${t("offers.schoolTitle")} — ${seedText(live.projects![0].copyKey, "title", live.projects![0].title)}`
                : t("offers.schoolTitle")}
            </strong>
            <span className="g-offer-sub">{t("offers.schoolSub")}</span>
          </Link>
        </nav>

        {eventStatus !== "closed" && (
          <p className="g-checkout-note">{t("checkout.earlyNote")}</p>
        )}

        <div className="g-switch" role="tablist" aria-label={t("cat.label")}>
          <button type="button" role="tab" aria-selected={category === "auction"} className={category === "auction" ? "is-active" : ""} onClick={() => setCategory("auction")}>
            {t("cat.auction")}
          </button>
          <button type="button" role="tab" aria-selected={category === "donate"} className={category === "donate" ? "is-active" : ""} onClick={() => setCategory("donate")}>
            {t("cat.donate")}
          </button>
          {recognitionOn && (
            <button type="button" role="tab" aria-selected={category === "donors"} className={category === "donors" ? "is-active" : ""} onClick={() => setCategory("donors")}>
              {t("cat.donors")}
            </button>
          )}
        </div>

        {(eventStatus === "open" || showSplit) && (
          <div className="g-raised">
            <span className="g-price-label">{t("bid.raised")}</span>
            <strong>{formatAmount(showSplit ? raised.total : live.stats.totalHighBids, ccy)}</strong>
            <span className="g-muted">
              {showSplit
                ? t("bid.raisedSplit", { auction: formatAmount(raised.auction, ccy), donations: formatAmount(raised.donations, ccy) })
                : t("bid.raisedCaption", {
                    bids: plural("bid.oneBid", "bid.bids", live.stats.totalBids),
                    lots: plural("bid.oneLot", "bid.lots", live.stats.itemCount),
                  })}
            </span>
          </div>
        )}

        {category === "auction" && (counts.mine > 0 || counts.watching > 0 || myNeeds.length > 0 || filter !== "all") && (
          <FilterChips value={filter} counts={counts} closed={eventStatus === "closed"} onChange={setFilter} />
        )}

        {category === "donate" && (
          <div className="g-chips" role="tablist" aria-label={t("donate.section")}>
            <button type="button" className={`g-chip${donateFilter === "all" ? " is-active" : ""}`} onClick={() => setDonateFilter("all")}>
              {t("donate.filter.all")}
            </button>
            <button type="button" className={`g-chip${donateFilter === "mine" ? " is-active" : ""}`} onClick={() => setDonateFilter("mine")}>
              {t("donate.filter.mine")}
              {myNeeds.length > 0 && <span className="g-chip-count">{myNeeds.length}</span>}
            </button>
          </div>
        )}

        <p className="g-section">
          <span aria-hidden="true">★</span> {category === "donors" ? t("donate.topTitle") : category === "donate" ? t("donate.section") : eventStatus === "closed" ? t("screen.results") : t("bid.sectionLots")} <span aria-hidden="true">★</span>
        </p>

        {category === "donors" && recognitionOn && (
          <TopDonorsList donors={live.topDonors ?? []} ccy={ccy} rising={rising} youName={rec?.publicName || guestName} />
        )}

        {category === "donate" && (
          <div className="g-items">
            {donateFilter === "mine" && recognitionOn && rec && (
              <RecognitionEditor
                key={`${rec.namedPublicly}|${rec.publicName}|${rec.showAmount}|${rec.hiddenByHost}`}
                guestName={guestName}
                namedPublicly={rec.namedPublicly}
                publicName={rec.publicName}
                showAmount={rec.showAmount}
                hiddenByHost={rec.hiddenByHost}
                busy={busyId === "recognition"}
                onSave={saveRecognition}
              />
            )}
            {donateNeeds.map((n) => (
              <NeedCard
                key={n.id}
                need={n}
                {...needProps}
                expanded={openNeed === n.id}
                busy={busyId === n.id}
                myAmount={amountOn(n.id)}
                justFunded={fundedId === n.id}
                onToggle={() => setOpenNeed((id) => (id === n.id ? null : n.id))}
                onPledge={(draft) => onPledge(n, draft)}
              />
            ))}
            {donateNeeds.length === 0 && (
              <p className="g-empty">{donateFilter === "mine" ? t("donate.filter.empty") : t("donate.empty")}</p>
            )}
          </div>
        )}

        {category === "auction" && <div className="g-items">
          {visible.map((it) => {
            const lead = live.recentBids.find((b) => b.itemId === it.id);
            const ago = lead ? agoLabel(lead.createdAt, now) : null;
            const ends = Date.parse(live.event.endsAt);
            const remaining = ends - now;
            return (
              <ItemCard
                key={it.id}
                item={it}
                ccy={ccy}
                status={statuses?.[it.id] ?? null}
                eventStatus={eventStatus}
                chosen={chosen[it.id]}
                busy={busyId === it.id}
                retrying={retryingId === it.id}
                highlight={flashId === it.id}
                notice={notice?.id === it.id ? notice.text : null}
                leadAgo={ago}
                now={now}
                remainingMs={remaining}
                totalMs={Math.max(1, Date.parse(live.event.endsAt) - Date.parse(live.event.startsAt))}
                watching={watched.includes(it.id)}
                myMax={me?.maxBids?.find((m) => m.itemId === it.id)?.amount ?? null}
                onWatch={() => {
                  const on = watched.includes(it.id);
                  api(`/api/events/${code}/items/${it.id}/watch`, { method: on ? "DELETE" : "PUT" }, token)
                    .then(() => loadMe())
                    .catch((err) => say((err as Error).message));
                }}
                onOpenHistory={() => {
                  setHistoryFor(it.id);
                  setHistory(
                    it.bidHistory && it.bidHistory.length > 0
                      ? {
                          bids: it.bidHistory.map((h, idx) => ({
                            rank: idx + 1,
                            amount: h.amount,
                            name: h.bidderName,
                            mine: false,
                            createdAt: h.createdAt,
                          })),
                          soClose: null,
                        }
                      : null,
                  );
                  api<{ bids: HistoryBid[]; soClose: { amount: number } | null }>(
                    `/api/events/${code}/items/${it.id}/bids`,
                    {},
                    token,
                  ).then(setHistory).catch((err) => say((err as Error).message));
                }}
                onEditMax={() => setMaxFor(it.id)}
                onCancelMax={() => {
                  api(`/api/events/${code}/items/${it.id}/max`, { method: "DELETE" }, token)
                    .then(() => loadMe())
                    .catch((err) => say((err as Error).message));
                }}
                onStep={onStep}
                onBid={(item, amount) => {
                  setLiveLot(item.id);
                  return onBid(item, amount);
                }}
              />
            );
          })}
          {visible.length === 0 && filter !== "all" && !(filter === "mine" && myNeeds.length > 0) && (
            <p className="g-empty">{t(eventStatus === "closed" ? `bid.filter.emptyClosed.${filter}` : `bid.filter.empty.${filter}`)}</p>
          )}
          {filter === "mine" && myNeeds.length > 0 && (
            <>
              <p className="g-section">{t("donate.mine")}</p>
              {recognitionOn && rec && (
                <RecognitionEditor
                  key={`${rec.namedPublicly}|${rec.publicName}|${rec.showAmount}|${rec.hiddenByHost}`}
                  guestName={guestName}
                  namedPublicly={rec.namedPublicly}
                  publicName={rec.publicName}
                  showAmount={rec.showAmount}
                  hiddenByHost={rec.hiddenByHost}
                  busy={busyId === "recognition"}
                  onSave={saveRecognition}
                />
              )}
              {myNeeds.map((n) => (
                <NeedCard
                  key={n.id}
                  need={n}
                  {...needProps}
                  expanded={openNeed === n.id}
                  busy={busyId === n.id}
                  myAmount={amountOn(n.id)}
                  justFunded={fundedId === n.id}
                  onToggle={() => setOpenNeed((id) => (id === n.id ? null : n.id))}
                  onPledge={(draft) => onPledge(n, draft)}
                />
              ))}
            </>
          )}
        </div>}

        {me?.guest &&
          (confirmSwitch ? (
            <SwitchConfirm onYes={switchUser} onNo={() => setConfirmSwitch(false)} />
          ) : (
            <p className="g-footer">
              {t("bid.bidAs", { name: who })} ·{" "}
              <button type="button" className="g-link" onClick={() => setConfirmSwitch(true)}>
                {t("bid.switch")}
              </button>
            </p>
          ))}

        <BrandFooter variant="guest" />
      </div>

      {eventStatus !== "closed" && !showNudge && <InstallHint hasBid={hasBid} suppressed={outbidVisible || toast != null} />}
      {(() => {
        const openItems = live.items.filter((it) => !it.closed);
        const activeLot =
          category === "auction" && eventStatus === "open" && !historyFor && !maxFor
            ? (openItems.find((it) => it.id === liveLot) ?? openItems[0] ?? null)
            : null;
        const showTotalBar = Boolean(me?.guest && !historyFor && !maxFor);
        if (!showTotalBar && !activeLot) return null;
        return (
          <BottomStack>
            {showTotalBar && me && (
              <MyTotalBar
                stacked
                live={live}
                me={me}
                ccy={ccy}
                eventStatus={eventStatus}
                invoiceHref={owes ? `/e/${code}/invoice` : undefined}
              />
            )}
            {activeLot && (
              <BidBar
                stacked
                title={activeLot.title}
                min={minNextBid(activeLot)}
                ccy={ccy}
                busy={busyId === activeLot.id}
                retrying={retryingId === activeLot.id}
                onBid={(amount) => onBid(activeLot, amount)}
              />
            )}
          </BottomStack>
        );
      })()}
      {historyFor && history && (
        <BidHistorySheet
          title={live.items.find((it) => it.id === historyFor)?.title ?? ""}
          bids={history.bids}
          soClose={history.soClose}
          ccy={ccy}
          busy={busyId === historyFor}
          onBid={(amount) => {
            const it = live.items.find((row) => row.id === historyFor);
            if (it) onBid(it, amount).then(() => setHistoryFor(null));
          }}
          onClose={() => setHistoryFor(null)}
        />
      )}
      {maxFor && (() => {
        const it = live.items.find((row) => row.id === maxFor);
        if (!it) return null;
        const floor = me?.leaderKey && it.leaderKey === me.leaderKey ? (it.bidCount ? it.highBid : it.startingBid) : minNextBid(it);
        return (
          <MaxBidSheet
            title={it.title}
            floor={floor}
            current={me?.maxBids?.find((m) => m.itemId === it.id)?.amount ?? null}
            ccy={ccy}
            busy={busyId === it.id}
            onClose={() => setMaxFor(null)}
            onSave={(amount) => {
              setBusyId(it.id);
              api<{ outbid?: boolean }>(`/api/events/${code}/items/${it.id}/max`, { method: "PUT", body: JSON.stringify({ amount }) }, token)
                .then((res) => {
                  if (res.outbid) setOutbid(it.id);
                  setMaxFor(null);
                  return loadMe();
                })
                .catch((err) => say((err as Error).message))
                .finally(() => setBusyId(null));
            }}
          />
        );
      })()}
      <Toast toast={toast} onDone={clearToast} ms={2200} />
    </section>
  );
}
